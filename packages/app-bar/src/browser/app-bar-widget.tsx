import * as React from '@theia/core/shared/react';
import { ContributionProvider } from '@theia/core';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { inject, injectable, named, postConstruct } from '@theia/core/shared/inversify';
import { AppContribution } from './app-bar-contribution';
import { AppBarService } from './app-bar-service';

export const AppBarWidgetFactory = Symbol('AppBarWidgetFactory');
export type AppBarWidgetFactory = () => AppBarWidget;

/**
 * Vector glyphs of the rail, keyed by the icon class of the app. A glyph is a list of path strings on the 24 grid of
 * the source icon set, so the rail draws a crisp edge at the small glyph size. The shapes: `messages-square` for the
 * Agents app, `files` for the Editor app, `square-terminal` for the Terminal app and `globe` for the Browser app.
 */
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
    ],
    'codicon codicon-globe': [
        'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0z',
        'M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20',
        'M2 12h20'
    ]
};

/**
 * App rail with the app switchers.
 *
 * The widget renders as a vertical rail of icon-only buttons at the left edge of the body band, below the title row.
 * The label of an app is the tooltip of its button, because the rail has no room for text.
 */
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
        const currentAppId = this.appBarService.currentApp?.id;
        return (
            <div className='arkcode-app-bar-content' role='toolbar' aria-orientation='vertical'>
                {this.sortedApps().map(app => this.renderApp(app, app.id === currentAppId))}
            </div>
        );
    }

    /**
     * Renders one button of the rail. The press keeps the focus in the app content, so a click on the button of the
     * current app neither moves the focus to the rail nor interrupts the app that the app host activated.
     */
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
                {app.iconClass
                    ? this.renderIcon(app.iconClass)
                    : <span className='arkcode-app-bar-item-label'>{app.label}</span>}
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
