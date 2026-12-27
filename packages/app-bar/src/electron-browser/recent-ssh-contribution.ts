import type { CommandContribution, CommandRegistry } from '@theia/core';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { inject, injectable } from '@theia/core/shared/inversify';
import { RemoteSSHContribution } from '@theia/remote/lib/electron-browser/remote-ssh-contribution';
import { openRecentSsh } from '../browser/workspace-rail-contribution';
import type { SshHost } from '../common/ssh-recovery';

@injectable()
export class RecentSshContribution implements CommandContribution {
    @inject(RemoteSSHContribution)
    protected readonly ssh: RemoteSSHContribution;

    @inject(WindowService)
    protected readonly windows: WindowService;

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(openRecentSsh, {
            execute: async ({ host, user }: SshHost) => {
                const port = await this.ssh.sendSSHConnect(host, user);
                // Match Theia's openRemote(port, true), leaving workspace restoration to the new window.
                const params = new URLSearchParams(location.search);
                const localPort = params.get('localPort') || params.get('port');
                await this.windows.openNewDefaultWindow({ search: localPort ? { port, localPort } : { port } });
            }
        });
    }
}
