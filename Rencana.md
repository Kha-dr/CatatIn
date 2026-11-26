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
  - Kriteria utama: fungsi aplikasi (kualitas ringkasan Indonesia, kecepatan, muat di VRAM bersama Whisper). Model ter-gate (login Hugging Face) dan lisensi non-Apache/MIT boleh; cukup token HF untuk `fetch-assets.mjs` dan catatan lisensi di `THIRD_PARTY_LICENSES.txt`.
  - Model: Qwen2.5-0.5B / 1.5B-Instruct, Llama 3.2 1B / 3B-Instruct, Gemma 3 1B (dan Gemma lain yang muat).
  - Runtime: Transformers.js 3.3.3 (sudah di `web/vendor/`, `text-generation` WebGPU, q4); WebLLM (MLC, q4f16, hanya WebGPU; model sama → perbandingan runtime yang adil); MediaPipe LLM Inference (`@mediapipe/tasks-genai`) untuk Gemma `litert-community`.
- **Langkah 2 — A:** pemenang spike di browser (offline penuh).
- **Langkah 3 — B:** endpoint OpenAI-compatible opsional (port `assistant.rs` ke `fetch`), mis. Ollama `localhost:11434` (perlu `OLLAMA_ORIGINS` untuk CORS). Endpoint cloud hanya dengan kunci pengguna sendiri dan ditandai jelas tidak offline.

