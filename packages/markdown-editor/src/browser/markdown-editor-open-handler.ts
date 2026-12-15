import { URI } from '@theia/core/lib/common';
import { NavigatableWidgetOpenHandler, WidgetOpenerOptions } from '@theia/core/lib/browser';
import { injectable } from '@theia/core/shared/inversify';
import { MarkdownEditorWidget } from './markdown-editor-widget';
import { MarkdownEditorWidgetFactory } from './markdown-editor-widget-factory';
import { isMarkdownUri } from './markdown-uri';

@injectable()
export class MarkdownEditorOpenHandler extends NavigatableWidgetOpenHandler<MarkdownEditorWidget> {
    readonly id = MarkdownEditorWidgetFactory.ID;
    readonly label = 'Markdown Editor';
    readonly iconClass = 'codicon codicon-markdown';

    canHandle(uri: URI, _options?: WidgetOpenerOptions): number {
        return isMarkdownUri(uri) ? 500 : 0;
    }
}
