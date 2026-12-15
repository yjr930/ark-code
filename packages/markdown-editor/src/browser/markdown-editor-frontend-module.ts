import { OpenHandler, WidgetFactory } from '@theia/core/lib/browser';
import { TabBarToolbarContribution } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { CommandContribution } from '@theia/core/lib/common';
import { PreferenceContribution } from '@theia/core/lib/common/preferences/preference-schema';
import { ContainerModule } from '@theia/core/shared/inversify';
import { MarkdownEditorOpenHandler } from './markdown-editor-open-handler';
import { MarkdownEditorWidgetFactory } from './markdown-editor-widget-factory';
import { MarkdownSwitchContribution } from './markdown-switch-contribution';
import { MarkdownViewSwitcher, MarkdownViewSwitcherImpl } from './markdown-view-switcher';
import { markdownWidthPreferenceSchema } from './markdown-width';
import '../../src/browser/style/markdown-editor.css';

export default new ContainerModule(bind => {
    bind(PreferenceContribution).toConstantValue({ schema: markdownWidthPreferenceSchema });
    bind(MarkdownViewSwitcher).to(MarkdownViewSwitcherImpl).inSingletonScope();
    bind(MarkdownEditorWidgetFactory).toSelf().inSingletonScope();
    bind(WidgetFactory).toService(MarkdownEditorWidgetFactory);

    bind(MarkdownEditorOpenHandler).toSelf().inSingletonScope();
    bind(OpenHandler).toService(MarkdownEditorOpenHandler);

    bind(MarkdownSwitchContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(MarkdownSwitchContribution);
    bind(TabBarToolbarContribution).toService(MarkdownSwitchContribution);
});
