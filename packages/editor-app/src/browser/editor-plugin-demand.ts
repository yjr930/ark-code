import { AppBarService } from '@arkcode/app-bar/lib/browser/app-bar-service';
import type { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { FrontendApplicationStateService } from '@theia/core/lib/browser/frontend-application-state';
import { DisposableCollection } from '@theia/core/lib/common';
import { inject, injectable } from '@theia/core/shared/inversify';
import { EditorManager } from '@theia/editor/lib/browser';
import { HostedPluginSupport } from '@theia/plugin-ext/lib/hosted/browser/hosted-plugin';

@injectable()
export class EditorPluginDemand implements FrontendApplicationContribution {
    @inject(AppBarService)
    protected readonly apps: AppBarService;

    @inject(EditorManager)
    protected readonly editors: EditorManager;

    @inject(FrontendApplicationStateService)
    protected readonly state: FrontendApplicationStateService;

    @inject(HostedPluginSupport)
    protected readonly plugins: HostedPluginSupport;

    private readonly listeners = new DisposableCollection();
    private stopped = false;

    onStart(): void {
        if (!this.plugins.awaitingPluginDemand) {
            return;
        }
        // The app bar initially selects Editor. The workspace rail restores
        // the actual app in onDidInitializeLayout, after initialized_layout.
        void this.state.reachedState('ready').then(() => {
            if (this.stopped || !this.plugins.awaitingPluginDemand) {
                return;
            }
            const start = () => {
                this.listeners.dispose();
                this.plugins.requestPluginStart();
            };
            if (this.apps.currentApp?.id === 'editor' || this.editors.all.length) {
                start();
                return;
            }
            this.listeners.push(this.apps.onDidChangeCurrentApp(app => {
                if (app?.id === 'editor') {
                    start();
                }
            }));
            this.listeners.push(this.editors.onCreated(start));
        });
    }

    onStop(): void {
        this.stopped = true;
        this.listeners.dispose();
    }
}
