// engines/pass2-interface.js - Unified Contract for Pass 2 ASR Finalizer Engines
// Defines the strict interface implemented by WebGPU, WASM SIMD, and WebNN backends.

export const READINESS_SCHEMA_VERSION = 'catetin-hw-v2';

export function resolveWhisperLanguage(lang) {
  if (lang === 'id') return 'indonesian';
  if (lang === 'en') return 'english';
  if (lang === 'auto') return null;
  throw new Error(`Bahasa Whisper tidak dikenal: ${lang}`);
}

export async function loadLocalTransformers() {
  const vendorDirUrl = new URL('../../vendor/transformers/', import.meta.url).href;
  const moduleUrl = new URL('transformers.min.js', vendorDirUrl).href;
  const mod = await import(moduleUrl);
  mod.env.allowLocalModels = false;
  if (!mod.env.backends) {
    mod.env.backends = {};
  }
  if (!mod.env.backends.onnx) {
    mod.env.backends.onnx = {};
  }
  if (!mod.env.backends.onnx.wasm) {
    mod.env.backends.onnx.wasm = {};
  }
  mod.env.backends.onnx.wasm.wasmPaths = new URL('../../vendor/transformers/', import.meta.url).href;
  return mod;
}

export class Pass2Engine {
  constructor(id, name, deviceType) {
    this.id = id;                     // 'webgpu' | 'wasm-simd' | 'webnn'
    this.name = name;
    this.deviceType = deviceType;     // 'GPU' | 'CPU-SIMD' | 'NPU/OS-DirectML'
    this.available = true;
    this.isReady = false;
  }

  // Inisialisasi model dan alokasi resource pipeline
  async init(modelName, language = 'id', onProgress = null) {
    throw new Error(`${this.name}: init() not implemented`);
  }

  // Pre-warming wajib: Memaksa kompilasi kernel/shader sebelum pengguna berbicara (0ms first-utterance lag)
  async warmup() {
    throw new Error(`${this.name}: warmup() not implemented`);
  }

  // Transkripsi segmen utuh yang telah di-endpoint oleh VAD
  async transcribe(pcm16k, options = {}) {
    throw new Error(`${this.name}: transcribe() not implemented`);
  }

  // Pembersihan resource memori saat shutdown atau pergantian model
  async dispose() {
    this.isReady = false;
  }

  // Uji kesiapan hardware pada ucapan nyata (pcm16k = sample-indonesia-16k.wav, lihat loadReadinessPcm di hub.js).
  // Audio pendek/hening tidak representatif: encoder Whisper memproses jendela tetap, jadi RTF jadi berlipat.
  async testHardware(modelName, onProgress, pcm16k) {
    if (!(pcm16k instanceof Float32Array) || pcm16k.length === 0) {
      throw new Error('testHardware butuh PCM 16 kHz (Float32Array) dari loadReadinessPcm().');
    }
    if (!this.available) {
      return {
        engineId: this.id,
        engineName: this.name,
        deviceType: this.deviceType,
        model: modelName,
        supported: false,
        initMs: 0,
        decodeMs: 0,
        rtf: Infinity,
        error: 'Engine belum tersedia'
      };
    }

    const audioDurationS = pcm16k.length / 16000;

    const tInit0 = performance.now();
    try {
      await this.init(modelName, 'id', onProgress);
      const initMs = Math.round(performance.now() - tInit0);

      // Warm-up on 1 s so one-time costs (shader/kernel compile, first allocations) are not counted as speed.
      await this.transcribe(pcm16k.subarray(0, Math.min(pcm16k.length, 16000)), { language: 'id' });

      const tDec0 = performance.now();
      const { text } = await this.transcribe(pcm16k, { language: 'id' });
      const decodeMs = Math.round(performance.now() - tDec0);
      const rtf = Number((decodeMs / (audioDurationS * 1000)).toFixed(3));

      await this.dispose();
      return {
        engineId: this.id,
        engineName: this.name,
        deviceType: this.deviceType,
        model: modelName,
        supported: true,
        initMs,
        decodeMs,
        rtf,
        text,
        error: null
      };
    } catch (err) {
      try { await this.dispose(); } catch (disposeErr) {
        console.warn(`[${this.id}] dispose gagal setelah testHardware error:`, disposeErr);
      }
      return {
        engineId: this.id,
        engineName: this.name,
        deviceType: this.deviceType,
        model: modelName,
        supported: false,
        initMs: Math.round(performance.now() - tInit0),
        decodeMs: 0,
        rtf: Infinity,
        error: err.message || 'Gagal menguji hardware'
      };
    }
  }
}
