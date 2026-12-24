import { HomeDirectoryService } from '@arkcode/editor-app/lib/browser/home-directory';
import { imageEndpointUrl } from '@arkcode/editor-app/lib/browser/image-preview-url';
import { Disposable, Emitter, Event, URI } from '@theia/core/lib/common';
import { Message } from '@theia/core/shared/@lumino/messaging';
import * as React from '@theia/core/shared/react';
import { ContextMenuRenderer, Navigatable, open, OpenerService, ReactWidget, SaveableSource } from '@theia/core/lib/browser';
import { FileRevealTarget } from '@arkcode/app-bar/lib/browser/file-reveal-service';
import { PreferenceScope } from '@theia/core/lib/common/preferences/preference-scope';
import { PreferenceService } from '@theia/core/lib/common/preferences/preference-service';
import ReactMarkdown, { Components, defaultUrlTransform, ExtraProps } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import { MarkdownBlockEditor, MarkdownBlockEditorCache } from './markdown-block-editor';
import { MarkdownDocumentModel } from './markdown-document-model';
import { collectRenderedText } from './markdown-find';
import { MarkdownFindBar } from './markdown-find-bar';
import { DEFAULT_MARKDOWN_LINE_BREAKS, MARKDOWN_LINE_BREAKS_PREFERENCE, resolveMarkdownLineBreaks } from './markdown-line-breaks';
import { resolveMarkdownLink, revealMarkdownFragment } from './markdown-links';
import { MermaidDiagram, mermaidCodeFromNode } from './markdown-mermaid';
import { MarkdownOutlineEntry, parseMarkdownOutline } from './markdown-outline';
import { MarkdownOutlinePanel } from './markdown-outline-panel';
import { MarkdownBlock } from './markdown-parser';
import { blockAtOffset, offsetAtPosition } from './markdown-reference';
import { MarkdownReferenceSelection, MarkdownReferenceService } from './markdown-reference-contribution';
import { DEFAULT_MARKDOWN_TOC_SIDE, MARKDOWN_TOC_SIDE_PREFERENCE, MarkdownTocSide, resolveMarkdownTocSide } from './markdown-toc-side';
import { DEFAULT_MARKDOWN_TOC_WIDTH, MARKDOWN_TOC_WIDTH_PREFERENCE, resolveMarkdownTocWidth } from './markdown-toc-width';
import { MarkdownViewMenu } from './markdown-view-menu';
import {
    DEFAULT_MARKDOWN_WIDTH_MODE,
    MARKDOWN_WIDTH_PREFERENCE,
    MarkdownWidthMode,
    resolveMarkdownWidthMode
} from './markdown-width';

type ElementProps = React.HTMLAttributes<HTMLElement> & ExtraProps & { children?: React.ReactNode };

const PLUGINS_WITH_BREAKS = [remarkGfm, remarkFrontmatter, remarkBreaks];
const PLUGINS_WITHOUT_BREAKS = [remarkGfm, remarkFrontmatter];

interface MarkdownEditorCacheEntry {
    id: string;
    cache: MarkdownBlockEditorCache;
}

type EditorCacheProvider = (editId: string) => MarkdownBlockEditorCache;

interface MarkdownEditorPageProps {
    model: MarkdownDocumentModel;
    homePath?: string;
    openerService: OpenerService;
    widthMode: MarkdownWidthMode;
    lineBreaks: boolean;
    tocSide: MarkdownTocSide;
    tocWidth: number;
    dirty: boolean;
    externalChange: boolean;
    readOnly: boolean;
    onSelectWidth(mode: MarkdownWidthMode): void;
    onToggleLineBreaks(enabled: boolean): void;
    onSelectTocSide(side: MarkdownTocSide): void;
    onSelectTocWidth(width: number): void;
    onSave(): void;
    onDidRequestFind: Event<void>;
    onFocusEditor(): void;
    onContextMenu?: (event: React.MouseEvent<HTMLDivElement>) => void;
}

export class MarkdownEditorWidget extends ReactWidget implements SaveableSource, Navigatable {
    protected readonly findRequestEmitter = new Emitter<void>();
    readonly onDidRequestFind: Event<void>;
    protected revealHighlightTimer: ReturnType<typeof setTimeout> | undefined;
    protected homePath: string | undefined;

    constructor(
        readonly uri: URI,
        readonly model: MarkdownDocumentModel,
        protected readonly openerService: OpenerService,
        protected readonly preferenceService: PreferenceService,
        protected readonly referenceService: MarkdownReferenceService,
        protected readonly contextMenuRenderer: ContextMenuRenderer,
        protected readonly homeDirectory: HomeDirectoryService
    ) {
        super();
        this.addClass('arkcode-markdown-editor');
        this.node.tabIndex = 0;
        this.onDidRequestFind = this.findRequestEmitter.event;
        this.toDispose.push(this.findRequestEmitter);
        this.toDispose.push(model);
        this.toDispose.push(model.onDidChange(() => this.update()));
        this.toDispose.push(this.preferenceService.onPreferenceChanged(event => {
            if (event.preferenceName === MARKDOWN_WIDTH_PREFERENCE || event.preferenceName === MARKDOWN_LINE_BREAKS_PREFERENCE || event.preferenceName === MARKDOWN_TOC_SIDE_PREFERENCE || event.preferenceName === MARKDOWN_TOC_WIDTH_PREFERENCE) {
                this.update();
            }
        }));
        this.update();
        void this.homeDirectory.path().then(path => {
            if (path) {
                this.homePath = path;
                if (!this.isDisposed) {
                    this.update();
                }
            }
        });
    }

    protected get widthMode(): MarkdownWidthMode {
        return resolveMarkdownWidthMode(this.preferenceService.get(MARKDOWN_WIDTH_PREFERENCE, DEFAULT_MARKDOWN_WIDTH_MODE));
    }

    protected setWidthMode(mode: MarkdownWidthMode): void {
        void this.preferenceService.set(MARKDOWN_WIDTH_PREFERENCE, mode, PreferenceScope.User);
    }

    protected get lineBreaks(): boolean {
        return resolveMarkdownLineBreaks(this.preferenceService.get(MARKDOWN_LINE_BREAKS_PREFERENCE, DEFAULT_MARKDOWN_LINE_BREAKS));
    }

    protected setLineBreaks(enabled: boolean): void {
        void this.preferenceService.set(MARKDOWN_LINE_BREAKS_PREFERENCE, enabled, PreferenceScope.User);
    }

    protected get tocSide(): MarkdownTocSide {
        return resolveMarkdownTocSide(this.preferenceService.get(MARKDOWN_TOC_SIDE_PREFERENCE, DEFAULT_MARKDOWN_TOC_SIDE));
    }

    protected setTocSide(side: MarkdownTocSide): void {
        void this.preferenceService.set(MARKDOWN_TOC_SIDE_PREFERENCE, side, PreferenceScope.User);
    }

    protected get tocWidth(): number {
        return resolveMarkdownTocWidth(this.preferenceService.get(MARKDOWN_TOC_WIDTH_PREFERENCE, DEFAULT_MARKDOWN_TOC_WIDTH));
    }

    protected setTocWidth(width: number): void {
        void this.preferenceService.set(MARKDOWN_TOC_WIDTH_PREFERENCE, width, PreferenceScope.User);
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
        this.focusEditor();
    }

    focusEditor(): void {
        const activeEditor = this.node.querySelector<HTMLElement>('.cm-content');
        (activeEditor ?? this.node).focus();
    }

    revealFind(): void {
        this.findRequestEmitter.fire();
    }

    protected override render(): React.ReactNode {
        return (
            <MarkdownEditorPage
                model={this.model}
                homePath={this.homePath}
                openerService={this.openerService}
                widthMode={this.widthMode}
                lineBreaks={this.lineBreaks}
                tocSide={this.tocSide}
                tocWidth={this.tocWidth}
                dirty={this.model.dirty}
                externalChange={this.model.externalChange}
                readOnly={this.model.readOnly}
                onSelectWidth={mode => this.setWidthMode(mode)}
                onToggleLineBreaks={enabled => this.setLineBreaks(enabled)}
                onSelectTocSide={side => this.setTocSide(side)}
                onSelectTocWidth={width => this.setTocWidth(width)}
                onSave={() => void this.model.save()}
                onDidRequestFind={this.onDidRequestFind}
                onFocusEditor={() => this.focusEditor()}
                onContextMenu={event => this.handleContextMenu(event)}
            />
        );
    }

    addDisposable(disposable: Disposable): void {
        this.toDispose.push(disposable);
    }

    protected handleContextMenu(event: React.MouseEvent<HTMLDivElement>): void {
        const targetElement = event.target instanceof Element ? event.target : elementFromNode(event.target as Node | null);
        const anchor = targetElement?.closest<HTMLAnchorElement>('a[href]');
        const link = anchor && !anchor.closest('.arkcode-markdown-source-editor')
            ? (anchor.getAttribute('href') ?? undefined)
            : undefined;
        let selectionData: MarkdownReferenceSelection | undefined;
        const selection = window.getSelection();
        if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
            const quote = selection.toString();
            const anchorElement = elementFromNode(selection.anchorNode);
            if (quote.length > 0 && !anchorElement?.closest('.arkcode-markdown-source-editor')) {
                const anchorBlock = anchorElement?.closest<HTMLElement>('.arkcode-markdown-block[data-block-id]');
                const anchorBlockId = anchorBlock?.getAttribute('data-block-id');
                if (anchorBlockId) {
                    const focusElement = elementFromNode(selection.focusNode);
                    const focusBlock = focusElement?.closest<HTMLElement>('.arkcode-markdown-block[data-block-id]');
                    const focusBlockId = focusBlock?.getAttribute('data-block-id') ?? anchorBlockId;
                    selectionData = { quote, anchorBlockId, focusBlockId };
                }
            }
        }
        if (selectionData) {
            this.referenceService.captureFromSelection(this, selectionData);
        } else {
            this.referenceService.set(undefined);
        }
        this.referenceService.setLink(link);
        if (!selectionData && link === undefined) {
            return;
        }
        event.preventDefault();
        this.contextMenuRenderer.render({
            menuPath: ['arkcode_markdown_context_menu'],
            anchor: { x: event.clientX, y: event.clientY },
            context: this.node
        });
    }

    revealReference(target: FileRevealTarget): boolean {
        let blockElement: HTMLElement | null = null;
        if (target.blockId) {
            blockElement = this.findBlockElement(target.blockId);
        } else {
            const position = target.range?.start;
            const offset = position
                ? offsetAtPosition(this.model.source, position.line, position.column)
                : 0;
            const block = blockAtOffset(this.model.blocks, this.model.source, offset);
            if (block) {
                blockElement = this.findBlockElement(block.id);
            }
        }
        if (!blockElement) {
            return false;
        }
        blockElement.scrollIntoView({ block: 'center' });
        const quote = target.quote?.trim();
        if (quote) {
            const content = blockElement.querySelector<HTMLElement>('.arkcode-markdown-rendered-block') ?? blockElement;
            const range = findRenderedQuoteRange(content, quote);
            if (range) {
                this.applyReferenceHighlight(range);
            }
        }
        return true;
    }

    protected findBlockElement(blockId: string): HTMLElement | null {
        const escape = typeof CSS !== 'undefined'
            ? (CSS as unknown as { escape?: (value: string) => string }).escape
            : undefined;
        if (typeof escape === 'function') {
            const found = this.node.querySelector<HTMLElement>(`section[data-block-id="${escape(blockId)}"]`);
            if (found) {
                return found;
            }
        }
        const candidates = this.node.querySelectorAll<HTMLElement>('section.arkcode-markdown-block[data-block-id]');
        for (const candidate of Array.from(candidates)) {
            if (candidate.getAttribute('data-block-id') === blockId) {
                return candidate;
            }
        }
        return null;
    }

    protected applyReferenceHighlight(range: Range): void {
        const registry = (globalThis.CSS as unknown as {
            highlights?: { set(name: string, value: Highlight): void; delete(name: string): void };
        } | undefined)?.highlights;
        if (!registry || typeof Highlight === 'undefined') {
            return;
        }
        if (this.revealHighlightTimer !== undefined) {
            clearTimeout(this.revealHighlightTimer);
        }
        registry.delete('arkcode-markdown-reference');
        registry.set('arkcode-markdown-reference', new Highlight(range));
        this.revealHighlightTimer = setTimeout(() => {
            registry.delete('arkcode-markdown-reference');
            this.revealHighlightTimer = undefined;
        }, 3000);
    }
}

function MarkdownEditorPage(props: MarkdownEditorPageProps): React.ReactElement {
    const { model, homePath, openerService, widthMode, lineBreaks, tocSide, tocWidth, dirty, externalChange, readOnly, onSelectWidth, onToggleLineBreaks, onSelectTocSide, onSelectTocWidth, onSave, onDidRequestFind, onFocusEditor, onContextMenu } = props;
    const [findOpen, setFindOpen] = React.useState(false);
    const [outlineWidth, setOutlineWidth] = React.useState(tocWidth);
    React.useEffect(() => {
        setOutlineWidth(tocWidth);
    }, [tocWidth]);
    const [findRequest, setFindRequest] = React.useState(0);
    const [outlineOpen, setOutlineOpen] = React.useState(false);
    const outline = React.useMemo(() => parseMarkdownOutline(model.source), [model.source]);
    const pageRef = React.useRef<HTMLDivElement>(null);
    React.useEffect(() => {
        const disposable = onDidRequestFind(() => {
            setFindOpen(true);
            setFindRequest(count => count + 1);
        });
        return () => disposable.dispose();
    }, [onDidRequestFind]);
    const closeFind = React.useCallback(() => {
        setFindOpen(false);
        onFocusEditor();
    }, [onFocusEditor]);
    const toggleTocSide = React.useCallback(() => {
        onSelectTocSide(tocSide === 'left' ? 'right' : 'left');
    }, [onSelectTocSide, tocSide]);
    const selectOutlineEntry = React.useCallback((entry: MarkdownOutlineEntry) => {
        const page = pageRef.current;
        if (!page) {
            return;
        }
        const heading = page.querySelector<HTMLElement>(`.arkcode-markdown-content [data-markdown-outline-offset="${entry.offset}"]`);
        if (!heading) {
            return;
        }
        const scroller = heading.closest<HTMLElement>('.arkcode-markdown-document');
        if (!scroller) {
            heading.scrollIntoView({ block: 'start' });
            return;
        }
        const rect = heading.getBoundingClientRect();
        const scrollerRect = scroller.getBoundingClientRect();
        scroller.scrollTop += rect.top - scrollerRect.top - 24;
    }, []);
    return (
        <div ref={pageRef} className='arkcode-markdown-page' data-markdown-width={widthMode}>
            <header className='arkcode-markdown-header'>
                <div className='arkcode-markdown-toolbar'>
                    <button
                        type='button'
                        className='arkcode-markdown-toolbar-button'
                        disabled={!dirty || readOnly}
                        title='Save'
                        aria-label='Save'
                        onClick={onSave}
                    >
                        <span className='codicon codicon-save' aria-hidden='true' />
                    </button>
                    <button
                        type='button'
                        className={`arkcode-markdown-toolbar-button${outlineOpen ? ' active' : ''}`}
                        aria-pressed={outlineOpen}
                        title={outlineOpen ? 'Hide contents' : 'Show contents'}
                        aria-label={outlineOpen ? 'Hide contents' : 'Show contents'}
                        onClick={() => setOutlineOpen(open => !open)}
                    >
                        <span className='codicon codicon-list-tree' aria-hidden='true' />
                    </button>
                    <MarkdownViewMenu widthMode={widthMode} lineBreaks={lineBreaks} onSelectWidth={onSelectWidth} onToggleLineBreaks={onToggleLineBreaks} />
                </div>
                <div className='arkcode-markdown-status'>
                    {dirty && <span className='arkcode-markdown-dirty' title='Unsaved changes' aria-label='Unsaved changes' />}
                    {externalChange && <span className='arkcode-markdown-external-change'>File changed on disk</span>}
                </div>
            </header>
            <div className='arkcode-markdown-body'>
                {outlineOpen && tocSide === 'left' && (
                    <MarkdownOutlinePanel
                        entries={outline}
                        side={tocSide}
                        width={outlineWidth}
                        onToggleSide={toggleTocSide}
                        onSelectEntry={selectOutlineEntry}
                        onWidthPreview={width => setOutlineWidth(width)}
                        onWidthCommit={width => {
                            setOutlineWidth(width);
                            onSelectTocWidth(width);
                        }}
                    />
                )}
                <main className='arkcode-markdown-document'>
                    <MarkdownDocumentView model={model} homePath={homePath} openerService={openerService} lineBreaks={lineBreaks} onContextMenu={onContextMenu} />
                </main>
                {outlineOpen && tocSide === 'right' && (
                    <MarkdownOutlinePanel
                        entries={outline}
                        side={tocSide}
                        width={outlineWidth}
                        onToggleSide={toggleTocSide}
                        onSelectEntry={selectOutlineEntry}
                        onWidthPreview={width => setOutlineWidth(width)}
                        onWidthCommit={width => {
                            setOutlineWidth(width);
                            onSelectTocWidth(width);
                        }}
                    />
                )}
            </div>
            <MarkdownFindBar open={findOpen} pageRef={pageRef} requestKey={findRequest} onClose={closeFind} />
        </div>
    );
}

function MarkdownDocumentView({ model, homePath, openerService, lineBreaks, onContextMenu }: { model: MarkdownDocumentModel; homePath?: string; openerService: OpenerService; lineBreaks: boolean; onContextMenu?: (event: React.MouseEvent<HTMLDivElement>) => void }): React.ReactElement {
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
        () => createComponents(model, openerService, getEditorCache, homePath),
        [model, openerService, getEditorCache, homePath]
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

    const activeBlock = activeEdit && activeEdit.kind === 'block' && activeEdit.id !== 'markdown-block:empty'
        ? model.blocks.find(block => block.id === activeEdit.id)
        : undefined;
    const activeBlockRendered = Boolean(activeBlock && activeBlock.type !== 'definition');

    return (
        <div className='arkcode-markdown-content' onContextMenu={onContextMenu}>
            {frontmatterBlock && renderFrontmatter(model, frontmatterBlock, getEditorCache)}
            <ReactMarkdown remarkPlugins={lineBreaks ? PLUGINS_WITH_BREAKS : PLUGINS_WITHOUT_BREAKS} components={components} urlTransform={transformMarkdownUrl}>
                {model.source}
            </ReactMarkdown>
            {activeEdit && activeEdit.kind === 'block' && !activeBlockRendered && (
                <section className='arkcode-markdown-block active arkcode-markdown-block-fallback'>
                    {renderEditor(model, activeEdit.id, activeEdit.source, getEditorCache(activeEdit.id), activeEdit.label)}
                </section>
            )}
        </div>
    );
}

function createComponents(model: MarkdownDocumentModel, openerService: OpenerService, getEditorCache: EditorCacheProvider, homePath?: string): Components {
    const TableRowContext = React.createContext<{ from: number; editButton?: React.ReactNode } | undefined>(undefined);
    const createBlockElement = (tagName: keyof React.JSX.IntrinsicElements) => {
        const Component = ({ node, children, ...props }: ElementProps): React.ReactElement => {
            const content = React.createElement(tagName, props, children);
            const block = findBlockForNode(model, node);
            return block ? renderBlock(model, block, content, getEditorCache) : content;
        };
        return Component;
    };
    const createHeadingElement = (tagName: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6') => {
        const Component = ({ node, children, ...props }: ElementProps): React.ReactElement => {
            const offset = node?.position?.start.offset;
            const headingProps = offset === undefined ? props : { ...props, 'data-markdown-outline-offset': offset };
            const content = React.createElement(tagName, headingProps, children);
            const block = findBlockForNode(model, node);
            return block ? renderBlock(model, block, content, getEditorCache) : content;
        };
        return Component;
    };
    const Pre = ({ node, children, ...props }: ElementProps): React.ReactElement => {
        const mermaidCode = mermaidCodeFromNode(node);
        const block = findBlockForNode(model, node);
        if (mermaidCode !== undefined) {
            const content = <MermaidDiagram code={mermaidCode} />;
            return block ? renderBlock(model, block, content, getEditorCache) : content;
        }
        const content = React.createElement('pre', props, children);
        return block ? renderBlock(model, block, content, getEditorCache) : content;
    };
    const ListItem = ({ node, children, ...props }: ElementProps): React.ReactElement => {
        const range = nodeSourceRange(node);
        const activeEdit = model.activeEdit;
        const active = Boolean(range && activeEdit?.kind === 'list-item' && activeEdit.anchorFrom === range.from);
        const editButton = range ? (
            <EntryEditButton
                className='arkcode-markdown-item-edit'
                active={active}
                title={active ? 'Close list item editor' : 'Edit list item'}
                onClick={() => {
                    if (active) {
                        model.deactivateBlock();
                    } else if (range) {
                        model.activateEntry('list-item', { from: range.from, to: range.to, anchorFrom: range.from });
                    }
                }}
            />
        ) : undefined;
        return (
            <li {...props} className={joinClasses('arkcode-markdown-list-item', active && 'arkcode-markdown-entry-active', props.className)}>
                {editButton}
                {children}
                {active && activeEdit && renderEditor(model, activeEdit.id, activeEdit.source, getEditorCache(activeEdit.id), activeEdit.label)}
            </li>
        );
    };
    const TableRow = ({ node, children, ...props }: ElementProps): React.ReactElement => {
        const range = nodeSourceRange(node);
        const activeEdit = model.activeEdit;
        const active = Boolean(range && activeEdit?.kind === 'table-row' && activeEdit.anchorFrom === range.from);
        const cellActiveInRow = Boolean(range && activeEdit?.kind === 'table-cell' && activeEdit.anchorFrom >= range.from && activeEdit.anchorFrom <= range.to);
        const activeEditor = (active || cellActiveInRow) && activeEdit ? renderEditor(model, activeEdit.id, activeEdit.source, getEditorCache(activeEdit.id), activeEdit.label) : undefined;
        const editButton = range ? (
            <EntryEditButton
                className='arkcode-markdown-row-edit'
                active={active}
                title={active ? 'Close table row editor' : 'Edit table row'}
                onClick={() => {
                    if (active) {
                        model.deactivateBlock();
                    } else if (range) {
                        model.activateEntry('table-row', { from: range.from, to: range.to, anchorFrom: range.from });
                    }
                }}
            />
        ) : undefined;
        return (
            <TableRowContext.Provider value={range ? { from: range.from, editButton } : undefined}>
                <tr {...props} className={joinClasses('arkcode-markdown-table-row', active && 'arkcode-markdown-entry-active', props.className)}>
                    {children}
                </tr>
                {activeEditor && (
                    <tr className='arkcode-markdown-table-editor-row'>
                        <td className='arkcode-markdown-table-editor-cell' colSpan={Math.max(1, React.Children.toArray(children).length)}>
                            {activeEditor}
                        </td>
                    </tr>
                )}
            </TableRowContext.Provider>
        );
    };
    const createTableCell = (tagName: 'td' | 'th') => {
        const Component = ({ node, children, ...props }: ElementProps): React.ReactElement => {
            const row = React.useContext(TableRowContext);
            const range = nodeSourceRange(node);
            const contentRange = range ? tableCellContentRange(model.source, range) : undefined;
            const activeEdit = model.activeEdit;
            const active = Boolean(range && activeEdit?.kind === 'table-cell' && activeEdit.anchorFrom === range.from);
            const isFirstCell = Boolean(row && range && row.from === range.from);
            const editButton = range && contentRange ? (
                <EntryEditButton
                    className='arkcode-markdown-cell-edit'
                    active={active}
                    title={active ? 'Close table cell editor' : 'Edit table cell'}
                    onClick={() => {
                        if (active) {
                            model.deactivateBlock();
                        } else if (range && contentRange) {
                            model.activateEntry('table-cell', { from: contentRange.from, to: contentRange.to, anchorFrom: range.from });
                        }
                    }}
                />
            ) : undefined;
            return React.createElement(
                tagName,
                { ...props, className: joinClasses('arkcode-markdown-table-cell', active && 'arkcode-markdown-entry-active', props.className) },
                isFirstCell && row?.editButton,
                editButton,
                children
            );
        };
        return Component;
    };
    return {
        p: createBlockElement('p') as Components['p'],
        h1: createHeadingElement('h1') as Components['h1'],
        h2: createHeadingElement('h2') as Components['h2'],
        h3: createHeadingElement('h3') as Components['h3'],
        h4: createHeadingElement('h4') as Components['h4'],
        h5: createHeadingElement('h5') as Components['h5'],
        h6: createHeadingElement('h6') as Components['h6'],
        blockquote: createBlockElement('blockquote') as Components['blockquote'],
        ul: createBlockElement('ul') as Components['ul'],
        ol: createBlockElement('ol') as Components['ol'],
        pre: Pre as Components['pre'],
        table: createBlockElement('table') as Components['table'],
        li: ListItem as Components['li'],
        tr: TableRow as Components['tr'],
        td: createTableCell('td') as Components['td'],
        th: createTableCell('th') as Components['th'],
        hr: createBlockElement('hr') as Components['hr'],
        a: ({ node: _node, children, href, ...props }) => {
            const target = href ? resolveMarkdownLink(model.resource.uri, href, homePath) : { kind: 'none' as const };
            if (target.kind === 'external') {
                return (
                    <a {...props} href={href} target='_blank' rel='noreferrer'>
                        {children}
                    </a>
                );
            }
            if (target.kind === 'fragment') {
                return (
                    <a
                        {...props}
                        href={'#' + target.fragment}
                        onClick={event => {
                            event.preventDefault();
                            const root = event.currentTarget.closest<HTMLElement>('.arkcode-markdown-content');
                            if (root) {
                                revealMarkdownFragment(root, target.fragment);
                            }
                        }}
                    >
                        {children}
                    </a>
                );
            }
            if (target.kind === 'uri') {
                const openTarget = () => {
                    void open(openerService, target.uri);
                };
                return (
                    <a
                        {...props}
                        href={target.uri.toString()}
                        onClick={event => {
                            event.preventDefault();
                            openTarget();
                        }}
                        onAuxClick={event => {
                            if (event.button === 1) {
                                event.preventDefault();
                                openTarget();
                            }
                        }}
                    >
                        {children}
                    </a>
                );
            }
            return (
                <a {...props} onClick={event => event.preventDefault()}>
                    {children}
                </a>
            );
        },
        img: (({ node: _node, src, alt, ...props }: React.ImgHTMLAttributes<HTMLImageElement> & ExtraProps) => {
            if (typeof src === 'string') {
                return <img {...props} src={resolveMarkdownImageSource(model.resource.uri, src, homePath)} alt={alt || 'Image'} loading='lazy' />;
            }
            return <img {...props} alt={alt || 'Image'} loading='lazy' />;
        }) as Components['img']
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

interface SourceRange {
    from: number;
    to: number;
}

function nodeSourceRange(node: ElementProps['node']): SourceRange | undefined {
    const start = node?.position?.start.offset;
    const end = node?.position?.end.offset;
    if (typeof start !== 'number' || typeof end !== 'number' || end <= start) {
        return undefined;
    }
    return { from: start, to: end };
}

function tableCellContentRange(source: string, range: SourceRange): SourceRange {
    let start = range.from;
    let end = range.to;
    if (source[start] === '|') {
        start += 1;
    }
    if (end > start && source[end - 1] === '|') {
        end -= 1;
    }
    while (start < end && /\s/.test(source[start])) {
        start += 1;
    }
    while (end > start && /\s/.test(source[end - 1])) {
        end -= 1;
    }
    return { from: start, to: end };
}

function joinClasses(...values: Array<string | false | undefined>): string {
    return values.filter(Boolean).join(' ');
}

export function resolveMarkdownImageSource(documentUri: URI, source: string, homePath?: string): string {
    const target = resolveMarkdownLink(documentUri, source, homePath);
    if (target.kind === 'uri' && target.uri.scheme === 'file') {
        return imageEndpointUrl(target.uri);
    }
    return source;
}

function transformMarkdownUrl(url: string, key: string): string {
    if (key === 'src' && url.startsWith('data:image/')) {
        return url;
    }
    if (url.startsWith('agent:') || url.startsWith('file:') || /^[a-zA-Z]:[\\/]/.test(url)) {
        return url;
    }
    return defaultUrlTransform(url);
}

function renderFrontmatter(model: MarkdownDocumentModel, block: MarkdownBlock, getEditorCache: EditorCacheProvider): React.ReactElement {
    const active = model.activeEdit?.id === block.id;
    return (
        <section key={block.id} data-block-id={block.id} className={`arkcode-markdown-block arkcode-markdown-frontmatter${active ? ' active' : ''}`}>
            <div className='arkcode-markdown-frontmatter-label'>Properties</div>
            <pre>{block.source}</pre>
            <BlockEditButton active={active} onClick={() => active ? model.deactivateBlock() : model.activateBlock(block.id)} />
            {active && renderEditor(model, block.id, model.activeEdit?.source ?? block.source, getEditorCache(block.id), model.activeEdit?.label)}
        </section>
    );
}

function renderBlock(model: MarkdownDocumentModel, block: MarkdownBlock, content: React.ReactNode, getEditorCache: EditorCacheProvider): React.ReactElement {
    const active = model.activeEdit?.kind === 'block' && model.activeEdit.id === block.id;
    return (
        <section key={block.id} data-block-id={block.id} className={`arkcode-markdown-block${active ? ' active' : ''}`}>
            <div className='arkcode-markdown-rendered-block'>{content}</div>
            <BlockEditButton active={active} onClick={() => active ? model.deactivateBlock() : model.activateBlock(block.id)} />
            {active && renderEditor(model, block.id, model.activeEdit?.source ?? block.source, getEditorCache(block.id), model.activeEdit?.label)}
        </section>
    );
}

function renderEditor(model: MarkdownDocumentModel, editId: string, source: string, stateCache: MarkdownBlockEditorCache, label?: string): React.ReactElement {
    return (
        <MarkdownBlockEditor
            key={editId}
            editId={editId}
            label={label}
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

function activateEmptyDocumentFromEvent(event: React.MouseEvent<HTMLElement>, model: MarkdownDocumentModel): void {
    if (model.readOnly || shouldIgnoreActivationClick(event)) {
        return;
    }
    model.activateEmptyDocument();
}

function EntryEditButton({ className, active, title, onClick }: { className: string; active: boolean; title: string; onClick(): void }): React.ReactElement {
    return (
        <button
            type='button'
            className={`${className}${active ? ' active' : ''}`}
            title={title}
            aria-label={title}
            onClick={event => {
                event.stopPropagation();
                onClick();
            }}
        >
            <span className={`codicon codicon-${active ? 'chevron-up' : 'edit'}`} />
        </button>
    );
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


function elementFromNode(node: Node | null): Element | undefined {
    if (!node) {
        return undefined;
    }
    if (node instanceof Element) {
        return node;
    }
    return node.parentElement ?? undefined;
}

function collapseWhitespaceWithMap(text: string): { text: string; map: number[] } {
    const chars: string[] = [];
    const map: number[] = [];
    let pending = -1;
    for (let index = 0; index < text.length; index += 1) {
        const char = text[index];
        if (/\s/.test(char)) {
            if (pending < 0) {
                pending = index;
            }
            continue;
        }
        if (pending >= 0 && chars.length > 0) {
            chars.push(' ');
            map.push(pending);
        }
        pending = -1;
        chars.push(char);
        map.push(index);
    }
    return { text: chars.join(''), map };
}

function findRenderedQuoteRange(root: HTMLElement, quote: string): Range | undefined {
    if (!quote) {
        return undefined;
    }
    const { text, segments } = collectRenderedText(root);
    if (text.length === 0 || segments.length === 0) {
        return undefined;
    }
    let start = text.indexOf(quote);
    let end = start >= 0 ? start + quote.length : -1;
    if (start < 0) {
        const collapsedText = collapseWhitespaceWithMap(text);
        const collapsedQuote = collapseWhitespaceWithMap(quote).text;
        if (collapsedQuote.length === 0) {
            return undefined;
        }
        const index = collapsedText.text.indexOf(collapsedQuote);
        if (index >= 0) {
            const mappedStart = collapsedText.map[index];
            const mappedEnd = collapsedText.map[index + collapsedQuote.length - 1];
            if (mappedStart !== undefined && mappedEnd !== undefined) {
                start = mappedStart;
                end = mappedEnd + 1;
            }
        }
    }
    if (start < 0 || end <= start) {
        return undefined;
    }
    const startSegment = segments.find(segment => segment.end > start);
    let endSegment = segments[0];
    for (const segment of segments) {
        if (segment.start < end) {
            endSegment = segment;
        }
    }
    if (!startSegment || !endSegment) {
        return undefined;
    }
    const ownerDocument = root.ownerDocument ?? document;
    const range = ownerDocument.createRange();
    const startLocal = Math.min(Math.max(0, start - startSegment.start), startSegment.node.nodeValue?.length ?? 0);
    const endLocal = Math.min(Math.max(0, end - endSegment.start), endSegment.node.nodeValue?.length ?? 0);
    range.setStart(startSegment.node, startLocal);
    range.setEnd(endSegment.node, endLocal);
    return range;
}
