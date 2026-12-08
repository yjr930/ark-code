import { markdown } from '@codemirror/lang-markdown';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { basicSetup } from 'codemirror';
import { isOSX } from '@theia/core/lib/common/os';
import * as React from '@theia/core/shared/react';

export interface MarkdownBlockEditorProps {
    editId: string;
    source: string;
    readOnly: boolean;
    onChange(source: string): void;
    onClose(): void;
    onSave(): void;
}

export function MarkdownBlockEditor(props: MarkdownBlockEditorProps): React.ReactElement {
    const hostRef = React.useRef<HTMLDivElement>(null);
    const editorRef = React.useRef<EditorView>();
    const onChangeRef = React.useRef(props.onChange);
    const onCloseRef = React.useRef(props.onClose);
    const onSaveRef = React.useRef(props.onSave);
    onChangeRef.current = props.onChange;
    onCloseRef.current = props.onClose;
    onSaveRef.current = props.onSave;

    React.useEffect(() => {
        const host = hostRef.current;
        if (!host) {
            return undefined;
        }
        const view = new EditorView({
            state: EditorState.create({
                doc: props.source,
                extensions: [
                    basicSetup,
                    markdown(),
                    EditorState.readOnly.of(props.readOnly),
                    EditorView.lineWrapping,
                    EditorView.updateListener.of(update => {
                        if (update.docChanged) {
                            onChangeRef.current(update.state.doc.toString());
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
                ]
            }),
            parent: host
        });
        editorRef.current = view;
        requestAnimationFrame(() => view.focus());
        return () => {
            editorRef.current = undefined;
            view.destroy();
        };
    }, [props.editId, props.readOnly]);

    React.useEffect(() => {
        const view = editorRef.current;
        if (!view) {
            return;
        }
        const currentSource = view.state.doc.toString();
        if (currentSource !== props.source) {
            view.dispatch({ changes: { from: 0, to: currentSource.length, insert: props.source } });
        }
    }, [props.source]);

    return (
        <div className='arkcode-markdown-source-editor' onClick={event => event.stopPropagation()}>
            <div className='arkcode-markdown-source-toolbar'>
                <span>Markdown source</span>
                <span className='arkcode-markdown-source-hint'>{isOSX ? '⌘Enter' : 'Ctrl+Enter'} to close</span>
                <button type='button' className='theia-button secondary arkcode-markdown-icon-button' title='Close source editor' onClick={props.onClose}>
                    <span className='codicon codicon-chevron-up' />
                </button>
            </div>
            <div ref={hostRef} />
        </div>
    );
}
