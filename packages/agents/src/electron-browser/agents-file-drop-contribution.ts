import { AppBarService } from '@arkcode/app-bar/lib/browser/app-bar-service';
import { FrontendApplicationContribution, open, OpenerService } from '@theia/core/lib/browser';
import { inject, injectable } from '@theia/core/shared/inversify';
import { toFileUri } from './agents-platform';
import { pasteTextIntoComposer } from '../ui/conversation/composer-editing';
import { activeTerminalClient } from '../ui/terminal/terminal-client';

interface ElectronPathResolver {
    getPathForFile(file: File): string;
}

function resolveElectronCore(): ElectronPathResolver | undefined {
    const candidate = (window as typeof window & { electronTheiaCore?: Partial<ElectronPathResolver> }).electronTheiaCore;
    if (!candidate || typeof candidate.getPathForFile !== 'function') {
        return undefined;
    }
    return candidate as ElectronPathResolver;
}

/** Returns true when the drag or drop carries files from the operating system. */
function hasExternalFiles(event: DragEvent): boolean {
    const dataTransfer = event.dataTransfer;
    if (!dataTransfer) {
        return false;
    }
    return Array.from(dataTransfer.types ?? []).includes('Files');
}

/**
 * Resolves the absolute host paths of a dropped external file event.
 *
 * Returns undefined when Electron path resolution is unavailable or when no path can be resolved.
 */
function resolveExternalFilePaths(event: DragEvent): string[] | undefined {
    const dataTransfer = event.dataTransfer;
    if (!dataTransfer) {
        return undefined;
    }
    const files = dataTransfer.files ? Array.from(dataTransfer.files) : [];
    if (files.length === 0) {
        return undefined;
    }
    const core = resolveElectronCore();
    if (!core) {
        return undefined;
    }
    const paths: string[] = [];
    for (const file of files) {
        try {
            const path = core.getPathForFile(file);
            if (path) {
                paths.push(path);
            }
        } catch {
            // A file without a host path is skipped; other dropped files still resolve.
        }
    }
    return paths.length > 0 ? paths : undefined;
}

/**
 * Routes files dragged from the operating system into the Ark Code desktop window according to
 * the current app. External file drags are handled in the capture phase so the default browser
 * navigation and Theia drop targets stay untouched, while internal drags pass through.
 */
@injectable()
export class AgentsFileDropContribution implements FrontendApplicationContribution {
    @inject(AppBarService)
    protected readonly appBarService: AppBarService;

    @inject(OpenerService)
    protected readonly openerService: OpenerService;

    onStart(): void {
        window.addEventListener('dragover', this.handleDragOver, true);
        window.addEventListener('drop', this.handleDrop, true);
    }

    onStop(): void {
        window.removeEventListener('dragover', this.handleDragOver, true);
        window.removeEventListener('drop', this.handleDrop, true);
    }

    protected readonly handleDragOver = (event: DragEvent): void => {
        if (!hasExternalFiles(event)) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (event.dataTransfer) {
            event.dataTransfer.dropEffect = 'copy';
        }
    };

    protected readonly handleDrop = (event: DragEvent): void => {
        if (!hasExternalFiles(event)) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        const paths = resolveExternalFilePaths(event);
        if (!paths) {
            return;
        }
        void this.routeDrop(paths);
    };

    protected async routeDrop(paths: string[]): Promise<void> {
        const appId = this.appBarService.currentApp?.id;
        if (appId === 'agents') {
            pasteTextIntoComposer(paths.join('\n'));
            return;
        }
        if (appId === 'terminal') {
            const client = activeTerminalClient();
            if (!client) {
                return;
            }
            try {
                await client.pasteText(paths.join(' '));
            } catch (error) {
                console.error('Failed to paste dropped files into the terminal', error);
            }
            return;
        }
        for (const path of paths) {
            try {
                await open(this.openerService, toFileUri(path));
            } catch (error) {
                console.error(`Failed to open dropped file ${path}`, error);
            }
        }
    }
}
