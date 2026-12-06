import { URI } from '@theia/core/lib/common';
import { NavigatableWidgetOpenHandler, WidgetOpenerOptions } from '@theia/core/lib/browser';
import { injectable } from '@theia/core/shared/inversify';
import { MarkdownEditorWidget } from './markdown-editor-widget';
import { MarkdownEditorWidgetFactory } from './markdown-editor-widget-factory';

@injectable()
export class MarkdownEditorOpenHandler extends NavigatableWidgetOpenHandler<MarkdownEditorWidget> {
    readonly id = MarkdownEditorWidgetFactory.ID;
    readonly label = 'Markdown Editor';
    readonly iconClass = 'codicon codicon-markdown';

    canHandle(uri: URI, _options?: WidgetOpenerOptions): number {
        const fileName = uri.path.base.toLowerCase();
        return fileName.endsWith('.md') || fileName.endsWith('.markdown') ? 500 : 0;
    }
}
