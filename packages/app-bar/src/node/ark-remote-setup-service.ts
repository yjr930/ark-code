import { OS } from '@theia/core';
import type { ProgressUpdate } from '@theia/core/lib/common/message-service-protocol';
import type { RemotePlatform } from '@theia/core/lib/node/remote/remote-cli-contribution';
import { injectable } from '@theia/core/shared/inversify';
import type { RemoteConnection, RemoteExecOptions, RemoteExecResult } from '@theia/remote/lib/electron-node/remote-types';
import { RemoteSetupService, type RemoteSetupOptions, type RemoteSetupResult } from '@theia/remote/lib/electron-node/setup/remote-setup-service';
import type { RemoteSSHConnection } from '@theia/remote/lib/electron-node/ssh/remote-ssh-connection-provider';
import {
    buildListDirectoryNamesScript,
    buildListLegacyRemoteDirectoriesScript,
    buildListProcessesScript,
    buildMovePathScript,
    buildRemoveDirectoryScript,
    createRemoteStagingDirectoryName,
    isLegacyRemoteAppDirectoryName,
    isRemoteIdeVersionName,
    isRemoteNodeDirectoryName,
    planRemoteIdeCleanup,
    planRemoteNodeCleanup,
    planRemoteStagingCleanup,
    sanitizeRemoteDirectoryName,
    type RemoteHostOS
} from './remote-layout';

interface NodeProgressUpdate {
    done: number;
    total?: number;
}

/** Keep the remote frontend channel across SSH outages so a reconnected socket can resume it. */
const REMOTE_FRONTEND_CONNECTION_TIMEOUT_MS = 10 * 60_000;

const BACKEND_LISTENING_PATTERN = /listening on http:\/\/0\.0\.0\.0:(\d+)/;
const BACKEND_LOG_TAIL_LIMIT = 1_000;
const DEFAULT_BACKEND_START_TIMEOUT_MS = 60_000;
const DEFAULT_BACKEND_POLL_INTERVAL_MS = 200;

function posixQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

function powershellQuote(value: string): string {
    return `'${value.replace(/'/g, `''`)}'`;
}

function windowsArgument(value: string): string {
    return `"${value.replace(/"/g, '\\"')}"`;
}

function parseProcessId(stdout: string): number {
    const lines = stdout.split(/\r?\n/).map(line => line.trim());
    const line = lines.find(candidate => /^\d+$/.test(candidate));
    if (!line) {
        return 0;
    }
    const pid = Number(line);
    return Number.isFinite(pid) && pid > 0 ? pid : 0;
}

function truncateLogTail(text: string): string {
    const trimmed = text.trim();
    return trimmed.length <= BACKEND_LOG_TAIL_LIMIT
        ? trimmed
        : trimmed.slice(trimmed.length - BACKEND_LOG_TAIL_LIMIT);
}

function abortReason(signal: AbortSignal): Error {
    const reason = signal.reason as unknown;
    if (reason instanceof Error) {
        return reason;
    }
    if (typeof reason === 'string' && reason.length > 0) {
        return new Error(reason);
    }
    if (reason && typeof (reason as { message?: unknown }).message === 'string') {
        return new Error((reason as { message: string }).message);
    }
    return new Error('Remote application start cancelled');
}

export interface ArkRemoteCleanupParams {
    signal?: AbortSignal;
    homeDirectory: string;
    ideRoot: string;
    nodeRoot: string;
    stagingRoot: string;
    currentVersion: string;
    currentNodeDirectory: string;
    appName: string;
}

function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 0) {
        return '';
    }
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }
    if (bytes < 1024 * 1024 * 1024) {
        return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    }
    return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function createProgressUpdate(label: string, update: NodeProgressUpdate): ProgressUpdate {
    const doneText = formatBytes(update.done);
    const totalText = update.total ? formatBytes(update.total) : '';
    return {
        message: `${label} (${doneText}${update.total ? ' / ' + totalText : ''})...`,
        work: update.total ? update as { done: number; total: number } : undefined
    };
}

function getRemoteHostOS(platform: RemotePlatform): RemoteHostOS {
    return platform.os === OS.Type.Windows ? 'windows' : 'posix';
}

@injectable()
export class ArkRemoteSetupService extends RemoteSetupService {
    protected backendStartTimeoutMs = DEFAULT_BACKEND_START_TIMEOUT_MS;
    protected backendPollIntervalMs = DEFAULT_BACKEND_POLL_INTERVAL_MS;

    override async setup(options: RemoteSetupOptions): Promise<RemoteSetupResult> {
        const { connection, report, nodeDownloadTemplate, signal } = options;
        const send = report as unknown as (update: string | ProgressUpdate) => void;

        signal?.throwIfAborted();
        send('Identifying remote system...');
        const platform = await this.detectRemotePlatform(connection, signal);
        signal?.throwIfAborted();
        const remoteHome = await this.getRemoteHomeDirectory(connection, platform, signal);
        signal?.throwIfAborted();

        const join = (...segments: string[]) => this.scriptService.joinPath(platform, ...segments);
        const remoteRoot = join(remoteHome, '.arkcode-remote');
        const ideRoot = join(remoteRoot, 'ide');
        const nodeRoot = join(remoteRoot, 'node');
        const stagingRoot = join(remoteRoot, 'staging');

        await this.mkdirRemote(connection, platform, remoteRoot, signal);
        signal?.throwIfAborted();
        await this.mkdirRemote(connection, platform, ideRoot, signal);
        signal?.throwIfAborted();
        await this.mkdirRemote(connection, platform, nodeRoot, signal);
        signal?.throwIfAborted();
        await this.mkdirRemote(connection, platform, stagingRoot, signal);
        signal?.throwIfAborted();

        const version = this.applicationPackage.pck.version;
        if (!version) {
            throw new Error('Missing application version');
        }
        const ideVersionDir = join(ideRoot, sanitizeRemoteDirectoryName(version));
        const libDir = join(ideVersionDir, 'lib');
        const nodeDirName = this.nodeSetupService.getNodeDirectoryName(platform);
        const nodeFileName = this.nodeSetupService.getNodeFileName(platform);
        const remoteNodeDirectory = join(nodeRoot, nodeDirName);
        const appName = this.applicationPackage.pck.name || 'theia';
        const remoteOs = getRemoteHostOS(platform);

        if (!(await this.dirExistsRemote(connection, remoteNodeDirectory, signal))) {
            signal?.throwIfAborted();
            const stagingDir = join(stagingRoot, createRemoteStagingDirectoryName(Date.now(), Math.random().toString(36).slice(2, 10)));
            try {
                await this.mkdirRemote(connection, platform, stagingDir, signal);
                signal?.throwIfAborted();
                send('Downloading Node.js...');
                const nodeArchive = await this.nodeSetupService.downloadNode(
                    platform,
                    nodeDownloadTemplate,
                    update => send(createProgressUpdate('Downloading Node.js', update)),
                    signal
                );
                signal?.throwIfAborted();
                send('Uploading Node.js...');
                const remoteNodeArchive = join(stagingDir, nodeFileName);
                await (connection as RemoteSSHConnection).copy(
                    nodeArchive,
                    remoteNodeArchive,
                    update => send(createProgressUpdate('Uploading Node.js', update)),
                    signal
                );
                signal?.throwIfAborted();
                const extractDir = join(stagingDir, 'extract');
                await this.mkdirRemote(connection, platform, extractDir, signal);
                signal?.throwIfAborted();
                await this.unzipRemote(connection, platform, remoteNodeArchive, extractDir, signal);
                signal?.throwIfAborted();
                const moveResult = await this.executeScriptRemote(
                    connection,
                    platform,
                    buildMovePathScript(remoteOs, join(extractDir, nodeDirName), remoteNodeDirectory),
                    signal
                );
                if (moveResult.stderr) {
                    throw new Error('Failed to move remote Node.js directory: ' + moveResult.stderr);
                }
                signal?.throwIfAborted();
                await this.removeRemoteDirectory(connection, platform, stagingDir, signal);
            } catch (error) {
                try {
                    await this.removeRemoteDirectory(connection, platform, stagingDir);
                } catch {
                    // Best-effort cleanup must not replace the original installation error.
                }
                throw error;
            }
        }

        if (!(await this.dirExistsRemote(connection, libDir, signal))) {
            signal?.throwIfAborted();
            const stagingDir = join(stagingRoot, createRemoteStagingDirectoryName(Date.now(), Math.random().toString(36).slice(2, 10)));
            try {
                await this.mkdirRemote(connection, platform, stagingDir, signal);
                signal?.throwIfAborted();
                send('Installing application on remote...');
                const archivePath = join(stagingDir, `${sanitizeRemoteDirectoryName(appName)}.tar`);
                await this.copyService.copyToRemote(
                    connection,
                    platform,
                    archivePath,
                    update => send(update),
                    signal
                );
                signal?.throwIfAborted();
                const extractDir = join(stagingDir, 'extract');
                await this.mkdirRemote(connection, platform, extractDir, signal);
                signal?.throwIfAborted();
                await this.unzipRemote(connection, platform, archivePath, extractDir, signal);
                signal?.throwIfAborted();
                const moveResult = await this.executeScriptRemote(
                    connection,
                    platform,
                    buildMovePathScript(remoteOs, extractDir, ideVersionDir),
                    signal
                );
                if (moveResult.stderr) {
                    throw new Error('Failed to move remote application directory: ' + moveResult.stderr);
                }
                signal?.throwIfAborted();
                await this.removeRemoteDirectory(connection, platform, stagingDir, signal);
            } catch (error) {
                try {
                    await this.removeRemoteDirectory(connection, platform, stagingDir);
                } catch {
                    // Best-effort cleanup must not replace the original installation error.
                }
                throw error;
            }
        }

        signal?.throwIfAborted();
        send('Starting application on remote...');
        const port = await this.startApplication(connection, platform, ideVersionDir, remoteNodeDirectory, signal);
        signal?.throwIfAborted();
        connection.remotePort = port;

        try {
            await this.cleanupRemote(connection, platform, {
                signal,
                homeDirectory: remoteHome,
                ideRoot,
                nodeRoot,
                stagingRoot,
                currentVersion: sanitizeRemoteDirectoryName(version),
                currentNodeDirectory: nodeDirName,
                appName
            });
        } catch (error) {
            console.warn('[arkcode] Failed to clean up remote directories:', error);
        }

        return {
            applicationDirectory: libDir,
            nodeDirectory: remoteNodeDirectory
        };
    }

    protected override async startApplication(
        connection: RemoteConnection,
        platform: RemotePlatform,
        remotePath: string,
        nodeDir: string,
        signal?: AbortSignal
    ): Promise<number> {
        signal?.throwIfAborted();
        const nodeExecutable = this.scriptService.joinPath(
            platform,
            nodeDir,
            ...(platform.os === OS.Type.Windows ? ['node.exe'] : ['bin', 'node'])
        );
        const mainJsFile = this.scriptService.joinPath(platform, remotePath, 'lib', 'backend', 'main.js');
        const args = ['--hostname=0.0.0.0', `--port=${connection.remotePort ?? 0}`, '--remote'];
        const remoteContext = { platform, directory: remotePath };
        for (const cli of this.cliContributions.getContributions()) {
            if (cli.enhanceArgs) {
                args.push(...await cli.enhanceArgs(remoteContext));
            }
        }
        signal?.throwIfAborted();

        const join = (...segments: string[]) => this.scriptService.joinPath(platform, ...segments);
        const runDir = join(remotePath, 'run');
        const logFile = join(runDir, 'backend.log');
        const errorLogFile = join(runDir, 'backend.error.log');
        const stateFile = join(runDir, 'backend.json');
        const windows = platform.os === OS.Type.Windows;

        await this.mkdirRemote(connection, platform, runDir, signal);
        signal?.throwIfAborted();

        const startedAt = Date.now();
        let pid = 0;
        try {
            pid = windows
                ? await this.launchDetachedWindows(
                    connection, platform, remotePath, nodeExecutable, mainJsFile, args, logFile, errorLogFile, signal
                )
                : await this.launchDetachedPosix(
                    connection, remotePath, nodeExecutable, mainJsFile, args, logFile, signal
                );
            signal?.throwIfAborted();
            const logFiles = windows ? [logFile, errorLogFile] : [logFile];
            const port = await this.waitForListeningBackend(connection, platform, pid, logFiles, signal);
            await this.writeBackendState(connection, platform, stateFile, { pid, port, startedAt });
            return port;
        } catch (error) {
            if (pid > 0) {
                await this.stopRemoteProcess(connection, platform, pid);
            }
            throw error;
        }
    }

    protected async launchDetachedPosix(
        connection: RemoteConnection,
        remotePath: string,
        nodeExecutable: string,
        mainJsFile: string,
        args: string[],
        logFile: string,
        signal?: AbortSignal
    ): Promise<number> {
        const argumentText = args.map(arg => ` ${posixQuote(arg)}`).join('');
        // Truncate the shared log before launching so a stale listening line from an earlier run
        // can never be mistaken for this backend's port.
        // Keep the frontend connection alive across an SSH outage so a reconnected socket can
        // negotiate the same channel instead of forcing a full page reload.
        const inner = `: > ${posixQuote(logFile)}; cd ${posixQuote(remotePath)} || exit 1; export FRONTEND_CONNECTION_TIMEOUT=${REMOTE_FRONTEND_CONNECTION_TIMEOUT_MS}; nohup ${posixQuote(nodeExecutable)} ${posixQuote(mainJsFile)}${argumentText} >> ${posixQuote(logFile)} 2>&1 < /dev/null & echo $!`;
        const command = `sh -c ${posixQuote(inner)}`;
        const result = await this.execRemoteCommand(connection, command, undefined, signal);
        signal?.throwIfAborted();
        const pid = parseProcessId(result.stdout);
        if (pid <= 0) {
            throw new Error('Could not start remote application: ' + (result.stderr || result.stdout || 'missing process id').trim());
        }
        return pid;
    }

    protected async launchDetachedWindows(
        connection: RemoteConnection,
        platform: RemotePlatform,
        remotePath: string,
        nodeExecutable: string,
        mainJsFile: string,
        args: string[],
        logFile: string,
        errorLogFile: string,
        signal?: AbortSignal
    ): Promise<number> {
        const argumentList = [mainJsFile, ...args].map(windowsArgument).join(' ');
        const script = [
            `$ErrorActionPreference = 'Stop'`,
            `$env:FRONTEND_CONNECTION_TIMEOUT = '${REMOTE_FRONTEND_CONNECTION_TIMEOUT_MS}'`,
            `$backend = Start-Process -FilePath ${powershellQuote(nodeExecutable)}`
                + ` -ArgumentList ${powershellQuote(argumentList)}`
                + ` -WorkingDirectory ${powershellQuote(remotePath)}`
                + ` -RedirectStandardOutput ${powershellQuote(logFile)}`
                + ` -RedirectStandardError ${powershellQuote(errorLogFile)}`
                + ' -WindowStyle Hidden -PassThru',
            'Write-Output $backend.Id'
        ].join('; ');
        const result = await this.execRemoteCommand(
            connection,
            this.scriptService.exec(platform),
            [script],
            signal
        );
        signal?.throwIfAborted();
        const pid = parseProcessId(result.stdout);
        if (pid <= 0) {
            throw new Error('Could not start remote application: ' + (result.stderr || result.stdout || 'missing process id').trim());
        }
        return pid;
    }

    protected async waitForListeningBackend(
        connection: RemoteConnection,
        platform: RemotePlatform,
        pid: number,
        logFiles: string[],
        signal?: AbortSignal
    ): Promise<number> {
        const deadline = Date.now() + this.backendStartTimeoutMs;
        let tail = '';
        const withTail = (message: string): Error => new Error(
            tail ? `${message}\nLast remote backend log output:\n${tail}` : message
        );
        const refreshTail = async (activeSignal?: AbortSignal): Promise<void> => {
            const logs = await this.readBackendLogs(connection, platform, logFiles, activeSignal);
            const trimmed = truncateLogTail(logs);
            if (trimmed) {
                tail = trimmed;
            }
        };
        try {
            for (;;) {
                signal?.throwIfAborted();
                const logs = await this.readBackendLogs(connection, platform, logFiles, signal);
                signal?.throwIfAborted();
                const trimmed = truncateLogTail(logs);
                if (trimmed) {
                    tail = trimmed;
                }
                const match = BACKEND_LISTENING_PATTERN.exec(logs);
                if (match) {
                    return Number(match[1]);
                }
                const alive = await this.isRemoteProcessAlive(connection, platform, pid, signal);
                signal?.throwIfAborted();
                if (!alive) {
                    await refreshTail().catch(() => undefined);
                    throw withTail(`Remote application exited before it reported a listening port (pid ${pid})`);
                }
                if (Date.now() >= deadline) {
                    throw withTail(
                        `Timed out waiting for the remote application to listen on a port after ${this.backendStartTimeoutMs} ms`
                    );
                }
                await this.waitForPoll(this.backendPollIntervalMs, signal);
            }
        } catch (error) {
            if (signal?.aborted) {
                await refreshTail().catch(() => undefined);
                throw withTail(abortReason(signal).message);
            }
            if (error instanceof Error && error.message.includes('Last remote backend log output:')) {
                throw error;
            }
            throw withTail(error instanceof Error ? error.message : String(error));
        }
    }

    protected async readBackendLogs(
        connection: RemoteConnection,
        platform: RemotePlatform,
        logFiles: string[],
        signal?: AbortSignal
    ): Promise<string> {
        const contents: string[] = [];
        for (const logFile of logFiles) {
            try {
                const result = platform.os === OS.Type.Windows
                    ? await this.execRemoteCommand(
                        connection,
                        this.scriptService.exec(platform),
                        [`if (Test-Path ${powershellQuote(logFile)}) { Get-Content -Raw ${powershellQuote(logFile)} }`],
                        signal
                    )
                    : await this.execRemoteCommand(
                        connection,
                        'sh -c',
                        [`cat ${posixQuote(logFile)}`],
                        signal
                    );
                if (result.stdout) {
                    contents.push(result.stdout);
                }
            } catch (error) {
                if (signal?.aborted) {
                    throw error;
                }
                // A missing log file before the first log line appears is expected.
            }
        }
        return contents.join('\n');
    }

    protected async isRemoteProcessAlive(
        connection: RemoteConnection,
        platform: RemotePlatform,
        pid: number,
        signal?: AbortSignal
    ): Promise<boolean> {
        if (platform.os === OS.Type.Windows) {
            const result = await this.execRemoteCommand(
                connection,
                this.scriptService.exec(platform),
                [`if (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { 'alive' } else { 'dead' }`],
                signal
            );
            return result.stdout.trim().toLowerCase() === 'alive';
        }
        const result = await this.execRemoteCommand(connection, 'sh -c', [`kill -0 ${pid}`], signal);
        return !result.stderr;
    }

    protected async writeBackendState(
        connection: RemoteConnection,
        platform: RemotePlatform,
        stateFile: string,
        state: { pid: number; port: number; startedAt: number }
    ): Promise<void> {
        const json = JSON.stringify(state);
        try {
            if (platform.os === OS.Type.Windows) {
                await this.execRemoteCommand(
                    connection,
                    this.scriptService.exec(platform),
                    [`Set-Content -Path ${powershellQuote(stateFile)} -Value ${powershellQuote(json)} -NoNewline`]
                );
            } else {
                await this.execRemoteCommand(
                    connection,
                    'sh -c',
                    [`printf '%s' ${posixQuote(json)} > ${posixQuote(stateFile)}`]
                );
            }
        } catch {
            // Recording backend metadata is best effort and must not fail startup.
        }
    }

    protected async stopRemoteProcess(
        connection: RemoteConnection,
        platform: RemotePlatform,
        pid: number
    ): Promise<void> {
        try {
            if (platform.os === OS.Type.Windows) {
                await this.execRemoteCommand(
                    connection,
                    this.scriptService.exec(platform),
                    [`Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`]
                );
            } else {
                await this.execRemoteCommand(connection, 'sh -c', [`kill ${pid} > /dev/null 2>&1 || true`]);
            }
        } catch {
            // Best-effort cleanup of a failed start.
        }
    }

    protected async execRemoteCommand(
        connection: RemoteConnection,
        command: string,
        args: string[] | undefined,
        signal?: AbortSignal
    ): Promise<RemoteExecResult> {
        signal?.throwIfAborted();
        const options: RemoteExecOptions & { signal?: AbortSignal } = { signal };
        return connection.exec(command, args, options);
    }

    protected waitForPoll(delayMs: number, signal?: AbortSignal): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            if (signal?.aborted) {
                reject(abortReason(signal));
                return;
            }
            if (!signal) {
                setTimeout(resolve, delayMs);
                return;
            }
            const activeSignal = signal;
            const onAbort = () => {
                clearTimeout(timer);
                reject(abortReason(activeSignal));
            };
            const timer = setTimeout(() => {
                activeSignal.removeEventListener('abort', onAbort);
                resolve();
            }, delayMs);
            activeSignal.addEventListener('abort', onAbort, { once: true });
        });
    }

    protected async cleanupRemote(
        connection: RemoteConnection,
        platform: RemotePlatform,
        params: ArkRemoteCleanupParams
    ): Promise<void> {
        const {
            signal,
            homeDirectory,
            ideRoot,
            nodeRoot,
            stagingRoot,
            currentVersion,
            currentNodeDirectory,
            appName
        } = params;
        const hostOs = getRemoteHostOS(platform);
        signal?.throwIfAborted();

        const processResult = await this.executeScriptRemote(
            connection,
            platform,
            buildListProcessesScript(hostOs),
            signal
        );
        const processLines = processResult.stdout
            .split(/\r?\n/)
            .map(line => line.trim())
            .filter(line => line.length > 0);
        if (processResult.stderr || processLines.length === 0) {
            return;
        }
        const containsProcess = (marker: string): boolean => {
            if (hostOs === 'windows') {
                const lowerMarker = marker.toLowerCase();
                return processLines.some(line => line.toLowerCase().includes(lowerMarker));
            }
            return processLines.some(line => line.includes(marker));
        };
        const join = (...segments: string[]) => this.scriptService.joinPath(platform, ...segments);
        const listDirectoryNames = async (directory: string): Promise<string[]> => {
            signal?.throwIfAborted();
            const result = await this.executeScriptRemote(
                connection,
                platform,
                buildListDirectoryNamesScript(hostOs, directory),
                signal
            );
            signal?.throwIfAborted();
            if (result.stderr) {
                return [];
            }
            return result.stdout
                .split(/\r?\n/)
                .map(line => line.trim())
                .filter(line => line.length > 0);
        };
        const removeBestEffort = async (directory: string): Promise<void> => {
            signal?.throwIfAborted();
            try {
                await this.removeRemoteDirectory(connection, platform, directory, signal);
            } catch (error) {
                if (signal?.aborted) {
                    throw error;
                }
                // Individual cleanup failures must not stop the remaining removals.
            }
        };

        signal?.throwIfAborted();
        const ideDirectoryNames = (await listDirectoryNames(ideRoot)).filter(isRemoteIdeVersionName);
        const activeIdeVersions = ideDirectoryNames.filter(name => (
            containsProcess(join(ideRoot, name, 'lib', 'backend', 'main.js'))
        ));
        const idePlan = planRemoteIdeCleanup({
            currentVersion,
            directoryNames: ideDirectoryNames,
            activeVersions: activeIdeVersions
        });
        for (const name of idePlan.remove) {
            await removeBestEffort(join(ideRoot, name));
        }

        signal?.throwIfAborted();
        const nodeDirectoryNames = (await listDirectoryNames(nodeRoot)).filter(isRemoteNodeDirectoryName);
        const activeNodeDirectories = nodeDirectoryNames.filter(name => (
            containsProcess(join(nodeRoot, name))
        ));
        const nodePlan = planRemoteNodeCleanup({
            currentDirectoryName: currentNodeDirectory,
            directoryNames: nodeDirectoryNames,
            activeDirectoryNames: activeNodeDirectories
        });
        for (const name of nodePlan.remove) {
            await removeBestEffort(join(nodeRoot, name));
        }

        signal?.throwIfAborted();
        const legacyResult = await this.executeScriptRemote(
            connection,
            platform,
            buildListLegacyRemoteDirectoriesScript(hostOs, homeDirectory, appName),
            signal
        );
        signal?.throwIfAborted();
        const legacyNames = legacyResult.stderr
            ? []
            : legacyResult.stdout
                .split(/\r?\n/)
                .map(line => line.trim())
                .filter(line => line.length > 0 && isLegacyRemoteAppDirectoryName(line, appName));
        for (const name of legacyNames) {
            signal?.throwIfAborted();
            if (!containsProcess(join(homeDirectory, name, 'lib', 'backend', 'main.js'))) {
                await removeBestEffort(join(homeDirectory, name));
            }
        }

        signal?.throwIfAborted();
        const stagingDirectoryNames = await listDirectoryNames(stagingRoot);
        const staleStagingNames = planRemoteStagingCleanup({
            directoryNames: stagingDirectoryNames,
            now: Date.now()
        });
        for (const name of staleStagingNames) {
            await removeBestEffort(join(stagingRoot, name));
        }
    }

    protected async removeRemoteDirectory(
        connection: RemoteConnection,
        platform: RemotePlatform,
        directory: string,
        signal?: AbortSignal
    ): Promise<void> {
        signal?.throwIfAborted();
        const result: RemoteExecResult = await this.executeScriptRemote(
            connection,
            platform,
            buildRemoveDirectoryScript(getRemoteHostOS(platform), directory),
            signal
        );
        if (result.stderr) {
            throw new Error('Failed to remove remote directory: ' + result.stderr);
        }
    }
}
