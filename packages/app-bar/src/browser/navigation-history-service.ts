import { ContributionProvider, DisposableCollection, Emitter } from '@theia/core';
import type { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { inject, injectable, named } from '@theia/core/shared/inversify';
import {
    NavigationHistoryEntry,
    NavigationHistoryStack
} from '../common/navigation-history-stack';
import { AppContribution } from './app-bar-contribution';
import { AppBarService } from './app-bar-service';

export const NAVIGATION_HISTORY_MAX_DEPTH = 50;

/** Editor state recorded for an Editor history entry. */
export interface EditorNavigationState {
    /** `file://` URI of the opened file. */
    fileUri?: string;
    /** Host path of the opened file. */
    path?: string;
    /** Theia widget id of editor-area widgets without a file resource, such as the settings page. */
    widgetId?: string;
    /** Opaque Theia text editor view state carrying cursor, selection and scroll. */
    viewState?: unknown;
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
     * Records an Editor visit while the Editor app is current. Restoring and suppression are
     * ignored. The `update` mode replaces the current Editor entry when it targets the same file or
     * widget, and falls back to a push when the current entry targets something else. Consecutive
     * deduplication is handled by the stack.
     */
    recordEditorState(state: EditorNavigationState, mode: 'push' | 'update' = 'push'): boolean {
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
        if (mode === 'update') {
            const current = this.stack.current;
            if (current && current.appId === 'editor' && sameEditorTarget(current.state, state)) {
                return this.replaceCurrentState('editor', state);
            }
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

    /**
     * Moves the pointer by the delta and restores the target entry. Entries whose app is missing or
     * whose restore reports failure are removed and the scan continues in the same direction.
     */
    protected async travel(delta: -1 | 1): Promise<boolean> {
        this.ensureInitialized();
        if (this.restoring) {
            return false;
        }
        let moved = false;
        let stackChanged = false;
        this.restoring = true;
        try {
            while (true) {
                const targetIndex = this.stack.index + delta;
                const target = this.stack.peek(delta);
                if (!target) {
                    break;
                }
                const app = this.findApp(target.appId);
                if (!app) {
                    stackChanged = this.stack.removeAt(targetIndex) || stackChanged;
                    continue;
                }
                if (this.appBarService.currentApp !== app) {
                    this.appBarService.setCurrentApp(app);
                }
                const restored = await this.restoreAppState(app, target.state);
                if (!restored) {
                    stackChanged = this.stack.removeAt(targetIndex) || stackChanged;
                    continue;
                }
                this.stack.step(delta);
                moved = true;
                stackChanged = true;
                break;
            }
        } finally {
            this.restoring = false;
        }
        if (moved || stackChanged) {
            this.notify();
        }
        return moved;
    }

    /**
     * Restores the state of one app through its contribution. The result is false when the restore
     * reports failure or throws, and true when the app has no restore hook.
     */
    protected async restoreAppState(app: AppContribution, state: unknown): Promise<boolean> {
        if (!app.restoreNavigationState) {
            return true;
        }
        try {
            const result = await app.restoreNavigationState(state);
            return result !== false;
        } catch (reason) {
            console.warn(`[navigation-history] cannot restore ${app.id}: ${describeError(reason)}`);
            return false;
        }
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
    if (typeof source.widgetId === 'string' && source.widgetId) {
        result.widgetId = source.widgetId;
    }
    if (typeof source.viewState === 'object' && source.viewState !== null) {
        result.viewState = source.viewState;
    }
    return result.fileUri || result.path || result.widgetId ? result : undefined;
}

/**
 * Compares the Editor target of the recorded state with the target of a current entry. The file URI
 * takes precedence when the recorded state has one, and the widget id identifies the target otherwise.
 */
function sameEditorTarget(current: unknown, state: EditorNavigationState): boolean {
    const currentState = readEditorNavigationState(current);
    if (!currentState) {
        return false;
    }
    if (state.fileUri) {
        return currentState.fileUri === state.fileUri;
    }
    if (!state.widgetId) {
        return false;
    }
    return currentState.widgetId === state.widgetId;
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
