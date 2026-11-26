# Catetin 🎙️

> **Aplikasi Notulensi & Transkripsi Rapat Offline, Driverless, dan Dual-Pass ASR untuk Web (PWA).**  
> 100% Berjalan Lokal di Peramban Pengguna • Nol API Cloud • Nol Biaya Layanan Eksternal.

---

## Daftar Isi

1. [Ringkasan Arsitektur](#ringkasan-arsitektur)
2. [Arsitektur Dual-Pass ASR](#arsitektur-dual-pass-asr)
3. [Engine Pass 2](#engine-pass-2)
4. [Panduan Menjalankan Proyek](#panduan-menjalankan-proyek)
5. [Struktur Proyek](#struktur-proyek)
6. [Indeks Dokumentasi Teknis](#indeks-dokumentasi-teknis)
7. [Watch List](#watch-list)
8. [Lisensi](#lisensi)

---

## Ringkasan Arsitektur

Catetin mengadopsi arsitektur **Dual-Pass Asynchronous ASR** yang memisahkan beban kerja antara responsivitas live instan saat pengguna berbicara (_Pass 1_) dan akurasi tata bahasa ber-tanda baca saat jeda bicara terdeteksi (_Pass 2_). Seluruh model diunduh satu kali ke penyimpanan lokal browser (Cache Storage) dan dieksekusi secara lokal murni menggunakan akselerasi WebAssembly SIMD, WebGPU, atau WebNN DirectML.

```
[ Mikrofon / Loopback Audio 16kHz ]
                 │
                 ├──► [ Pass 1: Zipformer2 Streaming WASM ] ──► Teks Live Interim (Per 160ms)
                 │                                                (Kapital, 0ms latency)
                 │
            [ VAD Pause ]
                 │
                 └──► [ Pass 2: Whisper Turn Finalizer ] ──────► Teks Final Sempurna
                           └── 6 engine (lihat Engine Pass 2)       (Tata bahasa + Tanda baca)
```

---

## Arsitektur Dual-Pass ASR

| Kategori               | Pass 1 (Streaming Live ASR)                                | Pass 2 (Turn Finalizer ASR)                                            |
| :--------------------- | :--------------------------------------------------------- | :--------------------------------------------------------------------- |
| **Tujuan Arsitektur**  | Responsivitas instan kata-per-kata ke layar saat berbicara | Akurasi maksimal, kapitalisasi, dan tanda baca saat hening             |
| **Model Default**      | **Zipformer2 ID (70.9 MB)**                                | **Whisper Tiny (39 MB) / Base (140 MB)**                               |
| **Pemicu Eksekusi**    | Terus-menerus per chunk audio 160 ms (2.560 sampel)        | Asinkron saat jeda bicara terdeteksi oleh VAD                          |
| **Format Bobot**       | INT8 C-ABI WebAssembly                                     | Split FP32 (Encoder) + Q4/Q8 (Decoder)                                 |
| **Latensi Tipikal**    | RTF **0,152x – 0,161x** (TTFT 389 – 805 ms)                | Tiny WebGPU RTF **0,366x – 0,696x** ([benchmarks](docs/benchmarks.md)) |
| **Karakteristik Teks** | Teks mentah kapital tanpa tanda baca (_verbatim raw_)      | Teks rapi ber-tata bahasa dengan koma & titik                          |

---

## Engine Pass 2

Semua engine dibuat lewat `createPass2Engine()` di [`web/src/engines/hub.js`](web/src/engines/hub.js); prasyarat yang tidak ada → error eksplisit (tanpa fallback diam-diam). Model per engine: `PASS2_MODELS` di `hub.js`; uji onboarding memilih pasangan engine + model yang real-time (RTF < 1) dengan akurasi tertinggi pada kalimat sampel (WebNN tidak ikut diuji). Angka & rekomendasi: [docs/benchmarks.md](docs/benchmarks.md).

| ID           | Berkas                | Backend                                                 | Status                   |
| :----------- | :-------------------- | :------------------------------------------------------ | :----------------------- |
| `webgpu`     | `pass2-webgpu.js`     | Transformers.js WebGPU, FP32 encoder / Q4 decoder       | Tiny / Base / Small      |
| `litert`     | `pass2-litert.js`     | LiteRT.js WebGPU (ML Drift) / WASM (XNNPACK), `.tflite` | Tiny (f32 / i8), tercepat |
| `wasm-simd`  | `pass2-wasm-simd.js`  | ONNX Runtime WASM SIMD multi-thread                     | Tiny, CPU tanpa WebGPU   |
| `wasm-ggml`  | `pass2-wasm-ggml.js`  | whisper.cpp v1.9.5 WASM SIMD, `ggml-*-id-q8_0.bin`      | Base / Small, paling akurat |
| `webnn-gpu`  | `pass2-webnn-gpu.js`  | WebNN DirectML GPU FP32                                 | Tiny, eksperimental      |
| `webnn`      | `pass2-webnn.js`      | WebNN DirectML NPU → GPU                                | Tiny, NPU gagal          |

WebNN butuh flag `chrome://flags/#web-machine-learning-neural-network` (atau `edge://flags/...`) → **Enabled**, lalu relaunch.

---

## Panduan Menjalankan Proyek

### 1. Siapkan runtime & model (sekali)

```bash
# Unduh runtime vendor (Transformers.js/ORT, LiteRT, sherpa-onnx) dan model ke web/vendor/ & models/, semua dicek sha256.
node scripts/fetch-assets.mjs            # atau: vendor | models
```

Tidak ada berkas pihak ketiga di git; semuanya punya sumber publik terkunci. `whisper.js`/`whisper.wasm` dibangun dari source (langkah 3). Model disajikan `serve.js` pada `/models/…`.

### 2. Jalankan server lokal

```bash
# COOP/COEP aktif (dibutuhkan SharedArrayBuffer & WebGPU)
node scripts/serve.js
```

Buka `http://localhost:8085`. Benchmark: `http://localhost:8085/benchmark.html`.

### 3. Build WASM sendiri (Docker, tanpa toolchain lokal)

```bash
# catetin.wasm: clippy -D warnings + cargo test + build wasm32 -> web/catetin.wasm
docker build --target export --output web/ .

# whisper.cpp v1.9.5 (emsdk 6.0.13, WASM SIMD) + shim whisper-wasm/catetin_whisper.c -> engine wasm-ggml
docker build --target whisper-export --output web/vendor/whisper-cpp .
```

### Dari zip rilis

`catetin-web.zip` (GitHub Release) sudah berisi `web/` lengkap dengan runtime vendor dan whisper.cpp, plus `scripts/`. Model tidak ikut (> 1 GB):

```bash
node scripts/fetch-assets.mjs models
node scripts/serve.js
```

### 4. Verifikasi

```bash
node tests/verify-speaker-diarization.mjs
node tests/verify-grade-s-a-b.mjs
node tests/bench-unit1-pass1-and-hub.mjs
```

---

## Struktur Proyek

```
catatin/
├── crates/catetin-wasm/   # Rust → catetin.wasm: resampler, speech segmenter, filter transkrip
├── web/                   # PWA (index.html, benchmark.html, sw.js, src/, vendor/)
│   ├── src/engines/       # Pass2Hub + 6 engine Pass 2, mel-spectrogram, speaker-diarizer
│   └── vendor/            # runtime pihak ketiga (gitignored, fetch-assets.mjs)
├── models/                # Model lokal (gitignored), disajikan di /models/
├── scripts/               # serve.js, fetch-assets.mjs
├── tests/                 # Skrip verifikasi whitebox & benchmark Node
├── docs/                  # architecture.md, benchmarks.md
├── whisper-wasm/          # shim C whisper.cpp untuk engine wasm-ggml
├── Dockerfile             # Build catetin.wasm & whisper.cpp wasm
├── DECISIONS.md           # ADR
├── Rencana.md             # Backlog & riset aktif
└── CHANGELOG.md
```

---

## Indeks Dokumentasi Teknis

- [docs/architecture.md](docs/architecture.md): arsitektur Web PWA, state machine pre-warming, compute shader.
- [docs/benchmarks.md](docs/benchmarks.md): hasil benchmark engine & model.
- [DECISIONS.md](DECISIONS.md): Architecture Decision Records.
- [Rencana.md](Rencana.md): backlog & eksperimen yang belum dikerjakan.

---

## Watch List

Dependensi yang masih berkembang atau berisiko berubah; dicek ulang tiap rilis Chrome / upstream. Semua runtime diambil `scripts/fetch-assets.mjs` (versi & sha256 terkunci), tidak di-track git.

| Dependensi | Penggunaan | Risiko | Alasan |
| --- | --- | :---: | --- |
| **WebNN (`navigator.ml`)** | `pass2-webnn*.js` | 🔴 Tinggi | Masih dalam pengembangan: butuh flag browser, spesifikasi W3C dinamis, backend NPU DirectML belum stabil. Uji ulang `webnn` (NPU) di `benchmark.html` tiap rilis Chrome stabil / update driver DirectML. |

**Status WebNN (Chrome 158, 2026-11-26):** NPU (`webnn`) tidak stabil pada graf dinamis KV-cache Whisper: `memory access out of bounds`, macet tanpa progres (uji readiness menghentikannya lewat idle timeout 180 s), sesekali lulus (init 57 s). `webnn-gpu` (FP32) jalan: RTF 0,716x, init 62 s, tetapi WebNN hanya mengambil 50/311 dan 139/579 node (sisanya CPU). Kedua engine beda konfigurasi (q4 + `freeDimensionOverrides` vs fp32); digabung bila NPU sudah jalan. Angka: [benchmarks §3.1](docs/benchmarks.md).
| **Transformers.js 3.3.3** | `pass2-webgpu.js`, `pass2-wasm-simd.js`, `pass2-webnn*.js` | 🟡 Terkelola | Di `web/vendor/transformers/`; pantau v4. |
| **ONNX Runtime Web** | JSEP/WASM | 🟡 Terkelola | Versi ikut Transformers.js 3.3.3. |
| **LiteRT.js 2.6.0** | `pass2-litert.js` | 🟡 Terkelola | Di `web/vendor/litert/`; varian `i8` ditolak ML Drift WebGPU. |
| **sherpa-onnx 1.13.7** | Pass 1 (`sherpa-transducer.worker.js`) | 🟡 Terkelola | Glue rilis + 3 edit tercatat; upgrade = cek ulang edit. |

---

## Lisensi

[MIT](LICENSE). Runtime pihak ketiga di `web/vendor/` (tidak di-track, diambil `scripts/fetch-assets.mjs`) serta model di `models/` memakai lisensinya masing-masing: [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt).
