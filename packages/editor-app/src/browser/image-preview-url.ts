import { Endpoint } from '@theia/core/lib/browser';
import { URI } from '@theia/core/lib/common';

/** Path of the backend image endpoint that serves local image files. */
export const LOCAL_IMAGE_ENDPOINT_PATH = '/arkcode-image';

/** Builds the URL of the backend image endpoint for a local file URI. */
export function imageEndpointUrl(uri: URI): string {
    const endpoint = new Endpoint();
    const url = new URL(LOCAL_IMAGE_ENDPOINT_PATH, `${endpoint.origin}/`);
    url.searchParams.set('uri', uri.toString());
    return url.toString();
}
