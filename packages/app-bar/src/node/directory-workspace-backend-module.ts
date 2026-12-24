import { ConnectionHandler, RpcConnectionHandler } from '@theia/core';
import { FileUri } from '@theia/core/lib/common/file-uri';
import URI from '@theia/core/lib/common/uri';
import { ContainerModule, inject, injectable, interfaces } from '@theia/core/shared/inversify';
import type { Arguments } from '@theia/core/shared/yargs';
import {
    DefaultWorkspaceServer, FileWorkspaceHandlerContribution, WorkspaceCliContribution
} from '@theia/workspace/lib/node/default-workspace-server';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { bindDirectoryWorkspacePolicy } from '../common/directory-workspace-policy';
import { ideUpdateServicePath } from '../common/ide-update-api';
import { WebsocketEndpoint } from '@theia/core/lib/node/messaging/websocket-endpoint';
import { ArkWebsocketEndpoint } from './ark-websocket-endpoint';
import { IdeUpdateBackendService } from './ide-update-backend-service';
import { bindSshRecovery } from './ssh-recovery-service';

async function isDirectory(path: string): Promise<boolean> {
    return (await stat(path).catch(() => undefined))?.isDirectory() ?? false;
}

@injectable()
class DirectoryWorkspaceCliContribution extends WorkspaceCliContribution {
    override async setArguments(args: Arguments): Promise<void> {
        const paths = args._.map(String);
        if (!paths.length && args['root-dir']) {
            paths.push(String(args['root-dir']));
        }
        for (const path of paths) {
            const target = path && resolve(path);
            if (target && await isDirectory(target)) {
                this.workspaceRoot.resolve(target);
                return;
            }
        }
        // Only an omitted target permits restoring the last workspace.
        this.workspaceRoot.resolve(paths.length ? '' : undefined);
    }
}

@injectable()
class DirectoryWorkspaceHandler extends FileWorkspaceHandlerContribution {
    override workspaceStillExists(uri: URI): Promise<boolean> {
        return isDirectory(FileUri.fsPath(uri));
    }
}

@injectable()
class DirectoryWorkspaceServer extends DefaultWorkspaceServer {
    protected override async getRoot(): Promise<string | undefined> {
        const target = await this.cliParams.workspaceRoot.promise;
        if (target !== undefined) {
            return target && FileUri.create(target).toString();
        }
        const recent = (await this.readRecentWorkspacePathsFromUserHome())?.recentRoots[0];
        return !recent || await this.workspaceStillExist(recent) ? recent : undefined;
    }

    protected override async workspaceStillExist(rawUri: string): Promise<boolean> {
        try {
            // Remote workspace providers resolve their own locations when connecting.
            return new URI(rawUri).scheme !== 'file' || await super.workspaceStillExist(rawUri);
        } catch {
            return false;
        }
    }

    override async setMostRecentlyUsedWorkspace(rawUri: string): Promise<void> {
        if (!rawUri || await this.workspaceStillExist(rawUri)) {
            await super.setMostRecentlyUsedWorkspace(rawUri);
        }
    }

    protected override async removeOldUntitledWorkspaces(): Promise<void> {
        // Legacy workspace files belong to the user.
    }
}

/** RPC connection handler of the IDE update service. */
@injectable()
class IdeUpdateConnectionHandler extends RpcConnectionHandler<Record<string, never>> {
    constructor(@inject(IdeUpdateBackendService) service: IdeUpdateBackendService) {
        super(ideUpdateServicePath, () => service);
    }
}

export default new ContainerModule((bind: interfaces.Bind, _unbind, isBound, rebind) => {
    try {
        rebind(WebsocketEndpoint).to(ArkWebsocketEndpoint).inSingletonScope();
    } catch {
        // Test containers may load this module without Theia's messaging backend module.
    }
    bindSshRecovery(bind, isBound, rebind);
    bindDirectoryWorkspacePolicy(rebind);
    rebind(WorkspaceCliContribution).to(DirectoryWorkspaceCliContribution).inSingletonScope();
    rebind(FileWorkspaceHandlerContribution).to(DirectoryWorkspaceHandler).inSingletonScope();
    rebind(DefaultWorkspaceServer).to(DirectoryWorkspaceServer).inSingletonScope();

    bind(IdeUpdateBackendService).toSelf().inSingletonScope();
    bind(ConnectionHandler).to(IdeUpdateConnectionHandler).inSingletonScope();
});
