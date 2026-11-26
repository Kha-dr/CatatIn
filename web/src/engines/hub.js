// engines/hub.js - Pass 2 Engine Coordinator & Factory
// Provides unified engine switching with zero-refactoring architecture for the main application.

import { Pass2WebGpuEngine } from './pass2-webgpu.js';
import { Pass2WasmSimdEngine } from './pass2-wasm-simd.js';
import { Pass2WebNnEngine } from './pass2-webnn.js';
import { Pass2WebNnGpuEngine } from './pass2-webnn-gpu.js';
import { Pass2WasmGgmlEngine } from './pass2-wasm-ggml.js';
import { Pass2LiteRtEngine } from './pass2-litert.js';

// Whisper models each engine serves, small -> large. Single source for the settings UI, setEngine and onboarding.
// wasm-simd: Base/Small dropped (RTF up to 7.5x, truncated output). wasm-ggml maps base/small to ggml-*-id-q8_0.bin,
// litert maps tiny to whisper_tiny_30s_{f32,i8}.tflite. WebNN: only Tiny has been measured.
export const PASS2_MODELS = {
  'webgpu': ['Xenova/whisper-tiny', 'Xenova/whisper-base', 'Xenova/whisper-small'],
  'wasm-simd': ['Xenova/whisper-tiny'],
  'litert': ['Xenova/whisper-tiny'],
  'wasm-ggml': ['Xenova/whisper-base', 'Xenova/whisper-small'],
  'webnn-gpu': ['Xenova/whisper-tiny'],
  'webnn': ['Xenova/whisper-tiny']
};

// Onboarding candidates. Excluded: the experimental WebNN pair (NPU hangs; README Watch List) and litert,
// whose runtime calls importScripts(), which module workers (readiness.worker.js, asr-worker.js) do not have.
const READINESS_ENGINES = ['webgpu', 'wasm-ggml', 'wasm-simd'];
const REALTIME_MAX_RTF = 1.0;   // Pass 2 must keep up with speech
const NEXT_MODEL_MAX_RTF = 0.5; // a larger model is ~2x slower; only try it when the smaller one has that headroom

// Ground truth of sample-indonesia-16k.wav.
const READINESS_REFERENCE = 'republik indonesia jakarta surabaya pancasila';

function normalizeWords(text) {
  return String(text || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
}

// Share of reference words recognised in order (word LCS / reference length), 0..1.
export function readinessAccuracy(text) {
  const ref = normalizeWords(READINESS_REFERENCE);
  const hyp = normalizeWords(text);
  const dp = Array.from({ length: ref.length + 1 }, () => new Array(hyp.length + 1).fill(0));
  for (let i = 1; i <= ref.length; i++) {
    for (let j = 1; j <= hyp.length; j++) {
      dp[i][j] = ref[i - 1] === hyp[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return Number((dp[ref.length][hyp.length] / ref.length).toFixed(2));
}

// Longest legitimate silent stretch observed: WebNN graph compile, ~60 s (Chrome 158).
const READINESS_IDLE_TIMEOUT_MS = 180000;

// Readiness test audio: 6.1 s of real Indonesian speech (same sample as benchmark.html).
export async function loadReadinessPcm() {
  const url = new URL('../../sample-indonesia-16k.wav', import.meta.url);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Gagal memuat audio uji readiness (${res.status}): ${url}`);
  const view = new DataView(await res.arrayBuffer());
  const channels = view.getUint16(22, true);
  const sampleRate = view.getUint32(24, true);
  const bits = view.getUint16(34, true);
  if (channels !== 1 || sampleRate !== 16000 || bits !== 16) {
    throw new Error(`Audio uji readiness harus mono 16 kHz PCM16 (didapat ${channels} ch, ${sampleRate} Hz, ${bits} bit).`);
  }
  const n = Math.floor((view.byteLength - 44) / 2);
  const pcm = new Float32Array(n);
  for (let i = 0; i < n; i++) pcm[i] = view.getInt16(44 + i * 2, true) / 32768;
  return pcm;
}

export function createPass2Engine(engineId) {
  switch (engineId) {
    case 'wasm-simd':
      return new Pass2WasmSimdEngine();
    case 'webnn':
      return new Pass2WebNnEngine();
    case 'webnn-gpu':
      return new Pass2WebNnGpuEngine();
    case 'wasm-ggml':
      return new Pass2WasmGgmlEngine();
    case 'litert':
      return new Pass2LiteRtEngine();
    case 'webgpu':
      return new Pass2WebGpuEngine();
    default:
      throw new Error(`Engine Pass 2 tidak dikenal: ${engineId}`);
  }
}

export class Pass2Hub {
  constructor() {
    this.activeEngine = null;
    this.activeEngineId = 'webgpu';
    this.currentModel = 'Xenova/whisper-tiny';
    this.currentLanguage = 'id';
  }

  createEngineInstance(engineId) {
    return createPass2Engine(engineId);
  }

  async setEngine(engineId, { model, language }, onProgress = null) {
    const targetModel = model || this.currentModel;
    const targetLang = language || this.currentLanguage;

    // Jika engine dan model sama dan sudah ready, tidak perlu re-init
    if (this.activeEngine &&
        this.activeEngineId === engineId &&
        this.currentModel === targetModel &&
        this.activeEngine.isReady) {
      return this.activeEngine;
    }

    if (this.activeEngine) {
      await this.activeEngine.dispose();
      this.activeEngine = null;
    }

    this.activeEngineId = engineId;
    this.currentModel = targetModel;
    this.currentLanguage = targetLang;

    if (targetModel === 'none') {
      return null;
    }

    // Known Whisper sizes must be served by this engine; a custom HF model ID passes through to the engine.
    const knownSizes = new Set(Object.values(PASS2_MODELS).flat());
    if (knownSizes.has(targetModel) && !(PASS2_MODELS[engineId] || []).includes(targetModel)) {
      throw new Error(`Engine Pass 2 "${engineId}" tidak menyediakan ${targetModel} (tersedia: ${(PASS2_MODELS[engineId] || []).join(', ') || '-'}).`);
    }

    const engine = this.createEngineInstance(engineId);
    await engine.init(targetModel, targetLang, onProgress);
    this.activeEngine = engine;

    return this.activeEngine;
  }

  async transcribe(pcm16k, options = {}) {
    if (!this.activeEngine || !this.activeEngine.isReady) {
      throw new Error(`Engine Pass 2 (${this.activeEngineId}) belum siap.`);
    }
    return await this.activeEngine.transcribe(pcm16k, options);
  }

  getActiveEngineInfo() {
    if (!this.activeEngine) {
      return {
        id: this.activeEngineId,
        name: 'None',
        deviceType: 'None',
        available: false,
        isReady: false
      };
    }
    return {
      id: this.activeEngine.id,
      name: this.activeEngine.name,
      deviceType: this.activeEngine.deviceType,
      available: this.activeEngine ? this.activeEngine.available : false,
      isReady: this.activeEngine.isReady
    };
  }

  async runModelTestInWorker(engineId, modelName, onProgress = null) {
    if (typeof Worker === 'undefined') {
      try {
        const engine = this.createEngineInstance(engineId);
        return await engine.testHardware(modelName, onProgress, await loadReadinessPcm());
      } catch (err) {
        return {
          engineId,
          model: modelName,
          supported: false,
          initMs: 0,
          decodeMs: 0,
          rtf: Infinity,
          error: err.message || String(err)
        };
      }
    }

    return new Promise((resolve) => {
      let worker = null;
      let settled = false;

      const terminate = () => {
        if (worker) {
          try {
            worker.terminate();
          } catch (err) {
            console.warn('[Pass2Hub] Gagal menghentikan worker:', err);
          }
          worker = null;
        }
      };

      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(idleTimer);
        terminate();
        resolve(result);
      };

      // Idle timeout, reset by every PROGRESS message: a slow model download keeps reporting progress,
      // a hung engine (seen: WebNN NPU on DirectML, Chrome 158) goes silent and would block onboarding forever.
      let idleTimer = null;
      const armIdleTimer = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => finish({
          engineId,
          model: modelName,
          supported: false,
          initMs: 0,
          decodeMs: 0,
          rtf: Infinity,
          error: `Tidak ada progres > ${READINESS_IDLE_TIMEOUT_MS / 1000}s (engine macet)`
        }), READINESS_IDLE_TIMEOUT_MS);
      };

      try {
        worker = new Worker(new URL('../workers/readiness.worker.js', import.meta.url), { type: 'module' });
      } catch (err) {
        resolve({
          engineId,
          model: modelName,
          supported: false,
          initMs: 0,
          decodeMs: 0,
          rtf: Infinity,
          error: `Gagal membuat readiness worker: ${err.message || String(err)}`
        });
        return;
      }

      worker.onmessage = (e) => {
        const data = e.data || {};
        if (data.type === 'PROGRESS') {
          armIdleTimer();
          if (typeof onProgress === 'function') {
            try {
              onProgress(data.message);
            } catch (err) {
              console.warn('[Pass2Hub] onProgress callback error:', err);
            }
          }
        } else if (data.type === 'RESULT') {
          finish(data.result);
        } else if (data.type === 'ERROR') {
          finish({
            engineId,
            model: modelName,
            supported: false,
            initMs: 0,
            decodeMs: 0,
            rtf: Infinity,
            error: data.error || 'Worker test error'
          });
        }
      };

      worker.onerror = (err) => {
        finish({
          engineId,
          model: modelName,
          supported: false,
          initMs: 0,
          decodeMs: 0,
          rtf: Infinity,
          error: (err && err.message) || 'Worker thread execution error'
        });
      };

      armIdleTimer();
      worker.postMessage({ type: 'TEST_MODEL', engineId, modelName });
    });
  }

  async runReadinessTests(onProgress = null) {
    const results = [];

    const notify = (stepInfo) => {
      if (typeof onProgress === 'function') {
        try {
          onProgress(stepInfo);
        } catch (err) {
          console.warn('[Pass2Hub] notify callback error:', err);
        }
      }
    };

    for (const engineId of READINESS_ENGINES) {
      const probe = this.createEngineInstance(engineId);
      if (!probe.available) continue;

      // Models per engine are ordered small -> large; a larger model is only tried when the smaller one has headroom.
      for (const model of PASS2_MODELS[engineId]) {
        notify({ engineId, engineName: probe.name, model });
        const res = await this.runModelTestInWorker(engineId, model, (msg) => {
          notify({ engineId, engineName: probe.name, model, progress: msg });
        });
        if (!res.engineName) res.engineName = probe.name;
        if (!res.deviceType) res.deviceType = probe.deviceType;
        res.accuracy = res.supported ? readinessAccuracy(res.text) : 0;
        results.push(res);
        if (!res.supported || res.rtf >= NEXT_MODEL_MAX_RTF) break;
      }
    }

    return {
      results,
      recommendation: this.computeRecommendation(results)
    };
  }

  // Real-time first (RTF < 1), then accuracy on the reference sentence, then speed.
  computeRecommendation(results) {
    const valid = results.filter(r => r && r.supported && Number.isFinite(r.rtf));
    if (valid.length === 0) {
      return {
        pass2Engine: 'wasm-simd',
        whisperModel: 'Xenova/whisper-tiny',
        rtf: null,
        accuracy: null,
        supported: false,
        slowHardwareWarning: true,
        warning: 'Tidak ada kandidat engine yang lolos uji kesiapan hardware.'
      };
    }

    const realtime = valid.filter(r => r.rtf < REALTIME_MAX_RTF);
    if (realtime.length === 0) {
      const fastest = [...valid].sort((a, b) => a.rtf - b.rtf)[0];
      return {
        pass2Engine: fastest.engineId,
        whisperModel: fastest.model,
        rtf: fastest.rtf,
        accuracy: fastest.accuracy,
        supported: false,
        slowHardwareWarning: true,
        warning: `Tidak ada engine yang real-time; memakai yang tercepat (RTF ${fastest.rtf}x).`
      };
    }

    const best = [...realtime].sort((a, b) => (b.accuracy - a.accuracy) || (a.rtf - b.rtf))[0];
    return {
      pass2Engine: best.engineId,
      whisperModel: best.model,
      rtf: best.rtf,
      accuracy: best.accuracy,
      supported: true,
      slowHardwareWarning: false
    };
  }
}
