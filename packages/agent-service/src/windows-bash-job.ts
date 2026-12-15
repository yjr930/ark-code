import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { constants as fsConstants, existsSync, statSync } from "node:fs";
import { access, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import { createBashToolDefinition, defineTool, getShellConfig, SHELL_COMMAND_ENV_VAR, type BashOperations, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { piArkAgentDir } from "./config.js";

/**
 * Windows bash tool backed by a Job Object. Git Bash/MSYS2 starts native pipeline members
 * (grep.exe, head.exe, ...) through a short-lived fork/exec intermediate, so their Windows
 * ParentProcessId is already gone while the pipeline is healthy. `taskkill /T` follows live
 * ParentProcessId links and leaves those members running as orphans after a timeout or abort.
 * The launcher below puts itself and every descendant in a Job Object with
 * JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, so terminating the launcher closes the job handle and the
 * OS ends the whole tree, including descendants whose ParentProcessId disappeared.
 *
 * Other platforms and any helper build/injection failure keep pi's built-in bash tool.
 */

const HELPER_VERSION = "v1";
const HELPER_SOURCE_NAME = `windows-job-bash-launcher.${HELPER_VERSION}.cs`;
const HELPER_EXE_NAME = `windows-job-bash-launcher.${HELPER_VERSION}.exe`;
const HELPER_LOCK_NAME = `${HELPER_EXE_NAME}.lock`;
const HELPER_BUILD_TIMEOUT_MS = 30_000;
const HELPER_LOCK_TIMEOUT_MS = 60_000;
const HELPER_CHECK_TIMEOUT_MS = 5_000;
const EXIT_STDIO_GRACE_MS = 100;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;

const LAUNCHER_SOURCE = String.raw`using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class Program
{
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const uint STARTF_USESTDHANDLES = 0x00000100;
    private const uint HANDLE_FLAG_INHERIT = 0x00000001;
    private const uint PROCESS_SYNCHRONIZE = 0x00100000;
    private const uint INFINITE = 0xFFFFFFFF;
    private const int STD_INPUT_HANDLE = -10;
    private const int STD_OUTPUT_HANDLE = -11;
    private const int STD_ERROR_HANDLE = -12;

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public uint dwX;
        public uint dwY;
        public uint dwXSize;
        public uint dwYSize;
        public uint dwXCountChars;
        public uint dwYCountChars;
        public uint dwFillAttribute;
        public uint dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint length);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

    private static bool IsValidHandle(IntPtr handle)
    {
        return handle != IntPtr.Zero && handle != new IntPtr(-1);
    }

    private static string QuoteArg(string arg)
    {
        if (arg == null) arg = "";
        if (arg.Length == 0) return "\"\"";
        bool needsQuotes = false;
        for (int i = 0; i < arg.Length; i++)
        {
            char c = arg[i];
            if (c == ' ' || c == '\t' || c == '"' || c == '\n' || c == '\v')
            {
                needsQuotes = true;
                break;
            }
        }
        if (!needsQuotes) return arg;
        StringBuilder builder = new StringBuilder();
        builder.Append('"');
        int backslashes = 0;
        for (int i = 0; i < arg.Length; i++)
        {
            char c = arg[i];
            if (c == '\\')
            {
                backslashes++;
            }
            else if (c == '"')
            {
                builder.Append('\\', backslashes * 2 + 1);
                builder.Append('"');
                backslashes = 0;
            }
            else
            {
                if (backslashes > 0)
                {
                    builder.Append('\\', backslashes);
                    backslashes = 0;
                }
                builder.Append(c);
            }
        }
        if (backslashes > 0) builder.Append('\\', backslashes * 2);
        builder.Append('"');
        return builder.ToString();
    }

    private static IntPtr CreateKillOnCloseJob()
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return IntPtr.Zero;
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        uint length = (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref info, length))
        {
            CloseHandle(job);
            return IntPtr.Zero;
        }
        return job;
    }

    private static int SelfTest()
    {
        IntPtr job = CreateKillOnCloseJob();
        if (job == IntPtr.Zero) return 1;
        if (!AssignProcessToJobObject(job, GetCurrentProcess())) return 2;
        Console.WriteLine("ok");
        return 0;
    }

    private static bool DecodeArguments(string encoded, List<string> result)
    {
        if (String.IsNullOrEmpty(encoded)) return true;
        string[] parts = encoded.Split(',');
        for (int i = 0; i < parts.Length; i++)
        {
            try
            {
                byte[] bytes = Convert.FromBase64String(parts[i]);
                result.Add(Encoding.UTF8.GetString(bytes));
            }
            catch (FormatException)
            {
                return false;
            }
        }
        return true;
    }

    public static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--self-test") return SelfTest();

        string shell = Environment.GetEnvironmentVariable("ARKCODE_WIN_JOB_SHELL");
        string encodedArgs = Environment.GetEnvironmentVariable("ARKCODE_WIN_JOB_ARGS_B64") ?? "";
        string parentPidText = Environment.GetEnvironmentVariable("ARKCODE_WIN_JOB_PARENT_PID");
        Environment.SetEnvironmentVariable("ARKCODE_WIN_JOB_SHELL", null);
        Environment.SetEnvironmentVariable("ARKCODE_WIN_JOB_ARGS_B64", null);
        Environment.SetEnvironmentVariable("ARKCODE_WIN_JOB_PARENT_PID", null);
        if (String.IsNullOrEmpty(shell))
        {
            Console.Error.WriteLine("arkcode-win-job-bash: missing shell path");
            return 125;
        }

        List<string> shellArgs = new List<string>();
        if (!DecodeArguments(encodedArgs, shellArgs))
        {
            Console.Error.WriteLine("arkcode-win-job-bash: invalid argument encoding");
            return 125;
        }

        int parentPid = 0;
        if (!String.IsNullOrEmpty(parentPidText)) Int32.TryParse(parentPidText, out parentPid);
        IntPtr parentHandle = IntPtr.Zero;
        if (parentPid > 0)
        {
            parentHandle = OpenProcess(PROCESS_SYNCHRONIZE, false, parentPid);
            if (parentHandle == IntPtr.Zero)
            {
                Console.Error.WriteLine("arkcode-win-job-bash: parent process is unavailable");
                return 125;
            }
        }

        IntPtr job = CreateKillOnCloseJob();
        bool selfAssigned = false;
        if (job != IntPtr.Zero)
        {
            selfAssigned = AssignProcessToJobObject(job, GetCurrentProcess());
        }

        StringBuilder commandBuilder = new StringBuilder();
        commandBuilder.Append(QuoteArg(shell));
        for (int i = 0; i < shellArgs.Count; i++)
        {
            commandBuilder.Append(' ');
            commandBuilder.Append(QuoteArg(shellArgs[i]));
        }
        string commandLine = commandBuilder.ToString();

        STARTUPINFO startup = new STARTUPINFO();
        startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
        startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
        startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
        if (IsValidHandle(startup.hStdInput)) SetHandleInformation(startup.hStdInput, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
        if (IsValidHandle(startup.hStdOutput)) SetHandleInformation(startup.hStdOutput, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
        if (IsValidHandle(startup.hStdError)) SetHandleInformation(startup.hStdError, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);

        PROCESS_INFORMATION processInfo;
        StringBuilder mutableCommandLine = new StringBuilder(commandLine, commandLine.Length + 1);
        bool created = CreateProcess(shell, mutableCommandLine, IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED | CREATE_NO_WINDOW, IntPtr.Zero, null, ref startup, out processInfo);
        if (!created)
        {
            int code = Marshal.GetLastWin32Error();
            Console.Error.WriteLine("arkcode-win-job-bash: CreateProcess failed with error " + code);
            if (job != IntPtr.Zero && !selfAssigned) CloseHandle(job);
            if (parentHandle != IntPtr.Zero) CloseHandle(parentHandle);
            return 127;
        }

        if (job != IntPtr.Zero && !selfAssigned)
        {
            AssignProcessToJobObject(job, processInfo.hProcess);
        }
        ResumeThread(processInfo.hThread);
        CloseHandle(processInfo.hThread);

        if (parentHandle != IntPtr.Zero)
        {
            IntPtr childHandle = processInfo.hProcess;
            IntPtr jobHandle = job;
            Thread monitor = new Thread(delegate()
            {
                WaitForSingleObject(parentHandle, INFINITE);
                if (jobHandle != IntPtr.Zero) TerminateJobObject(jobHandle, 1);
                else TerminateProcess(childHandle, 1);
            });
            monitor.IsBackground = true;
            monitor.Start();
        }

        WaitForSingleObject(processInfo.hProcess, INFINITE);
        uint exitCode = 1;
        GetExitCodeProcess(processInfo.hProcess, out exitCode);
        CloseHandle(processInfo.hProcess);
        if (job != IntPtr.Zero && !selfAssigned) CloseHandle(job);
        if (parentHandle != IntPtr.Zero) CloseHandle(parentHandle);
        return unchecked((int)exitCode);
    }
}
`;

interface HostBashToolOptions {
  platform?: NodeJS.Platform;
  agentDir?: string;
  cscPath?: string;
}

let helperPromise: Promise<string | undefined> | undefined;
let fallbackLogged = false;

function logFallback(reason: string): void {
  if (fallbackLogged) return;
  fallbackLogged = true;
  console.warn(`[windows-bash-job] using built-in bash tool: ${reason}`);
}

function findCscPath(override?: string): string | undefined {
  const candidates = override
    ? [override]
    : [
        join(process.env.SystemRoot || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
        join(process.env.SystemRoot || "C:\\Windows", "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
      ];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next compiler location.
    }
  }
  return undefined;
}

function verifyHelper(executable: string): boolean {
  try {
    const result = spawnSync(executable, ["--self-test"], {
      encoding: "utf8",
      timeout: HELPER_CHECK_TIMEOUT_MS,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return result.error === undefined && result.status === 0 && result.stdout.trim() === "ok";
  } catch {
    return false;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

async function ensureHelper(options: HostBashToolOptions): Promise<string | undefined> {
  if ((options.platform ?? process.platform) !== "win32") return undefined;
  const cscPath = findCscPath(options.cscPath);
  if (!cscPath) throw new Error("csc.exe was not found under the .NET Framework directory");
  const cacheDir = join(options.agentDir ?? piArkAgentDir, "cache", "win-job-bash");
  await mkdir(cacheDir, { recursive: true });
  const sourcePath = join(cacheDir, HELPER_SOURCE_NAME);
  const executablePath = join(cacheDir, HELPER_EXE_NAME);
  if (existsSync(executablePath) && verifyHelper(executablePath)) return executablePath;

  const lockPath = join(cacheDir, HELPER_LOCK_NAME);
  const deadline = Date.now() + HELPER_LOCK_TIMEOUT_MS;
  let locked = false;
  while (Date.now() < deadline) {
    if (existsSync(executablePath) && verifyHelper(executablePath)) return executablePath;
    try {
      await mkdir(lockPath);
      locked = true;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await delay(100);
    }
  }
  if (!locked) throw new Error("Timed out waiting for another process to build the helper");

  try {
    if (existsSync(executablePath) && verifyHelper(executablePath)) return executablePath;
    await writeFile(sourcePath, LAUNCHER_SOURCE, "utf8");
    const temporaryPath = `${executablePath}.${process.pid}.${Date.now()}.tmp.exe`;
    const compiled = spawnSync(cscPath, ["-nologo", "-optimize+", "-target:exe", `-out:${temporaryPath}`, sourcePath], {
      encoding: "utf8",
      timeout: HELPER_BUILD_TIMEOUT_MS,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (compiled.error) throw compiled.error;
    if (compiled.status !== 0) {
      const detail = `${compiled.stdout ?? ""}${compiled.stderr ?? ""}`.trim().slice(0, 500);
      throw new Error(`csc.exe exited with code ${compiled.status}: ${detail}`);
    }
    if (!verifyHelper(temporaryPath)) throw new Error("Built launcher failed its self-test");
    try {
      await rename(temporaryPath, executablePath);
    } catch (error) {
      if (!(existsSync(executablePath) && verifyHelper(executablePath))) throw error;
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      return executablePath;
    }
    if (!verifyHelper(executablePath)) throw new Error("Installed launcher failed its self-test");
    return executablePath;
  } finally {
    await rm(lockPath, { recursive: true, force: true }).catch(() => undefined);
  }
}

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
  if (timeout === undefined) return undefined;
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error("Invalid timeout: must be a finite number of seconds");
  }
  const timeoutMs = timeout * 1000;
  if (timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
  }
  return timeoutMs;
}

function waitForChildProcess(child: ChildProcess): Promise<number | null> {
  return new Promise((resolveExit, rejectExit) => {
    let settled = false;
    let exited = false;
    let exitCode: number | null = null;
    let postExitTimer: NodeJS.Timeout | undefined;
    let stdoutEnded = child.stdout === null;
    let stderrEnded = child.stderr === null;
    const cleanup = () => {
      if (postExitTimer) {
        clearTimeout(postExitTimer);
        postExitTimer = undefined;
      }
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
      child.removeListener("close", onClose);
      child.stdout?.removeListener("end", onStdoutEnd);
      child.stderr?.removeListener("end", onStderrEnd);
      child.stdout?.removeListener("data", onData);
      child.stderr?.removeListener("data", onData);
    };
    const finalize = (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolveExit(code);
    };
    const maybeFinalizeAfterExit = () => {
      if (!exited || settled) return;
      if (stdoutEnded && stderrEnded) finalize(exitCode);
    };
    const armIdleTimer = () => {
      if (postExitTimer) clearTimeout(postExitTimer);
      postExitTimer = setTimeout(() => finalize(exitCode), EXIT_STDIO_GRACE_MS);
    };
    const onData = () => {
      if (exited && !settled) armIdleTimer();
    };
    const onStdoutEnd = () => {
      stdoutEnded = true;
      maybeFinalizeAfterExit();
    };
    const onStderrEnd = () => {
      stderrEnded = true;
      maybeFinalizeAfterExit();
    };
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectExit(error);
    };
    const onExit = (code: number | null) => {
      exited = true;
      exitCode = code;
      maybeFinalizeAfterExit();
      if (!settled) armIdleTimer();
    };
    const onClose = (code: number | null) => {
      finalize(code);
    };
    child.stdout?.once("end", onStdoutEnd);
    child.stderr?.once("end", onStderrEnd);
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExit);
    child.once("close", onClose);
  });
}

function killLauncherTree(child: ChildProcess): void {
  if (!child.pid) return;
  let killed = false;
  try {
    killed = child.kill("SIGKILL");
  } catch {
    killed = false;
  }
  if (killed) return;
  try {
    const killer = spawn(join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/F", "/T", "/PID", String(child.pid)], {
      stdio: "ignore",
      detached: true,
      windowsHide: true,
    });
    killer.once("error", () => undefined);
    killer.unref();
  } catch {
    // The launcher is already gone.
  }
}

function createWindowsJobBashOperations(helperPath: string): BashOperations {
  return {
    exec: async (command, cwd, { onData, signal, timeout, env }) => {
      const timeoutMs = resolveTimeoutMs(timeout);
      if (signal?.aborted) throw new Error("aborted");
      const shellConfig = getShellConfig();
      try {
        await access(cwd, fsConstants.F_OK);
      } catch {
        throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
      }
      const transport = shellConfig.commandTransport ?? "argv";
      const shellEnv = env ?? { ...process.env };
      const shellArgs = transport === "argv" ? [...shellConfig.args, command] : [...shellConfig.args];
      const launcherEnv: NodeJS.ProcessEnv = {
        ...shellEnv,
        ...(transport === "env" ? { [SHELL_COMMAND_ENV_VAR]: command } : {}),
        ARKCODE_WIN_JOB_SHELL: shellConfig.shell,
        ARKCODE_WIN_JOB_ARGS_B64: shellArgs.map((arg) => Buffer.from(arg, "utf8").toString("base64")).join(","),
        ARKCODE_WIN_JOB_PARENT_PID: String(process.pid),
      };
      const child = spawn(helperPath, [], {
        cwd,
        env: launcherEnv,
        stdio: [transport === "stdin" ? "pipe" : "ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      if (transport === "stdin") {
        child.stdin?.on("error", () => undefined);
        child.stdin?.end(command);
      }
      let timedOut = false;
      let timeoutHandle: NodeJS.Timeout | undefined;
      const onAbort = () => killLauncherTree(child);
      try {
        if (timeoutMs !== undefined) {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            killLauncherTree(child);
          }, timeoutMs);
        }
        child.stdout?.on("data", onData);
        child.stderr?.on("data", onData);
        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }
        const exitCode = await waitForChildProcess(child);
        if (signal?.aborted) throw new Error("aborted");
        const signalCode = child.signalCode;
        const resolvedExitCode = exitCode ?? (signalCode ? 128 + (osConstants.signals[signalCode] ?? 0) : 1);
        if (timedOut) throw new Error(`timeout:${timeout}`);
        return { exitCode: resolvedExitCode };
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (signal) signal.removeEventListener("abort", onAbort);
      }
    },
  };
}

export async function createHostBashTools(cwd: string, options: HostBashToolOptions = {}): Promise<ToolDefinition[]> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    logFallback(`platform ${platform}`);
    return [];
  }
  try {
    if (!helperPromise) {
      helperPromise = ensureHelper({ ...options, platform });
      // A rejected build promise stays cached so every Session falls back without rebuilding.
      helperPromise.catch(() => undefined);
    }
    const helperPath = await helperPromise;
    if (!helperPath) {
      logFallback("helper path unavailable");
      return [];
    }
    const definition = defineTool(createBashToolDefinition(cwd, { operations: createWindowsJobBashOperations(helperPath) }));
    if (definition.name !== "bash") throw new Error(`Unexpected custom tool name: ${definition.name}`);
    return [definition];
  } catch (error) {
    logFallback(error instanceof Error ? error.message : String(error));
    return [];
  }
}

export const windowsBashJobInternals = {
  helperSourceName: HELPER_SOURCE_NAME,
  helperExeName: HELPER_EXE_NAME,
  ensureHelper: () => ensureHelper({}),
};
