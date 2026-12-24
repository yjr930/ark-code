//! Line protocol for scripts/terminal-history-parity.mjs (synthetic traces only).
use std::io::{self, BufRead, Write};
use terminal_history::TerminalHistory;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut history = None;
    let mut out = io::BufWriter::new(io::stdout().lock());
    for line in io::stdin().lock().lines() {
        let line = line?;
        let (op, arg) = line.split_once(' ').unwrap_or((&line, ""));
        if op == "new" {
            history = Some(TerminalHistory::new(arg.parse()?));
            continue;
        }
        let history = history.as_mut().ok_or("expected new before operations")?;
        match op {
            "append" => {
                // Each four hex digits encode one unit, including isolated surrogates.
                if !arg.is_ascii() || arg.len() % 4 != 0 {
                    return Err("invalid UTF-16 hex input".into());
                }
                let units = (0..arg.len())
                    .step_by(4)
                    .map(|i| u16::from_str_radix(&arg[i..i + 4], 16))
                    .collect::<Result<Vec<_>, _>>()?;
                history.append(&units);
            }
            "clear" => history.clear(),
            "replay" => match history.replay(arg.parse()?) {
                Ok(replay) => {
                    write!(out, "{}:", replay.offset)?;
                    if let Some(start) = replay.history_start {
                        write!(out, "{start}")?;
                    }
                    write!(out, ":")?;
                    for unit in replay.data {
                        write!(out, "{unit:04x}")?;
                    }
                    writeln!(out)?;
                }
                Err(err) => writeln!(out, "future:{}:{}", err.requested, err.offset)?,
            },
            _ => return Err("unknown operation".into()),
        }
    }
    out.flush()?;
    Ok(())
}
