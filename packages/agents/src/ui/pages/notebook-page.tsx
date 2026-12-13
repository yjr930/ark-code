import * as React from '@theia/core/shared/react';
import type { AgentsClientStore } from '../client/agents-client';
import { useAgentsClientState } from '../client/agents-client';
import { AgentsIcon } from '../icons';
import { useAgentsUi } from '../platform';

export interface AgentsNotebookPageProps {
    client: AgentsClientStore;
    /** Hands the selected text to the Memory draft form of the shell. */
    onSaveToMemory(selection: string): void;
}

type NotebookSaveStatus = 'loading' | 'saving' | 'saved' | 'failed';

interface NotebookDraft {
    content: string;
    selectionStart: number;
    selectionEnd: number;
}

/** Idle time before the page writes the notebook to the service. */
const saveDelayMs = 300;

/**
 * Draft kept while the shell renders another page.
 * The shell unmounts the page on a switch, so the module holds the text and the caret of the
 * latest visit; a later visit restores both before the next save.
 */
let draftCache: NotebookDraft | undefined;

function describeError(reason: unknown): string {
    return reason instanceof Error && reason.message ? reason.message : 'The notebook request failed.';
}

const statusText: Record<NotebookSaveStatus, string> = {
    loading: 'Loading notes',
    saving: 'Saving',
    saved: 'Saved',
    failed: 'Save failed'
};

/**
 * Workspace notebook of the desktop shell.
 * Typing schedules a save 300 ms after the last change, the status line reports loading, saving,
 * saved and failure, and the selection can become a Memory draft.
 */
export function AgentsNotebookPage(props: AgentsNotebookPageProps): React.ReactElement {
    const { platform } = useAgentsUi();
    const client = props.client;
    const state = useAgentsClientState(client);
    const restored = React.useRef(draftCache);
    const storedContent = React.useRef(state.notebook?.content ?? '');
    const [content, setContent] = React.useState(() => restored.current?.content ?? storedContent.current);
    const [status, setStatus] = React.useState<NotebookSaveStatus>(() => restored.current ? 'saved' : 'loading');
    const [selection, setSelection] = React.useState('');
    const [error, setError] = React.useState<string>();
    const editorRef = React.useRef<HTMLTextAreaElement>(null);
    const contentRef = React.useRef(content);
    const savedRef = React.useRef(restored.current?.content ?? storedContent.current);
    const selectionRef = React.useRef({ start: restored.current?.selectionStart ?? 0, end: restored.current?.selectionEnd ?? 0 });
    const mountedRef = React.useRef(true);
    const loadedRef = React.useRef(Boolean(restored.current) || state.notebook !== undefined);
    const timerRef = React.useRef<number>();
    const chainRef = React.useRef<Promise<void>>(Promise.resolve());

    function queueSave(value: string): void {
        const request = chainRef.current.then(() => client.saveNotebook(value)).then(() => undefined);
        chainRef.current = request.catch(() => undefined);
        void request.then(() => {
            savedRef.current = value;
            if (mountedRef.current && contentRef.current === value) {
                setStatus('saved');
                setError(undefined);
            }
        }, (reason: unknown) => {
            if (mountedRef.current) {
                setStatus('failed');
                setError(describeError(reason));
            }
        });
    }

    function scheduleSave(value: string): void {
        contentRef.current = value;
        setContent(value);
        setSelection('');
        setStatus('saving');
        if (timerRef.current !== undefined) {
            window.clearTimeout(timerRef.current);
        }
        timerRef.current = window.setTimeout(() => {
            timerRef.current = undefined;
            queueSave(value);
        }, saveDelayMs);
    }

    function flushSave(): void {
        if (timerRef.current !== undefined) {
            window.clearTimeout(timerRef.current);
            timerRef.current = undefined;
        }
        if (loadedRef.current && contentRef.current !== savedRef.current) {
            queueSave(contentRef.current);
        }
    }

    function reload(): void {
        if (timerRef.current !== undefined) {
            window.clearTimeout(timerRef.current);
            timerRef.current = undefined;
        }
        setStatus('loading');
        setError(undefined);
        void client.loadNotebook().then(() => {
            if (!mountedRef.current) {
                return;
            }
            const loaded = client.getState().notebook?.content ?? '';
            contentRef.current = loaded;
            savedRef.current = loaded;
            loadedRef.current = true;
            setContent(loaded);
            setStatus('saved');
        }).catch((reason: unknown) => {
            if (mountedRef.current) {
                setStatus('failed');
                setError(describeError(reason));
            }
        });
    }

    function rememberSelection(editor: HTMLTextAreaElement): void {
        selectionRef.current = { start: editor.selectionStart, end: editor.selectionEnd };
        const selected = editor.value.slice(editor.selectionStart, editor.selectionEnd);
        setSelection(selected.trim() ? selected : '');
    }

    // Return the caret of the previous visit, so leaving the page keeps the editing position.
    React.useLayoutEffect(() => {
        const previous = restored.current;
        const editor = editorRef.current;
        if (!previous || !editor) {
            return;
        }
        editor.focus();
        const start = Math.min(previous.selectionStart, contentRef.current.length);
        const end = Math.min(previous.selectionEnd, contentRef.current.length);
        editor.setSelectionRange(start, end);
        selectionRef.current = { start, end };
    }, []);

    React.useEffect(() => {
        mountedRef.current = true;
        draftCache = undefined;
        if (restored.current) {
            // A restored draft may be newer than the saved notebook when the leave wrote it.
            if (client.getState().notebook?.content !== contentRef.current) {
                setStatus('saving');
                queueSave(contentRef.current);
            }
            return;
        }
        let active = true;
        setStatus('loading');
        void client.loadNotebook().then(() => {
            if (!active) {
                return;
            }
            const loaded = client.getState().notebook?.content ?? '';
            contentRef.current = loaded;
            savedRef.current = loaded;
            loadedRef.current = true;
            setContent(loaded);
            setStatus('saved');
        }).catch((reason: unknown) => {
            if (active) {
                setStatus('failed');
                setError(describeError(reason));
            }
        });
        return () => {
            active = false;
        };
    }, [client]);

    React.useEffect(() => () => {
        mountedRef.current = false;
        draftCache = {
            content: contentRef.current,
            selectionStart: selectionRef.current.start,
            selectionEnd: selectionRef.current.end
        };
        flushSave();
    }, []);

    const canSaveSelection = Boolean(selection.trim()) && status !== 'loading';
    const lines = content ? content.split('\n').length : 0;

    return <section className="arkcode-agents-settings-page arkcode-agents-notebook-page" data-arkcode-agents-theme={platform.getTheme()} aria-label="Notebook">
        <header className="arkcode-agents-page-head">
            <div className="arkcode-agents-page-head-title">
                <h2><AgentsIcon name="file" size={16} />Notebook</h2>
                <p title={state.workspace?.path}>{state.workspace?.name ?? 'This workspace'} · {content ? (lines === 1 ? '1 line' : `${lines} lines`) : 'Empty'}</p>
            </div>
            <div className="arkcode-agents-page-actions">
                <span className={`arkcode-agents-notebook-status is-${status}`} role="status" aria-live="polite">
                    {status === 'loading' || status === 'saving' ? <AgentsIcon name="loader" size={12} className="arkcode-agents-memory-spinner" /> : status === 'failed' ? <AgentsIcon name="warning" size={12} /> : <AgentsIcon name="check" size={12} />}
                    {statusText[status]}
                </span>
                <button type="button" className="arkcode-agents-secondary-button" title="Replace the editor with the saved notebook" disabled={status === 'loading'} onClick={reload}>
                    <AgentsIcon name="refresh" size={14} />
                    <span>Reload</span>
                </button>
                <button type="button" className="arkcode-agents-secondary-button" title="Start a Memory draft from the selected text" disabled={!canSaveSelection} onClick={() => {
                    const editor = editorRef.current;
                    if (!editor) {
                        return;
                    }
                    const selected = editor.value.slice(editor.selectionStart, editor.selectionEnd);
                    props.onSaveToMemory(selected.trim() ? selected : selection);
                }}>
                    <AgentsIcon name="sparkles" size={14} />
                    <span>Save to Memory</span>
                </button>
            </div>
        </header>
        {error && <div className="arkcode-agents-notebook-error" role="alert">
            <AgentsIcon name="warning" size={14} />
            <span>{error}</span>
        </div>}
        <div className="arkcode-agents-notebook-editor">
            <textarea
                ref={editorRef}
                aria-label="Workspace notebook"
                value={content}
                disabled={status === 'loading'}
                placeholder="Write temporary notes here…"
                spellCheck
                onChange={event => scheduleSave(event.target.value)}
                onSelect={event => rememberSelection(event.currentTarget)}
                onKeyUp={event => rememberSelection(event.currentTarget)}
                onMouseUp={event => rememberSelection(event.currentTarget)}
                onBlur={flushSave}
            />
        </div>
    </section>;
}
