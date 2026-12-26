// Appended only to a private copy of source_status.rs to access its private
// entry point without changing the example's API or its forbid(unsafe_code).
pub(super) fn dispatch(line: &[u8]) -> Vec<u8> {
    thread_local! {
        static CACHE: std::cell::RefCell<Option<Cached>> = const { std::cell::RefCell::new(None) };
    }
    CACHE.with(|cache| {
        respond(line, &mut cache.borrow_mut(), path_stamp, read_file)
            .unwrap_or_else(|_| br#"{"status":"fallback"}"#.to_vec())
    })
}

pub(super) const LIMIT: usize = MAX_REQUEST_BYTES;
