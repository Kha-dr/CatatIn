// engines/pass2-wasm-ggml.js - whisper.cpp WASM SIMD Finalizer Engine (Option E)
// Loads local Q8_0 GGML Whisper models (ggml-base-id-q8_0.bin / ggml-small-id-q8_0.bin)
// via Emscripten C-ABI (web/vendor/whisper-cpp/whisper.js + whisper.wasm).

import { Pass2Engine } from './pass2-interface.js';

const GGML_CACHE_NAME = 'catetin-ggml-models-v1';
const WHISPER_THREADS = 4; // = PTHREAD_POOL_SIZE in the Dockerfile whisper-builder stage

// Encoder positions for a turn: 50 per second of audio + 64 margin, rounded up to 64, max 1500.
// The full 1500-position (30 s) window was ~96% of runtime; on the 3/6/9 s sample clips this gave
// the same text as the full window at 3-10x lower latency.
function audioCtxFor(nSamples) {
  return Math.min(1500, Math.ceil((Math.ceil(nSamples / 320) + 64) / 64) * 64);
}

const LOCAL_GGML_MODELS = {
  'Xenova/whisper-base': '/models/ggml-base-id-q8_0.bin',
  '/models/ggml-base-id-q8_0.bin': '/models/ggml-base-id-q8_0.bin',
  'Xenova/whisper-small': '/models/ggml-small-id-q8_0.bin',
  '/models/ggml-small-id-q8_0.bin': '/models/ggml-small-id-q8_0.bin'
};

export class Pass2WasmGgmlEngine extends Pass2Engine {
  constructor() {
    super('wasm-ggml', 'whisper.cpp GGML WASM (Local Q8_0)', 'CPU-SIMD (GGML)');
    this.available = true;
    this.wasm = null;
    this.ctx = 0;
    this.modelPtr = 0;
    this.modelPath = null;
    this.language = 'id';
  }

  static resolveModelPath(modelId) {
    if (!modelId) return LOCAL_GGML_MODELS['Xenova/whisper-base'];
    if (LOCAL_GGML_MODELS[modelId]) return LOCAL_GGML_MODELS[modelId];
    if (String(modelId).includes('base')) return '/models/ggml-base-id-q8_0.bin';
    if (String(modelId).includes('small')) return '/models/ggml-small-id-q8_0.bin';
    return null;
  }

  async _loadRuntimeModule() {
    const isNode = typeof process !== 'undefined' && Boolean(process.versions?.node) && typeof window === 'undefined';
    if (isNode) {
      const fs = await import('node:fs');
      const path = await import('node:path');
      const { fileURLToPath, pathToFileURL } = await import('node:url');
      const currentDir = path.dirname(fileURLToPath(import.meta.url));
      const runtimePath = path.resolve(currentDir, '../../vendor/whisper-cpp/whisper.js');
      if (!fs.existsSync(runtimePath)) {
        this.available = false;
        this.isReady = false;
        throw new Error(
          'Engine Pass 2 whisper.cpp GGML WASM belum tersedia: runtime web/vendor/whisper-cpp/whisper.js tidak ada (jalankan: docker build --target whisper-export --output web/vendor/whisper-cpp .).'
        );
      }
      const mod = await import(pathToFileURL(runtimePath).href);
      const factory = mod.default || mod.createWhisperModule;
      return await factory();
    }

    const runtimeUrl = new URL('../../vendor/whisper-cpp/whisper.js', import.meta.url).href;
    let probeResp;
    try {
      probeResp = await fetch(runtimeUrl, { method: 'HEAD' });
    } catch (err) {
      this.available = false;
      this.isReady = false;
      throw new Error(
        `Engine Pass 2 whisper.cpp GGML WASM belum tersedia: gagal memeriksa runtime (${err.message}).`
      );
    }
    if (!probeResp.ok) {
      this.available = false;
      this.isReady = false;
      throw new Error(
        `Engine Pass 2 whisper.cpp GGML WASM belum tersedia: ${runtimeUrl} HTTP ${probeResp.status} (jalankan: docker build --target whisper-export --output web/vendor/whisper-cpp .).`
      );
    }
    const mod = await import(runtimeUrl);
    const factory = mod.default || mod.createWhisperModule;
    return await factory();
  }

  async _loadModelBytes(resolvedModelPath, onProgress = null) {
    const isNode = typeof process !== 'undefined' && Boolean(process.versions?.node) && typeof window === 'undefined';
    if (isNode) {
      const fs = await import('node:fs');
      const path = await import('node:path');
      const { fileURLToPath } = await import('node:url');
      const currentDir = path.dirname(fileURLToPath(import.meta.url));
      const diskPath = path.resolve(currentDir, '../../..', resolvedModelPath.replace(/^\//, ''));
      if (!fs.existsSync(diskPath)) {
        throw new Error(`Berkas model GGML lokal tidak ditemukan di: ${diskPath}`);
      }
      if (onProgress) onProgress({ status: 'loading', file: resolvedModelPath, progress: 50 });
      const buf = fs.readFileSync(diskPath);
      if (onProgress) onProgress({ status: 'ready', file: resolvedModelPath, progress: 100 });
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }

    let response = null;
    let cache = null;
    if (typeof caches !== 'undefined') {
      try {
        cache = await caches.open(GGML_CACHE_NAME);
        response = await cache.match(resolvedModelPath);
      } catch (err) {
        console.warn('[Pass2WasmGgml] Gagal mengakses cache storage:', err);
        cache = null;
      }
    }

    if (!response) {
      const netResp = await fetch(resolvedModelPath);
      if (!netResp.ok) {
        throw new Error(`Gagal mengunduh model GGML ${resolvedModelPath} (HTTP ${netResp.status}).`);
      }
      if (cache) {
        try {
          await cache.put(resolvedModelPath, netResp.clone());
        } catch (err) {
          console.warn('[Pass2WasmGgml] Gagal menyimpan model ke cache storage:', err);
        }
      }
      response = netResp;
    }

    const ab = await response.arrayBuffer();
    if (onProgress) onProgress({ status: 'ready', file: resolvedModelPath, progress: 100 });
    return new Uint8Array(ab);
  }

  async _streamModelIntoWasmHeap(resolvedModelPath, onProgress = null) {
    const isNode = typeof process !== 'undefined' && Boolean(process.versions?.node) && typeof window === 'undefined';
    if (isNode) {
      const fs = await import('node:fs');
      const path = await import('node:path');
      const { fileURLToPath } = await import('node:url');
      const currentDir = path.dirname(fileURLToPath(import.meta.url));
      const diskPath = path.resolve(currentDir, '../../..', resolvedModelPath.replace(/^\//, ''));
      if (!fs.existsSync(diskPath)) {
        throw new Error(`Berkas model GGML lokal tidak ditemukan di: ${diskPath}`);
      }

      const totalBytes = fs.statSync(diskPath).size;
      this.modelPtr = this.wasm._malloc(totalBytes);
      if (!this.modelPtr) {
        throw new Error(`Gagal mengalokasikan memori WASM heap (${totalBytes} bytes) untuk model GGML.`);
      }

      const CHUNK_SIZE = 16 * 1024 * 1024;
      const chunkBuf = Buffer.alloc(CHUNK_SIZE);
      let fd = null;
      try {
        fd = fs.openSync(diskPath, 'r');
        let offset = 0;
        while (offset < totalBytes) {
          const toRead = Math.min(CHUNK_SIZE, totalBytes - offset);
          const bytesRead = fs.readSync(fd, chunkBuf, 0, toRead, offset);
          if (bytesRead === 0) break;
          this.wasm.HEAPU8.set(chunkBuf.subarray(0, bytesRead), this.modelPtr + offset);
          offset += bytesRead;
          if (onProgress) {
            onProgress({
              status: 'loading',
              file: resolvedModelPath,
              loaded: offset,
              total: totalBytes,
              progress: Math.round((offset / totalBytes) * 100)
            });
          }
        }
      } catch (readErr) {
        if (this.modelPtr) {
          this.wasm._free(this.modelPtr);
          this.modelPtr = 0;
        }
        throw readErr;
      } finally {
        if (fd !== null) {
          fs.closeSync(fd);
        }
      }

      if (onProgress) onProgress({ status: 'ready', file: resolvedModelPath, progress: 100 });
      return totalBytes;
    }

    let response = null;
    let cache = null;
    if (typeof caches !== 'undefined') {
      try {
        cache = await caches.open(GGML_CACHE_NAME);
        response = await cache.match(resolvedModelPath);
      } catch (err) {
        console.warn('[Pass2WasmGgml] Gagal mengakses cache storage:', err);
        cache = null;
      }
    }

    if (!response) {
      const netResp = await fetch(resolvedModelPath);
      if (!netResp.ok) {
        throw new Error(`Gagal mengunduh model GGML ${resolvedModelPath} (HTTP ${netResp.status}).`);
      }
      if (cache) {
        try {
          await cache.put(resolvedModelPath, netResp.clone());
        } catch (err) {
          console.warn('[Pass2WasmGgml] Gagal menyimpan model ke cache storage:', err);
        }
      }
      response = netResp;
    }

    const contentLengthHeader = response.headers ? response.headers.get('content-length') : null;
    const contentLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : NaN;

    if (response.body && typeof response.body.getReader === 'function' && Number.isFinite(contentLength) && contentLength > 0) {
      const totalBytes = contentLength;
      this.modelPtr = this.wasm._malloc(totalBytes);
      if (!this.modelPtr) {
        throw new Error(`Gagal mengalokasikan memori WASM heap (${totalBytes} bytes) untuk model GGML.`);
      }

      const reader = response.body.getReader();
      let offset = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            this.wasm.HEAPU8.set(value, this.modelPtr + offset);
            offset += value.byteLength;
            if (onProgress) {
              onProgress({
                status: 'loading',
                file: resolvedModelPath,
                loaded: offset,
                total: totalBytes,
                progress: Math.round((offset / totalBytes) * 100)
              });
            }
          }
        }
      } catch (streamErr) {
        if (this.modelPtr) {
          this.wasm._free(this.modelPtr);
          this.modelPtr = 0;
        }
        throw streamErr;
      }

      if (onProgress) onProgress({ status: 'ready', file: resolvedModelPath, progress: 100 });
      return offset;
    }

    // Fallback jika Content-Length tidak tersedia atau streaming reader tidak didukung
    const ab = await response.arrayBuffer();
    const modelBytes = new Uint8Array(ab);
    this.modelPtr = this.wasm._malloc(modelBytes.byteLength);
    if (!this.modelPtr) {
      throw new Error(`Gagal mengalokasikan memori WASM heap (${modelBytes.byteLength} bytes) untuk model GGML.`);
    }
    this.wasm.HEAPU8.set(modelBytes, this.modelPtr);

    if (onProgress) onProgress({ status: 'ready', file: resolvedModelPath, progress: 100 });
    return modelBytes.byteLength;
  }

  async init(modelId = 'Xenova/whisper-base', language = 'id', onProgress = null) {
    await this.dispose();
    const resolvedPath = Pass2WasmGgmlEngine.resolveModelPath(modelId);
    if (!resolvedPath) {
      this.isReady = false;
      throw new Error(
        `Engine Pass 2 whisper.cpp GGML WASM tidak menyediakan bobot lokal untuk model "${modelId}" (hanya tersedia ggml-base-id-q8_0.bin dan ggml-small-id-q8_0.bin). Zero Silent Fallback aktif.`
      );
    }

    this.wasm = await this._loadRuntimeModule();
    const byteLength = await this._streamModelIntoWasmHeap(resolvedPath, onProgress);

    // flash_attn off: measured faster on WASM with a short audio_ctx (1.6-2.6 s vs 2.8-3.2 s on 6 s).
    this.ctx = this.wasm._catetin_whisper_init(this.modelPtr, byteLength, 0);
    if (!this.ctx) {
      this.wasm._free(this.modelPtr);
      this.modelPtr = 0;
      throw new Error(`Gagal menginisialisasi konteks whisper.cpp dari buffer (${resolvedPath}).`);
    }

    this.modelPath = resolvedPath;
    this.language = language || 'id';
    this.available = true;
    this.isReady = true;
  }

  async warmup() {
    if (!this.isReady || !this.wasm || !this.ctx) {
      throw new Error('Engine Pass 2 whisper.cpp GGML WASM belum tersedia untuk warmup.');
    }
    const silentPcm = new Float32Array(8000);
    await this.transcribe(silentPcm, { language: this.language });
  }

  async transcribe(pcm16k, options = {}) {
    if (!this.isReady || !this.wasm || !this.ctx) {
      throw new Error('Engine Pass 2 whisper.cpp GGML WASM belum tersedia.');
    }
    if (!pcm16k || !(pcm16k instanceof Float32Array) || pcm16k.length === 0) {
      return { text: '', latencyMs: 0, rtf: 0, backend: this.backendName };
    }

    const t0 = performance.now();
    const nSamples = pcm16k.length;
    const pcmPtr = this.wasm._malloc(nSamples * 4);
    if (!pcmPtr) {
      throw new Error('Gagal mengalokasikan buffer audio PCM pada heap WASM whisper.cpp.');
    }

    const language = options.language || this.language || 'id';
    const langPtr = this.wasm._malloc(8);
    if (!langPtr) {
      this.wasm._free(pcmPtr);
      throw new Error('Gagal mengalokasikan string bahasa pada heap WASM whisper.cpp.');
    }

    try {
      this.wasm.HEAPF32.set(pcm16k, pcmPtr >> 2);
      this.wasm.stringToUTF8(language, langPtr, 8);
      const audioCtx = audioCtxFor(nSamples);
      this.wasm._whisper_reset_timings(this.ctx);
      const rc = this.wasm._catetin_whisper_transcribe(this.ctx, pcmPtr, nSamples, langPtr, WHISPER_THREADS, audioCtx);
      if (rc !== 0) {
        throw new Error(`Eksekusi whisper_full gagal dengan kode status: ${rc}`);
      }
      const tPtr = this.wasm._whisper_get_timings(this.ctx) >> 2;
      const f32 = this.wasm.HEAPF32;
      const decodeProfile = {
        audioCtx,
        sampleMs: Math.round(f32[tPtr]),
        encodeMs: Math.round(f32[tPtr + 1]),
        decodeMs: Math.round(f32[tPtr + 2]),
        batchdMs: Math.round(f32[tPtr + 3]),
        promptMs: Math.round(f32[tPtr + 4])
      };

      const nSegments = this.wasm._whisper_full_n_segments(this.ctx);
      const parts = [];
      for (let i = 0; i < nSegments; i++) {
        const strPtr = this.wasm._whisper_full_get_segment_text(this.ctx, i);
        if (strPtr) {
          parts.push(this.wasm.UTF8ToString(strPtr));
        }
      }

      const latencyMs = Math.round(performance.now() - t0);
      const audioDurationSec = nSamples / 16000;
      const rtf = audioDurationSec > 0 ? Number(((latencyMs / 1000) / audioDurationSec).toFixed(3)) : 0;

      return {
        text: parts.join(' ').trim(),
        latencyMs,
        rtf,
        decodeProfile,
        backend: this.backendName
      };
    } finally {
      this.wasm._free(pcmPtr);
      this.wasm._free(langPtr);
    }
  }

  async dispose() {
    if (this.wasm) {
      if (this.ctx) {
        try {
          this.wasm._whisper_free(this.ctx);
        } catch (err) {
          console.warn('[GGML WASM] Gagal melepaskan konteks whisper.cpp:', err);
        }
        this.ctx = 0;
      }
      if (this.modelPtr) {
        try {
          this.wasm._free(this.modelPtr);
        } catch (err) {
          console.warn('[GGML WASM] Gagal membebaskan buffer model WASM:', err);
        }
        this.modelPtr = 0;
      }
    }
    this.isReady = false;
  }
}
