//! Sparse paging for physical JSONL lines. LF ends a line; CR and LF remain in
//! the output. Blank lines, malformed JSON and arbitrary bytes all count. A final
//! unterminated line counts, but a final LF creates no additional line.
//!
//! Use the same stable source for indexing and paging. Length checks detect
//! growth and truncation, not equal-length edits or replacements. The caller
//! must invalidate the index on such changes and synchronize concurrent writes.
//! Operations reposition the source; its final cursor position is unspecified.

#![forbid(unsafe_code)]

use std::fmt;
use std::io::{self, Read, Seek, SeekFrom};

const SCAN_BYTES: usize = 16 * 1024;

#[derive(Debug)]
pub enum Error {
    InvalidStride,
    InvalidRange,
    InvalidCapacity,
    LineTooLong,
    LengthChanged,
    Io(io::Error),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidStride => "line stride must be positive",
            Self::InvalidRange => "start line exceeds the line count",
            Self::InvalidCapacity => "invalid or unavailable capacity",
            Self::LineTooLong => "first requested line exceeds the byte cap",
            Self::LengthChanged => "source length changed; rebuild the index",
            Self::Io(err) => return err.fmt(f),
        })
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(err) => Some(err),
            _ => None,
        }
    }
}

impl From<io::Error> for Error {
    fn from(err: io::Error) -> Self {
        Self::Io(err)
    }
}

/// Byte offsets of lines 0, stride, 2 * stride, ... that exist in the source.
#[derive(Debug)]
pub struct SparseIndex {
    stride: u64,
    offsets: Vec<u64>,
    line_count: u64,
    indexed_len: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Page {
    /// Concatenated complete physical lines including their original endings.
    pub bytes: Vec<u8>,
    /// First unread line, equal to the indexed line count at EOF.
    pub next_line: u64,
}

impl SparseIndex {
    /// Scan from byte zero using a fixed buffer and one offset per stride.
    pub fn build(source: &mut (impl Read + Seek), stride: u64) -> Result<Self, Error> {
        if stride == 0 {
            return Err(Error::InvalidStride);
        }
        let indexed_len = source.seek(SeekFrom::End(0))?;
        let mut offsets = Vec::new();
        let mut line_count = 0;
        let mut line_start = 0;
        scan(source, 0, indexed_len, |_, position, line_end| {
            if line_end {
                if line_count % stride == 0 {
                    offsets.try_reserve(1).map_err(|_| Error::InvalidCapacity)?;
                    offsets.push(line_start);
                }
                line_count += 1;
                line_start = position;
            }
            Ok(true)
        })?;
        Ok(Self {
            stride,
            offsets,
            line_count,
            indexed_len,
        })
    }

    pub fn stride(&self) -> u64 {
        self.stride
    }

    pub fn offsets(&self) -> &[u64] {
        &self.offsets
    }

    pub fn line_count(&self) -> u64 {
        self.line_count
    }

    pub fn indexed_len(&self) -> u64 {
        self.indexed_len
    }

    /// Read at most `max_lines` from zero-based `start`, including at most
    /// `max_bytes` bytes. Both limits must be positive. Starting at the line
    /// count returns an empty page. Starting beyond it is an invalid range.
    /// If the first line cannot fit, return [`Error::LineTooLong`]; otherwise
    /// leave an overflowing line for the next page.
    pub fn read_page(
        &self,
        source: &mut (impl Read + Seek),
        start: u64,
        max_lines: u64,
        max_bytes: usize,
    ) -> Result<Page, Error> {
        if max_lines == 0 || max_bytes == 0 || max_bytes > isize::MAX as usize {
            return Err(Error::InvalidCapacity);
        }
        if start > self.line_count {
            return Err(Error::InvalidRange);
        }
        check_length(source, self.indexed_len)?;
        let mut bytes = Vec::new();
        if start == self.line_count {
            return Ok(Page {
                bytes,
                next_line: start,
            });
        }

        // Every valid start has a checkpoint in the existing offsets vector.
        let checkpoint = start / self.stride;
        let offset = self.offsets[checkpoint as usize];
        let mut line = checkpoint * self.stride;
        let mut complete_bytes = 0;
        scan(source, offset, self.indexed_len, |part, _, line_end| {
            if line < start {
                if line_end {
                    line += 1;
                }
                return Ok(true);
            }
            if part.len() > max_bytes - bytes.len() {
                return Ok(false);
            }
            let needed = bytes.len() + part.len();
            if needed > bytes.capacity() {
                let capacity = needed.max(bytes.capacity() * 2).min(max_bytes);
                bytes
                    .try_reserve_exact(capacity - bytes.len())
                    .map_err(|_| Error::InvalidCapacity)?;
            }
            bytes.extend_from_slice(part);
            if line_end {
                line += 1;
                complete_bytes = bytes.len();
            }
            Ok(line - start < max_lines && bytes.len() < max_bytes)
        })?;
        if line == start {
            return Err(Error::LineTooLong);
        }
        // The last line may have spanned several chunks before hitting the cap.
        bytes.truncate(complete_bytes);
        Ok(Page {
            bytes,
            next_line: line,
        })
    }
}

fn check_length(source: &mut impl Seek, expected: u64) -> Result<(), Error> {
    if source.seek(SeekFrom::End(0))? != expected {
        return Err(Error::LengthChanged);
    }
    Ok(())
}

// Visit borrowed fragments, their exclusive byte positions and whether they
// end a line. A false return stops scanning, including partway through a line.
fn scan(
    source: &mut (impl Read + Seek),
    mut position: u64,
    end: u64,
    mut visit: impl FnMut(&[u8], u64, bool) -> Result<bool, Error>,
) -> Result<(), Error> {
    source.seek(SeekFrom::Start(position))?;
    let mut buffer = [0; SCAN_BYTES];
    'chunks: while position < end {
        let size = (end - position).min(SCAN_BYTES as u64) as usize;
        let chunk = &mut buffer[..size];
        if let Err(err) = source.read_exact(chunk) {
            return Err(match err.kind() {
                io::ErrorKind::UnexpectedEof => Error::LengthChanged,
                _ => Error::Io(err),
            });
        }
        for part in chunk.split_inclusive(|&byte| byte == b'\n') {
            position += part.len() as u64;
            let line_end = position == end || part.ends_with(b"\n");
            if !visit(part, position, line_end)? {
                break 'chunks;
            }
        }
    }
    check_length(source, end)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn empty_input_and_trailing_lf_have_no_phantom_line() {
        for (data, count) in [(b"".as_slice(), 0), (b"\n", 1), (b"a\n\n", 2)] {
            let mut src = Cursor::new(data);
            let index = SparseIndex::build(&mut src, 1).unwrap();
            assert_eq!(index.line_count(), count);
            assert_eq!(index.offsets().len() as u64, count);
            let page = index.read_page(&mut src, 0, 10, 10).unwrap();
            assert_eq!(page.bytes, data);
            assert_eq!(page.next_line, count);
            let eof = index.read_page(&mut src, count, 1, 1).unwrap();
            assert!(eof.bytes.is_empty());
            assert_eq!(eof.next_line, count);
        }
    }

    #[test]
    fn preserves_unicode_crlf_blank_malformed_and_unterminated_lines() {
        let data = ["雪\r\n\n".as_bytes(), b"bad\xff\nlast\r"].concat();
        let mut src = Cursor::new(&data);
        src.set_position(3);
        let index = SparseIndex::build(&mut src, 2).unwrap();
        assert_eq!(index.indexed_len(), data.len() as u64);
        assert_eq!(index.offsets(), &[0, 6]);
        assert_eq!(index.line_count(), 4);
        let first = index.read_page(&mut src, 0, 2, 100).unwrap();
        assert_eq!(first.bytes, "雪\r\n\n".as_bytes());
        assert_eq!(first.next_line, 2);
        let last = index
            .read_page(&mut src, first.next_line, u64::MAX, 10)
            .unwrap();
        assert_eq!(last.bytes, b"bad\xff\nlast\r");
        assert_eq!(last.next_line, 4);
    }

    #[test]
    fn checkpoints_cover_only_existing_stride_boundaries() {
        let mut src = Cursor::new(b"x\n".repeat(10_000));
        let index = SparseIndex::build(&mut src, 100).unwrap();
        assert_eq!(index.stride(), 100);
        assert_eq!(index.offsets().len(), 100);
        for (i, &offset) in index.offsets().iter().enumerate() {
            assert_eq!(offset, i as u64 * 200);
        }
        for start in [99, 100, 101, 9999] {
            let page = index.read_page(&mut src, start, 1, 2).unwrap();
            assert_eq!(page.bytes, b"x\n");
            assert_eq!(page.next_line, start + 1);
        }
    }

    #[test]
    fn oversized_line_is_never_split_and_can_be_skipped() {
        let mut data = b"a\n".to_vec();
        data.extend(vec![b'x'; SCAN_BYTES * 8]);
        data.extend_from_slice(b"\r\nend");
        let mut src = Cursor::new(data);
        let index = SparseIndex::build(&mut src, 8).unwrap();
        assert_eq!(index.line_count(), 3);
        assert_eq!(index.offsets(), &[0]);
        let page = index.read_page(&mut src, 0, 3, SCAN_BYTES + 5).unwrap();
        assert_eq!(page.bytes, b"a\n");
        assert_eq!(page.next_line, 1);
        for cap in [1, SCAN_BYTES, SCAN_BYTES * 8 + 1] {
            assert!(matches!(
                index.read_page(&mut src, 1, 1, cap),
                Err(Error::LineTooLong)
            ));
        }
        let exact = index.read_page(&mut src, 1, 2, SCAN_BYTES * 8 + 2).unwrap();
        assert_eq!(exact.bytes.len(), SCAN_BYTES * 8 + 2);
        assert!(exact.bytes.ends_with(b"\r\n"));
        assert_eq!(exact.next_line, 2);
        assert_eq!(index.read_page(&mut src, 2, 1, 3).unwrap().bytes, b"end");
    }

    #[test]
    fn rejects_invalid_arguments() {
        let mut src = Cursor::new(b"one");
        assert!(matches!(
            SparseIndex::build(&mut src, 0),
            Err(Error::InvalidStride)
        ));
        let index = SparseIndex::build(&mut src, u64::MAX).unwrap();
        assert!(matches!(
            index.read_page(&mut src, 2, 1, 10),
            Err(Error::InvalidRange)
        ));
        for (lines, bytes) in [(0, 1), (1, 0), (1, usize::MAX)] {
            assert!(matches!(
                index.read_page(&mut src, 0, lines, bytes),
                Err(Error::InvalidCapacity)
            ));
        }
    }

    #[test]
    fn changes_during_bounded_reads_discard_the_result() {
        struct ChangingSource(Cursor<Vec<u8>>, usize);
        impl Seek for ChangingSource {
            fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
                self.0.seek(pos)
            }
        }
        impl Read for ChangingSource {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                assert!(buf.len() <= SCAN_BYTES);
                self.0.get_mut().resize(self.1, b'x');
                self.0.read(buf)
            }
        }

        let original = Cursor::new(vec![b'x'; 2 * SCAN_BYTES]);
        let index = SparseIndex::build(&mut original.clone(), 1).unwrap();
        for new_len in [SCAN_BYTES, 3 * SCAN_BYTES] {
            let mut src = ChangingSource(original.clone(), new_len);
            assert!(matches!(
                SparseIndex::build(&mut src, 1),
                Err(Error::LengthChanged)
            ));
            let mut src = ChangingSource(original.clone(), new_len);
            assert!(matches!(
                index.read_page(&mut src, 0, 1, 2 * SCAN_BYTES),
                Err(Error::LengthChanged)
            ));
        }
    }

    #[test]
    fn growth_and_truncation_require_reindexing_even_at_eof() {
        let mut src = Cursor::new(b"a\nb".to_vec());
        let index = SparseIndex::build(&mut src, 1).unwrap();
        src.get_mut().push(b'\n');
        assert!(matches!(
            index.read_page(&mut src, 2, 1, 2),
            Err(Error::LengthChanged)
        ));
        src.get_mut().truncate(2);
        assert!(matches!(
            index.read_page(&mut src, 0, 1, 2),
            Err(Error::LengthChanged)
        ));
        let fresh = SparseIndex::build(&mut src, 1).unwrap();
        assert_eq!(fresh.line_count(), 1);
        assert_eq!(fresh.read_page(&mut src, 0, 1, 2).unwrap().bytes, b"a\n");
    }
}
