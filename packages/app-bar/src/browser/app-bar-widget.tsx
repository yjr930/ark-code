import * as React from '@theia/core/shared/react';
import { ContributionProvider } from '@theia/core';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { inject, injectable, named, postConstruct } from '@theia/core/shared/inversify';
import { AppContribution } from './app-bar-contribution';
import { AppBarService } from './app-bar-service';

export const AppBarWidgetFactory = Symbol('AppBarWidgetFactory');
export type AppBarWidgetFactory = () => AppBarWidget;

/** Vector glyphs of the app switcher, keyed by the icon class of the app. */
const APP_BAR_ICON_PATHS: Record<string, string[]> = {
    'codicon codicon-comment-discussion': [
        'M16 10a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 14.286V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z',
        'M20 9a2 2 0 0 1 2 2v10.286a.71.71 0 0 1-1.212.502l-2.202-2.202A2 2 0 0 0 17.172 19H10a2 2 0 0 1-2-2v-1'
    ],
    'codicon codicon-files': [
        'M15 2h-4a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V8',
        'M16.706 2.706A2.4 2.4 0 0 0 15 2v5a1 1 0 0 0 1 1h5a2.4 2.4 0 0 0-.706-1.706z',
        'M5 7a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h8a2 2 0 0 0 1.732-1'
    ],
    'codicon codicon-terminal': [
        'm7 11 2-2-2-2',
        'M11 13h4',
        'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z'
    ]
};

/** The title bar switches apps while the workspace rail stays in place. */
@injectable()
export class AppBarWidget extends ReactWidget {
    static readonly ID = 'arkcode-app-bar';

    @inject(ContributionProvider) @named(AppContribution)
    protected readonly apps: ContributionProvider<AppContribution>;

    @inject(AppBarService)
    protected readonly appBarService: AppBarService;

    protected sortedApps: readonly AppContribution[] = [];

    constructor() {
        super();
        this.scrollOptions = undefined;
        this.id = AppBarWidget.ID;
        this.addClass('arkcode-app-bar');
    }

    @postConstruct()
    protected init(): void {
        this.toDispose.push(this.appBarService.onDidChangeCurrentApp(() => this.update()));
    }

    /** Resolve apps after shell construction because the Editor's navigation service depends on the shell. */
    initializeApps(): void {
        this.sortedApps = [...this.apps.getContributions()]
            .sort((left, right) => (left.order ?? Number.MAX_SAFE_INTEGER) - (right.order ?? Number.MAX_SAFE_INTEGER));
        if (!this.appBarService.currentApp && this.sortedApps.length > 0) {
            this.appBarService.setCurrentApp(this.sortedApps.find(app => app.id === 'editor') ?? this.sortedApps[0]);
        }
        this.update();
    }

    protected override render(): React.ReactNode {
        const currentAppId = this.appBarService.currentApp?.id;
        return (
            <div className='arkcode-app-bar-content' role='toolbar' aria-label='Apps' aria-orientation='horizontal'>
                {this.sortedApps.map(app => this.renderApp(app, app.id === currentAppId))}
            </div>
        );
    }

    /** Keep focus in the app content when the user clicks the current app. */
    protected renderApp(app: AppContribution, active: boolean): React.ReactNode {
        return (
            <button
                key={app.id}
                type='button'
                className={`arkcode-app-bar-item${active ? ' active' : ''}`}
                title={app.label}
                aria-label={app.label}
                aria-pressed={active}
                onMouseDown={event => event.preventDefault()}
                onClick={() => this.appBarService.setCurrentApp(app)}
            >
                {app.iconClass && this.renderIcon(app.iconClass)}
                <span className='arkcode-app-bar-item-label'>{app.label}</span>
            </button>
        );
    }

    /**
     * Renders the glyph of an app. A known icon class draws the vector shape of the map, and any other icon class keeps
     * the codicon font glyph.
     */
    protected renderIcon(iconClass: string): React.ReactNode {
        const paths = APP_BAR_ICON_PATHS[iconClass];
        if (!paths) {
            return <i className={iconClass} aria-hidden='true' />;
        }
        return (
            <svg
                className='arkcode-app-bar-item-icon'
                viewBox='0 0 24 24'
                fill='none'
                stroke='currentColor'
                strokeWidth={1.7}
                strokeLinecap='round'
                strokeLinejoin='round'
                aria-hidden='true'
            >
                {paths.map(path => <path key={path} d={path} />)}
            </svg>
        );
    }
}
