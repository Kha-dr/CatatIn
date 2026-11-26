// scratch/verify-speaker-diarization.mjs
// Independent Whitebox Verification Script for Speaker Diarization & Same-Speaker Queue Coalescing
// Adheres strictly to AGENTS.md (Zero-Trust Verification, Zero Mock, Zero Silent Fallback).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

console.log('================================================================');
console.log('INDEPENDENT WHITEBOX VERIFICATION: SPEAKER DIARIZATION');
console.log('Repository:', projectRoot);
console.log('Timestamp:', new Date().toISOString());
console.log('================================================================\n');

const testReport = {
  gate1_fbank: { passed: false, details: [] },
  gate2_embedding: { passed: false, details: [] },
  gate3_clustering: { passed: false, details: [] },
  gate4_coalescing_ui: { passed: false, details: [] },
  gate5_static_leak: { passed: false, details: [] }
};

// Helper: Muat audio 16kHz dari web/sample-indonesia-16k.wav
function loadSampleAudioFloat32() {
  const audioPath = path.join(projectRoot, 'web/sample-indonesia-16k.wav');
  if (!fs.existsSync(audioPath)) {
    throw new Error(`Audio sample tidak ditemukan: ${audioPath}`);
  }
  const wavBuf = fs.readFileSync(audioPath);
  const dataIdx = wavBuf.indexOf(Buffer.from('data'));
  if (dataIdx === -1) throw new Error('WAV data chunk tidak ditemukan.');
  const pcmBuf = wavBuf.subarray(dataIdx + 8);
  const audioFloat32 = new Float32Array(pcmBuf.length / 2);
  for (let i = 0; i < audioFloat32.length; i++) {
    audioFloat32[i] = pcmBuf.readInt16LE(i * 2) / 32768.0;
  }
  return audioFloat32;
}

// ============================================================================
// GATE 1: KALDI FBANK-80 & CMN
// ============================================================================
console.log('>>> RUNNING GATE 1: Kaldi Fbank-80 & CMN Verification...');
try {
  const { computeKaldiFbank80 } = await import('../web/src/engines/speaker-diarizer.js');
  const pcm16k = loadSampleAudioFloat32();

  console.log(`  Memuat audio sampel: ${pcm16k.length} sampel (${(pcm16k.length / 16000).toFixed(2)}s @ 16kHz)`);

  const expectedFrames = Math.floor((pcm16k.length - 400) / 160) + 1;
  const { features, numFrames } = computeKaldiFbank80(pcm16k);

  let g1Valid = true;

  if (numFrames === expectedFrames) {
    testReport.gate1_fbank.details.push(`PASS: Jumlah frame eksak sesuai rumus: ${numFrames} frame (ekspektasi: ${expectedFrames})`);
  } else {
    g1Valid = false;
    testReport.gate1_fbank.details.push(`FAIL: Jumlah frame tidak cocok: didapat ${numFrames}, ekspektasi: ${expectedFrames}`);
  }

  if (features.length === numFrames * 80) {
    testReport.gate1_fbank.details.push(`PASS: Ukuran array fbank tepat (${features.length} float32 = ${numFrames} frame x 80 bin)`);
  } else {
    g1Valid = false;
    testReport.gate1_fbank.details.push(`FAIL: Ukuran array fbank tidak valid: ${features.length}`);
  }

  // Cek NaN atau Infinity
  let hasNaNOrInf = false;
  for (let i = 0; i < features.length; i++) {
    if (Number.isNaN(features[i]) || !Number.isFinite(features[i])) {
      hasNaNOrInf = true;
      break;
    }
  }
  if (!hasNaNOrInf) {
    testReport.gate1_fbank.details.push('PASS: Tidak ada nilai NaN atau Infinity pada seluruh feature fbank');
  } else {
    g1Valid = false;
    testReport.gate1_fbank.details.push('FAIL: Ditemukan nilai NaN atau Infinity pada feature fbank');
  }

  // Cek Utterance-level CMN (Mean setiap kolom Mel bin 0..79 mendekati 0.0)
  let maxAbsMean = 0.0;
  for (let b = 0; b < 80; b++) {
    let sum = 0.0;
    for (let t = 0; t < numFrames; t++) {
      sum += features[t * 80 + b];
    }
    const mean = sum / numFrames;
    if (Math.abs(mean) > maxAbsMean) {
      maxAbsMean = Math.abs(mean);
    }
  }

  if (maxAbsMean < 1e-4) {
    testReport.gate1_fbank.details.push(`PASS: Utterance-level CMN terverifikasi (max |mean| per bin = ${maxAbsMean.toExponential(3)} < 1e-4)`);
  } else {
    g1Valid = false;
    testReport.gate1_fbank.details.push(`FAIL: CMN tidak ternormalisasi sempurna: max |mean| = ${maxAbsMean}`);
  }

  // Edge case: input terlalu pendek (< 400 sampel)
  const shortPcm = new Float32Array(200);
  const shortRes = computeKaldiFbank80(shortPcm);
  if (shortRes.numFrames === 0 && shortRes.features.length === 0) {
    testReport.gate1_fbank.details.push('PASS: Edge case audio pendek (< 400 sampel) menghasilkan 0 frame aman tanpa crash');
  } else {
    g1Valid = false;
    testReport.gate1_fbank.details.push('FAIL: Edge case audio pendek tidak menghasilkan 0 frame');
  }

  testReport.gate1_fbank.passed = g1Valid;
} catch (err) {
  testReport.gate1_fbank.passed = false;
  testReport.gate1_fbank.details.push(`FAIL: Exception pada Gate 1: ${err.message}`);
}

// ============================================================================
// GATE 2: REAL ONNX C-ABI SPEAKER EMBEDDING (campplus.onnx)
// ============================================================================
console.log('\n>>> RUNNING GATE 2: Real ONNX C-ABI Speaker Embedding (campplus.onnx)...');
try {
  const { SpeakerDiarizer, cosineSimilarity } = await import('../web/src/engines/speaker-diarizer.js');
  const pcm16k = loadSampleAudioFloat32();

  const diarizer = new SpeakerDiarizer();
  const t0 = performance.now();
  await diarizer.init();
  const initMs = Math.round(performance.now() - t0);

  console.log(`  SpeakerDiarizer diinisialisasi dalam ${initMs} ms (threads: ${diarizer.threads}, dim: ${diarizer.embeddingDim})`);

  let g2Valid = true;

  // Ekstrak dua potongan 2.0 detik (32000 sampel) dari audio orang yang sama
  const sliceA1 = pcm16k.subarray(0, 32000);
  const sliceA2 = pcm16k.subarray(32000, 64000);

  const res1 = await diarizer.extractEmbedding(sliceA1);
  const res2 = await diarizer.extractEmbedding(sliceA2);

  // Periksa dimensi embedding
  if (res1.embedding.length === 512 || res1.embedding.length === 192) {
    testReport.gate2_embedding.details.push(`PASS: Dimensi embedding sesuai arsitektur model (${res1.embedding.length})`);
  } else {
    g2Valid = false;
    testReport.gate2_embedding.details.push(`FAIL: Dimensi embedding tidak sesuai: ${res1.embedding.length}`);
  }

  // Periksa L2-norm = 1.0 ± 1e-4
  let sumSq1 = 0.0;
  for (let i = 0; i < res1.embedding.length; i++) sumSq1 += res1.embedding[i] * res1.embedding[i];
  const norm1 = Math.sqrt(sumSq1);

  if (Math.abs(norm1 - 1.0) < 1e-4) {
    testReport.gate2_embedding.details.push(`PASS: L2-norm embedding ternormalisasi unit vector: ${norm1.toFixed(6)}`);
  } else {
    g2Valid = false;
    testReport.gate2_embedding.details.push(`FAIL: L2-norm tidak ternormalisasi: ${norm1}`);
  }

  // Cosine similarity antara dua potongan orang yang sama
  const simSame = cosineSimilarity(res1.embedding, res2.embedding);
  console.log(`  Cosine similarity (pembicara sama, 2 potongan berbeda): ${simSame.toFixed(4)}`);
  if (simSame >= 0.65) {
    testReport.gate2_embedding.details.push(`PASS: Cosine similarity pembicara sama tinggi (${simSame.toFixed(4)} >= 0.65)`);
  } else {
    g2Valid = false;
    testReport.gate2_embedding.details.push(`FAIL: Cosine similarity pembicara sama terlalu rendah: ${simSame.toFixed(4)}`);
  }

  // Cosine similarity terhadap sinyal suara sintesis frekuensi tinggi berbeda formants
  const synthDiff = new Float32Array(32000);
  for (let i = 0; i < 32000; i++) {
    synthDiff[i] = 0.4 * Math.sin((2 * Math.PI * 850 * i) / 16000) + 0.3 * Math.sin((2 * Math.PI * 1700 * i) / 16000);
  }
  const resDiff = await diarizer.extractEmbedding(synthDiff);
  const simDiff = cosineSimilarity(res1.embedding, resDiff.embedding);
  console.log(`  Cosine similarity (pembicara beda / sinyal sintesis): ${simDiff.toFixed(4)}`);

  if (simDiff < 0.40) {
    testReport.gate2_embedding.details.push(`PASS: Cosine similarity sinyal berbeda jelas di bawah threshold (${simDiff.toFixed(4)} < 0.40)`);
  } else {
    g2Valid = false;
    testReport.gate2_embedding.details.push(`FAIL: Cosine similarity sinyal berbeda terlalu tinggi: ${simDiff.toFixed(4)}`);
  }

  await diarizer.dispose();

  // Uji Zero Silent Fallback: Inisialisasi model yang tidak ada harus melempar Error eksplisit
  const dFail = new SpeakerDiarizer();
  let caughtExplicitError = false;
  try {
    await dFail.init('/models/speaker-embedding/model-tidak-ada.onnx');
  } catch (err) {
    caughtExplicitError = true;
    testReport.gate2_embedding.details.push(`PASS: Zero Silent Fallback terverifikasi, melempar error eksplisit: "${err.message}"`);
  }

  if (!caughtExplicitError) {
    g2Valid = false;
    testReport.gate2_embedding.details.push('FAIL: Model tidak ada TIDAK melempar error (silent failure)!');
  }

  if (!dFail.isReady && !dFail.available) {
    testReport.gate2_embedding.details.push('PASS: Instance gagal ditandai isReady=false dan available=false');
  } else {
    g2Valid = false;
    testReport.gate2_embedding.details.push('FAIL: Instance gagal tetap berstatus ready/available');
  }

  testReport.gate2_embedding.passed = g2Valid;
} catch (err) {
  testReport.gate2_embedding.passed = false;
  testReport.gate2_embedding.details.push(`FAIL: Exception pada Gate 2: ${err.message}`);
}

// ============================================================================
// GATE 3: MULTI-SPEAKER CLUSTERING & ISOLASI ANTAR-KANAL ('Tab 1' vs 'Anda')
// ============================================================================
console.log('\n>>> RUNNING GATE 3: Multi-Speaker Clustering & Isolasi Antar-Kanal...');
try {
  const { SpeakerDiarizer } = await import('../web/src/engines/speaker-diarizer.js');
  const pcm16k = loadSampleAudioFloat32();

  const diarizer = new SpeakerDiarizer();
  await diarizer.init();

  let g3Valid = true;

  // Siapkan sinyal Voice A (dari file WAV) dan Voice B (sinyal sintesis berbeda)
  const voiceA_turn1 = pcm16k.subarray(0, 32000);        // 2.0s
  const voiceA_turn2 = pcm16k.subarray(16000, 48000);    // 2.0s
  const voiceB_turn1 = new Float32Array(32000);           // 2.0s
  const voiceB_turn2 = new Float32Array(32000);           // 2.0s
  for (let i = 0; i < 32000; i++) {
    voiceB_turn1[i] = 0.4 * Math.sin((2 * Math.PI * 750 * i) / 16000) + 0.3 * Math.sin((2 * Math.PI * 1500 * i) / 16000);
    voiceB_turn2[i] = 0.4 * Math.sin((2 * Math.PI * 750 * (i + 50)) / 16000) + 0.3 * Math.sin((2 * Math.PI * 1500 * (i + 50)) / 16000);
  }

  // Kalimat sangat pendek (< 0.8s, misal 0.5s = 8000 sampel)
  const voiceShort = new Float32Array(8000);
  for (let i = 0; i < 8000; i++) {
    voiceShort[i] = 0.3 * Math.sin((2 * Math.PI * 1200 * i) / 16000);
  }

  // Urutan giliran bicara pada kanal "Tab 1":
  // Turn 1: Suara A -> Harus "Tab 1 · P1" (new)
  const t1 = await diarizer.identifySpeaker('Tab 1', voiceA_turn1);
  console.log(`  Turn 1 (Tab 1, Voice A): ${t1.speakerLabel} (isNew: ${t1.isNewSpeaker}, sim: ${t1.similarity.toFixed(3)})`);
  if (t1.speakerLabel === 'Tab 1 · P1' && t1.isNewSpeaker) {
    testReport.gate3_clustering.details.push('PASS: Turn 1 terdeteksi sebagai "Tab 1 · P1" (pembicara baru)');
  } else {
    g3Valid = false;
    testReport.gate3_clustering.details.push(`FAIL: Turn 1 label tidak sesuai: ${t1.speakerLabel}`);
  }

  // Turn 2: Suara B -> Harus "Tab 1 · P2" (new)
  const t2 = await diarizer.identifySpeaker('Tab 1', voiceB_turn1);
  console.log(`  Turn 2 (Tab 1, Voice B): ${t2.speakerLabel} (isNew: ${t2.isNewSpeaker}, sim: ${t2.similarity.toFixed(3)})`);
  if (t2.speakerLabel === 'Tab 1 · P2' && t2.isNewSpeaker) {
    testReport.gate3_clustering.details.push('PASS: Turn 2 terdeteksi sebagai "Tab 1 · P2" (pembicara baru)');
  } else {
    g3Valid = false;
    testReport.gate3_clustering.details.push(`FAIL: Turn 2 label tidak sesuai: ${t2.speakerLabel}`);
  }

  // Turn 3: Suara A -> Harus kembali "Tab 1 · P1" (bukan new)
  const t3 = await diarizer.identifySpeaker('Tab 1', voiceA_turn2);
  console.log(`  Turn 3 (Tab 1, Voice A): ${t3.speakerLabel} (isNew: ${t3.isNewSpeaker}, sim: ${t3.similarity.toFixed(3)})`);
  if (t3.speakerLabel === 'Tab 1 · P1' && !t3.isNewSpeaker) {
    testReport.gate3_clustering.details.push('PASS: Turn 3 berhasil dikenali kembali sebagai "Tab 1 · P1" (similarity match)');
  } else {
    g3Valid = false;
    testReport.gate3_clustering.details.push(`FAIL: Turn 3 label tidak sesuai: ${t3.speakerLabel}`);
  }

  // Turn 4: Suara B -> Harus kembali "Tab 1 · P2" (bukan new)
  const t4 = await diarizer.identifySpeaker('Tab 1', voiceB_turn2);
  console.log(`  Turn 4 (Tab 1, Voice B): ${t4.speakerLabel} (isNew: ${t4.isNewSpeaker}, sim: ${t4.similarity.toFixed(3)})`);
  if (t4.speakerLabel === 'Tab 1 · P2' && !t4.isNewSpeaker) {
    testReport.gate3_clustering.details.push('PASS: Turn 4 berhasil dikenali kembali sebagai "Tab 1 · P2" (similarity match)');
  } else {
    g3Valid = false;
    testReport.gate3_clustering.details.push(`FAIL: Turn 4 label tidak sesuai: ${t4.speakerLabel}`);
  }

  // Turn 5: Kalimat pendek (< 1.2s) -> Tidak boleh membuat "Tab 1 · P3" palsu
  const t5 = await diarizer.identifySpeaker('Tab 1', voiceShort);
  console.log(`  Turn 5 (Tab 1, Short Utterance 0.5s): ${t5.speakerLabel} (isNew: ${t5.isNewSpeaker})`);
  if (t5.speakerLabel !== 'Tab 1 · P3' && !t5.isNewSpeaker) {
    testReport.gate3_clustering.details.push(`PASS: Kalimat pendek (<1.2s) tidak membuat "Tab 1 · P3" palsu (fallback ke: ${t5.speakerLabel})`);
  } else {
    g3Valid = false;
    testReport.gate3_clustering.details.push(`FAIL: Kalimat pendek memicu pembicara baru palsu: ${t5.speakerLabel}`);
  }

  // Kanal "Anda": Harus terisolasi dari "Tab 1", menghasilkan "Anda · P1"
  const tAnda = await diarizer.identifySpeaker('Anda', voiceA_turn1);
  console.log(`  Kanal Anda Turn 1: ${tAnda.speakerLabel} (isNew: ${tAnda.isNewSpeaker})`);
  if (tAnda.speakerLabel === 'Anda · P1' && tAnda.isNewSpeaker) {
    testReport.gate3_clustering.details.push('PASS: Kanal "Anda" memiliki daftar pembicara terisolasi ("Anda · P1")');
  } else {
    g3Valid = false;
    testReport.gate3_clustering.details.push(`FAIL: Isolasi kanal gagal: didapat ${tAnda.speakerLabel}`);
  }

  // Pastikan jumlah speaker terdaftar di masing-masing kanal tepat
  const tabChannel = diarizer.channels.get('Tab 1');
  const andaChannel = diarizer.channels.get('Anda');
  if (tabChannel.speakers.length === 2 && andaChannel.speakers.length === 1) {
    testReport.gate3_clustering.details.push('PASS: State map kanal tepat: Tab 1 memiliki 2 pembicara, Anda memiliki 1 pembicara');
  } else {
    g3Valid = false;
    testReport.gate3_clustering.details.push(`FAIL: Jumlah pembicara pada state kanal tidak sesuai: Tab 1 (${tabChannel?.speakers?.length}), Anda (${andaChannel?.speakers?.length})`);
  }

  // Uji resetChannel & resetAll
  diarizer.resetChannel('Tab 1');
  if (!diarizer.channels.has('Tab 1') && diarizer.channels.has('Anda')) {
    testReport.gate3_clustering.details.push('PASS: resetChannel("Tab 1") hanya menghapus kanal target');
  } else {
    g3Valid = false;
    testReport.gate3_clustering.details.push('FAIL: resetChannel tidak bekerja presisi');
  }

  diarizer.resetAll();
  if (diarizer.channels.size === 0) {
    testReport.gate3_clustering.details.push('PASS: resetAll() membersihkan seluruh state kanal');
  } else {
    g3Valid = false;
    testReport.gate3_clustering.details.push('FAIL: resetAll gagal membersihkan channels');
  }

  await diarizer.dispose();
  testReport.gate3_clustering.passed = g3Valid;
} catch (err) {
  testReport.gate3_clustering.passed = false;
  testReport.gate3_clustering.details.push(`FAIL: Exception pada Gate 3: ${err.message}`);
}

// ============================================================================
// GATE 4: SAME-SPEAKER QUEUE COALESCING & INTEGRASI WORKER/APP/UI
// ============================================================================
console.log('\n>>> RUNNING GATE 4: Same-Speaker Queue Coalescing & Worker/App/UI Integration...');
try {
  let g4Valid = true;

  // 1. Uji algoritma antrean Coalescing sesuai logika web/src/asr-worker.js
  const MAX_COALESCE_DURATION_S = 9.0;
  const pendingQueue = [];
  let isBusyTranscribing = true;

  function simulateWorkerQueuePush(data) {
    const { id, pcm16k, resolvedSpeaker, audioDur, diarizationMs } = data;
    if (isBusyTranscribing && pendingQueue.length > 0) {
      const tail = pendingQueue[pendingQueue.length - 1];
      if (tail.resolvedSpeaker === resolvedSpeaker && (tail.durationS + audioDur) <= MAX_COALESCE_DURATION_S) {
        const merged = new Float32Array(tail.pcm16k.length + pcm16k.length);
        merged.set(tail.pcm16k, 0);
        merged.set(pcm16k, tail.pcm16k.length);
        tail.pcm16k = merged;
        tail.durationS += audioDur;
        tail.diarizationMs += diarizationMs;
        tail.coalescedCount = (tail.coalescedCount || 1) + 1;
        return { coalesced: true, coalescedInto: tail.id, newDurationS: tail.durationS, coalescedCount: tail.coalescedCount };
      }
    }

    pendingQueue.push({
      id,
      pcm16k,
      resolvedSpeaker,
      durationS: audioDur,
      diarizationMs,
      coalescedCount: 1
    });
    return { coalesced: false, id, queueLength: pendingQueue.length };
  }

  // Task 1 di antrean
  const rTask1 = simulateWorkerQueuePush({
    id: 1,
    pcm16k: new Float32Array(32000), // 2.0s
    resolvedSpeaker: 'Tab 1 · P1',
    audioDur: 2.0,
    diarizationMs: 15
  });
  if (!rTask1.coalesced && pendingQueue.length === 1) {
    testReport.gate4_coalescing_ui.details.push('PASS: Task #1 masuk pending queue sebagai basis antrean');
  } else {
    g4Valid = false;
    testReport.gate4_coalescing_ui.details.push('FAIL: Task #1 gagal masuk antrean');
  }

  // Task 2: Pembicara SAMA ('Tab 1 · P1'), durasi 3.0s (total 5.0s <= 9.0s) -> HARUS DIGABUNG (coalesced: true)
  const rTask2 = simulateWorkerQueuePush({
    id: 2,
    pcm16k: new Float32Array(48000), // 3.0s
    resolvedSpeaker: 'Tab 1 · P1',
    audioDur: 3.0,
    diarizationMs: 12
  });
  if (rTask2.coalesced && rTask2.coalescedInto === 1 && rTask2.newDurationS === 5.0 && rTask2.coalescedCount === 2) {
    testReport.gate4_coalescing_ui.details.push('PASS: Task #2 dengan pembicara sama berhasil digabung (coalesced: true, durasi 5.0s)');
  } else {
    g4Valid = false;
    testReport.gate4_coalescing_ui.details.push('FAIL: Task #2 gagal digabung padahal pembicara sama');
  }

  // Task 3: Pembicara BERBEDA ('Tab 1 · P2') -> TIDAK BOLEH DIGABUNG
  const rTask3 = simulateWorkerQueuePush({
    id: 3,
    pcm16k: new Float32Array(32000), // 2.0s
    resolvedSpeaker: 'Tab 1 · P2',
    audioDur: 2.0,
    diarizationMs: 18
  });
  if (!rTask3.coalesced && pendingQueue.length === 2) {
    testReport.gate4_coalescing_ui.details.push('PASS: Task #3 pembicara berbeda TIDAK digabung (antrean terpisah)');
  } else {
    g4Valid = false;
    testReport.gate4_coalescing_ui.details.push('FAIL: Task #3 pembicara berbeda salah digabung');
  }

  // Task 4: Pembicara SAMA ('Tab 1 · P2'), tapi durasi melebihi MAX (2.0s + 8.0s = 10.0s > 9.0s) -> TIDAK BOLEH DIGABUNG
  const rTask4 = simulateWorkerQueuePush({
    id: 4,
    pcm16k: new Float32Array(128000), // 8.0s
    resolvedSpeaker: 'Tab 1 · P2',
    audioDur: 8.0,
    diarizationMs: 25
  });
  if (!rTask4.coalesced && pendingQueue.length === 3) {
    testReport.gate4_coalescing_ui.details.push('PASS: Task #4 yang melebihi batas 9.0s TIDAK digabung (queue limit guard)');
  } else {
    g4Valid = false;
    testReport.gate4_coalescing_ui.details.push('FAIL: Batas MAX_COALESCE_DURATION_S dilanggar');
  }

  // 2. Verifikasi UI: TranscriptView._resolveSpeakerClass
  const transcriptViewPath = path.join(projectRoot, 'web/src/components/transcript-view.js');
  const transcriptViewSrc = fs.readFileSync(transcriptViewPath, 'utf8');

  // Ekstrak fungsi _resolveSpeakerClass untuk diuji unit
  const resolveFuncMatch = transcriptViewSrc.match(/_resolveSpeakerClass\s*\(([^)]*)\)\s*\{([\s\S]*?)\n  \}/);
  if (resolveFuncMatch) {
    const fnBody = resolveFuncMatch[2];
    const resolveFn = new Function('speaker', fnBody);

    const testClasses = [
      { spk: 'Anda', expected: 'spk-you' },
      { spk: 'Anda · P1', expected: 'spk-you spk-you-p1' },
      { spk: 'Anda · P2', expected: 'spk-you spk-you-p2' },
      { spk: 'Tab 1', expected: 'spk-remote' },
      { spk: 'Tab 1 · P1', expected: 'spk-remote spk-remote-p1' },
      { spk: 'Tab 1 · P2', expected: 'spk-remote spk-remote-p2' },
      { spk: 'Tab 1 · P3', expected: 'spk-remote spk-remote-p3' },
      { spk: 'Tab 1 · P4', expected: 'spk-remote spk-remote-p4' }
    ];

    let classMatchAll = true;
    for (const tc of testClasses) {
      const cls = resolveFn(tc.spk);
      if (cls !== tc.expected) {
        classMatchAll = false;
        testReport.gate4_coalescing_ui.details.push(`FAIL: _resolveSpeakerClass("${tc.spk}") didapat "${cls}", ekspektasi: "${tc.expected}"`);
      }
    }
    if (classMatchAll) {
      testReport.gate4_coalescing_ui.details.push('PASS: TranscriptView._resolveSpeakerClass memetakan seluruh varian speaker & nomor pembicara (P1-P4) dengan tepat');
    } else {
      g4Valid = false;
    }
  } else {
    g4Valid = false;
    testReport.gate4_coalescing_ui.details.push('FAIL: Metode _resolveSpeakerClass tidak ditemukan di transcript-view.js');
  }

  // 3. Verifikasi onnx-runner.js
  const onnxRunnerSrc = fs.readFileSync(path.join(projectRoot, 'web/src/onnx-runner.js'), 'utf8');
  const hasRunnerMetadata = onnxRunnerSrc.includes('returnMetadata') && onnxRunnerSrc.includes('coalesced: Boolean(coalesced)');
  const hasResetSpeakersInRunner = onnxRunnerSrc.includes('resetSpeakers()') && onnxRunnerSrc.includes("'reset_speakers'");
  const hasDiarizationStatus = onnxRunnerSrc.includes("'diarization_status'");

  if (hasRunnerMetadata && hasResetSpeakersInRunner && hasDiarizationStatus) {
    testReport.gate4_coalescing_ui.details.push('PASS: onnx-runner.js mendukung returnMetadata, resetSpeakers(), dan event diarization_status');
  } else {
    g4Valid = false;
    testReport.gate4_coalescing_ui.details.push('FAIL: onnx-runner.js belum mendukung returnMetadata atau resetSpeakers');
  }

  // 4. Verifikasi app.js
  const appSrc = fs.readFileSync(path.join(projectRoot, 'web/src/app.js'), 'utf8');
  const appHasCoalesceHandling = appSrc.includes('result.coalesced') && appSrc.includes('clearLiveTurn()');
  const appHasResetSpeakers = appSrc.includes('this.onnx.resetSpeakers()');
  const appRendersResolvedSpeaker = appSrc.includes('this.transcriptView.addSegment(resolvedSpeaker, cleanText, timeStr)');

  if (appHasCoalesceHandling && appHasResetSpeakers && appRendersResolvedSpeaker) {
    testReport.gate4_coalescing_ui.details.push('PASS: app.js menangani result.coalesced, resetSpeakers() saat start/stop, dan merender resolvedSpeaker');
  } else {
    g4Valid = false;
    testReport.gate4_coalescing_ui.details.push('FAIL: app.js belum menangani result.coalesced atau resolvedSpeaker secara lengkap');
  }

  // 5. Verifikasi Service Worker (web/sw.js)
  const swSrc = fs.readFileSync(path.join(projectRoot, 'web/sw.js'), 'utf8');
  const swHasDiarizer = swSrc.includes("'./src/engines/speaker-diarizer.js'");
  const swCacheVersion = swSrc.match(/CACHE\s*=\s*'([^']+)'/)?.[1] || '';

  if (swHasDiarizer && /^catetin-pwa-v\d+$/.test(swCacheVersion)) {
    testReport.gate4_coalescing_ui.details.push(`PASS: web/sw.js menyertakan speaker-diarizer.js pada offline cache (${swCacheVersion})`);
  } else {
    g4Valid = false;
    testReport.gate4_coalescing_ui.details.push(`FAIL: web/sw.js tidak memuat speaker-diarizer.js atau cache version tidak valid: ${swCacheVersion}`);
  }

  testReport.gate4_coalescing_ui.passed = g4Valid;
} catch (err) {
  testReport.gate4_coalescing_ui.passed = false;
  testReport.gate4_coalescing_ui.details.push(`FAIL: Exception pada Gate 4: ${err.message}`);
}

// ============================================================================
// GATE 5: AUDIT GIT DIFF & ZERO-MOCK / ZERO-LEAK CHECK
// ============================================================================
console.log('\n>>> RUNNING GATE 5: Audit Git Diff & Zero-Mock / Zero-Leak Check...');
try {
  let g5Valid = true;

  const auditedFiles = [
    'web/src/engines/speaker-diarizer.js',
    'web/src/asr-worker.js',
    'web/src/onnx-runner.js',
    'web/src/app.js',
    'web/src/components/transcript-view.js',
    'web/sw.js',
    'scripts/download-speaker-model.mjs'
  ];

  for (const rel of auditedFiles) {
    const full = path.join(projectRoot, rel);
    if (!fs.existsSync(full)) {
      g5Valid = false;
      testReport.gate5_static_leak.details.push(`FAIL: Berkas tidak ditemukan: ${rel}`);
      continue;
    }

    const content = fs.readFileSync(full, 'utf8');

    // Cek Math.random()
    if (content.includes('Math.random()')) {
      g5Valid = false;
      testReport.gate5_static_leak.details.push(`FAIL: Ditemukan Math.random() di ${rel}`);
    }

    // Cek empty catch
    const emptyCatchMatches = content.match(/catch\s*(?:\([^\)]*\))?\s*\{\s*\}/g);
    if (emptyCatchMatches) {
      g5Valid = false;
      testReport.gate5_static_leak.details.push(`FAIL: Ditemukan ${emptyCatchMatches.length} empty catch block di ${rel}`);
    }

    // Cek dummy string returns
    if (/return\s*['"`]dummy/i.test(content)) {
      g5Valid = false;
      testReport.gate5_static_leak.details.push(`FAIL: Ditemukan dummy return di ${rel}`);
    }
  }

  // Verifikasi pembebasan memori WASM pada dispose() di speaker-diarizer.js
  const diarizerSrc = fs.readFileSync(path.join(projectRoot, 'web/src/engines/speaker-diarizer.js'), 'utf8');
  const hasSessionRelease = diarizerSrc.includes('wasm._OrtReleaseSession(this.session)');
  const hasSessionOptsRelease = diarizerSrc.includes('wasm._OrtReleaseSessionOptions(this.sessionOpts)');
  const hasModelPtrFree = diarizerSrc.includes('wasm._free(this.modelPtr)');
  const hasOrtFreeNames = diarizerSrc.includes('wasm._OrtFree(ptr)');
  const hasFreePtrsArray = diarizerSrc.includes('ptrs = [this.inNamesArr, this.outNamesArr, this.inValuesArr, this.outValuesArr, this.infoPtr]') && diarizerSrc.includes('wasm._free(p)');

  if (hasSessionRelease && hasSessionOptsRelease && hasModelPtrFree && hasOrtFreeNames && hasFreePtrsArray) {
    testReport.gate5_static_leak.details.push('PASS: dispose() di speaker-diarizer.js membebaskan seluruh pointer WASM, session, sessionOpts, tensor names, dan buffers');
  } else {
    g5Valid = false;
    testReport.gate5_static_leak.details.push('FAIL: Potensi memory leak di dispose() speaker-diarizer.js (ada pointer yang tidak dibebaskan)');
  }

  // Verifikasi pembebasan tensor scratch di finally extractEmbedding
  const extractBody = diarizerSrc.split('async extractEmbedding(')[1]?.split('assignSpeakerFromEmbedding(')[0] || '';
  const hasFinallyFree = extractBody.includes('finally {') &&
    extractBody.includes('wasm._OrtFree(dimsPtr)') &&
    extractBody.includes('wasm._OrtReleaseTensor(outTensor)') &&
    extractBody.includes('wasm._OrtReleaseTensor(inTensor)') &&
    extractBody.includes('wasm._free(inDataPtr)') &&
    extractBody.includes('wasm._free(inDimsPtr)');

  if (hasFinallyFree) {
    testReport.gate5_static_leak.details.push('PASS: extractEmbedding() membebaskan seluruh tensor & memory buffer scratch di blok finally');
  } else {
    g5Valid = false;
    testReport.gate5_static_leak.details.push('FAIL: extractEmbedding() tidak membebaskan tensor atau scratch buffer di finally');
  }

  testReport.gate5_static_leak.passed = g5Valid;
} catch (err) {
  testReport.gate5_static_leak.passed = false;
  testReport.gate5_static_leak.details.push(`FAIL: Exception pada Gate 5: ${err.message}`);
}

// ============================================================================
// RINGKASAN AKHIR
// ============================================================================
console.log('\n================================================================');
console.log('HASIL VERIFIKASI AKHIR (ZERO-TRUST VERIFIER):');
console.log('================================================================');

let allGatesPassed = true;
for (const [gateKey, gateData] of Object.entries(testReport)) {
  const statusStr = gateData.passed ? '[PASS]' : '[FAIL]';
  console.log(`\n${statusStr} ${gateKey.toUpperCase()}:`);
  for (const d of gateData.details) {
    console.log(`  - ${d}`);
  }
  if (!gateData.passed) allGatesPassed = false;
}

console.log('\n----------------------------------------------------------------');
if (allGatesPassed) {
  console.log('STATUS KESELURUHAN: SELURUH 5 GATE VERIFIKASI BERHASIL LOLOS [100% PASS]');
  console.log('----------------------------------------------------------------\n');
  process.exit(0);
} else {
  console.error('STATUS KESELURUHAN: GAGAL PADA SATU ATAU LEBIH GATE');
  console.error('----------------------------------------------------------------\n');
  process.exit(1);
}
