import { ApplicationShell, SaveableWidget, Widget, WidgetManager } from '@theia/core/lib/browser';
import { EditorManager, EditorWidget } from '@theia/editor/lib/browser';
import { inject, injectable } from '@theia/core/shared/inversify';
import type { MarkdownEditorWidget } from './markdown-editor-widget';
import { MARKDOWN_EDITOR_WIDGET_ID } from './markdown-uri';

export const MarkdownViewSwitcher = Symbol('MarkdownViewSwitcher');

export interface MarkdownViewSwitcher {
    switchToSource(preview: MarkdownEditorWidget): Promise<void>;
    switchToPreview(editor: EditorWidget): Promise<void>;
}

@injectable()
export class MarkdownViewSwitcherImpl implements MarkdownViewSwitcher {
    @inject(ApplicationShell)
    protected readonly shell: ApplicationShell;

    @inject(EditorManager)
    protected readonly editorManager: EditorManager;

    @inject(WidgetManager)
    protected readonly widgetManager: WidgetManager;

    protected counter = 0;

    async switchToSource(preview: MarkdownEditorWidget): Promise<void> {
        if (preview.isDisposed) {
            return;
        }
        const uri = preview.uri;
        const editorWidget = await this.editorManager.createByUri(uri);
        if (preview.isDisposed) {
            await this.closeWidgetWithoutSaving(editorWidget);
            return;
        }
        const source = preview.model.source;
        const dirty = preview.model.dirty;
        const document = editorWidget.editor.document;
        if (source !== document.getText() && (dirty || !document.dirty)) {
            document.applySnapshot?.({ value: source });
        }
        await this.replaceWidget(preview, editorWidget);
    }

    async switchToPreview(editor: EditorWidget): Promise<void> {
        if (editor.isDisposed) {
            return;
        }
        const uri = editor.getResourceUri();
        if (!uri) {
            return;
        }
        const widgetOptions = {
            kind: 'navigatable',
            uri: uri.toString(),
            counter: this.nextCounter()
        };
        const previewWidget = await this.widgetManager.getOrCreateWidget<MarkdownEditorWidget>(MARKDOWN_EDITOR_WIDGET_ID, widgetOptions);
        if (editor.isDisposed) {
            await this.closeWidgetWithoutSaving(previewWidget);
            return;
        }
        if (!previewWidget.isDisposed) {
            previewWidget.model.adoptSource(editor.editor.document.getText());
        }
        await this.replaceWidget(editor, previewWidget);
    }

    protected nextCounter(): number {
        this.counter += 1;
        return this.counter;
    }

    protected async replaceWidget(current: Widget, next: Widget): Promise<void> {
        const area = this.shell.getAreaFor(current) ?? 'main';
        await this.shell.addWidget(next, { area, mode: 'tab-after', ref: current });
        await this.shell.activateWidget(next.id);
        await this.closeWidgetWithoutSaving(current);
    }

    protected async closeWidgetWithoutSaving(widget: Widget): Promise<void> {
        if (SaveableWidget.is(widget)) {
            await widget.closeWithoutSaving(false);
        } else {
            widget.close();
        }
    }
}
