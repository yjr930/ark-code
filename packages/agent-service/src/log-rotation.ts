import { closeSync, copyFileSync, existsSync, fstatSync, ftruncateSync, openSync, renameSync, statSync, unlinkSync, type Stats } from "node:fs";

/**
 * Rotates the service log file while the service process holds it open.
 *
 * The copy of the live file into `<logPath>.1` is not atomic: writes that land between the copy and
 * the truncation are missing from the archive. That loss is deliberate. The log file reaches the
 * service as the inherited descriptors 1 and 2 of a detached child process, and pure Node cannot
 * reopen those descriptors onto the archive with `dup2`. The sequence that keeps the running
 * process writing into a fresh file is therefore: copy the live file, then truncate the live inode
 * to 0 bytes. The append flag of the inherited descriptors puts the next write at offset 0.
 *
 * Rotation only runs when descriptor 1 is the log file itself. In foreground `serve` mode standard
 * output is a terminal or a pipe, and truncating that would drop the operator's output.
 */

/** Default upper bound of the live log file. It matches the value the CLI uses at service start. */
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;

/** Default number of archives kept as `<logPath>.1` through `<logPath>.3`. */
const DEFAULT_KEEP = 3;

/** Default distance between two size checks. */
const DEFAULT_INTERVAL_MS = 60_000;

export interface LogRotationOptions {
    logPath: string;
    log: { warn: (obj: unknown, msg?: string) => void };
    maxBytes?: number;
    keep?: number;
    intervalMs?: number;
}

export interface LogRotationHandle {
    stop(): void;
}

/** Copies the live file to `<logPath>.1`, shifts the older archives and truncates the live file. */
function rotateOnce(logPath: string, maxBytes: number, keep: number): void {
    let live: Stats;
    try {
        live = statSync(logPath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
    }
    if (!live.isFile() || live.size <= maxBytes) return;
    const output = fstatSync(1);
    if (!output.isFile() || output.dev !== live.dev || output.ino !== live.ino) return;
    // The archive at `.${keep}` is the one that would exceed the kept count, so it goes first.
    for (let index = keep; index >= 2; index -= 1) {
        const source = `${logPath}.${index - 1}`;
        if (!existsSync(source)) continue;
        const target = `${logPath}.${index}`;
        if (existsSync(target)) unlinkSync(target);
        renameSync(source, target);
    }
    copyFileSync(logPath, `${logPath}.1`);
    const current = statSync(logPath);
    if (current.dev !== output.dev || current.ino !== output.ino) return;
    const descriptor = openSync(logPath, "r+");
    try {
        ftruncateSync(descriptor, 0);
    } finally {
        closeSync(descriptor);
    }
}

/**
 * Starts the log rotation of one log file and returns the handle that stops it. A tick that fails
 * reports through `log.warn` and leaves the file alone, so a rotation problem cannot stop the
 * service from writing its log.
 */
export function startLogRotation(options: LogRotationOptions): LogRotationHandle {
    const { logPath, log } = options;
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const keep = Math.max(1, Math.trunc(options.keep ?? DEFAULT_KEEP));
    const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    const timer = setInterval(() => {
        try {
            rotateOnce(logPath, maxBytes, keep);
        } catch (error) {
            log.warn({ err: error, logPath }, "log rotation failed");
        }
    }, intervalMs);
    timer.unref();
    return { stop: () => clearInterval(timer) };
}
