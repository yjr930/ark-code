import { CommandContribution, CommandRegistry, ContributionProvider, Disposable, MessageService } from '@theia/core';
import { ContextMenuRenderer, FrontendApplicationContribution, QuickInputService } from '@theia/core/lib/browser';
import { CancellationError, isCancelled } from '@theia/core/lib/common/cancellation';
import { MenuContribution, MenuModelRegistry } from '@theia/core/lib/common/menu';
import type { QuickPickInput, QuickPickValue } from '@theia/core/lib/common/quick-pick-service';
import URI from '@theia/core/lib/common/uri';
import { getCurrentPort } from '@theia/core/lib/electron-browser/messaging/electron-local-ws-connection-source';
import { inject, injectable, named } from '@theia/core/shared/inversify';
import { FileDialogService } from '@theia/filesystem/lib/browser/file-dialog/file-dialog-service';
import type { SshHost } from '../common/ssh-recovery';
import { ARK_OPEN_WORKSPACE_ID, ARK_RECENT_WORKSPACE_ID } from '../common/workbench-mode';
import type { WorkspacePages, WorkspaceUpdate } from '../common/workspace-pages';
import { AppContribution } from './app-bar-contribution';
import { AppBarService } from './app-bar-service';
import { ApplicationShellWithAppBar } from './application-shell-with-app-bar';
import { DirectoryWorkspaceService } from './directory-workspace-service';
import { WorkspaceIcons } from './workspace-icons';

const openWorkspace = { id: ARK_OPEN_WORKSPACE_ID, label: 'Open Workspace...' };
const openRecent = { id: ARK_RECENT_WORKSPACE_ID, label: 'Open Recent Workspace...' };
export const openRecentSsh = { id: 'arkcode.workspace.openRecentSsh' };
type RecentEntry = URI | SshHost;
const iconMenu = ['arkcode-workspace-icon'];
const iconActions = [
    { id: 'arkcode.workspace.editLogo', label: 'Edit Workspace Logo', action: 'logo' },
    { id: 'arkcode.workspace.chooseColor', label: 'Choose Workspace Color', action: 'color' },
    { id: 'arkcode.workspace.close', label: 'Close Workspace', action: 'close' }
] as const;

/** Match the directory URI used by the workspace service, including for selections with a trailing slash. */
function directoryId(uri: URI): string {
    const normalized = uri.withoutQuery().withoutFragment().normalizePath();
    return (normalized.path.base || normalized.parent.path.isRoot ? normalized : normalized.parent).toString();
}

type WorkspaceIcon = { logo: string; color: string };

interface WorkspaceDragState {
    pointerId: number;
    button: HTMLButtonElement;
    key: string;
    list: HTMLElement;
    startX: number;
    startY: number;
    pointerY: number;
    dragging: boolean;
    originalOrder: string[];
    frame?: number;
    cleanup?: () => void;
}

function sameOrder(first: string[], second: string[]): boolean {
    return first.length === second.length && first.every((key, index) => key === second[index]);
}

function validIcon(value: unknown): value is WorkspaceIcon {
    return !!value && typeof value === 'object'
        && 'logo' in value && typeof value.logo === 'string' && /^\p{L}$/u.test(value.logo)
        && 'color' in value && typeof value.color === 'string' && /^#[0-9a-f]{6}$/i.test(value.color);
}

@injectable()
export class WorkspaceRailContribution implements FrontendApplicationContribution, CommandContribution, MenuContribution {
    @inject(ApplicationShellWithAppBar)
    protected readonly shell: ApplicationShellWithAppBar;

    @inject(DirectoryWorkspaceService)
    protected readonly workspaces: DirectoryWorkspaceService;

    @inject(AppBarService)
    protected readonly appBarService: AppBarService;

    @inject(ContributionProvider) @named(AppContribution)
    protected readonly apps: ContributionProvider<AppContribution>;

    @inject(WorkspaceIcons)
    protected readonly icons: WorkspaceIcons;

    @inject(FileDialogService)
    protected readonly dialogs: FileDialogService;

    @inject(CommandRegistry)
    protected readonly commands: CommandRegistry;

    @inject(QuickInputService)
    protected readonly input: QuickInputService;

    @inject(ContextMenuRenderer)
    protected readonly contextMenu: ContextMenuRenderer;

    @inject(MessageService)
    protected readonly messages: MessageService;

    private readonly storageKey = `arkcode.workspaceRail:${getCurrentPort() ?? location.port}`;
    private buttons = new Map<string, HTMLButtonElement>();
    private readonly buttonKeys = new WeakMap<HTMLButtonElement, string>();
    private readonly iconReads = new WeakMap<HTMLButtonElement, symbol>();
    private readonly renderedIcons = new WeakMap<HTMLButtonElement, WorkspaceIcon>();
    private addButton?: HTMLButtonElement;
    private listCleanup?: () => void;
    private drag?: WorkspaceDragState;
    private stopUpdates?: () => void;
    private active?: string;
    private appListener?: Disposable;

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(openWorkspace, { execute: () => this.chooseDirectory() });
        commands.registerCommand(openRecent, { execute: () => this.run(() => this.chooseRecent()) });
        commands.registerCommand({ id: 'arkcode.workspace.openRecentEntry' }, {
            execute: (entry: RecentEntry) => this.run(() => this.openRecentEntry(entry))
        });
        for (const { id, label, action } of iconActions) {
            const available = (key: string) => this.buttons.has(key);
            commands.registerCommand({ id, label }, {
                isVisible: available,
                isEnabled: available,
                execute: (key: string) => this.run(async () => {
                    const button = this.buttons.get(key);
                    if (!button) {
                        return;
                    }
                    if (action === 'close') {
                        await this.closeWorkspace(key, button);
                    } else {
                        const uri = new URI(key);
                        await this.icons.edit(uri, action);
                        const pages = this.workspaces.workspacePages;
                        if (pages) {
                            void pages.icons().catch(error => console.warn('Could not notify workspace pages of icon changes.', error));
                        }
                        await this.renderIcon(button, uri);
                    }
                })
            });
        }
    }

    registerMenus(menus: MenuModelRegistry): void {
        iconActions.forEach(({ id }, index) => menus.registerMenuAction(iconMenu, { commandId: id, order: String(index) }));
    }

    async onDidInitializeLayout(): Promise<void> {
        await this.workspaces.ready;
        const workspace = this.workspaces.workspace;
        if (workspace?.isDirectory && workspace.resource.scheme === 'file') {
            this.active = directoryId(workspace.resource);
            this.restoreApp(this.active);
        }
        const list = document.createElement('nav');
        list.className = 'ark-workspaces';
        list.setAttribute('aria-label', 'Workspaces');
        const onKeyDown = (event: KeyboardEvent) => this.navigate(event, list);
        const onPointerDown = (event: PointerEvent) => this.startDrag(event, list);
        list.addEventListener('keydown', onKeyDown);
        list.addEventListener('pointerdown', onPointerDown);
        this.listCleanup = () => {
            list.removeEventListener('keydown', onKeyDown);
            list.removeEventListener('pointerdown', onPointerDown);
        };
        const add = document.createElement('button');
        this.addButton = add;
        add.type = 'button';
        add.className = 'ark-workspace-add';
        add.textContent = '+';
        add.title = openWorkspace.label;
        add.setAttribute('aria-label', add.title);
        add.onclick = () => this.chooseDirectory();
        list.append(add);
        const pages = this.workspaces.workspacePages;
        if (pages) {
            await this.joinPages(pages, list);
        } else {
            const directories = this.restoreDirectories();
            if (this.active) {
                directories.add(this.active);
            }
            this.reconcile(list, [...directories]);
            this.saveDirectories();
        }
        this.shell.getWorkspaceRail().node.replaceChildren(list);
        const active = this.active && this.buttons.get(this.active);
        if (active) {
            requestAnimationFrame(() => active.scrollIntoView({ block: 'nearest' }));
        }
    }

    onStop(): void {
        if (this.drag) {
            this.cancelDrag(this.drag);
        }
        this.listCleanup?.();
        this.listCleanup = undefined;
        this.stopUpdates?.();
        this.stopUpdates = undefined;
        this.appListener?.dispose();
    }

    private async joinPages(pages: WorkspacePages, list: HTMLElement): Promise<void> {
        const remote = this.workspaces.remoteScope !== undefined;
        let foreground = true;
        let updated = false;
        this.stopUpdates = pages.onUpdate(({ directories, active, refreshIcons }: WorkspaceUpdate) => {
            updated = true;
            const returning = active && !foreground;
            foreground = active;
            if (returning) {
                this.workspaces.markWorkspaceActive();
            }
            this.reconcile(list, directories, refreshIcons || (returning && !remote));
            // A starting renderer joins with a provisional order. Only the foreground broadcast commits it.
            if (remote && active) {
                this.workspaces.saveRemoteSession(directories, this.active);
            }
        });
        const directories = remote
            ? await pages.join(this.active, this.workspaces.remoteDirectories)
            : await pages.join(this.active);
        // A broadcast can arrive before the join reply. Keep the newer window state.
        if (!updated) {
            this.reconcile(list, directories);
        }
    }

    private reconcile(list: HTMLElement, directories: string[], refreshIcons = false): void {
        const keys = new Set(directories);
        for (const [key, button] of this.buttons) {
            if (!keys.has(key)) {
                this.evict(key, button);
            }
        }
        // Keep map order in sync with the DOM for next/previous selection on close.
        const ordered = new Map<string, HTMLButtonElement>();
        for (const key of keys) {
            const existing = this.buttons.get(key);
            const button = existing ?? this.createIcon(key);
            const before = list.children[ordered.size]; // The Add button always comes last.
            if (button !== before) {
                list.insertBefore(button, before);
            }
            ordered.set(key, button);
            if (existing && refreshIcons) {
                void this.run(() => this.renderIcon(existing, new URI(key)));
            }
        }
        this.buttons = ordered;
    }

    private appStorageKey(directory: string): string {
        // The remembered app survives restarts and is shared across windows, so it does not depend on the port.
        const scope = this.workspaces.remoteScope;
        return scope === undefined ? `arkcode.workspaceApp:${directory}` : `arkcode.workspaceApp:remote:${scope}:${directory}`;
    }

    private restoreApp(directory: string): void {
        this.appListener?.dispose();
        this.appListener = undefined;
        // The app bar has already selected Editor. Only a registered app can override that default.
        try {
            const id = localStorage.getItem(this.appStorageKey(directory));
            const apps = this.apps.getContributions();
            const app = (id ? apps.find(candidate => candidate.id === id) : undefined)
                ?? apps.find(candidate => candidate.id === 'agents')
                ?? apps.find(candidate => candidate.id === 'editor')
                ?? apps[0];
            if (app && app.id !== this.appBarService.currentApp?.id) {
                this.appBarService.setCurrentApp(app);
            }
        } catch (error) {
            console.warn('Could not restore the workspace app.', error);
        }
        this.appListener = this.appBarService.onDidChangeCurrentApp(app => this.saveApp(directory, app?.id));
    }

    private saveApp(directory: string, id: string | undefined): void {
        try {
            const key = this.appStorageKey(directory);
            if (id) {
                localStorage.setItem(key, id);
            } else {
                localStorage.removeItem(key);
            }
        } catch (error) {
            console.warn('Could not save the workspace app.', error);
        }
    }

    private createIcon(key: string): HTMLButtonElement {
        const uri = new URI(key);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'ark-workspace-icon';
        button.title = uri.authority ? uri.toString(true) : uri.path.fsPath();
        this.buttonKeys.set(button, key);
        button.setAttribute('aria-label', button.title);
        button.setAttribute('aria-pressed', String(key === this.active));
        button.onclick = () => this.run(() => this.open(uri));
        button.oncontextmenu = event => {
            event.preventDefault();
            event.stopPropagation();
            this.contextMenu.render({ menuPath: iconMenu, anchor: event, context: button, args: [key], includeAnchorArg: false });
        };
        const cached = this.restoreIcon(key);
        if (cached) {
            this.applyIcon(button, cached);
        } else {
            const first = uri.path.base.normalize('NFC').match(/\p{L}/u)?.[0] ?? 'W';
            const upper = first.toUpperCase();
            button.textContent = /^\p{L}$/u.test(upper) ? upper : first;
        }
        // Recheck the workspace file even on a cache hit to pick up external edits.
        void this.run(() => this.renderIcon(button, uri));
        return button;
    }

    private iconStorageKey(directory: string): string {
        return `${this.storageKey}:icon:${directory}`;
    }

    private restoreIcon(directory: string): WorkspaceIcon | undefined {
        try {
            const saved = sessionStorage.getItem(this.iconStorageKey(directory));
            const icon: unknown = saved && JSON.parse(saved);
            return validIcon(icon) ? icon : undefined;
        } catch (error) {
            console.warn('Could not restore the workspace icon.', error);
            return undefined;
        }
    }

    private saveIcon(directory: string, icon?: WorkspaceIcon): void {
        try {
            const key = this.iconStorageKey(directory);
            if (icon) {
                sessionStorage.setItem(key, JSON.stringify({ logo: icon.logo, color: icon.color }));
            } else {
                sessionStorage.removeItem(key);
            }
        } catch (error) {
            console.warn('Could not save the workspace icon.', error);
        }
    }

    private async renderIcon(button: HTMLButtonElement, uri: URI): Promise<void> {
        const request = Symbol();
        this.iconReads.set(button, request);
        const icon = await this.icons.read(uri);
        const key = uri.toString();
        // Close or a newer read after an edit supersedes the pending result.
        if (this.buttons.get(key) !== button || this.iconReads.get(button) !== request || !validIcon(icon)) {
            return;
        }
        const rendered = this.renderedIcons.get(button);
        if (!rendered || rendered.logo !== icon.logo || rendered.color !== icon.color) {
            this.applyIcon(button, icon);
            this.saveIcon(key, icon);
        }
    }

    private applyIcon(button: HTMLButtonElement, { logo, color }: WorkspaceIcon): void {
        this.renderedIcons.set(button, { logo, color });
        button.textContent = logo;
        button.style.setProperty('--ark-workspace-color', color);
        button.style.removeProperty('background-color');
        button.style.removeProperty('color');
    }

    private navigate(event: KeyboardEvent, list: HTMLElement): void {
        const button = event.target;
        if (!(button instanceof HTMLButtonElement) || event.ctrlKey || event.metaKey || event.shiftKey) {
            return;
        }
        if (event.altKey) {
            if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && this.buttonKeys.has(button)) {
                event.preventDefault();
                void this.moveWithKeyboard(list, button, event.key === 'ArrowUp' ? -1 : 1);
            }
            return;
        }
        const target = event.key === 'ArrowUp' ? button.previousElementSibling
            : event.key === 'ArrowDown' ? button.nextElementSibling
            : event.key === 'Home' ? button.parentElement?.firstElementChild
            : event.key === 'End' ? button.parentElement?.lastElementChild : undefined;
        if (target instanceof HTMLButtonElement) {
            event.preventDefault();
            target.focus();
        }
    }

    private async moveWithKeyboard(list: HTMLElement, button: HTMLButtonElement, offset: -1 | 1): Promise<void> {
        const key = this.buttonKeys.get(button);
        if (!key || !this.buttons.has(key)) {
            return;
        }
        const order = [...this.buttons.keys()];
        const index = order.indexOf(key);
        const target = index + offset;
        if (index < 0 || target < 0 || target >= order.length) {
            return;
        }
        const previousOrder = [...order];
        order.splice(index, 1);
        order.splice(target, 0, key);
        this.applyOrder(list, order);
        button.focus();
        await this.persistOrder(list, key, order[target + 1], previousOrder);
    }

    private startDrag(event: PointerEvent, list: HTMLElement): void {
        if (event.button !== 0 || !event.isPrimary) {
            return;
        }
        const target = event.target;
        if (!(target instanceof Element)) {
            return;
        }
        const button = target.closest<HTMLButtonElement>('.ark-workspace-icon');
        const key = button && this.buttonKeys.get(button);
        if (!button || !key || !list.contains(button) || button === this.addButton) {
            return;
        }
        // A new primary press ends any drag whose pointerup was lost outside the window.
        if (this.drag) {
            this.cancelDrag(this.drag);
        }
        const state: WorkspaceDragState = {
            pointerId: event.pointerId,
            button,
            key,
            list,
            startX: event.clientX,
            startY: event.clientY,
            pointerY: event.clientY,
            dragging: false,
            originalOrder: [...this.buttons.keys()]
        };
        const onPointerMove = (move: PointerEvent) => {
            if (move.pointerId !== state.pointerId) {
                return;
            }
            state.pointerY = move.clientY;
            if (!state.dragging) {
                if (Math.hypot(move.clientX - state.startX, move.clientY - state.startY) < 4) {
                    return;
                }
                this.beginDrag(state);
            }
            this.updateDragOrder(state);
        };
        const onPointerUp = (up: PointerEvent) => {
            if (up.pointerId === state.pointerId) {
                void this.finishDrag(state);
            }
        };
        const onPointerCancel = (cancel: PointerEvent) => {
            if (cancel.pointerId === state.pointerId) {
                this.cancelDrag(state);
            }
        };
        const onKeyDown = (keyEvent: KeyboardEvent) => {
            if (keyEvent.key === 'Escape' && state.dragging) {
                keyEvent.preventDefault();
                keyEvent.stopPropagation();
                this.cancelDrag(state);
            }
        };
        const onBlur = () => this.cancelDrag(state);
        window.addEventListener('pointermove', onPointerMove);
        window.addEventListener('pointerup', onPointerUp);
        window.addEventListener('pointercancel', onPointerCancel);
        window.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('blur', onBlur);
        state.cleanup = () => {
            window.removeEventListener('pointermove', onPointerMove);
            window.removeEventListener('pointerup', onPointerUp);
            window.removeEventListener('pointercancel', onPointerCancel);
            window.removeEventListener('keydown', onKeyDown, true);
            window.removeEventListener('blur', onBlur);
            if (state.frame !== undefined) {
                cancelAnimationFrame(state.frame);
                state.frame = undefined;
            }
            if (button.hasPointerCapture(state.pointerId)) {
                button.releasePointerCapture(state.pointerId);
            }
        };
        try {
            button.setPointerCapture(event.pointerId);
        } catch (error) {
            console.warn('Could not capture the pointer for workspace reordering.', error);
        }
        this.drag = state;
    }

    private beginDrag(state: WorkspaceDragState): void {
        state.dragging = true;
        state.list.classList.add('ark-workspace-reordering');
        state.button.classList.add('ark-workspace-dragging');
        state.frame = requestAnimationFrame(() => this.autoScroll(state));
    }

    private autoScroll(state: WorkspaceDragState): void {
        if (this.drag !== state || !state.dragging) {
            return;
        }
        const { list } = state;
        const bounds = list.getBoundingClientRect();
        const edge = 24;
        const direction = state.pointerY < bounds.top + edge ? -1
            : state.pointerY > bounds.bottom - edge ? 1 : 0;
        if (direction !== 0 && list.scrollHeight > list.clientHeight) {
            const previous = list.scrollTop;
            list.scrollTop = previous + direction * 6;
            if (list.scrollTop !== previous) {
                this.updateDragOrder(state);
            }
        }
        if (this.drag === state && state.dragging) {
            state.frame = requestAnimationFrame(() => this.autoScroll(state));
        }
    }

    private updateDragOrder(state: WorkspaceDragState): void {
        const { list, button, pointerY } = state;
        let before: Element | null = this.addButton ?? null;
        for (const child of Array.from(list.children)) {
            if (!(child instanceof HTMLButtonElement) || child === button || child === this.addButton) {
                continue;
            }
            if (!this.buttonKeys.has(child)) {
                continue;
            }
            const rect = child.getBoundingClientRect();
            if (pointerY < rect.top + rect.height / 2) {
                before = child;
                break;
            }
        }
        if (!before || button.nextElementSibling === before) {
            return;
        }
        list.insertBefore(button, before);
        this.syncButtons(list);
    }

    private syncButtons(list: HTMLElement): void {
        const ordered = new Map<string, HTMLButtonElement>();
        const remaining = new Map(this.buttons);
        for (const child of Array.from(list.children)) {
            if (child instanceof HTMLButtonElement) {
                const key = this.buttonKeys.get(child);
                if (key !== undefined && remaining.has(key)) {
                    ordered.set(key, child);
                    remaining.delete(key);
                }
            }
        }
        for (const [key, button] of remaining) {
            ordered.set(key, button);
        }
        this.buttons = ordered;
    }

    private applyOrder(list: HTMLElement, order: string[]): void {
        const focused = [...this.buttons.values()].find(button => button === document.activeElement);
        const ordered = new Map<string, HTMLButtonElement>();
        const place = (key: string, button: HTMLButtonElement) => {
            const before = list.children[ordered.size]; // The Add button always comes last.
            if (button !== before) {
                list.insertBefore(button, before);
            }
            ordered.set(key, button);
        };
        for (const key of order) {
            const button = this.buttons.get(key);
            if (button) {
                place(key, button);
            }
        }
        // Keep entries that arrived from an update during the drag.
        for (const [key, button] of this.buttons) {
            if (!ordered.has(key)) {
                place(key, button);
            }
        }
        this.buttons = ordered;
        if (focused && document.activeElement !== focused) {
            focused.focus();
        }
    }

    private async finishDrag(state: WorkspaceDragState): Promise<void> {
        if (this.drag !== state) {
            return;
        }
        const wasDragging = state.dragging;
        this.cleanupDrag(state);
        if (!wasDragging) {
            return;
        }
        this.suppressClick(state.button);
        const order = [...this.buttons.keys()];
        if (sameOrder(order, state.originalOrder)) {
            return;
        }
        const index = order.indexOf(state.key);
        const before = index >= 0 ? order[index + 1] : undefined;
        await this.persistOrder(state.list, state.key, before, state.originalOrder);
    }

    private cancelDrag(state: WorkspaceDragState): void {
        if (this.drag !== state) {
            return;
        }
        const wasDragging = state.dragging;
        this.cleanupDrag(state);
        if (wasDragging) {
            this.suppressClick(state.button);
            this.applyOrder(state.list, state.originalOrder);
        }
    }

    private cleanupDrag(state: WorkspaceDragState): void {
        state.cleanup?.();
        state.cleanup = undefined;
        state.dragging = false;
        state.list.classList.remove('ark-workspace-reordering');
        state.button.classList.remove('ark-workspace-dragging');
        if (this.drag === state) {
            this.drag = undefined;
        }
    }

    private suppressClick(button: HTMLButtonElement): void {
        let timer = 0;
        const handler = (event: MouseEvent) => {
            if (event.target instanceof Node && button.contains(event.target)) {
                event.preventDefault();
                event.stopPropagation();
            }
            cleanup();
        };
        const cleanup = () => {
            window.removeEventListener('click', handler, true);
            window.clearTimeout(timer);
        };
        window.addEventListener('click', handler, true);
        timer = window.setTimeout(cleanup, 250);
    }

    private async persistOrder(list: HTMLElement, key: string, before: string | undefined, previousOrder: string[]): Promise<void> {
        const pages = this.workspaces.workspacePages;
        if (!pages) {
            // Browser mode keeps its own order in session storage.
            this.saveDirectories();
            return;
        }
        await this.run(async () => {
            let moved = false;
            try {
                moved = await pages.move(key, before);
            } finally {
                if (!moved) {
                    this.applyOrder(list, previousOrder);
                }
            }
            if (!moved) {
                void this.messages.error('Could not reorder workspaces.');
            }
        });
    }

    private restoreDirectories(): Set<string> {
        const directories = new Set<string>();
        try {
            const saved: unknown = JSON.parse(sessionStorage.getItem(this.storageKey) ?? '[]');
            if (Array.isArray(saved)) {
                for (const entry of saved) {
                    if (typeof entry === 'string' && entry.startsWith('file:')) {
                        const uri = new URI(entry);
                        if (uri.path.isAbsolute) {
                            directories.add(directoryId(uri));
                        }
                    }
                }
            }
        } catch (error) {
            console.warn('Could not restore the workspace rail.', error);
        }
        return directories;
    }

    private saveDirectories(): void {
        try {
            sessionStorage.setItem(this.storageKey, JSON.stringify([...this.buttons.keys()]));
        } catch (error) {
            console.warn('Could not save the workspace rail.', error);
        }
    }

    private chooseDirectory(): Promise<void> {
        return this.run(async () => {
            const uri = await this.dialogs.showOpenDialog({
                title: 'Open Workspace', canSelectFiles: false, canSelectFolders: true, canSelectMany: false
            });
            if (uri) {
                await this.open(uri);
            }
        });
    }

    private async chooseRecent(): Promise<void> {
        const { directories, hosts } = await this.workspaces.recentEntries();
        if (!directories.length && !hosts.length) {
            void this.messages.info('No recent workspaces.');
            return;
        }
        const items: QuickPickInput<QuickPickValue<RecentEntry>>[] = directories.map(({ uri, label, description }) =>
            ({ value: uri, label, description }));
        if (directories.length && hosts.length) {
            items.push({ type: 'separator' });
        }
        for (const host of hosts) {
            items.push({ value: host, label: `${host.user}@${host.host}`, description: 'SSH · New Window' });
        }
        const picked = await this.input.showQuickPick(items, {
            placeholder: 'Open Recent Workspace', matchOnDescription: true, sortByLabel: false
        });
        if (picked) {
            await this.openRecentEntry(picked.value);
        }
    }

    private async openRecentEntry(entry: RecentEntry): Promise<void> {
        if (entry instanceof URI) {
            await this.open(entry);
        } else {
            await this.commands.executeCommand(openRecentSsh.id, entry);
        }
    }

    private async closeWorkspace(key: string, button: HTMLButtonElement): Promise<void> {
        let target: string | undefined;
        if (key === this.active) {
            const directories = [...this.buttons.keys()];
            const index = directories.indexOf(key);
            target = directories[index + 1] ?? directories[index - 1];
        }
        const pages = this.workspaces.workspacePages;
        if (pages) {
            // Main publishes membership only after the renderer accepts the close.
            await pages.close(key, target);
            return;
        }
        if (key === this.active && !await this.workspaces.closeAndSwitch(target ? new URI(target) : undefined)) {
            return;
        }
        const next = button.nextElementSibling;
        this.evict(key, button);
        this.saveDirectories();
        if (next instanceof HTMLButtonElement) {
            next.focus();
        }
    }

    private evict(key: string, button: HTMLButtonElement): void {
        if (key === this.active) {
            // Stop app changes during shutdown from restoring the closed directory's selection.
            this.appListener?.dispose();
            this.appListener = undefined;
            this.active = undefined;
        }
        this.buttons.delete(key);
        this.saveIcon(key, undefined);
        button.remove();
    }

    private async open(uri: URI): Promise<void> {
        const key = uri.scheme === 'file' ? directoryId(uri) : undefined;
        if (key && key === this.active) {
            return;
        }
        const pages = this.workspaces.workspacePages;
        const button = key && pages ? this.buttons.get(key) : undefined;
        const pending = key && pages ? button ?? this.addButton : undefined;
        const remoteSwitch = button && this.workspaces.remoteScope !== undefined;
        if (remoteSwitch && pending?.getAttribute('aria-busy') === 'true') {
            return;
        }
        pending?.setAttribute('aria-busy', 'true');
        try {
            if (remoteSwitch && key && pages) {
                // Main can activate a resident page without another remote directory stat.
                if (!await pages.open(key)) {
                    throw new Error(`Could not open workspace: ${key}`);
                }
            } else {
                await this.workspaces.openWorkspace(uri, { preserveWindow: true });
            }
        } finally {
            pending?.removeAttribute('aria-busy');
        }
    }

    private async run(action: () => Promise<void>): Promise<void> {
        try {
            await action();
        } catch (error) {
            if (error instanceof CancellationError || (error instanceof Error && isCancelled(error))) {
                return;
            }
            void this.messages.error(error instanceof Error ? error.message : String(error));
        }
    }
}
