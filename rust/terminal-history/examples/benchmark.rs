//! Run via node scripts/terminal-history-benchmark.mjs for both implementations.
use std::hint::black_box;
use std::time::{Duration, Instant};
use terminal_history::TerminalHistory;

const CAPACITY: usize = 1 << 20;
const CHUNK: usize = 4096;
const APPENDS: usize = 8192;
const WARMUP: usize = 5;
const TRIALS: usize = 21;

fn median_ms(samples: &mut [Duration]) -> f64 {
    samples.sort_unstable();
    samples[samples.len() / 2].as_secs_f64() * 1000.0
}

fn main() {
    let chunks: Vec<_> = (b'A'..=b'Z').map(|c| vec![u16::from(c); CHUNK]).collect();
    let expected: Vec<u16> = (APPENDS - CAPACITY / CHUNK..APPENDS)
        .flat_map(|i| chunks[i % chunks.len()].iter().copied())
        .collect();
    let mut appends = Vec::new();
    let mut replays = Vec::new();
    for trial in 0..WARMUP + TRIALS {
        let mut history = TerminalHistory::new(CAPACITY);
        let start = Instant::now();
        for i in 0..APPENDS {
            history.append(&chunks[i % chunks.len()]);
        }
        black_box(&history);
        let append = start.elapsed();

        let start = Instant::now();
        let result = black_box(history.replay(0).unwrap());
        let replay = start.elapsed();

        assert_eq!(result.offset, (APPENDS * CHUNK) as u64);
        assert_eq!(
            result.history_start,
            Some((APPENDS * CHUNK - CAPACITY) as u64)
        );
        assert!(result.data == expected, "incorrect replay in trial {trial}");
        if trial >= WARMUP {
            appends.push(append);
            replays.push(replay);
        }
    }
    println!(
        "Rust (&[u16] -> Vec<u16>): median append stream {:.3} ms, replay(0) {:.3} ms; raw history limit {} bytes",
        median_ms(&mut appends),
        median_ms(&mut replays),
        CAPACITY * std::mem::size_of::<u16>()
    );
}
