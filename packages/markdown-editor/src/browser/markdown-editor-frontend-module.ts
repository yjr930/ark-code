import { OpenHandler, WidgetFactory } from '@theia/core/lib/browser';
import { PreferenceContribution } from '@theia/core/lib/common/preferences/preference-schema';
import { ContainerModule } from '@theia/core/shared/inversify';
import { MarkdownEditorOpenHandler } from './markdown-editor-open-handler';
import { MarkdownEditorWidgetFactory } from './markdown-editor-widget-factory';
import { markdownWidthPreferenceSchema } from './markdown-width';
import '../../src/browser/style/markdown-editor.css';

export default new ContainerModule(bind => {
    bind(PreferenceContribution).toConstantValue({ schema: markdownWidthPreferenceSchema });
    bind(MarkdownEditorWidgetFactory).toSelf().inSingletonScope();
    bind(WidgetFactory).toService(MarkdownEditorWidgetFactory);

    bind(MarkdownEditorOpenHandler).toSelf().inSingletonScope();
    bind(OpenHandler).toService(MarkdownEditorOpenHandler);
});
