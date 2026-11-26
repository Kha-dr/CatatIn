#!/usr/bin/env node
// scripts/fetch-assets.mjs - Download third-party runtimes and models (none are in git), pinned by sha256.
// Usage: node scripts/fetch-assets.mjs [vendor|models]   (no argument = both)
//
// Source kinds:
//   'https://...'                    upstream file, used as-is
//   { url, upstream, edits }         upstream file (sha256 `upstream`), then exact string edits
//   { archive, member, edits? }      file inside a pinned release archive
//   { prebuilt }                     our own build output with no public source: taken from
//                                    `${CATETIN_PREBUILT_URL}/<prebuilt>` (https URL or local folder)
// The final file must always match the listed sha256.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NPM = 'https://cdn.jsdelivr.net/npm';
const TJS = `${NPM}/@huggingface/transformers@3.3.3/dist`;
const LRT = `${NPM}/@litertjs/core@2.6.0`;
const HF = 'https://huggingface.co';
const Z2 = `${HF}/spacewave/sherpa-onnx-streaming-zipformer2-id/resolve/4e5a13cbe3e9cd4e3775447d86178ef51759096f`;
const ZE = `${HF}/csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-26/resolve/672fbf1b30579d6585301139bb363f42a0ad4a24`;
const WB = `${HF}/csukuangfj/sherpa-onnx-whisper-base/resolve/bb53ee204431c90d314c1cc08d28d23e5b7927cc`;
const SPK = `${HF}/csukuangfj/speaker-embedding-models/resolve/0743f301363dec56491a490f6d6cbc9d67f9a3bf`;
const WT = `${HF}/litert-community/whisper-tiny/resolve/9d0bc311c487b282cd37dc846a0a75624e0bcd74`;

const ARCHIVES = {
  // Prebuilt sherpa-onnx WASM ASR (168 MB; the bundled English .data model is not extracted).
  sherpa: {
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.7/sherpa-onnx-wasm-simd-v1.13.7-en-asr-zipformer.tar.bz2',
    sha256: '21559527d65f7674a45834870e4f51b0af14be27d4de1043aa6f576d9b426acc',
    dir: 'sherpa-onnx-wasm-simd-v1.13.7-en-asr-zipformer'
  }
};

// sherpa glue edits: take Module from globalThis, drop the preloaded .data package (models load from
// /models/ at runtime), and expose FS for writing model files into the virtual filesystem.
const SHERPA_GLUE_EDITS = [
  ['var Module=typeof Module!="undefined"?Module:{};', 'var Module=typeof Module!="undefined"?Module:(globalThis.Module||{});'],
  [/if\(!Module\["expectedDataFileDownloads"\]\)[\s\S]*?remote_package_size:\d+\}\)\}\)\(\);/, '\n'],
  ['FS.ignorePermissions=false}function postRun(){', 'FS.ignorePermissions=false;Module["FS"]=FS;Module["FS_createDataFile"]=FS_createDataFile;}function postRun(){']
];

const GROUPS = {
  vendor: [
    ['web/vendor/transformers/transformers.min.js', `${TJS}/transformers.min.js`, 'dae0903ce191c1bc5b54b6d4a06051a51673dcbe0d14bb216137e14108a98718'],
    ['web/vendor/transformers/ort-wasm-simd-threaded.jsep.mjs', `${TJS}/ort-wasm-simd-threaded.jsep.mjs`, '2004e7fc76dd246901aaec08a7268cfb9832dcafa9e5a889b7f23f990ffe16ab'],
    ['web/vendor/transformers/ort-wasm-simd-threaded.jsep.wasm', `${TJS}/ort-wasm-simd-threaded.jsep.wasm`, 'd7de09721a4bbc4f3c8a8b8824da82475189bda7ebcfd9ac83e5b162a7d7d479'],
    ['web/vendor/litert/litert-core.mjs', {
      url: `${LRT}/dist/index.js`,
      upstream: '97c795831e67310055fa4c10d3d27e2756cf9b204d1f53852d2a1296b09f0971',
      edits: [['from "@litertjs/wasm-utils"', 'from "./wasm-utils.mjs"']]
    }, '7707d79696bfe61a1dc2cc8a2f00158b3f43eab0138d95da9fd25610d6f7b5bd'],
    ['web/vendor/litert/wasm-utils.mjs', `${NPM}/@litertjs/wasm-utils@2.6.0/dist/index.js`, 'e0e20bc28ab001ac732cf40d15b6eebd24fb0deaeb95eeba5100f51eebf015f2'],
    ['web/vendor/litert/wasm/litert_wasm_internal.js', `${LRT}/wasm/litert_wasm_internal.js`, '43bc8c66b43e04630337c90edcea16b133a9f543d008e496a1550d3a229bc9ac'],
    ['web/vendor/litert/wasm/litert_wasm_internal.wasm', `${LRT}/wasm/litert_wasm_internal.wasm`, '13db768de5c7a087517e46a0172c81102a7983bd159e6e47b0a0b933bae60014'],
    ['web/vendor/litert/wasm/litert_wasm_compat_internal.js', `${LRT}/wasm/litert_wasm_compat_internal.js`, 'cffb7bebb9411e2160d711ccff00c3921b0031a66a692f58c25ce8204b7ec541'],
    ['web/vendor/litert/wasm/litert_wasm_compat_internal.wasm', `${LRT}/wasm/litert_wasm_compat_internal.wasm`, '4190033238e53ec86b832bad4649851ad111025c226c1688cfae20e1f8fe8926'],
    ['web/vendor/litert/wasm/litert_wasm_jspi_internal.js', `${LRT}/wasm/litert_wasm_jspi_internal.js`, 'af44bcbda6fb77bfb48d0bddffdbc6b68da9f7987481bf4f5e87ff7cce531ef8'],
    ['web/vendor/litert/wasm/litert_wasm_jspi_internal.wasm', `${LRT}/wasm/litert_wasm_jspi_internal.wasm`, '24776f94170f0ad825cff8697a0573adab2258276c861db49bf5f9e72b95c291'],
    ['web/vendor/litert/wasm/litert_wasm_threaded_internal.js', `${LRT}/wasm/litert_wasm_threaded_internal.js`, '88f9cde94a3ffd906fc35a9c77eded6ee7e168d149b76344998ced3635f47fc1'],
    ['web/vendor/litert/wasm/litert_wasm_threaded_internal.wasm', `${LRT}/wasm/litert_wasm_threaded_internal.wasm`, '625f55564e869e7bb4d8a14d12ea382868f4ad32555f0f670b94422822611120'],
    ['web/vendor/sherpa/sherpa-onnx-asr.js', 'https://cdn.jsdelivr.net/gh/k2-fsa/sherpa-onnx@v1.13.7/wasm/asr/sherpa-onnx-asr.js', 'd51ae8e8b756ee5e53423ffada0c9702973f154f561aca7984fe0b12f4060178'],
    ['web/vendor/sherpa/sherpa-onnx-wasm-main-asr.js', { archive: 'sherpa', member: 'sherpa-onnx-wasm-main-asr.js', edits: SHERPA_GLUE_EDITS }, 'fcb8b883eeca9b1b64322a84dc03552589b8f6571b97c015be82b2186f6274f4'],
    ['web/vendor/sherpa/sherpa-onnx-wasm-main-asr.wasm', { archive: 'sherpa', member: 'sherpa-onnx-wasm-main-asr.wasm' }, 'd0c15c3042fd61ca2a158a1eeb8b8c2099201f7580945efc8f729d2830cf746d'],
    ['web/vendor/whisper-cpp/whisper.js', { prebuilt: 'whisper.js' }, '40aff0556d263acc0727b9be5578a2242839c6226d1ce7d5b0175a5db9122431'],
    ['web/vendor/whisper-cpp/whisper.wasm', { prebuilt: 'whisper.wasm' }, '35c222ca717c9f96d6858757243e57dfa8145d71ba412b40d68bc5fef145381a']
  ],
  models: [
    ['models/sherpa-onnx-streaming-zipformer2-id/encoder.onnx', `${Z2}/encoder-iter-100000-avg-15-chunk-32-left-256.int8.onnx`, '3a6f85f5d199ad0d495562988af017a75d4ae81b51126db240d959b065d6eaad'],
    ['models/sherpa-onnx-streaming-zipformer2-id/decoder.onnx', `${Z2}/decoder-iter-100000-avg-15-chunk-32-left-256.int8.onnx`, '6544848ca80b557ec3c8569169522dc6243b5bc9b296ea73791728510caacb4a'],
    ['models/sherpa-onnx-streaming-zipformer2-id/joiner.onnx', `${Z2}/joiner-iter-100000-avg-15-chunk-32-left-256.int8.onnx`, '4b89d96292460a92dedcb39e0b17904f10dbad335a8ab11015e567b4864102e0'],
    ['models/sherpa-onnx-streaming-zipformer2-id/tokens.txt', `${Z2}/tokens.txt`, 'f0b6f5bf602d96f60d79bb17192c51eeffb6189250f132b1dfdf72b130d66968'],
    ['models/sherpa-onnx-streaming-zipformer-en-2023-06-26/encoder.onnx', `${ZE}/encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx`, '563fde436d16cf7607cf408cd6b30909819d03162652ef389c2450ced3f45ac1'],
    ['models/sherpa-onnx-streaming-zipformer-en-2023-06-26/decoder.onnx', `${ZE}/decoder-epoch-99-avg-1-chunk-16-left-128.onnx`, '7bf787f90b194b307e5a4ad6a34fadb4e748304c35f78a8d66358a05b13ee6ef'],
    ['models/sherpa-onnx-streaming-zipformer-en-2023-06-26/joiner.onnx', `${ZE}/joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx`, 'd944208d660d67c8d72cd2acaeac971fa5ceb8c80e76c1968148846fedd6e297'],
    ['models/sherpa-onnx-streaming-zipformer-en-2023-06-26/tokens.txt', `${ZE}/tokens.txt`, '49e3c2646595fd907228b3c6787069658f67b17377c60aeb8619c4551b2316fb'],
    ['models/sherpa-onnx-whisper-base/base-encoder.int8.onnx', `${WB}/base-encoder.int8.onnx`, '0b8fb1304b6109976038efff5ace81720e00386f3ff6b54ee8c75291ca0a1e11'],
    ['models/sherpa-onnx-whisper-base/base-decoder.int8.onnx', `${WB}/base-decoder.int8.onnx`, '9759d217388a01b3a4c7c15533201067b48ae819c4daafc8624e64b9409dc02d'],
    ['models/sherpa-onnx-whisper-base/base-tokens.txt', `${WB}/base-tokens.txt`, 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126'],
    ['models/speaker-embedding/campplus.onnx', `${SPK}/3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx`, '357a834f702b80161e5b981182c038e18553c1f2ca752ed6cec2052365d4129b'],
    ['models/whisper_tiny_30s_f32.tflite', `${WT}/whisper_tiny_30s_f32.tflite`, '0c8f0e2a1855909a0c027b4ac3c586fdd299e2b47bf1a4fdab51191bca1e0e89'],
    ['models/whisper_tiny_30s_i8.tflite', `${WT}/whisper_tiny_30s_i8.tflite`, '6748ac565a228c4a00b18d11ea1e2fd7cead3db6fba94e3f0bf35756b13ba4a9'],
    ['models/ggml-base-id-q8_0.bin', { prebuilt: 'ggml-base-id-q8_0.bin' }, '2ac0dc902f477389be18d8b6f6fbe97695197c12ab1392b2f4bea23732c2cfe8'],
    ['models/ggml-small-id-q8_0.bin', { prebuilt: 'ggml-small-id-q8_0.bin' }, '4f976a9aeae18e30d2043887302fe35ba45e8f8cb0a9f9f727d56d32cdef33c9']
  ]
};

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// Stream url to dest, returning its sha256.
async function download(url, dest) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} dari ${url}`);
  const hash = crypto.createHash('sha256');
  const body = Readable.fromWeb(res.body);
  body.on('data', (chunk) => hash.update(chunk));
  await pipeline(body, fs.createWriteStream(dest));
  return hash.digest('hex');
}

function applyEdits(buf, edits, rel) {
  let text = buf.toString('utf8');
  for (const [find, replace] of edits) {
    const next = text.replace(find, replace);
    if (next === text) throw new Error(`${rel}: edit tidak cocok dengan upstream (${String(find).slice(0, 60)})`);
    text = next;
  }
  return Buffer.from(text, 'utf8');
}

const extracted = new Map();
async function archiveDir(key) {
  if (extracted.has(key)) return extracted.get(key);
  const a = ARCHIVES[key];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `catetin-${key}-`));
  const file = path.join(dir, path.basename(a.url));
  const got = await download(a.url, file);
  if (got !== a.sha256) throw new Error(`arsip ${key}: sha256 ${got} != ${a.sha256}`);
  execFileSync('tar', ['-xjf', path.basename(file)], { cwd: dir });
  fs.rmSync(file);
  const out = path.join(dir, a.dir);
  extracted.set(key, out);
  return out;
}

async function produce(rel, source, tmp) {
  if (typeof source === 'string') return download(source, tmp);
  if (source.prebuilt) {
    const base = process.env.CATETIN_PREBUILT_URL;
    if (!base) throw new Error(`${rel}: build sendiri tanpa sumber publik; set CATETIN_PREBUILT_URL.`);
    if (!/^https?:\/\//.test(base)) {
      fs.copyFileSync(path.join(base, source.prebuilt), tmp);
      return sha256File(tmp);
    }
    return download(`${base.replace(/\/+$/, '')}/${source.prebuilt}`, tmp);
  }
  let buf;
  if (source.archive) {
    buf = fs.readFileSync(path.join(await archiveDir(source.archive), source.member));
  } else {
    await download(source.url, tmp);
    buf = fs.readFileSync(tmp);
    if (sha256(buf) !== source.upstream) throw new Error(`${rel}: sha256 upstream ${sha256(buf)} != ${source.upstream}`);
  }
  if (source.edits) buf = applyEdits(buf, source.edits, rel);
  fs.writeFileSync(tmp, buf);
  return sha256(buf);
}

async function fetchOne(rel, source, want) {
  const dest = path.join(root, rel);
  if (fs.existsSync(dest) && (want === null || (await sha256File(dest)) === want)) return `ok       ${rel}`;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  try {
    const got = await produce(rel, source, tmp);
    if (want !== null && got !== want) throw new Error(`${rel}: sha256 ${got} != ${want}`);
    fs.renameSync(tmp, dest);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return `fetched  ${rel} (${(fs.statSync(dest).size / 1048576).toFixed(1)} MB)`;
}

const only = process.argv[2];
if (only && !GROUPS[only]) throw new Error(`Grup tidak dikenal: ${only} (vendor | models)`);
const failures = [];
for (const [name, files] of Object.entries(GROUPS)) {
  if (only && only !== name) continue;
  for (const [rel, source, want] of files) {
    try {
      console.log(await fetchOne(rel, source, want));
    } catch (err) {
      failures.push(err.message.startsWith(rel) ? err.message : `${rel}: ${err.message}`);
    }
  }
}
for (const dir of extracted.values()) fs.rmSync(path.dirname(dir), { recursive: true, force: true });
if (failures.length) {
  console.error(`\n${failures.length} berkas gagal:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
