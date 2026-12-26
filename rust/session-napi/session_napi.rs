//! Linux benchmark only. Export one synchronous JS string -> string function.
//! Each benchmark lane has its own process, Node environment and thread.
#![deny(unsafe_op_in_unsafe_fn)]

#[allow(dead_code)]
mod core_status;

use std::ffi::{c_char, c_int, c_void};
use std::ptr::{null, null_mut};

type Handle = *mut c_void;
type Callback = unsafe extern "C" fn(Handle, Handle) -> Handle;

// Node resolves these stable C ABI symbols when it loads the .node file.
unsafe extern "C" {
    fn napi_get_cb_info(
        env: Handle, info: Handle, argc: *mut usize, argv: *mut Handle,
        this_arg: *mut Handle, data: *mut Handle,
    ) -> c_int;
    fn napi_get_value_string_utf8(
        env: Handle, value: Handle, buf: *mut c_char, len: usize, copied: *mut usize,
    ) -> c_int;
    fn napi_create_string_utf8(
        env: Handle, data: *const c_char, len: usize, result: *mut Handle,
    ) -> c_int;
    fn napi_create_function(
        env: Handle, name: *const c_char, len: usize, cb: Callback,
        data: Handle, result: *mut Handle,
    ) -> c_int;
    fn napi_throw_error(env: Handle, code: *const c_char, message: *const c_char) -> c_int;
}

unsafe extern "C" fn query(env: Handle, info: Handle) -> Handle {
    // SAFETY: Node supplies live callback handles. Node copies the strings in
    // both directions; the callback retains no JS pointers or borrowed data.
    let result = std::panic::catch_unwind(|| unsafe {
        let mut argc = 1;
        let mut arg = null_mut();
        let mut len = 0;
        if napi_get_cb_info(env, info, &mut argc, &mut arg, null_mut(), null_mut()) != 0
            || argc != 1
            || napi_get_value_string_utf8(env, arg, null_mut(), 0, &mut len) != 0
            || len > core_status::LIMIT
        {
            return None;
        }
        let mut bytes = vec![0_u8; len + 1]; // Node also writes the terminating NUL.
        let mut copied = 0;
        if napi_get_value_string_utf8(env, arg, bytes.as_mut_ptr().cast(), bytes.len(), &mut copied)
            != 0 || copied != len
        {
            return None;
        }
        let reply = core_status::dispatch(&bytes[..len]);
        let mut output = null_mut();
        (napi_create_string_utf8(env, reply.as_ptr().cast(), reply.len(), &mut output) == 0)
            .then_some(output)
    });
    if let Ok(Some(output)) = result {
        return output;
    }
    // SAFETY: the callback is still active and the error string is static.
    unsafe { napi_throw_error(env, null(), c"session-napi query failed".as_ptr()) };
    null_mut()
}

// SAFETY: Node invokes this symbol as a Node-API addon initializer.
#[no_mangle]
unsafe extern "C" fn napi_register_module_v1(env: Handle, _exports: Handle) -> Handle {
    let mut function = null_mut();
    // SAFETY: the callback and its name have static lifetime. Node writes one handle.
    unsafe {
        if napi_create_function(env, c"query".as_ptr(), 5, query, null_mut(), &mut function) != 0 {
            napi_throw_error(env, null(), c"session-napi init failed".as_ptr());
            return null_mut();
        }
    }
    function
}
