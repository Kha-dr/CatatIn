# Builds catetin.wasm (resampler, speech segmenter, transcript filters) for web/.
# Usage: docker build --target export --output web/ .   (whisper.cpp: see whisper-export below)
FROM rust:1-slim-bookworm AS builder

RUN rustup target add wasm32-unknown-unknown && rustup component add clippy

WORKDIR /workspace
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates

RUN cargo clippy --workspace --all-targets -- -D warnings \
    && cargo test --workspace \
    && cargo build --target wasm32-unknown-unknown --release -p catetin-wasm

FROM scratch AS export
COPY --from=builder /workspace/target/wasm32-unknown-unknown/release/catetin_wasm.wasm /catetin.wasm

# ------------------------------------------------------------------------------------------------
# whisper.cpp -> web/vendor/whisper-cpp/whisper.{js,wasm} for the Pass 2 `wasm-ggml` engine.
# Usage: docker build --target whisper-export --output web/vendor/whisper-cpp .
FROM emscripten/emsdk:6.0.13 AS whisper-builder
ARG WHISPER_CPP_TAG=v1.9.5
ARG WHISPER_CPP_COMMIT=d1be6fde11ac6e0407606b4e42fe72d34add8037
WORKDIR /build
RUN git clone --depth 1 --branch ${WHISPER_CPP_TAG} https://github.com/ggml-org/whisper.cpp whisper.cpp \
    && test "$(git -C whisper.cpp rev-parse HEAD)" = "${WHISPER_CPP_COMMIT}"

# EMSCRIPTEN_SYSTEM_PROCESSOR=wasm32: ggml only compiles its WASM SIMD kernels (arch/wasm/quants.c)
# when CMAKE_SYSTEM_PROCESSOR matches "wasm"; Emscripten's toolchain defaults it to x86, which
# silently builds the generic C kernels instead.
RUN emcmake cmake -S whisper.cpp -B out -DCMAKE_BUILD_TYPE=Release -DEMSCRIPTEN_SYSTEM_PROCESSOR=wasm32 \
        -DBUILD_SHARED_LIBS=OFF -DWHISPER_BUILD_EXAMPLES=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF \
        -DGGML_OPENMP=OFF -DCMAKE_C_FLAGS="-pthread -msimd128" -DCMAKE_CXX_FLAGS="-pthread -msimd128" \
    && grep -q "arch/wasm/quants.c" out/ggml/src/CMakeFiles/ggml-cpu.dir/build.make \
    && cmake --build out -j --target whisper

COPY whisper-wasm/catetin_whisper.c .
RUN emcc -O3 -msimd128 -pthread -c catetin_whisper.c -Iwhisper.cpp/include -Iwhisper.cpp/ggml/include -o catetin_whisper.o \
    && em++ -O3 -msimd128 -pthread catetin_whisper.o $(find out -name 'libwhisper.a') $(find out -name 'libggml*.a') \
        -sPTHREAD_POOL_SIZE=4 -sINITIAL_MEMORY=256MB -sMAXIMUM_MEMORY=2GB -sALLOW_MEMORY_GROWTH=1 \
        -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createWhisperModule -sENVIRONMENT=web,worker,node \
        -sEXPORTED_FUNCTIONS=_catetin_whisper_init,_catetin_whisper_transcribe,_whisper_free,_whisper_full_n_segments,_whisper_full_get_segment_text,_whisper_get_timings,_whisper_reset_timings,_whisper_print_system_info,_malloc,_free \
        -sEXPORTED_RUNTIME_METHODS=UTF8ToString,stringToUTF8,HEAPU8,HEAPF32 \
        -o whisper.js

FROM scratch AS whisper-export
COPY --from=whisper-builder /build/whisper.js /build/whisper.wasm /
