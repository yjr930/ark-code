import { ResourceProvider, URI } from '@theia/core/lib/common';
import { PreferenceService } from '@theia/core/lib/common/preferences/preference-service';
import { LabelProvider, NavigatableWidgetOptions, OpenerService, WidgetFactory } from '@theia/core/lib/browser';
import { inject, injectable } from '@theia/core/shared/inversify';
import { MarkdownDocumentModel } from './markdown-document-model';
import { MarkdownEditorWidget } from './markdown-editor-widget';
import { MarkdownViewSwitcher } from './markdown-view-switcher';
import { MARKDOWN_EDITOR_WIDGET_ID } from './markdown-uri';

export interface MarkdownEditorWidgetOptions extends NavigatableWidgetOptions {
    counter?: number;
}

@injectable()
export class MarkdownEditorWidgetFactory implements WidgetFactory {
    static readonly ID = MARKDOWN_EDITOR_WIDGET_ID;
    readonly id = MarkdownEditorWidgetFactory.ID;

    @inject(ResourceProvider)
    protected readonly resourceProvider: ResourceProvider;

    @inject(LabelProvider)
    protected readonly labelProvider: LabelProvider;

    @inject(OpenerService)
    protected readonly openerService: OpenerService;

    @inject(PreferenceService)
    protected readonly preferenceService: PreferenceService;

    @inject(MarkdownViewSwitcher)
    protected readonly viewSwitcher: MarkdownViewSwitcher;

    async createWidget(options: MarkdownEditorWidgetOptions): Promise<MarkdownEditorWidget> {
        const uri = new URI(options.uri);
        const resource = await this.resourceProvider(uri);
        const model = new MarkdownDocumentModel(resource);
        await model.load();
        const widget = new MarkdownEditorWidget(uri, model, this.openerService, this.preferenceService, this.viewSwitcher);
        widget.id = options.counter === undefined
            ? `${MarkdownEditorWidgetFactory.ID}:${uri.toString()}`
            : `${MarkdownEditorWidgetFactory.ID}:${uri.toString()}:${options.counter}`;
        widget.title.closable = true;
        this.setLabels(widget, uri);
        widget.addDisposable(this.labelProvider.onDidChange(event => {
            if (event.affects(uri)) {
                this.setLabels(widget, uri);
            }
        }));
        return widget;
    }

    protected setLabels(widget: MarkdownEditorWidget, uri: URI): void {
        widget.title.label = this.labelProvider.getName(uri);
        widget.title.caption = uri.path.fsPath();
        widget.title.iconClass = 'codicon codicon-markdown';
    }
}
