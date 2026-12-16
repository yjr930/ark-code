import { Command, CommandContribution, CommandRegistry } from '@theia/core';
import { inject, injectable } from '@theia/core/shared/inversify';
import { ARK_MENU_GROUP, ARK_MENU_ID } from '@arkcode/app-bar/lib/browser/ark-global-menus-contribution';
import { TitleBarMenuContribution } from '@arkcode/app-bar/lib/browser/title-bar-menu-contribution';
import { TitleBarMenuRegistry } from '@arkcode/app-bar/lib/browser/title-bar-menu-registry';
import { CustomPaletteService } from './custom-palette';
import { ArkThemeDesignerWindow } from './theme-designer-window';

/** Command that opens the Theme Designer window from the Ark menu and the command palette. */
export const THEME_DESIGNER_COMMAND: Command = {
    id: 'arkcode.theme.designer',
    label: 'Theme Designer...',
    category: 'Theme'
};

/** Adds the Theme Designer entry to the Ark menu and registers its command. */
@injectable()
export class ThemeDesignerContribution implements CommandContribution, TitleBarMenuContribution {
    @inject(CustomPaletteService)
    protected readonly customPaletteService: CustomPaletteService;

    protected designerWindow: ArkThemeDesignerWindow | undefined;

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(THEME_DESIGNER_COMMAND, {
            execute: () => this.openWindow()
        });
    }

    registerTitleBarMenus(registry: TitleBarMenuRegistry): void {
        registry.registerGlobalItem(ARK_MENU_ID, {
            commandId: THEME_DESIGNER_COMMAND.id,
            order: '1_theme_designer'
        }, ARK_MENU_GROUP.appearance);
    }

    protected openWindow(): void {
        if (this.designerWindow) {
            this.designerWindow.reveal();
            return;
        }
        const window = new ArkThemeDesignerWindow(this.customPaletteService);
        window.onDidDispose(() => {
            if (this.designerWindow === window) {
                this.designerWindow = undefined;
            }
        });
        this.designerWindow = window;
        window.open();
    }
}
