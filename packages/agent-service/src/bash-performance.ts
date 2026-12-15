import { execFile } from "node:child_process";
import { cpus, freemem, totalmem } from "node:os";
import { win32 } from "node:path";
import { promisify } from "node:util";

const FIRST_PROBE_MS = 1_800;
const PROBE_INTERVAL_MS = 8_000;
const MIN_PROBE_GAP_MS = 2_500;
const MIB = 1024 * 1024;
const round = (n: number) => Math.round(n * 10) / 10;

interface Host {
  at: number;
  cores: number;
  total: number;
  idle: number;
  totalMiB: number;
  usedMiB: number;
}

let lastHost: Host | undefined;

function host(): Host | undefined {
  const at = performance.now();
  if (lastHost && at - lastHost.at < 250) return lastHost;
  try {
    const cores = cpus();
    let total = 0;
    let idle = 0;
    for (const { times } of cores) {
      total += times.user + times.sys + times.nice + times.irq + times.idle;
      idle += times.idle;
    }
    const bytes = totalmem();
    lastHost = { at, cores: cores.length, total, idle, totalMiB: Math.round(bytes / MIB), usedMiB: Math.round((bytes - freemem()) / MIB) };
    return lastHost;
  } catch {
    return undefined;
  }
}

interface Task {
  pid: number;
  parent: number;
  group?: number;
  rss: number;
  cpuMs: number;
  read?: number;
  write?: number;
}

type Disk = Record<string, number | string>;
interface Probe {
  tasks: Task[];
  disks: Map<string, Disk>;
}

// One fixed script for all active commands. Only numeric counters and drive letters
// cross the process boundary. WMI class/property names work across Windows locales.
const WINDOWS_PROBE = String.raw`
$ErrorActionPreference = 'Stop'
function Read-Drives {
  try {
    $query = [wmisearcher]'SELECT Name,PercentIdleTime,PercentIdleTime_Base,CurrentDiskQueueLength,DiskReadBytesPerSec,DiskWriteBytesPerSec,AvgDiskSecPerTransfer,AvgDiskSecPerTransfer_Base,Timestamp_PerfTime,Frequency_PerfTime FROM Win32_PerfRawData_PerfDisk_LogicalDisk'
    foreach ($d in $query.Get()) {
      if ($d.Name -match '^[A-Z]:$') {
        ($d.Name,$d.PercentIdleTime,$d.PercentIdleTime_Base,$d.CurrentDiskQueueLength,$d.DiskReadBytesPerSec,$d.DiskWriteBytesPerSec,$d.AvgDiskSecPerTransfer,$d.AvgDiskSecPerTransfer_Base,$d.Timestamp_PerfTime,$d.Frequency_PerfTime) -join '|'
      }
    }
  } catch {}
}
$first = Read-Drives
if ($first) {
  $first
  [Threading.Thread]::Sleep(1000)
  Read-Drives
}
try {
  $query = [wmisearcher]'SELECT ProcessId,ParentProcessId,WorkingSetSize,KernelModeTime,UserModeTime,ReadTransferCount,WriteTransferCount FROM Win32_Process'
  foreach ($p in $query.Get()) {
    ('P',$p.ProcessId,$p.ParentProcessId,$p.WorkingSetSize,$p.KernelModeTime,$p.UserModeTime,$p.ReadTransferCount,$p.WriteTransferCount) -join '|'
  }
} catch {}
`;

function parseWindows(output: string): Probe {
  const tasks: Task[] = [];
  const disks = new Map<string, Disk>();
  const first = new Map<string, number[]>();
  for (const line of output.split(/\r?\n/)) {
    const [key, ...fields] = line.split("|");
    const values = fields.map((field) => field === "" ? NaN : Number(field));
    if (key === "P") {
      const [pid, parent, rss, kernel, user, read, write] = values;
      if (values.length === 7 && values.slice(0, 5).every(Number.isFinite)) {
        tasks.push({ pid, parent, rss, cpuMs: (kernel + user) / 10_000, read, write });
      }
      continue;
    }
    if (!/^[A-Z]:$/.test(key) || values.length !== 9) continue;
    const prev = first.get(key);
    first.set(key, values);
    const [idle, base, queue, read, write, ticks, transfers, time, frequency] = values;
    const disk: Disk = { scope: "logicalDrive", drive: key };
    if (Number.isFinite(queue)) disk.queue = queue;
    disks.set(key, disk);
    if (!prev) continue;
    // PercentIdleTime is a raw fraction. Disk time can exceed 100% with concurrent I/O.
    if (base > prev[1] && idle >= prev[0]) {
      disk.activePct = round(100 * Math.max(0, 1 - (idle - prev[0]) / (base - prev[1])));
    }
    if (time > prev[7] && frequency > 0) {
      const seconds = (time - prev[7]) / frequency;
      if (read >= prev[3]) disk.readBytesPerSec = Math.round((read - prev[3]) / seconds);
      if (write >= prev[4]) disk.writeBytesPerSec = Math.round((write - prev[4]) / seconds);
    }
    // PERF_AVERAGE_TIMER uses performance-counter ticks per completed transfer.
    if (transfers > prev[6] && ticks >= prev[5] && frequency > 0) {
      disk.avgLatencyMs = Math.round((ticks - prev[5]) * 100_000 / frequency / (transfers - prev[6])) / 100;
    }
  }
  return { tasks, disks };
}

function parsePs(output: string): Task[] {
  const tasks: Task[] = [];
  for (const line of output.trim().split("\n")) {
    const [pid, parent, group, rss, time] = line.trim().split(/\s+/);
    // BSD ps prints minutes:seconds.fraction, procps can include days and hours.
    const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(time);
    if (!match) continue;
    const [, days = 0, hours = 0, minutes, seconds] = match;
    const cpuMs = (Number(days) * 86400 + Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)) * 1000;
    if ([+pid, +parent, +group, +rss, cpuMs].every(Number.isFinite)) {
      tasks.push({ pid: +pid, parent: +parent, group: +group, rss: +rss * 1024, cpuMs });
    }
  }
  return tasks;
}

function parseIostat(output: string): Map<string, Disk> {
  const disks = new Map<string, Disk>();
  // macOS iostat -d: KB/t, tps, MB/s per displayed disk. Discard the since-boot row.
  const rows = output.trim().split("\n").slice(-2).map((row) => row.trim().split(/\s+/).map(Number));
  if (rows.length !== 2 || rows[1].length % 3 || !rows.flat().every(Number.isFinite)) return disks;
  const rates = rows[1].filter((_, i) => i % 3 === 2);
  disks.set("system", { scope: "systemDisks", reportedDisks: rates.length, transferMiBPerSec: round(rates.reduce((a, b) => a + b, 0)) });
  return disks;
}

const execute = promisify(execFile);
async function probe(stop: AbortSignal): Promise<Probe> {
  const signal = AbortSignal.any([stop, AbortSignal.timeout(2_500)]);
  async function run(file: string, args: string[]): Promise<string> {
    try {
      const { stdout } = await execute(file, args, {
        signal, killSignal: "SIGKILL", windowsHide: true, encoding: "utf8", maxBuffer: 1024 * 1024,
        env: process.platform === "win32" ? process.env : { LC_ALL: "C" },
      });
      return stdout;
    } catch {
      return "";
    }
  }
  if (process.platform === "win32") {
    const system = process.env.SystemRoot || "C:\\Windows";
    if (!/^[a-z]:\\/i.test(system)) return { tasks: [], disks: new Map() };
    const powershell = win32.join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    return parseWindows(await run(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_PROBE]));
  }
  const [ps, io] = await Promise.all([
    run("/bin/ps", ["-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "rss=", "-o", "time="]),
    process.platform === "darwin" ? run("/usr/sbin/iostat", ["-d", "-c", "2", "-w", "1"]) : "",
  ]);
  return { tasks: parsePs(ps), disks: parseIostat(io) };
}

// Index each probe once, including Unix process groups for commands that lead one.
function indexTasks(tasks: Task[]) {
  const byPid = new Map<number, Task>();
  const children = new Map<number, number[]>();
  const groups = new Map<number, number[]>();
  function add(map: Map<number, number[]>, key: number, pid: number) {
    const list = map.get(key) ?? [];
    list.push(pid);
    map.set(key, list);
  }
  for (const task of tasks) {
    byPid.set(task.pid, task);
    add(children, task.parent, task.pid);
    if (task.group) add(groups, task.group, task.pid);
  }
  return { byPid, children, groups };
}

// Missing parent links (e.g. MSYS2 fork/exec) can hide live descendants.
function liveTotals(pid: number, tasks: ReturnType<typeof indexTasks>) {
  const members = new Set([pid, ...(tasks.groups.get(pid) ?? [])]);
  const live: Task[] = [];
  for (const member of members) {
    const task = tasks.byPid.get(member);
    if (task) live.push(task);
    for (const child of tasks.children.get(member) ?? []) members.add(child);
  }
  if (!live.length) return undefined;
  const sum = (field: keyof Task) => live.reduce((total, task) => total + (task[field] ?? NaN), 0);
  const read = sum("read");
  const write = sum("write");
  return {
    observedProcesses: live.length, cpuMs: Math.round(sum("cpuMs")), rssMiB: round(sum("rss") / MIB),
    // Process transfer counts include pipes and network I/O as well as files.
    ...(Number.isFinite(read) && { ioReadBytes: read }),
    ...(Number.isFinite(write) && { ioWriteBytes: write }),
  };
}

interface Observer {
  due: number;
  update(tasks: ReturnType<typeof indexTasks>, disks: Map<string, Disk>, at: number): void;
}

const observers = new Set<Observer>();
let timer: NodeJS.Timeout | undefined;
let sampling: AbortController | undefined;
let nextAllowed = 0;
let recentDisks: { at: number; disks: Map<string, Disk> } | undefined;

function schedule(): void {
  clearTimeout(timer);
  if (!observers.size) {
    sampling?.abort();
    return;
  }
  if (sampling) return;
  let due = Infinity;
  for (const observer of observers) due = Math.min(due, observer.due);
  const delay = Math.max(1, Math.max(due, nextAllowed) - performance.now());
  timer = setTimeout(() => void sample(), delay).unref();
}

async function sample(): Promise<void> {
  const start = performance.now();
  const batch = [...observers];
  nextAllowed = start + MIN_PROBE_GAP_MS;
  for (const observer of batch) observer.due = start + PROBE_INTERVAL_MS;
  sampling = new AbortController();
  try {
    const result = await probe(sampling.signal);
    if (sampling.signal.aborted) return;
    const at = performance.now();
    const tasks = indexTasks(result.tasks);
    if (result.disks.size) recentDisks = { at, disks: result.disks };
    for (const observer of batch) {
      if (observers.has(observer)) observer.update(tasks, result.disks, at);
    }
  } catch {
    // A failed probe leaves the last timestamped observations intact.
  } finally {
    sampling = undefined;
    schedule();
  }
}

export function startBashPerformance(pid: number, cwd: string): { snapshot(): Record<string, unknown>; dispose(): void } {
  const started = performance.now();
  const initial = host();
  let previous = initial;
  let cpu: { cpuPct: number; cpuWindowMs: number } | undefined;
  const diskKey = process.platform === "win32" ? /^[a-z]:(?=[\\/])/i.exec(cwd)?.[0].toUpperCase() : "system";
  const offset = (at: number) => Math.round(at - started);
  const before = diskKey && recentDisks && started - recentDisks.at < PROBE_INTERVAL_MS * 2 ? recentDisks.disks.get(diskKey) : undefined;
  const priorDisk = before && recentDisks ? { ...before, sampleOffsetMs: offset(recentDisks.at) } : undefined;
  let disk: Disk | undefined;
  let earlyDisk: Disk | undefined;
  let command: Record<string, unknown> = { pid };
  const observer: Observer = {
    due: started + FIRST_PROBE_MS,
    update(tasks, disks, at) {
      const sampleOffsetMs = offset(at);
      const totals = liveTotals(pid, tasks);
      if (totals) command = { pid, sampleOffsetMs, ...totals };
      const drive = diskKey && disks.get(diskKey);
      if (drive) {
        if (!priorDisk) earlyDisk ??= disk;
        disk = { ...drive, sampleOffsetMs };
      }
    },
  };
  observers.add(observer);
  schedule();
  return {
    snapshot() {
      const current = observers.has(observer) ? host() : previous;
      if (current && previous && current.cores === previous.cores && current.total > previous.total) {
        const busy = 1 - (current.idle - previous.idle) / (current.total - previous.total);
        cpu = { cpuPct: round(100 * Math.max(0, Math.min(1, busy))), cpuWindowMs: Math.round(current.at - previous.at) };
      }
      if (current) previous = current;
      return {
        command,
        ...(current && { host: {
          logicalCpus: current.cores, totalMiB: current.totalMiB, initialUsedMiB: initial?.usedMiB, usedMiB: current.usedMiB, ...cpu,
        } }),
        ...(priorDisk && { priorDisk }),
        ...(earlyDisk && { earlyDisk }),
        ...(disk && { disk }),
      };
    },
    dispose() {
      if (observers.delete(observer)) schedule();
    },
  };
}
