// workers/readiness.worker.js - Dedicated Module Web Worker for Pass 2 Hardware Readiness Test
// Executes hardware readiness micro-benchmarks in an isolated thread to prevent memory bloat
// and ensure independent ONNX Runtime Web thread pool / WebGPU device states.

import { createPass2Engine } from '../engines/hub.js';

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
      });
      self.postMessage({ type: 'RESULT', result: res });
    } catch (err) {
      self.postMessage({
        type: 'ERROR',
        error: err.message || String(err)
      });
    }
  }
};
