//! Local PTY host. Real shells require the explicit --shell stdio mode.
mod protocol;
mod shell;
mod terminal;

use anyhow::{Context, Result, bail, ensure};
use portable_pty::{Child, CommandBuilder, ExitStatus, PtySize, native_pty_system};
use std::io::{self, BufRead, IsTerminal, Read, Write};
use std::process::{self, ExitCode};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

const WAIT: Duration = Duration::from_secs(5);
const EXIT: u8 = 17;

fn fixture() -> Result<ExitCode> {
    ensure!(io::stdin().is_terminal() && io::stdout().is_terminal());
    // Bound the fixture lifetime even if the test watchdog has to kill the host.
    thread::spawn(|| {
        thread::sleep(Duration::from_secs(15));
        process::exit(124);
    });
    println!("fixture-ready");
    io::stdout().flush()?;
    let mut lines = io::stdin().lock().take(128).lines();
    let input = lines.next().context("missing input")??;
    println!("reply:{}:{}!", process::id(), input.to_uppercase());
    io::stdout().flush()?;
    ensure!(lines.next().context("missing exit request")?? == "exit");
    Ok(ExitCode::from(EXIT))
}

fn wait(child: &mut dyn Child) -> Result<ExitStatus> {
    let deadline = Instant::now() + WAIT;
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        ensure!(Instant::now() < deadline, "fixture exit timed out");
        thread::sleep(Duration::from_millis(10));
    }
}

fn expect(rx: &mpsc::Receiver<Vec<u8>>, writer: &mut dyn Write, marker: &str) -> Result<()> {
    let mut bytes = Vec::new();
    let deadline = Instant::now() + WAIT;
    loop {
        let chunk = rx
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .with_context(|| {
                format!("missing {marker} in {:?}", String::from_utf8_lossy(&bytes))
            })?;
        bytes.extend(chunk);
        let text = String::from_utf8_lossy(&bytes);
        if text.contains(marker) {
            return Ok(());
        }
        // ConPTY requests the initial cursor position before starting the child.
        if text.contains("\x1b[6n") {
            writer.write_all(b"\x1b[1;1R")?;
            writer.flush()?;
            bytes.clear();
        }
    }
}

fn smoke(stop: bool) -> Result<()> {
    let initial = PtySize::default();
    let pair = native_pty_system().openpty(initial)?;
    let mut writer = pair.master.take_writer()?;
    let mut reader = pair.master.try_clone_reader()?.take(8192);
    let mut cmd = CommandBuilder::new(std::env::current_exe()?);
    cmd.arg("--fixture");
    let mut child = pair.slave.spawn_command(cmd)?;
    drop(pair.slave);

    // Read concurrently with ConPTY writes and teardown. Bound the entire transcript.
    let (tx, rx) = mpsc::sync_channel(16);
    let output = thread::spawn(move || {
        let mut buf = [0; 512];
        while let Ok(n @ 1..) = reader.read(&mut buf) {
            if tx.send(buf[..n].to_vec()).is_err() {
                break;
            }
        }
    });

    let result = (|| -> Result<()> {
        let pid = child.process_id().context("missing fixture PID")?;
        ensure!(pid != process::id());
        expect(&rx, &mut writer, "fixture-ready")?;
        ensure!(pair.master.get_size()? == initial);
        let size = PtySize {
            rows: 32,
            cols: 100,
            ..initial
        };
        pair.master.resize(size)?;
        ensure!(pair.master.get_size()? == size);

        writer.write_all("probe-终端\r".as_bytes())?;
        writer.flush()?;
        // A line discipline echo cannot supply the fixture's PID or transformed text.
        let expected = format!("reply:{pid}:PROBE-终端!");
        expect(&rx, &mut writer, &expected)?;
        ensure!(child.try_wait()?.is_none(), "fixture exited early");
        if stop {
            child.kill()?;
        } else {
            writer.write_all(b"exit\r")?;
            writer.flush()?;
        }
        let status = wait(&mut *child)?;
        if stop {
            // portable-pty reports a Unix signal or ConPTY's termination code.
            ensure!(
                status.signal().is_some() || status.exit_code() == 1,
                "{status}"
            );
        } else {
            ensure!(status.exit_code() == EXIT as u32, "{status}");
        }
        println!(
            "host={} child={pid} size={}x{} {expected} {status}",
            process::id(),
            size.cols,
            size.rows
        );
        Ok(())
    })();
    if result.is_err() && matches!(child.try_wait(), Ok(None)) {
        let _ = child.kill();
        let _ = wait(&mut *child);
    }
    drop(rx);
    drop(writer);
    drop(pair.master);
    output.join().expect("PTY reader panicked");
    result
}

fn main() -> Result<ExitCode> {
    match std::env::args().nth(1).as_deref() {
        Some("--shell") => {
            ensure!(std::env::args_os().len() == 2, "--shell takes no arguments");
            shell::run()?;
        }
        Some("--serve") => protocol::serve()?,
        Some("--multi") => protocol::multi()?,
        Some("--protocol-fixture") => return protocol::fixture(),
        Some("--fixture") => return fixture(),
        Some("--stop") => smoke(true)?,
        Some("--normal") => smoke(false)?,
        _ => bail!("expected --normal, --stop, --serve, --multi or --shell"),
    }
    Ok(ExitCode::SUCCESS)
}
