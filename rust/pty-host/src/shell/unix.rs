//! portable-pty calls setsid and installs the slave as the controlling terminal.
//! Interactive shells create additional process groups for foreground and background jobs.
use super::{Launch, Running};
use anyhow::{Result, bail};
use nix::sys::signal::{Signal, killpg};
use nix::unistd::{Pid, getpgid, getsid};
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use std::io;
use std::process::Command;

pub(super) struct Process {
    session: Pid,
    child: Box<dyn Child + Send + Sync>,
    master: Box<dyn MasterPty + Send>,
}

impl Process {
    pub(super) fn resize(&self, size: PtySize) -> Result<()> {
        self.master.resize(size)
    }

    pub(super) fn try_wait(&mut self) -> io::Result<Option<u32>> {
        self.child
            .try_wait()
            .map(|status| status.map(|s| s.exit_code()))
    }

    fn kill_group(&self, pid: Pid) {
        if pid.as_raw() > 1
            && let Ok(group) = getpgid(Some(pid))
            && group.as_raw() > 1
            && getsid(Some(pid)) == Ok(self.session)
        {
            let _ = killpg(group, Signal::SIGKILL);
        }
    }

    pub(super) fn finish(mut self, status: Option<u32>) -> u32 {
        if let Some(fg) = self.master.process_group_leader() {
            self.kill_group(Pid::from_raw(fg));
        }
        if status.is_none() {
            self.kill_group(self.session);
        }
        // A background job can hold the slave open after the shell exits. Use
        // only PIDs from ps; verify live session membership before each signal.
        if let Ok(output) = Command::new("/bin/ps").args(["-A", "-o", "pid="]).output() {
            for pid in String::from_utf8_lossy(&output.stdout)
                .split_whitespace()
                .filter_map(|s| s.parse().ok())
            {
                self.kill_group(Pid::from_raw(pid));
            }
        }
        status.unwrap_or_else(|| self.child.wait().map_or(1, |s| s.exit_code()))
    }
}

pub(super) fn spawn(launch: Launch, size: PtySize) -> Result<Running> {
    let mut cmd = CommandBuilder::new(launch.executable);
    cmd.args(launch.args);
    cmd.cwd(launch.cwd);
    cmd.env_clear();
    for (key, value) in launch.env {
        cmd.env(key, value);
    }
    let pair = native_pty_system().openpty(size)?;
    let reader = pair.master.try_clone_reader()?;
    let writer = pair.master.take_writer()?;
    let mut child = pair.slave.spawn_command(cmd)?;
    drop(pair.slave);
    let Some(pid) = child.process_id() else {
        let _ = child.kill();
        let _ = child.wait();
        bail!("missing child PID");
    };
    let process = Process {
        session: Pid::from_raw(pid as i32),
        child,
        master: pair.master,
    };
    Ok(Running {
        pid,
        process,
        reader,
        writer,
    })
}
