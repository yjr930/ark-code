import { execFile } from 'node:child_process';

const PROCESS_TABLE_TIMEOUT_MS = 5_000;
const PROCESS_TABLE_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

/** One row of the host process table used by the status bar resource metrics. */
export interface ProcessEntry {
    pid: number;
    ppid: number;
    rssBytes: number;
    cpuSeconds: number;
    elapsedSeconds: number;
    command: string;
}

/**
 * Reads the host process table. The platform branches keep the command line and output format
 * differences inside this module and resolve with an empty array on failure.
 */
export async function readProcessTable(): Promise<ProcessEntry[]> {
    if (process.platform === 'win32') {
        // Windows reports processes through PowerShell and CIM. This branch is not verified yet.
        const script = 'Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, '
            + 'WorkingSetSize, UserModeTime, KernelModeTime, CommandLine | ConvertTo-Json -Compress';
        const output = await runProcessCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
        return parseWindowsOutput(output);
    }
    if (process.platform === 'darwin' || process.platform === 'linux') {
        // macOS and Linux use ps. The ww flags keep the full command line without width truncation.
        const args = ['-axww', '-o', 'pid=,ppid=,rss=,time=,etime=,command='];
        const output = await runProcessCommand('ps', args);
        return parsePsOutput(output);
    }
    return [];
}

/** Runs a host command with a timeout and resolves with its standard output or an empty string. */
function runProcessCommand(command: string, args: string[]): Promise<string> {
    return new Promise(resolvePromise => {
        execFile(command, args, {
            timeout: PROCESS_TABLE_TIMEOUT_MS,
            maxBuffer: PROCESS_TABLE_MAX_BUFFER_BYTES,
            windowsHide: true,
            encoding: 'utf8'
        }, (error, stdout) => {
            if (error) {
                resolvePromise('');
                return;
            }
            resolvePromise(typeof stdout === 'string' ? stdout : String(stdout ?? ''));
        });
    });
}

/**
 * Parses the ps columns pid, ppid, rss in kilobytes, cumulative CPU time, elapsed time and command.
 * The time columns use the ps format [[dd-]hh:]mm:ss[.ss].
 */
function parsePsOutput(output: string): ProcessEntry[] {
    const entries: ProcessEntry[] = [];
    for (const line of output.split(/\r?\n/)) {
        const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
        if (!match) {
            continue;
        }
        const pid = Number.parseInt(match[1], 10);
        const ppid = Number.parseInt(match[2], 10);
        const rssKilobytes = Number.parseInt(match[3], 10);
        if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(rssKilobytes)) {
            continue;
        }
        entries.push({
            pid,
            ppid,
            rssBytes: rssKilobytes * 1024,
            cpuSeconds: parsePsClock(match[4]),
            elapsedSeconds: parsePsClock(match[5]),
            command: match[6].trim()
        });
    }
    return entries;
}

/** Parses a ps time value in the format [[dd-]hh:]mm:ss[.ss] into seconds. */
function parsePsClock(value: string): number {
    const text = value.trim();
    if (!text) {
        return 0;
    }
    let days = 0;
    let clock = text;
    const dash = clock.indexOf('-');
    if (dash !== -1) {
        days = Number.parseInt(clock.slice(0, dash), 10);
        clock = clock.slice(dash + 1);
    }
    const parts = clock.split(':');
    let hours = 0;
    let minutes = 0;
    let seconds = 0;
    if (parts.length === 3) {
        hours = Number.parseInt(parts[0], 10);
        minutes = Number.parseInt(parts[1], 10);
        seconds = Number.parseFloat(parts[2]);
    } else if (parts.length === 2) {
        minutes = Number.parseInt(parts[0], 10);
        seconds = Number.parseFloat(parts[1]);
    } else if (parts.length === 1) {
        seconds = Number.parseFloat(parts[0]);
    } else {
        return 0;
    }
    if (!Number.isFinite(days) || !Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) {
        return 0;
    }
    return days * 86_400 + hours * 3_600 + minutes * 60 + seconds;
}

interface WindowsProcessRow {
    ProcessId?: number | null;
    ParentProcessId?: number | null;
    WorkingSetSize?: number | null;
    UserModeTime?: number | null;
    KernelModeTime?: number | null;
    CommandLine?: string | null;
}

/**
 * Parses the JSON from Get-CimInstance Win32_Process. WorkingSetSize is in bytes and the CPU
 * counters use 100-nanosecond units. Windows has no elapsed process time in this query, so the
 * elapsed field stays at zero. This branch is not verified yet.
 */
function parseWindowsOutput(output: string): ProcessEntry[] {
    const text = output.trim();
    if (!text) {
        return [];
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return [];
    }
    const rows = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
    const entries: ProcessEntry[] = [];
    for (const row of rows) {
        if (!row || typeof row !== 'object') {
            continue;
        }
        const record = row as WindowsProcessRow;
        const pid = Number(record.ProcessId);
        const ppid = Number(record.ParentProcessId);
        if (!Number.isFinite(pid) || !Number.isFinite(ppid)) {
            continue;
        }
        const workingSet = Number(record.WorkingSetSize);
        const userTime = Number(record.UserModeTime);
        const kernelTime = Number(record.KernelModeTime);
        const rssBytes = Number.isFinite(workingSet) ? workingSet : 0;
        const cpuSeconds = ((Number.isFinite(userTime) ? userTime : 0) + (Number.isFinite(kernelTime) ? kernelTime : 0)) / 10_000_000;
        entries.push({
            pid,
            ppid,
            rssBytes,
            cpuSeconds,
            elapsedSeconds: 0,
            command: typeof record.CommandLine === 'string' ? record.CommandLine : ''
        });
    }
    return entries;
}
