// engines/speaker-diarizer.js - Fast Speaker Diarization Engine (CAM++ & Kaldi 80-bin Fbank)
// Computes Kaldi Fbank-80 with Radix-2 Cooley-Tukey FFT and runs C-ABI ONNX Runtime for Speaker Embedding.
// Supports multi-channel clustering with Online EMA Centroid adaptation and Zero-Mock philosophy.

const SPEAKER_CACHE_NAME = 'catetin-speaker-models-v1';
const MISSING_MODEL_MSG = 'Model Speaker Embedding (dist/models/speaker-embedding/campplus.onnx) belum tersedia. Jalankan: node scripts/download-speaker-model.mjs';

// Kaldi Mel-Scale constants
const FFT_SIZE = 512;
const NUM_FFT_BINS = 257; // (512 / 2) + 1
const NUM_MEL_BINS = 80;
const FRAME_LENGTH = 400; // 25ms @ 16kHz
const FRAME_SHIFT = 160;  // 10ms @ 16kHz
const PREEMPH_COEFF = 0.97;
const LOW_FREQ = 20;
const HIGH_FREQ = 7600;

function hzToMel(f) {
  return 1127.0 * Math.log(1.0 + f / 700.0);
}

function melToHz(m) {
  return 700.0 * (Math.exp(m / 1127.0) - 1.0);
}

// Precomputed Bit-Reversal Table for 512-point Radix-2 FFT
const BIT_REVERSE_512 = new Uint16Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i++) {
  let rev = 0;
  for (let j = 0; j < 9; j++) {
    rev = (rev << 1) | ((i >> j) & 1);
  }
  BIT_REVERSE_512[i] = rev;
}

// Precomputed Twiddle Factors for 512-point FFT
const TWIDDLE_COS_512 = new Float32Array(FFT_SIZE / 2);
const TWIDDLE_SIN_512 = new Float32Array(FFT_SIZE / 2);
for (let i = 0; i < FFT_SIZE / 2; i++) {
  const angle = (-2.0 * Math.PI * i) / FFT_SIZE;
  TWIDDLE_COS_512[i] = Math.cos(angle);
  TWIDDLE_SIN_512[i] = Math.sin(angle);
}

// Precomputed Povey Window for 400 samples: pow(0.5 - 0.5 * cos(2*pi*n / 399), 0.85)
const POVEY_WINDOW = new Float32Array(FRAME_LENGTH);
for (let n = 0; n < FRAME_LENGTH; n++) {
  POVEY_WINDOW[n] = Math.pow(0.5 - 0.5 * Math.cos((2.0 * Math.PI * n) / (FRAME_LENGTH - 1)), 0.85);
}

// Precomputed Kaldi 80-bin Mel Filterbank (sparse representation for fast dot-product)
const lowMel = hzToMel(LOW_FREQ);
const highMel = hzToMel(HIGH_FREQ);
const deltaMel = (highMel - lowMel) / (NUM_MEL_BINS + 1);

const KALDI_MEL_BANKS = [];
for (let m = 0; m < NUM_MEL_BINS; m++) {
  const leftMel = lowMel + m * deltaMel;
  const centerMel = lowMel + (m + 1) * deltaMel;
  const rightMel = lowMel + (m + 2) * deltaMel;

  const leftHz = melToHz(leftMel);
  const centerHz = melToHz(centerMel);
  const rightHz = melToHz(rightMel);

  let startBin = -1;
  let endBin = -1;
  const tempWeights = [];

  for (let k = 0; k < NUM_FFT_BINS; k++) {
    const freq = (k * 16000.0) / FFT_SIZE;
    let weight = 0.0;
    if (freq > leftHz && freq <= centerHz) {
      weight = (freq - leftHz) / (centerHz - leftHz);
    } else if (freq > centerHz && freq < rightHz) {
      weight = (rightHz - freq) / (rightHz - centerHz);
    }
    if (weight > 0.0) {
      if (startBin === -1) startBin = k;
      endBin = k;
      tempWeights.push(weight);
    }
  }

  KALDI_MEL_BANKS.push({
    startBin: startBin === -1 ? 0 : startBin,
    endBin: endBin === -1 ? 0 : endBin,
    weights: new Float32Array(tempWeights)
  });
}

/**
 * Computes standard Kaldi 80-bin Fbank with Povey window and utterance-level CMN.
 * @param {Float32Array} pcm16k 16kHz mono audio samples
 * @returns {{ features: Float32Array, numFrames: number }}
 */
export function computeKaldiFbank80(pcm16k) {
  if (!pcm16k || !(pcm16k instanceof Float32Array) || pcm16k.length < FRAME_LENGTH) {
    return { features: new Float32Array(0), numFrames: 0 };
  }

  const numFrames = Math.floor((pcm16k.length - FRAME_LENGTH) / FRAME_SHIFT) + 1;
  const features = new Float32Array(numFrames * NUM_MEL_BINS);

  // Scratch buffers reused per frame
  const real = new Float32Array(FFT_SIZE);
  const imag = new Float32Array(FFT_SIZE);
  const power = new Float32Array(NUM_FFT_BINS);

  for (let t = 0; t < numFrames; t++) {
    const offset = t * FRAME_SHIFT;

    // 1. Remove DC Offset
    let dcMean = 0.0;
    for (let i = 0; i < FRAME_LENGTH; i++) {
      dcMean += pcm16k[offset + i];
    }
    dcMean /= FRAME_LENGTH;

    for (let i = 0; i < FRAME_LENGTH; i++) {
      real[i] = pcm16k[offset + i] - dcMean;
    }

    // 2. Pre-emphasis: s[i] = s[i] - 0.97 * s[i-1], s[0] = s[0] * (1 - 0.97)
    for (let i = FRAME_LENGTH - 1; i > 0; i--) {
      real[i] -= PREEMPH_COEFF * real[i - 1];
    }
    real[0] *= (1.0 - PREEMPH_COEFF);

    // 3. Povey Windowing
    for (let i = 0; i < FRAME_LENGTH; i++) {
      real[i] *= POVEY_WINDOW[i];
    }
    for (let i = FRAME_LENGTH; i < FFT_SIZE; i++) {
      real[i] = 0.0;
    }
    imag.fill(0.0);

    // 4. In-place Radix-2 Cooley-Tukey FFT (512 points)
    for (let i = 0; i < FFT_SIZE; i++) {
      const j = BIT_REVERSE_512[i];
      if (j > i) {
        const tr = real[i]; real[i] = real[j]; real[j] = tr;
        const ti = imag[i]; imag[i] = imag[j]; imag[j] = ti;
      }
    }

    for (let len = 2; len <= FFT_SIZE; len <<= 1) {
      const halfLen = len >> 1;
      const step = FFT_SIZE / len;
      for (let i = 0; i < FFT_SIZE; i += len) {
        for (let j = 0; j < halfLen; j++) {
          const k = j * step;
          const c = TWIDDLE_COS_512[k];
          const s = TWIDDLE_SIN_512[k];
          const uRe = real[i + j];
          const uIm = imag[i + j];
          const vRe = real[i + j + halfLen] * c - imag[i + j + halfLen] * s;
          const vIm = real[i + j + halfLen] * s + imag[i + j + halfLen] * c;
          real[i + j] = uRe + vRe;
          imag[i + j] = uIm + vIm;
          real[i + j + halfLen] = uRe - vRe;
          imag[i + j + halfLen] = uIm - vIm;
        }
      }
    }

    // 5. Power Spectrum for bins 0..256
    for (let k = 0; k < NUM_FFT_BINS; k++) {
      power[k] = real[k] * real[k] + imag[k] * imag[k];
    }

    // 6. Mel Filterbank Multiplication & Log Energy
    const fOffset = t * NUM_MEL_BINS;
    for (let m = 0; m < NUM_MEL_BINS; m++) {
      const filter = KALDI_MEL_BANKS[m];
      let energy = 0.0;
      const sBin = filter.startBin;
      const w = filter.weights;
      for (let k = 0; k < w.length; k++) {
        energy += power[sBin + k] * w[k];
      }
      features[fOffset + m] = Math.log(Math.max(energy, 1e-10));
    }
  }

  // 7. Utterance-level Cepstral Mean Normalization (CMN)
  if (numFrames > 0) {
    for (let b = 0; b < NUM_MEL_BINS; b++) {
      let sumB = 0.0;
      for (let t = 0; t < numFrames; t++) {
        sumB += features[t * NUM_MEL_BINS + b];
      }
      const meanB = sumB / numFrames;
      for (let t = 0; t < numFrames; t++) {
        features[t * NUM_MEL_BINS + b] -= meanB;
      }
    }
  }

  return { features, numFrames };
}

/**
 * Normalizes vector with L2 norm.
 * @param {Float32Array} vec Input vector
 * @returns {Float32Array} Normalized copy
 */
export function l2Normalize(vec) {
  if (!vec || vec.length === 0) return new Float32Array(0);
  let sumSq = 0.0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i];
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  const out = new Float32Array(vec.length);
  if (norm < 1e-12) {
    return out;
  }
  const invNorm = 1.0 / norm;
  for (let i = 0; i < vec.length; i++) {
    out[i] = vec[i] * invNorm;
  }
  return out;
}

/**
 * Computes cosine similarity between two vectors [-1.0, 1.0].
 * @param {Float32Array} vecA
 * @param {Float32Array} vecB
 * @returns {number}
 */
export function cosineSimilarity(vecA, vecB) {
  if (!vecA || !vecB || vecA.length !== vecB.length || vecA.length === 0) {
    return 0.0;
  }
  let dot = 0.0;
  let normA = 0.0;
  let normB = 0.0;
  for (let i = 0; i < vecA.length; i++) {
    const a = vecA[i];
    const b = vecB[i];
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom < 1e-12) return 0.0;
  const sim = dot / denom;
  return Math.max(-1.0, Math.min(1.0, sim));
}

async function loadSpeakerModelBytes(subPath) {
  const isNode = typeof window === 'undefined' && typeof process !== 'undefined' && Boolean(process?.versions?.node);

  if (isNode) {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');

    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const projectRoot = path.resolve(thisDir, '../../..');

    const cleanPath = subPath.replace(/^\/+/, '');
    const candidates = [];
    if (cleanPath.includes('campplus.onnx')) {
      candidates.push(path.resolve(projectRoot, 'dist/models/speaker-embedding/campplus.onnx'));
      candidates.push(path.resolve(projectRoot, 'dist', cleanPath));
      candidates.push(path.resolve(projectRoot, 'web', cleanPath));
    } else {
      candidates.push(path.resolve(projectRoot, cleanPath));
      candidates.push(path.resolve(projectRoot, 'dist', cleanPath));
    }

    for (const c of candidates) {
      if (fs.existsSync(c)) {
        try {
          const buf = fs.readFileSync(c);
          if (buf && buf.byteLength > 1024 * 1024) {
            return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
          }
        } catch (readErr) {
          console.warn('[SpeakerDiarizer] Gagal membaca berkas kandidat:', c, readErr);
        }
      }
    }
    throw new Error(MISSING_MODEL_MSG);
  }

  // Browser environment
  const url = subPath.startsWith('/') ? subPath : `/${subPath}`;
  let cache = null;
  if (typeof caches !== 'undefined') {
    try {
      cache = await caches.open(SPEAKER_CACHE_NAME);
      const cachedResponse = await cache.match(url);
      if (cachedResponse && cachedResponse.ok) {
        const ab = await cachedResponse.arrayBuffer();
        if (ab.byteLength > 1024 * 1024) {
          return new Uint8Array(ab);
        }
      }
    } catch (cacheErr) {
      console.warn('[SpeakerDiarizer] Cache read dilewati:', cacheErr);
    }
  }

  let res;
  try {
    res = await fetch(url);
  } catch (netErr) {
    throw new Error(`${MISSING_MODEL_MSG} (${netErr.message})`);
  }

  if (!res || !res.ok) {
    throw new Error(MISSING_MODEL_MSG);
  }

  const buf = await res.arrayBuffer();
  if (buf.byteLength < 1024 * 1024) {
    throw new Error(MISSING_MODEL_MSG);
  }

  if (cache) {
    try {
      await cache.put(url, new Response(buf, { headers: res.headers }));
    } catch (cachePutErr) {
      console.warn('[SpeakerDiarizer] Gagal menulis ke cache:', cachePutErr);
    }
  }

  return new Uint8Array(buf);
}

export class SpeakerDiarizer {
  constructor(options = {}) {
    this.similarityThreshold = options.similarityThreshold ?? 0.52;
    this.emaAlpha = options.emaAlpha ?? 0.20;
    this.minNewSpeakerDurationS = options.minNewSpeakerDurationS ?? 1.2;
    this.maxSpeakersPerChannel = options.maxSpeakersPerChannel ?? 6;

    // channelLabel -> { speakers: Array<{ id, label, centroid: Float32Array, count }>, lastSpeakerLabel: string | null }
    this.channels = new Map();

    this.available = false;
    this.isReady = false;
    this.threads = 1;

    this.wasm = null;
    this.session = null;
    this.sessionOpts = null;
    this.modelPtr = null;
    this.infoPtr = null;

    this.embeddingDim = 512;
    this.inNamesArr = null;
    this.outNamesArr = null;
    this.inValuesArr = null;
    this.outValuesArr = null;
  }

  async init(modelPath = '/models/speaker-embedding/campplus.onnx') {
    await this.dispose();

    const isNode = typeof window === 'undefined' && typeof process !== 'undefined' && Boolean(process?.versions?.node);
    let ortWasmFactory;

    if (isNode) {
      const path = await import('node:path');
      const { fileURLToPath, pathToFileURL } = await import('node:url');
      const thisDir = path.dirname(fileURLToPath(import.meta.url));
      const jsepPath = path.resolve(thisDir, '../../vendor/transformers/ort-wasm-simd-threaded.jsep.mjs');
      const mod = await import(pathToFileURL(jsepPath).href);
      ortWasmFactory = mod.default;
    } else {
      const jsepUrl = new URL('../../vendor/transformers/ort-wasm-simd-threaded.jsep.mjs', import.meta.url).href;
      const mod = await import(jsepUrl);
      ortWasmFactory = mod.default;
    }

    let hwConcurrency = 4;
    if (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) {
      hwConcurrency = navigator.hardwareConcurrency;
    } else if (isNode) {
      const os = await import('node:os');
      hwConcurrency = os.cpus()?.length || 4;
    }
    this.threads = Math.min(4, Math.max(1, hwConcurrency));

    this.wasm = await ortWasmFactory({ numThreads: this.threads });
    this.wasm._OrtInit(this.threads, 3);

    // Muat bytes model dengan validasi zero-silent-fallback
    let modelBytes;
    try {
      modelBytes = await loadSpeakerModelBytes(modelPath);
    } catch (err) {
      this.available = false;
      this.isReady = false;
      throw err;
    }

    this.modelPtr = this.wasm._malloc(modelBytes.byteLength);
    this.wasm.HEAPU8.set(modelBytes, this.modelPtr);

    this.sessionOpts = this.wasm._OrtCreateSessionOptions(3, 1, 1, 0, 0, 0, 0, 3, 0, 0);
    this.session = await this.wasm._OrtCreateSession(this.modelPtr, modelBytes.byteLength, this.sessionOpts);
    if (!this.session) {
      this.available = false;
      this.isReady = false;
      throw new Error('Gagal membuat ONNX Runtime Session untuk speaker embedding.');
    }

    // Alokasi struktur pointer I/O tetap
    this.inNamesArr = this.wasm._malloc(4);
    this.outNamesArr = this.wasm._malloc(4);
    this.inValuesArr = this.wasm._malloc(4);
    this.outValuesArr = this.wasm._malloc(4);
    this.infoPtr = this.wasm._malloc(16);

    const inNamePtr = this.wasm._OrtGetInputName(this.session, 0);
    const outNamePtr = this.wasm._OrtGetOutputName(this.session, 0);
    this.wasm.HEAP32[this.inNamesArr >> 2] = inNamePtr;
    this.wasm.HEAP32[this.outNamesArr >> 2] = outNamePtr;

    // Warmup singkat (1 detik sinyal sinusoidal 16kHz) & deteksi dimensi output
    const warmupAudio = new Float32Array(16000);
    for (let i = 0; i < 16000; i++) {
      warmupAudio[i] = Math.sin((2.0 * Math.PI * 440.0 * i) / 16000.0) * 0.1;
    }

    this.isReady = true;
    try {
      await this.extractEmbedding(warmupAudio);
      this.available = true;
    } catch (warmupErr) {
      await this.dispose();
      throw warmupErr;
    }
  }

  async extractEmbedding(pcm16k) {
    if (!this.isReady || !this.session) {
      throw new Error('SpeakerDiarizer belum diinisialisasi.');
    }

    const { features, numFrames } = computeKaldiFbank80(pcm16k);
    if (numFrames < 10) {
      throw new Error('Audio terlalu pendek untuk ekstraksi speaker embedding (< 10 frame).');
    }

    const tStart = performance.now();
    const wasm = this.wasm;

    let inDimsPtr = null;
    let inDataPtr = null;
    let inTensor = null;
    let outTensor = null;
    let dimsPtr = null;

    try {
      inDimsPtr = wasm._malloc(12);
      wasm.HEAP32[inDimsPtr >> 2] = 1;
      wasm.HEAP32[(inDimsPtr >> 2) + 1] = numFrames;
      wasm.HEAP32[(inDimsPtr >> 2) + 2] = NUM_MEL_BINS;

      const dataByteLength = features.byteLength;
      inDataPtr = wasm._malloc(dataByteLength);
      wasm.HEAPF32.set(features, inDataPtr >> 2);

      inTensor = wasm._OrtCreateTensor(1, inDataPtr, dataByteLength, inDimsPtr, 3, 1);
      wasm.HEAP32[this.inValuesArr >> 2] = inTensor;
      wasm.HEAP32[this.outValuesArr >> 2] = 0;

      const ret = await wasm._OrtRun(
        this.session,
        this.inNamesArr,
        this.inValuesArr,
        1,
        this.outNamesArr,
        1,
        this.outValuesArr,
        0
      );

      if (ret !== 0) {
        throw new Error(`Speaker embedding _OrtRun gagal dengan kode status ${ret}`);
      }

      outTensor = wasm.HEAP32[this.outValuesArr >> 2];
      if (!outTensor) {
        throw new Error('Gagal mendapatkan output tensor dari speaker embedding model.');
      }

      const infoCode = wasm._OrtGetTensorData(outTensor, this.infoPtr, this.infoPtr + 4, this.infoPtr + 8, this.infoPtr + 12);
      if (infoCode !== 0) {
        throw new Error(`_OrtGetTensorData gagal dengan kode status ${infoCode}`);
      }

      const dataPtr = wasm.HEAP32[(this.infoPtr >> 2) + 1];
      dimsPtr = wasm.HEAP32[(this.infoPtr >> 2) + 2];
      const numDims = wasm.HEAP32[(this.infoPtr >> 2) + 3];

      let dim = this.embeddingDim;
      if (numDims >= 2) {
        dim = wasm.HEAP32[(dimsPtr >> 2) + (numDims - 1)];
        this.embeddingDim = dim;
      }

      const rawEmbedding = new Float32Array(wasm.HEAPF32.buffer, dataPtr, dim);
      const embedding = l2Normalize(new Float32Array(rawEmbedding));

      const latencyMs = Math.round(performance.now() - tStart);
      return { embedding, numFrames, latencyMs };
    } finally {
      if (dimsPtr) {
        try { wasm._OrtFree(dimsPtr); } catch (err) { console.warn('[SpeakerDiarizer] Free dimsPtr error:', err); }
      }
      if (outTensor) {
        try { wasm._OrtReleaseTensor(outTensor); } catch (err) { console.warn('[SpeakerDiarizer] Release outTensor error:', err); }
      }
      if (inTensor) {
        try { wasm._OrtReleaseTensor(inTensor); } catch (err) { console.warn('[SpeakerDiarizer] Release inTensor error:', err); }
      }
      if (inDataPtr) {
        try { wasm._free(inDataPtr); } catch (err) { console.warn('[SpeakerDiarizer] Free inDataPtr error:', err); }
      }
      if (inDimsPtr) {
        try { wasm._free(inDimsPtr); } catch (err) { console.warn('[SpeakerDiarizer] Free inDimsPtr error:', err); }
      }
    }
  }

  assignSpeakerFromEmbedding(channelLabel, embedding, durationS = 2.0) {
    if (!embedding || embedding.length === 0) {
      throw new Error('assignSpeakerFromEmbedding membutuhkan embedding Float32Array yang valid.');
    }

    let channel = this.channels.get(channelLabel);
    if (!channel) {
      channel = { speakers: [], lastSpeakerLabel: null };
      this.channels.set(channelLabel, channel);
    }

    // Jika belum ada speaker di kanal ini: daftarkan speaker pertama
    if (channel.speakers.length === 0) {
      const id = 1;
      const label = `${channelLabel} · P${id}`;
      const centroid = l2Normalize(embedding);
      const count = 1;
      channel.speakers.push({ id, label, centroid, count });
      channel.lastSpeakerLabel = label;
      return { speakerLabel: label, speakerId: id, similarity: 1.0, isNewSpeaker: true };
    }

    // Hitung kemiripan kosinus dengan semua centroid pembicara
    let bestSpk = channel.speakers[0];
    let bestSim = -1.0;
    for (const spk of channel.speakers) {
      const sim = cosineSimilarity(embedding, spk.centroid);
      if (sim > bestSim) {
        bestSim = sim;
        bestSpk = spk;
      }
    }

    // Jika kemiripan di atas ambang batas: update centroid dengan EMA
    if (bestSim >= this.similarityThreshold) {
      const oldCentroid = bestSpk.centroid;
      const newCentroid = new Float32Array(oldCentroid.length);
      const alpha = this.emaAlpha;
      for (let i = 0; i < oldCentroid.length; i++) {
        newCentroid[i] = (1.0 - alpha) * oldCentroid[i] + alpha * embedding[i];
      }
      bestSpk.centroid = l2Normalize(newCentroid);
      bestSpk.count++;
      channel.lastSpeakerLabel = bestSpk.label;
      return { speakerLabel: bestSpk.label, speakerId: bestSpk.id, similarity: bestSim, isNewSpeaker: false };
    }

    // Jika di bawah ambang batas:
    // Jika durasi terlalu pendek: jangan buat pembicara baru (fallback ke lastSpeakerLabel atau bestSpk)
    if (durationS < this.minNewSpeakerDurationS) {
      const fallbackLabel = channel.lastSpeakerLabel || bestSpk.label;
      const fallbackSpk = channel.speakers.find(s => s.label === fallbackLabel) || bestSpk;
      return { speakerLabel: fallbackSpk.label, speakerId: fallbackSpk.id, similarity: bestSim, isNewSpeaker: false };
    }

    // Jika slot speaker masih tersedia di kanal ini: buat speaker baru
    if (channel.speakers.length < this.maxSpeakersPerChannel) {
      const id = channel.speakers.length + 1;
      const label = `${channelLabel} · P${id}`;
      const centroid = l2Normalize(embedding);
      const count = 1;
      channel.speakers.push({ id, label, centroid, count });
      channel.lastSpeakerLabel = label;
      return { speakerLabel: label, speakerId: id, similarity: bestSim, isNewSpeaker: true };
    }

    // Jika sudah mencapai kapasitas maksimum speaker kanal: gunakan pembicara terdekat
    channel.lastSpeakerLabel = bestSpk.label;
    return { speakerLabel: bestSpk.label, speakerId: bestSpk.id, similarity: bestSim, isNewSpeaker: false };
  }

  async identifySpeaker(channelLabel, pcm16k) {
    const durationS = pcm16k ? pcm16k.length / 16000.0 : 0.0;
    const channel = this.channels.get(channelLabel);

    if (durationS < 0.35 && channel && channel.lastSpeakerLabel) {
      const spk = channel.speakers.find(s => s.label === channel.lastSpeakerLabel);
      return {
        speakerLabel: channel.lastSpeakerLabel,
        speakerId: spk ? spk.id : 1,
        similarity: 1.0,
        isNewSpeaker: false,
        latencyMs: 0,
        embedding: spk ? spk.centroid : null
      };
    }

    const { embedding, latencyMs } = await this.extractEmbedding(pcm16k);
    const match = this.assignSpeakerFromEmbedding(channelLabel, embedding, durationS);
    return {
      ...match,
      latencyMs,
      embedding
    };
  }

  resetChannel(channelLabel) {
    this.channels.delete(channelLabel);
  }

  resetAll() {
    this.channels.clear();
  }

  async dispose() {
    if (this.wasm) {
      const wasm = this.wasm;

      if (this.session) {
        if (this.inNamesArr) {
          const ptr = wasm.HEAP32[this.inNamesArr >> 2];
          if (ptr) { try { wasm._OrtFree(ptr); } catch (err) { console.warn('[SpeakerDiarizer] Free inName error:', err); } }
        }
        if (this.outNamesArr) {
          const ptr = wasm.HEAP32[this.outNamesArr >> 2];
          if (ptr) { try { wasm._OrtFree(ptr); } catch (err) { console.warn('[SpeakerDiarizer] Free outName error:', err); } }
        }
        try { wasm._OrtReleaseSession(this.session); } catch (err) { console.warn('[SpeakerDiarizer] Release session error:', err); }
        this.session = null;
      }

      if (this.sessionOpts) {
        try { wasm._OrtReleaseSessionOptions(this.sessionOpts); } catch (err) { console.warn('[SpeakerDiarizer] Release sessionOpts error:', err); }
        this.sessionOpts = null;
      }

      if (this.modelPtr) {
        try { wasm._free(this.modelPtr); } catch (err) { console.warn('[SpeakerDiarizer] Free modelPtr error:', err); }
        this.modelPtr = null;
      }

      const ptrs = [this.inNamesArr, this.outNamesArr, this.inValuesArr, this.outValuesArr, this.infoPtr];
      for (const p of ptrs) {
        if (p) {
          try { wasm._free(p); } catch (err) { console.warn('[SpeakerDiarizer] Free ptr error:', err); }
        }
      }
      this.inNamesArr = null;
      this.outNamesArr = null;
      this.inValuesArr = null;
      this.outValuesArr = null;
      this.infoPtr = null;
    }

    this.available = false;
    this.isReady = false;
  }
}
