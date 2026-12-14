import { URI } from '@theia/core/lib/common';
import { NavigatableWidgetOpenHandler, WidgetOpenerOptions } from '@theia/core/lib/browser';
import { injectable } from '@theia/core/shared/inversify';
import { ImagePreviewWidgetFactory } from './image-preview-widget-factory';
import { ImagePreviewWidget } from './image-preview-widget';

const IMAGE_EXTENSIONS = new Set(['jpg', 'jpe', 'jpeg', 'png', 'bmp', 'gif', 'ico', 'webp', 'avif', 'svg']);

@injectable()
export class ImagePreviewOpenHandler extends NavigatableWidgetOpenHandler<ImagePreviewWidget> {
    readonly id = ImagePreviewWidgetFactory.ID;
    readonly label = 'Image Preview';
    readonly iconClass = 'codicon codicon-file-media';

    canHandle(uri: URI, _options?: WidgetOpenerOptions): number {
        if (uri.scheme !== 'file') {
            return 0;
        }
        const fileName = uri.path.base.toLowerCase();
        const dot = fileName.lastIndexOf('.');
        if (dot < 0 || dot === fileName.length - 1) {
            return 0;
        }
        return IMAGE_EXTENSIONS.has(fileName.slice(dot + 1)) ? 600 : 0;
    }
}
