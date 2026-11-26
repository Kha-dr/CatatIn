// audio-engine.js - WebAudio capture driver.
// DSP (resample -> 16 kHz, RMS, speech segmenter) runs per stream inside the AudioWorklet
// (workers/audio-capture.worklet.js). This thread only routes results and runs the text
// helpers of catetin.wasm (hallucination filter, formatter).

export class AudioEngine {
  constructor() {
    this.audioCtx = null;
    this.workletReady = false;
    this.isRunning = false;
    this.isPaused = false;

    // Microphone state & isolated DSP context
    this.micStream = null;
    this.micCtx = null; // { stream, sourceNode, processorNode, label, isSpeaking, turnActive, flushWaiters }
    this.micEnabled = false;

    // Multi-tab audio map: id -> { id, stream, sourceNode, processorNode, label, trackLabel, isSpeaking, turnActive, flushWaiters }
    this.tabStreams = new Map();
    this.tabCounter = 0;

    // Silent gain node keeps the AudioWorklet graph pulled without playing audio through speakers
    this.silentGainNode = null;

    // catetin.wasm: raw bytes for each worklet node, plus a main-thread instance for text helpers
    this.wasmBytes = null;
    this.wasm = null;

    // Callbacks & Telemetry
    this.onVolume = null;          // (level: number) => void
    this.onUtteranceReady = null;  // (utterance: Float32Array, speakerLabel: string) => void
    this.onVadSpeaking = null;     // (isSpeaking: boolean, rms: number) => void
    this.onSpeechProgress = null;  // ({ speaker, durationS, rms, closed }) => void
    this.onTransducerChunk = null; // (chunkPcm: Float32Array, speaker: string, durationS: number) => void
    this.onTurnFinished = null;    // (speaker: string) => void
    this.onTabsChanged = null;     // (count: number) => void
    this.onLog = null;             // (cat: string, msg: string) => void

    this.isSpeaking = false;
    this.transducerOwner = null;

    this._memU8 = null;
    this.textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
    this.textDecoder = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;
  }

  _getMemU8() {
    if (!this.wasm || !this.wasm.memory) return null;
    if (!this._memU8 || this._memU8.buffer !== this.wasm.memory.buffer) {
      this._memU8 = new Uint8Array(this.wasm.memory.buffer);
    }
    return this._memU8;
  }

  async initWasm(wasmPath = './catetin.wasm') {
    if (this.wasm) return;
    const response = await fetch(wasmPath);
    if (!response.ok) {
      throw new Error(`Gagal mengunduh ${wasmPath} (HTTP ${response.status})`);
    }
    this.wasmBytes = await response.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(this.wasmBytes, {});
    this.wasm = instance.exports;

    if (this.onLog) {
      this.onLog('INFO', 'catetin.wasm (C-ABI) berhasil dimuat.');
    }
  }

  async _ensureAudioContext() {
    if (!this.audioCtx || this.audioCtx.state === 'closed') {
      this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      this.workletReady = false;
      this.silentGainNode = this.audioCtx.createGain();
      this.silentGainNode.gain.value = 0.0;
      this.silentGainNode.connect(this.audioCtx.destination);
    }
    if (this.audioCtx.state === 'suspended') {
      await this.audioCtx.resume();
    }
    if (!this.workletReady) {
      if (!this.audioCtx.audioWorklet || typeof AudioWorkletNode === 'undefined') {
        throw new Error('Peramban ini tidak mendukung AudioWorklet; perekaman tidak dapat dimulai.');
      }
      const workletUrl = new URL('./workers/audio-capture.worklet.js', import.meta.url).href;
      try {
        await this.audioCtx.audioWorklet.addModule(workletUrl);
      } catch (err) {
        throw new Error(`Gagal memuat AudioWorklet (${workletUrl}): ${err.message}`);
      }
      this.workletReady = true;
    }
  }

  _createStreamDspContext(stream, label) {
    if (!this.wasmBytes) {
      throw new Error('Modul DSP catetin.wasm belum dimuat.');
    }
    const ctx = {
      stream,
      label,
      sourceNode: null,
      processorNode: null,
      isSpeaking: false,
      turnActive: false,
      flushWaiters: []
    };
    this._setupStreamPipeline(ctx);
    return ctx;
  }

  async _destroyStreamDspContext(ctx, flushRemaining = true) {
    if (!ctx) return;
    if (flushRemaining) {
      await this._flushContextUtterance(ctx);
    }
    try {
      if (ctx.processorNode) {
        // Do not close the port here: closing can drop the queued 'close' message. The worklet
        // frees its WASM state and returns false from process(), which ends the node.
        ctx.processorNode.port.postMessage({ type: 'close' });
        ctx.processorNode.port.onmessage = null;
        ctx.processorNode.disconnect();
      }
      if (ctx.sourceNode) ctx.sourceNode.disconnect();
      if (ctx.stream) ctx.stream.getTracks().forEach(t => t.stop());
    } catch (err) {
      console.error(`[AudioEngine] Error memutus node ${ctx.label}:`, err);
    }
    ctx.processorNode = null;
    ctx.isSpeaking = false;
    ctx.turnActive = false;
  }

  // Ask the worklet for its pending speech; resolves after the 'flushed' reply is handled.
  _flushContextUtterance(ctx) {
    if (!ctx || !ctx.processorNode) return Promise.resolve();
    return new Promise((resolve) => {
      ctx.flushWaiters.push(resolve);
      ctx.processorNode.port.postMessage({ type: 'flush' });
    });
  }

  _endTurn(ctx) {
    if (ctx.turnActive && this.transducerOwner === ctx.label) {
      this.transducerOwner = null;
      if (this.onTurnFinished) this.onTurnFinished(ctx.label);
    }
    ctx.turnActive = false;
  }

  _onWorkletMessage(ctx, msg) {
    if (msg.type === 'flushed') {
      this._endTurn(ctx);
      ctx.isSpeaking = false;
      if (msg.utterance && this.onUtteranceReady) {
        this.onUtteranceReady(msg.utterance, ctx.label);
      }
      const waiter = ctx.flushWaiters.shift();
      if (waiter) waiter();
      return;
    }
    if (msg.type !== 'frame' || !this.isRunning || this.isPaused) return;

    const { rms, speaking, durationS, pcm, utterances } = msg;
    if (this.onVolume) {
      this.onVolume(Math.min(1.0, rms * 5.0));
    }

    if (speaking) {
      if (!this.transducerOwner) {
        this.transducerOwner = ctx.label;
      }
      ctx.turnActive = true;
      if (this.transducerOwner === ctx.label && this.onTransducerChunk && pcm) {
        this.onTransducerChunk(pcm, ctx.label, durationS);
      }
    } else {
      this._endTurn(ctx);
    }

    if (speaking !== ctx.isSpeaking) {
      ctx.isSpeaking = speaking;
      this._recomputeGlobalSpeaking(rms);
      if (this.onLog) {
        this.onLog('VAD', speaking ? `Suara terdeteksi pada [${ctx.label}] (RMS: ${rms.toFixed(3)})` : `Suara berhenti pada [${ctx.label}].`);
      }
    }

    if (speaking && this.onSpeechProgress) {
      this.onSpeechProgress({ speaker: ctx.label, durationS, rms });
    }

    for (const u of utterances) {
      this._endTurn(ctx);
      if (this.onLog) {
        this.onLog('QUEUE', u.reason === 'early'
          ? `Turn dipotong pada 4.5s [${ctx.label}] -> Kirim ke ASR Worker`
          : `Turn selesai [${(u.pcm.length / 16000).toFixed(1)}s, ${ctx.label}] -> Kirim ke ASR Worker`);
      }
      if (this.onUtteranceReady) {
        this.onUtteranceReady(u.pcm, ctx.label);
      }
    }
  }

  _recomputeGlobalSpeaking(latestRms = 0) {
    const anyTabSpeaking = Array.from(this.tabStreams.values()).some(t => t.isSpeaking);
    const nowSpeaking = Boolean((this.micCtx && this.micCtx.isSpeaking) || anyTabSpeaking);
    if (nowSpeaking !== this.isSpeaking) {
      this.isSpeaking = nowSpeaking;
      if (this.onVadSpeaking) {
        this.onVadSpeaking(nowSpeaking, nowSpeaking ? latestRms : 0);
      }
    }
  }

  _allContexts() {
    return [this.micCtx, ...this.tabStreams.values()].filter(Boolean);
  }

  _setActive(ctx) {
    ctx.processorNode?.port.postMessage({ type: 'active', value: this.isRunning && !this.isPaused });
  }

  async startSession() {
    await this.initWasm();
    await this._ensureAudioContext();

    this.isRunning = true;
    this.isPaused = false;
    this._allContexts().forEach((ctx) => this._setActive(ctx));

    if (this.onLog) {
      this.onLog('AUDIO', `Sesi dimulai (SampleRate: ${this.audioCtx.sampleRate}Hz -> 16000Hz).`);
    }
  }

  async setMicEnabled(enabled) {
    if (enabled === this.micEnabled) return;

    if (enabled) {
      await this._ensureAudioContext();
      try {
        this.micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
          }
        });
        this.micCtx = this._createStreamDspContext(this.micStream, 'Anda');
        this.micEnabled = true;

        if (this.onLog) {
          this.onLog('AUDIO', 'Mikrofon lokal diaktifkan [Anda].');
        }
      } catch (err) {
        this.micEnabled = false;
        if (this.onLog) {
          this.onLog('ERROR', `Izin mikrofon ditolak/gagal: ${err.message}`);
        }
        throw err;
      }
    } else {
      const ctx = this.micCtx;
      this.micCtx = null;
      this.micStream = null;
      this.micEnabled = false;
      await this._destroyStreamDspContext(ctx, true);
      this._recomputeGlobalSpeaking(0);

      if (this.tabStreams.size === 0) {
        if (this.onVolume) this.onVolume(0);
        if (this.onSpeechProgress) this.onSpeechProgress({ speaker: 'Anda', durationS: 0, rms: 0, closed: true });
      }

      if (this.onLog) {
        this.onLog('AUDIO', 'Mikrofon dimatikan.');
      }
    }
  }

  async addTabAudio() {
    await this._ensureAudioContext();
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: true
      });

      // Hentikan track video segera karena hanya audio tab yang dibutuhkan (#25)
      stream.getVideoTracks().forEach(t => {
        t.stop();
        stream.removeTrack(t);
      });

      const audioTrack = stream.getAudioTracks()[0];
      if (!audioTrack) {
        stream.getTracks().forEach(t => t.stop());
        throw new Error("Pilih opsi 'Share Tab Audio' agar suara tab tertangkap.");
      }

      const trackLabel = audioTrack.label || 'Tab Audio';

      // Cegah redundansi: jika tab yang sama sudah aktif, perbarui stream lama secara bersih
      for (const [id, entry] of this.tabStreams) {
        if (entry.trackLabel === trackLabel) {
          if (this.onLog) {
            this.onLog('STREAM', `Tab "${trackLabel}" sudah aktif, memperbarui stream.`);
          }
          this.tabStreams.delete(id);
          await this._destroyStreamDspContext(entry, false);
          break;
        }
      }

      this.tabCounter++;
      const tabId = `tab-${this.tabCounter}`;
      const label = `Tab ${this.tabCounter}`;

      const ctx = this._createStreamDspContext(stream, label);
      ctx.id = tabId;
      ctx.trackLabel = trackLabel;

      this.tabStreams.set(tabId, ctx);

      audioTrack.onended = () => {
        this._removeTabAudio(tabId).catch((err) => {
          if (this.onLog) this.onLog('ERROR', `Gagal menutup ${label}: ${err.message}`);
        });
      };

      if (this.onTabsChanged) {
        this.onTabsChanged(this.tabStreams.size);
      }

      if (this.onLog) {
        this.onLog('AUDIO', `Tab Audio ditambahkan: ${label} ("${trackLabel}").`);
      }

      return label;
    } catch (err) {
      if (this.onLog && err.name !== 'NotAllowedError') {
        this.onLog('ERROR', `Gagal menambahkan tab audio: ${err.message}`);
      }
      throw err;
    }
  }

  async _removeTabAudio(tabId) {
    const entry = this.tabStreams.get(tabId);
    if (!entry) return;

    // Flush hanya segmenter milik tab ini, tidak menyentuh mic (#16)
    await this._destroyStreamDspContext(entry, true);
    this.tabStreams.delete(tabId);
    this._recomputeGlobalSpeaking(0);

    const hasActiveStreams = this.micEnabled || this.tabStreams.size > 0;
    if (!hasActiveStreams) {
      if (this.onVolume) this.onVolume(0);
      if (this.onSpeechProgress) this.onSpeechProgress({ speaker: entry.label, durationS: 0, rms: 0, closed: true });
    }

    if (this.onTabsChanged) {
      this.onTabsChanged(this.tabStreams.size);
    }

    if (this.onLog) {
      this.onLog('STREAM', `Tab ${entry.label} ditutup. Stream dibersihkan.${!hasActiveStreams ? ' Tidak ada stream aktif: VAD kembali ke IDLE.' : ''}`);
    }
  }

  _setupStreamPipeline(ctx) {
    const sourceNode = this.audioCtx.createMediaStreamSource(ctx.stream);
    ctx.sourceNode = sourceNode;

    const workletNode = new AudioWorkletNode(this.audioCtx, 'catetin-capture-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      processorOptions: { wasmBytes: this.wasmBytes }
    });
    workletNode.port.onmessage = (e) => this._onWorkletMessage(ctx, e.data);
    workletNode.onprocessorerror = (event) => {
      if (this.onLog) this.onLog('ERROR', `AudioWorklet [${ctx.label}] berhenti: ${event.message || 'processorerror'}`);
      // A dead processor never answers 'flush'; release waiters so stop/pause cannot hang.
      ctx.flushWaiters.splice(0).forEach((resolve) => resolve());
    };
    sourceNode.connect(workletNode);
    workletNode.connect(this.silentGainNode);
    ctx.processorNode = workletNode;
    this._setActive(ctx);
  }

  async pause() {
    this.isPaused = true;
    this._allContexts().forEach((ctx) => this._setActive(ctx));
    await this.flushUtterance();
    if (this.onVadSpeaking) this.onVadSpeaking(false, 0);
    if (this.onVolume) this.onVolume(0);
    if (this.onLog) this.onLog('AUDIO', 'Sesi dijeda.');
  }

  resume() {
    this.isPaused = false;
    this._allContexts().forEach((ctx) => this._setActive(ctx));
    if (this.onLog) this.onLog('AUDIO', 'Sesi dilanjutkan.');
  }

  async flushUtterance() {
    await Promise.all(this._allContexts().map((ctx) => this._flushContextUtterance(ctx)));
    this._recomputeGlobalSpeaking(0);
  }

  async stopSession() {
    this.isRunning = false;
    this.isPaused = false;

    const contexts = this._allContexts();
    this.micCtx = null;
    this.micStream = null;
    this.micEnabled = false;
    this.tabStreams.clear();
    // isRunning is already false, so flushed utterances are still delivered but new frames are dropped.
    await Promise.all(contexts.map((ctx) => this._destroyStreamDspContext(ctx, true)));

    this.isSpeaking = false;
    this.transducerOwner = null;
    if (this.audioCtx && this.audioCtx.state === 'running') {
      this.audioCtx.suspend().catch((err) => {
        console.error('[AudioEngine] Gagal men-suspend AudioContext:', err);
      });
    }

    if (this.onVadSpeaking) this.onVadSpeaking(false, 0);
    if (this.onVolume) this.onVolume(0);
    if (this.onTabsChanged) this.onTabsChanged(0);
    if (this.onLog) this.onLog('AUDIO', 'Sesi dihentikan seluruhnya.');
  }

  // Truncate runaway repetition loops in Whisper output (e.g. "kata, kata, kata...")
  cleanRepetitiveLoops(text) {
    if (!text || typeof text !== 'string') return '';
    // Sub-word loops inside one token: "Bantaka-taka-taka" -> "Bantaka". Reduplication ("kata-kata") has one repeat and stays.
    text = text.replace(/(\S+?)(?:-\1){2,}/giu, '$1');
    const words = text.trim().split(/\s+/);
    if (words.length < 4) return text.trim();

    for (let n = 1; n <= 4; n++) {
      if (words.length < n * 3) continue;
      for (let i = 0; i <= words.length - n * 3; i++) {
        const c1 = words.slice(i, i + n).join(' ').toLowerCase();
        const c2 = words.slice(i + n, i + 2 * n).join(' ').toLowerCase();
        const c3 = words.slice(i + 2 * n, i + 3 * n).join(' ').toLowerCase();
        if (c1 === c2 && c2 === c3) {
          return words.slice(0, i + n).join(' ');
        }
      }
    }
    return text.trim();
  }

  // Hallucination filter powered by Rust WASM
  isHallucination(text) {
    if (!text || text.trim().length === 0) return true;
    if (!this.wasm || !this.wasm.catetin_is_hallucination) {
      throw new Error('Fungsi WASM catetin_is_hallucination tidak tersedia.');
    }
    if (!this.textEncoder) this.textEncoder = new TextEncoder();
    const bytes = this.textEncoder.encode(text);
    const ptr = this.wasm.catetin_alloc_u8(bytes.length);
    const memU8 = this._getMemU8();
    memU8.set(bytes, ptr);
    const result = this.wasm.catetin_is_hallucination(ptr, bytes.length) === 1;
    this.wasm.catetin_free_u8(ptr, bytes.length);
    return result;
  }

  // Text formatter powered by Rust WASM
  formatUtterance(text) {
    if (!text || !text.trim()) return '';
    if (!this.wasm || !this.wasm.catetin_format_utterance) {
      throw new Error('Fungsi WASM catetin_format_utterance tidak tersedia.');
    }
    if (!this.textEncoder) this.textEncoder = new TextEncoder();
    const bytes = this.textEncoder.encode(text);
    const inPtr = this.wasm.catetin_alloc_u8(bytes.length);
    const outCap = bytes.length * 2 + 128;
    const outPtr = this.wasm.catetin_alloc_u8(outCap);

    try {
      let memU8 = this._getMemU8();
      memU8.set(bytes, inPtr);

      const written = this.wasm.catetin_format_utterance(inPtr, bytes.length, 0, 0, outPtr, outCap);
      if (written <= 0) {
        return '';
      }
      if (!this.textDecoder) this.textDecoder = new TextDecoder();
      memU8 = this._getMemU8();
      return this.textDecoder.decode(memU8.subarray(outPtr, outPtr + written)).trim();
    } finally {
      this.wasm.catetin_free_u8(inPtr, bytes.length);
      this.wasm.catetin_free_u8(outPtr, outCap);
    }
  }
}
