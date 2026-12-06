import * as React from '@theia/core/shared/react';
import { ContributionProvider } from '@theia/core';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { inject, injectable, named, postConstruct } from '@theia/core/shared/inversify';
import { AppContribution } from './app-bar-contribution';
import { AppBarService } from './app-bar-service';

export const AppBarWidgetFactory = Symbol('AppBarWidgetFactory');
export type AppBarWidgetFactory = () => AppBarWidget;

@injectable()
export class AppBarWidget extends ReactWidget {
    static readonly ID = 'arkcode-app-bar';

    @inject(ContributionProvider) @named(AppContribution)
    protected readonly apps: ContributionProvider<AppContribution>;

    @inject(AppBarService)
    protected readonly appBarService: AppBarService;

    constructor() {
        super();
        this.id = AppBarWidget.ID;
        this.addClass('arkcode-app-bar');
    }

    @postConstruct()
    protected init(): void {
        const apps = this.sortedApps();
        if (!this.appBarService.currentApp && apps.length > 0) {
            // The workbench still starts in the Editor; the app bar order does not move the start app.
            this.appBarService.setCurrentApp(apps.find(app => app.id === 'editor') ?? apps[0]);
        }
        this.appBarService.onDidChangeCurrentApp(() => this.update());
    }

    protected sortedApps(): AppContribution[] {
        return [...this.apps.getContributions()]
            .sort((left, right) => (left.order ?? Number.MAX_SAFE_INTEGER) - (right.order ?? Number.MAX_SAFE_INTEGER));
    }

    protected override render(): React.ReactNode {
        const apps = this.sortedApps();
        const currentAppId = this.appBarService.currentApp?.id;
        return (
            <div className='arkcode-app-bar-content'>
                {apps.map(app => (
                    <button
                        key={app.id}
                        type='button'
                        className={`arkcode-app-bar-item${app.id === currentAppId ? ' active' : ''}`}
                        title={app.label}
                        onClick={() => this.appBarService.setCurrentApp(app)}
                    >
                        {app.iconClass ? <i className={app.iconClass} aria-hidden='true' /> : undefined}
                        <span>{app.label}</span>
                    </button>
                ))}
            </div>
        );
    }
}
