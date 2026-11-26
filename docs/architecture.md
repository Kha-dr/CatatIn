# Arsitektur Sistem Catetin Web (PWA In-Browser Speech Intelligence)

Dokumen ini mendefinisikan arsitektur menyeluruh dari aplikasi web Catetin: sistem transkripsi wicara lokal, *zero-cloud*, *zero-mock*, dan berkinerja tinggi yang berjalan 100% di dalam peramban modern (*client-side*).

---

## 1. Filosofi & Paradigma Arsitektur

Catetin Web dirancang dengan prinsip dasar rekayasa sistem berkinerja tinggi (*systems engineering*):

1. **100% Local & Zero Cloud Dependency**:
   Tidak ada audio atau metadata yang dikirim ke server luar (*Google Speech API*, *OpenAI*, dsb). Semua inferensi neural dan pemrosesan DSP dieksekusi di atas silikon perangkat pengguna (CPU SIMD, iGPU/dGPU, atau NPU).
2. **Zero Framework Bloat (Pure Vanilla & Web Standards)**:
   Lapisan UI dibangun murni menggunakan **Native Web Components** (`<transcript-view>`, `<notes-view>`, `<vu-meter>`, `<catetin-telemetry>`) tanpa framework JavaScript berat (React, Vue, Angular). Hal ini membebaskan thread utama dari overhead *Virtual DOM reconciliation*.
3. **Multi-Threaded Workload Decoupling**:
   Thread audio, thread antarmuka (DOM), thread inferensi streaming (Pass 1), dan thread inferensi final (Pass 2) diisolasi secara fisik pada *thread/Web Worker* terpisah untuk menjamin 60 FPS UI dan 0 audio drop.
4. **Cascading Two-Pass ASR**:
   Menggabungkan responsivitas sub-detik model *Transducer* (Pass 1) untuk teks langsung verbatim dengan akurasi tata bahasa model *Whisper* (Pass 2) untuk finalisasi giliran bicara.

---

## 2. Topologi Thread & Alur Data End-to-End

Arsitektur runtime Catetin Web terbagi menjadi 4 thread komputasi independen:

```mermaid
flowchart TD
    subgraph Audio_Thread["1. Real-Time Audio Thread (AudioWorklet)"]
        MIC[Mikrofon 48kHz] --> RESAMPLE[Rust WASM Resampler 48k to 16k]
        TAB[Tab Audio / DisplayMedia] --> RESAMPLE
        RESAMPLE --> RINGBUF[SharedArrayBuffer SPSC RingBuffer]
    end

    subgraph Main_Thread["2. Main UI Thread (DOM & Coordinator)"]
        APP[app.js Lifecycle Coordinator]
        DOM[Native Web Components: transcript-view / vu-meter]
        STATE[State Machine: BOOTSTRAPPING to SYSTEM_READY]
        RINGBUF -.->|VU RMS & VAD Status| DOM
    end

    subgraph Pass1_Thread["3. Pass 1 Dedicated Worker (Streaming Transducer)"]
        WORKER1[sherpa-transducer.worker.js]
        ZIPFORMER[Sherpa-ONNX Zipformer2 ID WASM SIMD]
        RINGBUF -->|160ms Chunks Float32Array| WORKER1
        WORKER1 --> ZIPFORMER
        ZIPFORMER -->|Partial Text TTFT < 360ms| DOM
    end

    subgraph Pass2_Thread["4. Pass 2 Dedicated Worker (Turn Finalizer)"]
        WORKER2[asr-worker.js & Pass2Hub]
        STAGING[VRAM / RAM Contiguous Staging Buffer]
        ENGINES[5 Pluggable Engines: WebGPU / WASM SIMD / WebNN / Direct ORT / GGML]
        RINGBUF -.->|Background Staging PCM| STAGING
        VAD_END[VAD Endpointed / 4.5s Turn Cut] -->|Trigger Transcribe| WORKER2
        STAGING --> ENGINES
        ENGINES -->|Final Punctuate & Formatted Utterance| DOM
    end
```

---

## 3. Sub-Sistem Audio Ingestion & DSP (Rust WebAssembly)

Komponen DSP audio mentah dikompilasi dari Rust ke WebAssembly (`catetin.wasm`) melalui *crate* [`crates/catetin-wasm`](../crates/catetin-wasm/src/lib.rs):

### 3.1. Hann-Window Sinc Resampler (48kHz $\to$ 16kHz)
* **Kebutuhan**: Peramban menangkap mikrofon atau tab audio pada sample rate native perangkat keras (umumnya 48.000 Hz atau 44.100 Hz), sedangkan model ASR (Zipformer dan Whisper) memerlukan input 16.000 Hz mono.
* **Implementasi**: Resampling linier menggunakan filter anti-aliasing berbasis *Hann window*. Mencegah distorsi frekuensi tinggi (*spectral aliasing*) yang dapat menurunkan skor akurasi fonemik model.
* **Performa**: Eksekusi < 0.2 ms per frame 160ms audio pada WebAssembly linear memory.

### 3.2. Speech Activity Detection (VAD) & Dynamic Turn Cutting
* AudioEngine mengimplementasikan segmenter status wicara:
  * **Rule 1 (Trailing Silence)**: Mendeteksi hening 1.2s – 2.4s sebagai penanda akhir kalimat alami (*natural endpointing*).
  * **Rule 2 (Dynamic Turn Cutting)**: Untuk audio berkelanjutan tanpa jeda (seperti video YouTube atau pidato), sistem memotong segmen secara dinamis pada batas 4.5 detik (konten padat) atau 9.0 detik (percakapan normal) untuk mencegah buffer overflow dan menjaga responsivitas Pass 2.

---

## 4. Memori Bersama & Zero-Copy Interop

Untuk menghindari latensi alokasi heap dan penalti serialisasi `Structured Clone` (Boundary 1 IPC), pipeline menggunakan interop memori tingkat rendah:

1. **SharedArrayBuffer & Atomics (Lock-Free SPSC RingBuffer)**:
   * Thread audio menulis PCM 16kHz langsung ke buffer sirkular bersama.
   * Worker membaca data menggunakan sinkronisasi pointer atomic (`Atomics.load` / `Atomics.store`), mengeliminasi siklus alokasi objek `Float32Array` baru di setiap interval 160ms.
2. **WASM Linear Memory Mapping**:
   * Modul Rust mengekspor fungsi alokasi langsung `catetin_alloc_f32` dan `catetin_free_f32`.
   * Data audio disuntikkan langsung ke alamat memori linear WebAssembly tanpa *double copy*.
3. **Pipelining Asinkronik Audio Staging**:
   * Selama pengguna berbicara (`speaking = true`), chunk audio dialirkan simultan: ke Pass 1 untuk transkripsi langsung, dan secara paralel diakumulasikan ke buffer staging teralokasi statis (160.000 float, kapasitas 10 detik).
   * Saat giliran bicara berakhir (`speaking = false`), audio 100% sudah siap di memori. Latensi transfer PCM ke engine Pass 2 adalah **0 ms**.

---

## 5. Pass 1: Streaming Transducer Sejati (< 50ms)

Pass 1 beroperasi di dalam Web Worker terisolasi [`web/src/workers/sherpa-transducer.worker.js`](../web/src/workers/sherpa-transducer.worker.js):

* **Runtime**: Sherpa-ONNX Emscripten WebAssembly (`sherpa-onnx-wasm-main-asr.wasm`).
* **Arsitektur Model**: Pruned Stateless Zipformer2 RNN-T (Encoder, Decoder, Joiner) terkuantisasi INT8 lokal di [`models/sherpa-onnx-streaming-zipformer2-id/`](../models/sherpa-onnx-streaming-zipformer2-id/).
* **Karakteristik Komputasi**:
  * Chunk size: 2.560 float32 (160 ms audio).
  * Time to First Token (TTFT): **357.9 ms**.
  * Latensi inferensi per chunk: **31 ms – 150 ms** (Real-Time Factor: **0.155x**).
* **Fungsi UI**: Memancarkan teks sementara (*interim hypothesis*) secara langsung ke DOM kartu transkrip (`⚡ [Speaker]: "DARI REPUBLIK INDONESIA JAKARTA..."`), memberikan konfirmasi visual instan kepada pengguna saat berbicara.

---

## 6. Pass 2: Engine Hub & 7 Adapter

Pass 2 memfinalisasi teks giliran bicara dengan Whisper. Semua adapter mengimplementasikan [`Pass2Engine`](../web/src/engines/pass2-interface.js) dan dibuat hanya lewat `createPass2Engine()` di [`hub.js`](../web/src/engines/hub.js) (dipakai juga oleh `readiness.worker.js`). Angka performa: [benchmarks.md](benchmarks.md).

### 6.1. Spesifikasi Adapter

| Engine ID | Adapter File | Backend Hardware | Runtime Stack | Format Model & Dtype |
| :--- | :--- | :--- | :--- | :--- |
| `webgpu` | [`pass2-webgpu.js`](../web/src/engines/pass2-webgpu.js) | GPU Compute Shader | WebGPU Dawn / DirectX 12 | ONNX Split: FP32 Encoder + Q4 Decoder (`StaticCache`) |
| `litert` | [`pass2-litert.js`](../web/src/engines/pass2-litert.js) | GPU (ML Drift) / CPU (XNNPACK) | LiteRT.js 2.6.0 | `.tflite` f32 / i8 (`encode` + `decode` signature) |
| `wasm-simd` | [`pass2-wasm-simd.js`](../web/src/engines/pass2-wasm-simd.js) | CPU multi-thread SIMD | ONNX Runtime Web WASM | ONNX Split: FP32 Encoder + Q8 Decoder |
| `direct-ort` | [`pass2-direct-ort.js`](../web/src/engines/pass2-direct-ort.js) | CPU | ONNX Runtime Web langsung | Bobot lokal INT8 `sherpa-onnx-whisper-base` |
| `wasm-ggml` | [`pass2-wasm-ggml.js`](../web/src/engines/pass2-wasm-ggml.js) | CPU SIMD | whisper.cpp Emscripten | `ggml-base-id-q8_0.bin` / `ggml-small-id-q8_0.bin` |
| `webnn-gpu` | [`pass2-webnn-gpu.js`](../web/src/engines/pass2-webnn-gpu.js) | GPU DirectML | W3C WebNN (`navigator.ml`) | ONNX FP32 |
| `webnn` | [`pass2-webnn.js`](../web/src/engines/pass2-webnn.js) | NPU → GPU DirectML | W3C WebNN (`navigator.ml`) | ONNX FP32 encoder + Q4 decoder |

---

## 7. Temuan Rekayasa Kritis: Split-Dtype & StaticCache

Selama implementasi dan pengujian mendalam, ditemukan 2 prinsip rekayasa yang menentukan keberhasilan sistem:

### 7.1. Aturan Wajib Split-Dtype (Mencegah Acoustic Feature Collapse)
* **Akar Masalah**: Kuantisasi skalar INT8 (`q8`) pada modul konvolusi 1D *audio encoder* merusak resolusi energi filterbank Log-Mel kontinu. Akibatnya, representasi akustik bahasa Indonesia runtuh dan memicu halusinasi kata prior global (*"Pancasila"*).
* **Solusi Terverifikasi**: Seluruh engine (WebGPU, WASM SIMD, Direct ORT, GGML) wajib mengadopsi konfigurasi **Split-Dtype**:
  $$\text{Dtype} = \{ \text{encoder\_model}: \text{'fp32'}, \; \text{decoder\_model\_merged}: \text{'q4' / 'q8'} \}$$
  Encoder tetap berada pada presisi floating-point 32-bit untuk menjaga fidelitas spektrogram 100%, sedangkan decoder autoregresif dikuantisasi ke 4-bit/8-bit untuk memangkas konsumsi bandwidth bus memori per token.

### 7.2. WebGPU StaticCache ($T_{\max} = 64$)
* Pada Transformers.js v2, KV-cache decoder dialokasikan secara dinamis di setiap langkah kata baru, memaksa driver GPU mengalokasikan ulang buffer VRAM dan memicu stall sinkronisasi.
* Pada Transformers.js v3 dengan `StaticCache`, buffer KV-cache dialokasikan tetap di VRAM pada ukuran $T_{\max} = 64$ saat inisialisasi awal. Setiap token baru ditulis langsung *in-place* ke slot array yang sudah ada tanpa alokasi ulang, memangkas VRAM dari ~300 MB ke ~85 MB.

---

## 8. Siklus Hidup Bootstrap & Eager Pre-warming

Untuk menjamin latensi 0 ms pada saat pengguna pertama kali berbicara (*0ms first-utterance lag*), sistem mengimplementasikan finite state machine di [`web/src/app.js`](../web/src/app.js):

```
[DOM Ready] ──► BOOTSTRAPPING ──► WARMING_PASS1 ──► WARMING_PASS2 ──► SYSTEM_READY
                     │                   │                   │              │
             Alokasi Audio &     Load Zipformer      Dummy Pass 0.5s    Tombol Mulai Aktif
             Inisialisasi DOM    WASM Transducer    Shader GPU Compile   Badge: Siap (0ms)
```

1. **`BOOTSTRAPPING`**: Alokasi `AudioEngine` dan penyiapan elemen DOM Web Component.
2. **`WARMING_PASS1`**: Inisialisasi dedicated worker Sherpa-ONNX dan pemanasan frame awal Zipformer.
3. **`WARMING_PASS2`**: Eksekusi dummy pass 0.5s audio nol (`max_new_tokens: 1`) pada engine Pass 2 untuk memaksa kompilasi Pipeline State Objects (PSO) di driver DirectX/Vulkan.
4. **`SYSTEM_READY`**: Tombol sesi `#btn-session` dibuka (`disabled = false`) dan badge kesiapan beralih hijau. Seluruh giliran bicara berikutnya dieksekusi instan tanpa lag kompilasi shader.

---

## 9. Keamanan, PWA Offline, & Header COOP/COEP

1. **Header Isolasi Cross-Origin**:
   Server lokal ([`scripts/serve.js`](../scripts/serve.js)) wajib memancarkan header berikut agar peramban mengaktifkan `self.crossOriginIsolated === true`:
   ```http
   Cross-Origin-Opener-Policy: same-origin
   Cross-Origin-Embedder-Policy: require-corp
   ```
   Isolasi ini merupakan syarat mutlak peramban modern untuk mengizinkan akses ke `SharedArrayBuffer` dan multi-threading WebAssembly.
2. **Penyimpanan Berkas Model**:
   * Model streaming Zipformer disimpan lokal di `/models/sherpa-onnx-streaming-zipformer2-id/`.
   * Model Whisper terkuantisasi disimpan lokal di `/models/sherpa-onnx-whisper-base/` dan `ggml-base-id-q8_0.bin`.
   * Dukungan Progressive Web App (PWA) via Service Worker `catetin-pwa-v8` menjamin aplikasi dapat dibuka dan berfungsi penuh saat koneksi internet terputus total.

---

## 10. Likuidasi Bottleneck #1: Ekstraksi Mel-Spectrogram Berkecepatan Tinggi (`mel-spectrogram.js`)

Pada arsitektur awal, ekstraksi Mel-Spectrogram dieksekusi di thread CPU JavaScript melalui pemanggilan `processor(pcm)` pada `@huggingface/transformers`. Hal ini menimbulkan bottleneck sebesar **1.121 ms (21% dari total waktu Pass 2)** untuk audio 6 detik akibat kalkulasi STFT 400-point Hann window dan perkalian matriks 80-channel secara berulang pada 3.000 frame terpad.

### 10.1. Arsitektur `WebGpuMelExtractor`
Modul [`web/src/engines/mel-spectrogram.js`](../web/src/engines/mel-spectrogram.js) mengatasi kemacetan ini melalui:
1. **Compute Shader WebGPU (WGSL)**: Menjalankan STFT 400-point Hann window dan filterbank Mel Slaney 80-channel langsung di workgroup shared memory GPU (`var<workgroup>`), memanfaatkan unit aritmatika vektor hardware GPU.
2. **Active-Frame Pruning**: Hanya menghitung frame aktif nyata dari audio input (contoh: 6.12 detik = 612 frame aktif), lalu mem-pad tensor ke 3.000 frame secara instan menggunakan konstanta kesunyian terhitung `(maxVal - 8.0 + 4.0) * 0.25`, mengeliminasi kalkulasi redundant 2.388 frame di loop CPU lambat.
3. **Bypass Langsung ke Model**: Tensor `[1, 80, 3000]` disuntikkan langsung ke `transcriber.model.generate({ input_features })` tanpa menyentuh wrapper CPU `processor(pcm)`.

### 10.2. Hasil Pengukuran Empiris Pasca-Optimasi (Chrome DevTools)
* **Latensi Ekstraksi Mel**: Terpangkas dari **~1.121 ms** menjadi **7 – 11 ms** (**46,6x lebih cepat**).
* **Total Latensi Pass 2 (Whisper Tiny WebGPU)**: Turun drastis dari **5.349 ms (RTF 0.874x)** menjadi **2.195 – 2.351 ms (RTF 0.384x)**.
* **Akurasi Fonemik**: 100% identik dengan teks ground truth (*"Republik Indonesia Jakarta Surabaya"*).

