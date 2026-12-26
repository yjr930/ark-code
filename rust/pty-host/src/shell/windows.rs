//! CreateProcessW must associate the Job before the first child instruction.
//! portable-pty 0.9 only exposes an already-running process on Windows.
#![allow(unsafe_code)]

use super::{Launch, Running};
use anyhow::{Result, ensure};
use portable_pty::PtySize;
use std::io;
use std::mem::size_of;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows_sys::Win32::System::Console::*;
use windows_sys::Win32::System::JobObjects::*;
use windows_sys::Win32::System::Threading::*;

fn coord(size: PtySize) -> COORD {
    COORD {
        X: size.cols as i16,
        Y: size.rows as i16,
    }
}

struct Console(HPCON);

impl Drop for Console {
    fn drop(&mut self) {
        // SAFETY: Console owns exactly one successful CreatePseudoConsole result.
        unsafe { ClosePseudoConsole(self.0) };
    }
}

pub(super) struct Process {
    child: OwnedHandle,
    job: OwnedHandle,
    console: Console,
}

impl Process {
    pub(super) fn resize(&self, size: PtySize) -> Result<()> {
        // SAFETY: the monitor owns a live console for the duration of this call.
        ensure!(unsafe { ResizePseudoConsole(self.console.0, coord(size)) } >= 0);
        Ok(())
    }

    pub(super) fn try_wait(&mut self) -> io::Result<Option<u32>> {
        let mut code = 0;
        let child = self.child.as_raw_handle();
        // SAFETY: child remains owned, and code points to writable DWORD storage.
        unsafe {
            match WaitForSingleObject(child, 0) {
                WAIT_TIMEOUT => Ok(None),
                WAIT_OBJECT_0 if GetExitCodeProcess(child, &mut code) != 0 => Ok(Some(code)),
                _ => Err(io::Error::last_os_error()),
            }
        }
    }

    pub(super) fn finish(self, status: Option<u32>) -> u32 {
        // The Job is unnamed and non-inheritable. Closing its last handle kills
        // every remaining member, including grandchildren with redirected stdio.
        drop(self.job);
        drop(self.console);
        if let Some(code) = status {
            return code;
        }
        let mut code = 1;
        // SAFETY: child remains owned until after the wait and exit-code query.
        unsafe {
            let child = self.child.as_raw_handle();
            if WaitForSingleObject(child, 5000) == WAIT_OBJECT_0 {
                GetExitCodeProcess(child, &mut code);
            }
        }
        code
    }
}

fn job() -> Result<OwnedHandle> {
    let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: null security/name request a private job; wrap its handle exactly
    // once, and supply a live buffer of the documented size and information type.
    unsafe {
        let handle = CreateJobObjectW(null(), null());
        ensure!(!handle.is_null());
        let job = OwnedHandle::from_raw_handle(handle);
        ensure!(
            SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                (&raw const info).cast(),
                size_of_val(&info) as u32
            ) != 0
        );
        Ok(job)
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

// Quote argv using the Windows CRT rules, including backslashes before a
// closing quote. CreateProcessW receives an explicit executable, never cmd /c.
fn quote(text: &str) -> String {
    if !text.is_empty() && !text.contains([' ', '\t', '\n', '"']) {
        return text.to_owned();
    }
    let mut quoted = String::from("\"");
    let mut slashes = 0;
    for c in text.chars() {
        if c == '\\' {
            slashes += 1;
            continue;
        }
        quoted.extend(std::iter::repeat_n(
            '\\',
            if c == '"' { slashes * 2 + 1 } else { slashes },
        ));
        slashes = 0;
        quoted.push(c);
    }
    quoted.extend(std::iter::repeat_n('\\', slashes * 2));
    quoted.push('"');
    quoted
}

fn resolve(launch: &Launch) -> Result<String> {
    let exe = Path::new(&launch.executable);
    if exe.is_absolute() {
        return Ok(launch.executable.clone());
    }
    ensure!(exe.file_name() == Some(exe.as_os_str()));
    if let Some((_, path)) = launch
        .env
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("PATH"))
    {
        for dir in std::env::split_paths(path).filter(|dir| dir.is_absolute()) {
            let mut candidate = dir.join(exe);
            if candidate.extension().is_none() {
                candidate.set_extension("exe");
            }
            if candidate.is_file() {
                return Ok(candidate.to_string_lossy().into_owned());
            }
        }
    }
    anyhow::bail!("unresolved command")
}

pub(super) fn spawn(launch: Launch, size: PtySize) -> Result<Running> {
    let exe = resolve(&launch)?;
    let mut args = quote(&exe);
    for arg in &launch.args {
        args.push(' ');
        args.push_str(&quote(arg));
    }
    let executable = wide(&exe);
    let mut command = wide(&args);
    let cwd = wide(&launch.cwd);
    let mut env = Vec::new();
    let mut vars: Vec<_> = launch.env.into_iter().collect();
    vars.sort_by_cached_key(|(k, _)| k.to_uppercase());
    for (key, value) in vars {
        env.extend(wide(&format!("{key}={value}")));
    }
    if env.is_empty() {
        env.push(0);
    }
    env.push(0);

    let job = job()?;
    let (input, writer) = io::pipe()?;
    let (reader, output) = io::pipe()?;
    let mut handle = 0;
    // SAFETY: both pipe endpoints stay live until ConPTY duplicates them. No
    // inherited-cursor flag: an interactive reply from the parent isn't required.
    ensure!(
        unsafe {
            CreatePseudoConsole(
                coord(size),
                input.as_raw_handle(),
                output.as_raw_handle(),
                0,
                &mut handle,
            )
        } >= 0
    );
    let console = Console(handle);
    drop((input, output));

    let job_handle = job.as_raw_handle();
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    // Without explicit invalid handles Windows may copy the host's redirected
    // control streams even with bInheritHandles=false. Bind all three to ConPTY.
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = INVALID_HANDLE_VALUE;
    startup.StartupInfo.hStdOutput = INVALID_HANDLE_VALUE;
    startup.StartupInfo.hStdError = INVALID_HANDLE_VALUE;
    let mut info = PROCESS_INFORMATION::default();
    // SAFETY: size query precedes allocation of pointer-aligned storage. Values,
    // handles, attribute storage and NUL-terminated UTF-16 buffers outlive the
    // CreateProcessW call. PSEUDOCONSOLE takes the handle itself, JOB_LIST a
    // pointer to an array of handles. Delete the list on every initialized path.
    let child = unsafe {
        let mut bytes = 0;
        InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut bytes);
        ensure!(bytes > 0);
        let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        let attrs = storage.as_mut_ptr().cast();
        ensure!(InitializeProcThreadAttributeList(attrs, 2, 0, &mut bytes) != 0);
        startup.lpAttributeList = attrs;
        let success = UpdateProcThreadAttribute(
            attrs,
            0,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
            console.0 as _,
            size_of::<HPCON>(),
            null_mut(),
            null(),
        ) != 0
            && UpdateProcThreadAttribute(
                attrs,
                0,
                PROC_THREAD_ATTRIBUTE_JOB_LIST as usize,
                (&raw const job_handle).cast(),
                size_of::<HANDLE>(),
                null_mut(),
                null(),
            ) != 0
            && CreateProcessW(
                executable.as_ptr(),
                command.as_mut_ptr(),
                null(),
                null(),
                0,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                env.as_ptr().cast(),
                cwd.as_ptr(),
                &startup.StartupInfo,
                &mut info,
            ) != 0;
        DeleteProcThreadAttributeList(attrs);
        ensure!(success);
        drop(OwnedHandle::from_raw_handle(info.hThread));
        OwnedHandle::from_raw_handle(info.hProcess)
    };
    Ok(Running {
        pid: info.dwProcessId,
        process: Process {
            child,
            job,
            console,
        },
        reader: Box::new(reader),
        writer: Box::new(writer),
    })
}
