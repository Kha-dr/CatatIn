# Builds catetin.wasm (resampler, speech segmenter, transcript filters) for web/.
# Usage: docker build --target export --output web/ .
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
