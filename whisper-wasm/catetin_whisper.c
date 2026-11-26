// whisper-wasm/catetin_whisper.c - C shim over whisper.cpp for pass2-wasm-ggml.js.
// whisper.cpp passes its parameter structs by value; building them here keeps JS away from
// struct layouts (the previous JS called whisper_full_default_params(0), which made it write the
// params to address 0 and ignored the requested language).
#include <emscripten/emscripten.h>
#include <stdbool.h>
#include "whisper.h"

EMSCRIPTEN_KEEPALIVE
struct whisper_context * catetin_whisper_init(void * buffer, size_t size, int flash_attn) {
    struct whisper_context_params cparams = whisper_context_default_params();
    cparams.use_gpu = false;
    cparams.flash_attn = flash_attn != 0;
    return whisper_init_from_buffer_with_params(buffer, size, cparams);
}

// Greedy decode of 16 kHz mono PCM. `language` is an ISO code ("id", "en") or "auto".
// `audio_ctx` limits the encoder to that many positions (50 per second of audio; 0 = full 30 s
// window of 1500). The encoder dominates runtime, so short turns gain the most.
EMSCRIPTEN_KEEPALIVE
int catetin_whisper_transcribe(struct whisper_context * ctx, const float * pcm, int n_samples,
                               const char * language, int n_threads, int audio_ctx) {
    struct whisper_full_params p = whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
    p.language = language;
    p.detect_language = false;
    p.translate = false;
    p.n_threads = n_threads;
    p.audio_ctx = audio_ctx;
    p.no_timestamps = true;
    p.print_progress = false;
    p.print_realtime = false;
    p.print_timestamps = false;
    p.print_special = false;
    return whisper_full(ctx, p, pcm, n_samples);
}
