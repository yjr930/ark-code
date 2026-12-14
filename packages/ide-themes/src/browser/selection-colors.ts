/**
 * Corrects the light-theme fallbacks of the active selection colors.
 *
 * Theia registers the light default of `list.activeSelectionBackground` as the light gray `#E8E8E8`,
 * while `list.activeSelectionForeground` keeps the white default of the dark themes. The menu
 * selection foreground, the quick picker focus foreground and the focused action list foreground
 * resolve through `list.activeSelectionForeground`, so a light theme that omits these keys, such as
 * Light+ and Light (Visual Studio), paints white text on the light gray selection.
 *
 * Registering the foreground default as the theme foreground keeps the default pair readable. A
 * theme that sets its own selection foreground keeps that value.
 */

import { ColorContribution } from '@theia/core/lib/browser/color-application-contribution';
import { ColorRegistry } from '@theia/core/lib/browser/color-registry';
import { injectable } from '@theia/core/shared/inversify';

@injectable()
export class SelectionColorContribution implements ColorContribution {

    registerColors(colors: ColorRegistry): void {
        colors.register({
            id: 'list.activeSelectionForeground',
            defaults: {
                dark: '#FFF',
                light: 'foreground',
                hcDark: '#FFFFFF',
                hcLight: 'foreground',
            },
            description: 'List/Tree foreground color for the selected item when the list/tree is active. '
                + 'An active list/tree has keyboard focus, an inactive does not.',
        });
    }
}
