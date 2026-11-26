// engines/pass2-webnn.js - WebNN OS-Native Finalizer Engine (Option B)
// DirectML on Windows, CoreML on macOS, or NPU via W3C WebNN API (navigator.ml).

import { Pass2Engine, resolveWhisperLanguage, loadLocalTransformers } from './pass2-interface.js';
import { computeCpuMelSpectrogram, WebGpuMelExtractor } from './mel-spectrogram.js';

export class Pass2WebNnEngine extends Pass2Engine {
  constructor() {
    super('webnn', 'WebNN (OS DirectML / NPU Native)', 'NPU/OS-DirectML');
    this.available = Pass2WebNnEngine.isWebNnSupported();
    this.transcriber = null;
    this.currentModel = null;
    this.currentLanguage = 'id';
    this.melExtractor = null;
    this.TensorClass = null;
    this.webnnDevice = null;
    this.mlContext = null;
  }

  static isWebNnSupported() {
    return (
      typeof navigator !== 'undefined' &&
      Boolean(navigator.ml) &&
      typeof navigator.ml.createContext === 'function'
    );
  }

  async _probeWebNnDevice() {
    if (!Pass2WebNnEngine.isWebNnSupported()) {
      this.available = false;
      this.isReady = false;
      throw new Error(
        'Engine Pass 2 WebNN (DirectML Native) belum tersedia: navigator.ml tidak aktif di lingkungan ini (aktifkan chrome://flags/#web-machine-learning-neural-network). Zero Silent Fallback aktif.'
      );
    }

    const errors = [];
    // 1. Prioritaskan NPU (low-power DirectML NPU)
    try {
      const ctx = await navigator.ml.createContext({
        deviceType: 'npu',
        powerPreference: 'low-power'
      });
      if (ctx) {
        this.mlContext = ctx;
        this.deviceType = 'NPU (OS-DirectML)';
        return 'webnn-npu';
      }
    } catch (npuErr) {
      errors.push(`npu: ${npuErr?.message || String(npuErr)}`);
    }

    // 2. Coba GPU DirectML (high-performance DirectML GPU)
    try {
      const ctx = await navigator.ml.createContext({
        deviceType: 'gpu',
        powerPreference: 'high-performance'
      });
      if (ctx) {
        this.mlContext = ctx;
        this.deviceType = 'GPU (OS-DirectML)';
        return 'webnn-gpu';
      }
    } catch (gpuErr) {
      errors.push(`gpu: ${gpuErr?.message || String(gpuErr)}`);
    }

    // Dilarang fallback ke CPU ('webnn-cpu' / 'wasm') secara diam-diam
    this.available = false;
    this.isReady = false;
    throw new Error(
      `Engine Pass 2 WebNN (DirectML Native) gagal membuat konteks akselerator NPU/GPU (${errors.join('; ')}). Zero Silent Fallback aktif.`
    );
  }

  async init(modelName = 'Xenova/whisper-tiny', language = 'id', onProgress = null) {
    await this.dispose();

    if (!modelName || typeof modelName !== 'string' || modelName === 'none') {
      this.isReady = false;
      throw new Error(`Model Whisper tidak valid untuk WebNN: "${modelName}".`);
    }

    const resolvedDevice = await this._probeWebNnDevice();
    this.webnnDevice = resolvedDevice;
    this.currentModel = modelName;
    this.currentLanguage = language || 'id';

    const { pipeline, Tensor } = await loadLocalTransformers();
    this.TensorClass = Tensor;

    this.transcriber = await pipeline('automatic-speech-recognition', modelName, {
      device: resolvedDevice,
      dtype: {
        encoder_model: 'fp32',
        decoder_model_merged: 'q4'
      },
      session_options: {
        freeDimensionOverrides: {
          batch_size: 1,
          feature_size: 80,
          encoder_sequence_length: 3000
        }
      },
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
        console.warn('[Pass2WebNN] WebGPU Mel tidak aktif, menggunakan CPU Mel Spectrogram:', gpuErr);
        this.melExtractor = null;
      }
    }

    await this.warmup();
    this.available = true;
    this.isReady = true;
  }

  async warmup() {
    if (!this.transcriber || !this.TensorClass || !this.transcriber.model) {
      throw new Error('Engine Pass 2 WebNN (DirectML Native) belum terinisialisasi lengkap untuk warmup.');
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
            reject(new Error(`WebNN warmup timeout (>${warmupTimeoutMs}ms) pada ${this.webnnDevice || 'webnn'} — driver DirectML macet pada graf dinamis Whisper.`));
          }, warmupTimeoutMs);
        })
      ]);
    } finally {
      if (timerId !== null) clearTimeout(timerId);
    }
  }

  async transcribe(pcm16k, options = {}) {
    if (!this.isReady || !this.transcriber || !this.TensorClass || !this.transcriber.model) {
      throw new Error('Engine Pass 2 WebNN (DirectML Native) belum tersedia.');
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
        console.warn('[Pass2WebNN] Gagal melepaskan melExtractor:', err);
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
        console.warn('[Pass2WebNN] Gagal melepaskan transcriber:', err);
      }
      this.transcriber = null;
    }
    if (this.mlContext && typeof this.mlContext.destroy === 'function') {
      try {
        this.mlContext.destroy();
      } catch (err) {
        console.warn('[Pass2WebNN] Gagal menghancurkan mlContext:', err);
      }
    }
    this.mlContext = null;
    this.webnnDevice = null;
    this.TensorClass = null;
    this.isReady = false;
  }
}
