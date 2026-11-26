// scripts/download-speaker-model.mjs
// Downloads WeSpeaker / 3D-Speaker CAM++ ONNX model (Apache-2.0) to dist/models/speaker-embedding/campplus.onnx

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TARGET_DIR = path.resolve(__dirname, '../dist/models/speaker-embedding');
const TARGET_FILE = path.join(TARGET_DIR, 'campplus.onnx');

const MODEL_URL = 'https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/main/3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx';

async function main() {
  fs.mkdirSync(TARGET_DIR, { recursive: true });

  if (fs.existsSync(TARGET_FILE)) {
    const stat = fs.statSync(TARGET_FILE);
    if (stat.size > 10 * 1024 * 1024) {
      console.log(`[OK] Model sudah tersedia: ${TARGET_FILE} (${(stat.size / 1024 / 1024).toFixed(2)} MB)`);
      return;
    }
  }

  console.log(`[DOWNLOAD] Mengunduh ${MODEL_URL} ...`);
  const res = await fetch(MODEL_URL, { redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText} saat mengunduh ${MODEL_URL}`);
  }

  const ab = await res.arrayBuffer();
  const buf = Buffer.from(ab);
  if (buf.byteLength < 10 * 1024 * 1024) {
    throw new Error(`Ukuran model tidak valid (${buf.byteLength} bytes).`);
  }

  fs.writeFileSync(TARGET_FILE, buf);
  console.log(`[DONE] Berhasil menyimpan ${TARGET_FILE} (${(buf.byteLength / 1024 / 1024).toFixed(2)} MB)`);
}

main().catch((err) => {
  console.error('[ERROR]', err.message);
  process.exit(1);
});
