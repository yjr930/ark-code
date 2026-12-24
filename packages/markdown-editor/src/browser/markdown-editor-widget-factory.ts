import { HomeDirectoryService } from '@arkcode/editor-app/lib/browser/home-directory';
import { ResourceProvider, URI } from '@theia/core/lib/common';
import { PreferenceService } from '@theia/core/lib/common/preferences/preference-service';
import { ContextMenuRenderer, LabelProvider, NavigatableWidgetOptions, OpenerService, WidgetFactory } from '@theia/core/lib/browser';
import { inject, injectable } from '@theia/core/shared/inversify';
import { MarkdownDocumentModel } from './markdown-document-model';
import { MarkdownReferenceService } from './markdown-reference-contribution';
import { MarkdownEditorWidget } from './markdown-editor-widget';
import { MARKDOWN_EDITOR_WIDGET_ID } from './markdown-uri';

export interface MarkdownEditorWidgetOptions extends Omit<NavigatableWidgetOptions, 'counter'> {
    counter?: number | string;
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

    @inject(MarkdownReferenceService)
    protected readonly referenceService: MarkdownReferenceService;

    @inject(ContextMenuRenderer)
    protected readonly contextMenuRenderer: ContextMenuRenderer;

    @inject(HomeDirectoryService)
    protected readonly homeDirectory: HomeDirectoryService;

    async createWidget(options: MarkdownEditorWidgetOptions): Promise<MarkdownEditorWidget> {
        const uri = new URI(options.uri);
        const resource = await this.resourceProvider(uri);
        const model = new MarkdownDocumentModel(resource);
        await model.load();
        const widget = new MarkdownEditorWidget(uri, model, this.openerService, this.preferenceService, this.referenceService, this.contextMenuRenderer, this.homeDirectory);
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
