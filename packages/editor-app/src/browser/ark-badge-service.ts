import { Badge, BadgeService, Widget } from '@theia/core/lib/browser';
import { injectable } from '@theia/core/shared/inversify';

/** Id of the Theia ScmWidget, taken from `@theia/scm/lib/browser/scm-widget.js`. */
const SCM_WIDGET_ID = 'scm-view';

/** Suppresses the pending changes count badge on the Source Control view tab. */
@injectable()
export class ArkBadgeService extends BadgeService {
    override showBadge(widget: Widget, badge?: Badge): void {
        if (widget.id === SCM_WIDGET_ID) {
            return;
        }
        super.showBadge(widget, badge);
    }
}
