import { Disposable } from '@theia/core/lib/common';
import { ContextMenuRenderer, NodeProps, TreeProps, TreeNode } from '@theia/core/lib/browser';
import { FileNavigatorModel, FileNavigatorWidget } from '@theia/navigator/lib/browser';
import { FileStatNode } from '@theia/filesystem/lib/browser/file-tree/file-tree';
import { inject, injectable } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { ExplorerInlineEditService } from './explorer-inline-edit';

/**
 * Explorer tree widget that renders the active inline edit input in place of the node caption.
 */
@injectable()
export class ArkFileNavigatorWidget extends FileNavigatorWidget {
    protected inlineEditor: ExplorerInlineEditService | undefined;
    protected inlineInput: HTMLInputElement | undefined;
    protected inlineInputKeyDownCleanup: (() => void) | undefined;
    protected finishingInlineEdit = false;

    constructor(
        @inject(TreeProps) props: TreeProps,
        @inject(FileNavigatorModel) model: FileNavigatorModel,
        @inject(ContextMenuRenderer) contextMenuRenderer: ContextMenuRenderer
    ) {
        super(props, model, contextMenuRenderer);
    }

    attachInlineEditor(service: ExplorerInlineEditService): void {
        this.inlineEditor = service;
        this.toDispose.push(service.onDidChange(() => this.update()));
        this.toDispose.push(Disposable.create(() => service.detachWidget(this)));
        service.attachWidget(this);
    }

    protected renderCaption(node: TreeNode, props: NodeProps): React.ReactNode {
        const state = this.inlineEditor?.state;
        if (state && FileStatNode.is(node) && node.uri.isEqual(state.uri)) {
            const attributes = this.getCaptionAttributes(node, props);
            const input = React.createElement('input', {
                key: `${state.kind}:${state.uri.toString()}`,
                className: 'arkcode-explorer-inline-input',
                defaultValue: state.initialName,
                ref: this.setInlineInput,
                onClick: (event: React.MouseEvent<HTMLInputElement>) => event.stopPropagation(),
                onDoubleClick: (event: React.MouseEvent<HTMLInputElement>) => event.stopPropagation(),
                onKeyUp: (event: React.KeyboardEvent<HTMLInputElement>) => event.stopPropagation(),
                onBlur: (event: React.FocusEvent<HTMLInputElement>) => {
                    void this.handleInlineBlur(event);
                }
            });
            return React.createElement('div', attributes, input);
        }
        return super.renderCaption(node, props);
    }

    protected readonly setInlineInput = (input: HTMLInputElement | null): void => {
        if (!input) {
            this.inlineInputKeyDownCleanup?.();
            this.inlineInputKeyDownCleanup = undefined;
            if (this.inlineInput) {
                this.inlineInput = undefined;
            }
            return;
        }
        if (this.inlineInput === input) {
            return;
        }
        this.inlineInputKeyDownCleanup?.();
        this.inlineInput = input;
        const listener = (event: KeyboardEvent) => this.handleInlineKeyDown(event, input);
        input.addEventListener('keydown', listener, true);
        this.inlineInputKeyDownCleanup = () => input.removeEventListener('keydown', listener, true);
        const state = this.inlineEditor?.state;
        input.focus();
        if (state && state.selectionEnd > 0) {
            input.setSelectionRange(0, state.selectionEnd);
        } else {
            input.select();
        }
    };

    protected handleInlineKeyDown(event: KeyboardEvent, input: HTMLInputElement): void {
        event.stopPropagation();
        if (event.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === 'Enter') {
            event.preventDefault();
            void this.finishInlineEdit('commit', input);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            void this.finishInlineEdit('cancel');
        }
    }

    protected async handleInlineBlur(event: React.FocusEvent<HTMLInputElement>): Promise<void> {
        if (this.finishingInlineEdit) {
            return;
        }
        const state = this.inlineEditor?.state;
        if (!state) {
            return;
        }
        await this.finishInlineEdit('commit', event.currentTarget);
    }

    protected async finishInlineEdit(action: 'commit' | 'cancel', input?: HTMLInputElement): Promise<void> {
        if (this.finishingInlineEdit) {
            return;
        }
        const service = this.inlineEditor;
        const state = service?.state;
        if (!service || !state) {
            return;
        }
        this.finishingInlineEdit = true;
        try {
            if (action === 'cancel') {
                await service.cancel();
            } else {
                const value = input ? input.value : state.initialName;
                const error = await service.commit(value);
                if (error) {
                    void this.messageService.warn(error);
                    if (service.state) {
                        this.inlineInput?.focus();
                    }
                }
            }
        } finally {
            this.finishingInlineEdit = false;
        }
    }
}
