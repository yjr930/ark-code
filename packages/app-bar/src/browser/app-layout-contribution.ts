import { FrontendApplication, FrontendApplicationContribution } from '@theia/core/lib/browser';
import { MenuBarWidget } from '@theia/core/lib/browser/menu/browser-menu-plugin';
import { inject, injectable } from '@theia/core/shared/inversify';
import { ApplicationShellWithAppBar } from './application-shell-with-app-bar';
import { EditorModeMenuBarFactory } from './editor-mode-menu-bar-factory';

/** Installs the workbench menu bar above the editor area and rebuilds it when the mode changes. */
@injectable()
export class AppLayoutContribution implements FrontendApplicationContribution {
    @inject(ApplicationShellWithAppBar)
    protected readonly shell: ApplicationShellWithAppBar;

    @inject(EditorModeMenuBarFactory)
    protected readonly menuFactory: EditorModeMenuBarFactory;

    protected menuBar: MenuBarWidget | undefined;

    onDidInitializeLayout(_app: FrontendApplication): void {
        window.setTimeout(() => {
            this.installMenuBar();
            // The saved layout re-expands the panels, so the Editor layout is applied again.
            this.shell.refreshEditorLayout();
        }, 0);
    }

    /** Builds a menu bar for the current mode; visibility is evaluated while the menus are created. */
    protected installMenuBar(): void {
        this.menuBar?.dispose();
        // The stock menu bar stays in the top panel, where it would overlap the app bar.
        for (const widget of [...this.shell.topPanel.widgets]) {
            if (widget instanceof MenuBarWidget) {
                widget.parent = null;
            }
        }
        const menuBar = this.menuFactory.createMenuBar();
        this.shell.getEditorMenuPanel().addWidget(menuBar);
        this.menuBar = menuBar;
    }
}
