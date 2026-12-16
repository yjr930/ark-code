import { isOSX } from '@theia/core/lib/common/os';
import type { MenuDto } from '@theia/core/lib/electron-common/electron-api';
import { ElectronMainMenuFactory } from '@theia/core/lib/electron-browser/menu/electron-main-menu-factory';
import { injectable } from '@theia/core/shared/inversify';
import { ARK_MENU_PATH } from '../browser/ark-global-menus-contribution';

/**
 * Factory of the application menu of the Electron window.
 *
 * On macOS the system menu bar holds one application menu. It shows the entries of the Ark menu, which the title row
 * renders with the same grouping, followed by the standard macOS entries for hiding and quitting the application.
 * Windows and Linux keep the menu bar that the Theia factory builds.
 */
@injectable()
export class ArkElectronMainMenuFactory extends ElectronMainMenuFactory {
    override createElectronMenuBar(): MenuDto[] {
        if (!isOSX) {
            return super.createElectronMenuBar();
        }
        const submenu: MenuDto[] = this.createArkMenuItems();
        if (submenu.length > 0) {
            submenu.push({ type: 'separator' });
        }
        submenu.push(
            { role: 'hide', label: 'Hide Ark Code' },
            { role: 'hideOthers', label: 'Hide Others' },
            { role: 'unhide', label: 'Show All' },
            { type: 'separator' },
            { role: 'quit', label: 'Quit Ark Code' }
        );
        // macOS takes the title of the first menu from the bundle name, so this label is a placeholder for the template.
        return [{ label: 'Ark Code', submenu }];
    }

    /** Builds the entries of the Ark menu without the separators that the group boundaries leave at the ends. */
    protected createArkMenuItems(): MenuDto[] {
        const menu = this.menuProvider.getMenu(ARK_MENU_PATH);
        if (!menu) {
            return [];
        }
        const items = this.fillMenuTemplate([], ARK_MENU_PATH, menu, [], this.contextKeyService, { honorDisabled: false }, true);
        return this.trimSeparators(items);
    }

    /** Drops leading and trailing separators and reduces a run of separators to one. */
    protected trimSeparators(items: MenuDto[]): MenuDto[] {
        const result: MenuDto[] = [];
        for (const item of items) {
            const followsSeparator = result.length > 0 && result[result.length - 1].type === 'separator';
            if (item.type === 'separator' && (result.length === 0 || followsSeparator)) {
                continue;
            }
            result.push(item);
        }
        if (result.length > 0 && result[result.length - 1].type === 'separator') {
            result.pop();
        }
        return result;
    }
}
