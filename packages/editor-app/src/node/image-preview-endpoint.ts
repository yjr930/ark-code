import { promises as fsPromises, createReadStream, Stats } from 'node:fs';
import { inject, injectable } from '@theia/core/shared/inversify';
import { Application, NextFunction, Request, Response } from '@theia/core/shared/express';
import { BackendApplicationContribution, FileUri, HttpConnectionValidator } from '@theia/core/lib/node';
import { URI } from '@theia/core/lib/common';

const IMAGE_CONTENT_TYPES: Record<string, string> = {
    jpg: 'image/jpeg',
    jpe: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    bmp: 'image/bmp',
    gif: 'image/gif',
    ico: 'image/x-icon',
    webp: 'image/webp',
    avif: 'image/avif',
    svg: 'image/svg+xml'
};

const DEFAULT_CONTENT_TYPE = 'application/octet-stream';

/** Express contribution that serves local image files with cache validators for the native preview. */
@injectable()
export class ImagePreviewBackendContribution implements BackendApplicationContribution {
    static readonly PATH = '/arkcode-image';

    @inject(HttpConnectionValidator)
    protected readonly connectionValidator: HttpConnectionValidator;

    configure(app: Application): void {
        const guard = (request: Request, response: Response, next: NextFunction) => this.connectionValidator.validateRequest(request, response, next);
        app.get(ImagePreviewBackendContribution.PATH, guard, (request, response) => {
            void this.handle(request, response);
        });
    }

    protected async handle(request: Request, response: Response): Promise<void> {
        const rawUri = typeof request.query.uri === 'string' ? request.query.uri : undefined;
        if (!rawUri) {
            response.status(400).send('Missing uri parameter.');
            return;
        }
        if (!/^file:\/\//i.test(rawUri)) {
            response.status(400).send('Only file: URIs are supported.');
            return;
        }
        let uri: URI;
        let filePath: string;
        try {
            decodeURIComponent(rawUri);
            uri = new URI(rawUri);
            if (uri.scheme !== 'file') {
                response.status(400).send('Only file: URIs are supported.');
                return;
            }
            filePath = FileUri.fsPath(uri);
        } catch {
            response.status(400).send('Invalid uri parameter.');
            return;
        }
        if (!filePath) {
            response.status(400).send('Invalid uri parameter.');
            return;
        }
        let stats: Stats;
        try {
            stats = await fsPromises.stat(filePath);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === 'ENOENT' || code === 'ENOTDIR') {
                response.status(404).send('File not found.');
            } else {
                response.status(500).send('Could not read file.');
            }
            return;
        }
        if (!stats.isFile()) {
            response.status(404).send('File not found.');
            return;
        }

        const contentType = contentTypeForPath(filePath);
        const etag = `"${stats.size.toString(16)}-${Math.floor(stats.mtimeMs).toString(16)}"`;
        const lastModified = stats.mtime.toUTCString();
        response.setHeader('Content-Type', contentType);
        response.setHeader('ETag', etag);
        response.setHeader('Last-Modified', lastModified);
        response.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
        response.setHeader('X-Content-Type-Options', 'nosniff');

        if (isNotModified(request, etag, stats)) {
            response.statusCode = 304;
            response.end();
            return;
        }

        response.statusCode = 200;
        response.setHeader('Content-Length', String(stats.size));
        if (request.method === 'HEAD') {
            response.end();
            return;
        }
        const stream = createReadStream(filePath);
        stream.on('error', error => {
            if (!response.headersSent) {
                response.status(500).send('Could not read file.');
            } else {
                response.destroy(error);
            }
        });
        response.on('close', () => stream.destroy());
        stream.pipe(response);
    }
}

function contentTypeForPath(filePath: string): string {
    const base = filePath.toLowerCase();
    const dot = base.lastIndexOf('.');
    if (dot < 0 || dot === base.length - 1) {
        return DEFAULT_CONTENT_TYPE;
    }
    const extension = base.slice(dot + 1);
    return IMAGE_CONTENT_TYPES[extension] ?? DEFAULT_CONTENT_TYPE;
}

function isNotModified(request: Request, etag: string, stats: Stats): boolean {
    const ifNoneMatch = request.headers['if-none-match'];
    if (typeof ifNoneMatch === 'string' && ifNoneMatch.trim().length > 0) {
        const tags = ifNoneMatch.split(',').map(tag => tag.trim());
        return tags.some(tag => tag === '*' || tag === etag || tag === `W/${etag}`);
    }
    const ifModifiedSince = request.headers['if-modified-since'];
    if (typeof ifModifiedSince === 'string') {
        const since = Date.parse(ifModifiedSince);
        if (!Number.isNaN(since)) {
            const mtimeSeconds = Math.floor(stats.mtimeMs / 1000) * 1000;
            return mtimeSeconds <= since;
        }
    }
    return false;
}
