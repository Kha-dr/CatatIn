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
