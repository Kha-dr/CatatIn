#!/usr/bin/env node
// scripts/fetch-vendor.mjs - Fetch gitignored runtime .wasm binaries into web/, pinned by sha256.
// Usage: node scripts/fetch-vendor.mjs
// sherpa-onnx and whisper.cpp binaries have no public pinned build; provide their URL via
// SHERPA_WASM_URL / WHISPER_WASM_URL (e.g. a GitHub release asset) when they are not present locally.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LITERT = 'https://cdn.jsdelivr.net/npm/@litertjs/core@2.6.0/wasm';

const FILES = [
  {
    dest: 'web/vendor/transformers/ort-wasm-simd-threaded.jsep.wasm',
    url: 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.3.3/dist/ort-wasm-simd-threaded.jsep.wasm',
    sha256: 'd7de09721a4bbc4f3c8a8b8824da82475189bda7ebcfd9ac83e5b162a7d7d479'
  },
  { dest: 'web/vendor/litert/wasm/litert_wasm_internal.wasm', url: `${LITERT}/litert_wasm_internal.wasm`, sha256: '13db768de5c7a087517e46a0172c81102a7983bd159e6e47b0a0b933bae60014' },
  { dest: 'web/vendor/litert/wasm/litert_wasm_compat_internal.wasm', url: `${LITERT}/litert_wasm_compat_internal.wasm`, sha256: '4190033238e53ec86b832bad4649851ad111025c226c1688cfae20e1f8fe8926' },
  { dest: 'web/vendor/litert/wasm/litert_wasm_jspi_internal.wasm', url: `${LITERT}/litert_wasm_jspi_internal.wasm`, sha256: '24776f94170f0ad825cff8697a0573adab2258276c861db49bf5f9e72b95c291' },
  { dest: 'web/vendor/litert/wasm/litert_wasm_threaded_internal.wasm', url: `${LITERT}/litert_wasm_threaded_internal.wasm`, sha256: '625f55564e869e7bb4d8a14d12ea382868f4ad32555f0f670b94422822611120' },
  { dest: 'web/src/sherpa/sherpa-onnx-wasm-main-asr.wasm', url: process.env.SHERPA_WASM_URL, sha256: 'd0c15c3042fd61ca2a158a1eeb8b8c2099201f7580945efc8f729d2830cf746d' },
  { dest: 'web/vendor/whisper-cpp/whisper.wasm', url: process.env.WHISPER_WASM_URL, sha256: '35c222ca717c9f96d6858757243e57dfa8145d71ba412b40d68bc5fef145381a' }
];

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const failures = [];

for (const f of FILES) {
  const dest = path.join(root, f.dest);
  if (fs.existsSync(dest) && sha256(fs.readFileSync(dest)) === f.sha256) {
    console.log(`ok       ${f.dest}`);
    continue;
  }
  if (!f.url) {
    failures.push(`${f.dest}: tidak ada atau hash beda, dan URL sumber belum diset (lihat header skrip).`);
    continue;
  }
  const res = await fetch(f.url);
  if (!res.ok) {
    failures.push(`${f.dest}: HTTP ${res.status} dari ${f.url}`);
    continue;
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const got = sha256(buf);
  if (got !== f.sha256) {
    failures.push(`${f.dest}: sha256 ${got} != ${f.sha256} (${f.url})`);
    continue;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buf);
  console.log(`fetched  ${f.dest} (${(buf.length / 1048576).toFixed(1)} MB)`);
}

if (failures.length) {
  console.error(`\n${failures.length} berkas gagal:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
