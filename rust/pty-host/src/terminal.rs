//! Keep PTY I/O independent of the pace of the JSONL client.
use crate::{WAIT, wait};
use anyhow::{Context, Result, bail, ensure};
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use std::io::{self, Read, Write};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};
use terminal_history::TerminalHistory;

const CAPACITY: usize = 1 << 20;

pub struct Snapshot {
    pub data: String,
    pub offset: u64,
    pub history_start: Option<u64>,
    pub exit_code: Option<u32>,
}

struct State {
    history: TerminalHistory,
    finished: Option<Result<u32>>,
}

struct Output {
    state: Mutex<State>,
    changed: Condvar,
}

impl Output {
    fn new() -> Self {
        Self {
            state: Mutex::new(State {
                history: TerminalHistory::new(CAPACITY),
                finished: None,
            }),
            changed: Condvar::new(),
        }
    }

    fn append(&self, units: &[u16]) {
        self.state.lock().unwrap().history.append(units);
        self.changed.notify_all();
    }

    fn read(&self, offset: u64, timeout: Duration) -> Result<Snapshot> {
        let (state, _) = self
            .changed
            .wait_timeout_while(self.state.lock().unwrap(), timeout, |s| {
                s.history.offset() == offset && s.finished.is_none()
            })
            .unwrap();
        let replay = state.history.replay(offset)?;
        let exit_code = match &state.finished {
            None => None,
            Some(Ok(code)) => Some(*code),
            Some(Err(err)) => bail!("terminal failed: {err}"),
        };
        drop(state);
        Ok(Snapshot {
            data: String::from_utf16(&replay.data).context("offset splits a surrogate pair")?,
            offset: replay.offset,
            history_start: replay.history_start,
            exit_code,
        })
    }

    fn drain(&self, mut reader: impl Read) -> io::Result<()> {
        let mut buf = [0; 8192];
        let mut pending = 0;
        let mut units = Vec::with_capacity(buf.len());
        loop {
            let count = match reader.read(&mut buf[pending..]) {
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) if e.kind() == io::ErrorKind::BrokenPipe => 0,
                result => result?,
            };
            if count == 0 {
                if pending != 0 {
                    self.append(&[0xfffd]);
                }
                return Ok(());
            }
            units.clear();
            let mut bytes = &buf[..pending + count];
            // Preserve an incomplete UTF-8 suffix across arbitrary PTY read boundaries.
            while !bytes.is_empty() {
                match str::from_utf8(bytes) {
                    Ok(text) => {
                        units.extend(text.encode_utf16());
                        bytes = &[];
                    }
                    Err(err) => {
                        let (prefix, rest) = bytes.split_at(err.valid_up_to());
                        units.extend(str::from_utf8(prefix).unwrap().encode_utf16());
                        bytes = rest;
                        let Some(invalid) = err.error_len() else {
                            break;
                        };
                        units.push(0xfffd);
                        bytes = &bytes[invalid..];
                    }
                }
            }
            let remaining = bytes.len();
            buf.copy_within(pending + count - remaining..pending + count, 0);
            pending = remaining;
            if !units.is_empty() {
                self.append(&units);
            }
        }
    }
}

pub enum Action {
    Input(String),
    Resize(PtySize),
}

type Request = (Action, mpsc::SyncSender<Result<()>>);

fn run_pty(
    child: &mut dyn Child,
    master: &dyn MasterPty,
    writer: &mut dyn Write,
    requests: mpsc::Receiver<Request>,
) -> Result<u32> {
    loop {
        let request = requests.recv_timeout(Duration::from_millis(20));
        if let Some(status) = child.try_wait()? {
            return Ok(status.exit_code());
        }
        let (action, reply) = match request {
            Ok(request) => request,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                child.kill()?;
                return Ok(wait(child)?.exit_code());
            }
        };
        let result = match action {
            Action::Input(data) => writer
                .write_all(data.as_bytes())
                .and_then(|()| writer.flush())
                .map_err(Into::into),
            Action::Resize(size) => master.resize(size),
        };
        let _ = reply.send(result);
    }
}

pub struct Terminal {
    pub pid: u32,
    requests: mpsc::SyncSender<Request>,
    output: Arc<Output>,
}

impl Terminal {
    pub fn spawn(size: PtySize) -> Result<Self> {
        let mut cmd = CommandBuilder::new(std::env::current_exe()?);
        cmd.arg("--protocol-fixture");
        let pair = native_pty_system().openpty(size)?;
        let mut writer = pair.master.take_writer()?;
        let reader = pair.master.try_clone_reader()?;
        let mut child = pair.slave.spawn_command(cmd)?;
        drop(pair.slave);
        let output = Arc::new(Output::new());
        let drain = output.clone();
        let reader = thread::spawn(move || drain.drain(reader));
        let pid = child.process_id();
        let (requests, rx) = mpsc::sync_channel(1);
        let monitor = output.clone();
        thread::spawn(move || {
            let result = run_pty(&mut *child, &*pair.master, &mut writer, rx);
            if result.is_err() && matches!(child.try_wait(), Ok(None)) {
                let _ = child.kill();
                let _ = wait(&mut *child);
            }
            // Close ConPTY with the reader still draining. Publish exit only after EOF so
            // an exitCode always describes the final replay, even after a large burst.
            drop(child);
            drop(writer);
            drop(pair.master);
            let drained = reader.join().expect("PTY reader panicked");
            monitor.state.lock().unwrap().finished = Some(result.and_then(|code| {
                drained?;
                Ok(code)
            }));
            monitor.changed.notify_all();
        });
        let terminal = Self {
            pid: pid.unwrap_or_default(),
            requests,
            output,
        };
        // A failed handshake must reap the fixture before its slot can be reused.
        if let Err(err) = terminal.handshake() {
            terminal.close()?;
            return Err(err);
        }
        Ok(terminal)
    }

    fn handshake(&self) -> Result<()> {
        ensure!(self.pid != 0, "missing fixture PID");
        let deadline = Instant::now() + WAIT;
        let mut offset = 0;
        let mut text = String::new();
        loop {
            let timeout = deadline
                .checked_duration_since(Instant::now())
                .context("fixture startup timed out")?;
            let snapshot = self.read(offset, timeout)?;
            ensure!(
                snapshot.exit_code.is_none(),
                "fixture exited during startup"
            );
            offset = snapshot.offset;
            ensure!(offset <= 8192, "unexpected fixture startup output");
            text.push_str(&snapshot.data);
            if text.contains("fixture-ready") {
                return Ok(());
            }
            if text.contains("\x1b[6n") {
                self.apply(Action::Input("\x1b[1;1R".into()))?;
                text.clear();
            }
        }
    }

    pub fn apply(&self, action: Action) -> Result<()> {
        let (reply, response) = mpsc::sync_channel(1);
        self.requests
            .try_send((action, reply))
            .map_err(|_| anyhow::anyhow!("terminal exited or busy"))?;
        response
            .recv_timeout(WAIT)
            .context("PTY operation did not complete")?
    }

    pub fn read(&self, offset: u64, timeout: Duration) -> Result<Snapshot> {
        self.output.read(offset, timeout)
    }

    pub fn close(self) -> Result<u32> {
        drop(self.requests);
        let (mut state, _) = self
            .output
            .changed
            .wait_timeout_while(self.output.state.lock().unwrap(), WAIT, |s| {
                s.finished.is_none()
            })
            .unwrap();
        state.finished.take().context("PTY shutdown timed out")?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_utf8_and_utf16_offsets() {
        let output = Output::new();
        let data = "A🌎终".as_bytes();
        output
            .drain(
                data.take(2)
                    .chain(&data[2..5])
                    .chain(&data[5..6])
                    .chain(&data[6..]),
            )
            .unwrap();
        let snapshot = output.read(0, Duration::ZERO).unwrap();
        assert_eq!(snapshot.data, "A🌎终");
        assert_eq!(snapshot.offset, 4);
        assert!(output.read(2, Duration::ZERO).is_err());
        assert!(output.read(5, Duration::ZERO).is_err());
        assert_eq!(output.read(3, Duration::ZERO).unwrap().data, "终");
        assert_eq!(output.read(0, Duration::ZERO).unwrap().data, snapshot.data);
    }

    #[test]
    fn truncated_replay_skips_a_split_pair_but_exact_offset_is_invalid() {
        let output = Output::new();
        output.append(&[0xd83c, 0xdf0e]);
        output.append(&vec![b'x' as u16; CAPACITY - 1]);
        let snapshot = output.read(0, Duration::ZERO).unwrap();
        assert_eq!(snapshot.offset, CAPACITY as u64 + 1);
        assert_eq!(snapshot.history_start, Some(2));
        assert_eq!(snapshot.data.len(), CAPACITY - 1);
        assert!(output.read(1, Duration::ZERO).is_err());
    }

    #[test]
    fn invalid_and_incomplete_utf8() {
        let output = Output::new();
        output.drain(&b"a\xffb\xe2\x80"[..]).unwrap();
        assert_eq!(output.read(0, Duration::ZERO).unwrap().data, "a�b�");
    }
}
