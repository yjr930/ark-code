//! Bounded terminal output with UTF-16 code-unit offsets.
#![forbid(unsafe_code)]

use std::collections::VecDeque;
use std::fmt;

#[derive(Debug, PartialEq, Eq)]
pub struct Replay {
    pub data: Vec<u16>,
    /// Exclusive end of the replay, including any discarded prefix.
    pub offset: u64,
    /// Actual start when the requested offset predates the retained window.
    pub history_start: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FutureOffset {
    pub requested: u64,
    pub offset: u64,
}

impl fmt::Display for FutureOffset {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let Self { requested, offset } = self;
        write!(f, "requested offset {requested} exceeds {offset}")
    }
}

impl std::error::Error for FutureOffset {}

pub struct TerminalHistory {
    capacity: usize,
    units: VecDeque<u16>,
    offset: u64,
}

impl TerminalHistory {
    /// Allocate storage on demand, up to `capacity` UTF-16 code units.
    ///
    /// # Panics
    /// Panics if `capacity` is zero.
    pub fn new(capacity: usize) -> Self {
        assert!(capacity > 0, "terminal history capacity must be positive");
        Self {
            capacity,
            units: VecDeque::new(),
            offset: 0,
        }
    }

    pub fn offset(&self) -> u64 {
        self.offset
    }

    /// Preserve raw code units, including surrogate pairs split across appends.
    ///
    /// # Panics
    /// Panics if the cumulative offset would exceed `u64::MAX`.
    pub fn append(&mut self, data: &[u16]) {
        let end = self
            .offset
            .checked_add(data.len() as u64)
            .expect("terminal offset overflow");

        // Discard excess input before reserving space, even for a single huge write.
        let tail = &data[data.len().saturating_sub(self.capacity)..];
        let keep = self.capacity - tail.len();
        let discard = self.units.len().saturating_sub(keep);
        self.units.drain(..discard);

        let required = self.units.len() + tail.len();
        let allocated = self.units.capacity();
        if required > allocated {
            let target = required.max(allocated.saturating_mul(2)).min(self.capacity);
            self.units.reserve_exact(target - self.units.len());
        }
        self.units.extend(tail.iter().copied());
        self.offset = end;
    }

    /// Exact requests may start inside a surrogate pair. Only a truncated replay
    /// skips a leading low surrogate at the window boundary.
    pub fn replay(&self, requested: u64) -> Result<Replay, FutureOffset> {
        if requested > self.offset {
            return Err(FutureOffset {
                requested,
                offset: self.offset,
            });
        }

        let oldest = self.offset - self.units.len() as u64;
        let mut start = requested.max(oldest);
        if requested < oldest && matches!(self.units.front().copied(), Some(0xdc00..=0xdfff)) {
            start += 1;
        }
        let index = (start - oldest) as usize;
        Ok(Replay {
            data: self.units.range(index..).copied().collect(),
            offset: self.offset,
            history_start: (requested < oldest).then_some(start),
        })
    }

    /// Release the buffer and reset the offset while preserving the configured limit.
    pub fn clear(&mut self) {
        *self = Self::new(self.capacity);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_end_and_future_offsets() {
        let mut history = TerminalHistory::new(4);
        history.append(&[]);
        assert_eq!(history.offset(), 0);
        assert_eq!(history.replay(0).unwrap().data, Vec::<u16>::new());
        history.append(&[10, 20]);
        assert_eq!(
            history.replay(2),
            Ok(Replay {
                data: vec![],
                offset: 2,
                history_start: None,
            })
        );
        assert_eq!(
            history.replay(3),
            Err(FutureOffset {
                requested: 3,
                offset: 2,
            })
        );
    }

    #[test]
    #[should_panic(expected = "terminal history capacity must be positive")]
    fn rejects_zero_capacity() {
        TerminalHistory::new(0);
    }

    #[test]
    fn wrapped_window_and_oversized_append() {
        let mut history = TerminalHistory::new(5);
        history.append(&[1, 2, 3, 4, 5]);
        history.append(&[6, 7]);
        history.append(&[]);
        assert_eq!(
            history.replay(1).unwrap(),
            Replay {
                data: vec![3, 4, 5, 6, 7],
                offset: 7,
                history_start: Some(2),
            }
        );
        assert_eq!(history.replay(2).unwrap().history_start, None);
        assert_eq!(history.replay(4).unwrap().data, vec![5, 6, 7]);
        history.append(&[8, 9, 10, 11, 12, 13, 14]);
        assert_eq!(
            history.replay(0).unwrap(),
            Replay {
                data: vec![10, 11, 12, 13, 14],
                offset: 14,
                history_start: Some(9),
            }
        );
        assert!(history.units.capacity() <= 5);
    }

    #[test]
    fn split_pair_and_low_surrogate_at_window_start() {
        let mut history = TerminalHistory::new(3);
        history.append(&[0xd83d]);
        assert_eq!(history.replay(0).unwrap().data, vec![0xd83d]);
        history.append(&[0xde00, 1]);
        assert_eq!(history.replay(0).unwrap().data, vec![0xd83d, 0xde00, 1]);
        history.append(&[2]);
        assert_eq!(
            history.replay(0).unwrap(),
            Replay {
                data: vec![1, 2],
                offset: 4,
                history_start: Some(2),
            }
        );
        assert_eq!(
            history.replay(1).unwrap(),
            Replay {
                data: vec![0xde00, 1, 2],
                offset: 4,
                history_start: None,
            }
        );
    }

    #[test]
    fn truncation_can_skip_the_entire_window() {
        let mut history = TerminalHistory::new(1);
        history.append(&[0xdbff, 0xdfff]);
        let replay = history.replay(0).unwrap();
        assert_eq!(replay.history_start, Some(2));
        assert!(replay.data.is_empty());
    }

    #[test]
    fn lazy_allocation_and_clear() {
        let mut history = TerminalHistory::new(1 << 20);
        assert_eq!(history.units.capacity(), 0);
        history.append(&[1]);
        assert!(history.units.capacity() < history.capacity);
        history.clear();
        assert_eq!(history.units.capacity(), 0);
        assert_eq!(history.offset(), 0);
        history.append(&[2, 3]);
        assert_eq!(history.replay(0).unwrap().data, vec![2, 3]);
    }

    #[test]
    fn stream_32_mib_of_ascii_through_a_million_unit_window() {
        const WINDOW: usize = 1 << 20;
        const CHUNK: usize = 4096;
        const TOTAL: usize = 32 * 1024 * 1024;
        let ascii = |index: usize| u16::from(b'A') + (index % 26) as u16;
        let mut history = TerminalHistory::new(WINDOW);
        for i in 0..TOTAL / CHUNK {
            history.append(&[ascii(i); CHUNK]);
            assert!(history.units.capacity() <= WINDOW);
        }

        let replay = history.replay(0).unwrap();
        assert_eq!(replay.offset, TOTAL as u64);
        assert_eq!(replay.history_start, Some((TOTAL - WINDOW) as u64));
        assert_eq!(replay.data.len(), WINDOW);
        for (i, chunk) in replay.data.chunks_exact(CHUNK).enumerate() {
            let expected = ascii((TOTAL - WINDOW) / CHUNK + i);
            assert!(chunk.iter().all(|&unit| unit == expected));
        }
    }
}
