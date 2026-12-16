import { environment, Event, Path } from '@theia/core';
import { StopReason } from '@theia/core/lib/common/frontend-application-state';
import { timeoutReject, waitForEvent } from '@theia/core/lib/common/promise-util';
import URI from '@theia/core/lib/common/uri';
import { DEFAULT_WINDOW_HASH } from '@theia/core/lib/common/window';
import { injectable, interfaces } from '@theia/core/shared/inversify';
import { FileStat } from '@theia/filesystem/lib/common/files';
import { WorkspaceInput, WorkspaceOpenHandlerContribution, WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { UntitledWorkspaceService } from '@theia/workspace/lib/common';
import { bindDirectoryWorkspacePolicy } from '../common/directory-workspace-policy';
import type { WorkspacePages } from '../common/workspace-pages';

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
        if (!hash) {
            // The workspace server stores local history even when the filesystem is remote.
            return this.isRemoteSession() ? undefined : this.server.getMostRecentlyUsedWorkspace();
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
        const normalized = uri.withoutQuery().withoutFragment().normalizePath();
        // Directory URIs also key workspace storage. Treat a trailing slash consistently.
        const resource = normalized.path.base || normalized.parent.path.isRoot ? normalized : normalized.parent;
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
        const pages = environment.electron.is() ? window.arkWorkspacePages : undefined;
        return pages && !this.isRemoteSession() ? pages : undefined;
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
            await pages.open(directory.resource.toString());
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

export function bindDirectoryWorkspace(bind: interfaces.Bind, rebind: interfaces.Rebind): void {
    bind(DirectoryWorkspaceService).toSelf().inSingletonScope();
    rebind(WorkspaceService).toService(DirectoryWorkspaceService);
    bindDirectoryWorkspacePolicy(rebind);
    rebind(UntitledWorkspaceService).to(DisabledUntitledWorkspaceService).inSingletonScope();
}
