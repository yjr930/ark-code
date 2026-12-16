import { DisposableCollection, MessageService, URI } from '@theia/core/lib/common';
import { ApplicationShell, OpenerService, Widget, open } from '@theia/core/lib/browser';
import type { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { NavigatableWidget } from '@theia/core/lib/browser/navigatable-types';
import { inject, injectable } from '@theia/core/shared/inversify';
import { EditorWidget, Selection } from '@theia/editor/lib/browser';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { AppBarService } from '@arkcode/app-bar/lib/browser/app-bar-service';
import {
    NavigationHistoryService,
    readEditorNavigationState,
    type EditorNavigationState
} from '@arkcode/app-bar/lib/browser/navigation-history-service';

const LOCATION_COALESCE_MS = 1000;
const TYPING_WINDOW_MS = 300;
const SCROLL_UPDATE_DELAY_MS = 150;

interface EditorLocation {
    fileUri?: string;
    widgetId?: string;
    line: number;
    character: number;
}

/**
 * Reports editor visits, cursor moves and scroll positions into the unified navigation history while
 * the Editor app is current, and restores Editor history entries. The contribution tracks the main
 * shell area widget, because focus can sit in the Explorer sidebar while an editor tab stays current.
 */
@injectable()
export class EditorNavigationHistoryContribution implements FrontendApplicationContribution {
    @inject(ApplicationShell)
    protected readonly shell: ApplicationShell;

    @inject(AppBarService)
    protected readonly appBarService: AppBarService;

    @inject(NavigationHistoryService)
    protected readonly navigationHistory: NavigationHistoryService;

    @inject(FileService)
    protected readonly fileService: FileService;

    @inject(MessageService)
    protected readonly messageService: MessageService;

    @inject(OpenerService)
    protected readonly openerService: OpenerService;

    protected readonly toDispose = new DisposableCollection();
    protected readonly editorListeners = new DisposableCollection();

    protected layoutReady = false;
    protected lastWidget: Widget | undefined;
    protected lastWidgetId: string | undefined;
    protected lastState: EditorNavigationState | undefined;
    protected lastLocation: EditorLocation | undefined;
    protected lastLocationRecordedAt = 0;
    protected lastContentChangeAt = 0;
    protected scrollTimer: number | undefined;
    protected widgetChangeTimer: number | undefined;

    onStart(): void {
        this.toDispose.push(this.shell.onDidChangeCurrentWidget(() => this.onCurrentWidgetChanged()));
        this.lastWidget = this.shell.getCurrentWidget('main');
        this.lastWidgetId = this.lastWidget?.id;
    }

    onDidInitializeLayout(): void {
        this.layoutReady = true;
        this.adoptWidget(this.shell.getCurrentWidget('main'));
        if (this.appBarService.currentApp?.id === 'editor' && this.lastState) {
            this.navigationHistory.recordEditorState(this.lastState, 'update');
        }
    }

    onStop(): void {
        this.toDispose.dispose();
        this.editorListeners.dispose();
        this.clearScrollTimer();
        this.clearWidgetChangeTimer();
    }

    captureState(): EditorNavigationState | undefined {
        return this.captureWidgetState(this.shell.getCurrentWidget('main'));
    }

    async restoreState(state: unknown): Promise<boolean> {
        const editorState = readEditorNavigationState(state);
        if (!editorState || (!editorState.fileUri && !editorState.widgetId)) {
            return true;
        }
        if (!editorState.fileUri) {
            const widgetId = editorState.widgetId;
            if (!widgetId) {
                return true;
            }
            const widget = this.shell.widgets.find(candidate => candidate.id === widgetId);
            if (!widget) {
                return false;
            }
            await this.shell.activateWidget(widget.id);
            this.adoptWidget(widget);
            return true;
        }
        let uri: URI;
        try {
            uri = new URI(editorState.fileUri);
        } catch {
            return false;
        }
        if (!await this.fileService.exists(uri)) {
            const path = editorState.path || uri.path.fsPath();
            await this.messageService.warn(`The file ${path} no longer exists.`);
            return false;
        }
        let target = this.findWidgetByFileUri(editorState.fileUri);
        if (target) {
            await this.shell.activateWidget(target.id);
        } else {
            try {
                const opened = await open(this.openerService, uri, { mode: 'activate' });
                if (opened instanceof Widget) {
                    target = opened;
                } else {
                    target = this.findWidgetByFileUri(editorState.fileUri);
                }
            } catch (reason) {
                const message = reason instanceof Error && reason.message ? reason.message : String(reason);
                const path = editorState.path || editorState.fileUri;
                await this.messageService.warn(`Cannot open ${path}: ${message}`);
                return false;
            }
            if (!target) {
                return false;
            }
        }
        if (editorState.viewState !== undefined && target instanceof EditorWidget) {
            try {
                target.editor.restoreViewState(editorState.viewState as object);
            } catch {
                // Ignore view state restore failures and keep the file navigation.
            }
        }
        this.adoptWidget(target);
        return true;
    }

    protected captureWidgetState(widget: Widget | undefined): EditorNavigationState | undefined {
        if (widget instanceof EditorWidget) {
            const uri = widget.getResourceUri();
            if (uri && uri.scheme === 'file') {
                const state: EditorNavigationState = { fileUri: uri.toString(), path: uri.path.fsPath() };
                const viewState = this.readViewState(widget);
                if (viewState) {
                    state.viewState = viewState;
                }
                return state;
            }
        }
        if (widget && NavigatableWidget.is(widget)) {
            const uri = widget.getResourceUri();
            if (uri && uri.scheme === 'file') {
                return { fileUri: uri.toString(), path: uri.path.fsPath() };
            }
        }
        if (widget && widget.id) {
            return { widgetId: widget.id };
        }
        return undefined;
    }

    protected readViewState(widget: EditorWidget): object | undefined {
        try {
            const viewState = widget.editor.storeViewState();
            return viewState && typeof viewState === 'object' ? viewState : undefined;
        } catch {
            return undefined;
        }
    }

    protected onCurrentWidgetChanged(): void {
        if (!this.layoutReady) {
            this.lastWidget = this.shell.getCurrentWidget('main');
            this.lastWidgetId = this.lastWidget?.id;
            return;
        }
        if (this.navigationHistory.isRestoring) {
            this.clearWidgetChangeTimer();
            this.reconcileCurrentWidget();
            return;
        }
        if (this.widgetChangeTimer !== undefined) {
            return;
        }
        this.widgetChangeTimer = window.setTimeout(() => {
            this.widgetChangeTimer = undefined;
            this.reconcileCurrentWidget();
        }, 0);
    }

    protected reconcileCurrentWidget(): void {
        const widget = this.shell.getCurrentWidget('main');
        const widgetId = widget?.id;
        if (widgetId === this.lastWidgetId) {
            this.lastWidget = widget;
            return;
        }
        const previousWidget = this.lastWidget;
        if (!this.layoutReady) {
            this.lastWidget = widget;
            this.lastWidgetId = widgetId;
            return;
        }
        const restoring = this.navigationHistory.isRestoring;
        this.adoptWidget(widget);
        if (restoring) {
            return;
        }
        if (this.appBarService.currentApp?.id !== 'editor') {
            return;
        }
        if (!this.lastState) {
            if (previousWidget && !widget) {
                this.navigationHistory.recordEditorState({}, 'push');
            }
            return;
        }
        const current = this.navigationHistory.currentEntry;
        const currentState = current?.appId === 'editor' ? readEditorNavigationState(current.state) : undefined;
        const sameAsCurrent = currentState !== undefined && this.sameTarget(currentState, this.lastState);
        this.navigationHistory.recordEditorState(this.lastState, sameAsCurrent ? 'update' : 'push');
    }

    protected sameTarget(left: EditorNavigationState, right: EditorNavigationState): boolean {
        if (left.fileUri || right.fileUri) {
            return left.fileUri === right.fileUri;
        }
        return Boolean(left.widgetId) && left.widgetId === right.widgetId;
    }

    protected adoptWidget(widget: Widget | undefined): void {
        this.clearScrollTimer();
        this.clearWidgetChangeTimer();
        this.editorListeners.dispose();
        this.lastWidget = widget;
        this.lastWidgetId = widget?.id;
        this.lastState = this.captureWidgetState(widget);
        this.lastLocation = this.locationForWidget(widget);
        this.lastLocationRecordedAt = 0;
        if (widget instanceof EditorWidget) {
            this.subscribeEditor(widget);
        }
    }

    protected subscribeEditor(widget: EditorWidget): void {
        const editor = widget.editor;
        this.editorListeners.push(editor.onSelectionChanged(selection => this.onSelectionChanged(widget, selection)));
        this.editorListeners.push(editor.onDocumentContentChanged(() => this.onDocumentContentChanged()));
        this.editorListeners.push(editor.onScrollChanged(() => this.onScrollChanged(widget)));
    }

    protected locationForWidget(widget: Widget | undefined): EditorLocation | undefined {
        if (!(widget instanceof EditorWidget) || !this.lastState) {
            return undefined;
        }
        const cursor = widget.editor.cursor;
        return {
            fileUri: this.lastState.fileUri,
            widgetId: this.lastState.widgetId,
            line: cursor.line,
            character: cursor.character
        };
    }

    protected onDocumentContentChanged(): void {
        this.lastContentChangeAt = Date.now();
    }

    protected onSelectionChanged(widget: EditorWidget, selection: Selection): void {
        if (!this.canRecordEditorLocation(widget)) {
            return;
        }
        const state = this.captureWidgetState(widget);
        if (!state) {
            return;
        }
        const cursor = selection.start || widget.editor.cursor;
        const now = Date.now();
        const previous = this.lastLocation;
        const sameTarget = previous !== undefined && this.matchesTarget(previous, state);
        let mode: 'push' | 'update';
        if (!previous || !sameTarget || cursor.line === previous.line || now - this.lastContentChangeAt <= TYPING_WINDOW_MS) {
            mode = 'update';
        } else if (now - this.lastLocationRecordedAt <= LOCATION_COALESCE_MS) {
            mode = 'update';
        } else {
            mode = 'push';
            this.lastLocationRecordedAt = now;
        }
        if (mode === 'update' && !sameTarget) {
            mode = 'push';
            this.lastLocationRecordedAt = now;
        }
        this.lastState = state;
        this.lastLocation = {
            fileUri: state.fileUri,
            widgetId: state.widgetId,
            line: cursor.line,
            character: cursor.character
        };
        this.navigationHistory.recordEditorState(state, mode);
    }

    protected onScrollChanged(widget: EditorWidget): void {
        this.clearScrollTimer();
        this.scrollTimer = window.setTimeout(() => {
            this.scrollTimer = undefined;
            if (!this.canRecordEditorLocation(widget)) {
                return;
            }
            const state = this.captureWidgetState(widget);
            if (!state) {
                return;
            }
            this.lastState = state;
            this.navigationHistory.recordEditorState(state, 'update');
        }, SCROLL_UPDATE_DELAY_MS);
    }

    protected canRecordEditorLocation(widget: EditorWidget): boolean {
        if (!this.layoutReady || this.navigationHistory.isRestoring) {
            return false;
        }
        if (this.appBarService.currentApp?.id !== 'editor') {
            return false;
        }
        if (this.lastWidget !== widget) {
            return false;
        }
        return this.shell.getCurrentWidget('main')?.id === widget.id;
    }

    protected matchesTarget(location: EditorLocation, state: EditorNavigationState): boolean {
        if (state.fileUri) {
            return location.fileUri === state.fileUri;
        }
        if (state.widgetId) {
            return location.widgetId === state.widgetId;
        }
        return false;
    }

    protected findWidgetByFileUri(fileUri: string): Widget | undefined {
        for (const widget of this.shell.widgets) {
            if (!(widget instanceof EditorWidget) && !NavigatableWidget.is(widget)) {
                continue;
            }
            const uri = widget.getResourceUri();
            if (uri && uri.toString() === fileUri) {
                return widget;
            }
        }
        return undefined;
    }

    protected clearScrollTimer(): void {
        if (this.scrollTimer !== undefined) {
            window.clearTimeout(this.scrollTimer);
            this.scrollTimer = undefined;
        }
    }

    protected clearWidgetChangeTimer(): void {
        if (this.widgetChangeTimer !== undefined) {
            window.clearTimeout(this.widgetChangeTimer);
            this.widgetChangeTimer = undefined;
        }
    }
}
