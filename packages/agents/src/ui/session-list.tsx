import * as React from 'react';
import type { SessionGroup, SessionInfo, SessionStatusView } from '../common/agents-types';
import { AgentsClientStore, useAgentsClientState } from './client/agents-client';
import { AgentsDialog, AgentsNameDialog } from './dialog';
import { sessionLinkFor } from './conversation/markdown';
import { AgentsIcon, type AgentsIconName } from './icons';
import { useAgentsUi } from './platform';

export interface SessionListProps {
    client: AgentsClientStore;
    activeSessionId?: string;
    onSelectSession: (sessionId: string) => void;
    onCreateSession: () => void;
    showArchived?: boolean;
    onShowArchivedChange?: (show: boolean) => void;
    archivedOnly?: boolean;
    emptyLabel?: string;
}

/** A stable label for a session that has no generated title yet. */
export function sessionDisplayTitle(session?: { name?: string; firstMessage?: string }): string {
    const title = session?.name?.trim() || session?.firstMessage?.trim();
    return title && title !== '(no messages)' ? title : 'New session';
}

function sortSessions(sessions: readonly SessionInfo[]): SessionInfo[] {
    return [...sessions].sort((left, right) => {
        if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
        return right.modified.localeCompare(left.modified);
    });
}

interface SessionSection {
    key: string;
    label: string;
    group?: SessionGroup;
    sessions: SessionInfo[];
}

/** Groups come from the workspace group registry; ungrouped sessions stay visible at the end. */
function sessionSections(sessions: readonly SessionInfo[], groups: readonly SessionGroup[]): SessionSection[] {
    const ordered = sortSessions(sessions);
    if (groups.length === 0) {
        return [{ key: 'all', label: '', sessions: ordered }];
    }
    const sections: SessionSection[] = groups.map(group => ({
        key: group.id,
        label: group.name,
        group,
        sessions: sortSessions(ordered.filter(session => session.groups.includes(group.id)))
    }));
    sections.push({ key: 'ungrouped', label: 'Ungrouped', sessions: sortSessions(ordered.filter(session => session.groups.length === 0)) });
    return sections;
}

function lastUpdatedTooltip(value: string): string {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return value;
    const pad = (part: number) => String(part).padStart(2, '0');
    return `Last updated: ${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function SessionState(props: { status?: SessionStatusView; error?: string }): React.ReactElement | null {
    if (props.error) return <span className="arkcode-agents-session-state error" title={props.error}><AgentsIcon name="warning" size={12} /></span>;
    const status = props.status;
    if (status?.waitingForApproval) return <span className="arkcode-agents-session-state waiting" title="Waiting for approval"><AgentsIcon name="warning" size={12} /></span>;
    if (status?.waitingForAnswer) return <span className="arkcode-agents-session-state waiting" title="Waiting for an answer"><AgentsIcon name="question" size={12} /></span>;
    if (status?.state === 'running') return <span className="arkcode-agents-session-state running" title="Running"><AgentsIcon name="loader" size={12} /></span>;
    if (status?.state === 'error') return <span className="arkcode-agents-session-state error" title={status.errorMessage || 'Session error'}><AgentsIcon name="warning" size={12} /></span>;
    if (status?.state === 'ready' && status.unread) return <span className="arkcode-agents-session-state unread" title="New output"><i /></span>;
    return null;
}

interface SessionRowProps {
    client: AgentsClientStore;
    session: SessionInfo;
    status?: SessionStatusView;
    sessionError?: string;
    groups: readonly SessionGroup[];
    workspaceId?: string;
    active: boolean;
    selected: boolean;
    selectedSessions: readonly SessionInfo[];
    onSelect: (event: React.MouseEvent<HTMLButtonElement>) => void;
    onMenuTarget: (sessionId: string) => void;
    onDragStart: (sessionId: string, event: React.DragEvent<HTMLDivElement>) => void;
    onDragEnd: () => void;
    onBulkPin: (sessionIds: string[], pinned: boolean) => Promise<void>;
    onBulkArchive: (sessionIds: string[], archived: boolean) => Promise<void>;
    onBulkDelete: (sessions: readonly SessionInfo[]) => void;
    onManageGroups: (session: SessionInfo) => void;
}

function SessionRow(props: SessionRowProps): React.ReactElement {
    const { client, session, status, sessionError } = props;
    const { platform } = useAgentsUi();
    const rowRef = React.useRef<HTMLDivElement>(null);
    const [menuOpen, setMenuOpen] = React.useState(false);
    const [menuPoint, setMenuPoint] = React.useState<{ x: number; y: number }>();
    const [renameOpen, setRenameOpen] = React.useState(false);
    const [deleteOpen, setDeleteOpen] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string>();
    const title = sessionDisplayTitle(session);
    const bulk = props.selected && props.selectedSessions.length > 1;
    const bulkIds = props.selectedSessions.map(item => item.id);
    const allPinned = props.selectedSessions.length > 0 && props.selectedSessions.every(item => item.pinned);
    const allArchived = props.selectedSessions.length > 0 && props.selectedSessions.every(item => item.archived);

    const closeMenu = (restoreFocus = false): void => {
        setMenuOpen(false);
        setMenuPoint(undefined);
        if (restoreFocus) rowRef.current?.focus();
    };

    /** Keeps the context menu inside the viewport for both pointer and keyboard placement. */
    const clampMenuPoint = (x: number, y: number): { x: number; y: number } => ({
        x: Math.max(4, Math.min(x, window.innerWidth - 196)),
        y: Math.max(4, Math.min(y, window.innerHeight - 320))
    });

    const openContextMenu = (event: React.MouseEvent<HTMLDivElement>): void => {
        event.preventDefault();
        props.onMenuTarget(session.id);
        setMenuPoint(clampMenuPoint(event.clientX, event.clientY));
        setMenuOpen(true);
    };

    /** The row keeps a tab stop so the menu is reachable without a pointer. */
    const openKeyboardMenu = (): void => {
        props.onMenuTarget(session.id);
        const rect = rowRef.current?.getBoundingClientRect();
        setMenuPoint(clampMenuPoint(rect ? rect.left + 16 : 16, rect ? rect.bottom - 4 : 16));
        setMenuOpen(true);
    };

    /** The row menu trigger anchors the same menu that the context-menu path opens. */
    const openRowMenu = (event: React.MouseEvent<HTMLButtonElement>): void => {
        event.stopPropagation();
        if (menuOpen) {
            closeMenu();
            return;
        }
        props.onMenuTarget(session.id);
        const rect = event.currentTarget.getBoundingClientRect();
        setMenuPoint(clampMenuPoint(rect.right - 180, rect.bottom + 4));
        setMenuOpen(true);
    };

    const run = (action: () => Promise<void>, fallback: string) => {
        setBusy(true);
        setError(undefined);
        void action()
            .then(() => closeMenu())
            .catch(reason => setError(reason instanceof Error && reason.message ? reason.message : fallback))
            .finally(() => setBusy(false));
    };

    const copyLinks = (sessions: readonly SessionInfo[]): void => {
        setError(undefined);
        void platform.copyText(sessions.map(item => sessionLinkFor(props.workspaceId, item.id)).join('\n')).catch(reason => {
            setError(reason instanceof Error && reason.message ? reason.message : 'Cannot copy the session link.');
        });
    };

    const menuItem = (label: string, icon: AgentsIconName | undefined, action: () => void, options: { danger?: boolean; disabled?: boolean; autoFocus?: boolean } = {}) => <button
        type="button"
        role="menuitem"
        autoFocus={options.autoFocus}
        className={options.danger ? 'danger' : undefined}
        disabled={options.disabled || busy}
        onClick={() => {
            closeMenu();
            action();
        }}
    >
        {icon ? <AgentsIcon name={icon} size={14} /> : <span className="arkcode-agents-row-action-icon" aria-hidden="true" />}{label}
    </button>;

    return <>
        <div
            ref={rowRef}
            className={`arkcode-agents-session-item ${props.active ? 'active' : ''} ${props.selected ? 'selected' : ''}`}
            tabIndex={0}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            draggable
            onContextMenu={openContextMenu}
            onKeyDown={event => {
                if (event.key === 'Enter' && event.altKey) {
                    event.preventDefault();
                    openKeyboardMenu();
                } else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
                    event.preventDefault();
                    openKeyboardMenu();
                }
            }}
            onDragStart={event => props.onDragStart(session.id, event)}
            onDragEnd={props.onDragEnd}
        >
            <button className="arkcode-agents-session-open" title={lastUpdatedTooltip(session.modified)} onClick={props.onSelect}>
                {session.pinned && <AgentsIcon name="pin" size={12} className="arkcode-agents-session-pin" />}
                <strong>{title}</strong>
                <SessionState status={status} error={sessionError} />
            </button>
            <div className="arkcode-agents-session-actions">
                <button
                    type="button"
                    className="arkcode-agents-session-quick-action arkcode-agents-row-menu-trigger"
                    title={`Actions for ${title}`}
                    aria-label={`Actions for ${title}`}
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    onClick={openRowMenu}
                ><AgentsIcon name="more" size={14} /></button>
            </div>
            {menuOpen && <>
                <button type="button" className="arkcode-agents-menu-scrim" title="Close menu" aria-label="Close menu" onClick={() => closeMenu()} />
                <div
                    className="arkcode-agents-row-actions"
                    role="menu"
                    aria-label={`Actions for ${title}`}
                    style={menuPoint ? { position: 'fixed', left: menuPoint.x, top: menuPoint.y, right: 'auto' } : undefined}
                    onKeyDown={event => {
                        if (event.key === 'Escape') {
                            event.stopPropagation();
                            closeMenu(true);
                        }
                    }}
                >
                    {bulk ? <>
                        <div className="arkcode-agents-row-actions-heading">{props.selectedSessions.length} sessions selected</div>
                        {menuItem(allPinned ? 'Unpin selected' : 'Pin selected', 'pin', () => {
                            run(() => props.onBulkPin(bulkIds, !allPinned), 'Cannot update the selected sessions.');
                        }, { autoFocus: true })}
                        {menuItem(allArchived ? 'Restore selected' : 'Archive selected', allArchived ? 'archive-restore' : 'archive', () => {
                            run(() => props.onBulkArchive(bulkIds, !allArchived), 'Cannot update the selected sessions.');
                        })}
                        {menuItem('Copy session links', 'link', () => copyLinks(props.selectedSessions))}
                        {menuItem('Delete selected', 'trash', () => props.onBulkDelete(props.selectedSessions), { danger: true })}
                    </> : <>
                        {menuItem('Rename', 'pencil', () => setRenameOpen(true), { autoFocus: true })}
                        {menuItem('Copy session link', 'link', () => copyLinks([session]))}
                        {menuItem('Manage groups', undefined, () => props.onManageGroups(session))}
                        {menuItem(session.pinned ? 'Unpin' : 'Pin', 'pin', () => {
                            run(() => client.setSessionPinned(session.id, !session.pinned), 'Cannot update the session.');
                        })}
                        {menuItem(session.archived ? 'Restore' : 'Archive', session.archived ? 'archive-restore' : 'archive', () => {
                            run(() => client.setSessionArchived(session.id, !session.archived), 'Cannot update the session.');
                        })}
                        {menuItem('Delete', 'trash', () => setDeleteOpen(true), { danger: true })}
                    </>}
                </div>
            </>}
        </div>
        {error && <div className="arkcode-agents-session-error" role="status">{error}</div>}
        {renameOpen && <AgentsNameDialog
            title="Rename session"
            description="Set a title that is easy to find in the session list."
            label="Session title"
            initialValue={title}
            submitLabel="Rename session"
            icon="pencil"
            onClose={() => setRenameOpen(false)}
            onSubmit={async name => {
                await client.renameSession(session.id, name);
                setRenameOpen(false);
            }}
        />}
        {deleteOpen && <AgentsDialog
            title="Delete session?"
            description="This removes the conversation file from the workspace."
            icon="trash"
            danger
            initialFocus="container"
            onClose={() => setDeleteOpen(false)}
            actions={<>
                <button type="button" className="arkcode-agents-secondary-button" onClick={() => setDeleteOpen(false)}>Cancel</button>
                <button type="button" className="arkcode-agents-danger-button" disabled={busy} onClick={() => {
                    setDeleteOpen(false);
                    run(() => client.deleteSession(session.id), 'Cannot delete the session.');
                }}><AgentsIcon name="trash" size={14} />Delete session</button>
            </>}
        >
            <div className="arkcode-agents-delete-session-name">{title}</div>
        </AgentsDialog>}
    </>;
}

function SessionGroupsDialog(props: {
    client: AgentsClientStore;
    sessionTitle: string;
    groups: readonly SessionGroup[];
    selected: readonly string[];
    onClose: () => void;
    onSubmit: (groups: string[]) => Promise<void>;
}): React.ReactElement {
    const [available, setAvailable] = React.useState<SessionGroup[]>([...props.groups]);
    const [selected, setSelected] = React.useState<string[]>([...props.selected]);
    const [newGroupName, setNewGroupName] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [creating, setCreating] = React.useState(false);
    const [error, setError] = React.useState<string>();
    React.useEffect(() => {
        setAvailable([...props.groups]);
    }, [props.groups]);
    const createGroup = async (): Promise<void> => {
        const name = newGroupName.trim();
        if (!name || creating || busy) return;
        setCreating(true);
        setError(undefined);
        try {
            const group = await props.client.createSessionGroup(name);
            setAvailable(current => current.some(item => item.id === group.id) ? current : [...current, group]);
            setSelected(current => current.includes(group.id) ? current : [...current, group.id]);
            setNewGroupName('');
        } catch (reason) {
            setError(reason instanceof Error && reason.message ? reason.message : 'Cannot create the session group.');
        } finally {
            setCreating(false);
        }
    };
    const submit = async (): Promise<void> => {
        setBusy(true);
        setError(undefined);
        try {
            await props.onSubmit(selected);
        } catch (reason) {
            setError(reason instanceof Error && reason.message ? reason.message : 'Cannot update the session groups.');
            setBusy(false);
        }
    };
    return <AgentsDialog
        title="Session groups"
        description={`Choose the groups that contain "${props.sessionTitle}". A session can appear in more than one group.`}
        icon="folder-plus"
        onClose={props.onClose}
        actions={<>
            <button type="button" className="arkcode-agents-secondary-button" onClick={props.onClose}>Cancel</button>
            <button type="button" className="arkcode-agents-primary-button" disabled={busy} onClick={() => void submit()}>{busy ? 'Saving' : 'Save groups'}</button>
        </>}
    >
        <div className="arkcode-agents-group-check-list">
            {available.map(group => {
                const checked = selected.includes(group.id);
                return <button type="button" className={checked ? 'selected' : ''} aria-pressed={checked} key={group.id} onClick={() => setSelected(current => checked ? current.filter(id => id !== group.id) : [...current, group.id])}>
                    <span>{checked ? <AgentsIcon name="check" size={12} /> : null}</span>
                    <AgentsIcon name="folder-plus" size={14} />
                    <strong>{group.name}</strong>
                </button>;
            })}
            {available.length === 0 && <div className="arkcode-agents-group-check-empty">No groups yet. Create one below.</div>}
        </div>
        <div className="arkcode-agents-group-create">
            <input
                value={newGroupName}
                placeholder="New group name"
                aria-label="New group name"
                disabled={creating || busy}
                onChange={event => setNewGroupName(event.target.value)}
                onKeyDown={event => {
                    if (event.key === 'Enter') {
                        event.preventDefault();
                        void createGroup();
                    }
                }}
            />
            <button type="button" className="arkcode-agents-secondary-button" disabled={!newGroupName.trim() || creating || busy} onClick={() => void createGroup()}>
                <AgentsIcon name="plus" size={14} />{creating ? 'Creating' : 'New group'}
            </button>
        </div>
        {error && <div className="arkcode-agents-dialog-error" role="status">{error}</div>}
    </AgentsDialog>;
}

function SessionGroupSection(props: {
    section: SessionSection;
    client: AgentsClientStore;
    renderRow: (session: SessionInfo) => React.ReactElement;
    dropActive: boolean;
    groupIndex: number;
    groupCount: number;
    onDragOver: (event: React.DragEvent<HTMLDivElement>) => void;
    onDragLeave: (event: React.DragEvent<HTMLDivElement>) => void;
    onDrop: (event: React.DragEvent<HTMLDivElement>) => void;
}): React.ReactElement {
    const [open, setOpen] = React.useState(true);
    const [menuOpen, setMenuOpen] = React.useState(false);
    const [renameOpen, setRenameOpen] = React.useState(false);
    const [deleteOpen, setDeleteOpen] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string>();
    const group = props.section.group;
    const first = props.groupIndex <= 0;
    const last = props.groupIndex >= props.groupCount - 1;
    const menuRef = React.useRef<HTMLDivElement>(null);
    React.useEffect(() => {
        if (props.dropActive) setOpen(true);
    }, [props.dropActive]);
    React.useEffect(() => {
        if (!menuOpen) return;
        const close = (event: PointerEvent): void => {
            if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
        };
        const key = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') setMenuOpen(false);
        };
        document.addEventListener('pointerdown', close);
        document.addEventListener('keydown', key);
        return () => {
            document.removeEventListener('pointerdown', close);
            document.removeEventListener('keydown', key);
        };
    }, [menuOpen]);
    if (!group && !props.section.label) {
        return <>{props.section.sessions.map(props.renderRow)}</>;
    }
    const moveGroup = (direction: 'up' | 'down'): void => {
        if (!group) return;
        setBusy(true);
        setError(undefined);
        void props.client.moveSessionGroup(group.id, direction).catch(reason => {
            setError(reason instanceof Error && reason.message ? reason.message : 'Cannot move the group.');
        }).finally(() => setBusy(false));
    };
    return <div
        className={`arkcode-agents-session-section ${props.dropActive ? 'drop-target' : ''}`}
        onDragOver={props.onDragOver}
        onDragEnter={props.onDragOver}
        onDragLeave={props.onDragLeave}
        onDrop={props.onDrop}
    >
        <div className="arkcode-agents-session-section-label grouped">
            <button type="button" className="arkcode-agents-session-section-toggle" aria-expanded={open} onClick={() => setOpen(current => !current)}>
                <AgentsIcon name="chevron-down" size={12} className={open ? 'open' : undefined} />
                {group && <AgentsIcon name="tag" size={12} />}
                <span>{props.section.label}</span>
                <small>{props.section.sessions.length}</small>
            </button>
            {group && <div className="arkcode-agents-session-menu-root arkcode-agents-session-group-menu" ref={menuRef}>
                <button type="button" className="arkcode-agents-row-menu-trigger" title={`Actions for ${group.name}`} aria-label={`Actions for ${group.name}`} aria-expanded={menuOpen} onClick={() => setMenuOpen(current => !current)}>
                    <AgentsIcon name="more" size={14} />
                </button>
                {menuOpen && <div className="arkcode-agents-row-actions" role="menu" aria-label={`Actions for ${group.name}`}>
                    <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); setRenameOpen(true); }}><AgentsIcon name="pencil" size={14} />Rename group</button>
                    <button type="button" role="menuitem" disabled={first || busy} onClick={() => { setMenuOpen(false); moveGroup('up'); }}><AgentsIcon name="arrow-up" size={14} />Move up</button>
                    <button type="button" role="menuitem" disabled={last || busy} onClick={() => { setMenuOpen(false); moveGroup('down'); }}><AgentsIcon name="arrow-down" size={14} />Move down</button>
                    <button type="button" role="menuitem" className="danger" onClick={() => { setMenuOpen(false); setDeleteOpen(true); }}><AgentsIcon name="trash" size={14} />Delete group</button>
                </div>}
            </div>}
        </div>
        {error && <div className="arkcode-agents-session-error" role="status">{error}</div>}
        {open && <>
            {props.section.sessions.map(props.renderRow)}
            {props.section.sessions.length === 0 && <div className="arkcode-agents-session-empty">No sessions</div>}
        </>}
        {group && renameOpen && <AgentsNameDialog
            title="Rename group"
            description="Sessions assigned to this group stay in the group."
            label="Group name"
            initialValue={group.name}
            submitLabel="Rename group"
            icon="pencil"
            onClose={() => setRenameOpen(false)}
            onSubmit={async name => {
                await props.client.renameSessionGroup(group.id, name);
                setRenameOpen(false);
            }}
        />}
        {group && deleteOpen && <AgentsDialog
            title="Delete group?"
            description="The group is removed from this workspace. Sessions stay in the list and keep their messages."
            icon="trash"
            danger
            onClose={() => setDeleteOpen(false)}
            actions={<>
                <button type="button" className="arkcode-agents-secondary-button" onClick={() => setDeleteOpen(false)}>Cancel</button>
                <button type="button" className="arkcode-agents-danger-button" disabled={busy} onClick={() => {
                    setBusy(true);
                    setError(undefined);
                    void props.client.deleteSessionGroup(group.id).then(() => setDeleteOpen(false), reason => {
                        setError(reason instanceof Error && reason.message ? reason.message : 'Cannot delete the group.');
                        setBusy(false);
                    });
                }}><AgentsIcon name="trash" size={14} />Delete group</button>
            </>}
        >
            <div className="arkcode-agents-delete-session-name">{group.name}</div>
        </AgentsDialog>}
    </div>;
}

/** Active and archived sessions; ordered by pinned state and grouped by the session groups. */
export function SessionList(props: SessionListProps): React.ReactElement {
    const { client } = props;
    const state = useAgentsClientState(client);
    const { platform } = useAgentsUi();
    const [internalShowArchived, setInternalShowArchived] = React.useState(false);
    const archivedVisible = props.showArchived ?? internalShowArchived;
    const setArchivedVisible = (show: boolean): void => {
        if (props.onShowArchivedChange) props.onShowArchivedChange(show);
        else setInternalShowArchived(show);
    };
    const [selectedIds, setSelectedIds] = React.useState<Set<string>>(() => new Set(props.activeSessionId ? [props.activeSessionId] : []));
    const [anchorId, setAnchorId] = React.useState<string | undefined>(props.activeSessionId);
    const [draggingIds, setDraggingIds] = React.useState<string[]>([]);
    const [dropTarget, setDropTarget] = React.useState<string>();
    const [dropError, setDropError] = React.useState<string>();
    const [groupDialogId, setGroupDialogId] = React.useState<string>();
    const [bulkDelete, setBulkDelete] = React.useState<readonly SessionInfo[]>();
    const [bulkDeleteBusy, setBulkDeleteBusy] = React.useState(false);
    const [bulkDeleteError, setBulkDeleteError] = React.useState<string>();

    const visible = React.useMemo(() => state.sessions.filter(session => !session.subagentOrigin), [state.sessions]);
    const active = sortSessions(visible.filter(session => !session.archived));
    const archived = sortSessions(visible.filter(session => session.archived));
    const groups = state.groups;
    const sections = props.archivedOnly ? [] : sessionSections(active, groups);
    const list = props.archivedOnly ? archived : active;
    const selectableSessions = React.useMemo(() => {
        if (props.archivedOnly) return visible.filter(session => session.archived);
        if (archivedVisible) return visible;
        return visible.filter(session => !session.archived);
    }, [visible, archivedVisible, props.archivedOnly]);
    const selectedSessions = selectableSessions.filter(session => selectedIds.has(session.id));
    const groupDialogSession = groupDialogId ? state.sessions.find(session => session.id === groupDialogId) : undefined;
    const displayOrder = React.useMemo(() => {
        if (props.archivedOnly) return archived.map(session => session.id);
        const ids = sections.flatMap(section => section.sessions.map(session => session.id));
        if (archivedVisible) ids.push(...archived.map(session => session.id));
        return ids;
    }, [props.archivedOnly, sections, archived, archivedVisible]);

    React.useEffect(() => {
        const activeId = props.activeSessionId;
        if (!activeId) return;
        const available = new Set(selectableSessions.map(session => session.id));
        if (!available.has(activeId)) return;
        setSelectedIds(current => current.has(activeId) ? current : new Set([activeId]));
        setAnchorId(current => current || activeId);
    }, [props.activeSessionId, selectableSessions]);

    React.useEffect(() => {
        const available = new Set(selectableSessions.map(session => session.id));
        setSelectedIds(current => {
            const next = new Set([...current].filter(id => available.has(id)));
            return next.size === current.size ? current : next;
        });
    }, [selectableSessions]);

    const handleSelect = (sessionId: string, event: React.MouseEvent<HTMLButtonElement>): void => {
        if (event.shiftKey) {
            const anchor = anchorId && displayOrder.includes(anchorId) ? anchorId : sessionId;
            const from = displayOrder.indexOf(anchor);
            const to = displayOrder.indexOf(sessionId);
            if (from >= 0 && to >= 0) {
                const start = Math.min(from, to);
                const end = Math.max(from, to);
                setSelectedIds(new Set(displayOrder.slice(start, end + 1)));
                setAnchorId(anchor);
                return;
            }
        }
        if (event.ctrlKey || event.metaKey) {
            setSelectedIds(current => {
                const next = new Set(current);
                if (next.has(sessionId)) next.delete(sessionId);
                else next.add(sessionId);
                return next;
            });
            setAnchorId(sessionId);
            return;
        }
        setSelectedIds(new Set([sessionId]));
        setAnchorId(sessionId);
        setDropError(undefined);
        props.onSelectSession(sessionId);
    };

    const handleMenuTarget = (sessionId: string): void => {
        if (!selectedIds.has(sessionId)) {
            setSelectedIds(new Set([sessionId]));
            setAnchorId(sessionId);
        } else {
            setAnchorId(current => current || sessionId);
        }
    };

    const handleDragStart = (sessionId: string, event: React.DragEvent<HTMLDivElement>): void => {
        if ((event.target as HTMLElement).closest('.arkcode-agents-session-actions, .arkcode-agents-row-actions, .arkcode-agents-menu-scrim')) {
            event.preventDefault();
            return;
        }
        const ids = selectedIds.has(sessionId) && selectedSessions.length > 0
            ? selectedSessions.map(session => session.id)
            : [sessionId];
        if (!selectedIds.has(sessionId)) {
            setSelectedIds(new Set([sessionId]));
            setAnchorId(sessionId);
        }
        setDropError(undefined);
        setDraggingIds(ids);
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('application/x-arkcode-sessions', JSON.stringify(ids));
        event.dataTransfer.setData('text/plain', ids.join('\n'));
    };

    const handleDragEnd = (): void => {
        setDraggingIds([]);
        setDropTarget(undefined);
    };

    const handleDragOver = (section: SessionSection, event: React.DragEvent<HTMLDivElement>): void => {
        if (!draggingIds.length) return;
        if (!section.group && section.key !== 'ungrouped') return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'move';
        setDropTarget(section.key);
    };

    const handleDragLeave = (section: SessionSection, event: React.DragEvent<HTMLDivElement>): void => {
        if (event.currentTarget.contains(event.relatedTarget as Node)) return;
        setDropTarget(current => current === section.key ? undefined : current);
    };

    const handleDrop = (section: SessionSection, event: React.DragEvent<HTMLDivElement>): void => {
        event.preventDefault();
        event.stopPropagation();
        let ids = draggingIds;
        if (ids.length === 0) {
            try {
                const raw = event.dataTransfer.getData('application/x-arkcode-sessions');
                const parsed: unknown = raw ? JSON.parse(raw) : [];
                if (Array.isArray(parsed)) ids = parsed.filter((item): item is string => typeof item === 'string');
            } catch {
                ids = event.dataTransfer.getData('text/plain').split('\n').filter(Boolean);
            }
        }
        setDropTarget(undefined);
        setDraggingIds([]);
        if (ids.length === 0) return;
        if (!section.group && section.key !== 'ungrouped') return;
        setDropError(undefined);
        const groupId = section.group?.id;
        const updates = ids.map(id => {
            const session = state.sessions.find(item => item.id === id);
            if (!session) return Promise.resolve();
            const nextGroups = groupId
                ? (session.groups.includes(groupId) ? session.groups : [...session.groups, groupId])
                : [];
            if (session.groups.length === nextGroups.length && session.groups.every((group, index) => group === nextGroups[index])) {
                return Promise.resolve();
            }
            return client.setSessionGroups(id, nextGroups);
        });
        void Promise.all(updates).catch(reason => {
            setDropError(reason instanceof Error && reason.message ? reason.message : 'Cannot move the selected sessions.');
        });
    };

    const updateBulkPin = (sessionIds: string[], pinned: boolean): Promise<void> => {
        return Promise.all(sessionIds.map(id => client.setSessionPinned(id, pinned))).then(() => undefined);
    };

    const updateBulkArchive = (sessionIds: string[], archivedState: boolean): Promise<void> => {
        return Promise.all(sessionIds.map(id => client.setSessionArchived(id, archivedState))).then(() => undefined);
    };

    const openBulkDelete = (sessions: readonly SessionInfo[]): void => {
        setBulkDelete(sessions);
        setBulkDeleteError(undefined);
    };

    const deleteBulkSessions = async (): Promise<void> => {
        const sessionsToDelete = bulkDelete;
        if (!sessionsToDelete?.length) return;
        setBulkDeleteBusy(true);
        setBulkDeleteError(undefined);
        try {
            for (const session of sessionsToDelete) {
                await client.deleteSession(session.id);
            }
            setSelectedIds(new Set());
            setBulkDelete(undefined);
        } catch (reason) {
            setBulkDeleteError(reason instanceof Error && reason.message ? reason.message : 'Cannot delete the selected sessions.');
        } finally {
            setBulkDeleteBusy(false);
        }
    };

    const renderRow = (session: SessionInfo) => <SessionRow
        key={session.id}
        client={client}
        session={session}
        status={state.statuses[session.id]}
        sessionError={client.getSessionView(session.id).error}
        active={session.id === props.activeSessionId}
        selected={selectedIds.has(session.id)}
        selectedSessions={selectedSessions}
        groups={groups}
        workspaceId={state.workspace?.id}
        onSelect={event => handleSelect(session.id, event)}
        onMenuTarget={handleMenuTarget}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onBulkPin={updateBulkPin}
        onBulkArchive={updateBulkArchive}
        onBulkDelete={openBulkDelete}
        onManageGroups={sessionItem => setGroupDialogId(sessionItem.id)}
    />;

    return <div className="arkcode-agents-session-list" data-arkcode-agents-theme={platform.getTheme()}>
        <div className="arkcode-agents-session-new">
            <button type="button" title="New session" aria-label="New session" onClick={props.onCreateSession}>
                <AgentsIcon name="plus" size={14} />New session
            </button>
        </div>
        {dropError && <div className="arkcode-agents-session-error" role="status">{dropError}</div>}
        <div className="arkcode-agents-session-items">
            {props.archivedOnly
                ? archived.map(renderRow)
                : sections.map(section => <SessionGroupSection
                    key={section.key}
                    section={section}
                    client={client}
                    renderRow={renderRow}
                    dropActive={dropTarget === section.key}
                    groupIndex={section.group ? groups.findIndex(item => item.id === section.group?.id) : -1}
                    groupCount={groups.length}
                    onDragOver={event => handleDragOver(section, event)}
                    onDragLeave={event => handleDragLeave(section, event)}
                    onDrop={event => handleDrop(section, event)}
                />)}
            {groups.length === 0 && list.length === 0 && <div className="arkcode-agents-session-empty">
                {props.emptyLabel || (state.sessionsLoaded ? 'No sessions yet' : 'Loading sessions…')}
            </div>}
        </div>
        {!props.archivedOnly && archivedVisible && <div className="arkcode-agents-archived-sessions">
            <button type="button" className={`arkcode-agents-archived-label ${archivedVisible ? 'open' : ''}`} aria-expanded={archivedVisible} onClick={() => setArchivedVisible(!archivedVisible)}>
                <AgentsIcon name="chevron-down" size={14} />
                <span>Archived</span>
                <small>{archived.length}</small>
            </button>
            {archivedVisible && <div className="arkcode-agents-session-items archived">
                {archived.map(renderRow)}
                {archived.length === 0 && <div className="arkcode-agents-session-empty">No archived sessions</div>}
            </div>}
        </div>}
        {groupDialogSession && <SessionGroupsDialog
            client={client}
            sessionTitle={sessionDisplayTitle(groupDialogSession)}
            groups={groups}
            selected={groupDialogSession.groups}
            onClose={() => setGroupDialogId(undefined)}
            onSubmit={async nextGroups => {
                await client.setSessionGroups(groupDialogSession.id, nextGroups);
                setGroupDialogId(undefined);
            }}
        />}
        {bulkDelete && <AgentsDialog
            title={`Delete ${bulkDelete.length === 1 ? 'session' : `${bulkDelete.length} sessions`}?`}
            description="This removes the conversation files from the workspace."
            icon="trash"
            danger
            initialFocus="container"
            onClose={() => setBulkDelete(undefined)}
            actions={<>
                <button type="button" className="arkcode-agents-secondary-button" onClick={() => setBulkDelete(undefined)}>Cancel</button>
                <button type="button" className="arkcode-agents-danger-button" disabled={bulkDeleteBusy} onClick={() => void deleteBulkSessions()}>
                    <AgentsIcon name="trash" size={14} />{bulkDeleteBusy ? 'Deleting' : 'Delete selected'}
                </button>
            </>}
        >
            <div className="arkcode-agents-bulk-delete-list">
                {bulkDelete.map(session => <div className="arkcode-agents-delete-session-name" key={session.id}>{sessionDisplayTitle(session)}</div>)}
            </div>
            {bulkDeleteError && <div className="arkcode-agents-dialog-error" role="status">{bulkDeleteError}</div>}
        </AgentsDialog>}
    </div>;
}
