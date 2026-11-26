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

### 1. `pass2-webnn.js`: NPU macet pada graf dinamis (dipantau)

- WebNN NPU masih dalam pengembangan (Chromium/DirectML) dan ada di Watch List README; engine `webnn` tetap ada sebagai opsi eksperimental yang gagal dengan error eksplisit.
- Status Chrome 158 (2026-11-26): NPU tidak stabil — `benchmark.html` gagal `memory access out of bounds` (promise tak tertangani), uji readiness: sekali lulus (init 57 s), sekali gagal, dua kali macet tanpa progres (kini dihentikan idle timeout 180 s). `webnn-gpu` terisolasi: RTF 0,716x, init 62 s; WebNN hanya mengambil 50/311 dan 139/579 node, sisanya CPU. Angka: [benchmarks §3.1](./docs/benchmarks.md).
- Pemicu cek ulang: rilis Chrome stabil baru atau update driver DirectML → jalankan `webnn` di `benchmark.html`.
- Dua engine WebNN berbeda konfigurasi (q4 + `freeDimensionOverrides` vs fp32); penggabungan menunggu NPU berjalan.

### 2. Uji di Chrome: sisa

Sudah lulus di Chrome 158 (lihat CHANGELOG): DSP AudioWorklet, Pass 1 sherpa, Pass 2, Jeda/Stop, `benchmark` per engine. Belum:
- Mikrofon fisik (uji memakai `getUserMedia` yang diganti stream WAV) dan tab audio (`getDisplayMedia` butuh dialog pengguna).
- `index.html` dengan engine `webgpu` (uji memakai `wasm-simd` hasil rekomendasi onboarding).

### 3. Panel Catatan: ringkasan AI & tanya-jawab transkrip

- Kini `notes-view.js` `updateInsights()` hanya mencocokkan kata kunci (Tugas: "harus/besok/tolong…", Topik: "server/anggaran…"), tanpa model. Rencana lama CLI (Phase 5, `crates/catetin-cli/src/assistant.rs` di commit `5fd0f49`): `generate_summary()` (KEY TOPICS + ACTION ITEMS → dua daftar) dan `ask_assistant()` (jawab hanya dari transkrip) lewat endpoint `/chat/completions`. Prompt & parser dipakai ulang.
- Jalan hanya saat diminta (tombol "Ringkas" + kotak pertanyaan), tidak terus-menerus, agar tidak berebut GPU dengan Pass 2. GPU uji: Intel gen-9, VRAM 2 GB, `shader-f16` ada.
- **Langkah 1 — spike, ukur di Chrome:** tokens/s, waktu token pertama, VRAM bersama Whisper, kualitas ringkasan Indonesia pada transkrip nyata.
  - Transformers.js 3.3.3 (sudah di `web/vendor/`), `text-generation` WebGPU, Qwen2.5-0.5B / 1.5B-Instruct q4.
  - WebLLM (MLC), model Qwen2.5 yang sama (q4f16) → perbandingan runtime yang adil. Hanya WebGPU; runtime + `.wasm` per model dikunci sha256 di `fetch-assets.mjs`.
  - MediaPipe LLM Inference (`@mediapipe/tasks-genai`), Gemma (`litert-community`). Perlu diputuskan: model di Hugging Face ter-gate (login + setuju Gemma Terms of Use) sehingga `fetch-assets.mjs` butuh token HF dari pengguna, dan lisensinya bukan Apache/MIT → syarat Gemma dicatat di `THIRD_PARTY_LICENSES.txt`.
- **Langkah 2 — A:** pemenang spike di browser (offline penuh).
- **Langkah 3 — B:** endpoint OpenAI-compatible opsional (port `assistant.rs` ke `fetch`), mis. Ollama `localhost:11434` (perlu `OLLAMA_ORIGINS` untuk CORS). Endpoint cloud hanya dengan kunci pengguna sendiri dan ditandai jelas tidak offline.
