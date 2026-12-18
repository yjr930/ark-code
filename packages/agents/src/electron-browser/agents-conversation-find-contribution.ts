import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { CommonCommands } from '@theia/core/lib/browser/common-commands';
import { CommandRegistry } from '@theia/core/lib/common';
import { inject, injectable } from '@theia/core/shared/inversify';
import { activeConversationFindTarget } from '../ui/conversation/conversation-find';

/**
 * Routes the global Find command to the find bar of the mounted conversation view. The core Find
 * command has a no-op handler, and this handler is enabled only while a conversation registers a
 * find target, so the Markdown editor and the Agent session keep their own find bars.
 */
@injectable()
export class AgentsConversationFindContribution implements FrontendApplicationContribution {
    @inject(CommandRegistry)
    protected readonly commands: CommandRegistry;

    onStart(): void {
        this.commands.registerHandler(CommonCommands.FIND.id, {
            isEnabled: () => activeConversationFindTarget() !== undefined,
            execute: () => {
                activeConversationFindTarget()?.revealFind();
            }
        });
    }
}
