import { EnvVariablesServer } from '@theia/core/lib/common/env-variables';
import { Path } from '@theia/core/lib/common/path';
import URI from '@theia/core/lib/common/uri';
import { inject, injectable } from '@theia/core/shared/inversify';

/**
 * Resolves and caches the host home directory path reported by the environment service.
 */
@injectable()
export class HomeDirectoryService {
    @inject(EnvVariablesServer)
    protected readonly envVariablesServer: EnvVariablesServer;

    protected homePath: string | undefined;
    protected pending: Promise<string | undefined> | undefined;

    path(): Promise<string | undefined> {
        if (this.homePath !== undefined) {
            return Promise.resolve(this.homePath);
        }
        if (this.pending) {
            return this.pending;
        }
        const pending = this.resolve();
        this.pending = pending;
        void pending.then(value => {
            if (this.pending !== pending) {
                return;
            }
            this.pending = undefined;
            if (value) {
                this.homePath = value;
            }
        });
        return pending;
    }

    protected async resolve(): Promise<string | undefined> {
        try {
            const uriString = await this.envVariablesServer.getHomeDirUri();
            if (!uriString) {
                console.debug('HomeDirectoryService received an empty home directory URI.');
                return undefined;
            }
            const uri = new URI(uriString);
            if (uri.scheme !== 'file') {
                throw new Error(`Unsupported home directory URI scheme '${uri.scheme}'.`);
            }
            const path = uri.authority
                ? new Path('//' + uri.authority + uri.path.toString())
                : uri.path;
            const resolved = path.fsPath();
            if (!resolved) {
                console.debug('HomeDirectoryService resolved an empty home directory path.');
                return undefined;
            }
            return resolved;
        } catch (error) {
            console.debug('HomeDirectoryService could not resolve the home directory.', error);
            return undefined;
        }
    }
}
