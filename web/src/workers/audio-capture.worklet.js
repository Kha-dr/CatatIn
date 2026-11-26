// workers/audio-capture.worklet.js - Per-stream capture + DSP on the audio rendering thread.
// Each node owns one catetin.wasm instance (resampler -> 16 kHz, RMS, speech segmenter), so the
// main thread only receives results and never runs DSP.
//
// processorOptions: { wasmBytes: ArrayBuffer }
// main -> worklet: { type: 'active', value } | { type: 'flush' } | { type: 'close' }
// worklet -> main: { type: 'frame', rms, speaking, durationS, pcm, utterances: [{ pcm, reason: 'early'|'natural' }] }
//                  { type: 'flushed', utterance? }

const BLOCK = 4096;            // input samples per DSP step (~85 ms at 48 kHz)
const RESAMPLE_CAP = 16384;
const UTTERANCE_CAP = 160000;  // 10 s at 16 kHz
const EARLY_CUT_S = 4.5;       // cut long turns at an energy dip
const EARLY_CUT_RMS = 0.005;

class CatetinCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { wasmBytes } = options.processorOptions;
    this.wasm = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {}).exports;
    this.inPtr = this.wasm.catetin_alloc_f32(BLOCK);
    this.resPtr = this.wasm.catetin_alloc_f32(RESAMPLE_CAP);
    this.uttPtr = this.wasm.catetin_alloc_f32(UTTERANCE_CAP);
    this.resampler = this.wasm.catetin_resampler_new(sampleRate, 1, 16000);
    this.segmenter = this.wasm.catetin_segmenter_new(16000);

    this.block = new Float32Array(BLOCK);
    this.fill = 0;
    this.active = false;
    this.closed = false;
    this.turnSamples = 0;

    this.port.onmessage = (e) => {
      const msg = e.data;
      if (this.closed) return;
      if (msg.type === 'active') {
        this.active = msg.value;
      } else if (msg.type === 'flush') {
        const utterance = this._take(this.wasm.catetin_segmenter_flush(this.segmenter, this.uttPtr, UTTERANCE_CAP));
        this.turnSamples = 0;
        this.port.postMessage({ type: 'flushed', utterance }, utterance ? [utterance.buffer] : []);
      } else if (msg.type === 'close') {
        this.closed = true;
        this.wasm.catetin_resampler_free(this.resampler);
        this.wasm.catetin_segmenter_free(this.segmenter);
      }
    };
  }

  // Copy `len` samples out of the utterance buffer (WASM memory may grow, so re-read the buffer).
  _take(len) {
    if (len <= 0) return null;
    const start = this.uttPtr / 4;
    return new Float32Array(this.wasm.memory.buffer).slice(start, start + len);
  }

  _step() {
    const w = this.wasm;
    new Float32Array(w.memory.buffer).set(this.block, this.inPtr / 4);
    const n = w.catetin_resampler_process(this.resampler, this.inPtr, BLOCK, this.resPtr, RESAMPLE_CAP);
    if (n <= 0) return;

    const rms = w.catetin_vad_frame_rms(this.resPtr, n);
    const natural = this._take(w.catetin_segmenter_feed(this.segmenter, this.resPtr, n, this.uttPtr, UTTERANCE_CAP));
    const speaking = w.catetin_segmenter_is_speaking(this.segmenter) === 1;

    let pcm = null;
    if (speaking) {
      this.turnSamples += n;
      const start = this.resPtr / 4;
      pcm = new Float32Array(w.memory.buffer).slice(start, start + n);
    } else {
      this.turnSamples = 0;
    }
    const durationS = this.turnSamples / 16000;

    // Same order as before the move: early cut first, then the natural end of turn.
    const utterances = [];
    if (speaking && durationS >= EARLY_CUT_S && rms < EARLY_CUT_RMS) {
      const early = this._take(w.catetin_segmenter_flush(this.segmenter, this.uttPtr, UTTERANCE_CAP));
      if (early) utterances.push({ pcm: early, reason: 'early' });
    }
    if (natural) utterances.push({ pcm: natural, reason: 'natural' });
    if (utterances.length) this.turnSamples = 0;

    const transfer = utterances.map((u) => u.pcm.buffer);
    if (pcm) transfer.push(pcm.buffer);
    this.port.postMessage({ type: 'frame', rms, speaking, durationS, pcm, utterances }, transfer);
  }

  process(inputs) {
    if (this.closed) return false;
    const channel = inputs[0] && inputs[0][0];
    if (!this.active || !channel) return true;

    let src = 0;
    while (src < channel.length) {
      const n = Math.min(BLOCK - this.fill, channel.length - src);
      this.block.set(channel.subarray(src, src + n), this.fill);
      this.fill += n;
      src += n;
      if (this.fill === BLOCK) {
        this.fill = 0;
        this._step();
      }
    }
    return true;
  }
}

registerProcessor('catetin-capture-processor', CatetinCaptureProcessor);
