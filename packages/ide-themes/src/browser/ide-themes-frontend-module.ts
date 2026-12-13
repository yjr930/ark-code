import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { ContainerModule, inject, injectable } from '@theia/core/shared/inversify';
import { MonacoThemingService } from '@theia/monaco/lib/browser/monaco-theming-service';
import { IDE_THEMES, buildThemeJson } from './themes';

/**
 * Registers the Ark Code color themes with the workbench theme service and with Monaco.
 *
 * `MonacoThemingService.registerParsedTheme` registers the workbench theme (so the theme appears in
 * `Preferences: Color Theme` and drives the `--theia-*` CSS variables) and the Monaco token theme
 * (so the editor shows the syntax colors).
 */
@injectable()
export class IdeThemesContribution implements FrontendApplicationContribution {

    @inject(MonacoThemingService)
    protected readonly monacoThemingService: MonacoThemingService;

    protected registered = false;

    initialize(): void {
        if (this.registered) {
            return;
        }
        for (const theme of IDE_THEMES) {
            this.monacoThemingService.registerParsedTheme({
                id: theme.id,
                label: theme.label,
                description: theme.description,
                uiTheme: theme.type === 'light' ? 'vs' : 'vs-dark',
                json: buildThemeJson(theme),
            });
        }
        this.registered = true;
    }
}

export default new ContainerModule(bind => {
    bind(IdeThemesContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(IdeThemesContribution);
});
