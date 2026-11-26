# Refactoring & Technical Backlog `web/src`

Dasar: audit `web/src` dan `web/src/engines` serta analisis arsitektur ASR pipeline.
Prinsip: perubahan terkecil yang menuntaskan masalah (ponytail). Hapus dulu, tambah belakangan.

> [!NOTE]
> Seluruh riwayat pekerjaan refactoring & pengerasan sistem yang telah selesai dan terverifikasi (Fase 0 Sinkronisasi Dokumentasi & Audit Arsitektur, Fase 1 Bug Fixes, Fase 2 Zero Mock & Zero Fallback Engines, Fase 3 Pembersihan Kode Mati, Fase 4 Optimasi Transfer & Render, Fase 5.1 Onboarding Hardware Test, Fase 5.3 Self-Host Transformers.js, Fase 5.4 Cache Storage Model Transducer, Fase 6 Audit Fixes #36–#49, Implementasi Penuh Pass2DirectOrtEngine & CPU Mel Spectrogram, Implementasi Adapter C-ABI Pass2WasmGgmlEngine, Implementasi Adapter Pass2WebNnEngine, Verifikasi Matriks Penuh 30 Kombinasi, serta Optimasi Bottleneck Grade S, A, & B termasuk Migrasi AudioWorklet) telah dipindahkan dan didokumentasikan secara rinci di [CHANGELOG.md](./CHANGELOG.md).

---

## Prinsip Arsitektur Aktif

1. **Zero Silent Fallback (Tanpa Fallback Tersembunyi).** Gagal berarti error yang tampil jelas di UI, bukan pengalihan jalur secara diam-diam.
2. **Zero Mock (Tanpa Data Fiktif).** Kode, label diagnostik telemetri, dan angka performa harus merefleksikan operasi komputasi riil.
3. **5 Opsi Engine Pass 2 Tetap Terdaftar.** Seluruh opsi engine (`webgpu`, `wasm-simd`, `direct-ort`, `wasm-ggml`, `webnn`) tetap dipertahankan pada antarmuka. Engine `webgpu`, `wasm-simd`, dan `direct-ort` (khusus `whisper-base`) berstatus aktif/READY. Engine `wasm-ggml` dan `webnn` telah selesai diimplementasikan adapter-nya dan terverifikasi secara independen; melempar exception eksplisit dan jujur saat prasyarat runtime (biner WASM whisper.cpp atau flag `navigator.ml`) belum tersedia di peramban.
4. **Isolasi Modular Pipeline.** Pipeline audio dan UI (`app.js`, `audio-engine.js`, `transcript-view.js`) tidak boleh bergantung pada detail implementasi engine tertentu. Seluruh interaksi diarahkan melalui koordinator `Pass2Hub` berbasis kontrak `Pass2Engine`.

---

## Backlog / Item yang Belum Dikerjakan

### 1. Status Implementasi Adapter Pass 2 Engine

1. **`pass2-wasm-ggml.js` (Adapter & Toolchain Selesai — Pending Eksekusi Kompilasi Emscripten)**:
   - Seluruh kode adapter JavaScript (`pass2-wasm-ggml.js`), alokasi C-ABI heap WASM (`_whisper_init_from_buffer`, `_whisper_full`), streaming model 16MB chunk (`_streamModelIntoWasmHeap` @ 465,37 MB/s), caching `catetin-ggml-models-v1`, endpoint server `.bin` (`scripts/serve.js`), serta model kuantisasi lokal `ggml-base-id-q8_0.bin` (81,77 MB) & `ggml-small-id-q8_0.bin` (264,46 MB) telah selesai diimplementasikan dan terverifikasi secara independen (Gate 1–3 100% PASS).
   - Skrip otomatisasi kompilasi `scripts/build-whisper-wasm.ps1` telah siap; satu-satunya langkah manual yang tersisa hanyalah menjalankan `.\scripts\build-whisper-wasm.ps1` setelah `emsdk` dipasang di mesin untuk memproduksi biner runtime `web/vendor/whisper-cpp/whisper.wasm`.
2. **`pass2-webnn.js` (Adapter & Integrasi Selesai — Membutuhkan Flag WebNN & Akselerator DirectML)**:
   - Seluruh kode adapter W3C WebNN (`navigator.ml` DirectML NPU/GPU), ekstraksi Mel cepat (`WebGpuMelExtractor` / `computeCpuMelSpectrogram`), pembersihan siklus hidup `mlContext.destroy()`, serta integrasi `Pass2Hub` (`hub.js`, `index.html`) telah selesai diimplementasikan dan terverifikasi secara independen melalui uji whitebox (Gate 1–3 100% PASS).
   - Penggunaan di runtime browser membutuhkan flag eksperimental Chromium (`chrome://flags/#web-machine-learning-neural-network`) aktif serta perangkat keras NPU/GPU berdriver DirectML.

---

### 2. Eksperimen Optimasi Performa Masa Depan

#### Area 1: GPU Argmax & Decoupled Decode Loop (On Hold)
- **Kondisi Saat Ini**: Ditahan (*on hold*).
- **Rencana Riset**: Membangun custom WGSL compute shader untuk operasi `argmax` langsung di GPU guna mengeliminasi latensi transit IPC CPU ↔ GPU (Mojo IPC) sebesar 4–8 ms per token pada decode loop Whisper.
