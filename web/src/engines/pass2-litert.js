// engines/pass2-litert.js - LiteRT.js (TFLite WebGPU / XNNPACK) Finalizer Engine (Option F)
// Loads .tflite models via @litertjs/core vendor runtime (WebGPU ML Drift or WASM XNNPACK).

import { Pass2Engine, loadLocalTransformers } from './pass2-interface.js';
import { WebGpuMelExtractor, computeCpuMelSpectrogram } from './mel-spectrogram.js';

const WHISPER_PAD_TOKEN_ID = 50257;
const WHISPER_VOCAB_SIZE = 51865;
const WHISPER_MAX_DECODE_LEN = 128;
let litertLoadPromise = null;

// LiteRT.js loads its wasm glue with importScripts() whenever that function exists. In a module worker
// (asr-worker.js, readiness.worker.js) it exists but throws, so replace it with a synchronous fetch + global
// eval. In a worker the glue also resolves its .wasm against the worker URL, so point Module.locateFile at the
// wasm directory (createWasmLib passes self.Module to ModuleFactory). Load-time only: inference runs the same
// runtime, model and accelerator. Re-check both on LiteRT upgrades.
function enableImportScriptsInModuleWorker(wasmDirUrl) {
  if (typeof WorkerGlobalScope === 'undefined' || typeof importScripts !== 'function') return;
  try {
    importScripts(); // no-op in a classic worker
    return;
  } catch (err) {
    if (!(err instanceof TypeError)) throw err; // TypeError = module worker; anything else is a real failure
  }
  self.importScripts = (...urls) => {
    for (const url of urls) {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', String(url), false);
      xhr.send();
      if (xhr.status !== 200) throw new Error(`LiteRT.js: gagal memuat ${url} (HTTP ${xhr.status}).`);
      (0, eval)(`${xhr.responseText}\n//# sourceURL=${url}`);
    }
  };
  self.Module = { locateFile: (file) => new URL(file, wasmDirUrl).href };
}

function toTensorList(rawOutputs) {
  if (Array.isArray(rawOutputs)) return rawOutputs;
  if (rawOutputs && typeof rawOutputs.delete === 'function') return [rawOutputs];
  return Object.values(rawOutputs || {});
}

export class Pass2LiteRtEngine extends Pass2Engine {
  constructor() {
    super('litert', 'LiteRT.js (TFLite WebGPU / XNNPACK)', 'GPU/WASM (LiteRT)');
    this.available = true;
    this.compiledModel = null;
    this.litert = null;
    this.melExtractor = null;
    this.accelerator = null;
    this.tokenizer = null;
    this.isWhisperDualSig = false;
    this.currentModel = null;
    this.currentLanguage = 'id';
  }

  async init(modelName, language = 'id', onProgress = null, options = {}) {
    await this.dispose();

    const accelerator = options?.accelerator
      || ((typeof navigator !== 'undefined' && navigator.gpu) ? 'webgpu' : 'wasm');
    // App model ID -> local .tflite. ML Drift WebGPU rejects the i8 variant, so WebGPU gets f32 and WASM gets i8.
    if (modelName === 'Xenova/whisper-tiny') {
      modelName = accelerator === 'webgpu' ? '/models/whisper_tiny_30s_f32.tflite' : '/models/whisper_tiny_30s_i8.tflite';
    }
    if (typeof modelName !== 'string' || !/\.tflite(\?.*)?$/i.test(modelName.trim())) {
      throw new Error(
        'LiteRT.js membutuhkan Xenova/whisper-tiny atau URL/path model .tflite, bukan "' + modelName + '". Zero Silent Fallback aktif.'
      );
    }

    const mod = await import(new URL('../../vendor/litert/litert-core.mjs', import.meta.url).href);
    this.litert = mod;

    const wasmUrl = new URL('../../vendor/litert/wasm/', import.meta.url).href;
    if (!litertLoadPromise) {
      enableImportScriptsInModuleWorker(wasmUrl);
      litertLoadPromise = mod.loadLiteRt(wasmUrl).catch((err) => {
        litertLoadPromise = null;
        throw err;
      });
    }
    await litertLoadPromise;

    if (accelerator !== 'webgpu' && accelerator !== 'wasm') {
      throw new Error(`Accelerator LiteRT.js tidak dikenal: "${accelerator}".`);
    }
    this.accelerator = accelerator;
    this.deviceType = this.accelerator === 'webgpu' ? 'WebGPU (ML Drift)' : 'WASM (XNNPACK)';

    this.compiledModel = await mod.loadAndCompile(modelName, { accelerator: this.accelerator });
    this.isWhisperDualSig = Boolean(
      this.compiledModel?.signatures?.encode && this.compiledModel?.signatures?.decode
    );

    if (this.isWhisperDualSig) {
      const { AutoTokenizer } = await loadLocalTransformers();
      this.tokenizer = await AutoTokenizer.from_pretrained(
        options.tokenizerModel || 'Xenova/whisper-tiny'
      );
    }

    if (typeof navigator !== 'undefined' && navigator.gpu) {
      try {
        this.melExtractor = new WebGpuMelExtractor();
        await this.melExtractor.init();
      } catch (gpuErr) {
        console.warn('[Pass2LiteRT] WebGPU Mel tidak aktif, menggunakan CPU Mel Spectrogram:', gpuErr);
        this.melExtractor = null;
      }
    }

    await this.warmup();

    this.currentModel = modelName;
    this.currentLanguage = language || 'id';
    this.isReady = true;
  }

  async warmup() {
    if (!this.compiledModel || !this.litert) {
      throw new Error('Engine Pass 2 LiteRT.js belum terinisialisasi lengkap untuk warmup.');
    }

    const dummyData = new Float32Array(80 * 3000);
    const t = new this.litert.Tensor(dummyData, [1, 80, 3000]);
    let outputs = [];
    try {
      const rawOutputs = this.isWhisperDualSig
        ? await this.compiledModel.signatures.encode.run(t)
        : await this.compiledModel.run(t);
      outputs = toTensorList(rawOutputs);
    } finally {
      t.delete();
      outputs.forEach((o) => o?.delete?.());
    }
  }

  async transcribe(pcm16k, options = {}) {
    if (!this.isReady || !this.compiledModel || !this.litert) {
      throw new Error('Engine Pass 2 LiteRT.js belum siap.');
    }
    if (!pcm16k || !(pcm16k instanceof Float32Array) || pcm16k.length === 0) {
      return { text: '', latencyMs: 0, melLatencyMs: 0, modelLatencyMs: 0, backend: this.deviceType };
    }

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

    const t0Model = performance.now();
    const inputTensor = new this.litert.Tensor(melData, [1, 80, 3000]);

    if (this.isWhisperDualSig) {
      if (!this.tokenizer) {
        inputTensor.delete();
        throw new Error('LiteRT.js: tokenizer Whisper belum terinisialisasi.');
      }

      let encoderOutputs = [];
      let maskTensor = null;
      let tokens = [];
      // Per-step cost split: decoder run, GPU->CPU logits readback, JS argmax.
      const decodeProfile = { encodeMs: 0, steps: 0, decodeRunMs: 0, readbackMs: 0, argmaxMs: 0, readbackMB: 0 };

      try {
        const tEnc = performance.now();
        const rawEnc = await this.compiledModel.signatures.encode.run(inputTensor);
        decodeProfile.encodeMs = performance.now() - tEnc;
        encoderOutputs = toTensorList(rawEnc);
        const encoderHidden = encoderOutputs[0];
        if (!encoderHidden) {
          throw new Error('LiteRT.js: signature encode tidak menghasilkan tensor keluaran.');
        }

        const maskData = new Float32Array(WHISPER_MAX_DECODE_LEN * WHISPER_MAX_DECODE_LEN);
        for (let row = 0; row < WHISPER_MAX_DECODE_LEN; row++) {
          const rowOffset = row * WHISPER_MAX_DECODE_LEN;
          for (let col = row + 1; col < WHISPER_MAX_DECODE_LEN; col++) {
            maskData[rowOffset + col] = -1e9;
          }
        }
        maskTensor = new this.litert.Tensor(
          maskData,
          [1, 1, WHISPER_MAX_DECODE_LEN, WHISPER_MAX_DECODE_LEN]
        );

        const langTag = (options.language || this.currentLanguage) === 'en' ? '<|en|>' : '<|id|>';
        const promptIds = Array.from(
          this.tokenizer.encode('<|startoftranscript|>' + langTag + '<|transcribe|><|notimestamps|>', {
            add_special_tokens: false
          })
        );
        tokens = [...promptIds];
        const maxNewTokens = Math.min(
          options.maxNewTokens || 48,
          WHISPER_MAX_DECODE_LEN - promptIds.length
        );
        const tokenBuf = new Int32Array(WHISPER_MAX_DECODE_LEN);

        for (let step = 0; step < maxNewTokens; step++) {
          tokenBuf.fill(WHISPER_PAD_TOKEN_ID);
          for (let i = 0; i < tokens.length; i++) {
            tokenBuf[i] = tokens[i];
          }

          const tokenTensor = new this.litert.Tensor(tokenBuf, [1, WHISPER_MAX_DECODE_LEN], 'int32');
          let decOutputs = [];
          let cpuOut = null;
          let nextId = WHISPER_PAD_TOKEN_ID;

          try {
            const tRun = performance.now();
            const rawDec = await this.compiledModel.signatures.decode.run({
              args_0: encoderHidden,
              args_1: tokenTensor,
              args_2: maskTensor
            });
            decOutputs = toTensorList(rawDec);
            if (!decOutputs.length || !decOutputs[0]) {
              throw new Error('LiteRT.js: signature decode tidak menghasilkan tensor keluaran.');
            }
            const tRead = performance.now();
            // On WebGPU run() may return before the GPU finishes; this wait then includes that compute.
            cpuOut = await decOutputs[0].moveTo('wasm');
            const logits = cpuOut.toTypedArray();
            const tArg = performance.now();
            decodeProfile.decodeRunMs += tRead - tRun;
            decodeProfile.readbackMs += tArg - tRead;
            decodeProfile.readbackMB += logits.byteLength / 1048576;
            decodeProfile.steps++;
            const pos = tokens.length - 1;
            const offset = pos * WHISPER_VOCAB_SIZE;
            let maxVal = -Infinity;
            let maxIdx = WHISPER_PAD_TOKEN_ID;
            for (let v = 0; v < WHISPER_VOCAB_SIZE; v++) {
              const val = logits[offset + v];
              if (val > maxVal) {
                maxVal = val;
                maxIdx = v;
              }
            }
            nextId = maxIdx;
            decodeProfile.argmaxMs += performance.now() - tArg;
          } finally {
            tokenTensor.delete();
            decOutputs.forEach((o) => o?.delete?.());
            cpuOut?.delete?.();
          }

          if (nextId === WHISPER_PAD_TOKEN_ID) {
            break;
          }
          tokens.push(nextId);
        }
      } finally {
        inputTensor.delete();
        encoderOutputs.forEach((o) => o?.delete?.());
        maskTensor?.delete?.();
      }

      const modelLatencyMs = Math.round(performance.now() - t0Model);
      const text = this.tokenizer.decode(tokens, { skip_special_tokens: true }).trim();
      const latencyMs = Math.round(performance.now() - start);

      for (const k of ['encodeMs', 'decodeRunMs', 'readbackMs', 'argmaxMs', 'readbackMB']) {
        decodeProfile[k] = Math.round(decodeProfile[k] * 10) / 10;
      }

      return {
        text,
        latencyMs,
        melLatencyMs,
        modelLatencyMs,
        decodeProfile,
        backend: this.deviceType
      };
    }

    let outputs = [];
    let cpuOutput = null;
    let typedArray;

    try {
      const rawOutputs = await this.compiledModel.run(inputTensor);
      outputs = toTensorList(rawOutputs);
      if (!outputs.length || !outputs[0]) {
        throw new Error('LiteRT.js: model .tflite tidak menghasilkan tensor keluaran.');
      }
      cpuOutput = await outputs[0].moveTo('wasm');
      typedArray = cpuOutput.toTypedArray();
    } finally {
      inputTensor.delete();
      outputs.forEach((o) => o?.delete?.());
      cpuOutput?.delete?.();
    }

    const modelLatencyMs = Math.round(performance.now() - t0Model);

    if (typeof options.decode !== 'function') {
      throw new Error(
        'LiteRT.js: inferensi tensor berhasil (' + typedArray.length + ' elemen), tetapi model .tflite belum dilengkapi fungsi decode/tokenizer teks.'
      );
    }

    const decoded = await options.decode(typedArray);
    const text = decoded == null ? '' : String(decoded).trim();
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
    if (this.compiledModel) {
      try {
        this.compiledModel.delete?.();
      } catch (err) {
        console.warn('[Pass2LiteRT] Gagal melepaskan compiledModel:', err);
      }
      this.compiledModel = null;
    }
    if (this.melExtractor) {
      try {
        this.melExtractor.dispose?.();
      } catch (err) {
        console.warn('[Pass2LiteRT] Gagal melepaskan melExtractor:', err);
      }
      this.melExtractor = null;
    }
    this.litert = null;
    this.accelerator = null;
    this.tokenizer = null;
    this.isWhisperDualSig = false;
    this.currentModel = null;
    this.isReady = false;
  }
}
