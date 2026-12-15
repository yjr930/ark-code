import { PreferenceConfigurations } from '@theia/core/lib/common/preferences/preference-configurations';
import { injectable, interfaces } from '@theia/core/shared/inversify';
import { WorkspaceFileService, WorkspaceFileType } from '@theia/workspace/lib/common';

@injectable()
class ArkPreferenceConfigurations extends PreferenceConfigurations {
    override getPaths(): string[] {
        return ['.arkcode'];
    }
}

@injectable()
class DirectoryWorkspaceFileService extends WorkspaceFileService {
    // Theia derives both extension filters and isWorkspaceFile from this list.
    override getWorkspaceFileTypes(): WorkspaceFileType[] {
        return [];
    }
}

export function bindDirectoryWorkspacePolicy(rebind: interfaces.Rebind): void {
    rebind(WorkspaceFileService).to(DirectoryWorkspaceFileService).inSingletonScope();
    rebind(PreferenceConfigurations).to(ArkPreferenceConfigurations).inSingletonScope();
}
