import type { StopReason } from '@theia/core/lib/common/frontend-application-state';
import { ElectronWindowService } from '@theia/core/lib/electron-browser/window/electron-window-service';
import { injectable } from '@theia/core/shared/inversify';

@injectable()
export class WorkspaceWindowService extends ElectronWindowService {
    override async isSafeToShutDown(reason: StopReason): Promise<boolean> {
        const restoreVetoes = !!window.arkWorkspacePages && this.allowVetoes;
        try {
            return await super.isSafeToShutDown(reason);
        } finally {
            // Another resident page can cancel the window close after this page approves it.
            if (restoreVetoes) {
                this.allowVetoes = true;
            }
        }
    }
}
