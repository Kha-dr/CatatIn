// scratch/bench-unit2-direct-ort-telemetry.mjs
// Empirical Micro-Profiling Telemetry for Unit 2: direct-ort (Pass2DirectOrtEngine) & computeCpuMelSpectrogram
// Strict Zero-Mock & Zero-Silent-Fallback compliant (AGENTS.md)

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { computeCpuMelSpectrogram } from '../web/src/engines/mel-spectrogram.js';
import { Pass2DirectOrtEngine } from '../web/src/engines/pass2-direct-ort.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const jsepPath = path.resolve(projectRoot, 'web/vendor/transformers/ort-wasm-simd-threaded.jsep.mjs');
const encoderPath = path.resolve(projectRoot, 'dist/models/sherpa-onnx-whisper-base/base-encoder.int8.onnx');
const decoderPath = path.resolve(projectRoot, 'dist/models/sherpa-onnx-whisper-base/base-decoder.int8.onnx');
const tokensPath = path.resolve(projectRoot, 'dist/models/sherpa-onnx-whisper-base/base-tokens.txt');
const audioPath = path.resolve(projectRoot, 'web/sample-indonesia-16k.wav');

function base64ToBytes(b64) {
  if (!b64 || b64 === '=') return new Uint8Array(0);
  return Uint8Array.from(Buffer.from(b64, 'base64'));
}

function parseTokens(text) {
  const lines = text.trim().split('\n');
  const map = new Map();
  for (const line of lines) {
    const lastSpace = line.lastIndexOf(' ');
    if (lastSpace === -1) continue;
    const b64 = line.substring(0, lastSpace);
    const id = parseInt(line.substring(lastSpace + 1), 10);
    map.set(id, base64ToBytes(b64));
  }
  return map;
}

function decodeTokens(tokenIds, tokenMap) {
  const byteArrays = [];
  let totalLen = 0;
  for (const id of tokenIds) {
    if (id >= 50257) continue;
    const bytes = tokenMap.get(id);
    if (bytes && bytes.length > 0) {
      byteArrays.push(bytes);
      totalLen += bytes.length;
    }
  }
  const merged = new Uint8Array(totalLen);
  let offset = 0;
  for (const b of byteArrays) {
    merged.set(b, offset);
    offset += b.length;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(merged).trim();
}

function loadPcm16kWav(wavFilePath) {
  const wavBuf = fs.readFileSync(wavFilePath);
  const dataIdx = wavBuf.indexOf(Buffer.from('data'));
  if (dataIdx === -1) throw new Error(`Data chunk not found in WAV: ${wavFilePath}`);
  const pcmBuf = wavBuf.subarray(dataIdx + 8);
  const audioFloat32 = new Float32Array(pcmBuf.length / 2);
  for (let i = 0; i < audioFloat32.length; i++) {
    audioFloat32[i] = pcmBuf.readInt16LE(i * 2) / 32768.0;
  }
  return audioFloat32;
}

async function runBenchmark() {
  console.log('=============================================================================');
  console.log('TELEMETRI EMPIRIS UNIT 2: PROFILING MIKRO direct-ort & computeCpuMelSpectrogram');
  console.log('=============================================================================');
  console.log(`Node.js: ${process.version} | Arch: ${process.arch} | Platform: ${process.platform}`);
  console.log(`Project Root: ${projectRoot}`);

  const audioFloat32 = loadPcm16kWav(audioPath);
  const audioDurationSec = audioFloat32.length / 16000;
  console.log(`Audio Loaded: ${audioPath}`);
  console.log(`Samples: ${audioFloat32.length} | Duration: ${audioDurationSec.toFixed(3)}s`);

  const telemetryReport = {
    metadata: {
      audioPath,
      audioSamples: audioFloat32.length,
      audioDurationSec: Number(audioDurationSec.toFixed(3)),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch
    },
    subTahap1_InitDanAlokasi: {},
    subTahap2_EkstraksiFiturMelCpu: {},
    subTahap3_BreakdownEncoderDecoder: {},
    subTahap4_KombinasiModelRejection: {}
  };

  // ---------------------------------------------------------------------------
  // SUB-TAHAP 2: Ekstraksi Fitur Mel CPU (computeCpuMelSpectrogram)
  // Diposisikan sebelum inisialisasi ORT untuk mengukur coldMelMs secara murni
  // ---------------------------------------------------------------------------
  console.log('\n-----------------------------------------------------------------------------');
  console.log('SUB-TAHAP 2: EKSTRAKSI FITUR MEL CPU (computeCpuMelSpectrogram)');
  console.log('-----------------------------------------------------------------------------');

  const melRuns = [];
  for (let r = 0; r < 3; r++) {
    const t0 = performance.now();
    const melResult = computeCpuMelSpectrogram(audioFloat32);
    const elapsed = performance.now() - t0;
    melRuns.push({
      run: r + 1,
      latencyMs: Number(elapsed.toFixed(2)),
      reportedLatencyMs: melResult.latencyMs,
      numActiveFrames: melResult.numActiveFrames,
      dims: melResult.dims
    });
  }

  const coldMelMs = melRuns[0].latencyMs;
  const warmMelMs = Number(((melRuns[1].latencyMs + melRuns[2].latencyMs) / 2).toFixed(2));
  const numActiveFrames = melRuns[0].numActiveFrames;
  const msPerActiveFrame = Number((warmMelMs / numActiveFrames).toFixed(4));

  telemetryReport.subTahap2_EkstraksiFiturMelCpu = {
    coldMelMs,
    warmMelMs,
    warmMelRun2: melRuns[1].latencyMs,
    warmMelRun3: melRuns[2].latencyMs,
    numActiveFrames,
    maxFrames: 3000,
    dims: melRuns[0].dims,
    msPerActiveFrame
  };

  console.log(`Run 1 (Cold - with table init): ${coldMelMs} ms`);
  console.log(`Run 2 (Warm): ${melRuns[1].latencyMs} ms`);
  console.log(`Run 3 (Warm): ${melRuns[2].latencyMs} ms`);
  console.log(`Warm Mel Average: ${warmMelMs} ms`);
  console.log(`Active Frames: ${numActiveFrames} / 3000 (audio ${(audioDurationSec).toFixed(2)}s)`);
  console.log(`ms Per Active Frame: ${msPerActiveFrame} ms/frame`);

  // ---------------------------------------------------------------------------
  // SUB-TAHAP 1: Inisialisasi & Alokasi (C-ABI & Pass2DirectOrtEngine)
  // ---------------------------------------------------------------------------
  console.log('\n-----------------------------------------------------------------------------');
  console.log('SUB-TAHAP 1: INISIALISASI & ALOKASI (C-ABI)');
  console.log('-----------------------------------------------------------------------------');

  // 1. WASM Init
  const tWasm0 = performance.now();
  const { default: ortWasmFactory } = await import(pathToFileURL(jsepPath).href);
  const wasm = await ortWasmFactory();
  wasm._OrtInit(1, 3);
  const ortWasmInitMs = Number((performance.now() - tWasm0).toFixed(2));
  console.log(`1. ortWasmInitMs: ${ortWasmInitMs} ms`);

  // 2. Token Parsing
  const tToken0 = performance.now();
  const tokensText = fs.readFileSync(tokensPath, 'utf8');
  const tokenMap = parseTokens(tokensText);
  const tokenParseMs = Number((performance.now() - tToken0).toFixed(2));
  console.log(`2. tokenParseMs: ${tokenParseMs} ms (${tokenMap.size} tokens)`);

  // 3. Encoder Load & Session
  const tEncLoad0 = performance.now();
  const encBytes = fs.readFileSync(encoderPath);
  const encBytesMB = Number((encBytes.byteLength / (1024 * 1024)).toFixed(2));
  const encModelPtr = wasm._malloc(encBytes.byteLength);
  wasm.HEAPU8.set(encBytes, encModelPtr);
  const encOpts = wasm._OrtCreateSessionOptions(3, 1, 1, 0, 0, 0, 0, 3, 0, 0);
  const encSession = await wasm._OrtCreateSession(encModelPtr, encBytes.byteLength, encOpts);
  if (!encSession) throw new Error('OrtCreateSession failed for base-encoder');
  const encoderLoadAndSessionMs = Number((performance.now() - tEncLoad0).toFixed(2));
  console.log(`3. encoderLoadAndSessionMs: ${encoderLoadAndSessionMs} ms (${encBytesMB} MB)`);

  // 4. Decoder Load & Session
  const tDecLoad0 = performance.now();
  const decBytes = fs.readFileSync(decoderPath);
  const decBytesMB = Number((decBytes.byteLength / (1024 * 1024)).toFixed(2));
  const decModelPtr = wasm._malloc(decBytes.byteLength);
  wasm.HEAPU8.set(decBytes, decModelPtr);
  const decOpts = wasm._OrtCreateSessionOptions(3, 1, 1, 0, 0, 0, 0, 3, 0, 0);
  const decSession = await wasm._OrtCreateSession(decModelPtr, decBytes.byteLength, decOpts);
  if (!decSession) throw new Error('OrtCreateSession failed for base-decoder');
  const decoderLoadAndSessionMs = Number((performance.now() - tDecLoad0).toFixed(2));
  console.log(`4. decoderLoadAndSessionMs: ${decoderLoadAndSessionMs} ms (${decBytesMB} MB)`);

  // 5. Warmup 1 token
  const tWarmup0 = performance.now();
  const dummyPcm = new Float32Array(1600);
  // We can warmup using Pass2DirectOrtEngine warmup pipeline
  const warmupEngine = new Pass2DirectOrtEngine();
  // Warmup directly with 1 token via engine to test realistic Pass2DirectOrtEngine.warmup()
  // Or run 1 dummy step through decoder session
  // Let's run a single warmup step through the C-ABI sessions we just created!
  {
    const dummyMel = computeCpuMelSpectrogram(dummyPcm);
    const dMelSize = 80 * 3000;
    const dMelPtr = wasm._malloc(dMelSize * 4);
    wasm.HEAPF32.set(dummyMel.data, dMelPtr >> 2);
    const dMelDimsPtr = wasm._malloc(12);
    wasm.HEAP32[dMelDimsPtr >> 2] = 1;
    wasm.HEAP32[(dMelDimsPtr >> 2) + 1] = 80;
    wasm.HEAP32[(dMelDimsPtr >> 2) + 2] = 3000;
    const dMelTensor = wasm._OrtCreateTensor(1, dMelPtr, dMelSize * 4, dMelDimsPtr, 3, 1);

    const dInNamesArr = wasm._malloc(4);
    wasm.HEAP32[dInNamesArr >> 2] = wasm._OrtGetInputName(encSession, 0);
    const dOutNamesArr = wasm._malloc(8);
    wasm.HEAP32[dOutNamesArr >> 2] = wasm._OrtGetOutputName(encSession, 0);
    wasm.HEAP32[(dOutNamesArr >> 2) + 1] = wasm._OrtGetOutputName(encSession, 1);
    const dInValuesArr = wasm._malloc(4);
    wasm.HEAP32[dInValuesArr >> 2] = dMelTensor;
    const dOutValuesArr = wasm._malloc(8);
    wasm.HEAP32[dOutValuesArr >> 2] = 0;
    wasm.HEAP32[(dOutValuesArr >> 2) + 1] = 0;

    await wasm._OrtRun(encSession, dInNamesArr, dInValuesArr, 1, dOutNamesArr, 2, dOutValuesArr, 0);
    const dCrossK = wasm.HEAP32[dOutValuesArr >> 2];
    const dCrossV = wasm.HEAP32[(dOutValuesArr >> 2) + 1];

    wasm._OrtReleaseTensor(dMelTensor);
    wasm._free(dMelPtr);
    wasm._free(dMelDimsPtr);
    wasm._free(dInNamesArr);
    wasm._free(dOutNamesArr);
    wasm._free(dInValuesArr);
    wasm._free(dOutValuesArr);

    // Decoder 1 dummy token step
    const decCacheSize = 6 * 1 * 448 * 512;
    const decCacheBytes = decCacheSize * 4;
    const dKPtr = wasm._malloc(decCacheBytes);
    const dVPtr = wasm._malloc(decCacheBytes);
    wasm.HEAPF32.fill(0, dKPtr >> 2, (dKPtr >> 2) + decCacheSize);
    wasm.HEAPF32.fill(0, dVPtr >> 2, (dVPtr >> 2) + decCacheSize);
    const dCacheDimsPtr = wasm._malloc(16);
    wasm.HEAP32[dCacheDimsPtr >> 2] = 6;
    wasm.HEAP32[(dCacheDimsPtr >> 2) + 1] = 1;
    wasm.HEAP32[(dCacheDimsPtr >> 2) + 2] = 448;
    wasm.HEAP32[(dCacheDimsPtr >> 2) + 3] = 512;

    const dKTensor = wasm._OrtCreateTensor(1, dKPtr, decCacheBytes, dCacheDimsPtr, 4, 1);
    const dVTensor = wasm._OrtCreateTensor(1, dVPtr, decCacheBytes, dCacheDimsPtr, 4, 1);

    const dDecInNamesArr = wasm._malloc(24);
    for (let i = 0; i < 6; i++) wasm.HEAP32[(dDecInNamesArr >> 2) + i] = wasm._OrtGetInputName(decSession, i);
    const dDecOutNamesArr = wasm._malloc(12);
    for (let i = 0; i < 3; i++) wasm.HEAP32[(dDecOutNamesArr >> 2) + i] = wasm._OrtGetOutputName(decSession, i);
    const dDecInValuesArr = wasm._malloc(24);
    const dDecOutValuesArr = wasm._malloc(12);

    const dTokDimsPtr = wasm._malloc(8);
    wasm.HEAP32[dTokDimsPtr >> 2] = 1;
    wasm.HEAP32[(dTokDimsPtr >> 2) + 1] = 1;
    const dTokDataPtr = wasm._malloc(8);
    new BigInt64Array(wasm.HEAPU8.buffer, dTokDataPtr, 1)[0] = 50258n;
    const dTokTensor = wasm._OrtCreateTensor(7, dTokDataPtr, 8, dTokDimsPtr, 2, 1);

    const dOffDimsPtr = wasm._malloc(4);
    wasm.HEAP32[dOffDimsPtr >> 2] = 1;
    const dOffDataPtr = wasm._malloc(8);
    new BigInt64Array(wasm.HEAPU8.buffer, dOffDataPtr, 1)[0] = 0n;
    const dOffTensor = wasm._OrtCreateTensor(7, dOffDataPtr, 8, dOffDimsPtr, 1, 1);

    wasm.HEAP32[dDecInValuesArr >> 2] = dTokTensor;
    wasm.HEAP32[(dDecInValuesArr >> 2) + 1] = dKTensor;
    wasm.HEAP32[(dDecInValuesArr >> 2) + 2] = dVTensor;
    wasm.HEAP32[(dDecInValuesArr >> 2) + 3] = dCrossK;
    wasm.HEAP32[(dDecInValuesArr >> 2) + 4] = dCrossV;
    wasm.HEAP32[(dDecInValuesArr >> 2) + 5] = dOffTensor;

    wasm.HEAP32[dDecOutValuesArr >> 2] = 0;
    wasm.HEAP32[(dDecOutValuesArr >> 2) + 1] = 0;
    wasm.HEAP32[(dDecOutValuesArr >> 2) + 2] = 0;

    await wasm._OrtRun(decSession, dDecInNamesArr, dDecInValuesArr, 6, dDecOutNamesArr, 3, dDecOutValuesArr, 0);

    const outLogits = wasm.HEAP32[dDecOutValuesArr >> 2];
    const outK = wasm.HEAP32[(dDecOutValuesArr >> 2) + 1];
    const outV = wasm.HEAP32[(dDecOutValuesArr >> 2) + 2];

    wasm._OrtReleaseTensor(outLogits);
    wasm._OrtReleaseTensor(outK);
    wasm._OrtReleaseTensor(outV);
    wasm._OrtReleaseTensor(dTokTensor);
    wasm._OrtReleaseTensor(dOffTensor);
    wasm._OrtReleaseTensor(dKTensor);
    wasm._OrtReleaseTensor(dVTensor);
    wasm._OrtReleaseTensor(dCrossK);
    wasm._OrtReleaseTensor(dCrossV);

    wasm._free(dTokDataPtr);
    wasm._free(dTokDimsPtr);
    wasm._free(dOffDataPtr);
    wasm._free(dOffDimsPtr);
    wasm._free(dCacheDimsPtr);
    wasm._free(dKPtr);
    wasm._free(dVPtr);
    wasm._free(dDecInNamesArr);
    wasm._free(dDecOutNamesArr);
    wasm._free(dDecInValuesArr);
    wasm._free(dDecOutValuesArr);
  }
  const warmupMs = Number((performance.now() - tWarmup0).toFixed(2));
  console.log(`5. warmupMs (1 token pass): ${warmupMs} ms`);

  telemetryReport.subTahap1_InitDanAlokasi = {
    ortWasmInitMs,
    tokenParseMs,
    totalTokensCount: tokenMap.size,
    encoderLoadAndSessionMs,
    encoderSizeMB: encBytesMB,
    decoderLoadAndSessionMs,
    decoderSizeMB: decBytesMB,
    warmupMs
  };

  // ---------------------------------------------------------------------------
  // SUB-TAHAP 3: Breakdown Encoder vs Per-Step Autoregressive Decoder
  // ---------------------------------------------------------------------------
  console.log('\n-----------------------------------------------------------------------------');
  console.log('SUB-TAHAP 3: BREAKDOWN ENCODER VS PER-STEP AUTOREGRESSIVE DECODER');
  console.log('-----------------------------------------------------------------------------');

  const rssStart = process.memoryUsage().rss;
  const tTranscribe0 = performance.now();

  // 1. Ekstraksi Fitur Mel (Warm)
  const tMelSub3 = performance.now();
  const mel = computeCpuMelSpectrogram(audioFloat32);
  const melExtractionMs = Number((performance.now() - tMelSub3).toFixed(2));

  // 2. Setup Encoder IO & Run
  const melSize = 80 * 3000;
  const melDataPtr = wasm._malloc(melSize * 4);
  wasm.HEAPF32.set(mel.data, melDataPtr >> 2);

  const melDimsPtr = wasm._malloc(12);
  wasm.HEAP32[melDimsPtr >> 2] = 1;
  wasm.HEAP32[(melDimsPtr >> 2) + 1] = 80;
  wasm.HEAP32[(melDimsPtr >> 2) + 2] = 3000;

  const melTensor = wasm._OrtCreateTensor(1, melDataPtr, melSize * 4, melDimsPtr, 3, 1);

  const encInNamesArr = wasm._malloc(4);
  wasm.HEAP32[encInNamesArr >> 2] = wasm._OrtGetInputName(encSession, 0);

  const encOutNamesArr = wasm._malloc(8);
  wasm.HEAP32[encOutNamesArr >> 2] = wasm._OrtGetOutputName(encSession, 0);
  wasm.HEAP32[(encOutNamesArr >> 2) + 1] = wasm._OrtGetOutputName(encSession, 1);

  const encInValuesArr = wasm._malloc(4);
  wasm.HEAP32[encInValuesArr >> 2] = melTensor;

  const encOutValuesArr = wasm._malloc(8);
  wasm.HEAP32[encOutValuesArr >> 2] = 0;
  wasm.HEAP32[(encOutValuesArr >> 2) + 1] = 0;

  const tEncRun0 = performance.now();
  const encRet = await wasm._OrtRun(encSession, encInNamesArr, encInValuesArr, 1, encOutNamesArr, 2, encOutValuesArr, 0);
  const encoderOrtRunMs = Number((performance.now() - tEncRun0).toFixed(2));
  if (encRet !== 0) throw new Error(`Encoder _OrtRun failed: code ${encRet}`);

  const crossK = wasm.HEAP32[encOutValuesArr >> 2];
  const crossV = wasm.HEAP32[(encOutValuesArr >> 2) + 1];

  console.log(`encoderOrtRunMs: ${encoderOrtRunMs} ms (Input: [1, 80, 3000] -> cross_k/v [6, 1, 1500, 512])`);

  // Release encoder input tensor
  wasm._OrtReleaseTensor(melTensor);
  wasm._free(melDataPtr);
  wasm._free(melDimsPtr);
  wasm._free(encInNamesArr);
  wasm._free(encOutNamesArr);
  wasm._free(encInValuesArr);
  wasm._free(encOutValuesArr);

  // 3. KV Cache Allocation
  const tKv0 = performance.now();
  const cacheSize = 6 * 1 * 448 * 512;
  const cacheBytes = cacheSize * 4; // 5,505,024 bytes (5.5 MB)
  const kCachePtr = wasm._malloc(cacheBytes);
  const vCachePtr = wasm._malloc(cacheBytes);
  wasm.HEAPF32.fill(0, kCachePtr >> 2, (kCachePtr >> 2) + cacheSize);
  wasm.HEAPF32.fill(0, vCachePtr >> 2, (vCachePtr >> 2) + cacheSize);

  const cacheDimsPtr = wasm._malloc(16);
  wasm.HEAP32[cacheDimsPtr >> 2] = 6;
  wasm.HEAP32[(cacheDimsPtr >> 2) + 1] = 1;
  wasm.HEAP32[(cacheDimsPtr >> 2) + 2] = 448;
  wasm.HEAP32[(cacheDimsPtr >> 2) + 3] = 512;

  let curKTensor = wasm._OrtCreateTensor(1, kCachePtr, cacheBytes, cacheDimsPtr, 4, 1);
  let curVTensor = wasm._OrtCreateTensor(1, vCachePtr, cacheBytes, cacheDimsPtr, 4, 1);
  const kvCacheInitMs = Number((performance.now() - tKv0).toFixed(2));

  console.log(`kvCacheInitMs: ${kvCacheInitMs} ms (2 x [6, 1, 448, 512] = 2 x ${(cacheBytes / (1024 * 1024)).toFixed(2)} MB)`);

  // 4. Decoder Structures & Autoregressive Loop
  const decInNamesArr = wasm._malloc(24);
  for (let i = 0; i < 6; i++) wasm.HEAP32[(decInNamesArr >> 2) + i] = wasm._OrtGetInputName(decSession, i);

  const decOutNamesArr = wasm._malloc(12);
  for (let i = 0; i < 3; i++) wasm.HEAP32[(decOutNamesArr >> 2) + i] = wasm._OrtGetOutputName(decSession, i);

  const decInValuesArr = wasm._malloc(24);
  const decOutValuesArr = wasm._malloc(12);

  wasm.HEAP32[(decInValuesArr >> 2) + 3] = crossK;
  wasm.HEAP32[(decInValuesArr >> 2) + 4] = crossV;

  const offsetDimsPtr = wasm._malloc(4);
  wasm.HEAP32[offsetDimsPtr >> 2] = 1;
  const offsetDataPtr = wasm._malloc(8);

  const tokenDimsPtr = wasm._malloc(8);
  const step1TokenDataPtr = wasm._malloc(8);
  const infoPtr = wasm._malloc(16);

  // Initial prompt tokens: [SOT(50258), ID(50275), TRANSCRIBE(50359), NO_TIMESTAMPS(50363)]
  const promptTokens = [50258, 50275, 50359, 50363];
  let curTokens = promptTokens;
  let offset = 0;

  const stepDetails = [];
  const generatedTokens = [];
  const maxTokens = 224;
  let step = 0;

  const tDecLoop0 = performance.now();

  while (step < maxTokens) {
    const stepLen = curTokens.length;

    wasm.HEAP32[tokenDimsPtr >> 2] = 1;
    wasm.HEAP32[(tokenDimsPtr >> 2) + 1] = stepLen;

    let tokenDataPtr;
    let tokenBytes;
    if (stepLen === 1) {
      tokenDataPtr = step1TokenDataPtr;
      tokenBytes = 8;
      const big64 = new BigInt64Array([BigInt(curTokens[0])]);
      new Uint8Array(wasm.HEAPU8.buffer, tokenDataPtr, 8).set(new Uint8Array(big64.buffer));
    } else {
      tokenBytes = stepLen * 8;
      tokenDataPtr = wasm._malloc(tokenBytes);
      const big64 = new BigInt64Array(stepLen);
      for (let i = 0; i < stepLen; i++) big64[i] = BigInt(curTokens[i]);
      new Uint8Array(wasm.HEAPU8.buffer, tokenDataPtr, tokenBytes).set(new Uint8Array(big64.buffer));
    }

    const tokenTensor = wasm._OrtCreateTensor(7, tokenDataPtr, tokenBytes, tokenDimsPtr, 2, 1);

    const offBig = new BigInt64Array([BigInt(offset)]);
    new Uint8Array(wasm.HEAPU8.buffer, offsetDataPtr, 8).set(new Uint8Array(offBig.buffer));
    const offsetTensor = wasm._OrtCreateTensor(7, offsetDataPtr, 8, offsetDimsPtr, 1, 1);

    wasm.HEAP32[decInValuesArr >> 2] = tokenTensor;
    wasm.HEAP32[(decInValuesArr >> 2) + 1] = curKTensor;
    wasm.HEAP32[(decInValuesArr >> 2) + 2] = curVTensor;
    wasm.HEAP32[(decInValuesArr >> 2) + 5] = offsetTensor;

    wasm.HEAP32[decOutValuesArr >> 2] = 0;
    wasm.HEAP32[(decOutValuesArr >> 2) + 1] = 0;
    wasm.HEAP32[(decOutValuesArr >> 2) + 2] = 0;

    // Measure ORT Run
    const tStepOrt0 = performance.now();
    const decRet = await wasm._OrtRun(decSession, decInNamesArr, decInValuesArr, 6, decOutNamesArr, 3, decOutValuesArr, 0);
    const ortRunMs = Number((performance.now() - tStepOrt0).toFixed(2));
    if (decRet !== 0) throw new Error(`Decoder _OrtRun failed at step ${step}: code ${decRet}`);

    const logitsTensor = wasm.HEAP32[decOutValuesArr >> 2];
    const nextKTensor = wasm.HEAP32[(decOutValuesArr >> 2) + 1];
    const nextVTensor = wasm.HEAP32[(decOutValuesArr >> 2) + 2];

    // Measure Argmax & Tensor Read
    const tArgmax0 = performance.now();
    const code = wasm._OrtGetTensorData(logitsTensor, infoPtr, infoPtr + 4, infoPtr + 8, infoPtr + 12);
    if (code !== 0) throw new Error(`_OrtGetTensorData failed at step ${step}`);
    const logitsDataPtr = wasm.HEAP32[(infoPtr >> 2) + 1];
    const outDimsPtr = wasm.HEAP32[(infoPtr >> 2) + 2];
    wasm._OrtFree(outDimsPtr);

    const lastPos = stepLen - 1;
    const baseIdx = (logitsDataPtr >> 2) + lastPos * 51865;

    let nextToken = 50257; // EOT
    let maxLogit = -Infinity;
    for (let i = 0; i <= 50257; i++) {
      const v = wasm.HEAPF32[baseIdx + i];
      if (v > maxLogit) {
        maxLogit = v;
        nextToken = i;
      }
    }
    const argmaxAndTensorReadMs = Number((performance.now() - tArgmax0).toFixed(2));

    const tokenBytesDecoded = tokenMap.get(nextToken);
    const tokenStr = tokenBytesDecoded ? new TextDecoder('utf-8', { fatal: false }).decode(tokenBytesDecoded) : `[#${nextToken}]`;

    stepDetails.push({
      step,
      inputTokensLen: stepLen,
      offset,
      ortRunMs,
      argmaxAndTensorReadMs,
      totalStepMs: Number((ortRunMs + argmaxAndTensorReadMs).toFixed(2)),
      predictedTokenId: nextToken,
      tokenText: tokenStr
    });

    console.log(`Step ${step}: inputLen=${stepLen}, offset=${offset} | ortRun=${ortRunMs}ms, argmax=${argmaxAndTensorReadMs}ms | predictedToken=${nextToken} ("${tokenStr}")`);

    // Tensor & Memory Cleanup
    wasm._OrtReleaseTensor(tokenTensor);
    wasm._OrtReleaseTensor(offsetTensor);
    wasm._OrtReleaseTensor(logitsTensor);
    if (stepLen > 1 && tokenDataPtr) wasm._free(tokenDataPtr);

    wasm._OrtReleaseTensor(curKTensor);
    wasm._OrtReleaseTensor(curVTensor);
    curKTensor = nextKTensor;
    curVTensor = nextVTensor;
    offset += stepLen;

    step++;

    if (nextToken === 50257) {
      break;
    }

    generatedTokens.push(nextToken);
    curTokens = [nextToken];
  }

  const totalDecoderLoopMs = Number((performance.now() - tDecLoop0).toFixed(2));
  const totalTranscribeMs = Number((performance.now() - tTranscribe0).toFixed(2));
  const rtf = Number(((totalTranscribeMs / 1000) / audioDurationSec).toFixed(3));
  const rssEnd = process.memoryUsage().rss;
  const rssDeltaMB = Number(((rssEnd - rssStart) / (1024 * 1024)).toFixed(2));

  // Release remaining K/V & Cross tensors
  if (curKTensor) wasm._OrtReleaseTensor(curKTensor);
  if (curVTensor) wasm._OrtReleaseTensor(curVTensor);
  if (crossK) wasm._OrtReleaseTensor(crossK);
  if (crossV) wasm._OrtReleaseTensor(crossV);

  wasm._free(kCachePtr);
  wasm._free(vCachePtr);
  wasm._free(cacheDimsPtr);
  wasm._free(decInNamesArr);
  wasm._free(decOutNamesArr);
  wasm._free(decInValuesArr);
  wasm._free(decOutValuesArr);
  wasm._free(offsetDimsPtr);
  wasm._free(offsetDataPtr);
  wasm._free(tokenDimsPtr);
  wasm._free(step1TokenDataPtr);
  wasm._free(infoPtr);

  const decodedFinalText = decodeTokens(generatedTokens, tokenMap);
  console.log(`Decoded Text (${generatedTokens.length} tokens): "${decodedFinalText}"`);

  const step0PrefillMs = stepDetails.length > 0 ? stepDetails[0].ortRunMs : 0;
  const singleTokenSteps = stepDetails.filter(s => s.inputTokensLen === 1);
  const avgSingleTokenStepMs = singleTokenSteps.length > 0
    ? Number((singleTokenSteps.reduce((acc, s) => acc + s.ortRunMs, 0) / singleTokenSteps.length).toFixed(2))
    : 0;

  telemetryReport.subTahap3_BreakdownEncoderDecoder = {
    melExtractionMs,
    encoderOrtRunMs,
    kvCacheInitMs,
    stepDetails,
    step0PrefillMs,
    avgSingleTokenStepMs,
    totalDecoderLoopMs,
    totalTranscribeMs,
    audioDurationSec: Number(audioDurationSec.toFixed(3)),
    rtf,
    rssDeltaMB,
    numGeneratedTokens: generatedTokens.length,
    finalText: decodedFinalText
  };

  console.log(`step0PrefillMs (stepLen=4): ${step0PrefillMs} ms`);
  console.log(`avgSingleTokenStepMs (stepLen=1, ${singleTokenSteps.length} steps): ${avgSingleTokenStepMs} ms`);
  console.log(`totalDecoderLoopMs: ${totalDecoderLoopMs} ms`);
  console.log(`totalTranscribeMs: ${totalTranscribeMs} ms`);
  console.log(`RTF (Real Time Factor): ${rtf}x`);
  console.log(`RSS Delta: ${rssDeltaMB} MB`);

  // ---------------------------------------------------------------------------
  // SUB-TAHAP 4: Kombinasi whisper-tiny & whisper-small pada direct-ort
  // ---------------------------------------------------------------------------
  console.log('\n-----------------------------------------------------------------------------');
  console.log('SUB-TAHAP 4: KOMBINASI MODEL REJECTION (whisper-tiny & whisper-small)');
  console.log('-----------------------------------------------------------------------------');

  const testRejection = async (modelId) => {
    const testEngine = new Pass2DirectOrtEngine();
    const t0 = performance.now();
    let threw = false;
    let errorMessage = '';
    try {
      await testEngine.init(modelId, 'id');
    } catch (err) {
      threw = true;
      errorMessage = err.message;
    }
    const rejectionLatencyMs = Number((performance.now() - t0).toFixed(3));
    return {
      modelId,
      rejected: threw,
      rejectionLatencyMs,
      errorMessage,
      isReady: testEngine.isReady
    };
  };

  const tinyResult = await testRejection('Xenova/whisper-tiny');
  console.log(`whisper-tiny: rejected=${tinyResult.rejected} in ${tinyResult.rejectionLatencyMs}ms | error="${tinyResult.errorMessage}"`);

  const smallResult = await testRejection('Xenova/whisper-small');
  console.log(`whisper-small: rejected=${smallResult.rejected} in ${smallResult.rejectionLatencyMs}ms | error="${smallResult.errorMessage}"`);

  telemetryReport.subTahap4_KombinasiModelRejection = {
    'Xenova/whisper-tiny': tinyResult,
    'Xenova/whisper-small': smallResult
  };

  // ---------------------------------------------------------------------------
  // Verification with Pass2DirectOrtEngine.transcribe End-to-End
  // ---------------------------------------------------------------------------
  console.log('\n-----------------------------------------------------------------------------');
  console.log('PASS2DIRECTORTENGINE END-TO-END VERIFICATION');
  console.log('-----------------------------------------------------------------------------');
  const e2eEngine = new Pass2DirectOrtEngine();
  await e2eEngine.init('Xenova/whisper-base', 'id');
  const e2eRes = await e2eEngine.transcribe(audioFloat32, { language: 'id' });
  console.log('E2E Engine Result:', e2eRes);

  telemetryReport.e2eVerification = {
    text: e2eRes.text,
    latencyMs: e2eRes.latencyMs,
    melLatencyMs: e2eRes.melLatencyMs,
    decodeLatencyMs: e2eRes.decodeLatencyMs,
    rtf: e2eRes.rtf,
    numTokens: e2eRes.numTokens,
    matchesDirectCAbi: e2eRes.text === decodedFinalText
  };

  console.log('\n=============================================================================');
  console.log('RINGKASAN TELEMETRI LENGKAP (JSON FORMAT)');
  console.log('=============================================================================');
  console.log(JSON.stringify(telemetryReport, null, 2));

  return telemetryReport;
}

runBenchmark().catch(err => {
  console.error('FATAL ERROR in benchmark:', err);
  process.exit(1);
});
