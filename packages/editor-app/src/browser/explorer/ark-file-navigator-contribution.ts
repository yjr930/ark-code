import { injectable } from '@theia/core/shared/inversify';
import { CommandRegistry } from '@theia/core/lib/common';
import { TabBarToolbarRegistry } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { FileNavigatorContribution } from '@theia/navigator/lib/browser/navigator-contribution';
import { FileNavigatorCommands } from '@theia/navigator/lib/browser/file-navigator-commands';
import { FileNavigatorWidget } from '@theia/navigator/lib/browser/navigator-widget';

/**
 * Explorer contribution that removes implicit reveal and expansion behavior.
 */
@injectable()
export class ArkFileNavigatorContribution extends FileNavigatorContribution {

    protected override async doInit(): Promise<void> {
        await this.fileNavigatorPreferences.ready;
        const updateFocusContextKeys = () => {
            const hasFocus = this.shell.activeWidget instanceof FileNavigatorWidget;
            this.contextKeyService.explorerViewletFocus.set(hasFocus);
            this.contextKeyService.filesExplorerFocus.set(hasFocus);
        };
        updateFocusContextKeys();
        this.shell.onDidChangeActiveWidget(updateFocusContextKeys);
    }

    override registerCommands(registry: CommandRegistry): void {
        super.registerCommands(registry);
        registry.unregisterCommand(FileNavigatorCommands.TOGGLE_AUTO_REVEAL.id);
    }

    override async registerToolbarItems(toolbarRegistry: TabBarToolbarRegistry): Promise<void> {
        await super.registerToolbarItems(toolbarRegistry);
        toolbarRegistry.unregisterItem(FileNavigatorCommands.TOGGLE_AUTO_REVEAL.id);
    }
}
