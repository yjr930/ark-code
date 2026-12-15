import { CommandContribution, CommandHandler, CommandRegistry, ContributionProvider } from '@theia/core';
import { inject, injectable, named } from '@theia/core/shared/inversify';
import { isEditorCommandBlocked, WORKSPACE_COMMAND_ALIASES } from '../common/workbench-mode';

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
        return !WORKSPACE_COMMAND_ALIASES.has(command) && !isEditorCommandBlocked(command) && super.isVisible(command, ...args);
    }

    /** Theia uses the active handler for both keybinding enablement and command execution. */
    override getActiveHandler(commandId: string, ...args: unknown[]): CommandHandler | undefined {
        if (isEditorCommandBlocked(commandId)) {
            return undefined;
        }
        // Keep the macOS Open... menu and Cmd+O, but use the file-only picker instead of the mixed picker.
        if (commandId === 'workspace:open' && super.getActiveHandler(commandId, ...args)) {
            return super.getActiveHandler('workspace:openFile', ...args);
        }
        return super.getActiveHandler(WORKSPACE_COMMAND_ALIASES.get(commandId) ?? commandId, ...args);
    }

    override async executeCommand<T>(commandId: string, ...args: unknown[]): Promise<T | undefined> {
        if (isEditorCommandBlocked(commandId)) {
            return undefined;
        }
        return super.executeCommand<T>(commandId, ...args);
    }
}
