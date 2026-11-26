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

### 3. `pass2-webnn.js`: NPU macet pada graf dinamis

- NPU DirectML timeout `>180s` / `memory access out of bounds` pada partisi graf dinamis KV-cache Whisper. `webnn-gpu` (FP32) berjalan `RTF 1.280x` hanya saat diuji terisolasi.
- Dua engine WebNN berbeda konfigurasi (q4 + `freeDimensionOverrides` vs fp32); penggabungan menunggu verifikasi di browser dengan WebNN aktif.
- `tests/verify-webnn.mjs` gagal pada cek `setTimeout` (timeout warmup sah di `pass2-webnn.js`); perbarui cek atau hapus timeout.

### 4. Loop decoder autoregresif GPU (On Hold)

Setiap token Whisper butuh siklus JS → GPU → `mapAsync` → `argmax` JS → GPU; _GPU idle bubble_ 4–8 ms per token (60–120 ms per kalimat 15 token).

- **Opsi 1:** compute shader WGSL untuk `argmax` di VRAM; hanya indeks token (4 byte) yang kembali ke JS.
- **Opsi 2:** decode loop penuh di satu modul WASM/C++ tanpa interupsi per-token dari JS.
- **Opsi 3:** speculative decoding (Tiny memprediksi, Base memverifikasi dalam satu forward pass).

### 5. Staging audio Pass 2 selama bicara (Riset)

- Saat ini `audio-engine.js` menampung chunk 160 ms di `currentTurnPcm` dan baru mengirim turn utuh ke worker Pass 2 (Transferable `[pcm.buffer]`) setelah VAD menutup turn; Mel + alokasi tensor baru dimulai setelahnya.
- Ide: begitu VAD `speaking = true`, append tiap chunk ke staging buffer GPU sambil Pass 1 berjalan, sehingga encoder Pass 2 mulai tanpa fase transfer saat turn selesai.

### 6. Ring buffer `SharedArrayBuffer` AudioWorklet ↔ Worker (Riset)

- Ganti `postMessage` per chunk dengan SPSC ring buffer di atas `SharedArrayBuffer` + `Atomics` (COOP/COEP sudah aktif di `serve.js`).

---

## Watch List Dependensi

| Dependensi                 | Penggunaan                                                 |    Risiko    | Alasan                                                                       |
| -------------------------- | ---------------------------------------------------------- | :----------: | ---------------------------------------------------------------------------- |
| **WebNN (`navigator.ml`)** | `pass2-webnn*.js`                                          |  🔴 Tinggi   | Butuh flag browser; spesifikasi W3C masih dinamis; backend NPU belum stabil. |
| **Transformers.js v3.3.3** | `pass2-webgpu.js`, `pass2-wasm-simd.js`, `pass2-webnn*.js` | 🟡 Terkelola | Self-host di `web/vendor/transformers/`; pantau v4.                          |
| **ONNX Runtime Web**       | JSEP/WASM                                                  | 🟡 Terkelola | Terkunci oleh Transformers.js; sha256 di `fetch-assets.mjs`.                 |
| **LiteRT.js 2.6.0**        | `pass2-litert.js`                                          | 🟡 Terkelola | Self-host di `web/vendor/litert/`; varian `i8` ditolak ML Drift WebGPU.      |
