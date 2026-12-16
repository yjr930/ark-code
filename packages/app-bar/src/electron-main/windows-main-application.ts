import { injectable } from '@theia/core/shared/inversify';
import { ArkMainApplication } from './ark-main-application';

/**
 * Windows main application.
 *
 * Windows launches through ArkMainApplication, which handles the jump list new window argument and
 * reuses the last window bounds for a new window.
 */
@injectable()
export class WindowsMainApplication extends ArkMainApplication {
}
