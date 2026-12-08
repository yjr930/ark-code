import { injectable } from '@theia/core/shared/inversify';
import {
    isEditorCommandBlocked,
    isEditorLeftViewAllowed,
    isEditorStatusBarEntryBlocked,
    isEditorViewBlocked,
    isEditorViewPartBlocked
} from '../common/workbench-mode';

/**
 * Filters for the Editor workbench.
 *
 * Menus, the command palette, the activity bar and the status bar read these checks, so the rule
 * list in `common/workbench-mode.ts` drives every surface.
 */
@injectable()
export class WorkbenchModeService {
    constructor() {
        (globalThis as Record<string, unknown>).__arkcodeWorkbenchMode = this;
    }

    isCommandBlocked(commandId: string): boolean {
        return isEditorCommandBlocked(commandId);
    }

    isLeftViewAllowed(viewId: string): boolean {
        return isEditorLeftViewAllowed(viewId);
    }

    isViewBlocked(viewId: string): boolean {
        return isEditorViewBlocked(viewId);
    }

    isViewPartBlocked(wrappedViewId: string): boolean {
        return isEditorViewPartBlocked(wrappedViewId);
    }

    isStatusBarEntryBlocked(entryId: string): boolean {
        return isEditorStatusBarEntryBlocked(entryId);
    }
}
