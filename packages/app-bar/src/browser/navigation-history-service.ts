import { ContributionProvider, DisposableCollection, Emitter, MessageService } from '@theia/core';
import { open, OpenerService } from '@theia/core/lib/browser';
import type { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { URI } from '@theia/core/lib/common';
import { inject, injectable, named } from '@theia/core/shared/inversify';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import {
    NavigationHistoryEntry,
    NavigationHistoryStack
} from '../common/navigation-history-stack';
import { AppContribution } from './app-bar-contribution';
import { AppBarService } from './app-bar-service';

export const NAVIGATION_HISTORY_MAX_DEPTH = 50;

/** Editor state recorded when a file is opened from another app. */
export interface EditorNavigationState {
    /** `file://` URI of the opened file. */
    fileUri?: string;
    /** Host path of the opened file. */
    path?: string;
}

/**
 * Unified navigation history of the desktop apps.
 *
 * App switches through the app rail record one entry for the target app. File links record one Editor entry
 * with the opened file URI. Back and forward switch the current app and then restore that app's state.
 * Restores run one after another, so rapid back presses each move one entry.
 */
@injectable()
export class NavigationHistoryService implements FrontendApplicationContribution {
    protected readonly stack = new NavigationHistoryStack(NAVIGATION_HISTORY_MAX_DEPTH);
    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange = this.onDidChangeEmitter.event;

    @inject(AppBarService)
    protected readonly appBarService: AppBarService;

    @inject(ContributionProvider) @named(AppContribution)
    protected readonly apps: ContributionProvider<AppContribution>;

    @inject(OpenerService)
    protected readonly openerService: OpenerService;

    @inject(FileService)
    protected readonly fileService: FileService;

    @inject(MessageService)
    protected readonly messageService: MessageService;

    protected readonly toDispose = new DisposableCollection();
    protected restoring = false;
    protected suppressionDepth = 0;
    protected operationQueue: Promise<unknown> = Promise.resolve();

    get entries(): readonly NavigationHistoryEntry[] {
        return this.stack.entries;
    }

    get index(): number {
        return this.stack.index;
    }

    get currentEntry(): NavigationHistoryEntry | undefined {
        return this.stack.current;
    }

    get canGoBack(): boolean {
        return this.stack.canGoBack;
    }

    get canGoForward(): boolean {
        return this.stack.canGoForward;
    }

    get isRestoring(): boolean {
        return this.restoring;
    }

    onStart(): void {
        this.ensureInitialized();
        this.toDispose.push(this.appBarService.onDidChangeCurrentApp(app => this.onCurrentAppChanged(app)));
    }

    onStop(): void {
        this.toDispose.dispose();
    }

    /**
     * Runs a callback without recording the app switch it causes. The file link open uses it around its
     * own Editor switch and records the Editor entry with the file state itself.
     */
    runWithoutRecording<T>(callback: () => T): T {
        this.suppressionDepth += 1;
        try {
            return callback();
        } finally {
            this.suppressionDepth -= 1;
        }
    }

    /** Seeds the history with the current app when the history is still empty. */
    ensureInitialized(): void {
        if (this.stack.current) {
            return;
        }
        const app = this.appBarService.currentApp;
        if (!app) {
            return;
        }
        if (this.stack.initialize({ appId: app.id, state: this.captureState(app) })) {
            this.notify();
        }
    }

    push(entry: NavigationHistoryEntry): boolean {
        if (this.restoring) {
            return false;
        }
        this.ensureInitialized();
        const changed = this.stack.push(entry);
        if (changed) {
            this.notify();
        }
        return changed;
    }

    /** Replaces the state of the current entry while the given app is still current. */
    replaceCurrentState(appId: string, state: unknown): boolean {
        if (this.restoring) {
            return false;
        }
        this.ensureInitialized();
        if (this.appBarService.currentApp?.id !== appId) {
            return false;
        }
        const current = this.stack.current;
        if (!current || current.appId !== appId) {
            return false;
        }
        const changed = this.stack.replace({ appId, state });
        if (changed) {
            this.notify();
        }
        return changed;
    }

    /**
     * Records an editor file visit while the Editor app is current. Restoring and suppression are
     * ignored. Consecutive deduplication is handled by the stack.
     */
    recordEditorFile(state: EditorNavigationState): boolean {
        if (this.restoring || this.suppressionDepth > 0) {
            return false;
        }
        if (this.appBarService.currentApp?.id !== 'editor') {
            return false;
        }
        this.ensureInitialized();
        const entries = this.stack.entries;
        if (entries.length === 1 && entries[0].appId === 'editor' && entries[0].state === undefined) {
            return this.replaceCurrentState('editor', state);
        }
        return this.push({ appId: 'editor', state });
    }

    /** Refreshes the current entry from the current app state, for example before opening a file link. */
    refreshCurrentEntryState(): boolean {
        if (this.restoring) {
            return false;
        }
        this.ensureInitialized();
        const app = this.appBarService.currentApp;
        if (!app) {
            return false;
        }
        return this.replaceCurrentState(app.id, this.captureState(app));
    }

    back(): Promise<boolean> {
        return this.enqueue(() => this.travel(-1));
    }

    forward(): Promise<boolean> {
        return this.enqueue(() => this.travel(1));
    }

    protected enqueue<T>(task: () => Promise<T>): Promise<T> {
        const run = this.operationQueue.then(task, task);
        this.operationQueue = run.then(() => undefined, () => undefined);
        return run;
    }

    protected async travel(delta: -1 | 1): Promise<boolean> {
        this.ensureInitialized();
        if (this.restoring) {
            return false;
        }
        const target = this.stack.peek(delta);
        if (!target) {
            return false;
        }
        const app = this.findApp(target.appId);
        if (!app) {
            return false;
        }
        this.stack.step(delta);
        this.notify();
        this.restoring = true;
        try {
            if (this.appBarService.currentApp !== app) {
                this.appBarService.setCurrentApp(app);
            }
            if (app.restoreNavigationState) {
                await app.restoreNavigationState(target.state);
            } else if (app.id === 'editor') {
                await this.restoreEditorState(target.state);
            }
        } catch (reason) {
            console.warn(`[navigation-history] cannot restore ${target.appId}: ${describeError(reason)}`);
        } finally {
            this.restoring = false;
        }
        return true;
    }

    protected onCurrentAppChanged(app: AppContribution | undefined): void {
        if (!app || this.restoring || this.suppressionDepth > 0) {
            return;
        }
        if (!this.stack.current) {
            this.ensureInitialized();
            return;
        }
        this.push({ appId: app.id, state: this.captureState(app) });
    }

    protected findApp(appId: string): AppContribution | undefined {
        return this.apps.getContributions().find(app => app.id === appId);
    }

    protected captureState(app: AppContribution): unknown {
        if (!app.captureNavigationState) {
            return undefined;
        }
        try {
            return app.captureNavigationState();
        } catch (reason) {
            console.warn(`[navigation-history] cannot capture the state of ${app.id}: ${describeError(reason)}`);
            return undefined;
        }
    }

    /**
     * Restores an Editor history entry. The editor app has no contribution code of its own for this,
     * so the history uses the opener on the file URI. A missing file keeps the Editor current and
     * reports a warning.
     */
    protected async restoreEditorState(state: unknown): Promise<void> {
        const editorState = readEditorNavigationState(state);
        if (!editorState?.fileUri) {
            return;
        }
        let uri: URI;
        try {
            uri = new URI(editorState.fileUri);
        } catch (reason) {
            this.messageService.warn(`Cannot restore the file of the history entry: ${describeError(reason)}`);
            return;
        }
        try {
            const exists = await this.fileService.exists(uri);
            if (!exists) {
                const label = editorState.path || uri.path.fsPath();
                this.messageService.warn(`The file ${label} no longer exists.`);
                return;
            }
            await open(this.openerService, uri, { mode: 'activate' });
        } catch (reason) {
            this.messageService.warn(`Cannot restore ${editorState.path || uri.toString()}: ${describeError(reason)}`);
        }
    }

    protected notify(): void {
        this.onDidChangeEmitter.fire();
    }
}

export function readEditorNavigationState(state: unknown): EditorNavigationState | undefined {
    if (!state || typeof state !== 'object') {
        return undefined;
    }
    const source = state as Record<string, unknown>;
    const result: EditorNavigationState = {};
    if (typeof source.fileUri === 'string' && source.fileUri) {
        result.fileUri = source.fileUri;
    }
    if (typeof source.path === 'string' && source.path) {
        result.path = source.path;
    }
    return result.fileUri || result.path ? result : undefined;
}

function describeError(reason: unknown): string {
    if (reason instanceof Error && reason.message) {
        return reason.message;
    }
    if (typeof reason === 'string' && reason.trim()) {
        return reason.trim();
    }
    return 'unknown error';
}
