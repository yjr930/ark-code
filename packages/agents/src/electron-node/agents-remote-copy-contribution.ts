import { injectable } from '@theia/core/shared/inversify';
import type { RemoteCopyContribution, RemoteCopyRegistry } from '@theia/core/lib/node/remote/remote-copy-contribution';

/** Copies the self-contained agent host and Web assets when Theia installs a remote backend. */
@injectable()
export class AgentsRemoteCopyContribution implements RemoteCopyContribution {
    async copy(registry: RemoteCopyRegistry): Promise<void> {
        registry.file('lib/agents-host.mjs');
        await registry.directory('lib/agents-web');
        await registry.directory('node_modules/node-pty');
    }
}
