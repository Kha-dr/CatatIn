# Rencana Riset & Eksperimen Masa Depan

Dokumen ini memuat rencana riset lanjutan, eksplorasi optimasi tingkat rendah, dan spesifikasi eksperimen engine masa depan yang saat ini masih berstatus *on hold* atau belum diimplementasikan.

> [!NOTE]
> Seluruh implementasi dasar dan optimasi pipeline CatatIn telah selesai dan terverifikasi:
> - **Pass 1:** Streaming Transducer Sherpa-ONNX Zipformer2 ID (latensi < 50ms).
> - **Pass 2 Hub:** Modular Adapter Pattern dengan kontrak baku `Pass2Engine` dan pengujian kesiapan di Worker terisolasi (`readiness.worker.js`).
> - **Pass 2 Direct ORT INT8 (Grade S & B Optimasi):** Runtime C-ABI ONNX Runtime Web mandiri dengan multi-threading (4T), pointer heap permanen (zero re-allocation), KV-cache autoregressive decode loop, dan ekstraksi Mel CPU (`pass2-direct-ort.js`), menghasilkan latensi 2.885–3.671 ms (RTF 0.472x–0.60x).
> - **Pass 2 whisper.cpp WASM GGML (Grade B Optimasi):** Adapter C-ABI Emscripten (`pass2-wasm-ggml.js`), streaming model langsung ke WASM heap via chunk 16MB (throughput 465,37 MB/s), model lokal Q8_0 (`ggml-base-id-q8_0.bin` & `ggml-small-id-q8_0.bin`), MIME `.bin` (`serve.js`), serta skrip kompilasi (`scripts/build-whisper-wasm.ps1`) selesai dan terverifikasi 100% whitebox.
> - **Pass 2 WebNN DirectML/NPU:** Adapter W3C WebNN (`pass2-webnn.js`), integrasi `Pass2Hub` (`hub.js`, `index.html`), dan fast Mel extraction (`WebGpuMelExtractor` / `computeCpuMelSpectrogram`) selesai dan terverifikasi 100% whitebox.
> - **AudioWorklet Capture Node (Grade A Optimasi):** Migrasi capture node ke `CatetinCaptureProcessor` (`audio-capture.worklet.js`) di high-priority audio thread dengan zero-allocation double-buffering pool, menghilangkan potensi glitch audio akibat blokade main thread.
> - **Ekstraksi Mel WGSL:** Compute shader WGSL mandiri (7–11 ms) menggantikan CPU (1.121 ms).
> - **Onboarding Hardware Readiness Test (Fase 5.1):** Pengujian micro-benchmark otomatis dan rekomendasi engine.
> - **Self-Host Transformers.js v3.3.3 (Fase 5.3):** Penyimpanan lokal penuh di `web/vendor/transformers/` bebas CDN.
> - **Cache Storage Transducer (Fase 5.4):** Cache 70 MB model Zipformer2 via `CacheStorage`.
>
> Riwayat lengkap seluruh pekerjaan yang telah selesai dapat dilihat di [CHANGELOG.md](./CHANGELOG.md).

---

## 1. Rencana Implementasi Nyata Engine Masa Depan

Dua opsi engine saat ini diintegrasikan secara terisolasi tanpa mengubah kestabilan pipeline audio/UI (`pass2-wasm-ggml.js`, `pass2-webnn.js`):

| Dimensi | `pass2-wasm-ggml.js` | `pass2-webnn.js` |
|---|---|---|
| **Arsitektur** | whisper.cpp C++ via WASM SIMD multi-thread | W3C WebNN API graf komputasi native OS |
| **Backend Target** | CPU Cache L1/L2/L3 (pthreads + SIMD 128-bit) | DirectML (Windows) / NPU / dGPU |
| **Sumber Model** | `dist/models/ggml-base-id-q8_0.bin` (81,77 MB) & `ggml-small-id-q8_0.bin` (264,46 MB) | Model ONNX teroptimasi DirectML |
| **Kelebihan Utama** | 100% identik dengan modul CLI desktop; bebas bug driver GPU | Efisiensi daya tinggi; bebas Mojo IPC loop |
| **Status Saat Ini** | Biner `whisper.js` + `whisper.wasm` terkompilasi via Docker `emsdk` & terverifikasi di Chrome (`RTF 12.985x`, jalur GGML generik) | Adapter W3C WebNN (`pass2-webnn.js` NPU, `pass2-webnn-gpu.js` GPU FP32) terverifikasi; NPU macet pada graf dinamis, GPU FP32 `RTF 1.280x` terisolasi |

### A. whisper.cpp WASM SIMD (`pass2-wasm-ggml.js`) — [TERVERIFIKASI / OPTIMASI SIMD GGML]
- **Status Selesai**: Biner `web/vendor/whisper-cpp/whisper.js` (78,5 KB) dan `whisper.wasm` (1,17 MB) telah dibangun via Docker `emscripten/emsdk` dan terverifikasi di Chrome (`init 3.145 ms`, decode `79.455 ms` / `RTF 12.985x`, akurasi penuh `"republik indonesia jakarta surabaya pancasila"`).
- **Backlog Lanjutan**: Build CMake Emscripten saat ini memakai jalur `GGML_SYSTEM_ARCH: UNKNOWN` (generik). Optimasi lanjutan: aktifkan target SIMD/WASM eksplisit pada `ggml-cpu` untuk menurunkan `decodeMs`.

### B. Native WebNN Graph (`pass2-webnn.js`) — [ADAPTER SELESAI / BUTUH FLAG WEBNN & DIRECTML]
- **Tujuan**: Menjalankan model ASR langsung melalui akselerasi graf native OS (DirectML di Windows) untuk pemanfaatan NPU/GPU dengan konsumsi daya baterai minimal.
- **Status Selesai & Terverifikasi**:
  1. Seluruh kode adapter W3C WebNN (`navigator.ml.createContext`), probing bertingkat NPU (`powerPreference: 'low-power'`) dan GPU (`powerPreference: 'high-performance'`), serta pembersihan siklus hidup `mlContext.destroy()` selesai terverifikasi (Gate 1–3 100% PASS).
  2. Ekstraksi Mel cepat terintegrasi dengan fallback otomatis (`WebGpuMelExtractor` atau `computeCpuMelSpectrogram`).
  3. Integrasi koordinator `Pass2Hub` (`candidateEngines`, prioritas 2) dan antarmuka pemilihan manual di `index.html` terpasang.
- **Prasyarat Runtime Browser**:
  - Membutuhkan browser Chromium dengan flag `chrome://flags/#web-machine-learning-neural-network` aktif dan perangkat keras akselerator NPU/GPU berbasis driver DirectML.

---

## 2. Area 1: Optimasi Loop Decoder Autoregresif GPU (On Hold)

### Permasalahan Fisik: Batas Latensi Sinkronisasi CPU ↔ GPU
Pada model autoregresif Whisper (batch size $B = 1$), setiap pembentukan 1 token baru menuntut siklus bolak-balik:
1. Browser JavaScript mendispatch kernel forward pass decoder ke GPU via Mojo IPC.
2. GPU menghitung logits token berikutnya.
3. Buffer logits ditransfer balik ke CPU melalui pemetaan asynchronous (`mapAsync`).
4. Main thread JS mengeksekusi operasi `argmax` / greedy search.
5. Token baru diinputkan kembali ke antrean GPU.

Transit driver DirectX 12/Dawn dan sinkronisasi buffer memicu *GPU idle bubble* sebesar **4–8 ms per token**. Pada kalimat 15 token, **60–120 ms** hilang murni untuk transit IPC.

### Opsi Eksperimen yang Ditahan (*On Hold*):

#### Opsi 1: Custom WGSL Compute Shader untuk Argmax
- Menulis compute shader WGSL untuk menjalankan operasi reduksi `argmax` langsung di GPU VRAM.
- Menghilangkan transfer buffer logits (~50.000 float per step) ke CPU; hanya indeks token skalar (4 byte) yang dikembalikan ke JS.

#### Opsi 2: Custom Loop Decoding di Level ORT / C-ABI
- Memindahkan seluruh decode loop ke dalam satu modul WebAssembly/C++ terkompilasi, sehingga seluruh sequence token dieksekusi dalam satu kali pemicuan tanpa interupsi per-token dari JavaScript.

#### Opsi 3: Speculative Decoding
- Menggunakan model kecil (Whisper Tiny) untuk memprediksi beberapa kandidat token secara paralel, kemudian memverifikasinya sekaligus menggunakan forward pass tunggal pada model Base.

> **Keputusan**: Seluruh opsi Area 1 saat ini berstatus **ON HOLD** (`pass2-direct-ort` telah selesai diimplementasikan dan dioptimasi multi-thread dengan RTF 0.472x–0.600x, menunggu pembanding baseline dari `pass2-wasm-ggml`).

---

## 3. Daftar Pengawasan Dependensi (Watch List)

| Dependensi | Penggunaan | Status Risiko | Alasan Pemantauan |
|---|---|:---:|---|
| **WebNN (`navigator.ml`)** | `pass2-webnn.js` | 🔴 Tinggi | Bergantung pada flag browser; spesifikasi W3C masih dinamis; backend NPU belum stabil di seluruh OEM. |
| **Transformers.js v3** | `pass2-webgpu.js` | 🟡 Terkelola | Telah di-self-host pada v3.3.3 lokal; pantau rilis v4 untuk perbaikan WebGPU compute shader resmi. |
| **ONNX Runtime Web** | Eksekusi JSEP/WASM | 🟡 Terkelola | Dikunci sesuai versi dependensi Transformers.js lokal di `web/vendor/transformers/`. |
