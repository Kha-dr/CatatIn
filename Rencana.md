# Rencana & Backlog

Prinsip aktif dan pekerjaan yang belum dikerjakan. Pekerjaan selesai hanya dicatat di [CHANGELOG.md](./CHANGELOG.md).

---

## Prinsip Arsitektur Aktif

1. **Zero Silent Fallback.** Gagal berarti error yang tampil jelas di UI, bukan pengalihan jalur diam-diam.
2. **Zero Mock.** Kode, label telemetri, dan angka performa merefleksikan komputasi riil.
3. **Satu factory engine.** Ketujuh engine Pass 2 (`webgpu`, `wasm-simd`, `webnn`, `webnn-gpu`, `direct-ort`, `wasm-ggml`, `litert`) hanya dibuat lewat `createPass2Engine()` di `hub.js`; engine yang prasyaratnya tidak ada melempar error eksplisit.
4. **Isolasi pipeline.** `app.js`, `audio-engine.js`, dan `transcript-view.js` tidak bergantung pada detail engine; semua lewat `Pass2Hub` dengan kontrak `Pass2Engine`.

---

## Backlog

### 1. Reproducibilitas runtime `.wasm`

- `web/vendor/whisper-cpp/whisper.{js,wasm}` (build Emscripten sendiri, flag tidak tercatat) tidak bisa dibangun ulang dari repo. Rilis CI butuh repo variable `CATETIN_PREBUILT_URL` (mis. aset GitHub release) yang memuat `whisper.js`, `whisper.wasm`, dan kedua `ggml-*-id-q8_0.bin`; sha256 dikunci di `scripts/fetch-assets.mjs`.
- Ideal: Dockerfile `emscripten/emsdk` untuk whisper.cpp dengan versi upstream & flag terkunci.
- `models/ggml-base-id-q8_0.bin` dan `ggml-small-id-q8_0.bin`: asal & lisensi tidak tercatat. Bukan `ggerganov/whisper.cpp` `ggml-{base,small}-q8_0.bin` (beda isi sejak byte 59, +17 byte). Catat checkpoint sumber + perintah konversi/kuantisasi, atau ganti dengan model ber-sumber jelas.

### 2. `pass2-wasm-ggml.js`: target SIMD eksplisit

- Build CMake Emscripten saat ini memakai `GGML_SYSTEM_ARCH: UNKNOWN` (jalur generik) → decode `RTF 12.985x`. Aktifkan target SIMD/WASM eksplisit pada `ggml-cpu`.

### 3. `pass2-webnn.js`: NPU macet pada graf dinamis (dipantau)

- WebNN NPU masih dalam pengembangan (Chromium/DirectML) dan ada di Watch List README; engine `webnn` tetap ada sebagai opsi eksperimental yang gagal dengan error eksplisit.
- Status terakhir: NPU DirectML timeout `>180s` / `memory access out of bounds` pada partisi graf dinamis KV-cache Whisper. `webnn-gpu` (FP32) `RTF 1.280x` saat diuji terisolasi; timeout `>180s` di suite gabungan, kemungkinan kontensi dengan engine sebelumnya (perlu uji terisolasi ulang).
- Pemicu cek ulang: rilis Chrome stabil baru atau update driver DirectML → jalankan `webnn` di `benchmark.html`.
- Dua engine WebNN berbeda konfigurasi (q4 + `freeDimensionOverrides` vs fp32); penggabungan menunggu NPU berjalan.
- `tests/verify-webnn.mjs` gagal pada cek `setTimeout`, padahal itu timeout warmup sah di `pass2-webnn.js`; perbarui cek agar mengizinkannya.

### 4. LiteRT decode: ukur per step, lalu putuskan

- `pass2-litert.js` menjalankan decoder atas 128 posisi untuk setiap token (tanpa KV cache) dan menyalin seluruh logits `[1×128×51.865]` f32 (~26,6 MB) GPU → CPU per token, padahal argmax hanya butuh satu baris (~400 MB per kalimat 15 token).
- `transcribe()` kini mengembalikan `decodeProfile` (`encodeMs`, `steps`, `decodeRunMs`, `readbackMs`, `readbackMB`, `argmaxMs`); `benchmark.html` mencetaknya. Di WebGPU `readbackMs` ikut mencakup komputasi GPU yang belum selesai saat `run()` kembali.
- Langkah berikut: jalankan `benchmark.html` di Chrome. Bila `readbackMs` dominan → konversi `.tflite` sendiri dengan decoder yang hanya mengeluarkan logits posisi terakhir (atau argmax), langkah konversi dicatat (hindari model tanpa asal seperti `ggml-*-id`).
- Dibuang: decode loop penuh di WASM (sudah = `wasm-ggml`, engine paling lambat) dan speculative decoding (butuh Tiny + Base sekaligus, untung hanya di Base).

### 5. Uji di Chrome (tertunda, prioritas tertinggi)

Sejak cleanup, perubahan berikut baru diverifikasi di Node, belum di browser:
- `index.html`: rekam mic + tab audio lewat DSP AudioWorklet baru (`audio-capture.worklet.js`), Mulai/Jeda/Stop (flush async), runtime sherpa dari `web/vendor/sherpa/`, `catetin.wasm` dengan ABI `catetin_vad_frame_rms(ptr, len)`, cache `sw.js` `v17`.
- `benchmark.html`: angka `decodeProfile` LiteRT (`decodeRunMs` / `readbackMs` / `argmaxMs`) untuk keputusan #4. Benchmark penuh memuat banyak model; jalankan saat RAM longgar.
- Yang dicek: konsol tanpa error, utterance & teks Pass 1/Pass 2 muncul, Stop tidak menggantung, tidak ada `onprocessorerror`.
