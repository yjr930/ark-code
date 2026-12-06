import { CommandContribution, CommandRegistry, ContributionProvider } from '@theia/core';
import { inject, injectable, named } from '@theia/core/shared/inversify';
import { isEditorCommandBlocked } from '../common/workbench-mode';

/**
 * Command registry that hides and rejects the commands excluded from the Editor mode.
 *
 * Menus, the command palette and the status bar read visibility from this registry, so blocking a
 * command here removes it from every surface at once.
 */
@injectable()
export class EditorModeCommandRegistry extends CommandRegistry {
    constructor(
        @inject(ContributionProvider) @named(CommandContribution) contributions: ContributionProvider<CommandContribution>
    ) {
        super(contributions);
        (globalThis as Record<string, unknown>).__arkcodeCommandRegistry = this;
    }

    override isVisible(command: string, ...args: unknown[]): boolean {
        return !isEditorCommandBlocked(command) && super.isVisible(command, ...args);
    }

    override isEnabled(command: string, ...args: unknown[]): boolean {
        return !isEditorCommandBlocked(command) && super.isEnabled(command, ...args);
    }

    override async executeCommand<T>(commandId: string, ...args: unknown[]): Promise<T | undefined> {
        if (isEditorCommandBlocked(commandId)) {
            return undefined;
        }
        return super.executeCommand<T>(commandId, ...args);
    }
}
