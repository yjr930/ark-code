import URI from '@theia/core/lib/common/uri';
import { injectable } from '@theia/core/shared/inversify';
import { ConfirmDialog } from '@theia/core/lib/browser/dialogs';
import { FileDeleteOptions, FileSystemProviderCapabilities } from '@theia/filesystem/lib/common/files';
import { WorkspaceDeleteHandler } from '@theia/workspace/lib/browser/workspace-delete-handler';

/**
 * Batches the trash-failure confirmation into a single dialog for all failed URIs.
 */
@injectable()
export class ArkWorkspaceDeleteHandler extends WorkspaceDeleteHandler {
    override async execute(uris: URI[]): Promise<void> {
        const distinctUris = URI.getDistinctParents(uris);
        if (distinctUris.length === 0) {
            return;
        }
        const resolved: FileDeleteOptions = {
            recursive: true,
            useTrash: Boolean(this.fsPreferences['files.enableTrash'])
                && this.fileService.hasCapability(distinctUris[0], FileSystemProviderCapabilities.Trash)
        };
        if (!await this.confirm(distinctUris, resolved)) {
            return;
        }
        await Promise.all(distinctUris.map(uri => this.closeWithoutSaving(uri)));
        if (!resolved.useTrash) {
            await Promise.all(distinctUris.map(uri => this.deletePermanently(uri, resolved)));
            return;
        }
        const failedUris: URI[] = [];
        await Promise.all(distinctUris.map(async uri => {
            try {
                await this.fileService.delete(uri, { ...resolved, useTrash: true });
            } catch (error) {
                this.logger.error('Error deleting with trash:', error);
                failedUris.push(uri);
            }
        }));
        if (failedUris.length === 0) {
            return;
        }
        if (await this.confirmDeletePermanentlyForFailed(failedUris)) {
            await Promise.all(failedUris.map(uri => this.deletePermanently(uri, resolved)));
        }
    }

    protected async deletePermanently(uri: URI, options: FileDeleteOptions): Promise<void> {
        try {
            await this.fileService.delete(uri, { ...options, useTrash: false });
        } catch (error) {
            this.logger.error('Error deleting file permanently:', error);
        }
    }

    protected async confirmDeletePermanentlyForFailed(uris: URI[]): Promise<boolean> {
        const single = uris.length === 1;
        const title = single ? 'Error deleting file' : 'Error deleting files';
        const msg = document.createElement('div');
        const question = document.createElement('p');
        question.textContent = single
            ? `Failed to delete "${uris[0].path.base}" using the Trash. Do you want to permanently delete instead?`
            : `Failed to delete ${uris.length} items using the Trash. Do you want to permanently delete them instead?`;
        msg.append(question);
        const info = document.createElement('p');
        info.textContent = 'You can disable the use of Trash in the preferences.';
        msg.append(info);
        const response = await new ConfirmDialog({ title, msg }).open();
        return response || false;
    }
}
