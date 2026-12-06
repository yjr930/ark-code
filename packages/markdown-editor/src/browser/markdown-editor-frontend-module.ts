import { OpenHandler, WidgetFactory } from '@theia/core/lib/browser';
import { ContainerModule } from '@theia/core/shared/inversify';
import { MarkdownEditorOpenHandler } from './markdown-editor-open-handler';
import { MarkdownEditorWidgetFactory } from './markdown-editor-widget-factory';
import '../../src/browser/style/markdown-editor.css';

export default new ContainerModule(bind => {
    bind(MarkdownEditorWidgetFactory).toSelf().inSingletonScope();
    bind(WidgetFactory).toService(MarkdownEditorWidgetFactory);

    bind(MarkdownEditorOpenHandler).toSelf().inSingletonScope();
    bind(OpenHandler).toService(MarkdownEditorOpenHandler);
});
