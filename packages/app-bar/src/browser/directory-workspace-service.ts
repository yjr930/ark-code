import { environment, Event, generateUuid, Path } from '@theia/core';
import { StopReason } from '@theia/core/lib/common/frontend-application-state';
import { timeoutReject, waitForEvent } from '@theia/core/lib/common/promise-util';
import URI from '@theia/core/lib/common/uri';
import { DEFAULT_WINDOW_HASH } from '@theia/core/lib/common/window';
import { inject, injectable, interfaces, optional } from '@theia/core/shared/inversify';
import { FileStat } from '@theia/filesystem/lib/common/files';
import { RemoteStatusService } from '@theia/remote/lib/electron-common/remote-status-service';
import { WorkspaceStorageService } from '@theia/workspace/lib/browser/workspace-storage-service';
import { WorkspaceInput, WorkspaceOpenHandlerContribution, WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { UntitledWorkspaceService } from '@theia/workspace/lib/common';
import { bindDirectoryWorkspacePolicy } from '../common/directory-workspace-policy';
import type { WorkspacePages } from '../common/workspace-pages';

interface RemoteSession {
    directories: string[];
    active?: string;
}

function directoryUri(uri: URI): URI {
    const normalized = uri.withoutQuery().withoutFragment().normalizePath();
    return normalized.path.base || normalized.parent.path.isRoot ? normalized : normalized.parent;
}

function remoteDirectory(value: unknown): string | undefined {
    if (typeof value !== 'string' || !value.startsWith('file://')) {
        return undefined;
    }
    try {
        const uri = directoryUri(new URI(value));
        const path = uri.authority ? `//${uri.authority}${uri.path}` : uri.path.toString();
        if (uri.path.isAbsolute && uri.toString() === value && !path.includes('\0')
            && !/[\\/@?#]/.test(uri.authority) && URI.fromFilePath(path).toString() === value) {
            return value;
        }
    } catch {
        // Discard malformed entries independently so other directories remain available.
    }
}

function remoteSession(value: unknown): RemoteSession {
    if (!value || typeof value !== 'object' || !('directories' in value) || !Array.isArray(value.directories)) {
        return { directories: [] };
    }
    const directories = new Set<string>();
    for (const entry of value.directories) {
        const directory = remoteDirectory(entry);
        if (directory) {
            directories.add(directory);
        }
    }
    const active = 'active' in value && typeof value.active === 'string' && directories.has(value.active) ? value.active : undefined;
    return { directories: [...directories], active };
}

function rejectWorkspaceEdit(): Promise<never> {
    return Promise.reject(new Error('An Ark Code workspace is a directory. Open another directory to switch workspaces.'));
}

@injectable()
class DisabledUntitledWorkspaceService extends UntitledWorkspaceService {
    override getUntitledWorkspaceUri(): Promise<URI> {
        return rejectWorkspaceEdit();
    }
}

@injectable()
export class DirectoryWorkspaceService extends WorkspaceService {
    @inject(RemoteStatusService) @optional()
    protected readonly remoteStatusService?: RemoteStatusService;

    private remote?: { scope: string; storageKey?: string; session: RemoteSession };

    public get remoteScope(): string | undefined {
        return this.remote?.scope;
    }

    public get remoteDirectories(): string[] | undefined {
        return this.remote?.session.directories.slice();
    }

    public saveRemoteSession(directories: string[], active?: string): void {
        if (!this.remote) {
            return;
        }
        const session = remoteSession({ directories, active: active ?? this.remote.session.active });
        this.remote.session = session;
        if (this.remote.storageKey) {
            try {
                window.localStorage.setItem(this.remote.storageKey, JSON.stringify(session));
            } catch (error) {
                void this.logger.warn('Could not save the remote workspace session.', error);
            }
        }
    }

    private async resolveRemoteScope(port: number): Promise<string | undefined> {
        if (!this.remoteStatusService || !Number.isInteger(port) || port < 1 || port > 65535) {
            return undefined;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            // The forwarded port identifies the live connection only. A reconnect can allocate a different port.
            const [status, homeUri] = await Promise.race([
                Promise.all([this.remoteStatusService.getStatus(port), this.envVariableServer.getHomeDirUri()]),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error('Remote workspace identity timed out.')), 5000);
                })
            ]);
            const home = remoteDirectory(homeUri);
            if (status.alive === true && typeof status.type === 'string' && status.type.trim()
                && typeof status.name === 'string' && status.name.trim() && home) {
                return `remote:${JSON.stringify([status.type, status.name, home])}`;
            }
        } catch (error) {
            void this.logger.warn('Could not identify the remote workspace session.', error);
        } finally {
            clearTimeout(timer);
        }
    }

    private async initRemoteSession(params: URLSearchParams, empty: boolean): Promise<void> {
        const scope = await this.resolveRemoteScope(Number(params.get('port')));
        if (!scope) {
            this.remote = { scope: `remote:ephemeral:${generateUuid()}`, session: { directories: [] } };
            return;
        }
        const storageKey = `arkcode.workspaceSession:${scope}`;
        this.remote = { scope, storageKey, session: { directories: [] } };
        if (!empty) {
            try {
                this.remote.session = remoteSession(JSON.parse(window.localStorage.getItem(storageKey) ?? 'null'));
            } catch (error) {
                void this.logger.warn('Could not read the remote workspace session.', error);
            }
        }
    }

    // Resolve exactly the requested directory. Theia otherwise retries an unrelated local recent on failure.
    protected override async doInit(): Promise<void> {
        let directory: FileStat | undefined;
        try {
            const target = await this.getDefaultWorkspaceUri();
            if (target) {
                const uri = new URI(target);
                if (uri.scheme !== 'file') {
                    await Promise.race([
                        this.openWorkspace(uri),
                        timeoutReject(120000, 'Remote workspace connection timed out.')
                    ]);
                    // The remote handler owns the reload and the recent connection URI.
                    await this.updateWorkspace();
                    this._ready.resolve();
                    return;
                }
                directory = await this.resolveDirectory(uri);
            }
        } catch (error) {
            void this.logger.warn('Failed to restore the workspace.', error);
        }
        await this.setWorkspace(directory);
        this.fsPreferences.onPreferenceChanged(event => {
            if (event.preferenceName === 'files.watcherExclude') {
                void this.refreshRootWatchers();
            }
        });
        this._ready.resolve();
    }

    protected override async doGetDefaultWorkspaceUri(): Promise<string | undefined> {
        const hash = window.location.hash.slice(1);
        if (this.isRemoteSession()) {
            const params = new URLSearchParams(window.location.search);
            // SSH login may supply !empty. Only an explicit last-page close also carries the reload marker.
            const empty = hash === DEFAULT_WINDOW_HASH && params.get('arkcodeReload') === '1';
            if (!this.remote) {
                await this.initRemoteSession(params, empty);
            }
            if (!hash || hash === DEFAULT_WINDOW_HASH) {
                return empty ? undefined : this.remote?.session.active;
            }
        } else if (!hash) {
            return this.server.getMostRecentlyUsedWorkspace();
        }
        if (hash === DEFAULT_WINDOW_HASH) {
            return undefined;
        }
        const path = new Path(decodeURI(hash));
        return path.isAbsolute ? URI.fromFilePath(path.toString()).toString() : undefined;
    }

    /**
     * Keeps the recent workspace when the window has no workspace.
     *
     * The base implementation writes an empty string as the most recently used workspace, so opening an empty
     * window would remove the workspace that its reload restores. The previous value is written back and the empty
     * entry is dropped. The fragment is set to the empty window hash so a reload of the empty window stays empty.
     */
    protected override async setWorkspace(workspaceStat: FileStat | undefined): Promise<void> {
        if (workspaceStat || this.isRemoteSession()) {
            return super.setWorkspace(workspaceStat);
        }
        let previous: string | undefined;
        try {
            previous = await this.server.getMostRecentlyUsedWorkspace();
        } catch (error) {
            console.warn('Could not read the recent workspace.', error);
        }
        await super.setWorkspace(workspaceStat);
        this.setURLFragment(DEFAULT_WINDOW_HASH);
        if (previous) {
            try {
                await this.server.setMostRecentlyUsedWorkspace(previous);
                await this.removeRecentWorkspace('');
            } catch (error) {
                console.warn('Could not keep the recent workspace.', error);
            }
        }
    }

    private async resolveDirectory(uri: URI): Promise<FileStat | undefined> {
        const resource = directoryUri(uri);
        if (!resource.path.isAbsolute) {
            return undefined;
        }
        try {
            // The built-in provider registers itself. Early activation would wait for plugins
            // whose startup in turn depends on workspace readiness.
            if (resource.scheme === 'file' && !this.fileService.hasProvider('file')) {
                await waitForEvent(Event.filter(this.fileService.onDidChangeFileSystemProviderRegistrations,
                    event => event.added && event.scheme === 'file'), 30000);
            }
            // Only stat the directory. FileService.resolve also lists every child of each recent directory.
            const provider = await this.fileService.activateProvider(resource.scheme);
            const stat = FileStat.fromStat(resource, await provider.stat(resource));
            return stat.isDirectory ? stat : undefined;
        } catch {
            return undefined;
        }
    }

    private async remoteHandler(uri: URI): Promise<WorkspaceOpenHandlerContribution | undefined> {
        // @theia/remote maps local recent entries to its 'localfile' filesystem in remote windows.
        if (uri.scheme === 'localfile' && !await this.resolveDirectory(uri)) {
            return undefined;
        }
        for (const handler of this.openHandlerContribution.getContributions()) {
            if (await handler.canHandle(uri)) {
                return handler;
            }
        }
    }

    override async recentWorkspaces(): Promise<string[]> {
        const entries = await super.recentWorkspaces();
        const checks = await Promise.allSettled(entries.map(async entry => {
            if (!entry) {
                return undefined;
            }
            const uri = new URI(entry);
            return uri.scheme === 'file' ? this.resolveDirectory(uri) : this.remoteHandler(uri);
        }));
        return entries.filter((_, index) => {
            const check = checks[index];
            return check.status === 'fulfilled' && !!check.value;
        });
    }

    public get workspacePages(): WorkspacePages | undefined {
        return environment.electron.is() ? window.arkWorkspacePages : undefined;
    }

    public markWorkspaceActive(): void {
        if (this.workspace?.isDirectory) {
            this.setMostRecentlyUsedWorkspace();
        }
    }

    override open(uri: URI, options?: WorkspaceInput): void {
        void this.openWorkspace(uri, options).catch(error => this.logger.warn('Failed to open the workspace.', error));
    }

    override async openWorkspace(uri: URI, options?: WorkspaceInput): Promise<void> {
        if (uri.scheme !== 'file') {
            const handler = await this.remoteHandler(uri);
            if (!handler) {
                throw new Error(`Cannot open remote workspace: ${uri.toString()}`);
            }
            if (uri.scheme === 'localfile' && options?.preserveWindow === undefined) {
                options = { ...options, preserveWindow: true };
            }
            return handler.openWorkspace(uri, options);
        }
        await this.roots;
        const directory = await this.requireDirectory(uri);
        if (options?.preserveWindow === false) {
            this.openNewWindow(this.getWorkspacePath(directory.resource), options);
            return;
        }
        const pages = this.workspacePages;
        if (pages) {
            const opened = await pages.open(directory.resource.toString());
            if (opened === false && this.isRemoteSession()) {
                throw new Error(`Could not open remote workspace ${directory.resource.toString(true)}. Check the connection and try again.`);
            }
        } else if (environment.electron.is() || await this.windowService.isSafeToShutDown(StopReason.Reload)) {
            // Electron checks shutdown vetoes before loading the URL.
            this.reloadInPlace(this.getWorkspacePath(directory.resource));
        }
    }

    public async closeAndSwitch(next?: URI): Promise<boolean> {
        const workspacePath = next ? this.getWorkspacePath((await this.requireDirectory(next)).resource) : DEFAULT_WINDOW_HASH;
        if (!await this.windowService.isSafeToShutDown(StopReason.Reload)) {
            return false;
        }
        this.reloadInPlace(workspacePath);
        return true;
    }

    private async requireDirectory(uri: URI): Promise<FileStat> {
        const directory = await this.resolveDirectory(uri);
        if (!directory) {
            throw new Error(`Expected an existing workspace directory: ${uri.toString()}`);
        }
        return directory;
    }

    private reloadInPlace(workspacePath: string): void {
        if (environment.electron.is()) {
            // Change the query so Chromium loads a new document even when only the workspace fragment differs.
            const search = Object.fromEntries(Array.from(new URLSearchParams(window.location.search),
                ([key, value]) => [encodeURIComponent(key), encodeURIComponent(value)]));
            search.arkcodeReload = search.arkcodeReload === '1' ? '0' : '1';
            this.saveWorkspaceTransitionColors();
            this.windowService.reload({ hash: encodeURI(workspacePath), search });
        } else {
            // Browser WindowService.reload ignores hash options.
            this.reloadWindow(workspacePath);
        }
    }

    private saveWorkspaceTransitionColors(): void {
        try {
            const body = window.document?.body;
            if (!body) {
                return;
            }
            const style = window.getComputedStyle(body);
            window.sessionStorage.setItem('arkcode.workspaceTransition.colors', JSON.stringify({
                background: style.getPropertyValue('--theia-editor-background').trim(),
                foreground: style.getPropertyValue('--theia-foreground').trim(),
                titleBar: style.getPropertyValue('--theia-titleBar-activeBackground').trim(),
                rail: style.getPropertyValue('--theia-activityBar-background').trim(),
                border: style.getPropertyValue('--theia-widget-border').trim()
            }));
        } catch {
            // The preload can use its default colors if styles or session storage are unavailable.
        }
    }

    override save(): Promise<void> {
        return rejectWorkspaceEdit();
    }

    override getUntitledWorkspace(): Promise<URI> {
        return rejectWorkspaceEdit();
    }

    override addRoot(): Promise<void> {
        return rejectWorkspaceEdit();
    }

    override removeRoots(): Promise<void> {
        return rejectWorkspaceEdit();
    }

    override spliceRoots(): Promise<URI[]> {
        return rejectWorkspaceEdit();
    }
}

@injectable()
class DirectoryWorkspaceStorageService extends WorkspaceStorageService {
    protected override getPrefix(workspaceStat: FileStat | undefined): string {
        const prefix = super.getPrefix(workspaceStat);
        const scope = (this.workspaceService as DirectoryWorkspaceService).remoteScope;
        return scope ? `${scope}:${prefix}` : prefix;
    }
}

export function bindDirectoryWorkspace(bind: interfaces.Bind, rebind: interfaces.Rebind): void {
    bind(DirectoryWorkspaceService).toSelf().inSingletonScope();
    rebind(WorkspaceService).toService(DirectoryWorkspaceService);
    rebind(WorkspaceStorageService).to(DirectoryWorkspaceStorageService).inSingletonScope();
    bindDirectoryWorkspacePolicy(rebind);
    rebind(UntitledWorkspaceService).to(DisabledUntitledWorkspaceService).inSingletonScope();
}
