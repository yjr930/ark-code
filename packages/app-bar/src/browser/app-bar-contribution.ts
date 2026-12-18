import type * as React from '@theia/core/shared/react';

export const AppContribution = Symbol('AppContribution');

export type AppContributionArea = 'shell' | 'full';

export interface AppContribution {
    readonly id: string;
    readonly label: string;
    readonly iconClass?: string;
    readonly area?: AppContributionArea;
    /**
     * A keepAlive app stays mounted while another app is current, so its React state and DOM survive app switches.
     */
    readonly keepAlive?: boolean;
    /** Position in the app bar; lower values come first. */
    readonly order?: number;
    activate?(): void;
    deactivate?(): void;
    render?(): React.ReactNode;
    /** Captures the navigation state that the unified history stores for this app. */
    captureNavigationState?(): unknown;
    /**
     * Restores a navigation state after the unified history switched to this app. Returning false
     * means the entry cannot be restored, and the history skips that entry.
     */
    restoreNavigationState?(state: unknown): boolean | void | Promise<boolean | void>;
}
