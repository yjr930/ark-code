import { Command, CommandContribution, CommandRegistry, ContributionProvider } from '@theia/core';
import { OpenerService } from '@theia/core/lib/browser';
import { CommonCommands } from '@theia/core/lib/browser/common-commands';
import { CommonMenus } from '@theia/core/lib/browser/common-menus';
import { HttpOpenHandlerOptions } from '@theia/core/lib/browser/http-open-handler';
import { open as openUri } from '@theia/core/lib/browser/opener-service';
import { quickCommand } from '@theia/core/lib/browser/quick-input/quick-command-service';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { WindowCommands } from '@theia/core/lib/browser/window-contribution';
import { ApplicationInfo, ApplicationServer } from '@theia/core/lib/common/application-protocol';
import { MAIN_MENU_BAR, MANAGE_MENU, MenuAction, MenuModelRegistry, MenuPath } from '@theia/core/lib/common/menu';
import { getThemeMode, ThemeMode } from '@theia/core/lib/common/theme';
import URI from '@theia/core/lib/common/uri';
import { inject, injectable, named } from '@theia/core/shared/inversify';
import { IdeUpdateService, IdeUpdateServiceToken } from '../common/ide-update-api';
import { ARK_OPEN_WORKSPACE_ID, ARK_RECENT_WORKSPACE_ID } from '../common/workbench-mode';
import { ArkAboutDialog } from './ark-about-dialog';
import { ArkAboutTabContribution } from './ark-about-tab';
import { LIGHT_REMOTE_COMMAND, REMOTE_CONNECT_COMMAND, REMOTE_SELECT_COMMAND_ID } from './remote-connect-contribution';
import { OPEN_SSH_CONFIG_FILE_COMMAND } from './remote-ssh-config-contribution';
import { TitleBarMenuContribution } from './title-bar-menu-contribution';
import { TITLE_BAR_GLOBAL_BAND, TitleBarMenuRegistry } from './title-bar-menu-registry';

/** Id of the global menu that holds every entry which belongs to the application as a whole. */
export const ARK_MENU_ID = 'ark';

/** Label of the global menu; it stands first in the title row. */
export const ARK_MENU_LABEL = 'Ark';

/** Path of the Ark menu in the menu model, which the title row and the macOS system menu bar both read. */
export const ARK_MENU_PATH: MenuPath = [...TITLE_BAR_GLOBAL_BAND, ARK_MENU_ID];

/** Repository page of the project. */
export const ARK_REPOSITORY_URL = 'https://github.com/yjr930/ark-code';

/** Documentation page of the project. */
export const ARK_DOCUMENTATION_URL = `${ARK_REPOSITORY_URL}#readme`;

/** Product name that the about dialog shows when the backend reports no name. */
const FALLBACK_APPLICATION_NAME = 'Ark Code';

export const ARK_ABOUT_COMMAND: Command = {
    id: 'arkcode.ark.about',
    label: 'About Ark Code'
};

export const ARK_TOGGLE_THEME_COMMAND: Command = {
    id: 'arkcode.ark.toggleTheme',
    label: 'Toggle Light/Dark Theme'
};

export const ARK_HELP_COMMAND: Command = {
    id: 'arkcode.ark.help',
    label: 'Help and Documentation'
};

/**
 * Groups of the Ark menu in the order the menu shows them.
 *
 * Each group is one separator-delimited block of the menu. The ids carry the position of the block, since the menu
 * model sorts the groups of one menu by id.
 */
export const ARK_MENU_GROUP = {
    workspace: '1_workspace',
    remote: '2_remote',
    tools: '3_tools',
    appearance: '4_appearance',
    help: '5_help'
} as const;

/** One entry of the Ark menu together with the group that holds it. */
interface ArkMenuItem {
    readonly group: string;
    readonly item: MenuAction;
}

/** Content of the Ark menu, ordered inside each group by the order string of the entry. */
const ARK_MENU_ITEMS: readonly ArkMenuItem[] = [
    { group: ARK_MENU_GROUP.workspace, item: { commandId: WindowCommands.NEW_WINDOW.id, order: '0_new_window' } },
    { group: ARK_MENU_GROUP.workspace, item: { commandId: ARK_OPEN_WORKSPACE_ID, label: 'Open Workspace...', order: '1_open_workspace' } },
    { group: ARK_MENU_GROUP.workspace, item: { commandId: ARK_RECENT_WORKSPACE_ID, label: 'Open Recent Workspace...', order: '2_recent_workspace' } },
    { group: ARK_MENU_GROUP.remote, item: { commandId: REMOTE_SELECT_COMMAND_ID, label: REMOTE_CONNECT_COMMAND.label, order: '0_connect' } },
    { group: ARK_MENU_GROUP.remote, item: { commandId: LIGHT_REMOTE_COMMAND.id, order: '0_light_agents' } },
    { group: ARK_MENU_GROUP.remote, item: { commandId: 'remote.ssh.connect', label: 'Open Full Remote Editor...', order: '0_remote_editor' } },
    { group: ARK_MENU_GROUP.remote, item: { commandId: 'arkcode.remote.reconnect', label: 'Reconnect to Remote', order: '1_reconnect' } },
    { group: ARK_MENU_GROUP.remote, item: { commandId: 'arkcode.remote.reload', label: 'Reload Remote Workspace', order: '2_reload' } },
    { group: ARK_MENU_GROUP.remote, item: { commandId: 'arkcode.remote.reset', label: 'Reset Remote Connection', order: '3_reset' } },
    { group: ARK_MENU_GROUP.remote, item: { commandId: 'arkcode.remote.disconnect', label: 'Close Remote Connection', order: '4_disconnect' } },
    { group: ARK_MENU_GROUP.remote, item: { commandId: OPEN_SSH_CONFIG_FILE_COMMAND.id, order: '5_ssh_config' } },
    { group: ARK_MENU_GROUP.tools, item: { commandId: quickCommand.id, label: 'Command Palette...', order: '0_palette' } },
    { group: ARK_MENU_GROUP.tools, item: { commandId: 'arkcode.service.manage', label: 'Manage Agent Service...', order: '1_service' } },
    { group: ARK_MENU_GROUP.appearance, item: { commandId: ARK_TOGGLE_THEME_COMMAND.id, order: '0_theme' } },
    { group: ARK_MENU_GROUP.help, item: { commandId: ARK_ABOUT_COMMAND.id, order: '0_about' } },
    { group: ARK_MENU_GROUP.help, item: { commandId: ARK_HELP_COMMAND.id, order: '1_help' } }
];

/** The global band of the title row, shared by every app. */
@injectable()
export class ArkGlobalMenusContribution implements TitleBarMenuContribution, CommandContribution {
    @inject(MenuModelRegistry)
    protected readonly menus: MenuModelRegistry;

    @inject(ApplicationServer)
    protected readonly applicationServer: ApplicationServer;

    @inject(ThemeService)
    protected readonly themeService: ThemeService;

    @inject(OpenerService)
    protected readonly openerService: OpenerService;

    @inject(IdeUpdateServiceToken)
    protected readonly ideUpdateService: IdeUpdateService;

    @inject(CommandRegistry)
    protected readonly commands: CommandRegistry;

    @inject(ContributionProvider)
    @named(ArkAboutTabContribution)
    protected readonly aboutTabs: ContributionProvider<ArkAboutTabContribution>;

    registerTitleBarMenus(registry: TitleBarMenuRegistry): void {
        // Theia has registered its commands and menus before TitleBarMenuRegistry.onStart. Remove only the Editor
        // entries, keeping the same command handlers and keybindings available to the Ark menu and the palette.
        this.menus.unregisterMenuAction(quickCommand.id, MANAGE_MENU);
        for (const id of [REMOTE_CONNECT_COMMAND.id, 'remote.ssh.connect', 'remote.ssh.connectCurrentWindow', 'remote.ssh.connectToConfigHost']) {
            this.menus.unregisterMenuAction(id, MAIN_MENU_BAR);
        }
        // Ark > About Ark Code is the single about entry. Drop Theia's Help entry and its core.about command so
        // the stock theia-aboutDialog stays unreachable from every menu and from the command palette.
        this.menus.unregisterMenuAction(CommonCommands.ABOUT_COMMAND.id, CommonMenus.HELP);
        this.menus.unregisterMenuAction(CommonCommands.ABOUT_COMMAND.id, MAIN_MENU_BAR);
        this.commands.unregisterCommand(CommonCommands.ABOUT_COMMAND.id);
        registry.registerGlobalMenu(ARK_MENU_ID, ARK_MENU_LABEL, { order: '0_ark' });
        for (const entry of ARK_MENU_ITEMS) {
            this.menus.unregisterMenuAction(entry.item.commandId, MAIN_MENU_BAR);
            registry.registerGlobalItem(ARK_MENU_ID, entry.item, entry.group);
        }
    }

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(ARK_ABOUT_COMMAND, {
            execute: () => this.showAbout()
        });
        commands.registerCommand(ARK_TOGGLE_THEME_COMMAND, {
            execute: () => this.toggleTheme()
        });
        commands.registerCommand(ARK_HELP_COMMAND, {
            execute: () => this.openDocumentation()
        });
    }

    /** Opens the about dialog with the name and the version of the running application. */
    protected async showAbout(): Promise<void> {
        const info = await this.readApplicationInfo();
        const applicationName = this.normalizeApplicationName(info?.name);
        const dialog = new ArkAboutDialog({
            title: `About ${applicationName}`,
            applicationName,
            version: info?.version?.trim() ?? '',
            openRepository: () => void this.openExternal(ARK_REPOSITORY_URL),
            ideUpdateService: this.ideUpdateService,
            tabs: this.aboutTabs.getContributions(),
            maxWidth: 920
        });
        await dialog.open();
    }

    /**
     * Switches to the opposite of the type of the current theme.
     *
     * The target theme is the first theme of the opposite mode that the theme service knows, which is the built-in
     * dark or light theme. The id is not written down here, so a replaced theme set keeps working.
     */
    protected toggleTheme(): void {
        const mode: ThemeMode = this.themeService.getCurrentTheme().type === 'dark' ? 'light' : 'dark';
        const themes = this.themeService.getThemes();
        const target = themes.find(theme => theme.type === mode) ?? themes.find(theme => getThemeMode(theme.type) === mode);
        if (!target) {
            return;
        }
        this.themeService.setCurrentTheme(target.id, true);
    }

    protected openDocumentation(): Promise<object | undefined> {
        return this.openExternal(ARK_DOCUMENTATION_URL);
    }

    /** Opens a page in the browser outside the application window. */
    protected openExternal(url: string): Promise<object | undefined> {
        const options: HttpOpenHandlerOptions = { openExternal: true };
        return openUri(this.openerService, new URI(url), options);
    }

    /** Replaces the package name with the product name for the about dialog. */
    protected normalizeApplicationName(name: string | undefined): string {
        const trimmed = name?.trim() ?? '';
        if (trimmed.length === 0 || trimmed.toLowerCase() === 'ark-code') {
            return FALLBACK_APPLICATION_NAME;
        }
        return trimmed;
    }

    /** Reads the application info and lets a backend failure leave the dialog with its fallback text. */
    protected async readApplicationInfo(): Promise<ApplicationInfo | undefined> {
        try {
            return await this.applicationServer.getApplicationInfo();
        } catch {
            return undefined;
        }
    }
}
