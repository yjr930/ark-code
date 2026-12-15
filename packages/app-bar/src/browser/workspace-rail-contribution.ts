import { CommandContribution, CommandRegistry, ContributionProvider, Disposable, MessageService } from '@theia/core';
import { ContextMenuRenderer, FrontendApplicationContribution, QuickInputService } from '@theia/core/lib/browser';
import { CancellationError, isCancelled } from '@theia/core/lib/common/cancellation';
import { MenuContribution, MenuModelRegistry } from '@theia/core/lib/common/menu';
import URI from '@theia/core/lib/common/uri';
import { getCurrentPort } from '@theia/core/lib/electron-browser/messaging/electron-local-ws-connection-source';
import { inject, injectable, named } from '@theia/core/shared/inversify';
import { FileDialogService } from '@theia/filesystem/lib/browser/file-dialog/file-dialog-service';
import { ARK_OPEN_WORKSPACE_ID, ARK_RECENT_WORKSPACE_ID } from '../common/workbench-mode';
import type { WorkspacePages, WorkspaceUpdate } from '../common/workspace-pages';
import { AppContribution } from './app-bar-contribution';
import { AppBarService } from './app-bar-service';
import { ApplicationShellWithAppBar } from './application-shell-with-app-bar';
import { DirectoryWorkspaceService } from './directory-workspace-service';
import { WorkspaceIcons } from './workspace-icons';

const openWorkspace = { id: ARK_OPEN_WORKSPACE_ID, label: 'Open Workspace...' };
const openRecent = { id: ARK_RECENT_WORKSPACE_ID, label: 'Open Recent Workspace...' };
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

function validIcon(value: unknown): value is WorkspaceIcon {
    return !!value && typeof value === 'object'
        && 'logo' in value && typeof value.logo === 'string' && /^\p{L}$/u.test(value.logo)
        && 'color' in value && typeof value.color === 'string' && /^#[0-9a-f]{6}$/i.test(value.color);
}

/** Choose the higher contrast foreground using the relative luminance of the #RRGGBB background. */
function foreground(color: string): string {
    const [r, g, b] = [1, 3, 5].map(offset => {
        const value = parseInt(color.slice(offset, offset + 2), 16) / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? '#000' : '#fff';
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

    @inject(QuickInputService)
    protected readonly input: QuickInputService;

    @inject(ContextMenuRenderer)
    protected readonly contextMenu: ContextMenuRenderer;

    @inject(MessageService)
    protected readonly messages: MessageService;

    private readonly storageKey = `arkcode.workspaceRail:${getCurrentPort() ?? location.port}`;
    private buttons = new Map<string, HTMLButtonElement>();
    private readonly iconReads = new WeakMap<HTMLButtonElement, symbol>();
    private readonly renderedIcons = new WeakMap<HTMLButtonElement, WorkspaceIcon>();
    private addButton?: HTMLButtonElement;
    private stopUpdates?: () => void;
    private active?: string;
    private appListener?: Disposable;

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(openWorkspace, { execute: () => this.chooseDirectory() });
        commands.registerCommand(openRecent, { execute: () => this.run(() => this.chooseRecent()) });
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
        list.addEventListener('keydown', event => this.navigate(event));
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
        this.stopUpdates?.();
        this.stopUpdates = undefined;
        this.appListener?.dispose();
    }

    private async joinPages(pages: WorkspacePages, list: HTMLElement): Promise<void> {
        let foreground = true;
        let updated = false;
        this.stopUpdates = pages.onUpdate(({ directories, active, refreshIcons }: WorkspaceUpdate) => {
            updated = true;
            const returning = active && !foreground;
            foreground = active;
            if (returning) {
                this.workspaces.markWorkspaceActive();
            }
            this.reconcile(list, directories, returning || refreshIcons);
        });
        const directories = await pages.join(this.active);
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
        return `${this.storageKey}:app:${directory}`;
    }

    private restoreApp(directory: string): void {
        // The app bar has already selected Editor. Only a registered app can override that default.
        try {
            const id = sessionStorage.getItem(this.appStorageKey(directory));
            if (id && id !== this.appBarService.currentApp?.id) {
                const app = this.apps.getContributions().find(candidate => candidate.id === id);
                if (app) {
                    this.appBarService.setCurrentApp(app);
                }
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
                sessionStorage.setItem(key, id);
            } else {
                sessionStorage.removeItem(key);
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
        button.style.backgroundColor = color;
        button.style.color = foreground(color);
    }

    private navigate(event: KeyboardEvent): void {
        const button = event.target;
        if (!(button instanceof HTMLButtonElement) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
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
        const entries = await this.workspaces.recentWorkspaces();
        if (!entries.length) {
            void this.messages.info('No recent workspaces.');
            return;
        }
        const items = entries.map(entry => {
            const uri = new URI(entry);
            const description = uri.scheme === 'file' && !uri.authority ? uri.path.fsPath() : uri.withoutQuery().withoutFragment().toString(true);
            return { uri, label: uri.path.base || uri.authority || description, description };
        });
        const picked = await this.input.showQuickPick(items, {
            placeholder: 'Open Recent Workspace', matchOnDescription: true, sortByLabel: false
        });
        if (picked) {
            await this.open(picked.uri);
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
        this.saveApp(key, undefined);
        this.saveIcon(key, undefined);
        button.remove();
    }

    private async open(uri: URI): Promise<void> {
        const key = uri.scheme === 'file' ? directoryId(uri) : undefined;
        if (key && key === this.active) {
            return;
        }
        const pending = key && this.workspaces.workspacePages ? this.buttons.get(key) ?? this.addButton : undefined;
        pending?.setAttribute('aria-busy', 'true');
        try {
            await this.workspaces.openWorkspace(uri, { preserveWindow: true });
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
