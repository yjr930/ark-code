use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

fn probe(mode: &str) {
    // Guard even a blocked native PTY call or reader join in the host.
    let mut host = Command::new(env!("CARGO_BIN_EXE_arkcode-pty-host"))
        .arg(mode)
        .stdin(Stdio::null())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(status) = host.try_wait().unwrap() {
            assert!(status.success(), "{mode}: {status}");
            return;
        }
        if Instant::now() >= deadline {
            host.kill().unwrap();
            host.wait().unwrap();
            panic!("{mode} PTY host timed out");
        }
        thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn normal_exit() {
    probe("--normal");
}

#[test]
fn explicit_stop() {
    probe("--stop");
}
