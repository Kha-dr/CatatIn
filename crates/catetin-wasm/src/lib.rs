//! C-ABI exports for web/src/audio-engine.js.
//!
//! # Safety
//! Every `unsafe extern "C"` export expects pointers previously returned by this module
//! (`catetin_*_new`, `catetin_alloc_*`) and lengths that do not exceed the allocation.
//! JS is the only caller; null pointers are checked, dangling ones are not.
#![allow(clippy::missing_safety_doc)]

mod resampler;
mod text;
mod vad;

use resampler::AudioResampler;
use text::{format_utterance, is_hallucination};
use vad::SpeechSegmenter;

// ============================================================================
// 1. Audio Resampler (Pure C-ABI, Zero External Imports)
// ============================================================================

#[no_mangle]
pub extern "C" fn catetin_resampler_new(source_rate: u32, source_channels: u16, target_rate: u32) -> *mut AudioResampler {
    Box::into_raw(Box::new(AudioResampler::new(source_rate, source_channels, target_rate)))
}

#[no_mangle]
pub unsafe extern "C" fn catetin_resampler_free(ptr: *mut AudioResampler) {
    if !ptr.is_null() {
        drop(Box::from_raw(ptr));
    }
}

#[no_mangle]
pub unsafe extern "C" fn catetin_resampler_process(
    ptr: *mut AudioResampler,
    in_ptr: *const f32,
    in_len: usize,
    out_ptr: *mut f32,
    out_cap: usize,
) -> usize {
    if ptr.is_null() || in_ptr.is_null() || out_ptr.is_null() || in_len == 0 {
        return 0;
    }
    let resampler = &mut *ptr;
    let input = std::slice::from_raw_parts(in_ptr, in_len);
    let output = resampler.process_interleaved(input);
    let to_copy = output.len().min(out_cap);
    std::ptr::copy_nonoverlapping(output.as_ptr(), out_ptr, to_copy);
    to_copy
}

// ============================================================================
// 2. Voice Activity Detector (VAD) (Pure C-ABI)
// ============================================================================

#[no_mangle]
pub unsafe extern "C" fn catetin_vad_frame_rms(
    frame_ptr: *const f32,
    frame_len: usize,
) -> f32 {
    if frame_ptr.is_null() || frame_len == 0 {
        return 0.0;
    }
    let frame = std::slice::from_raw_parts(frame_ptr, frame_len);
    let sum_sq: f32 = frame.iter().map(|&x| x * x).sum();
    (sum_sq / frame.len() as f32).sqrt()
}

// ============================================================================
// 3. Speech Segmenter (Utterance Endpointer) (Pure C-ABI)
// ============================================================================

#[no_mangle]
pub extern "C" fn catetin_segmenter_new(sample_rate: u32) -> *mut SpeechSegmenter {
    Box::into_raw(Box::new(SpeechSegmenter::new(sample_rate)))
}

#[no_mangle]
pub unsafe extern "C" fn catetin_segmenter_free(ptr: *mut SpeechSegmenter) {
    if !ptr.is_null() {
        drop(Box::from_raw(ptr));
    }
}

#[no_mangle]
pub unsafe extern "C" fn catetin_segmenter_feed(
    ptr: *mut SpeechSegmenter,
    samples_ptr: *const f32,
    samples_len: usize,
    out_ptr: *mut f32,
    out_cap: usize,
) -> usize {
    if ptr.is_null() || samples_ptr.is_null() || out_ptr.is_null() || samples_len == 0 {
        return 0;
    }
    let segmenter = &mut *ptr;
    let samples = std::slice::from_raw_parts(samples_ptr, samples_len);
    if let Some(utterance) = segmenter.feed(samples) {
        let to_copy = utterance.len().min(out_cap);
        std::ptr::copy_nonoverlapping(utterance.as_ptr(), out_ptr, to_copy);
        to_copy
    } else {
        0
    }
}

#[no_mangle]
pub unsafe extern "C" fn catetin_segmenter_flush(
    ptr: *mut SpeechSegmenter,
    out_ptr: *mut f32,
    out_cap: usize,
) -> usize {
    if ptr.is_null() || out_ptr.is_null() {
        return 0;
    }
    let segmenter = &mut *ptr;
    if let Some(utterance) = segmenter.flush() {
        let to_copy = utterance.len().min(out_cap);
        std::ptr::copy_nonoverlapping(utterance.as_ptr(), out_ptr, to_copy);
        to_copy
    } else {
        0
    }
}

#[no_mangle]
pub unsafe extern "C" fn catetin_segmenter_is_speaking(ptr: *const SpeechSegmenter) -> i32 {
    if ptr.is_null() {
        return 0;
    }
    if (&*ptr).is_speaking() { 1 } else { 0 }
}

// ============================================================================
// 4. Post-Processing: Hallucination Filter (Pure C-ABI)
// ============================================================================

#[no_mangle]
pub unsafe extern "C" fn catetin_is_hallucination(in_ptr: *const u8, in_len: usize) -> i32 {
    if in_ptr.is_null() || in_len == 0 {
        return 1;
    }
    let slice = std::slice::from_raw_parts(in_ptr, in_len);
    if let Ok(text) = std::str::from_utf8(slice) {
        if is_hallucination(text) { 1 } else { 0 }
    } else {
        1
    }
}

#[no_mangle]
pub unsafe extern "C" fn catetin_format_utterance(
    in_ptr: *const u8,
    in_len: usize,
    prompt_ptr: *const u8,
    prompt_len: usize,
    out_ptr: *mut u8,
    out_cap: usize,
) -> usize {
    if in_ptr.is_null() || out_ptr.is_null() || in_len == 0 || out_cap == 0 {
        return 0;
    }
    let in_slice = std::slice::from_raw_parts(in_ptr, in_len);
    let text = match std::str::from_utf8(in_slice) {
        Ok(t) => t,
        Err(_) => return 0,
    };
    let prompt = if !prompt_ptr.is_null() && prompt_len > 0 {
        let p_slice = std::slice::from_raw_parts(prompt_ptr, prompt_len);
        std::str::from_utf8(p_slice).unwrap_or("")
    } else {
        ""
    };

    let formatted = format_utterance(text, prompt);
    let bytes = formatted.as_bytes();
    let to_copy = bytes.len().min(out_cap);
    std::ptr::copy_nonoverlapping(bytes.as_ptr(), out_ptr, to_copy);
    to_copy
}

// ============================================================================
// 5. Memory Allocation Helpers for JS-WASM Zero-Copy Interop
// ============================================================================

#[no_mangle]
pub extern "C" fn catetin_alloc_f32(len: usize) -> *mut f32 {
    let mut vec = Vec::<f32>::with_capacity(len);
    let ptr = vec.as_mut_ptr();
    std::mem::forget(vec);
    ptr
}

#[no_mangle]
pub unsafe extern "C" fn catetin_free_f32(ptr: *mut f32, cap: usize) {
    if !ptr.is_null() && cap > 0 {
        drop(Vec::from_raw_parts(ptr, 0, cap));
    }
}

#[no_mangle]
pub extern "C" fn catetin_alloc_u8(len: usize) -> *mut u8 {
    let mut vec = Vec::<u8>::with_capacity(len);
    let ptr = vec.as_mut_ptr();
    std::mem::forget(vec);
    ptr
}

#[no_mangle]
pub unsafe extern "C" fn catetin_free_u8(ptr: *mut u8, cap: usize) {
    if !ptr.is_null() && cap > 0 {
        drop(Vec::from_raw_parts(ptr, 0, cap));
    }
}
