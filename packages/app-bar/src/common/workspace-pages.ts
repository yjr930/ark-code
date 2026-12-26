export const WORKSPACE_CHANNEL = 'arkcode:workspace-pages';
export const WORKSPACE_UPDATE = 'arkcode:workspace-update';
export const WORKSPACE_DORMANT = 'arkcode:workspace-dormant';

export type WorkspaceRequest =
    | { type: 'join'; directory?: string; remoteDirectories?: string[] }
    | { type: 'open'; directory: string }
    | { type: 'close'; directory: string; next?: string }
    | { type: 'move'; directory: string; before?: string }
    | { type: 'icons' };

export interface WorkspaceUpdate {
    directories: string[];
    active: boolean;
    refreshIcons?: boolean;
}

export interface WorkspacePages {
    join(directory?: string, remoteDirectories?: string[]): Promise<string[]>;
    open(directory: string): Promise<boolean>;
    close(directory: string, next?: string): Promise<boolean>;
    move(directory: string, before?: string): Promise<boolean>;
    icons(): Promise<boolean>;
    onUpdate(handler: (event: WorkspaceUpdate) => void): () => void;
}

declare global {
    interface Window {
        readonly arkWorkspacePages?: WorkspacePages;
    }
}
