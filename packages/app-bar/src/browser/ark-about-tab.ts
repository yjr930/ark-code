import type * as React from '@theia/core/shared/react';

/**
 * Contribution that adds a tab to the `About Ark Code` dialog.
 *
 * The dialog always contains its built-in Ark Code tab. Other packages contribute their own tab through this symbol,
 * so the dialog stays independent of the packages that provide the tab content.
 */
export const ArkAboutTabContribution = Symbol('ArkAboutTabContribution');

export interface ArkAboutTabContribution {
    /** Stable id of the tab. */
    readonly id: string;
    /** Label that the tab bar shows. */
    readonly label: string;
    /** Position of the tab in the tab bar; tabs are sorted in ascending order. */
    readonly order: number;
    /** Renders the content of the tab. */
    render(): React.ReactNode;
}
