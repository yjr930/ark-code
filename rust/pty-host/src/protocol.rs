//! Local JSONL control over stdio. Only the built-in PTY fixture can be created.
//! `--serve` starts one terminal; `--multi` starts empty and routes by opaque IDs.
//! Each command has one ordered reply. A natural exit retains history until removal.
use crate::EXIT;
use crate::terminal::{Action, Terminal};
use anyhow::{Result, bail, ensure};
use portable_pty::PtySize;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::collections::{HashMap, hash_map::Entry};
use std::io::{self, BufRead, BufWriter, IsTerminal, Read, Write};
use std::process::{self, ExitCode};
use std::thread;
use std::time::Duration;

const MAX_FRAME: usize = 64 * 1024;
const MAX_TERMINALS: usize = 16;

// Keep at most one frame plus CRLF. Discard the remainder of an oversized line
// before parsing the next command, even when the sender writes in fragments.
fn next_line(input: &mut impl BufRead, line: &mut Vec<u8>) -> io::Result<bool> {
    read_frame(input, line, MAX_FRAME)
}

pub(crate) fn read_frame(
    input: &mut impl BufRead,
    line: &mut Vec<u8>,
    limit: usize,
) -> io::Result<bool> {
    line.clear();
    if input
        .by_ref()
        .take((limit + 2) as u64)
        .read_until(b'\n', line)?
        == 0
    {
        return Ok(false);
    }
    if line.last() == Some(&b'\n') {
        line.pop();
        if line.last() == Some(&b'\r') {
            line.pop();
        }
    } else if line.len() > limit {
        input.skip_until(b'\n')?;
    }
    Ok(true)
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Command {
    Input {
        data: String,
    },
    Resize {
        cols: u16,
        rows: u16,
    },
    Read {
        offset: u64,
        #[serde(default, rename = "waitMs")]
        wait_ms: u64,
    },
    Stop {},
}

fn parse<T: DeserializeOwned>(line: &[u8]) -> Result<T> {
    // Serde also accepts positional arrays for tagged enums and numeric variant
    // indices inside untagged envelopes. Validate the JSON shape before routing.
    #[derive(Deserialize)]
    struct Header {
        #[serde(rename = "op")]
        _op: String,
    }
    ensure!(line.len() <= MAX_FRAME, "frame exceeds 64 KiB");
    ensure!(line.trim_ascii_start().starts_with(b"{"), "expected object");
    serde_json::from_slice::<Header>(line)?;
    Ok(serde_json::from_slice(line)?)
}

fn dispatch(terminal: &Terminal, command: Command) -> Result<Option<Value>> {
    Ok(Some(match command {
        Command::Input { data } => {
            terminal.apply(Action::Input(data))?;
            json!({"type":"ok"})
        }
        Command::Resize { cols, rows } => {
            ensure!(
                (1..=1024).contains(&cols) && (1..=1024).contains(&rows),
                "dimensions must be 1..=1024"
            );
            terminal.apply(Action::Resize(PtySize {
                cols,
                rows,
                ..PtySize::default()
            }))?;
            json!({"type":"resized", "cols":cols, "rows":rows})
        }
        Command::Read { offset, wait_ms } => {
            ensure!(wait_ms <= 1000, "waitMs exceeds 1000");
            let snapshot = terminal.read(offset, Duration::from_millis(wait_ms))?;
            let mut response = json!({"type":"history", "offset":snapshot.offset});
            response["data"] = Value::String(snapshot.data);
            if let Some(start) = snapshot.history_start {
                response["historyStart"] = start.into();
            }
            if let Some(code) = snapshot.exit_code {
                response["exitCode"] = code.into();
            }
            response
        }
        Command::Stop {} => return Ok(None),
    }))
}

fn send(out: &mut impl Write, response: Value) -> Result<()> {
    serde_json::to_writer(&mut *out, &response)?;
    out.write_all(b"\n")?;
    out.flush()?;
    Ok(())
}

// None requests host shutdown. Always return to the owner for cleanup before
// acknowledging shutdown, including on EOF and transport errors.
fn control<T: DeserializeOwned>(
    out: &mut impl Write,
    ready: Value,
    mut handle: impl FnMut(T) -> Result<Option<Value>>,
) -> Result<bool> {
    send(out, ready)?;
    let mut input = io::stdin().lock();
    let mut line = Vec::new();
    while next_line(&mut input, &mut line)? {
        let response = match parse(&line).and_then(&mut handle) {
            Ok(Some(response)) => response,
            Ok(None) => return Ok(true),
            Err(err) => json!({"type":"error", "message":err.to_string()}),
        };
        send(out, response)?;
    }
    Ok(false)
}

pub fn serve() -> Result<()> {
    let size = PtySize::default();
    let terminal = Terminal::spawn(size)?;
    let mut out = BufWriter::new(io::stdout().lock());
    let ready = json!({"type":"ready", "pid":terminal.pid, "cols":size.cols, "rows":size.rows});
    let stopped = control(&mut out, ready, |command| dispatch(&terminal, command));
    let code = terminal.close()?;
    if stopped? {
        send(&mut out, json!({"type":"exit", "exitCode":code}))?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum HostCommand {
    Create { workspace: String, terminal: String },
    CloseWorkspace { workspace: String },
    Shutdown {},
}

#[derive(Deserialize)]
#[serde(untagged)]
enum MultiCommand {
    Host(HostCommand),
    Target {
        workspace: String,
        terminal: String,
        #[serde(flatten)]
        command: Command,
    },
}

type Terminals = HashMap<(String, String), Terminal>;

fn validate_id(id: &str) -> Result<()> {
    ensure!(
        (1..=64).contains(&id.len())
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)),
        "expected an ID matching [A-Za-z0-9_.-]{{1,64}}"
    );
    Ok(())
}

fn close_all(terminals: impl Iterator<Item = Terminal>) -> Result<usize> {
    // Keep closing the remaining terminals even if a monitor reports an error.
    let mut result = Ok(0);
    for terminal in terminals {
        let closed = terminal.close();
        result = result.and_then(|count| closed.map(|_| count + 1));
    }
    result
}

fn route(terminals: &mut Terminals, request: MultiCommand) -> Result<Option<Value>> {
    Ok(Some(match request {
        MultiCommand::Host(HostCommand::Create {
            workspace,
            terminal,
        }) => {
            validate_id(&workspace)?;
            validate_id(&terminal)?;
            let key = (workspace, terminal);
            ensure!(!terminals.contains_key(&key), "duplicate terminal");
            ensure!(terminals.len() < MAX_TERMINALS, "terminal limit reached");
            let size = PtySize::default();
            let terminal = Terminal::spawn(size)?;
            let pid = terminal.pid;
            terminals.insert(key, terminal);
            json!({"type":"created", "pid":pid, "cols":size.cols, "rows":size.rows})
        }
        MultiCommand::Host(HostCommand::CloseWorkspace { workspace }) => {
            validate_id(&workspace)?;
            let removed = terminals.extract_if(|(id, _), _| id == &workspace);
            let count = close_all(removed.map(|(_, terminal)| terminal))?;
            json!({"type":"closed", "count":count})
        }
        MultiCommand::Host(HostCommand::Shutdown {}) => return Ok(None),
        MultiCommand::Target {
            workspace,
            terminal,
            command,
        } => {
            validate_id(&workspace)?;
            validate_id(&terminal)?;
            let Entry::Occupied(entry) = terminals.entry((workspace, terminal)) else {
                bail!("unknown terminal");
            };
            match dispatch(entry.get(), command)? {
                Some(response) => response,
                None => json!({"type":"exit", "exitCode":entry.remove().close()?}),
            }
        }
    }))
}

pub fn multi() -> Result<()> {
    let mut terminals = Terminals::new();
    let mut out = BufWriter::new(io::stdout().lock());
    let stopped = control(&mut out, json!({"type":"ready"}), |request| {
        route(&mut terminals, request)
    });
    close_all(terminals.into_values())?;
    if stopped? {
        send(&mut out, json!({"type":"exit", "exitCode":0}))?;
    }
    Ok(())
}

pub fn fixture() -> Result<ExitCode> {
    ensure!(io::stdin().is_terminal() && io::stdout().is_terminal());
    thread::spawn(|| {
        thread::sleep(Duration::from_secs(60));
        process::exit(124);
    });
    let mut out = BufWriter::new(io::stdout().lock());
    writeln!(out, "fixture-ready")?;
    out.flush()?;
    let mut input = io::stdin().lock();
    let mut line = Vec::new();
    while next_line(&mut input, &mut line)? {
        if line.len() > MAX_FRAME {
            continue;
        }
        match String::from_utf8_lossy(&line).as_ref() {
            "exit" => return Ok(ExitCode::from(EXIT)),
            "burst" => {
                for i in 0..20_000 {
                    writeln!(
                        out,
                        "{i:05}:abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
                    )?;
                }
                writeln!(out, "burst-done")?;
            }
            text => {
                if let Some(data) = text.strip_prefix("echo ") {
                    writeln!(out, "reply:{}!", data.to_uppercase())?;
                }
            }
        }
        out.flush()?;
    }
    Ok(ExitCode::SUCCESS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_limit_and_resynchronization() {
        let frame = format!(
            "{}\r\n{}\n{{\"op\":\"stop\"}}\n",
            "a".repeat(MAX_FRAME),
            "b".repeat(MAX_FRAME * 3)
        );
        let mut input = io::BufReader::with_capacity(31, frame.as_bytes());
        let mut line = Vec::new();
        assert!(next_line(&mut input, &mut line).unwrap());
        assert_eq!(line.len(), MAX_FRAME);
        assert!(next_line(&mut input, &mut line).unwrap());
        assert_eq!(line.len(), MAX_FRAME + 2);
        assert!(parse::<Command>(&line).is_err());
        assert!(next_line(&mut input, &mut line).unwrap());
        assert!(matches!(parse(&line), Ok(Command::Stop {})));
        assert!(!next_line(&mut input, &mut line).unwrap());
    }

    #[test]
    fn rejects_malformed_multi_commands() {
        for line in [
            r#"["shutdown"]"#,
            r#"{"op":2}"#,
            r#"{"op":0,"workspace":"w","terminal":"t"}"#,
            r#"{"op":3,"workspace":"w","terminal":"t"}"#,
            r#"{"op":"shutdown","terminal":"t"}"#,
            r#"{"op":"closeWorkspace","workspace":"w","terminal":"t"}"#,
            r#"{"op":"create","workspace":"w","terminal":"t","cmd":"other"}"#,
            r#"{"op":"stop","workspace":"w"}"#,
            r#"{"op":"stop","workspace":"w","terminal":"t","extra":0}"#,
            r#"{"op":"read","workspace":"w","terminal":"t","offset":0,"offset":1}"#,
            r#"{"op":"stop","workspace":"w","terminal":"t","terminal":"s"}"#,
            r#"{"op":"stop","op":"stop","workspace":"w","terminal":"t"}"#,
            r#"{"op":"unknown","workspace":"w","terminal":"t"}"#,
        ] {
            assert!(parse::<MultiCommand>(line.as_bytes()).is_err(), "{line}");
        }
    }

    #[test]
    fn rejects_malformed_commands() {
        for line in [
            "",
            "[]",
            r#"["stop"]"#,
            r#"{"op":"stop","extra":0}"#,
            r#"{"op":"input","data":null}"#,
            r#"{"op":"read","offset":-1}"#,
            r#"{"op":"read","offset":1.2}"#,
            r#"{"op":"read","offset":1,"offset":2}"#,
            r#"{"op":"spawn"}"#,
        ] {
            assert!(parse::<Command>(line.as_bytes()).is_err(), "{line}");
        }
    }
}
