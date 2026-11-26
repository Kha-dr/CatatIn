// engines/pass2-webnn-gpu.js - WebNN GPU DirectML FP32 Finalizer Engine
// Dedicated WebNN GPU backend via W3C WebNN API (navigator.ml).

import { Pass2Engine, resolveWhisperLanguage, loadLocalTransformers } from './pass2-interface.js';
import { computeCpuMelSpectrogram, WebGpuMelExtractor } from './mel-spectrogram.js';

export class Pass2WebNnGpuEngine extends Pass2Engine {
  constructor() {
    super('webnn-gpu', 'WebNN GPU (OS DirectML FP32)', 'GPU (OS-DirectML)');
    this.available = Pass2WebNnGpuEngine.isSupported();
    this.transcriber = null;
    this.currentModel = null;
    this.currentLanguage = 'id';
    this.melExtractor = null;
    this.TensorClass = null;
    this.mlContext = null;
  }

  static isSupported() {
    return (
      typeof navigator !== 'undefined' &&
      Boolean(navigator.ml) &&
      typeof navigator.ml.createContext === 'function'
    );
  }

  async init(modelName = 'Xenova/whisper-tiny', language = 'id', onProgress = null) {
    await this.dispose();

    if (!modelName || typeof modelName !== 'string' || modelName === 'none') {
      this.isReady = false;
      throw new Error(`Model Whisper tidak valid untuk WebNN GPU: "${modelName}".`);
    }

    if (!Pass2WebNnGpuEngine.isSupported()) {
      this.available = false;
      this.isReady = false;
      throw new Error(
        'Engine Pass 2 WebNN GPU (DirectML FP32) belum tersedia: navigator.ml tidak aktif di lingkungan ini (aktifkan chrome://flags/#web-machine-learning-neural-network). Zero Silent Fallback aktif.'
      );
    }

    try {
      const ctx = await navigator.ml.createContext({
        deviceType: 'gpu',
        powerPreference: 'high-performance'
      });
      if (!ctx) {
        throw new Error('navigator.ml.createContext mengembalikan konteks kosong.');
      }
      this.mlContext = ctx;
    } catch (gpuErr) {
      this.available = false;
      this.isReady = false;
      throw new Error(
        `Engine Pass 2 WebNN GPU (DirectML FP32) gagal membuat konteks GPU (${gpuErr?.message || String(gpuErr)}). Zero Silent Fallback aktif.`
      );
    }

    this.currentModel = modelName;
    this.currentLanguage = language || 'id';

    const { pipeline, Tensor } = await loadLocalTransformers();
    this.TensorClass = Tensor;

    this.transcriber = await pipeline('automatic-speech-recognition', modelName, {
      device: 'webnn-gpu',
      dtype: 'fp32',
      progress_callback: (info) => {
        if (onProgress && info.status === 'progress' && typeof info.progress === 'number') {
          onProgress(info);
        }
      }
    });

    if (typeof navigator !== 'undefined' && navigator.gpu) {
      try {
        const feFilters = this.transcriber?.processor?.feature_extractor?.config?.mel_filters;
        this.melExtractor = new WebGpuMelExtractor();
        await this.melExtractor.init(null, feFilters);
      } catch (gpuErr) {
        console.warn('[Pass2WebNNGpu] WebGPU Mel tidak aktif, menggunakan CPU Mel Spectrogram:', gpuErr);
        this.melExtractor = null;
      }
    }

    await this.warmup();
    this.available = true;
    this.isReady = true;
  }

  async warmup() {
    if (!this.transcriber || !this.TensorClass || !this.transcriber.model) {
      throw new Error('Engine Pass 2 WebNN GPU (DirectML FP32) belum terinisialisasi lengkap untuk warmup.');
    }

    const dummyPcm = new Float32Array(8000);
    if (this.melExtractor && this.melExtractor.isReady) {
      await this.melExtractor.extract(dummyPcm);
    } else {
      computeCpuMelSpectrogram(dummyPcm);
    }

    const dummyFeatures = new this.TensorClass('float32', new Float32Array(80 * 3000), [1, 80, 3000]);
    const warmupTimeoutMs = 25000;
    let timerId = null;
    try {
      await Promise.race([
        this.transcriber.model.generate({
          input_features: dummyFeatures,
          max_new_tokens: 1,
          temperature: 0.0,
          task: 'transcribe'
        }),
        new Promise((_, reject) => {
          timerId = setTimeout(() => {
            reject(new Error(`WebNN GPU warmup timeout (>${warmupTimeoutMs}ms) pada webnn-gpu — driver DirectML macet pada graf dinamis Whisper.`));
          }, warmupTimeoutMs);
        })
      ]);
    } finally {
      if (timerId !== null) clearTimeout(timerId);
    }
  }

  async transcribe(pcm16k, options = {}) {
    if (!this.isReady || !this.transcriber || !this.TensorClass || !this.transcriber.model) {
      throw new Error('Engine Pass 2 WebNN GPU (DirectML FP32) belum tersedia.');
    }
    if (!pcm16k || !(pcm16k instanceof Float32Array) || pcm16k.length === 0) {
      return { text: '', latencyMs: 0, melLatencyMs: 0, modelLatencyMs: 0, backend: this.deviceType };
    }

    const whisperLang = resolveWhisperLanguage(options.language || this.currentLanguage);
    const start = performance.now();

    let melData;
    let melLatencyMs = 0;
    const t0Mel = performance.now();
    if (this.melExtractor && this.melExtractor.isReady) {
      const melRes = await this.melExtractor.extract(pcm16k);
      melData = melRes.data;
      melLatencyMs = melRes.latencyMs || Math.round(performance.now() - t0Mel);
    } else {
      const melRes = computeCpuMelSpectrogram(pcm16k);
      melData = melRes.data;
      melLatencyMs = melRes.latencyMs || Math.round(performance.now() - t0Mel);
    }

    const inputFeaturesTensor = new this.TensorClass('float32', melData, [1, 80, 3000]);
    const genOpts = {
      input_features: inputFeaturesTensor,
      max_new_tokens: options.maxNewTokens || 64,
      num_beams: 1,
      temperature: 0.0,
      task: 'transcribe'
    };
    if (whisperLang) genOpts.language = whisperLang;

    const t0Model = performance.now();
    const outputTokens = await this.transcriber.model.generate(genOpts);
    const modelLatencyMs = Math.round(performance.now() - t0Model);

    const decoded = this.transcriber.tokenizer.batch_decode(outputTokens, { skip_special_tokens: true });
    const text = (decoded && decoded[0]) ? decoded[0].trim() : '';
    const latencyMs = Math.round(performance.now() - start);

    return {
      text,
      latencyMs,
      melLatencyMs,
      modelLatencyMs,
      backend: this.deviceType
    };
  }

  async dispose() {
    if (this.melExtractor) {
      try {
        this.melExtractor.dispose();
      } catch (err) {
        console.warn('[Pass2WebNNGpu] Gagal melepaskan melExtractor:', err);
      }
      this.melExtractor = null;
    }
    if (this.transcriber) {
      try {
        if (typeof this.transcriber.dispose === 'function') {
          await this.transcriber.dispose();
        } else if (this.transcriber.model && typeof this.transcriber.model.dispose === 'function') {
          await this.transcriber.model.dispose();
        }
      } catch (err) {
        console.warn('[Pass2WebNNGpu] Gagal melepaskan transcriber:', err);
      }
      this.transcriber = null;
    }
    if (this.mlContext && typeof this.mlContext.destroy === 'function') {
      try {
        this.mlContext.destroy();
      } catch (err) {
        console.warn('[Pass2WebNNGpu] Gagal menghancurkan mlContext:', err);
      }
    }
    this.mlContext = null;
    this.TensorClass = null;
    this.isReady = false;
  }
}
