import * as React from 'react';
import type { AgentSnapshot, FileSearchEntry, QueuedMessage, SessionInfo, SessionModelOption } from '../../common/agents-types';
import { AgentsClientStore, useAgentsSession } from '../client/agents-client';
import { AgentsIcon, type AgentsIconName } from '../icons';
import { readStored, useAgentsUi, writeStored } from '../platform';
import { appendAttachments, attachmentSizeLabel, encodeAttachment, isSupportedImage, type PendingAttachment } from './attachments';
import { registerComposerEditingTarget } from './composer-editing';
import { ComposerQueue } from './composer-queue';

export interface AgentsComposerProps {
    client: AgentsClientStore;
    sessionId: string;
    session?: SessionInfo;
    disabled?: boolean;
    disabledReason?: string;
}

const draftKey = (sessionId: string) => `arkcode.agents.draft.${sessionId}`;

interface ComposerSuggestion {
    id: string;
    label: string;
    detail: string;
    insert: string;
    icon: AgentsIconName;
}

const compactCommandSuggestion: ComposerSuggestion = {
    id: 'command:compact',
    label: 'compact',
    detail: 'Compact the session context now',
    insert: '/compact',
    icon: 'archive'
};

export function AgentsComposer(props: AgentsComposerProps): React.ReactElement {
    const { client, sessionId } = props;
    const { platform } = useAgentsUi();
    const view = useAgentsSession(client, sessionId);
    const snapshot: AgentSnapshot | undefined = view.snapshot;
    const key = draftKey(sessionId);
    const [draft, setDraft] = React.useState('');
    const [loadedKey, setLoadedKey] = React.useState<string>();
    const [attachments, setAttachments] = React.useState<PendingAttachment[]>([]);
    const [models, setModels] = React.useState<SessionModelOption[]>([]);
    const [busy, setBusy] = React.useState(false);
    const [queueBusy, setQueueBusy] = React.useState(false);
    const [attachmentError, setAttachmentError] = React.useState<string>();
    const [takeBack, setTakeBack] = React.useState<QueuedMessage>();
    const [fileMatches, setFileMatches] = React.useState<FileSearchEntry[]>([]);
    const [fileIndex, setFileIndex] = React.useState(0);
    const [commandMatches, setCommandMatches] = React.useState<ComposerSuggestion[]>([]);
    const [commandIndex, setCommandIndex] = React.useState(0);
    const [modelOpen, setModelOpen] = React.useState(false);
    const [modelQuery, setModelQuery] = React.useState('');
    const modelPickerRef = React.useRef<HTMLDivElement>(null);
    const mentionRef = React.useRef<{ start: number }>();
    const commandRef = React.useRef<{ start: number }>();
    const searchTimerRef = React.useRef<number>();
    const commandTimerRef = React.useRef<number>();
    const searchSequenceRef = React.useRef(0);
    const commandSequenceRef = React.useRef(0);
    const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);
    const [textareaElement, setTextareaElement] = React.useState<HTMLTextAreaElement | null>(null);
    const fileInputRef = React.useRef<HTMLInputElement>(null);
    const submittingRef = React.useRef<string>();
    const sessionRef = React.useRef(sessionId);
    sessionRef.current = sessionId;
    const draftRef = React.useRef(draft);
    draftRef.current = draft;
    // Reads the attachment handler of the latest render, because the registry outlives a render.
    const addFilesRef = React.useRef<(files: FileList | readonly File[] | null) => void>(() => undefined);
    const attachTextarea = React.useCallback((element: HTMLTextAreaElement | null): void => {
        textareaRef.current = element;
        setTextareaElement(element);
    }, []);

    React.useEffect(() => {
        let cancelled = false;
        setDraft('');
        setAttachments([]);
        setTakeBack(undefined);
        setBusy(false);
        setQueueBusy(false);
        setModelOpen(false);
        setModelQuery('');
        setCommandMatches([]);
        commandRef.current = undefined;
        submittingRef.current = undefined;
        void readStored(platform, key, '').then(value => {
            if (cancelled) return;
            setDraft(value);
            setLoadedKey(key);
        });
        return () => {
            cancelled = true;
        };
    }, [key, platform]);

    React.useEffect(() => {
        if (loadedKey !== key) return;
        const timer = setTimeout(() => void writeStored(platform, key, draft), 250);
        return () => clearTimeout(timer);
    }, [draft, key, loadedKey, platform]);

    React.useEffect(() => {
        let cancelled = false;
        void client.listModels().then(list => {
            if (!cancelled) setModels(list);
        });
        return () => {
            cancelled = true;
        };
    }, [client, sessionId]);

    React.useLayoutEffect(() => {
        const textarea = textareaRef.current;
        if (!textarea) return;
        textarea.style.height = 'auto';
        textarea.style.height = `${Math.min(textarea.scrollHeight, 220)}px`;
    }, [draft]);

    React.useEffect(() => () => {
        window.clearTimeout(searchTimerRef.current);
        window.clearTimeout(commandTimerRef.current);
    }, []);

    React.useEffect(() => {
        if (!modelOpen) {
            return;
        }
        const close = (event: MouseEvent | KeyboardEvent): void => {
            if (event instanceof KeyboardEvent) {
                if (event.key === 'Escape') {
                    setModelOpen(false);
                }
                return;
            }
            if (modelPickerRef.current && !modelPickerRef.current.contains(event.target as Node)) {
                setModelOpen(false);
            }
        };
        window.addEventListener('mousedown', close);
        window.addEventListener('keydown', close);
        return () => {
            window.removeEventListener('mousedown', close);
            window.removeEventListener('keydown', close);
        };
    }, [modelOpen]);

    // The desktop shell pastes through this registry, because the keybinding cancels the browser
    // default before the textarea sees the native paste event.
    React.useEffect(() => {
        if (!textareaElement) {
            return;
        }
        return registerComposerEditingTarget({
            element: textareaElement,
            focus: () => textareaElement.focus(),
            addFiles: files => addFilesRef.current(files)
        });
    }, [textareaElement]);

    const updateDraft = (value: string, cursor: number): void => {
        setDraft(value);
        const match = /(?:^|\s)@([^\s@]*)$/.exec(value.slice(0, cursor));
        if (!match || match[1].length === 0) {
            mentionRef.current = undefined;
            setFileMatches([]);
            const token = /(?:^|\s)([/$])([^\s]*)$/.exec(value.slice(0, cursor));
            if (!token) {
                commandRef.current = undefined;
                setCommandMatches([]);
                return;
            }
            commandRef.current = { start: cursor - token[2].length - 1 };
            const sequence = ++commandSequenceRef.current;
            window.clearTimeout(commandTimerRef.current);
            commandTimerRef.current = window.setTimeout(() => {
                void loadCommandSuggestions(token[1] as '/' | '$', token[2], sequence);
            }, 120);
            return;
        }
        commandRef.current = undefined;
        setCommandMatches([]);
        const query = match[1];
        mentionRef.current = { start: cursor - query.length - 1 };
        const sequence = ++searchSequenceRef.current;
        window.clearTimeout(searchTimerRef.current);
        searchTimerRef.current = window.setTimeout(() => {
            void client.searchWorkspaceFiles(query).then(entries => {
                if (searchSequenceRef.current !== sequence) return;
                setFileMatches(entries);
                setFileIndex(0);
            }).catch(() => {
                if (searchSequenceRef.current === sequence) setFileMatches([]);
            });
        }, 140);
    };

    const loadCommandSuggestions = async (trigger: '/' | '$', query: string, sequence: number): Promise<void> => {
        try {
            const items: ComposerSuggestion[] = trigger === '/' ? [compactCommandSuggestion] : [];
            if (trigger === '/') {
                if (commandSequenceRef.current === sequence) {
                    setCommandMatches([compactCommandSuggestion]);
                    setCommandIndex(0);
                }
                const [skillData, extensionData] = await Promise.all([
                    client.service.listSkills(),
                    client.service.listExtensions()
                ]);
                const disabled = (scope: 'builtin' | 'global' | 'workspace', name: string): boolean => {
                    if (scope === 'builtin') return skillData.selection.disabledBuiltin.includes(name);
                    if (scope === 'global') return skillData.selection.disabledGlobal.includes(name);
                    return (skillData.selection.disabledWorkspace[skillData.workspaceId] ?? []).includes(name);
                };
                const groups: Array<{ scope: 'builtin' | 'global' | 'workspace'; skills: typeof skillData.builtin }> = [
                    { scope: 'builtin', skills: skillData.builtin },
                    { scope: 'global', skills: skillData.global },
                    { scope: 'workspace', skills: skillData.workspace }
                ];
                for (const group of groups) {
                    for (const skill of group.skills) {
                        if (disabled(group.scope, skill.name)) continue;
                        items.push({
                            id: `skill:${group.scope}:${skill.name}`,
                            label: `skill:${skill.name}`,
                            detail: skill.description || skill.location,
                            insert: `/skill:${skill.name}`,
                            icon: 'sparkles'
                        });
                    }
                }
                for (const extension of extensionData.extensions) {
                    for (const command of extension.commands) {
                        items.push({
                            id: `command:${command.name}`,
                            label: command.name,
                            detail: command.description || `Extension command from ${extension.name}`,
                            insert: `/${command.name}`,
                            icon: 'wrench'
                        });
                    }
                }
            } else {
                const data = await client.service.listMcpServers();
                const servers = data.servers.filter(server => server.enabled);
                const separator = query.indexOf('/');
                if (separator > 0) {
                    const serverName = query.slice(0, separator);
                    const toolQuery = query.slice(separator + 1).toLowerCase();
                    const server = servers.find(candidate => candidate.name === serverName);
                    for (const tool of server?.tools ?? []) {
                        if (toolQuery && !tool.toLowerCase().includes(toolQuery)) continue;
                        items.push({
                            id: `mcp:${server!.name}/${tool}`,
                            label: `${server!.name}/${tool}`,
                            detail: 'MCP tool',
                            insert: `$${server!.name}/${tool}`,
                            icon: 'link'
                        });
                    }
                } else {
                    for (const server of servers) {
                        if (query && !server.name.toLowerCase().includes(query.toLowerCase())) continue;
                        items.push({
                            id: `mcp:${server.name}`,
                            label: server.name,
                            detail: `${server.transport} · ${server.exposure}`,
                            insert: `$${server.name}`,
                            icon: 'link'
                        });
                    }
                }
            }
            const term = query.toLowerCase();
            const filtered = term ? items.filter(item => item.label.toLowerCase().includes(term) || item.detail.toLowerCase().includes(term)) : items;
            if (commandSequenceRef.current === sequence) {
                setCommandMatches(filtered.slice(0, 40));
                setCommandIndex(0);
            }
        } catch {
            if (commandSequenceRef.current === sequence) {
                setCommandMatches(trigger === '/' ? [compactCommandSuggestion] : []);
            }
        }
    };

    const chooseFile = (entry: FileSearchEntry): void => {
        const mention = mentionRef.current;
        const textarea = textareaRef.current;
        if (!mention || !textarea) return;
        const cursor = textarea.selectionStart ?? draft.length;
        const insertion = `@${entry.path} `;
        const next = `${draft.slice(0, mention.start)}${insertion}${draft.slice(cursor)}`;
        setDraft(next);
        mentionRef.current = undefined;
        setFileMatches([]);
        const position = mention.start + insertion.length;
        window.requestAnimationFrame(() => {
            textarea.focus();
            textarea.setSelectionRange(position, position);
        });
    };

    const chooseCommand = (item: ComposerSuggestion): void => {
        const trigger = commandRef.current;
        const textarea = textareaRef.current;
        if (!trigger || !textarea) return;
        const cursor = textarea.selectionStart ?? draft.length;
        const insertion = `${item.insert} `;
        const next = `${draft.slice(0, trigger.start)}${insertion}${draft.slice(cursor)}`;
        setDraft(next);
        commandRef.current = undefined;
        setCommandMatches([]);
        const position = trigger.start + insertion.length;
        window.requestAnimationFrame(() => {
            textarea.focus();
            textarea.setSelectionRange(position, position);
        });
    };

    const active = Boolean(snapshot && !snapshot.isIdle);
    const queue = snapshot?.queue ?? [];
    const modelValue = snapshot?.model ? `${snapshot.model.provider}/${snapshot.model.id}` : '';
    const selectedModel = models.find(model => `${model.provider}/${model.id}` === modelValue);
    const thinkingLevels = snapshot?.availableThinkingLevels?.length ? snapshot.availableThinkingLevels : selectedModel?.thinkingLevels || ['off'];
    const modelGroups = React.useMemo(() => {
        const term = modelQuery.trim().toLowerCase();
        const groups = new Map<string, SessionModelOption[]>();
        for (const model of models) {
            const key = `${model.provider}/${model.id}`;
            if (term && !model.name.toLowerCase().includes(term) && !model.id.toLowerCase().includes(term) && !model.provider.toLowerCase().includes(term)) {
                continue;
            }
            const list = groups.get(model.provider);
            if (list) list.push(model);
            else groups.set(model.provider, [model]);
        }
        return [...groups.entries()].sort(([left], [right]) => left.localeCompare(right));
    }, [modelQuery, models]);
    const canSend = !busy && !props.disabled && Boolean(draft.trim() || attachments.length > 0);

    if (props.disabled) {
        return <div className="arkcode-agents-composer-disabled" role="note">
            <AgentsIcon name="info" size={14} />
            <span>{props.disabledReason || 'This conversation is read only.'}</span>
        </div>;
    }

    const submit = async () => {
        if (submittingRef.current === sessionId || busy || (!draft.trim() && attachments.length === 0)) return;
        submittingRef.current = sessionId;
        const submittedDraft = draft;
        const submittedAttachments = attachments;
        const submittedIds = submittedAttachments.map(attachment => attachment.id);
        // Clears the accepted draft in the same step that hands it to the client, because the client
        // reports completion only after the whole run finishes. The functional update compares the
        // live draft with the submitted text, so text typed after pressing Enter survives, and the
        // clear does not read the session id, which can change while the prompt is in flight.
        const clearSubmittedDraft = (): void => {
            setDraft(current => (current === submittedDraft ? '' : current));
            if (draftRef.current === submittedDraft) {
                // A remount, a session switch or an app switch reads the stored draft, so the accepted
                // text leaves storage together with the field instead of waiting for the debounce.
                void writeStored(platform, key, '');
            }
            setAttachments(current => current.filter(attachment => !submittedIds.includes(attachment.id)));
            textareaRef.current?.focus();
        };
        setBusy(true);
        try {
            if (submittedDraft.trim() === '/compact') {
                await client.compact(sessionId);
                if (sessionRef.current === sessionId && draftRef.current === submittedDraft) {
                    setDraft('');
                    textareaRef.current?.focus();
                }
                client.notify('Compacted the conversation context.', sessionId);
                return;
            }
            const encoded = await Promise.all(submittedAttachments.map(encodeAttachment));
            clearSubmittedDraft();
            await client.prompt(sessionId, {
                text: submittedDraft.trim() || undefined,
                ...(encoded.length > 0 ? { attachments: encoded } : {})
            });
        } catch {
            // AgentsClientStore records the service error and the conversation view shows it.
            // A rejected prompt puts the text and the attachments back into the same conversation.
            if (sessionRef.current === sessionId) {
                setDraft(current => (current === '' ? submittedDraft : current));
                setAttachments(current => (current.length === 0 ? submittedAttachments : current));
            }
        } finally {
            if (submittingRef.current === sessionId) {
                submittingRef.current = undefined;
                setBusy(false);
            }
        }
    };

    const addFiles = (files: FileList | readonly File[] | null) => {
        if (!files || files.length === 0) return;
        const result = appendAttachments(attachments, Array.from(files));
        setAttachments(result.attachments);
        setAttachmentError(result.error);
    };
    addFilesRef.current = addFiles;

    const performTake = async (item: QueuedMessage) => {
        setQueueBusy(true);
        try {
            const taken = await client.takeQueuedMessage(sessionId, item.id);
            if (sessionRef.current === sessionId) {
                setDraft(taken.text);
                setTakeBack(undefined);
                textareaRef.current?.focus();
            }
        } catch {
            // The service error is shown by the conversation view.
        } finally {
            setQueueBusy(false);
        }
    };

    const moveQueued = (item: QueuedMessage, direction: 'up' | 'down') => {
        setQueueBusy(true);
        void client.updateQueue(sessionId, item.id, { direction }).catch(() => undefined).finally(() => setQueueBusy(false));
    };

    const toggleQueuedMode = (item: QueuedMessage) => {
        setQueueBusy(true);
        void client.updateQueue(sessionId, item.id, { mode: item.mode === 'steering' ? 'followUp' : 'steering' }).catch(() => undefined).finally(() => setQueueBusy(false));
    };

    const mergeQueued = () => {
        setQueueBusy(true);
        void client.mergeFollowUps(sessionId).catch(() => undefined).finally(() => setQueueBusy(false));
    };

    const takeQueued = (item: QueuedMessage) => {
        if (draft.trim() || attachments.length > 0) {
            setTakeBack(item);
            return;
        }
        void performTake(item);
    };

    return <form className="arkcode-agents-composer" onSubmit={event => {
        event.preventDefault();
        void submit();
    }}>
        {attachmentError && <div className="arkcode-agents-composer-notice error" role="status">
            <span>{attachmentError}</span>
            <button type="button" title="Dismiss" aria-label="Dismiss error" onClick={() => setAttachmentError(undefined)}><AgentsIcon name="x" size={12} /></button>
        </div>}
        {view.retry && <div className="arkcode-agents-composer-notice" role="status">
            <span>Retrying ({view.retry.attempt}/{view.retry.maxAttempts}): {view.retry.errorMessage}</span>
        </div>}
        <ComposerQueue
            queue={queue}
            busy={queueBusy}
            onMove={moveQueued}
            onToggleMode={toggleQueuedMode}
            onTake={takeQueued}
            onMergeFollowUps={mergeQueued}
        />
        {takeBack && <div className="arkcode-agents-composer-confirm" role="alertdialog" aria-label="Replace composer draft">
            <span>The composer already contains content. Replace it with the queued message?</span>
            <div>
                <button type="button" className="arkcode-agents-secondary-button" disabled={queueBusy} onClick={() => setTakeBack(undefined)}>Cancel</button>
                <button type="button" className="arkcode-agents-secondary-button" disabled={queueBusy} onClick={() => void performTake(takeBack)}>Replace draft</button>
            </div>
        </div>}
        {attachments.length > 0 && <div className="arkcode-agents-composer-attachments">
            {attachments.map(attachment => <div className={`arkcode-agents-attachment ${isSupportedImage(attachment.mimeType) ? 'image' : 'file'}`} key={attachment.id}>
                <AgentsIcon name="file" size={18} />
                <span>
                    <strong>{attachment.name}</strong>
                    <small>{attachmentSizeLabel(attachment.size)}</small>
                </span>
                <button type="button" title={`Remove ${attachment.name}`} aria-label={`Remove ${attachment.name}`} onClick={() => setAttachments(current => current.filter(item => item.id !== attachment.id))}>
                    <AgentsIcon name="trash" size={13} />
                </button>
            </div>)}
        </div>}
        {commandMatches.length > 0 && <div className="arkcode-agents-file-suggestions" role="listbox" aria-label="Commands and MCP servers">
            {commandMatches.map((item, index) => <button
                type="button"
                role="option"
                aria-selected={index === commandIndex}
                className={index === commandIndex ? 'active' : undefined}
                key={item.id}
                onMouseDown={event => {
                    event.preventDefault();
                    chooseCommand(item);
                }}
            >
                <AgentsIcon name={item.icon} size={13} />
                <span className="arkcode-agents-suggestion-text"><strong>{item.label}</strong><small>{item.detail}</small></span>
            </button>)}
        </div>}
        {fileMatches.length > 0 && <div className="arkcode-agents-file-suggestions" role="listbox" aria-label="Files">
            {fileMatches.map((entry, index) => <button
                type="button"
                role="option"
                aria-selected={index === fileIndex}
                className={index === fileIndex ? 'active' : undefined}
                key={entry.path}
                onMouseDown={event => {
                    event.preventDefault();
                    chooseFile(entry);
                }}
            >
                <AgentsIcon name="file" size={13} />
                <span>{entry.path}</span>
            </button>)}
        </div>}
        <textarea
            ref={attachTextarea}
            value={draft}
            rows={1}
            placeholder="Send a message here; type @ for files, / for skills, $ for MCP"
            aria-label="Message"
            onChange={event => updateDraft(event.target.value, event.target.selectionStart ?? event.target.value.length)}
            onKeyDown={event => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (commandMatches.length > 0) {
                    if (event.key === 'ArrowDown') {
                        event.preventDefault();
                        setCommandIndex(index => (index + 1) % commandMatches.length);
                        return;
                    }
                    if (event.key === 'ArrowUp') {
                        event.preventDefault();
                        setCommandIndex(index => (index - 1 + commandMatches.length) % commandMatches.length);
                        return;
                    }
                    if (event.key === 'Enter' || event.key === 'Tab') {
                        event.preventDefault();
                        chooseCommand(commandMatches[commandIndex]);
                        return;
                    }
                    if (event.key === 'Escape') {
                        event.preventDefault();
                        setCommandMatches([]);
                        commandRef.current = undefined;
                        return;
                    }
                }
                if (fileMatches.length > 0) {
                    if (event.key === 'ArrowDown') {
                        event.preventDefault();
                        setFileIndex(index => (index + 1) % fileMatches.length);
                        return;
                    }
                    if (event.key === 'ArrowUp') {
                        event.preventDefault();
                        setFileIndex(index => (index - 1 + fileMatches.length) % fileMatches.length);
                        return;
                    }
                    if (event.key === 'Enter' || event.key === 'Tab') {
                        event.preventDefault();
                        chooseFile(fileMatches[fileIndex]);
                        return;
                    }
                    if (event.key === 'Escape') {
                        event.preventDefault();
                        setFileMatches([]);
                        mentionRef.current = undefined;
                        return;
                    }
                }
                if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    void submit();
                }
            }}
            onPaste={event => {
                const files = Array.from(event.clipboardData.items)
                    .filter(item => item.kind === 'file')
                    .map(item => item.getAsFile())
                    .filter((file): file is File => Boolean(file));
                if (files.length === 0) return;
                event.preventDefault();
                addFiles(files);
            }}
        />
        <div className="arkcode-agents-composer-toolbar">
            <button type="button" className="arkcode-agents-attach-button" title="Add attachments or images" aria-label="Add attachments or images" onClick={() => fileInputRef.current?.click()}>
                <AgentsIcon name="paperclip" size={16} />
            </button>
            <input ref={fileInputRef} type="file" multiple hidden onChange={event => {
                addFiles(event.currentTarget.files);
                event.currentTarget.value = '';
            }} />
            <div className="arkcode-agents-model-picker" ref={modelPickerRef}>
                <button
                    type="button"
                    className="arkcode-agents-model-trigger"
                    aria-label="Session model"
                    aria-haspopup="listbox"
                    aria-expanded={modelOpen}
                    title={modelValue || 'Select model'}
                    onClick={() => setModelOpen(open => !open)}
                >
                    <span>{selectedModel?.name || modelValue || 'Select model'}</span>
                    <AgentsIcon name="chevron-down" size={12} />
                </button>
                {modelOpen && <div className="arkcode-agents-model-popover">
                    <input
                        autoFocus
                        type="search"
                        value={modelQuery}
                        placeholder="Search models"
                        aria-label="Search models"
                        onChange={event => setModelQuery(event.target.value)}
                        onKeyDown={event => {
                            if (event.key === 'Enter') {
                                const first = modelGroups[0]?.[1][0];
                                if (first) {
                                    setModelOpen(false);
                                    setModelQuery('');
                                    void client.setModel(sessionId, first.provider, first.id).catch(() => undefined);
                                }
                            }
                        }}
                    />
                    <div className="arkcode-agents-model-list" role="listbox" aria-label="Models">
                        {modelValue && !models.some(option => `${option.provider}/${option.id}` === modelValue) && <button type="button" role="option" aria-selected className="active" onClick={() => setModelOpen(false)}>
                            <span>{modelValue}</span><small>Current session model</small>
                        </button>}
                        {modelGroups.map(([provider, options]) => <div className="arkcode-agents-model-group" key={provider}>
                            <div className="arkcode-agents-model-group-label">{provider}</div>
                            {options.map(model => <button
                                type="button"
                                role="option"
                                aria-selected={`${model.provider}/${model.id}` === modelValue}
                                className={`${model.provider}/${model.id}` === modelValue ? 'active' : undefined}
                                key={`${model.provider}/${model.id}`}
                                onClick={() => {
                                    setModelOpen(false);
                                    setModelQuery('');
                                    void client.setModel(sessionId, model.provider, model.id).catch(() => undefined);
                                }}
                            >
                                <span>{model.name || model.id}</span>
                                <small>{Math.round(model.contextWindow / 1000)}k context{model.reasoning ? ' · reasoning' : ''}</small>
                            </button>)}
                        </div>)}
                        {modelGroups.length === 0 && <div className="arkcode-agents-model-empty">No model matches this search.</div>}
                    </div>
                </div>}
            </div>
            <label className="arkcode-agents-runtime-select arkcode-agents-thinking-select">
                <span className="arkcode-agents-sr-only">Session thinking level</span>
                <select
                    value={snapshot?.thinkingLevel || ''}
                    aria-label="Session thinking level"
                    onChange={event => {
                        void client.setThinkingLevel(sessionId, event.currentTarget.value).catch(() => undefined);
                    }}
                >
                    {!snapshot?.thinkingLevel && <option value="">Default</option>}
                    {snapshot?.thinkingLevel && !thinkingLevels.includes(snapshot.thinkingLevel) && <option value={snapshot.thinkingLevel}>{snapshot.thinkingLevel}</option>}
                    {thinkingLevels.map(level => <option value={level} key={level}>{level}</option>)}
                </select>
            </label>
            <span className="arkcode-agents-composer-hint">Enter to send · Shift+Enter for a new line</span>
            <span className="arkcode-agents-composer-actions">
                <button type="submit" className="arkcode-agents-send-button" title={active ? 'Send follow-up' : 'Send'} aria-label={active ? 'Send follow-up' : 'Send'} disabled={!canSend}>
                    <AgentsIcon name="arrow-up" size={18} />
                </button>
                <button type="button" className="arkcode-agents-stop-button" title="Stop" aria-label="Stop" disabled={!active} onClick={() => {
                    void client.abort(sessionId).catch(() => undefined);
                }}>
                    <AgentsIcon name="stop" size={18} />
                </button>
            </span>
        </div>
    </form>;
}
