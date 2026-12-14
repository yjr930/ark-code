import { Command, CommandContribution, CommandRegistry } from '@theia/core/lib/common';
import { ApplicationShell } from '@theia/core/lib/browser';
import { inject, injectable } from '@theia/core/shared/inversify';
import { ImagePreviewWidget } from './image-preview-widget';

export namespace ImagePreviewCommands {
    export const ZOOM_IN: Command = { id: 'arkcode.imagePreview.zoomIn', label: 'Image Preview: Zoom In' };
    export const ZOOM_OUT: Command = { id: 'arkcode.imagePreview.zoomOut', label: 'Image Preview: Zoom Out' };
    export const FIT_TO_WINDOW: Command = { id: 'arkcode.imagePreview.fitToWindow', label: 'Image Preview: Fit to Window' };
    export const ACTUAL_SIZE: Command = { id: 'arkcode.imagePreview.actualSize', label: 'Image Preview: Actual Size (100%)' };
}

@injectable()
export class ImagePreviewCommandContribution implements CommandContribution {
    @inject(ApplicationShell)
    protected readonly shell: ApplicationShell;

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(ImagePreviewCommands.ZOOM_IN, { execute: () => this.activeWidget()?.zoomIn() });
        commands.registerCommand(ImagePreviewCommands.ZOOM_OUT, { execute: () => this.activeWidget()?.zoomOut() });
        commands.registerCommand(ImagePreviewCommands.FIT_TO_WINDOW, { execute: () => this.activeWidget()?.fitToWindow() });
        commands.registerCommand(ImagePreviewCommands.ACTUAL_SIZE, { execute: () => this.activeWidget()?.actualSize() });
    }

    protected activeWidget(): ImagePreviewWidget | undefined {
        const widget = this.shell.activeWidget;
        return widget instanceof ImagePreviewWidget ? widget : undefined;
    }
}
