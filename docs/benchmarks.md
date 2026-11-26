# Benchmark ASR Pipeline Catetin

Satu-satunya sumber angka benchmark. Semua angka diukur di peramban lokal lewat [`web/benchmark.html`](../web/benchmark.html), tanpa cloud.

---

## 1. Lingkungan & Metodologi

* **Audio uji**: [`web/sample-indonesia-16k.wav`](../web/sample-indonesia-16k.wav), 6,12 s, 97.903 sampel float32, 16 kHz mono.
* **Ground truth**: *"Republik Indonesia Jakarta Surabaya Pancasila"*.
* **Platform**: Google Chrome (Windows x86_64), WebGPU / DirectML, CPU dengan WASM SIMD 128-bit.
* **Aturan**: Pass 1 (streaming) dan Pass 2 (finalizer) diukur terpisah; setiap engine × model Pass 2 diperingkat mandiri. RTF = waktu decode / durasi audio (< 1,0 = lebih cepat dari real-time).

---

## 2. Pass 1 (Streaming Live)

| Engine | Model | RTF | TTFT |
| :--- | :--- | :---: | :---: |
| Sherpa-ONNX Zipformer2 ID (WASM SIMD 1 core) | Zipformer2 ID INT8 (70,9 MB) | 0,152x – 0,161x | 389 – 805 ms |

---

## 3. Pass 2 (Finalizer) — Run Terbaru

| # | Engine | Model | Decode (ms) | RTF | Output |
| :---: | :--- | :--- | :---: | :---: | :--- |
| 1 | `webgpu` (`pass2-webgpu.js`) | Whisper Tiny | 2.241 – 4.257 | 0,366x – 0,696x | "Republik Indonesia Jakarta Surabaya" |
| 1 | `webgpu` | Whisper Base | 5.134 – 5.830 | 0,839x – 0,953x | "Republik Indonesia Jakarta Surabaya" |
| 2 | `litert` WebGPU (`pass2-litert.js`) | `whisper_tiny_30s_f32.tflite` | 1.875 – 2.179 (init 16.337 – 17.939) | 0,306x – 0,356x | "Republik Indonesia Jakarta Surabaya" — tercepat absolut; varian `i8` ditolak ML Drift WebGPU |
| 3 | `wasm-simd` (`pass2-wasm-simd.js`) | Whisper Tiny | 6.420 – 9.043 | 1,049x – 1,478x | "Republik Indonesia Jakarta, Surabaya. Pancasila." (Base: RTF 1,922x – 7,526x, "Pancasila") |
| 4 | `direct-ort` (dihapus 2026-11-26) | Whisper Base INT8 | 8.901 – 12.090 | 1,455x – 1,976x | "Panja Sila" |
| 5 | `litert` WASM | `whisper_tiny_30s_i8.tflite` | 19.856 – 22.056 | 3,245x – 3,605x | "Republik Indonesia Jakarta Surabaya" |
| 6 | `webnn-gpu` (`pass2-webnn-gpu.js`) | Whisper Tiny FP32 | 7.835 (init 127.569, terisolasi) | 1,280x | "Republik Indonesia Jakarta Surabaya"; timeout > 180 s di suite gabungan |
| 7 | `wasm-ggml` (`pass2-wasm-ggml.js`) | `ggml-base-id-q8_0.bin` | 79.455 – 91.568 (init 3.145 – 4.706) | 12,985x – 14,965x | "republik indonesia jakarta surabaya pancasila" — paling akurat; build lama (lihat §3.1) |
| 8 | `webnn` (`pass2-webnn.js`) | NPU DirectML | — | gagal | init timeout > 180 s / `memory access out of bounds` (graf dinamis KV-cache) |

### 3.1. Chrome 158, per engine terisolasi (2026-11-26)

Satu engine per pemanggilan di halaman `benchmark.html` (bukan suite penuh), Intel gen-9, 8 core, sampel yang sama.

| Engine | Model | Init (ms) | Transkripsi (ms) | RTF | Output |
| :--- | :--- | :---: | :---: | :---: | :--- |
| `litert` WebGPU | `whisper_tiny_30s_f32.tflite` | 4.364 | 1.697 | 0,277x | "Republik Indonesia Jakarta Surabaya" |
| `wasm-ggml` (build baru) | `ggml-base-id-q8_0.bin` | 512 | 1.704 | 0,278x | "republik indonesia jakarta surabaya pancasila" — satu-satunya yang lengkap |
| `webnn-gpu` | Whisper Tiny FP32 | 62.624 | 4.379 | 0,716x | "Republik Indonesia Jakarta Surabaya"; WebNN hanya mengambil 50/311 dan 139/579 node |
| `webnn` NPU | Whisper Tiny | — | — | gagal | `memory access out of bounds` (promise tak tertangani, transkripsi tak pernah selesai); di uji readiness sekali lulus, sekali gagal |

* `litert` `decodeProfile`: `encodeMs` 5,3, 9 step, `decodeRunMs` 41,6, `readbackMs` 1.478,1 (227,9 MB), `argmaxMs` 10,4. `run()` kembali sebelum GPU selesai, jadi `readbackMs` memuat komputasi. Readback murni 26,6 MB di browser yang sama: 14 – 18 ms (tanpa komputasi), ≈ 135 ms untuk 9 step → ~9% dari `readbackMs`; sisanya komputasi GPU (encoder + 9× decoder atas 128 posisi).
* `wasm-ggml` `decodeProfile`: `audioCtx` 384, `encodeMs` 1.464, `decodeMs` 10 — encoder masih dominan.

Angka run sebelumnya (5 engine, termasuk klaim WebNN Base RTF 0,487x) sudah tidak berlaku: run terbaru menunjukkan NPU WebNN gagal.

---

## 4. Bottleneck Terukur

### 4.1. Mel-spectrogram di CPU JS (terselesaikan)
* Awal: 1.121 ms dari 5.349 ms total Pass 2 WebGPU Tiny (21%) habis untuk STFT + filterbank di CPU.
* Solusi: compute shader WGSL di [`mel-spectrogram.js`](../web/src/engines/mel-spectrogram.js) — PCM mentah (195 KB) ke VRAM, FFT Hann + filterbank Slaney 80-channel di workgroup shared memory, hanya frame aktif dihitung.
* Hasil: Mel 7 – 11 ms; total Pass 2 WebGPU Tiny saat itu turun ke ~2,2 detik.

### 4.2. Dispatch per-token WebGPU
* Decode autoregresif (B = 1) meluncurkan puluhan kernel per token lewat IPC Chromium ke proses GPU; overhead transit beberapa ms per token.

### 4.3. Bandwidth memori decoder
* Pada B = 1 setiap token membaca seluruh bobot decoder; decode dibatasi bandwidth. Decoder `q4` memangkas bacaan per token dari ~150 MB ke ~38 MB (split-dtype FP32 encoder / Q4 decoder).

### 4.4. Whisper Base di CPU WASM
* `wasm-simd` Base: RTF hingga 7,5x dan output terpotong ("Pancasila"). Bobot 140 MB melebihi cache L3 → decode dibatasi DRAM.
* `wasm-ggml` Base tetap akurat penuh tetapi RTF ~13x pada build lama. Build baru (Dockerfile `whisper-export`, `audio_ctx` sesuai durasi, `flash_attn` off): Node RTF ~0,76, Chrome 158 RTF 0,278x (§3.1), teks identik.

---

## 5. Rekomendasi

| Profil | Pass 2 | Alasan |
| :--- | :--- | :--- |
| Akurasi + kecepatan | `wasm-ggml` + Base Q8_0 (`ggml-base-id`) | RTF 0,278x di Chrome 158, satu-satunya transkrip lengkap; CPU, GPU tetap bebas. Runtime dibangun lewat Docker. |
| Default tanpa build | `webgpu` + Whisper Tiny | Tanpa flag, RTF 0,4 – 0,7x, tanpa "Pancasila". |
| Tercepat (WebGPU tersedia) | `litert` WebGPU + Tiny f32 `.tflite` | RTF ~0,28x; tanpa "Pancasila". |
| Tanpa WebGPU & tanpa build | `wasm-simd` + Whisper Tiny | Murni CPU, RTF ~1,0x – 1,5x, tanda baca lengkap. |
| Dihapus / jangan dipakai | `webnn` NPU (gagal); Base/Small di `wasm-simd` dan engine `direct-ort` (dihapus: output terpotong / salah, lebih lambat) | — |
