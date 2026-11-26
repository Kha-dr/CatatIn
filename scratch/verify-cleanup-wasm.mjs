// Whitebox parity check: old vs rebuilt catetin.wasm on every export audio-engine.js uses.
// Usage: node scratch/verify-cleanup-wasm.mjs <old.wasm> <new.wasm>
import fs from 'node:fs';
import assert from 'node:assert/strict';

const [oldPath, newPath] = process.argv.slice(2);
if (!oldPath || !newPath) throw new Error('usage: <old.wasm> <new.wasm>');

async function load(p) {
  const { instance } = await WebAssembly.instantiate(fs.readFileSync(p), {});
  return instance.exports;
}

function pcm(n, sr, ch) {
  // Deterministic: 0.4s silence, 1.6s 220Hz tone + harmonics, 1.5s silence.
  const out = new Float32Array(n * ch);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const v = t > 0.4 && t < 2.0 ? 0.3 * Math.sin(2 * Math.PI * 220 * t) + 0.1 * Math.sin(2 * Math.PI * 660 * t) : 0;
    for (let c = 0; c < ch; c++) out[i * ch + c] = v;
  }
  return out;
}

function run(w, isOld) {
  const f32 = () => new Float32Array(w.memory.buffer);
  const res = { resampled: [], rms: [], utter: [], speaking: [] };
  const CHUNK = 4800, OUTCAP = 16000 * 20;
  const inPtr = w.catetin_alloc_f32(CHUNK * 2);
  const rsPtr = w.catetin_alloc_f32(CHUNK * 2);
  const utPtr = w.catetin_alloc_f32(OUTCAP);
  const rs = w.catetin_resampler_new(48000, 2, 16000);
  const seg = w.catetin_segmenter_new(16000);
  const src = pcm(48000 * 3.5, 48000, 2);
  for (let off = 0; off < src.length; off += CHUNK * 2) {
    const chunk = src.subarray(off, off + CHUNK * 2);
    f32().set(chunk, inPtr / 4);
    const n = w.catetin_resampler_process(rs, inPtr, chunk.length, rsPtr, CHUNK * 2);
    res.resampled.push(...f32().slice(rsPtr / 4, rsPtr / 4 + n));
    res.rms.push(isOld ? w.catetin_vad_frame_rms(0, rsPtr, n) : w.catetin_vad_frame_rms(rsPtr, n));
    const u = w.catetin_segmenter_feed(seg, rsPtr, n, utPtr, OUTCAP);
    res.utter.push(u);
    res.speaking.push(w.catetin_segmenter_is_speaking(seg));
  }
  res.utter.push(w.catetin_segmenter_flush(seg, utPtr, OUTCAP));
  w.catetin_segmenter_free(seg);
  w.catetin_resampler_free(rs);

  const enc = new TextEncoder(), dec = new TextDecoder();
  const texts = ['terima kasih sudah menonton', 'jangan lupa subscribe dan like', 'rapat dimulai jam sembilan pagi', 'oke oke oke oke oke oke oke oke'];
  res.halluc = [];
  res.formatted = [];
  for (const t of texts) {
    const b = enc.encode(t);
    const p = w.catetin_alloc_u8(b.length);
    new Uint8Array(w.memory.buffer).set(b, p);
    res.halluc.push(w.catetin_is_hallucination(p, b.length));
    const cap = b.length * 4 + 64;
    const o = w.catetin_alloc_u8(cap);
    const n = w.catetin_format_utterance(p, b.length, 0, 0, o, cap);
    res.formatted.push(dec.decode(new Uint8Array(w.memory.buffer, o, n)));
    w.catetin_free_u8(p, b.length);
    w.catetin_free_u8(o, cap);
  }
  return res;
}

const oldW = await load(oldPath);
const newW = await load(newPath);

const removed = ['catetin_vad_new', 'catetin_vad_free', 'catetin_vad_process_frame', 'catetin_clusterer_new',
  'catetin_clusterer_identify', 'catetin_clusterer_count', 'catetin_clusterer_reset', 'catetin_clusterer_free',
  'catetin_cosine_similarity', 'catetin_ipa_to_indonesian'];
for (const name of removed) assert.equal(typeof newW[name], 'undefined', `${name} masih diekspor`);

const a = run(oldW, true);
const b = run(newW, false);
assert.equal(a.resampled.length, b.resampled.length, 'panjang resample beda');
assert.deepEqual(b.resampled, a.resampled, 'output resampler beda');
assert.deepEqual(b.rms, a.rms, 'RMS beda');
assert.deepEqual(b.utter, a.utter, 'panjang utterance segmenter beda');
assert.deepEqual(b.speaking, a.speaking, 'is_speaking beda');
assert.deepEqual(b.halluc, a.halluc, 'is_hallucination beda');
assert.deepEqual(b.formatted, a.formatted, 'format_utterance beda');
assert.ok(a.utter.some((n) => n > 0), 'segmenter tidak pernah menghasilkan utterance (tes tidak bermakna)');

console.log(`OK: ${removed.length} ekspor terhapus; resample ${b.resampled.length} sampel, ${b.rms.length} RMS, utterances ${JSON.stringify(b.utter.filter(Boolean))}, halluc ${JSON.stringify(b.halluc)} identik.`);
