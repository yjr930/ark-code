import * as React from '@theia/core/shared/react';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { Message } from '@theia/core/shared/@lumino/messaging';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { AppBarService } from './app-bar-service';
import { AppContribution } from './app-bar-contribution';

@injectable()
export class AppHostWidget extends ReactWidget {
    static readonly ID = 'arkcode-app-host';

    @inject(AppBarService)
    protected readonly appBarService: AppBarService;

    /** Visited keepAlive apps, kept in view order. */
    protected readonly keepAliveApps = new Map<string, AppContribution>();

    constructor() {
        super();
        this.id = AppHostWidget.ID;
        this.addClass('arkcode-app-host');
    }

    @postConstruct()
    protected init(): void {
        // The host takes the focus itself when the app content cannot take it, so the node is focusable.
        this.node.tabIndex = -1;
        this.appBarService.onDidChangeCurrentApp(() => this.update());
    }

    /**
     * An activation request of the shell reaches the current app, which gives focus to its own content.
     * The host takes the focus when the app content leaves it elsewhere, because an activated widget
     * without focus makes the shell keep the previous widget as current.
     */
    protected override onActivateRequest(msg: Message): void {
        super.onActivateRequest(msg);
        this.appBarService.currentApp?.activate?.();
        const active = document.activeElement;
        if (!active || !this.node.contains(active)) {
            this.node.focus();
        }
    }

    protected override render(): React.ReactNode {
        const app = this.appBarService.currentApp;
        if (app && app.area !== 'shell' && app.render && app.keepAlive === true) {
            this.keepAliveApps.set(app.id, app);
        }
        const persistent = [...this.keepAliveApps.values()].map(visited => (
            <div
                key={visited.id}
                className={`arkcode-app-host-content arkcode-app-host-content-${visited.id}`}
                style={visited.id === app?.id ? undefined : { display: 'none' }}
            >
                {visited.render?.()}
            </div>
        ));
        if (app?.area === 'shell') {
            return persistent.length > 0 ? <>{persistent}</> : undefined;
        }
        if (app?.render) {
            if (app.keepAlive === true) {
                return <>{persistent}</>;
            }
            return (
                <>
                    {persistent}
                    <div className={`arkcode-app-host-content arkcode-app-host-content-${app.id}`}>
                        {app.render()}
                    </div>
                </>
            );
        }
        const placeholder = (
            <div className='arkcode-app-host-content'>
                {app
                    ? (
                        <section className='arkcode-app-host-placeholder'>
                            <h1>{app.label}</h1>
                            <p>This app is registered in the AppBar. Its real content will be connected later.</p>
                        </section>
                    )
                    : (
                        <section className='arkcode-app-host-placeholder'>
                            <h1>No App selected</h1>
                        </section>
                    )}
            </div>
        );
        if (persistent.length === 0) {
            return placeholder;
        }
        return (
            <>
                {persistent}
                {placeholder}
            </>
        );
    }
}
