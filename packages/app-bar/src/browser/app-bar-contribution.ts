import type * as React from '@theia/core/shared/react';

export const AppContribution = Symbol('AppContribution');

export type AppContributionArea = 'shell' | 'full';

export interface AppContribution {
    readonly id: string;
    readonly label: string;
    readonly iconClass?: string;
    readonly area?: AppContributionArea;
    /** Position in the app bar; lower values come first. */
    readonly order?: number;
    activate?(): void;
    deactivate?(): void;
    render?(): React.ReactNode;
}
