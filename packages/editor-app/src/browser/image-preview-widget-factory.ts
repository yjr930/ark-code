import { URI } from '@theia/core/lib/common';
import { LabelProvider, NavigatableWidgetOptions, WidgetFactory } from '@theia/core/lib/browser';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { inject, injectable } from '@theia/core/shared/inversify';
import { ImagePreviewWidget } from './image-preview-widget';

@injectable()
export class ImagePreviewWidgetFactory implements WidgetFactory {
    static readonly ID = 'arkcode-image-preview';
    readonly id = ImagePreviewWidgetFactory.ID;

    @inject(LabelProvider)
    protected readonly labelProvider: LabelProvider;

    @inject(FileService)
    protected readonly fileService: FileService;

    async createWidget(options: NavigatableWidgetOptions): Promise<ImagePreviewWidget> {
        const uri = new URI(options.uri);
        const widget = new ImagePreviewWidget(uri);
        void this.fileService.resolve(uri).then(stat => {
            if (typeof stat.size === 'number') {
                widget.setByteSize(stat.size);
            }
        }).catch(() => {
            // Missing size metadata is non-fatal; the image itself reports load errors.
        });
        widget.title.closable = true;
        this.setLabels(widget, uri);
        widget.addDisposable(this.labelProvider.onDidChange(event => {
            if (event.affects(uri)) {
                this.setLabels(widget, uri);
            }
        }));
        return widget;
    }

    protected setLabels(widget: ImagePreviewWidget, uri: URI): void {
        widget.title.label = this.labelProvider.getName(uri);
        widget.title.caption = uri.path.fsPath();
        widget.title.iconClass = 'codicon codicon-file-media';
    }
}
