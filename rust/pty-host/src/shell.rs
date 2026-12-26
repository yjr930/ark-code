//! Trusted parent only: stdio JSONL, no listener or command-line shell selection.
//! One dispatcher serializes events; the parent owns all scrollback.
#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;
#[cfg(unix)]
use unix as platform;
#[cfg(windows)]
use windows as platform;

use crate::protocol::read_frame;
use anyhow::{Result, ensure};
use portable_pty::PtySize;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::io::{self, BufWriter, Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::Duration;

const FRAME: usize = 1 << 20;
const CHUNK: usize = 16 << 10;
const LIMIT: usize = 16;
const POLL: Duration = Duration::from_millis(20);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Launch {
    executable: String,
    args: Vec<String>,
    cwd: String,
    env: BTreeMap<String, String>,
    cols: u16,
    rows: u16,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Command {
    Create(Launch),
    Input { data: String },
    Resize { cols: u16, rows: u16 },
    Stop {},
    Shutdown {},
}

fn uuid(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

fn size(cols: u16, rows: u16) -> Result<PtySize, &'static str> {
    if !(1..=1024).contains(&cols) || !(1..=1024).contains(&rows) {
        return Err("dimensions must be 1..=1024");
    }
    Ok(PtySize {
        cols,
        rows,
        ..Default::default()
    })
}

struct Running {
    pid: u32,
    process: platform::Process,
    reader: Box<dyn Read + Send>,
    writer: Box<dyn Write + Send>,
}

enum Event {
    Frame(Vec<u8>),
    Output(Value),
    Finished(String, u32),
    Eof(io::Result<()>),
}

type Events = mpsc::SyncSender<Event>;

fn error(id: &str, message: &'static str) -> Value {
    json!({"type":"error", "id":id, "message":message})
}

// Keep an incomplete UTF-8 suffix across reads. Invalid bytes become replacement
// characters; even that expansion must stay within the outgoing chunk bound.
fn drain(mut reader: impl Read, mut emit: impl FnMut(&str)) -> io::Result<()> {
    let mut buf = [0; CHUNK];
    let mut pending = 0;
    loop {
        let count = match reader.read(&mut buf[pending..]) {
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) if e.kind() == io::ErrorKind::BrokenPipe => 0,
            result => result?,
        };
        if count == 0 {
            if pending > 0 {
                emit("�");
            }
            return Ok(());
        }
        let end = pending + count;
        let mut bytes = &buf[..end];
        let mut data = String::with_capacity(end);
        while !bytes.is_empty() {
            match str::from_utf8(bytes) {
                Ok(text) => {
                    data.push_str(text);
                    bytes = &[];
                }
                Err(e) => {
                    let (prefix, rest) = bytes.split_at(e.valid_up_to());
                    data.push_str(str::from_utf8(prefix).unwrap());
                    bytes = rest;
                    let Some(n) = e.error_len() else { break };
                    data.push('�');
                    bytes = &bytes[n..];
                }
            }
        }
        pending = bytes.len();
        buf.copy_within(end - pending..end, 0);
        let mut text = &data[..];
        while !text.is_empty() {
            let (chunk, rest) = text.split_at(text.floor_char_boundary(CHUNK));
            emit(chunk);
            text = rest;
        }
    }
}

enum Action {
    Input(String),
    Resize(PtySize),
}

struct Session {
    actions: mpsc::SyncSender<Action>,
    state: Arc<Worker>,
}

struct Worker {
    id: String,
    events: Events,
    queued: AtomicUsize,
    stop: AtomicBool,
}

type Resize = (PtySize, mpsc::Sender<()>);

impl Session {
    fn enqueue(&self, action: Action) -> Result<(), &'static str> {
        if self.state.stop.load(Ordering::Acquire) {
            return Err("terminal is closing");
        }
        let bytes = match &action {
            Action::Input(data) => data.len(),
            _ => 0,
        };
        let queued = &self.state.queued;
        if queued.fetch_add(bytes, Ordering::Relaxed) + bytes > 2 * FRAME
            || self.actions.try_send(action).is_err()
        {
            queued.fetch_sub(bytes, Ordering::Relaxed);
            return Err("terminal input queue full or closed");
        }
        Ok(())
    }

    fn start(id: String, running: Running, events: Events, eof: Arc<AtomicBool>) -> Self {
        let (actions, requests) = mpsc::sync_channel(64);
        let state = Arc::new(Worker {
            id,
            events,
            queued: AtomicUsize::new(0),
            stop: AtomicBool::new(false),
        });
        let worker = state.clone();
        thread::spawn(move || worker.run(running, requests, &eof));
        Self { actions, state }
    }
}

impl Worker {
    fn error(&self, message: &'static str) {
        let _ = self.events.send(Event::Output(error(&self.id, message)));
    }

    fn read(&self, reader: impl Read) {
        let result = drain(reader, |data| {
            let frame = json!({"type":"data", "id":self.id, "data":data});
            let _ = self.events.send(Event::Output(frame));
        });
        if result.is_err() && !self.stop.swap(true, Ordering::AcqRel) {
            self.error("PTY read failed");
        }
    }

    // A full input pipe must not block the monitor. Resize travels in the
    // same FIFO, with an acknowledgement before subsequent input.
    fn write(
        &self,
        mut writer: impl Write,
        requests: mpsc::Receiver<Action>,
        resize: mpsc::SyncSender<Resize>,
    ) {
        while !self.stop.load(Ordering::Acquire) {
            match requests.recv_timeout(POLL) {
                Ok(Action::Input(data)) => {
                    self.queued.fetch_sub(data.len(), Ordering::Relaxed);
                    if writer
                        .write_all(data.as_bytes())
                        .and_then(|_| writer.flush())
                        .is_err()
                    {
                        if !self.stop.swap(true, Ordering::AcqRel) {
                            self.error("PTY write failed");
                        }
                        break;
                    }
                }
                Ok(Action::Resize(size)) => {
                    let (ack, reply) = mpsc::channel();
                    if resize.send((size, ack)).is_err() || reply.recv().is_err() {
                        break;
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(_) => break,
            }
        }
    }

    fn monitor(
        &self,
        mut process: platform::Process,
        sizes: mpsc::Receiver<Resize>,
        eof: &AtomicBool,
    ) -> u32 {
        let status = loop {
            if self.stop.load(Ordering::Acquire) || eof.load(Ordering::Acquire) {
                break None;
            }
            match process.try_wait() {
                Ok(None) => (),
                Ok(code) => break code,
                Err(_) => {
                    self.error("PTY wait failed");
                    break None;
                }
            }
            match sizes.recv_timeout(POLL) {
                Ok((size, ack)) => {
                    if process.resize(size).is_err() {
                        self.error("PTY resize failed");
                    }
                    let _ = ack.send(());
                }
                Err(mpsc::RecvTimeoutError::Timeout) => (),
                Err(_) => break None,
            }
        };
        self.stop.store(true, Ordering::Release);
        drop(sizes);
        // Release blocked writes and terminate remaining jobs even on natural exit.
        process.finish(status)
    }

    fn run(&self, running: Running, requests: mpsc::Receiver<Action>, eof: &AtomicBool) {
        let Running {
            process,
            reader,
            writer,
            ..
        } = running;
        let (resize, sizes) = mpsc::sync_channel(1);
        // Join both streams before sending Finished: the dispatcher may reuse
        // the ID as soon as it publishes the corresponding exit frame.
        let code = thread::scope(|scope| {
            scope.spawn(move || self.read(reader));
            scope.spawn(move || self.write(writer, requests, resize));
            self.monitor(process, sizes, eof)
        });
        let _ = self.events.send(Event::Finished(self.id.clone(), code));
    }
}

#[derive(Default)]
struct Host {
    sessions: HashMap<String, Session>,
    eof: Arc<AtomicBool>,
    closing: bool,
}

impl Host {
    fn dispatch(
        &mut self,
        id: &str,
        command: Command,
        events: &Events,
    ) -> Result<Option<Value>, &'static str> {
        if let Command::Create(launch) = command {
            if self.sessions.contains_key(id) {
                return Err("duplicate terminal");
            }
            if self.sessions.len() >= LIMIT {
                return Err("terminal limit reached");
            }
            let size = size(launch.cols, launch.rows)?;
            let cwd = Path::new(&launch.cwd);
            if !cwd.is_absolute()
                || !cwd.is_dir()
                || launch.executable.trim().is_empty()
                || launch.executable.contains('\0')
                || launch.args.iter().any(|arg| arg.contains('\0'))
                || launch
                    .env
                    .iter()
                    .any(|(k, v)| k.is_empty() || k.contains(['\0', '=']) || v.contains('\0'))
            {
                return Err("invalid launch options");
            }
            // Never forward library errors: they can include PATH and argv.
            let running = platform::spawn(launch, size).map_err(|_| "shell launch failed")?;
            let pid = running.pid;
            self.sessions.insert(
                id.to_owned(),
                Session::start(id.to_owned(), running, events.clone(), self.eof.clone()),
            );
            return Ok(Some(json!({"type":"created", "id":id, "pid":pid})));
        }
        let session = self.sessions.get(id).ok_or("unknown terminal")?;
        match command {
            Command::Input { data } => session.enqueue(Action::Input(data))?,
            Command::Resize { cols, rows } => session.enqueue(Action::Resize(size(cols, rows)?))?,
            Command::Stop {} => session.state.stop.store(true, Ordering::Release),
            _ => unreachable!(),
        }
        Ok(None)
    }

    // Only echo UUIDs. Invalid JSON, oversized frames and unroutable errors use "".
    fn request(&mut self, frame: &[u8], events: &Events) -> Option<Value> {
        if frame.len() > FRAME {
            return Some(error("", "frame exceeds 1 MiB"));
        }
        #[derive(Deserialize)]
        struct Header {
            #[serde(rename = "op")]
            _op: String,
            #[serde(rename = "id")]
            _id: Option<String>,
        }
        // Reject duplicate routing fields and numeric tags before Value can
        // collapse object keys or serde can interpret a numeric variant.
        if !frame.trim_ascii_start().starts_with(b"{")
            || serde_json::from_slice::<Header>(frame).is_err()
        {
            return Some(error("", "invalid request"));
        }
        let Ok(Value::Object(mut obj)) = serde_json::from_slice(frame) else {
            return Some(error("", "invalid request"));
        };
        let id = obj.remove("id");
        let parsed = serde_json::from_value::<Command>(Value::Object(obj));
        if id.is_none() && matches!(parsed, Ok(Command::Shutdown {})) {
            self.closing = true;
            self.eof.store(true, Ordering::Release);
            return None;
        }
        let Some(Value::String(id)) = id.filter(|v| v.as_str().is_some_and(uuid)) else {
            return Some(error("", "invalid terminal ID"));
        };
        let result = match parsed {
            Ok(Command::Shutdown {}) | Err(_) => Err("invalid request"),
            Ok(command) => self.dispatch(&id, command, events),
        };
        result.unwrap_or_else(|message| Some(error(&id, message)))
    }
}

fn read_commands(events: Events, eof: Arc<AtomicBool>) {
    let mut input = io::stdin().lock();
    let mut line = Vec::new();
    let result = loop {
        match read_frame(&mut input, &mut line, FRAME) {
            Ok(true) => {
                if events
                    .send(Event::Frame(std::mem::take(&mut line)))
                    .is_err()
                {
                    return;
                }
            }
            Ok(false) => break Ok(()),
            Err(err) => break Err(err),
        }
    };
    eof.store(true, Ordering::Release);
    let _ = events.send(Event::Eof(result));
}

pub fn run() -> Result<()> {
    let mut host = Host::default();
    let (events, stream) = mpsc::sync_channel(16);
    let mut out = BufWriter::new(io::stdout().lock());
    writeln!(out, "{{\"type\":\"ready\"}}")?;
    out.flush()?;
    let reader = events.clone();
    let eof = host.eof.clone();
    thread::spawn(move || read_commands(reader, eof));
    let mut failed = false;
    while !host.closing || !host.sessions.is_empty() {
        let response = match stream.recv()? {
            Event::Frame(frame) if !host.closing => host.request(&frame, &events),
            Event::Frame(_) => None,
            Event::Output(value) => Some(value),
            Event::Finished(id, code) => {
                host.sessions.remove(&id);
                Some(json!({"type":"exit", "id":id, "exitCode":code}))
            }
            Event::Eof(result) => {
                host.closing = true;
                failed |= result.is_err();
                None
            }
        };
        if !failed
            && let Some(value) = response
            && (serde_json::to_writer(&mut out, &value).is_err()
                || out.write_all(b"\n").is_err()
                || out.flush().is_err())
        {
            failed = true;
            host.closing = true;
            host.eof.store(true, Ordering::Release);
        }
    }
    ensure!(!failed, "shell control pipe failed");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_frames_cannot_close_host() {
        let mut host = Host::default();
        let (events, _) = mpsc::sync_channel(1);
        for frame in [
            r#"{"op":4}"#,
            r#"{"op":"shutdown","id":null}"#,
            r#"{"op":"stop","op":"shutdown"}"#,
            r#"{"op":"shutdown","env":{"key":"value"}}"#,
            r#"["shutdown"]"#,
        ] {
            assert_eq!(
                host.request(frame.as_bytes(), &events).unwrap()["type"],
                "error"
            );
            assert!(!host.closing);
        }
    }

    #[test]
    fn split_and_invalid_utf8() {
        let data = "A🌎终".as_bytes();
        let mut text = String::new();
        drain(
            data.take(2)
                .chain(&data[2..6])
                .chain(&data[6..])
                .chain(&b"\xff\xe2\x80"[..]),
            |chunk| text.push_str(chunk),
        )
        .unwrap();
        assert_eq!(text, "A🌎终��");
        drain(&vec![0xff; CHUNK][..], |chunk| {
            assert!(chunk.len() <= CHUNK)
        })
        .unwrap();
    }
}
