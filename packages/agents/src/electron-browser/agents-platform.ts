import type { FileRevealService } from '@arkcode/app-bar/lib/browser/file-reveal-service';
import type { NavigationHistoryService } from '@arkcode/app-bar/lib/browser/navigation-history-service';
import type { ApplicationShell } from '@theia/core/lib/browser';
import { open, OpenerService } from '@theia/core/lib/browser';
import type { WidgetOpenerOptions } from '@theia/core/lib/browser';
import type { ClipboardService } from '@theia/core/lib/browser/clipboard-service';
import type { StorageService } from '@theia/core/lib/browser/storage-service';
import type { ThemeService } from '@theia/core/lib/browser/theming';
import { URI } from '@theia/core/lib/common';
import { Path } from '@theia/core/lib/common/path';
import type { WorkspaceService } from '@theia/workspace/lib/browser';
import type { AgentsService as AgentsServiceContract, AgentsState } from '../common/agents-api';
import { setPendingReferenceHighlight } from '../ui/conversation/reference-highlight';
import type { AgentsFileLink, AgentsFileRevealTarget, AgentsSessionOpenOptions, AgentsUiPlatform } from '../ui/platform';

/**
 * Injection token of the agents host proxy.
 *
 * The frontend module binds this token to a `WebSocketConnectionProvider.createProxy` result for
 * `agentsServicePath`, using `AgentsConnection` as the pushed-frame client, so the shell receives
 * the RPC proxy of the host instead of a local implementation.
 * The type alias of the same name keeps `@inject(AgentsService) service: AgentsService` readable.
 */
export const AgentsService = Symbol('AgentsService');

export type AgentsService = AgentsServiceContract;

/** A UNC file URI stores the server name in its authority, outside the path. */
export function rendererWorkspacePath(resource: URI): string {
    const path = resource.authority ? new Path(`//${resource.authority}${resource.path}`) : resource.path;
    return path.fsPath();
}

/** Theia initializes one directory per renderer. Only this directory can bind the shared host proxy. */
export async function selectRendererWorkspace(
    service: AgentsService, workspaceService: WorkspaceService, signal?: AbortSignal
): Promise<AgentsState> {
    await workspaceService.ready;
    signal?.throwIfAborted();
    const directory = workspaceService.workspace;
    if (!directory?.isDirectory) {
        throw new Error('Open a workspace directory to use Agent and Terminal.');
    }
    const state = await service.selectWorkspace(rendererWorkspacePath(directory.resource));
    if (!state.runtime.workspace) {
        throw new Error('The agent service could not bind the workspace directory.');
    }
    return state;
}

/** Storage key prefix of the agents interface; drafts and folded sections live under it. */
export const AGENTS_STORAGE_PREFIX = 'arkcode.agents.';

/**
 * Build a file URI from a host path.
 * Windows separators become slashes, the path is percent-encoded, and the leading slash is
 * normalised so that both `D:\dir` and `/dir` produce `file:///...`.
 */
export function toFileUri(path: string): URI {
    const normalized = path.replace(/\\/g, '/').replace(/^\/+/, '');
    const encoded = encodeURI(normalized).replace(/#/g, '%23').replace(/\?/g, '%3F');
    return new URI(`file:///${encoded}`);
}

function storageKey(key: string): string | undefined {
    const fullKey = key.startsWith(AGENTS_STORAGE_PREFIX) ? key : AGENTS_STORAGE_PREFIX + key;
    // Keep the terminal selection scoped to the bound path.
    return fullKey === `${AGENTS_STORAGE_PREFIX}terminal.active` ? undefined : fullKey;
}

/** Theia's WorkspaceStorageService already prefixes these keys with the directory URI. */
export function agentsStorageAdapter(storageService: StorageService): AgentsUiPlatform['storage'] {
    return {
        async get<T>(key: string): Promise<T | undefined> {
            const scoped = storageKey(key);
            return scoped ? storageService.getData<T>(scoped) : undefined;
        },
        async set<T>(key: string, value: T): Promise<void> {
            const scoped = storageKey(key);
            if (scoped) {
                await storageService.setData(scoped, value);
            }
        }
    };
}

/** Host capabilities the desktop shell hands to the shared interface layer. */
export interface AgentsPlatformServices {
    service: AgentsService;
    openerService: OpenerService;
    storageService: StorageService;
    clipboardService: ClipboardService;
    themeService: ThemeService;
    /**
     * Switches the open session inside the shell. The shell owns the selection, so a session
     * link does not navigate away or reload the page.
     */
    openSession(sessionId: string, options?: AgentsSessionOpenOptions, workspaceId?: string): void | Promise<void>;
    openProviderSettings(): void;
    /**
     * Makes the workbench shell visible again after a file click. A full-area app hides that shell,
     * so the editor tab of the opened file would stay behind the agents view.
     */
    showEditor?(): void;
    /** Unified navigation history of the desktop shell. */
    navigationHistory?: NavigationHistoryService;
    /** Shell that owns the open editors; used to find the widget that reveals a file target. */
    applicationShell?: ApplicationShell;
    /** Registry of widgets that reveal a range, block or quote inside an open file. */
    fileReveal?: FileRevealService;
}

/** Desktop implementation of the platform interface used by `src/ui`. */
export class AgentsPlatform implements AgentsUiPlatform {
    readonly storage: AgentsUiPlatform['storage'];

    constructor(protected readonly services: AgentsPlatformServices) {
        this.storage = agentsStorageAdapter(services.storageService);
    }

    /**
     * Open a file or directory with the Theia opener; directories use the same file URI.
     * The editor lands in the workbench shell, which this app hides, so the order is reveal the
     * tab, switch to the editor app, then activate the widget on the visible layout. A rejected
     * reveal keeps the agents view and its error banner, because the switch runs after it resolved.
     */
    async openFile(path: string, target?: AgentsFileRevealTarget): Promise<void> {
        const uri = toFileUri(path);
        const showEditor = this.services.showEditor;
        // Without the desktop shell the app area stays current, so keep the plain open.
        if (!showEditor) {
            await open(this.services.openerService, uri);
            await this.revealFileTarget(target);
            return;
        }
        // The editor area is hidden while the agents app is current; activating there makes the
        // shell wait for its focus timeout (2250 ms) before the switch can run. Reveal the tab,
        // show the editor app, then activate on the visible layout so focus lands in the editor.
        const reveal: WidgetOpenerOptions = { mode: 'reveal' };
        await open(this.services.openerService, uri, reveal);
        const navigationHistory = this.services.navigationHistory;
        if (navigationHistory) {
            // Record the exact Agent state that back returns to, and let the Editor switch below
            // record the single Editor entry with the opened file URI instead of a duplicate.
            navigationHistory.refreshCurrentEntryState();
            navigationHistory.runWithoutRecording(showEditor);
            navigationHistory.push({
                appId: 'editor',
                state: { fileUri: uri.toString(), path }
            });
        } else {
            showEditor();
        }
        await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));
        const activate: WidgetOpenerOptions = { mode: 'activate' };
        await open(this.services.openerService, uri, activate);
        if (navigationHistory) {
            // The activation can settle the editor cursor and scroll after the entry was pushed; fill the
            // current Editor entry with the complete captured state.
            navigationHistory.refreshCurrentEntryState();
        }
        await this.revealFileTarget(target);
    }

    /** Reveal a range, block or quote inside the active editor; missing services skip silently. */
    protected async revealFileTarget(target: AgentsFileRevealTarget | undefined): Promise<void> {
        if (!target) {
            return;
        }
        const applicationShell = this.services.applicationShell;
        const fileReveal = this.services.fileReveal;
        if (!applicationShell || !fileReveal) {
            return;
        }
        try {
            const widget = applicationShell.getCurrentWidget('main');
            if (widget) {
                await fileReveal.reveal(widget, target);
            }
        } catch {
            // Reveal is best effort; the opened file stays active when a handler rejects.
        }
    }

    async openSession(sessionId: string, options?: AgentsSessionOpenOptions, workspaceId?: string): Promise<void> {
        if (options?.highlight) {
            setPendingReferenceHighlight(sessionId, {
                ...(options.message ? { messageId: options.message } : {}),
                quote: options.highlight
            });
        }
        await this.services.openSession(sessionId, options, workspaceId);
    }

    openProviderSettings(): void {
        this.services.openProviderSettings();
    }

    async copyText(text: string): Promise<void> {
        await this.services.clipboardService.writeText(text);
    }

    resolveFileLinks(paths: string[], basePath?: string): Promise<{ links: AgentsFileLink[] }> {
        return this.services.service.resolveFileLinks(paths, basePath);
    }

    getTheme(): 'light' | 'dark' {
        return this.services.themeService.getCurrentTheme().type === 'dark' ? 'dark' : 'light';
    }
}
