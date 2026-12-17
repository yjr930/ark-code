import { FrontendApplicationContribution, OpenHandler, WidgetFactory } from '@theia/core/lib/browser';
import { TabBarToolbarContribution } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { CommandContribution, MenuContribution } from '@theia/core/lib/common';
import { PreferenceContribution } from '@theia/core/lib/common/preferences/preference-schema';
import { ContainerModule } from '@theia/core/shared/inversify';
import { TabIconActionContribution } from '@arkcode/editor-app/lib/browser/tab-icon-action';
import { TabBarToolbarItemFilter } from '@arkcode/editor-app/lib/browser/ark-tab-bar-toolbar-registry';
import { MarkdownEditorOpenHandler } from './markdown-editor-open-handler';
import { MarkdownFindContribution } from './markdown-find-contribution';
import { MarkdownReferenceContribution, MarkdownReferenceService } from './markdown-reference-contribution';
import { MarkdownEditorWidgetFactory } from './markdown-editor-widget-factory';
import { MarkdownSwitchContribution } from './markdown-switch-contribution';
import { MarkdownTabIconAction } from './markdown-tab-icon-action';
import { MarkdownViewSwitcher, MarkdownViewSwitcherImpl } from './markdown-view-switcher';
import { markdownLineBreaksPreferenceSchema } from './markdown-line-breaks';
import { markdownTocSidePreferenceSchema } from './markdown-toc-side';
import { markdownTocWidthPreferenceSchema } from './markdown-toc-width';
import { markdownWidthPreferenceSchema } from './markdown-width';
import '../../src/browser/style/markdown-editor.css';

export default new ContainerModule(bind => {
    bind(PreferenceContribution).toConstantValue({ schema: markdownWidthPreferenceSchema });
    bind(PreferenceContribution).toConstantValue({ schema: markdownLineBreaksPreferenceSchema });
    bind(PreferenceContribution).toConstantValue({ schema: markdownTocSidePreferenceSchema });
    bind(PreferenceContribution).toConstantValue({ schema: markdownTocWidthPreferenceSchema });
    bind(MarkdownViewSwitcher).to(MarkdownViewSwitcherImpl).inSingletonScope();
    bind(MarkdownEditorWidgetFactory).toSelf().inSingletonScope();
    bind(WidgetFactory).toService(MarkdownEditorWidgetFactory);

    bind(MarkdownEditorOpenHandler).toSelf().inSingletonScope();
    bind(OpenHandler).toService(MarkdownEditorOpenHandler);

    bind(MarkdownTabIconAction).toSelf().inSingletonScope();
    bind(TabIconActionContribution).toService(MarkdownTabIconAction);

    bind(MarkdownSwitchContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(MarkdownSwitchContribution);
    bind(TabBarToolbarContribution).toService(MarkdownSwitchContribution);
    bind(TabBarToolbarItemFilter).toService(MarkdownSwitchContribution);
    bind(FrontendApplicationContribution).toService(MarkdownSwitchContribution);

    bind(MarkdownFindContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(MarkdownFindContribution);

    bind(MarkdownReferenceService).toSelf().inSingletonScope();
    bind(MarkdownReferenceContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(MarkdownReferenceContribution);
    bind(MenuContribution).toService(MarkdownReferenceContribution);
});
