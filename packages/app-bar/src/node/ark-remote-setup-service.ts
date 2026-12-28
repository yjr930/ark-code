import { OS } from '@theia/core';
import type { ProgressUpdate } from '@theia/core/lib/common/message-service-protocol';
import type { RemotePlatform } from '@theia/core/lib/node/remote/remote-cli-contribution';
import { injectable } from '@theia/core/shared/inversify';
import type { RemoteConnection, RemoteExecResult } from '@theia/remote/lib/electron-node/remote-types';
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
