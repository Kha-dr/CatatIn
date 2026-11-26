/**
 * bench-unit1-pass1-and-hub.mjs
 * Telemetri Empiris Unit 1: Pass 1 Sherpa-ONNX Zipformer & Koordinator Pass2Hub
 * Mematuhi AGENTS.md (Zero-Mock, Real Telemetry)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { Pass2Hub, readinessAccuracy } from '../web/src/engines/hub.js';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

// Helper: Percentile calculation (Linear Interpolation)
function percentile(arr, p) {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const index = (p / 100) * (sorted.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  const weight = index - lower;
  return sorted[lower] * (1 - weight) + sorted[upper] * weight;
}

// Helper: Parse WAV PCM 16-bit Mono 16kHz
function parseWav16kMono(filePath) {
  const buf = fs.readFileSync(filePath);
  let offset = 12; // Skip RIFF header
  let dataOffset = -1;
  let dataSize = 0;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;

  while (offset < buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    if (chunkId === 'fmt ') {
      channels = buf.readUInt16LE(offset + 10);
      sampleRate = buf.readUInt32LE(offset + 12);
      bitsPerSample = buf.readUInt16LE(offset + 22);
    } else if (chunkId === 'data') {
      dataOffset = offset + 8;
      dataSize = chunkSize;
      break;
    }
    offset += 8 + chunkSize;
  }

  if (dataOffset === -1) {
    throw new Error('Chunk data tidak ditemukan pada file WAV: ' + filePath);
  }

  const numSamples = dataSize / 2;
  const float32 = new Float32Array(numSamples);
  for (let i = 0; i < numSamples; i++) {
    const sample = buf.readInt16LE(dataOffset + i * 2);
    float32[i] = sample / 32768.0;
  }

  return {
    sampleRate,
    channels,
    bitsPerSample,
    samples: float32,
    durationS: numSamples / sampleRate
  };
}

// ============================================================================
// BAGIAN A: Pass 1 Sherpa-ONNX Streaming Zipformer
// ============================================================================
async function runPass1Benchmark(audioInfo) {
  console.log('\n=============================================================');
  console.log('--- BAGIAN A: Pass 1 Sherpa-ONNX Streaming Zipformer ---');
  console.log('=============================================================');

  const memBaseline = process.memoryUsage().rss;

  // 1. Initialize WASM Module
  const wasmPath = path.resolve(projectRoot, 'web/vendor/sherpa/sherpa-onnx-wasm-main-asr.wasm');
  let resolveWasmInit;
  const wasmReadyPromise = new Promise((resolve) => {
    resolveWasmInit = resolve;
  });

  globalThis.Module = {
    locateFile: (f) => (f.endsWith('.wasm') ? wasmPath : f),
    onRuntimeInitialized: () => {
      resolveWasmInit();
    }
  };

  require(path.resolve(projectRoot, 'web/vendor/sherpa/sherpa-onnx-wasm-main-asr.js'));
  await wasmReadyPromise;
  const { createOnlineRecognizer } = require(path.resolve(projectRoot, 'web/vendor/sherpa/sherpa-onnx-asr.js'));

  // 2. Locate model directory and model files
  const candidateDirs = [
    path.resolve(projectRoot, 'models/sherpa-onnx-streaming-zipformer-id'),
    path.resolve(projectRoot, 'models/sherpa-onnx-streaming-zipformer2-id')
  ];
  let modelDir = candidateDirs.find((d) => fs.existsSync(d));
  if (!modelDir) {
    throw new Error('Direktori model zipformer ID tidak ditemukan di models/');
  }

  const findModelFile = (preferredName, fallbackName) => {
    const prefPath = path.join(modelDir, preferredName);
    if (fs.existsSync(prefPath)) return { name: preferredName, path: prefPath };
    const fallPath = path.join(modelDir, fallbackName);
    if (fs.existsSync(fallPath)) return { name: fallbackName, path: fallPath };
    throw new Error(`Model file tidak ditemukan: ${preferredName} atau ${fallbackName}`);
  };

  const encoderFile = findModelFile('encoder-epoch-35-avg-10.int8.onnx', 'encoder.onnx');
  const decoderFile = findModelFile('decoder-epoch-35-avg-10.onnx', 'decoder.onnx');
  const joinerFile = findModelFile('joiner-epoch-35-avg-10.int8.onnx', 'joiner.onnx');
  const tokensFile = findModelFile('tokens.txt', 'tokens.txt');

  const filesToCopy = [
    { src: encoderFile.path, dest: 'encoder.onnx' },
    { src: decoderFile.path, dest: 'decoder.onnx' },
    { src: joinerFile.path, dest: 'joiner.onnx' },
    { src: tokensFile.path, dest: 'tokens.txt' }
  ];

  // 3. Measure FS copy time
  const tCopy0 = performance.now();
  let totalCopiedBytes = 0;
  for (const item of filesToCopy) {
    const data = fs.readFileSync(item.src);
    globalThis.Module.FS.writeFile('/' + item.dest, data);
    totalCopiedBytes += data.length;
  }
  const fsCopyMs = performance.now() - tCopy0;
  console.log(`[Pass 1] Model Dir: ${path.basename(modelDir)}`);
  console.log(`[Pass 1] Salin model ke MEMFS: ${fsCopyMs.toFixed(2)} ms (${(totalCopiedBytes / (1024 * 1024)).toFixed(2)} MB)`);

  // 4. Measure createOnlineRecognizer
  const recognizerConfig = {
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: '/encoder.onnx',
        decoder: '/decoder.onnx',
        joiner: '/joiner.onnx'
      },
      tokens: '/tokens.txt',
      numThreads: 1,
      provider: 'cpu',
      debug: 0
    },
    decodingMethod: 'greedy_search',
    maxActivePaths: 4,
    enableEndpoint: 0,
    rule1MinTrailingSilence: 2.4,
    rule2MinTrailingSilence: 1.2,
    rule3MinUtteranceLength: 20
  };

  const tInit0 = performance.now();
  const recognizer = createOnlineRecognizer(globalThis.Module, recognizerConfig);
  const stream = recognizer.createStream();
  const recognizerInitMs = performance.now() - tInit0;
  console.log(`[Pass 1] Inisialisasi OnlineRecognizer: ${recognizerInitMs.toFixed(2)} ms`);

  // 5. Streaming chunks of 1600 samples (100 ms audio = 62 chunks)
  const chunkSize = 1600;
  const samples = audioInfo.samples;
  const chunkTimes = [];
  let activeDecodeChunks = 0;
  const chunkDetails = [];

  const totalChunks = Math.ceil(samples.length / chunkSize);
  console.log(`[Pass 1] Streaming ${totalChunks} chunks audio (1600 samples / 100 ms per chunk)...`);

  for (let i = 0; i < samples.length; i += chunkSize) {
    const chunkIdx = chunkTimes.length + 1;
    const chunk = samples.subarray(i, Math.min(i + chunkSize, samples.length));

    const tChunk0 = performance.now();
    stream.acceptWaveform(16000, chunk);
    let decodesThisChunk = 0;
    while (recognizer.isReady(stream)) {
      recognizer.decode(stream);
      decodesThisChunk++;
    }
    const chunkMs = performance.now() - tChunk0;

    chunkTimes.push(chunkMs);
    if (decodesThisChunk > 0) {
      activeDecodeChunks++;
    }

    const currentPartial = recognizer.getResult(stream);
    const partialText = currentPartial?.text?.trim() || '';

    chunkDetails.push({
      chunkIndex: chunkIdx,
      samples: chunk.length,
      decodeTimeMs: Number(chunkMs.toFixed(3)),
      decodes: decodesThisChunk,
      partialText: partialText || null
    });
  }

  // Final flush / input finished
  const tFinal0 = performance.now();
  stream.inputFinished();
  let finalDecodes = 0;
  while (recognizer.isReady(stream)) {
    recognizer.decode(stream);
    finalDecodes++;
  }
  const finalFlushMs = performance.now() - tFinal0;
  const finalResult = recognizer.getResult(stream);
  const decodedText = (finalResult?.text || '').trim();

  const totalChunkDecodeMs = chunkTimes.reduce((a, b) => a + b, 0);
  const totalDecodeMs = totalChunkDecodeMs + finalFlushMs;
  const rtf = totalDecodeMs / (audioInfo.durationS * 1000);

  const memFinal = process.memoryUsage().rss;
  const rssDeltaMB = (memFinal - memBaseline) / (1024 * 1024);

  // Statistics
  const minChunkMs = Math.min(...chunkTimes);
  const maxChunkMs = Math.max(...chunkTimes);
  const avgChunkMs = totalChunkDecodeMs / chunkTimes.length;
  const p50ChunkMs = percentile(chunkTimes, 50);
  const p95ChunkMs = percentile(chunkTimes, 95);
  const p99ChunkMs = percentile(chunkTimes, 99);

  console.log(`[Pass 1] Hasil Transkripsi: "${decodedText}"`);
  console.log(`[Pass 1] Total Chunks: ${chunkTimes.length}, Active Decode Chunks: ${activeDecodeChunks}`);
  console.log(`[Pass 1] Latensi Chunk (ms): Min=${minChunkMs.toFixed(2)}, Avg=${avgChunkMs.toFixed(2)}, P50=${p50ChunkMs.toFixed(2)}, P95=${p95ChunkMs.toFixed(2)}, P99=${p99ChunkMs.toFixed(2)}, Max=${maxChunkMs.toFixed(2)}`);
  console.log(`[Pass 1] Total Decode: ${totalDecodeMs.toFixed(2)} ms (RTF: ${rtf.toFixed(4)}x), RSS Delta: ${rssDeltaMB.toFixed(2)} MB`);

  // Cleanup
  stream.free();
  recognizer.free();

  return {
    modelDir: path.basename(modelDir),
    modelFiles: filesToCopy.map((f) => path.basename(f.src)),
    totalCopiedBytes,
    fsCopyMs: Number(fsCopyMs.toFixed(2)),
    recognizerInitMs: Number(recognizerInitMs.toFixed(2)),
    audioDurationS: Number(audioInfo.durationS.toFixed(3)),
    totalChunks: chunkTimes.length,
    activeDecodeChunks,
    minChunkMs: Number(minChunkMs.toFixed(3)),
    avgChunkMs: Number(avgChunkMs.toFixed(3)),
    p50ChunkMs: Number(p50ChunkMs.toFixed(3)),
    p95ChunkMs: Number(p95ChunkMs.toFixed(3)),
    p99ChunkMs: Number(p99ChunkMs.toFixed(3)),
    maxChunkMs: Number(maxChunkMs.toFixed(3)),
    finalFlushMs: Number(finalFlushMs.toFixed(3)),
    totalDecodeMs: Number(totalDecodeMs.toFixed(3)),
    rtf: Number(rtf.toFixed(4)),
    rssDeltaMB: Number(rssDeltaMB.toFixed(2)),
    decodedText
  };
}

// ============================================================================
// BAGIAN B: Pass 1 Disabled (Zero-Overhead Baseline)
// ============================================================================
function runPass1DisabledBenchmark(audioInfo) {
  console.log('\n=============================================================');
  console.log('--- BAGIAN B: Pass 1 Disabled (Zero-Overhead Baseline) ---');
  console.log('=============================================================');

  const memBaseline = process.memoryUsage().rss;
  const chunkSize = 1600;
  const samples = audioInfo.samples;
  const chunks = [];
  for (let i = 0; i < samples.length; i += chunkSize) {
    chunks.push(samples.subarray(i, Math.min(i + chunkSize, samples.length)));
  }

  // Pass 1 is disabled: 0ms recognizer init, 0ms transducer decoding.
  // Audio pipeline only accumulates raw PCM in memory for Pass 2 Whisper batching.
  const tStart = performance.now();
  const accumulator = [];
  const chunkOverheads = [];

  for (let i = 0; i < chunks.length; i++) {
    const c0 = performance.now();
    // Simulate Pass 1 disabled handler: enqueue PCM buffer into accumulator
    accumulator.push(chunks[i]);
    const cElapsed = performance.now() - c0;
    chunkOverheads.push(cElapsed);
  }

  // When segment ends or is dispatched to Pass 2: merge accumulated chunks
  const tMerge0 = performance.now();
  const totalSamples = accumulator.reduce((sum, c) => sum + c.length, 0);
  const mergedPcm = new Float32Array(totalSamples);
  let offset = 0;
  for (const c of accumulator) {
    mergedPcm.set(c, offset);
    offset += c.length;
  }
  const mergeMs = performance.now() - tMerge0;
  const totalAccMs = performance.now() - tStart;

  const memFinal = process.memoryUsage().rss;
  const rssDeltaMB = (memFinal - memBaseline) / (1024 * 1024);

  console.log(`[Baseline] Recognizer Init: 0 ms`);
  console.log(`[Baseline] Chunk Decode: 0 ms`);
  console.log(`[Baseline] Total Chunks Enqueued: ${chunks.length}`);
  console.log(`[Baseline] Accumulator Enqueue Overhead: ${chunkOverheads.reduce((a, b) => a + b, 0).toFixed(4)} ms`);
  console.log(`[Baseline] Accumulator Merge Overhead: ${mergeMs.toFixed(4)} ms`);
  console.log(`[Baseline] Total Pipeline Overhead: ${totalAccMs.toFixed(4)} ms (Avg per chunk: ${(totalAccMs / chunks.length).toFixed(4)} ms)`);

  return {
    status: 'disabled',
    recognizerInitMs: 0,
    chunkDecodeMs: 0,
    totalChunks: chunks.length,
    accumulatorEnqueueMs: Number(chunkOverheads.reduce((a, b) => a + b, 0).toFixed(4)),
    accumulatorMergeMs: Number(mergeMs.toFixed(4)),
    totalAccumulatorOverheadMs: Number(totalAccMs.toFixed(4)),
    avgOverheadPerChunkMs: Number((totalAccMs / chunks.length).toFixed(4)),
    rtf: 0,
    rssDeltaMB: Number(rssDeltaMB.toFixed(4)),
    note: 'Zero-overhead baseline: Pass 1 disabled, audio chunks only buffered for Pass 2'
  };
}

// ============================================================================
// BAGIAN C: Koordinator Pass2Hub
// ============================================================================
async function runPass2HubBenchmark() {
  console.log('\n=============================================================');
  console.log('--- BAGIAN C: Koordinator Pass2Hub ---');
  console.log('=============================================================');

  const hub = new Pass2Hub();
  const engineIds = ['webgpu', 'wasm-simd', 'litert', 'wasm-ggml', 'webnn-gpu', 'webnn'];
  const engineInstances = {};

  // 1. Uji instansiasi createEngineInstance(id) untuk keenam engine
  console.log('[Pass2Hub] Menguji instansiasi 6 engine Pass 2:');
  for (const id of engineIds) {
    const t0 = performance.now();
    const inst = hub.createEngineInstance(id);
    const elapsed = performance.now() - t0;
    engineInstances[id] = {
      id: inst.id,
      name: inst.name,
      deviceType: inst.deviceType,
      available: inst.available,
      isReady: inst.isReady,
      instantiationMs: Number(elapsed.toFixed(3))
    };
    console.log(`  - [${id}] "${inst.name}" (available=${inst.available}, device=${inst.deviceType}) instansiasi: ${elapsed.toFixed(3)} ms`);
  }

  // 2. Uji waktu switching active engine state
  console.log('[Pass2Hub] Menguji switching activeEngineId:');
  const switchingTimings = {};
  for (const id of engineIds) {
    const t0 = performance.now();
    hub.activeEngineId = id;
    const info = hub.getActiveEngineInfo();
    const elapsed = performance.now() - t0;
    switchingTimings[id] = {
      switchingMs: Number(elapsed.toFixed(3)),
      activeEngineId: info.id
    };
    console.log(`  - Switch ke [${id}]: ${elapsed.toFixed(3)} ms`);
  }

  // 3. Evaluasi computeRecommendation() pada matriks kandidat
  console.log('[Pass2Hub] Menguji evaluasi computeRecommendation() pada 6 skenario matriks:');
  // Text and RTF from the Chrome 158 runs (docs/benchmarks.md §3.1); accuracy is scored by readinessAccuracy().
  const scored = (engineId, model, rtf, text) => ({ engineId, model, rtf, text, supported: true, accuracy: readinessAccuracy(text) });
  const candidateMatrices = [
    {
      scenario: 'A: Chrome 158 Intel gen-9 (accurate ggml beats faster litert)',
      expected: ['wasm-ggml', 'Xenova/whisper-base'],
      results: [
        scored('webgpu', 'Xenova/whisper-tiny', 0.41, 'Republik Indonesia Jakarta Surabaya'),
        scored('litert', 'Xenova/whisper-tiny', 0.277, 'Republik Indonesia Jakarta Surabaya'),
        scored('wasm-ggml', 'Xenova/whisper-base', 0.278, 'republik indonesia jakarta surabaya pancasila'),
        scored('wasm-simd', 'Xenova/whisper-tiny', 1.27, 'Republik Indonesia Jakarta, Surabaya. Pancasila.')
      ]
    },
    {
      scenario: 'B: Equal accuracy -> fastest',
      expected: ['litert', 'Xenova/whisper-tiny'],
      results: [
        scored('webgpu', 'Xenova/whisper-tiny', 0.41, 'Republik Indonesia Jakarta Surabaya'),
        scored('litert', 'Xenova/whisper-tiny', 0.277, 'Republik Indonesia Jakarta Surabaya')
      ]
    },
    {
      scenario: 'C: Accurate but not real-time is excluded',
      expected: ['webgpu', 'Xenova/whisper-tiny'],
      results: [
        scored('webgpu', 'Xenova/whisper-tiny', 0.41, 'Republik Indonesia Jakarta Surabaya'),
        scored('wasm-simd', 'Xenova/whisper-tiny', 1.27, 'Republik Indonesia Jakarta, Surabaya. Pancasila.')
      ]
    },
    {
      scenario: 'D: Nothing real-time -> fastest, warning',
      expected: ['wasm-simd', 'Xenova/whisper-tiny'],
      results: [scored('wasm-simd', 'Xenova/whisper-tiny', 1.27, 'Republik Indonesia Jakarta, Surabaya. Pancasila.')]
    },
    {
      scenario: 'E: All engines failed',
      expected: ['wasm-simd', 'Xenova/whisper-tiny'],
      results: []
    }
  ];

  const evaluationResults = [];
  const evalTimings = [];

  for (const testCase of candidateMatrices) {
    const t0 = performance.now();
    const recommendation = hub.computeRecommendation(testCase.results);
    const evalMs = performance.now() - t0;
    evalTimings.push(evalMs);

    evaluationResults.push({
      scenario: testCase.scenario,
      candidateCount: testCase.results.length,
      evalMs: Number(evalMs.toFixed(4)),
      recommendation
    });

    const [expEngine, expModel] = testCase.expected;
    if (recommendation.pass2Engine !== expEngine || recommendation.whisperModel !== expModel) {
      throw new Error(`Skenario ${testCase.scenario}: rekomendasi ${recommendation.pass2Engine}/${recommendation.whisperModel}, harusnya ${expEngine}/${expModel}`);
    }
    console.log(`  - Skenario [${testCase.scenario}] (${testCase.results.length} kandidat) -> Rekomendasi: ${recommendation.pass2Engine} (${recommendation.whisperModel}, rtf=${recommendation.rtf}) [${evalMs.toFixed(4)} ms]`);
  }

  const avgEvalMs = evalTimings.reduce((a, b) => a + b, 0) / evalTimings.length;

  return {
    engineInstances,
    switchingTimings,
    evaluationScenarios: evaluationResults,
    avgComputeRecommendationMs: Number(avgEvalMs.toFixed(4))
  };
}

// ============================================================================
// MAIN RUNNER
// ============================================================================
async function main() {
  console.log('=============================================================');
  console.log('CatatIn Telemetri Empiris Unit 1: Pass 1 & Pass 2 Hub');
  console.log('Zero-Mock Implementation Benchmark');
  console.log('=============================================================');

  const wavPath = path.resolve(projectRoot, 'web/sample-indonesia-16k.wav');
  if (!fs.existsSync(wavPath)) {
    throw new Error('Berkas audio tidak ditemukan: ' + wavPath);
  }

  const audioInfo = parseWav16kMono(wavPath);
  console.log(`[Audio Info] File: sample-indonesia-16k.wav`);
  console.log(`[Audio Info] Channels: ${audioInfo.channels}, SampleRate: ${audioInfo.sampleRate} Hz, Bits: ${audioInfo.bitsPerSample}`);
  console.log(`[Audio Info] Total Samples: ${audioInfo.samples.length}, Duration: ${audioInfo.durationS.toFixed(3)} s`);

  // Bagian A
  const partA = await runPass1Benchmark(audioInfo);

  // Bagian B
  const partB = runPass1DisabledBenchmark(audioInfo);

  // Bagian C
  const partC = await runPass2HubBenchmark();

  // Ringkasan Telemetri JSON
  const fullTelemetry = {
    benchmark: 'Unit 1: Pass 1 Sherpa-ONNX Zipformer & Koordinator Pass2Hub',
    timestamp: new Date().toISOString(),
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch
    },
    audio: {
      file: 'web/sample-indonesia-16k.wav',
      sampleRate: audioInfo.sampleRate,
      samples: audioInfo.samples.length,
      durationS: Number(audioInfo.durationS.toFixed(3))
    },
    partA_pass1_streaming_zipformer: partA,
    partB_pass1_disabled_baseline: partB,
    partC_pass2_hub_coordinator: partC
  };

  console.log('\n=============================================================');
  console.log('--- OUTPUT TELEMETRI LENGKAP (JSON) ---');
  console.log('=============================================================');
  console.log(JSON.stringify(fullTelemetry, null, 2));

  return fullTelemetry;
}

main().catch((err) => {
  console.error('[Benchmark Error]:', err);
  process.exit(1);
});
