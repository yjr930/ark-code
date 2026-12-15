import { Disposable, URI } from '@theia/core/lib/common';
import { Message } from '@theia/core/shared/@lumino/messaging';
import * as React from '@theia/core/shared/react';
import { Navigatable, open, OpenerService, ReactWidget, SaveableSource } from '@theia/core/lib/browser';
import { PreferenceScope } from '@theia/core/lib/common/preferences/preference-scope';
import { PreferenceService } from '@theia/core/lib/common/preferences/preference-service';
import ReactMarkdown, { Components, defaultUrlTransform, ExtraProps } from 'react-markdown';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import { MarkdownBlockEditor, MarkdownBlockEditorCache } from './markdown-block-editor';
import { MarkdownDocumentModel } from './markdown-document-model';
import { MarkdownBlock } from './markdown-parser';
import type { MarkdownViewSwitcher } from './markdown-view-switcher';
import {
    DEFAULT_MARKDOWN_WIDTH_MODE,
    MARKDOWN_WIDTH_LABELS,
    MARKDOWN_WIDTH_MODES,
    MARKDOWN_WIDTH_PREFERENCE,
    MarkdownWidthMode,
    resolveMarkdownWidthMode
} from './markdown-width';

type ElementProps = React.HTMLAttributes<HTMLElement> & ExtraProps & { children?: React.ReactNode };

interface MarkdownEditorCacheEntry {
    id: string;
    cache: MarkdownBlockEditorCache;
}

type EditorCacheProvider = (editId: string) => MarkdownBlockEditorCache;

export class MarkdownEditorWidget extends ReactWidget implements SaveableSource, Navigatable {
    constructor(
        readonly uri: URI,
        readonly model: MarkdownDocumentModel,
        protected readonly openerService: OpenerService,
        protected readonly preferenceService: PreferenceService,
        protected readonly viewSwitcher: MarkdownViewSwitcher
    ) {
        super();
        this.addClass('arkcode-markdown-editor');
        this.node.tabIndex = 0;
        this.toDispose.push(model);
        this.toDispose.push(model.onDidChange(() => this.update()));
        this.toDispose.push(this.preferenceService.onPreferenceChanged(event => {
            if (event.preferenceName === MARKDOWN_WIDTH_PREFERENCE) {
                this.update();
            }
        }));
        this.update();
    }

    protected get widthMode(): MarkdownWidthMode {
        return resolveMarkdownWidthMode(this.preferenceService.get(MARKDOWN_WIDTH_PREFERENCE, DEFAULT_MARKDOWN_WIDTH_MODE));
    }

    protected setWidthMode(mode: MarkdownWidthMode): void {
        void this.preferenceService.set(MARKDOWN_WIDTH_PREFERENCE, mode, PreferenceScope.User);
    }

    get saveable(): MarkdownDocumentModel {
        return this.model;
    }

    getResourceUri(): URI {
        return this.uri;
    }

    createMoveToUri(resourceUri: URI): URI {
        return resourceUri;
    }

    protected override onActivateRequest(message: Message): void {
        super.onActivateRequest(message);
        const activeEditor = this.node.querySelector<HTMLElement>('.cm-content');
        (activeEditor ?? this.node).focus();
    }

    protected override render(): React.ReactNode {
        return (
            <div className='arkcode-markdown-page' data-markdown-width={this.widthMode}>
                <header className='arkcode-markdown-header'>
                    <div className='arkcode-markdown-file-heading'>
                        <span className='codicon codicon-markdown' />
                        <span>{this.title.label}</span>
                        {this.model.dirty && <span className='arkcode-markdown-dirty' title='Unsaved changes' />}
                    </div>
                    <div className='arkcode-markdown-header-actions'>
                        <div className='arkcode-markdown-width-switch' role='group' aria-label='Rendered width'>
                            {MARKDOWN_WIDTH_MODES.map(mode => (
                                <button
                                    key={mode}
                                    type='button'
                                    className={`arkcode-markdown-width-option${mode === this.widthMode ? ' active' : ''}`}
                                    aria-pressed={mode === this.widthMode}
                                    title={`${MARKDOWN_WIDTH_LABELS[mode]} width`}
                                    onClick={() => this.setWidthMode(mode)}
                                >
                                    {MARKDOWN_WIDTH_LABELS[mode]}
                                </button>
                            ))}
                        </div>
                        {this.model.externalChange && <span className='arkcode-markdown-external-change'>File changed on disk</span>}
                        <button type='button' className='theia-button secondary' onClick={() => void this.openSource()}>
                            <span className='codicon codicon-code' />
                            Open source
                        </button>
                        <button type='button' className='theia-button' disabled={!this.model.dirty || this.model.readOnly} onClick={() => void this.model.save()}>
                            <span className='codicon codicon-save' />
                            Save
                        </button>
                    </div>
                </header>
                <main className='arkcode-markdown-document'>
                    <MarkdownDocumentView model={this.model} openerService={this.openerService} />
                </main>
            </div>
        );
    }

    protected openSource(): Promise<void> {
        return this.viewSwitcher.switchToSource(this);
    }

    addDisposable(disposable: Disposable): void {
        this.toDispose.push(disposable);
    }
}

function MarkdownDocumentView({ model, openerService }: { model: MarkdownDocumentModel; openerService: OpenerService }): React.ReactElement {
    const activeEdit = model.activeEdit;
    const frontmatterBlock = model.blocks.find(block => block.type === 'yaml');
    const editorCacheRef = React.useRef<MarkdownEditorCacheEntry>();
    const getEditorCache = React.useCallback<EditorCacheProvider>(editId => {
        if (!editorCacheRef.current || editorCacheRef.current.id !== editId) {
            editorCacheRef.current = { id: editId, cache: {} };
        }
        return editorCacheRef.current.cache;
    }, []);
    const components = React.useMemo(
        () => createComponents(model, openerService, getEditorCache),
        [model, openerService, getEditorCache]
    );

    if (!model.source && !activeEdit) {
        return (
            <section className='arkcode-markdown-empty' onClick={event => activateEmptyDocumentFromEvent(event, model)}>
                <span className='codicon codicon-markdown' />
                <h2>Start writing</h2>
                <p>This Markdown file is empty.</p>
                <button type='button' className='theia-button' disabled={model.readOnly} onClick={() => model.activateEmptyDocument()}>Edit Markdown</button>
            </section>
        );
    }

    const activeBlock = activeEdit && activeEdit.id !== 'markdown-block:empty'
        ? model.blocks.find(block => block.id === activeEdit.id)
        : undefined;
    const activeBlockRendered = Boolean(activeBlock && activeBlock.type !== 'definition');

    return (
        <div className='arkcode-markdown-content'>
            {frontmatterBlock && renderFrontmatter(model, frontmatterBlock, getEditorCache)}
            <ReactMarkdown remarkPlugins={[remarkGfm, remarkFrontmatter]} components={components} urlTransform={transformMarkdownUrl}>
                {model.source}
            </ReactMarkdown>
            {activeEdit && !activeBlockRendered && (
                <section className='arkcode-markdown-block active arkcode-markdown-block-fallback'>
                    {renderEditor(model, activeEdit.id, activeEdit.source, getEditorCache(activeEdit.id))}
                </section>
            )}
        </div>
    );
}

function createComponents(model: MarkdownDocumentModel, openerService: OpenerService, getEditorCache: EditorCacheProvider): Components {
    const createBlockElement = (tagName: keyof React.JSX.IntrinsicElements) => {
        const Component = ({ node, children, ...props }: ElementProps): React.ReactElement => {
            const content = React.createElement(tagName, props, children);
            const block = findBlockForNode(model, node);
            return block ? renderBlock(model, block, content, getEditorCache) : content;
        };
        return Component;
    };

    return {
        p: createBlockElement('p') as Components['p'],
        h1: createBlockElement('h1') as Components['h1'],
        h2: createBlockElement('h2') as Components['h2'],
        h3: createBlockElement('h3') as Components['h3'],
        h4: createBlockElement('h4') as Components['h4'],
        h5: createBlockElement('h5') as Components['h5'],
        h6: createBlockElement('h6') as Components['h6'],
        blockquote: createBlockElement('blockquote') as Components['blockquote'],
        ul: createBlockElement('ul') as Components['ul'],
        ol: createBlockElement('ol') as Components['ol'],
        pre: createBlockElement('pre') as Components['pre'],
        table: createBlockElement('table') as Components['table'],
        hr: createBlockElement('hr') as Components['hr'],
        a: ({ node: _node, children, href, ...props }) => {
            const isAgentLink = href?.startsWith('agent:') ?? false;
            return (
                <a
                    {...props}
                    href={href}
                    target={isAgentLink ? undefined : '_blank'}
                    rel={isAgentLink ? undefined : 'noreferrer'}
                    onClick={event => {
                        if (isAgentLink && href) {
                            event.preventDefault();
                            void open(openerService, new URI(href));
                        }
                    }}
                >
                    {children}
                </a>
            );
        }
    };
}

function findBlockForNode(model: MarkdownDocumentModel, node: ElementProps['node']): MarkdownBlock | undefined {
    const start = node?.position?.start.offset;
    const end = node?.position?.end.offset;
    if (start === undefined || end === undefined) {
        return undefined;
    }
    const blocks = model.blocks;
    return blocks.find(candidate => candidate.from === start && candidate.to === end && candidate.type !== 'yaml')
        ?? blocks.find(candidate => candidate.from === start && candidate.type !== 'yaml');
}

function transformMarkdownUrl(url: string): string {
    return url.startsWith('agent:') ? url : defaultUrlTransform(url);
}

function renderFrontmatter(model: MarkdownDocumentModel, block: MarkdownBlock, getEditorCache: EditorCacheProvider): React.ReactElement {
    const active = model.activeEdit?.id === block.id;
    return (
        <section key={block.id} className={`arkcode-markdown-block arkcode-markdown-frontmatter${active ? ' active' : ''}`} onClick={event => activateBlockFromEvent(event, model, block)}>
            <div className='arkcode-markdown-frontmatter-label'>Properties</div>
            <pre>{block.source}</pre>
            <BlockEditButton active={active} onClick={() => active ? model.deactivateBlock() : model.activateBlock(block.id)} />
            {active && renderEditor(model, block.id, model.activeEdit?.source ?? block.source, getEditorCache(block.id))}
        </section>
    );
}

function renderBlock(model: MarkdownDocumentModel, block: MarkdownBlock, content: React.ReactNode, getEditorCache: EditorCacheProvider): React.ReactElement {
    const active = model.activeEdit?.id === block.id;
    return (
        <section key={block.id} className={`arkcode-markdown-block${active ? ' active' : ''}`} onClick={event => activateBlockFromEvent(event, model, block)}>
            <div className='arkcode-markdown-rendered-block'>{content}</div>
            <BlockEditButton active={active} onClick={() => active ? model.deactivateBlock() : model.activateBlock(block.id)} />
            {active && renderEditor(model, block.id, model.activeEdit?.source ?? block.source, getEditorCache(block.id))}
        </section>
    );
}

function renderEditor(model: MarkdownDocumentModel, editId: string, source: string, stateCache: MarkdownBlockEditorCache): React.ReactElement {
    return (
        <MarkdownBlockEditor
            key={editId}
            editId={editId}
            source={source}
            readOnly={model.readOnly}
            stateCache={stateCache}
            onChange={nextSource => model.updateActiveSource(nextSource)}
            onClose={() => model.deactivateBlock()}
            onSave={() => void model.save()}
        />
    );
}

function shouldIgnoreActivationClick(event: React.MouseEvent<HTMLElement>): boolean {
    if (event.defaultPrevented) {
        return true;
    }
    const target = event.target;
    if (target instanceof Element && target.closest('a, button, input, textarea, select, label, summary, [contenteditable="true"], [role="button"], .cm-editor, .arkcode-markdown-source-editor')) {
        return true;
    }
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && selection.toString().length > 0) {
        const container = event.currentTarget;
        const anchorNode = selection.anchorNode;
        const focusNode = selection.focusNode;
        if ((anchorNode && container.contains(anchorNode)) || (focusNode && container.contains(focusNode))) {
            return true;
        }
    }
    return false;
}

function activateBlockFromEvent(event: React.MouseEvent<HTMLElement>, model: MarkdownDocumentModel, block: MarkdownBlock): void {
    if (shouldIgnoreActivationClick(event)) {
        return;
    }
    model.activateBlock(block.id);
}

function activateEmptyDocumentFromEvent(event: React.MouseEvent<HTMLElement>, model: MarkdownDocumentModel): void {
    if (model.readOnly || shouldIgnoreActivationClick(event)) {
        return;
    }
    model.activateEmptyDocument();
}

function BlockEditButton({ active, onClick }: { active: boolean; onClick(): void }): React.ReactElement {
    return (
        <button
            type='button'
            className='arkcode-markdown-block-edit'
            title={active ? 'Close source editor' : 'Edit Markdown source'}
            aria-label={active ? 'Close source editor' : 'Edit Markdown source'}
            onClick={event => {
                event.stopPropagation();
                onClick();
            }}
        >
            <span className={`codicon codicon-${active ? 'chevron-up' : 'edit'}`} />
        </button>
    );
}
