import { DisposableCollection } from '@theia/core/lib/common';
import { ApplicationShell } from '@theia/core/lib/browser';
import type { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { NavigatableWidget } from '@theia/core/lib/browser/navigatable-types';
import { inject, injectable } from '@theia/core/shared/inversify';
import { AppBarService } from '@arkcode/app-bar/lib/browser/app-bar-service';
import {
    NavigationHistoryService,
    type EditorNavigationState
} from '@arkcode/app-bar/lib/browser/navigation-history-service';

/**
 * Reports visits to file-backed editor widgets into the unified navigation history while the
 * Editor app is current. The contribution observes widget switches and keeps the last file state
 * so a history entry created on an app switch carries the last editor file.
 */
@injectable()
export class EditorNavigationHistoryContribution implements FrontendApplicationContribution {
    @inject(ApplicationShell)
    protected readonly shell: ApplicationShell;

    @inject(AppBarService)
    protected readonly appBarService: AppBarService;

    @inject(NavigationHistoryService)
    protected readonly navigationHistory: NavigationHistoryService;

    protected readonly toDispose = new DisposableCollection();
    protected lastState: EditorNavigationState | undefined;

    onStart(): void {
        this.toDispose.push(this.shell.onDidChangeCurrentWidget(() => this.onCurrentWidgetChanged()));
        if (this.appBarService.currentApp?.id !== 'editor') {
            return;
        }
        const state = this.readCurrentFile();
        if (state) {
            this.lastState = state;
        }
    }

    onStop(): void {
        this.toDispose.dispose();
    }

    protected onCurrentWidgetChanged(): void {
        if (this.appBarService.currentApp?.id !== 'editor') {
            return;
        }
        const state = this.readCurrentFile();
        if (!state) {
            return;
        }
        if (this.lastState?.fileUri === state.fileUri) {
            return;
        }
        this.lastState = state;
        this.navigationHistory.recordEditorFile(state);
    }

    /**
     * Returns the state of the current editor file, falling back to the last readable state when
     * the current widget has no file.
     */
    captureState(): EditorNavigationState | undefined {
        const state = this.readCurrentFile();
        if (state) {
            this.lastState = state;
            return state;
        }
        return this.lastState;
    }

    protected readCurrentFile(): EditorNavigationState | undefined {
        const widget = this.shell.currentWidget;
        if (!widget || !NavigatableWidget.is(widget)) {
            return undefined;
        }
        const uri = widget.getResourceUri();
        if (!uri || uri.scheme !== 'file') {
            return undefined;
        }
        return { fileUri: uri.toString(), path: uri.path.fsPath() };
    }
}
