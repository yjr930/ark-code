import { markdown } from '@codemirror/lang-markdown';
import { Compartment, EditorState } from '@codemirror/state';
import type { EditorSelection } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { basicSetup } from 'codemirror';
import { isOSX } from '@theia/core/lib/common/os';
import * as React from '@theia/core/shared/react';

export interface MarkdownBlockEditorCache {
    doc?: string;
    selection?: EditorSelection;
}

export interface MarkdownBlockEditorProps {
    editId: string;
    source: string;
    label?: string;
    readOnly: boolean;
    stateCache: MarkdownBlockEditorCache;
    onChange(source: string): void;
    onClose(): void;
    onSave(): void;
}

function computeDocumentChange(previous: string, next: string): { from: number; to: number; insert: string } | undefined {
    if (previous === next) {
        return undefined;
    }
    const previousLength = previous.length;
    const nextLength = next.length;
    const shortest = Math.min(previousLength, nextLength);
    let from = 0;
    while (from < shortest && previous.charCodeAt(from) === next.charCodeAt(from)) {
        from++;
    }
    let previousEnd = previousLength;
    let nextEnd = nextLength;
    while (previousEnd > from && nextEnd > from && previous.charCodeAt(previousEnd - 1) === next.charCodeAt(nextEnd - 1)) {
        previousEnd--;
        nextEnd--;
    }
    return {
        from,
        to: previousEnd,
        insert: next.slice(from, nextEnd)
    };
}

export function MarkdownBlockEditor(props: MarkdownBlockEditorProps): React.ReactElement {
    const hostRef = React.useRef<HTMLDivElement>(null);
    const editorRef = React.useRef<EditorView>();
    const readOnlyCompartmentRef = React.useRef<Compartment>();
    const syncingRef = React.useRef(false);
    const compositionPendingRef = React.useRef(false);
    const stateCacheRef = React.useRef(props.stateCache);
    const onChangeRef = React.useRef(props.onChange);
    const onCloseRef = React.useRef(props.onClose);
    const onSaveRef = React.useRef(props.onSave);
    stateCacheRef.current = props.stateCache;
    onChangeRef.current = props.onChange;
    onCloseRef.current = props.onClose;
    onSaveRef.current = props.onSave;

    React.useEffect(() => {
        const host = hostRef.current;
        if (!host) {
            return undefined;
        }
        const readOnlyCompartment = new Compartment();
        readOnlyCompartmentRef.current = readOnlyCompartment;
        const cache = stateCacheRef.current;
        const cachedSelection = cache.doc === props.source ? cache.selection : undefined;
        const extensions = [
            basicSetup,
            markdown(),
            readOnlyCompartment.of(EditorState.readOnly.of(props.readOnly)),
            EditorView.lineWrapping,
            EditorView.updateListener.of(update => {
                if (update.docChanged || update.selectionSet) {
                    const currentCache = stateCacheRef.current;
                    currentCache.doc = update.state.doc.toString();
                    currentCache.selection = update.state.selection;
                }
                if (update.docChanged && !syncingRef.current) {
                    if (update.view.composing || update.view.compositionStarted) {
                        compositionPendingRef.current = true;
                    } else {
                        onChangeRef.current(update.state.doc.toString());
                    }
                }
            }),
            EditorView.domEventHandlers({
                compositionend: (_event, view) => {
                    window.setTimeout(() => {
                        if (!view.composing && compositionPendingRef.current) {
                            compositionPendingRef.current = false;
                            onChangeRef.current(view.state.doc.toString());
                        }
                    }, 0);
                }
            }),
            keymap.of([
                {
                    key: 'Escape',
                    run: () => {
                        onCloseRef.current();
                        return true;
                    }
                },
                {
                    key: 'Mod-Enter',
                    run: () => {
                        onCloseRef.current();
                        return true;
                    }
                },
                {
                    key: 'Mod-s',
                    preventDefault: true,
                    run: () => {
                        onSaveRef.current();
                        return true;
                    }
                }
            ]),
            EditorView.theme({
                '&': {
                    backgroundColor: 'transparent',
                    fontSize: '13px'
                },
                '.cm-content': {
                    padding: '14px 16px',
                    caretColor: 'var(--theia-editorCursor-foreground)'
                },
                '.cm-gutters': {
                    backgroundColor: 'transparent',
                    border: 'none',
                    color: 'var(--theia-descriptionForeground)'
                },
                '.cm-activeLine, .cm-activeLineGutter': {
                    backgroundColor: 'color-mix(in srgb, var(--theia-editor-selectionBackground) 28%, transparent)'
                },
                '&.cm-focused': {
                    outline: 'none'
                }
            })
        ];
        const state = cachedSelection
            ? EditorState.create({
                doc: props.source,
                selection: cachedSelection,
                extensions
            })
            : EditorState.create({
                doc: props.source,
                extensions
            });
        const view = new EditorView({ state, parent: host });
        editorRef.current = view;
        cache.doc = view.state.doc.toString();
        cache.selection = view.state.selection;
        view.focus();
        host.scrollIntoView({ block: 'nearest' });
        return () => {
            if (editorRef.current === view) {
                editorRef.current = undefined;
            }
            if (readOnlyCompartmentRef.current === readOnlyCompartment) {
                readOnlyCompartmentRef.current = undefined;
            }
            view.destroy();
        };
    }, [props.editId]);

    React.useEffect(() => {
        const view = editorRef.current;
        const readOnlyCompartment = readOnlyCompartmentRef.current;
        if (!view || !readOnlyCompartment) {
            return;
        }
        view.dispatch({
            effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(props.readOnly))
        });
    }, [props.readOnly]);

    React.useEffect(() => {
        const view = editorRef.current;
        if (!view) {
            return;
        }
        if (view.composing || view.compositionStarted) {
            return;
        }
        const currentSource = view.state.doc.toString();
        const change = computeDocumentChange(currentSource, props.source);
        if (!change) {
            return;
        }
        syncingRef.current = true;
        try {
            view.dispatch({ changes: change });
        } finally {
            syncingRef.current = false;
        }
    }, [props.source]);

    return (
        <div className='arkcode-markdown-source-editor' onClick={event => event.stopPropagation()}>
            <div className='arkcode-markdown-source-toolbar'>
                <span>{props.label || 'Markdown source'}</span>
                <span className='arkcode-markdown-source-hint'>{isOSX ? '⌘Enter' : 'Ctrl+Enter'} to close</span>
                <button type='button' className='theia-button secondary arkcode-markdown-icon-button' title='Close source editor' onClick={props.onClose}>
                    <span className='codicon codicon-chevron-up' />
                </button>
            </div>
            <div ref={hostRef} />
        </div>
    );
}
