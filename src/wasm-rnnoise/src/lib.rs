use nnnoiseless::DenoiseState;

const FRAME_SIZE: usize = DenoiseState::FRAME_SIZE; // 480 samples at 48 kHz (10 ms)

pub struct AceDenoiseHandle {
    state: Box<DenoiseState<'static>>,
    in_buf: [f32; FRAME_SIZE],
    out_buf: [f32; FRAME_SIZE],
}

#[no_mangle]
pub extern "C" fn ace_frame_size() -> usize {
    FRAME_SIZE
}

#[no_mangle]
pub extern "C" fn ace_create() -> *mut AceDenoiseHandle {
    let handle = Box::new(AceDenoiseHandle {
        state: DenoiseState::new(),
        in_buf: [0.0; FRAME_SIZE],
        out_buf: [0.0; FRAME_SIZE],
    });
    Box::into_raw(handle)
}

#[no_mangle]
pub extern "C" fn ace_in_ptr(ptr: *mut AceDenoiseHandle) -> *mut f32 {
    if ptr.is_null() {
        return core::ptr::null_mut();
    }
    unsafe { (*ptr).in_buf.as_mut_ptr() }
}

#[no_mangle]
pub extern "C" fn ace_out_ptr(ptr: *const AceDenoiseHandle) -> *const f32 {
    if ptr.is_null() {
        return core::ptr::null();
    }
    unsafe { (*ptr).out_buf.as_ptr() }
}

#[no_mangle]
pub extern "C" fn ace_destroy(ptr: *mut AceDenoiseHandle) {
    if !ptr.is_null() {
        unsafe {
            drop(Box::from_raw(ptr));
        }
    }
}

/// Reset GRU recurrent state and frame buffers in-place (on seek / flush / unpause).
#[no_mangle]
pub extern "C" fn ace_reset(ptr: *mut AceDenoiseHandle) {
    if !ptr.is_null() {
        unsafe {
            *(*ptr).state = *DenoiseState::new();
            (*ptr).in_buf.fill(0.0);
            (*ptr).out_buf.fill(0.0);
        }
    }
}

/// Process 480 float32 samples (-1.0..1.0) in handle->in_buf -> handle->out_buf.
/// Guards non-finite inputs/outputs so corrupted frames never poison the GRU state.
/// Returns RNNoise VAD probability in [0.0, 1.0].
#[no_mangle]
pub extern "C" fn ace_process_frame(ptr: *mut AceDenoiseHandle) -> f32 {
    if ptr.is_null() {
        return 0.0;
    }
    unsafe {
        let h = &mut *ptr;
        let mut scaled_in = [0.0f32; FRAME_SIZE];
        let mut scaled_out = [0.0f32; FRAME_SIZE];
        for i in 0..FRAME_SIZE {
            let x = h.in_buf[i];
            scaled_in[i] = if x.is_finite() { x * 32767.0 } else { 0.0 };
        }
        let vad = h.state.process_frame(&mut scaled_out, &scaled_in);
        for i in 0..FRAME_SIZE {
            let y = scaled_out[i] * (1.0 / 32767.0);
            h.out_buf[i] = if y.is_finite() { y } else { 0.0 };
        }
        if vad.is_finite() {
            vad
        } else {
            0.0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_lifecycle_and_nan_safety() {
        assert_eq!(ace_frame_size(), 480);
        let h = ace_create();
        assert!(!h.is_null());
        unsafe {
            let in_slice = core::slice::from_raw_parts_mut(ace_in_ptr(h), FRAME_SIZE);
            in_slice[0] = f32::NAN;
            in_slice[1] = f32::INFINITY;
            for i in 2..FRAME_SIZE {
                in_slice[i] = 0.05 * ((i as f32) * 0.1).sin();
            }
            let vad = ace_process_frame(h);
            assert!(vad.is_finite() && (0.0..=1.0).contains(&vad));
            let out_slice = core::slice::from_raw_parts(ace_out_ptr(h), FRAME_SIZE);
            assert!(out_slice.iter().all(|v| v.is_finite()));
            ace_reset(h);
            let vad2 = ace_process_frame(h);
            assert!(vad2.is_finite());
        }
        ace_destroy(h);
    }
}
