import { Widget } from '@theia/core/lib/browser';
import { EditorWidget } from '@theia/editor/lib/browser';
import { inject, injectable } from '@theia/core/shared/inversify';
import { MarkdownEditorWidget } from './markdown-editor-widget';
import { MarkdownViewSwitcher } from './markdown-view-switcher';
import { isMarkdownUri } from './markdown-uri';
import type { TabIconAction, TabIconActionContribution } from '@arkcode/editor-app/lib/browser/tab-icon-action';

@injectable()
export class MarkdownTabIconAction implements TabIconActionContribution {
    readonly id = 'arkcode.markdown.tabIconAction';

    @inject(MarkdownViewSwitcher)
    protected readonly switcher: MarkdownViewSwitcher;

    resolve(widget: Widget): TabIconAction | undefined {
        if (widget instanceof MarkdownEditorWidget && isMarkdownUri(widget.uri)) {
            return {
                tooltip: 'Switch to source',
                execute: () => {
                    void this.switcher.switchToSource(widget);
                }
            };
        }
        if (widget instanceof EditorWidget && isMarkdownUri(widget.getResourceUri())) {
            return {
                tooltip: 'Switch to rendered view',
                execute: (target: Widget) => {
                    void this.switcher.switchToPreview(target instanceof EditorWidget ? target : widget);
                }
            };
        }
        return undefined;
    }
}
