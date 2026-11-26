// workers/readiness.worker.js - Dedicated Module Web Worker for Pass 2 Hardware Readiness Test
// Executes hardware readiness micro-benchmarks in an isolated thread to prevent memory bloat
// and ensure independent ONNX Runtime Web thread pool / WebGPU device states.

import { createPass2Engine, loadReadinessPcm } from '../engines/hub.js';

// Runtime failures inside engine promises (e.g. WebNN NPU "memory access out of bounds") never
// reach the try/catch below nor worker.onerror; report them so the readiness test cannot hang.
self.onunhandledrejection = (e) => {
  const reason = e.reason;
  self.postMessage({ type: 'ERROR', error: (reason && reason.message) || String(reason) });
};

self.onmessage = async (e) => {
  const { type, engineId, modelName } = e.data || {};
  if (type === 'TEST_MODEL') {
    try {
      const engine = createPass2Engine(engineId);
      if (!engine.available) {
        self.postMessage({
          type: 'RESULT',
          result: {
            engineId,
            model: modelName,
            available: false,
            supported: false,
            rtf: Infinity,
            reason: 'Belum tersedia'
          }
        });
        return;
      }

      const res = await engine.testHardware(modelName, (msg) => {
        self.postMessage({ type: 'PROGRESS', message: msg });
      }, await loadReadinessPcm());
      self.postMessage({ type: 'RESULT', result: res });
    } catch (err) {
      self.postMessage({
        type: 'ERROR',
        error: err.message || String(err)
      });
    }
  }
};
