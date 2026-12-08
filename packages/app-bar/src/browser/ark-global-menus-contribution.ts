import { Command, CommandContribution, CommandRegistry } from '@theia/core';
import { OpenerService } from '@theia/core/lib/browser';
import { HttpOpenHandlerOptions } from '@theia/core/lib/browser/http-open-handler';
import { open as openUri } from '@theia/core/lib/browser/opener-service';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { ApplicationInfo, ApplicationServer } from '@theia/core/lib/common/application-protocol';
import { getThemeMode, ThemeMode } from '@theia/core/lib/common/theme';
import URI from '@theia/core/lib/common/uri';
import { inject, injectable } from '@theia/core/shared/inversify';
import { ArkAboutDialog } from './ark-about-dialog';
import { REMOTE_CONNECT_COMMAND } from './remote-connect-contribution';
import { TitleBarMenuContribution } from './title-bar-menu-contribution';
import { TitleBarMenuRegistry } from './title-bar-menu-registry';

/** Id of the global menu that holds every entry which belongs to the application as a whole. */
export const ARK_MENU_ID = 'ark';

/** Label of the global menu; it stands first in the title row. */
export const ARK_MENU_LABEL = 'Ark';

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
 * The global band of the title row.
 *
 * The contribution registers the `Ark` menu and its four entries. The entries run commands, so the same actions are
 * reachable from the command palette, and later global entries only add one command and one menu item here.
 */
@injectable()
export class ArkGlobalMenusContribution implements TitleBarMenuContribution, CommandContribution {
    @inject(ApplicationServer)
    protected readonly applicationServer: ApplicationServer;

    @inject(ThemeService)
    protected readonly themeService: ThemeService;

    @inject(OpenerService)
    protected readonly openerService: OpenerService;

    registerTitleBarMenus(registry: TitleBarMenuRegistry): void {
        registry.registerGlobalMenu(ARK_MENU_ID, ARK_MENU_LABEL, { order: '0_ark' });
        registry.registerGlobalItem(ARK_MENU_ID, { commandId: ARK_ABOUT_COMMAND.id, order: '1_about' });
        registry.registerGlobalItem(ARK_MENU_ID, { commandId: ARK_TOGGLE_THEME_COMMAND.id, order: '2_theme' });
        registry.registerGlobalItem(ARK_MENU_ID, { commandId: REMOTE_CONNECT_COMMAND.id, order: '3_remote' });
        registry.registerGlobalItem(ARK_MENU_ID, { commandId: ARK_HELP_COMMAND.id, order: '4_help' });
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
        const dialog = new ArkAboutDialog({
            title: `About ${info?.name?.trim() || FALLBACK_APPLICATION_NAME}`,
            applicationName: info?.name?.trim() || FALLBACK_APPLICATION_NAME,
            version: info?.version?.trim() ?? '',
            openRepository: () => void this.openExternal(ARK_REPOSITORY_URL)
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

    /** Reads the application info and lets a backend failure leave the dialog with its fallback text. */
    protected async readApplicationInfo(): Promise<ApplicationInfo | undefined> {
        try {
            return await this.applicationServer.getApplicationInfo();
        } catch {
            return undefined;
        }
    }
}
