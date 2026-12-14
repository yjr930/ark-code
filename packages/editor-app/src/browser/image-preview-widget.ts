import { Disposable, URI } from '@theia/core/lib/common';
import { BaseWidget, Endpoint, Navigatable } from '@theia/core/lib/browser';
import { Message } from '@theia/core/shared/@lumino/messaging';

const MIN_SCALE = 0.05;
const MAX_SCALE = 32;
const ZOOM_IN_FACTOR = 1.25;
const ZOOM_OUT_FACTOR = 0.8;
const WHEEL_ZOOM_FACTOR = 1.1;

type ZoomMode = 'fit' | 'manual';

/** Native image preview widget: renders the image directly from the backend file endpoint. */
export class ImagePreviewWidget extends BaseWidget implements Navigatable {
    protected readonly imageUrl: string;
    protected readonly viewport: HTMLDivElement;
    protected readonly stage: HTMLDivElement;
    protected readonly image: HTMLImageElement;
    protected readonly message: HTMLDivElement;
    protected readonly status: HTMLDivElement;
    protected resizeObserver: ResizeObserver | undefined;

    protected mode: ZoomMode = 'fit';
    protected scale = 1;
    protected naturalWidth = 0;
    protected naturalHeight = 0;
    protected byteSize: number | undefined;
    protected failed = false;
    protected closed = false;
    protected released = false;

    constructor(readonly uri: URI) {
        super();
        this.id = `arkcode-image-preview:${uri.toString()}`;
        this.addClass('arkcode-image-preview');
        this.node.tabIndex = 0;
        this.imageUrl = buildImageUrl(uri);

        this.viewport = document.createElement('div');
        this.viewport.className = 'arkcode-image-preview-viewport';
        this.viewport.dataset.mode = this.mode;

        this.stage = document.createElement('div');
        this.stage.className = 'arkcode-image-preview-stage';

        this.image = document.createElement('img');
        this.image.className = 'arkcode-image-preview-image';
        this.image.alt = uri.path.base;
        this.image.draggable = false;
        this.image.addEventListener('load', this.handleImageLoad);
        this.image.addEventListener('error', this.handleImageError);

        this.message = document.createElement('div');
        this.message.className = 'arkcode-image-preview-message';
        this.message.textContent = 'Loading image…';

        this.stage.appendChild(this.image);
        this.viewport.appendChild(this.stage);
        this.viewport.appendChild(this.message);
        this.viewport.addEventListener('wheel', this.handleWheel, { passive: false });

        const statusBar = document.createElement('div');
        statusBar.className = 'arkcode-image-preview-statusbar';
        this.status = document.createElement('div');
        this.status.className = 'arkcode-image-preview-status';
        const controls = document.createElement('div');
        controls.className = 'arkcode-image-preview-controls';
        controls.appendChild(this.createButton('−', 'Zoom out', () => this.zoomOut()));
        controls.appendChild(this.createButton('Fit', 'Fit to window', () => this.fitToWindow()));
        controls.appendChild(this.createButton('100%', 'Actual size (100%)', () => this.actualSize()));
        controls.appendChild(this.createButton('+', 'Zoom in', () => this.zoomIn()));
        statusBar.appendChild(this.status);
        statusBar.appendChild(controls);

        this.node.appendChild(this.viewport);
        this.node.appendChild(statusBar);
        this.updateStatus();

        if (typeof ResizeObserver !== 'undefined') {
            this.resizeObserver = new ResizeObserver(() => {
                if (!this.closed && this.mode === 'manual' && this.naturalWidth > 0) {
                    this.applyLayout();
                }
            });
            this.resizeObserver.observe(this.viewport);
        }

        this.image.src = this.imageUrl;
    }

    getResourceUri(): URI {
        return this.uri;
    }

    addDisposable(disposable: Disposable): void {
        this.toDispose.push(disposable);
    }

    setByteSize(size: number): void {
        if (this.closed) {
            return;
        }
        this.byteSize = size;
        this.updateStatus();
    }

    createMoveToUri(resourceUri: URI): URI {
        return resourceUri;
    }

    zoomIn(): void {
        if (!this.isReady()) {
            return;
        }
        this.zoomAt(this.currentScale() * ZOOM_IN_FACTOR, this.viewportCenter());
    }

    zoomOut(): void {
        if (!this.isReady()) {
            return;
        }
        this.zoomAt(this.currentScale() * ZOOM_OUT_FACTOR, this.viewportCenter());
    }

    fitToWindow(): void {
        if (!this.isReady()) {
            return;
        }
        this.mode = 'fit';
        this.scale = 1;
        this.applyLayout();
    }

    actualSize(): void {
        if (!this.isReady()) {
            return;
        }
        this.mode = 'manual';
        this.scale = 1;
        this.applyLayout();
        this.viewport.scrollLeft = 0;
        this.viewport.scrollTop = 0;
    }

    protected isReady(): boolean {
        return !this.closed && !this.failed && this.naturalWidth > 0 && this.naturalHeight > 0;
    }

    protected currentScale(): number {
        if (this.mode === 'manual') {
            return this.scale;
        }
        if (this.naturalWidth > 0) {
            const width = this.image.getBoundingClientRect().width;
            if (width > 0) {
                return width / this.naturalWidth;
            }
        }
        return 1;
    }

    protected viewportCenter(): { clientX: number; clientY: number } {
        const rect = this.viewport.getBoundingClientRect();
        return {
            clientX: rect.left + this.viewport.clientWidth / 2,
            clientY: rect.top + this.viewport.clientHeight / 2
        };
    }

    protected zoomAt(nextScale: number, point: { clientX: number; clientY: number }): void {
        if (!this.isReady()) {
            return;
        }
        const clamped = Math.min(MAX_SCALE, Math.max(MIN_SCALE, nextScale));
        const imageRect = this.image.getBoundingClientRect();
        let anchorX = 0.5;
        let anchorY = 0.5;
        let hasAnchor = false;
        if (imageRect.width > 0 && imageRect.height > 0) {
            anchorX = (point.clientX - imageRect.left) / imageRect.width;
            anchorY = (point.clientY - imageRect.top) / imageRect.height;
            hasAnchor = true;
        }
        this.mode = 'manual';
        this.scale = clamped;
        this.applyLayout();
        if (hasAnchor) {
            const nextRect = this.image.getBoundingClientRect();
            const pointX = nextRect.left + anchorX * nextRect.width;
            const pointY = nextRect.top + anchorY * nextRect.height;
            this.viewport.scrollLeft += pointX - point.clientX;
            this.viewport.scrollTop += pointY - point.clientY;
        }
    }

    protected applyLayout(): void {
        if (this.mode === 'fit') {
            this.viewport.dataset.mode = 'fit';
            this.image.style.width = '';
            this.image.style.height = '';
            this.stage.style.width = '';
            this.stage.style.height = '';
            this.viewport.scrollLeft = 0;
            this.viewport.scrollTop = 0;
        } else {
            this.viewport.dataset.mode = 'manual';
            const width = this.naturalWidth * this.scale;
            const height = this.naturalHeight * this.scale;
            this.image.style.width = `${width}px`;
            this.image.style.height = `${height}px`;
            this.stage.style.width = `${Math.max(this.viewport.clientWidth, width)}px`;
            this.stage.style.height = `${Math.max(this.viewport.clientHeight, height)}px`;
        }
        this.updateStatus();
    }

    protected updateStatus(): void {
        if (this.failed) {
            this.status.textContent = 'Unable to load image';
            this.status.title = this.status.textContent;
            return;
        }
        const parts: string[] = [];
        if (this.naturalWidth > 0 && this.naturalHeight > 0) {
            parts.push(`${this.naturalWidth} × ${this.naturalHeight}`);
        }
        if (this.byteSize !== undefined) {
            parts.push(`${this.byteSize.toLocaleString('en-US')} bytes`);
        }
        parts.push(this.mode === 'fit' ? 'Fit' : `${Math.round(this.scale * 100)}%`);
        this.status.textContent = parts.join(' · ');
        this.status.title = this.status.textContent;
    }

    protected createButton(label: string, title: string, action: () => void): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'arkcode-image-preview-button';
        button.textContent = label;
        button.title = title;
        button.setAttribute('aria-label', title);
        button.addEventListener('click', action);
        return button;
    }

    protected readonly handleWheel = (event: WheelEvent): void => {
        if (!event.ctrlKey || !this.isReady()) {
            return;
        }
        event.preventDefault();
        if (event.deltaY === 0) {
            return;
        }
        const factor = event.deltaY < 0 ? WHEEL_ZOOM_FACTOR : 1 / WHEEL_ZOOM_FACTOR;
        this.zoomAt(this.currentScale() * factor, { clientX: event.clientX, clientY: event.clientY });
    };

    protected readonly handleImageLoad = (): void => {
        if (this.closed) {
            return;
        }
        this.naturalWidth = this.image.naturalWidth;
        this.naturalHeight = this.image.naturalHeight;
        this.message.hidden = true;
        this.applyLayout();
    };

    protected readonly handleImageError = (): void => {
        if (this.closed) {
            return;
        }
        this.failed = true;
        this.message.hidden = false;
        this.message.textContent = 'Unable to load image';
        this.updateStatus();
    };

    protected override onActivateRequest(msg: Message): void {
        super.onActivateRequest(msg);
        this.node.focus();
    }

    protected override onCloseRequest(msg: Message): void {
        this.releaseResources();
        super.onCloseRequest(msg);
    }

    override dispose(): void {
        this.releaseResources();
        super.dispose();
    }

    protected releaseResources(): void {
        if (this.released) {
            return;
        }
        this.released = true;
        this.closed = true;
        this.resizeObserver?.disconnect();
        this.resizeObserver = undefined;
        this.viewport.removeEventListener('wheel', this.handleWheel);
        this.image.removeEventListener('load', this.handleImageLoad);
        this.image.removeEventListener('error', this.handleImageError);
        if (this.image.hasAttribute('src')) {
            this.image.removeAttribute('src');
        }
    }
}

function buildImageUrl(uri: URI): string {
    const endpoint = new Endpoint();
    const url = new URL('/arkcode-image', `${endpoint.origin}/`);
    url.searchParams.set('uri', uri.toString());
    return url.toString();
}
