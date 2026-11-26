# Rencana & Backlog

Pekerjaan yang belum dikerjakan. Prinsip arsitektur ada di [AGENTS.md](./AGENTS.md); pekerjaan selesai hanya dicatat di [CHANGELOG.md](./CHANGELOG.md).

---

## Backlog

### 1. Uji di Chrome: sisa

Sudah lulus di Chrome 158 (lihat CHANGELOG): DSP AudioWorklet, Pass 1 sherpa, Pass 2, Jeda/Stop, `benchmark` per engine. Belum:
- Mikrofon fisik (uji memakai `getUserMedia` yang diganti stream WAV) dan tab audio (`getDisplayMedia` butuh dialog pengguna).
- `index.html` dengan engine `webgpu` (uji memakai `wasm-simd` hasil rekomendasi onboarding).

### 2. Panel Catatan: ringkasan AI & tanya-jawab transkrip

- Kini `notes-view.js` `updateInsights()` hanya mencocokkan kata kunci (Tugas: "harus/besok/tolong…", Topik: "server/anggaran…"), tanpa model. Rencana lama CLI (Phase 5, `crates/catetin-cli/src/assistant.rs` di commit `5fd0f49`): `generate_summary()` (KEY TOPICS + ACTION ITEMS → dua daftar) dan `ask_assistant()` (jawab hanya dari transkrip) lewat endpoint `/chat/completions`. Prompt & parser dipakai ulang.
- Jalan hanya saat diminta (tombol "Ringkas" + kotak pertanyaan), tidak terus-menerus, agar tidak berebut GPU dengan Pass 2. GPU uji: Intel gen-9, VRAM 2 GB, `shader-f16` ada.
- **Langkah 1 — spike, ukur di Chrome:** tokens/s, waktu token pertama, VRAM bersama Whisper, kualitas ringkasan Indonesia pada transkrip nyata.
  - Transformers.js 3.3.3 (sudah di `web/vendor/`), `text-generation` WebGPU, Qwen2.5-0.5B / 1.5B-Instruct q4.
  - WebLLM (MLC), model Qwen2.5 yang sama (q4f16) → perbandingan runtime yang adil. Hanya WebGPU; runtime + `.wasm` per model dikunci sha256 di `fetch-assets.mjs`.
  - MediaPipe LLM Inference (`@mediapipe/tasks-genai`), Gemma (`litert-community`). Perlu diputuskan: model di Hugging Face ter-gate (login + setuju Gemma Terms of Use) sehingga `fetch-assets.mjs` butuh token HF dari pengguna, dan lisensinya bukan Apache/MIT → syarat Gemma dicatat di `THIRD_PARTY_LICENSES.txt`.
- **Langkah 2 — A:** pemenang spike di browser (offline penuh).
- **Langkah 3 — B:** endpoint OpenAI-compatible opsional (port `assistant.rs` ke `fetch`), mis. Ollama `localhost:11434` (perlu `OLLAMA_ORIGINS` untuk CORS). Endpoint cloud hanya dengan kunci pengguna sendiri dan ditandai jelas tidak offline.

### 3. LiteRT tidak jalan di worker (aplikasi)

- `pass2-litert.js` gagal di module worker: runtime LiteRT.js 2.6.0 memanggil `importScripts()` ("Module scripts don't support importScripts()", Chrome 158, uji onboarding). `asr-worker.js` dan `readiness.worker.js` keduanya module worker, jadi engine `litert` hanya jalan di `benchmark.html` (main thread); di aplikasi gagal dengan error eksplisit. Dikeluarkan dari kandidat onboarding.
- Opsi: classic worker khusus LiteRT, cari build/opsi LiteRT.js yang mendukung module worker, atau hapus `litert` dari pilihan aplikasi.
