// tests/verify-webnn.mjs
// Independent whitebox verification script for WebNN (DirectML / NPU Native) adapter (#3)
// Strictly enforces AGENTS.md (Zero-Mock, Zero Silent Fallback, Ponytail)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const results = {
  gate1: { name: 'Gate 1 (Anti-Mock & Static Contract Check)', passed: false, checks: [] },
  gate2: { name: 'Gate 2 (Zero Silent Fallback — Lingkungan Tanpa navigator.ml)', passed: false, checks: [] },
  gate3: { name: 'Gate 3 (DirectML Context Probe & Lifecycle Validation)', passed: false, checks: [] }
};

function recordCheck(gate, checkName, passed, details = '') {
  gate.checks.push({ checkName, passed, details });
  if (!passed) {
    console.error(`❌ [${gate.name}] FAILED: ${checkName} - ${details}`);
  } else {
    console.log(`✅ [${gate.name}] PASSED: ${checkName} ${details ? `(${details})` : ''}`);
  }
}

async function runVerification() {
  console.log('================================================================');
  console.log('    VERIFIKASI INDEPENDEN WHITEBOX: PASS2-WEBNN (ADAPTER #3)    ');
  console.log('================================================================\n');

  // --------------------------------------------------------------------------
  // GATE 1: Anti-Mock & Static Contract Check
  // --------------------------------------------------------------------------
  console.log('--- Memeriksa GATE 1: Anti-Mock & Static Contract Check ---');
  const webnnJsPath = path.resolve(projectRoot, 'web/src/engines/pass2-webnn.js');
  const hubJsPath = path.resolve(projectRoot, 'web/src/engines/hub.js');
  const indexHtmlPath = path.resolve(projectRoot, 'web/index.html');

  if (!fs.existsSync(webnnJsPath)) {
    recordCheck(results.gate1, 'pass2-webnn.js exists', false, `Berkas tidak ditemukan: ${webnnJsPath}`);
  } else {
    recordCheck(results.gate1, 'pass2-webnn.js exists', true, webnnJsPath);
    const webnnCode = fs.readFileSync(webnnJsPath, 'utf8');

    // 1. Anti-Mock checks
    const hasMathRandom = webnnCode.includes('Math.random()');
    recordCheck(results.gate1, 'Zero Fake Telemetry (no Math.random())', !hasMathRandom, hasMathRandom ? 'Ditemukan Math.random()' : 'Bebas Math.random()');

    // Fake timers (simulated delay/progress) are banned. A timeout guard is allowed only if its
    // callback just rejects with an Error and the timer is cleared with clearTimeout.
    const timerCalls = [...webnnCode.matchAll(/setTimeout\s*\(/g)].map((m) => webnnCode.slice(m.index, m.index + 160));
    const fakeTimers = timerCalls.filter((c) => !/^setTimeout\s*\(\s*\(\)\s*=>\s*\{\s*reject\(\s*new Error\(/.test(c));
    const timersCleared = timerCalls.length === 0 || /clearTimeout\s*\(/.test(webnnCode);
    recordCheck(
      results.gate1,
      'Zero Fake Timers (setTimeout hanya sebagai timeout guard yang reject + clearTimeout)',
      fakeTimers.length === 0 && timersCleared,
      `${timerCalls.length} setTimeout, ${fakeTimers.length} bukan guard, clearTimeout ${timersCleared ? 'ada' : 'TIDAK ada'}`
    );

    const hasDummyString = /text:\s*['"](?:halo|test|testing|sample|dummy|mock)['"]/i.test(webnnCode);
    recordCheck(results.gate1, 'Zero Dummy Strings (no mock text)', !hasDummyString, hasDummyString ? 'Ditemukan dummy string' : 'Bebas dummy string');

    // Cek blok catch kosong: catch (...) {} atau catch {}
    const hasEmptyCatch = /catch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(webnnCode);
    recordCheck(results.gate1, 'Zero Silent Error Swallowing (no empty catch block)', !hasEmptyCatch, hasEmptyCatch ? 'Ditemukan catch {} kosong' : 'Bebas catch {} kosong');

    // 2. Kontrak WebNN API & Mel extraction
    const hasCreateContext = webnnCode.includes('navigator.ml.createContext');
    recordCheck(results.gate1, 'Uses navigator.ml.createContext', hasCreateContext, hasCreateContext ? 'Ditemukan navigator.ml.createContext' : 'Tidak ditemukan');

    const hasCpuMel = webnnCode.includes('computeCpuMelSpectrogram');
    recordCheck(results.gate1, 'Uses computeCpuMelSpectrogram', hasCpuMel, hasCpuMel ? 'Ditemukan computeCpuMelSpectrogram' : 'Tidak ditemukan');

    const hasWebGpuMel = webnnCode.includes('WebGpuMelExtractor');
    recordCheck(results.gate1, 'Uses WebGpuMelExtractor', hasWebGpuMel, hasWebGpuMel ? 'Ditemukan WebGpuMelExtractor' : 'Tidak ditemukan');
  }

  // Cek integrasi di hub.js
  if (!fs.existsSync(hubJsPath)) {
    recordCheck(results.gate1, 'hub.js exists', false, `Berkas tidak ditemukan: ${hubJsPath}`);
  } else {
    recordCheck(results.gate1, 'hub.js exists', true, hubJsPath);
    const hubCode = fs.readFileSync(hubJsPath, 'utf8');

    const hasWebnnModels = /'webnn':\s*\['Xenova\/whisper-tiny'\]/.test(hubCode);
    recordCheck(results.gate1, "hub.js PASS2_MODELS registers 'webnn' (Tiny)", hasWebnnModels, hasWebnnModels ? "'webnn' terdaftar di PASS2_MODELS" : "TIDAK terdaftar");

    // NPU hangs (README Watch List): WebNN stays selectable manually but is not an onboarding candidate.
    const readiness = hubCode.match(/const READINESS_ENGINES = \[([^\]]*)\]/)?.[1] ?? null;
    const webnnOutOfOnboarding = readiness !== null && !/'webnn/.test(readiness);
    recordCheck(results.gate1, "hub.js READINESS_ENGINES excludes WebNN", webnnOutOfOnboarding, webnnOutOfOnboarding ? 'WebNN tidak diuji onboarding' : `READINESS_ENGINES: ${readiness}`);
  }

  // Cek integrasi di index.html
  if (fs.existsSync(indexHtmlPath)) {
    const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');
    const hasWebnnOption = indexHtml.includes('value="webnn"');
    recordCheck(results.gate1, "index.html has <option value=\"webnn\">", hasWebnnOption, hasWebnnOption ? "Option WebNN tersedia di UI" : "TIDAK tersedia");
  }

  results.gate1.passed = results.gate1.checks.every(c => c.passed);
  console.log(`\nGate 1 Result: ${results.gate1.passed ? 'PASSED' : 'FAILED'}\n`);

  // --------------------------------------------------------------------------
  // GATE 2: Zero Silent Fallback — Lingkungan Tanpa navigator.ml
  // --------------------------------------------------------------------------
  console.log('--- Memeriksa GATE 2: Zero Silent Fallback (Lingkungan Tanpa navigator.ml) ---');
  const webnnModuleUrl = pathToFileURL(webnnJsPath).href;
  const { Pass2WebNnEngine } = await import(webnnModuleUrl);

  const isSupportedInNode = Pass2WebNnEngine.isWebNnSupported();
  recordCheck(
    results.gate2,
    'Pass2WebNnEngine.isWebNnSupported() === false in Node.js',
    isSupportedInNode === false,
    `isWebNnSupported() return: ${isSupportedInNode}`
  );

  const testModels = ['Xenova/whisper-tiny', 'Xenova/whisper-base', 'Xenova/whisper-small'];
  for (const model of testModels) {
    const engine = new Pass2WebNnEngine();
    let threwExpectedError = false;
    let errorMessage = '';

    try {
      await engine.init(model, 'id');
    } catch (err) {
      errorMessage = err?.message || String(err);
      if (errorMessage.includes('navigator.ml') && errorMessage.includes('Zero Silent Fallback aktif')) {
        threwExpectedError = true;
      }
    }

    const stateCorrect = (engine.available === false && engine.isReady === false);
    recordCheck(
      results.gate2,
      `engine.init('${model}') throws honest error with navigator.ml & Zero Silent Fallback aktif`,
      threwExpectedError && stateCorrect,
      `threw: ${threwExpectedError}, available: ${engine.available}, isReady: ${engine.isReady}, err: "${errorMessage}"`
    );
  }

  results.gate2.passed = results.gate2.checks.every(c => c.passed);
  console.log(`\nGate 2 Result: ${results.gate2.passed ? 'PASSED' : 'FAILED'}\n`);

  // --------------------------------------------------------------------------
  // GATE 3: DirectML Context Probe & Lifecycle Validation
  // --------------------------------------------------------------------------
  console.log('--- Memeriksa GATE 3: DirectML Context Probe & Lifecycle Validation ---');
  const originalNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  try {
    // Skenario 1: deviceType === 'npu' berhasil
    let npuDestroyed = false;
    const stubNpuContext = {
      destroy: () => {
        npuDestroyed = true;
      }
    };

    Object.defineProperty(globalThis, 'navigator', {
      value: {
        ml: {
          createContext: async (opts) => {
            if (opts.deviceType === 'npu') {
              return stubNpuContext;
            }
            throw new Error(`Unexpected deviceType in scenario 1: ${opts.deviceType}`);
          }
        }
      },
      configurable: true,
      writable: true
    });

    const engine1 = new Pass2WebNnEngine();
    const probeRes1 = await engine1._probeWebNnDevice();
    const probeOk1 = probeRes1 === 'webnn-npu' && engine1.deviceType === 'NPU (OS-DirectML)' && engine1.mlContext === stubNpuContext;

    recordCheck(
      results.gate3,
      "Scenario 1: NPU probe succeeds -> returns 'webnn-npu' and sets deviceType to 'NPU (OS-DirectML)'",
      probeOk1,
      `probeRes: ${probeRes1}, deviceType: ${engine1.deviceType}`
    );

    await engine1.dispose();
    const disposeOk1 = npuDestroyed === true && engine1.mlContext === null;
    recordCheck(
      results.gate3,
      "Scenario 1: engine.dispose() calls mlContext.destroy() and clears mlContext",
      disposeOk1,
      `npuDestroyed: ${npuDestroyed}, mlContext: ${engine1.mlContext}`
    );

    // Skenario 2: deviceType === 'npu' gagal, tapi 'gpu' berhasil
    let gpuDestroyed = false;
    const stubGpuContext = {
      destroy: () => {
        gpuDestroyed = true;
      }
    };

    Object.defineProperty(globalThis, 'navigator', {
      value: {
        ml: {
          createContext: async (opts) => {
            if (opts.deviceType === 'npu') {
              throw new Error('NPU device not found');
            }
            if (opts.deviceType === 'gpu') {
              return stubGpuContext;
            }
            throw new Error(`Unexpected deviceType in scenario 2: ${opts.deviceType}`);
          }
        }
      },
      configurable: true,
      writable: true
    });

    const engine2 = new Pass2WebNnEngine();
    const probeRes2 = await engine2._probeWebNnDevice();
    const probeOk2 = probeRes2 === 'webnn-gpu' && engine2.deviceType === 'GPU (OS-DirectML)' && engine2.mlContext === stubGpuContext;

    recordCheck(
      results.gate3,
      "Scenario 2: NPU fails, GPU succeeds -> returns 'webnn-gpu' and sets deviceType to 'GPU (OS-DirectML)'",
      probeOk2,
      `probeRes: ${probeRes2}, deviceType: ${engine2.deviceType}`
    );

    await engine2.dispose();
    const disposeOk2 = gpuDestroyed === true && engine2.mlContext === null;
    recordCheck(
      results.gate3,
      "Scenario 2: engine.dispose() calls mlContext.destroy() for GPU",
      disposeOk2,
      `gpuDestroyed: ${gpuDestroyed}, mlContext: ${engine2.mlContext}`
    );

    // Skenario 3: Baik 'npu' maupun 'gpu' gagal (NotSupportedError) -> Tolak jujur, TIDAK coba cpu/wasm
    const probedDevices = [];
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        ml: {
          createContext: async (opts) => {
            probedDevices.push(opts.deviceType);
            if (opts.deviceType === 'npu' || opts.deviceType === 'gpu') {
              throw new Error(`NotSupportedError: ${opts.deviceType} is not supported by driver`);
            }
            throw new Error(`FORBIDDEN_FALLBACK_ATTEMPT: ${opts.deviceType}`);
          }
        }
      },
      configurable: true,
      writable: true
    });

    const engine3 = new Pass2WebNnEngine();
    let threwHonestError3 = false;
    let errMessage3 = '';

    try {
      await engine3._probeWebNnDevice();
    } catch (err) {
      errMessage3 = err?.message || String(err);
      if (errMessage3.includes('Zero Silent Fallback aktif') && errMessage3.includes('NPU/GPU')) {
        threwHonestError3 = true;
      }
    }

    const strictlyNoCpuFallback = !probedDevices.includes('cpu') && !probedDevices.includes('wasm');
    const probedExpectedOnly = probedDevices.length === 2 && probedDevices[0] === 'npu' && probedDevices[1] === 'gpu';
    const stateCorrect3 = engine3.available === false && engine3.isReady === false;

    recordCheck(
      results.gate3,
      "Scenario 3: NPU and GPU fail -> Rejects honestly without falling back to cpu/wasm",
      threwHonestError3 && strictlyNoCpuFallback && probedExpectedOnly && stateCorrect3,
      `threwHonest: ${threwHonestError3}, probedDevices: [${probedDevices.join(', ')}], available: ${engine3.available}, err: "${errMessage3}"`
    );

  } finally {
    // Bersihkan kembali globalThis.navigator
    if (originalNavDesc) {
      Object.defineProperty(globalThis, 'navigator', originalNavDesc);
    } else {
      delete globalThis.navigator;
    }
    console.log('🧹 globalThis.navigator telah dipulihkan ke kondisi semula.');
  }

  results.gate3.passed = results.gate3.checks.every(c => c.passed);
  console.log(`\nGate 3 Result: ${results.gate3.passed ? 'PASSED' : 'FAILED'}\n`);

  // --------------------------------------------------------------------------
  // SUMMARY
  // --------------------------------------------------------------------------
  console.log('================================================================');
  console.log('                     HASIL AKHIR VERIFIKASI                     ');
  console.log('================================================================');
  console.log(`Gate 1 (Anti-Mock & Static Contract): ${results.gate1.passed ? '✅ 100% PASS' : '❌ FAIL'}`);
  console.log(`Gate 2 (Zero Silent Fallback):         ${results.gate2.passed ? '✅ 100% PASS' : '❌ FAIL'}`);
  console.log(`Gate 3 (DirectML Probe & Lifecycle):   ${results.gate3.passed ? '✅ 100% PASS' : '❌ FAIL'}`);

  const allPassed = results.gate1.passed && results.gate2.passed && results.gate3.passed;
  console.log(`\nSTATUS KESELURUHAN: ${allPassed ? '🎉 SEMUA GATE 100% LULUS' : '⚠️ ADA GATE YANG GAGAL'}`);
  console.log('================================================================\n');

  if (!allPassed) {
    process.exit(1);
  }
}

runVerification().catch(err => {
  console.error('Fatal unhandled error during verification:', err);
  process.exit(1);
});
