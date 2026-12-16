import { inject, injectable } from '@theia/core/shared/inversify';
import { AppContribution } from '@arkcode/app-bar/lib/browser/app-bar-contribution';
import type { EditorNavigationState } from '@arkcode/app-bar/lib/browser/navigation-history-service';
import { EditorNavigationHistoryContribution } from './editor-navigation-history-contribution';

/** Editor workbench entry: left panel limited to Explorer and Search, no right or bottom panels. */
@injectable()
export class EditorApp implements AppContribution {
    readonly id = 'editor';
    readonly label = 'Editor';
    readonly iconClass = 'codicon codicon-files';
    readonly area = 'shell';
    readonly order = 20;

    @inject(EditorNavigationHistoryContribution)
    protected readonly navigationHistoryState: EditorNavigationHistoryContribution;

    captureNavigationState(): EditorNavigationState | undefined {
        return this.navigationHistoryState.captureState();
    }

    restoreNavigationState(state: unknown): Promise<boolean> {
        return this.navigationHistoryState.restoreState(state);
    }
}
