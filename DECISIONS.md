# Catetin - Architectural & Design Decisions (ADR)

Keputusan arsitektur dan aturan desain Catetin Web PWA.

---

## 1. Arsitektur Catetin Web PWA (Prinsip Ponytail)
- **Zero Heavy Framework & Zero Build Step Runtime:**
  - Tidak menggunakan React, Vue, Webpack, atau tumpukan node_modules. Menggunakan fitur peramban native: **Native Web Components** (`<vu-meter>`, `<transcript-view>`, `<notes-view>`) dan **ES Modules**.
  - Bebas flow berbelit/wizard: Tampilan 1-layar langsung siap kerja.
- **Tipografi Bersih (Anti AI-Slop):**
  - Menggunakan font sistem (`system-ui`) dengan kontras tinggi. Hapus seluruh esai/paragraf pengantar panjang; label tombol maksimal 1-2 kata.
- **Pemisahan Kontrol Sesi & Mikrofon:**
  - Tombol **Mulai/Stop** mengatur status sesi perekaman secara global.
  - Tombol **Mic** dapat diaktifkan/dimatikan secara independen tanpa memutus sesi rapat.
- **Dukungan Multi-Tab Audio & Anti-Redundansi:**
  - Audio tab rapat (`getDisplayMedia`) dapat diklik berulang kali untuk menangkap banyak tab sekaligus.
  - Sistem mendeteksi `track.label` untuk mencegah registrasi tab yang sama secara redundan (otomatis memperbarui stream tanpa duplikasi audio).
- **Fleksibilitas Tampilan (Sembunyikan Panel Catatan):**
  - Opsi pengaturan untuk menyembunyikan panel catatan (`<notes-view>`) sehingga transkrip melebar 100% layar.

---

## 2. Implementasi Fitur Web PWA Tanpa Mock (End-to-End Real Implementation)
- **Koneksi catetin.wasm C-ABI Murni (Zero Import Dependencies):**
  - `crates/catetin-wasm/src/lib.rs` mengekspor fungsi C-ABI native murni tanpa pembungkus wasm-bindgen placeholder, sehingga modul WebAssembly dapat diinstansiasi secara instan tanpa pustaka loader eksternal.
  - Resampling 48k->16k mono menggunakan filter anti-aliasing Hann-window Rust, kalkulasi RMS VU meter, segmentasi turn bicara adaptif via `SpeechSegmenter`, dan filter halusinasi.
- **Offloading ASR ke Dedicated Web Worker (`asr-worker.js`):**
  - Inferensi berat Whisper dijalankan 100% pada Web Worker terpisah dengan transfer zero-copy `ArrayBuffer`.
  - Main thread UI dan pemrosesan WebAudio/WASM tetap berjalan mulus 60 FPS tanpa *frame drop* atau audio *glitch*.
  - Menghapus sepenuhnya ketergantungan pada `webkitSpeechRecognition` (Google Cloud Speech API) untuk menjaga privasi lokal dan kinerja konsisten.
- **Kebebasan Pemilihan Model (Pass 1 & Pass 2):**
  - Modal pengaturan 1 layar menyediakan kebebasan memilih model Whisper (Tiny ~39MB, Base ~140MB rekomendasi, Small ~460MB, custom HF ID, atau nonaktif) dan Transducer.
- **Build Container Docker (Zero Host Dependencies):**
  - `catetin.wasm` dibangun lewat `docker build --target export --output web/ .` (clippy `-D warnings` + `cargo test` + build `wasm32`), tanpa toolchain Rust di host.

---

## 3. Telemetry Diagnostik Terpadu, Dynamic Turn Cutting, dan Pembersihan Stream Tab Audio
- **Komponen Telemetry Mandiri (`<catetin-telemetry>`):**
  - Menggabungkan seluruh metrik diagnostik ke dalam satu Custom Element native Web Component (`web/src/components/catetin-telemetry.js`).
  - Menampilkan topologi thread lengkap: Thread 0 (UI Main Thread, 60 FPS, logical cores, heap memory), Thread 1 (WebAudio AudioContext, Rust WASM resampler/VAD memory), dan Thread 2 (ASR Dedicated Worker, WebGPU adapter info, queue depth, RTF, latency ms).
  - Menyediakan log drawer real-time berfilter (AUDIO, VAD, WHISPER, QUEUE, ERROR) dengan fitur salin & bersihkan.
  - Komponen terisolasi 100%: mudah dihapus di kemudian hari hanya dengan menghapus satu baris tag `<catetin-telemetry>`.
- **Feedback Transkripsi Live Real-Time (`TranscriptView.setLiveTurn`):**
  - Begitu suara terdeteksi oleh VAD, feed transkrip langsung menampilkan bar indikator aktif (`⚡ [Speaker]: Mendengarkan... [X.Xs]`) secara real-time, menghilangkan kesan hening saat turn sedang diproses.
- **Dynamic Turn Cutting (4.5s vs 9s):**
  - Mencegah penumpukan antrean Web Worker saat audio video/YouTube diputar secara kontinu tanpa jeda 360ms: jika turn bicara mencapai >= 4.5s dan terdapat penurunan energi RMS, turn dipotong lebih awal sehingga inferensi Whisper berjalan jauh lebih cepat.
- **Pembersihan Stream Tab Audio & Pelabelan Speaker Akurat:**
  - Saat tab audio ditutup (`onended`), sisa buffer audio di `SpeechSegmenter` di-flush seketika menggunakan label tab tersebut (`[Tab X]`), mencegah residu audio tertag secara keliru sebagai `[Anda]`.
  - Jika seluruh stream audio tertutup (mic mati dan 0 tab), VAD di-reset secara instan ke status DIAM/IDLE dan sistem menghentikan listening.

---

## 4. Streaming Transkripsi Live Pass 1, Restorasi Thread Stack Drawer, dan Disertasi WebGPU vs CLI
- **Pass 1 Streaming Live Partial Transcription:**
  - `AudioEngine` mengakumulasi potongan audio 16kHz resampled (`currentTurnPcm`) selama status bicara aktif (`speaking = true`).
  - Setiap interval 1.2 detik, potongan sliding window (hingga 3.5s) dikirim via zero-copy `ArrayBuffer` ke `ASR Worker` (`type: transcribe_interim`).
  - Web Worker mengeksekusi *greedy decoding* cepat (`max_new_tokens: 16`), menghasilkan hipotesis kata langsung secara sub-detik (< 400ms) tanpa menunggu turn selesai.
  - `<transcript-view>` merender kata-kata live secara real-time pada bar `⚡ [Speaker]: "kata..." [X.Xs]`, lalu difinalisasi dengan transkrip penuh oleh Pass 2 saat turn selesai.
- **Pembersihan Runaway Repetition Loop Whisper (`cleanRepetitiveLoops`):**
  - Mencegah hilangnya kalimat transkrip valid saat Whisper mengalami pengulangan loop pada audio bising/musik: fungsi memotong pengulangan 1–4 kata berturut-turut dan mempertahankan teks pembuka yang valid daripada membuang seluruh kalimat.
- **Restorasi Thread Stack & Drawer Tab Telemetry:**
  - Metrik utama sistem (`CPU: 8 Cores`, `GPU: intel (gen-9)`, `RAM`, `VRAM: 2048MB`, `VAD`, `AUDIO`, `WHISPER`, `ANTREAN`, `PERF`) terpasang permanen pada bar utama `#1`.
  - Tombol bilah alat `Thread Stack ▾` dan tab drawer menyediakan inspeksi visual instan terhadap topologi 3 thread (Thread 0 Main UI, Thread 1 WebAudio/Rust WASM DSP, Thread 2 ASR Dedicated Worker).
- **Eliminasi Pemrosesan Panel Catatan Tersembunyi:**
  - Eksekusi `notesView.updateInsights(...)` (perhitungan frekuensi kata, stopwords, agenda, dan mutasi DOM) diguard secara ketat saat opsi "Sembunyikan Panel Catatan" aktif, menghemat siklus CPU utama 100%.
- **Disertasi Arsitektur WebGPU (Browser) vs Native CLI (whisper.cpp):**
  - **Memory & Bandwidth Bottleneck:** Intel Gen-9 iGPU (24 EUs) tidak memiliki VRAM dedicated, melainkan berbagi bus sistem DDR4 (~21–25 GB/s) dengan CPU dan OS. Model Whisper WebGPU dijalankan dalam bobot FP32/FP16 (tanpa kuantisasi GGML 4-bit/8-bit), membebani bandwidth memori terbagi.
  - **Overhead Dispatch & IPC Multi-Layer:** WebGPU Chromium berjalan melalui rantai abstraksi bertingkat: JS (`@xenova/transformers`) -> ONNX Runtime Web -> Dawn -> IPC Mojo -> Chrome GPU Process -> Direct3D 12 -> Intel User Mode Driver. Whisper adalah model *autoregressive seq2seq* yang memerlukan puluhan dispatch shader per token (800–1200 dispatch per turn). Latensi dispatch driver (~200µs × 1000 = ~250ms) mendominasi komputasi shader.
  - **Keunggulan Native CLI:** CLI mengeksekusi AVX2/FMA CPU SIMD terkompilasi langsung ke instruksi mesin x86-64 dengan bobot terkuantisasi `q8_0`/`q5_0` (~40–80 MB) yang sepenuhnya muat di cache CPU L1/L2/L3 (latensi < 10ns, bandwidth > 100 GB/s), tanpa driver kernel boundary atau IPC.

---

## 5. Arsitektur Modular Pass 2 (Adapter Pattern Hub) dan Pipeline Pre-Warming
- **Penegasan Pass 1 Tanpa Deviasi:**
  - Pass 1 difokuskan kembali sebagai Streaming Transducer (Sherpa-ONNX Zipformer2 ID) dengan emisi parsial sub-detik (< 50ms) per frame 160ms.
- **Modular Adapter Pattern Hub (`web/src/engines/`):**
  - Mengisolasi implementasi engine Pass 2 ke dalam 3 adapter mandiri di bawah kontrak interface seragam `Pass2Engine` (`pass2-interface.js`):
    - **Opsi A (`pass2-webgpu.js`):** Akselerasi GPU compute shader via Transformers.js / ONNX Runtime Web.
    - **Opsi B (`pass2-webnn.js`):** Akselerasi hardware native OS melalui W3C WebNN API (`navigator.ml` / DirectML).
    - **Opsi C (`pass2-wasm-simd.js`):** Multi-threaded CPU SIMD murni 8-thread (`SharedArrayBuffer`), bebas overhead driver GPU dan identik dengan biner CPU CLI.
  - Koordinator tunggal `Pass2Hub` (`hub.js`) mengelola instansiasi dan switching engine berdasarkan pengaturan pengguna tanpa mengubah 1 baris pun kode pipeline utama (`app.js`, `audio-engine.js`, `transcript-view.js`).
- **Pipeline Pre-Warming Terstandarisasi:**
  - Setiap engine mengimplementasikan metode `warmup()` wajib yang mengeksekusi 1 langkah dummy pass (audio nol 0.5s, `max_new_tokens: 1`) saat inisialisasi model.
  - Memaksa kompilasi Pipeline State Objects (PSO) dan alokasi memori sebelum rekaman dimulai, mengeliminasi lonjakan latensi (*cold start freeze*) 2–5 detik pada turn bicara pertama.
- **Pilihan Engine Pengguna:**
  - Opsi dropdown *"Engine Pass 2 (Turn Finalizer)"* ditambahkan ke modal Pengaturan (`⚙️`), memungkinkan perbandingan performa langsung antara WebGPU, WASM SIMD, dan WebNN secara real-time.

---

## 6. Fokus Penuh ke Web PWA (CLI Dihapus, 2026-11-26)
- **Keputusan:** `crates/catetin-cli`, `crates/catetin-core`, dan runtime native `native/` (sherpa-onnx + onnxruntime `.dll`/`.so`, 53 MB, di-`include_bytes!` ke biner) dihapus. Web sudah melampaui CLI (CAM++ diarization, 7 engine Pass 2).
- **Yang dipertahankan:** hanya kode Rust yang dipakai web lewat `catetin.wasm` — `resampler.rs`, `vad.rs` (`SpeechSegmenter`), `text.rs` (`is_hallucination`, `format_utterance`) — kini mandiri di `crates/catetin-wasm` (dependensi tunggal: `log`).
- **Konsekuensi:** tidak ada lagi biner desktop/loopback native; rilis berupa bundel `catetin-web.zip`. Runtime `.wasm` vendor tetap di luar git, diambil & diverifikasi sha256 oleh `scripts/fetch-vendor.mjs`.
