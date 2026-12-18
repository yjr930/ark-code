import URI from '@theia/core/lib/common/uri';
import { injectable } from '@theia/core/shared/inversify';
import { PreferenceOpenHandler } from '@theia/preferences/lib/browser/preference-open-handler';
import { ArkPreferencesWidget } from './ark-preferences-widget';

/**
 * Opens preference URIs through the custom settings page so the requested preference is revealed in its category.
 */
@injectable()
export class ArkPreferenceOpenHandler extends PreferenceOpenHandler {
    override async open(uri: URI): Promise<boolean> {
        const widget = await this.preferencesContribution.openView();
        if (widget instanceof ArkPreferencesWidget) {
            const revealed = await widget.revealPreference(uri.path.toString());
            if (revealed) {
                return true;
            }
        }
        return super.open(uri);
    }
}
