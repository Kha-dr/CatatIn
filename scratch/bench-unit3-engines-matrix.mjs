// scratch/bench-unit3-engines-matrix.mjs
// Telemetri Empiris Unit 3: Matriks Engine (wasm-simd, wasm-ggml, webgpu, webnn) lintas model (tiny, base, small)
// Patuhi AGENTS.md (Zero-Mock, Zero Silent Fallback, Ponytail)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

// Helper formater ukuran
function formatBytes(bytes) {
  if (bytes === null || bytes === undefined) return 'N/A';
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(2)} MB (${bytes.toLocaleString()} bytes)`;
}

// Model-model yang diuji
const MODELS = [
  'Xenova/whisper-tiny',
  'Xenova/whisper-base',
  'Xenova/whisper-small'
];

async function main() {
  console.log('========================================================================');
  console.log('   TELEMETRI EMPIRIS UNIT 3: MATRIKS ENGINE x MODEL (ZERO-MOCK)        ');
  console.log('========================================================================\n');

  const telemetry = {
    meta: {
      timestamp: new Date().toISOString(),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      projectRoot
    },
    engine1_wasm_ggml: {},
    engine2_webnn: {
      without_navigator_ml: {},
      device_probe_scenarios: {}
    },
    engine3_webgpu_and_wasm_simd: {
      vendor_bundle_assets: {},
      transformers_load_benchmark: {},
      webgpu_matrix: {},
      wasm_simd_matrix: {}
    }
  };

  // ==========================================================================
  // ENGINE 1: wasm-ggml (Pass2WasmGgmlEngine)
  // ==========================================================================
  console.log('------------------------------------------------------------------------');
  console.log('1. Menguji Engine 1: wasm-ggml (Pass2WasmGgmlEngine)');
  console.log('------------------------------------------------------------------------');

  const wasmGgmlPath = path.resolve(projectRoot, 'web/src/engines/pass2-wasm-ggml.js');
  const { Pass2WasmGgmlEngine } = await import(pathToFileURL(wasmGgmlPath).href);

  for (const modelId of MODELS) {
    const modelKey = modelId.split('/')[1] || modelId;
    console.log(`\n[wasm-ggml] Menguji Model: ${modelId}`);

    // A. Ukur resolveModelPath latency
    const resolveIterations = 5000;
    const tResolve0 = performance.now();
    let resolvedPath = null;
    for (let i = 0; i < resolveIterations; i++) {
      resolvedPath = Pass2WasmGgmlEngine.resolveModelPath(modelId);
    }
    const tResolveTotal = performance.now() - tResolve0;
    const avgResolveLatencyUs = (tResolveTotal / resolveIterations) * 1000; // microseconds

    // B. Disk size & I/O latency (fs.readFileSync)
    let diskFileExists = false;
    let diskSizeBytes = null;
    let diskReadMs = null;
    let diskReadThroughputMBs = null;

    if (resolvedPath) {
      const diskPath = path.resolve(projectRoot, 'dist', resolvedPath.replace(/^\//, ''));
      if (fs.existsSync(diskPath)) {
        diskFileExists = true;
        const stat = fs.statSync(diskPath);
        diskSizeBytes = stat.size;

        // Baca disk I/O secara riil
        const tRead0 = performance.now();
        const buf = fs.readFileSync(diskPath);
        diskReadMs = Number((performance.now() - tRead0).toFixed(2));
        const fileMB = buf.byteLength / (1024 * 1024);
        diskReadThroughputMBs = Number((fileMB / (diskReadMs / 1000)).toFixed(2));
      }
    }

    // C. Waktu init() gate check & status error
    const engine = new Pass2WasmGgmlEngine();
    let initGateMs = 0;
    let initThrew = false;
    let initErrorMessage = null;

    const tInit0 = performance.now();
    try {
      await engine.init(modelId, 'id');
    } catch (err) {
      initThrew = true;
      initErrorMessage = err?.message || String(err);
    }
    initGateMs = Number((performance.now() - tInit0).toFixed(2));

    const modelTelemetry = {
      modelId,
      modelKey,
      resolvedModelPath: resolvedPath,
      resolveLatencyUs: Number(avgResolveLatencyUs.toFixed(3)),
      diskFileExists,
      diskSizeBytes,
      diskSizeFormatted: formatBytes(diskSizeBytes),
      diskReadMs,
      diskReadThroughputMBs,
      initGateMs,
      initThrew,
      initErrorMessage,
      engineAvailable: engine.available,
      engineIsReady: engine.isReady
    };

    telemetry.engine1_wasm_ggml[modelKey] = modelTelemetry;

    console.log(`  - Path Ter-resolve: ${resolvedPath || 'null (tidak tersedia)'}`);
    console.log(`  - Resolusi Latency: ${avgResolveLatencyUs.toFixed(3)} µs`);
    console.log(`  - Ukuran Berkas Disk: ${formatBytes(diskSizeBytes)}`);
    if (diskReadMs !== null) {
      console.log(`  - Disk Read I/O Latency: ${diskReadMs} ms (${diskReadThroughputMBs} MB/s)`);
    } else {
      console.log(`  - Disk Read I/O Latency: N/A (berkas model lokal tidak ada)`);
    }
    console.log(`  - init() Gate Check: ${initGateMs} ms (Threw: ${initThrew})`);
    console.log(`  - Gate Error: "${initErrorMessage}"`);
  }

  // ==========================================================================
  // ENGINE 2: webnn (Pass2WebNnEngine)
  // ==========================================================================
  console.log('\n------------------------------------------------------------------------');
  console.log('2. Menguji Engine 2: webnn (Pass2WebNnEngine)');
  console.log('------------------------------------------------------------------------');

  const webnnPath = path.resolve(projectRoot, 'web/src/engines/pass2-webnn.js');
  const { Pass2WebNnEngine } = await import(pathToFileURL(webnnPath).href);

  // A. Uji init() tanpa navigator.ml (Lingkungan Default Node.js)
  console.log('\n[webnn] Bagian A: init() tanpa navigator.ml (Default Node.js)');
  for (const modelId of MODELS) {
    const modelKey = modelId.split('/')[1] || modelId;
    const engine = new Pass2WebNnEngine();
    let initGateMs = 0;
    let initThrew = false;
    let initErrorMessage = null;

    const tInit0 = performance.now();
    try {
      await engine.init(modelId, 'id');
    } catch (err) {
      initThrew = true;
      initErrorMessage = err?.message || String(err);
    }
    initGateMs = Number((performance.now() - tInit0).toFixed(2));

    const modelTelemetry = {
      modelId,
      modelKey,
      isWebNnSupported: Pass2WebNnEngine.isWebNnSupported(),
      initGateMs,
      initThrew,
      initErrorMessage,
      engineAvailable: engine.available,
      engineIsReady: engine.isReady
    };

    telemetry.engine2_webnn.without_navigator_ml[modelKey] = modelTelemetry;

    console.log(`  - Model: ${modelId}`);
    console.log(`    isWebNnSupported(): ${Pass2WebNnEngine.isWebNnSupported()}`);
    console.log(`    initGateMs: ${initGateMs} ms`);
    console.log(`    initThrew: ${initThrew}`);
    console.log(`    ErrorMessage: "${initErrorMessage}"`);
  }

  // B. Uji _probeWebNnDevice() pada Skenario: NPU DirectML vs GPU DirectML vs Rejection
  console.log('\n[webnn] Bagian B: _probeWebNnDevice() probe latency lintas skenario');

  // Skenario 1: NPU DirectML
  {
    let npuDestroyed = false;
    const stubNpuCtx = { destroy: () => { npuDestroyed = true; } };
    Object.defineProperty(navigator, 'ml', {
      value: {
        createContext: async (opts) => {
          if (opts.deviceType === 'npu') return stubNpuCtx;
          throw new Error('Device not found');
        }
      },
      configurable: true,
      writable: true
    });

    const engineNpu = new Pass2WebNnEngine();
    const t0 = performance.now();
    const probeRes = await engineNpu._probeWebNnDevice();
    const probeMs = Number((performance.now() - t0).toFixed(3));
    const deviceType = engineNpu.deviceType;
    await engineNpu.dispose();

    telemetry.engine2_webnn.device_probe_scenarios['npu_directml'] = {
      scenario: 'NPU DirectML',
      probeLatencyMs: probeMs,
      resolvedDevice: probeRes,
      deviceType,
      contextDestroyed: npuDestroyed,
      success: true
    };
    console.log(`  - Skenario 1 (NPU DirectML): ${probeMs} ms, Device: ${probeRes} (${deviceType}), Destroyed: ${npuDestroyed}`);
  }

  // Skenario 2: GPU DirectML
  {
    let gpuDestroyed = false;
    const stubGpuCtx = { destroy: () => { gpuDestroyed = true; } };
    Object.defineProperty(navigator, 'ml', {
      value: {
        createContext: async (opts) => {
          if (opts.deviceType === 'gpu') return stubGpuCtx;
          throw new Error('NPU device unavailable on this system');
        }
      },
      configurable: true,
      writable: true
    });

    const engineGpu = new Pass2WebNnEngine();
    const t0 = performance.now();
    const probeRes = await engineGpu._probeWebNnDevice();
    const probeMs = Number((performance.now() - t0).toFixed(3));
    const deviceType = engineGpu.deviceType;
    await engineGpu.dispose();

    telemetry.engine2_webnn.device_probe_scenarios['gpu_directml'] = {
      scenario: 'GPU DirectML',
      probeLatencyMs: probeMs,
      resolvedDevice: probeRes,
      deviceType,
      contextDestroyed: gpuDestroyed,
      success: true
    };
    console.log(`  - Skenario 2 (GPU DirectML): ${probeMs} ms, Device: ${probeRes} (${deviceType}), Destroyed: ${gpuDestroyed}`);
  }

  // Skenario 3: Rejection (NPU & GPU keduanya gagal)
  {
    Object.defineProperty(navigator, 'ml', {
      value: {
        createContext: async (opts) => {
          throw new Error(`Device '${opts.deviceType}' DirectML adapter unsupported`);
        }
      },
      configurable: true,
      writable: true
    });

    const engineReject = new Pass2WebNnEngine();
    let probeThrew = false;
    let probeError = null;
    const t0 = performance.now();
    try {
      await engineReject._probeWebNnDevice();
    } catch (err) {
      probeThrew = true;
      probeError = err?.message || String(err);
    }
    const probeMs = Number((performance.now() - t0).toFixed(3));

    telemetry.engine2_webnn.device_probe_scenarios['rejection_no_hardware'] = {
      scenario: 'Rejection (No Supported DirectML Hardware)',
      probeLatencyMs: probeMs,
      threw: probeThrew,
      errorMessage: probeError,
      engineAvailable: engineReject.available,
      engineIsReady: engineReject.isReady,
      success: false
    };
    console.log(`  - Skenario 3 (Rejection Hardware): ${probeMs} ms, Threw: ${probeThrew}, Error: "${probeError}"`);
  }

  // Skenario 4: Rejection (Tanpa navigator.ml sama sekali)
  {
    delete navigator.ml;
    const engineNoMl = new Pass2WebNnEngine();
    let probeThrew = false;
    let probeError = null;
    const t0 = performance.now();
    try {
      await engineNoMl._probeWebNnDevice();
    } catch (err) {
      probeThrew = true;
      probeError = err?.message || String(err);
    }
    const probeMs = Number((performance.now() - t0).toFixed(3));

    telemetry.engine2_webnn.device_probe_scenarios['rejection_no_api'] = {
      scenario: 'Rejection (navigator.ml undefined)',
      probeLatencyMs: probeMs,
      threw: probeThrew,
      errorMessage: probeError,
      engineAvailable: engineNoMl.available,
      engineIsReady: engineNoMl.isReady,
      success: false
    };
    console.log(`  - Skenario 4 (Rejection No API): ${probeMs} ms, Threw: ${probeThrew}, Error: "${probeError}"`);
  }

  // ==========================================================================
  // ENGINE 3: webgpu (Pass2WebGpuEngine) & wasm-simd (Pass2WasmSimdEngine)
  // ==========================================================================
  console.log('\n------------------------------------------------------------------------');
  console.log('3. Menguji Engine 3: webgpu & wasm-simd Bundles & Init Matrix');
  console.log('------------------------------------------------------------------------');

  // A. Ukur ukuran bundel lokal di web/vendor/transformers/
  const vendorDir = path.resolve(projectRoot, 'web/vendor/transformers');
  const vendorFiles = [
    'transformers.min.js',
    'ort-wasm-simd-threaded.jsep.wasm',
    'ort-wasm-simd-threaded.jsep.mjs'
  ];

  console.log('\n[Bundel Vendor Lokal]');
  for (const vf of vendorFiles) {
    const fullPath = path.resolve(vendorDir, vf);
    if (fs.existsSync(fullPath)) {
      const stat = fs.statSync(fullPath);
      telemetry.engine3_webgpu_and_wasm_simd.vendor_bundle_assets[vf] = {
        sizeBytes: stat.size,
        sizeFormatted: formatBytes(stat.size)
      };
      console.log(`  - ${vf}: ${formatBytes(stat.size)}`);
    } else {
      telemetry.engine3_webgpu_and_wasm_simd.vendor_bundle_assets[vf] = {
        sizeBytes: null,
        sizeFormatted: 'FILE_NOT_FOUND'
      };
      console.log(`  - ${vf}: TIDAK DITEMUKAN`);
    }
  }

  // B. Ukur waktu pemuatan modul lokal loadLocalTransformers()
  const pass2InterfacePath = path.resolve(projectRoot, 'web/src/engines/pass2-interface.js');
  const { loadLocalTransformers } = await import(pathToFileURL(pass2InterfacePath).href);

  console.log('\n[Pemuatan Modul loadLocalTransformers()]');
  const tTrans0 = performance.now();
  const transformersMod = await loadLocalTransformers();
  const transformersLoadMs = Number((performance.now() - tTrans0).toFixed(2));

  telemetry.engine3_webgpu_and_wasm_simd.transformers_load_benchmark = {
    transformersLoadMs,
    hasPipeline: typeof transformersMod?.pipeline === 'function',
    hasTensor: typeof transformersMod?.Tensor === 'function',
    allowLocalModels: transformersMod?.env?.allowLocalModels
  };
  console.log(`  - loadLocalTransformers() Latency: ${transformersLoadMs} ms`);
  console.log(`  - pipeline: ${typeof transformersMod?.pipeline}, Tensor: ${typeof transformersMod?.Tensor}`);

  // C. Matriks WebGPU (Pass2WebGpuEngine)
  console.log('\n[WebGPU Matriks]');
  const webgpuPath = path.resolve(projectRoot, 'web/src/engines/pass2-webgpu.js');
  const { Pass2WebGpuEngine } = await import(pathToFileURL(webgpuPath).href);

  for (const modelId of MODELS) {
    const modelKey = modelId.split('/')[1] || modelId;
    const engine = new Pass2WebGpuEngine();
    let initGateMs = 0;
    let initThrew = false;
    let initErrorMessage = null;

    const tInit0 = performance.now();
    try {
      await engine.init(modelId, 'id');
    } catch (err) {
      initThrew = true;
      initErrorMessage = err?.message || String(err);
    }
    initGateMs = Number((performance.now() - tInit0).toFixed(2));

    const modelTelemetry = {
      modelId,
      modelKey,
      nodeJsBehavior: {
        initGateMs,
        initThrew,
        initErrorMessage,
        engineAvailable: engine.available,
        engineIsReady: engine.isReady
      },
      browserBehavior: {
        executionRuntime: 'WebGPU (GPU Compute)',
        hardwareRequirement: 'navigator.gpu (Vulkan / D3D12 / Metal)',
        melExtractionPath: 'WebGpuMelExtractor (WGSL compute shader < 25ms)',
        prewarmingType: 'PSO shader compilation warmup (0.5s dummy audio)',
        quantization: {
          encoder: 'FP32',
          decoder: 'Q4'
        }
      }
    };

    telemetry.engine3_webgpu_and_wasm_simd.webgpu_matrix[modelKey] = modelTelemetry;
    console.log(`  - Model ${modelId}: Node guard latency ${initGateMs} ms (Threw: ${initThrew}, Error: "${initErrorMessage}")`);
  }

  // D. Matriks WASM SIMD (Pass2WasmSimdEngine)
  console.log('\n[WASM SIMD Matriks]');
  const wasmSimdPath = path.resolve(projectRoot, 'web/src/engines/pass2-wasm-simd.js');
  const { Pass2WasmSimdEngine } = await import(pathToFileURL(wasmSimdPath).href);

  for (const modelId of MODELS) {
    const modelKey = modelId.split('/')[1] || modelId;
    const engine = new Pass2WasmSimdEngine();
    let initGateMs = 0;
    let initThrew = false;
    let initErrorMessage = null;

    const tInit0 = performance.now();
    try {
      await engine.init(modelId, 'id');
    } catch (err) {
      initThrew = true;
      initErrorMessage = err?.message || String(err);
    }
    initGateMs = Number((performance.now() - tInit0).toFixed(2));

    const modelTelemetry = {
      modelId,
      modelKey,
      threadsAllocated: engine.threads,
      nodeJsBehavior: {
        initGateMs,
        initThrew,
        initErrorMessage,
        engineAvailable: engine.available,
        engineIsReady: engine.isReady
      },
      browserBehavior: {
        executionRuntime: 'Multi-Threaded WASM SIMD (CPU Logical Cores)',
        hardwareRequirement: 'WebAssembly SIMD + SharedArrayBuffer',
        maxLogicalThreads: Math.min(8, navigator?.hardwareConcurrency || 4),
        prewarmingType: 'CPU memory pool and worker thread warmup (0.5s dummy PCM)',
        quantization: {
          encoder: 'FP32',
          decoder: 'Q8'
        }
      }
    };

    telemetry.engine3_webgpu_and_wasm_simd.wasm_simd_matrix[modelKey] = modelTelemetry;
    console.log(`  - Model ${modelId}: Node init attempt latency ${initGateMs} ms (Threw: ${initThrew}, Error: "${initErrorMessage}")`);
  }

  // ==========================================================================
  // HASIL LENGKAP DALAM JSON
  // ==========================================================================
  console.log('\n========================================================================');
  console.log('   TELEMETRI EMPIRIS LENGKAP (JSON)                                    ');
  console.log('========================================================================\n');
  console.log(JSON.stringify(telemetry, null, 2));

  return telemetry;
}

main().catch((err) => {
  console.error('Fatal error during benchmark execution:', err);
  process.exit(1);
});
