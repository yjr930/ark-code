import * as React from 'react';

/** Bounds the number of images with an assigned source, including in-flight loads. */
export const MAX_VISIBLE_PREVIEWS = 12;
const PREVIEW_PIXELS = 16 * 1024 * 1024;

type Source = string | File;
interface Preview {
    source: Source;
    url?: string;
    pixels: number;
}

// Only intersecting images compete for a slot. An image entering an already full viewport
// can request priority on pointer/focus. Full-size lightboxes have their own lifetime.
const watched = new Map<HTMLImageElement, Preview>();
const visible = new Set<HTMLImageElement>();
const loaded = new Set<HTMLImageElement>();
let observer: IntersectionObserver | undefined;
let pressured = false;

function release(image: HTMLImageElement): void {
    if (!loaded.delete(image)) return;
    const preview = watched.get(image)!;
    // Keep the previous footprint while scrolling over a released image.
    if (image.width && image.height) {
        image.style.width = `${image.width}px`;
        image.style.height = `${image.height}px`;
    }
    image.removeAttribute('src');
    if (preview.url) URL.revokeObjectURL(preview.url);
    preview.url = undefined;
}

function refresh(): void {
    let remaining = pressured ? 4 : MAX_VISIBLE_PREVIEWS;
    let pixels = pressured ? PREVIEW_PIXELS / 4 : PREVIEW_PIXELS;
    const next = new Set<HTMLImageElement>();
    if (!document.hidden) {
        for (const image of visible) {
            const cost = watched.get(image)!.pixels;
            // Always allow the first image, even a screenshot larger than the soft pixel limit.
            if (next.size && cost > pixels) continue;
            next.add(image);
            pixels -= cost;
            if (!--remaining || pixels <= 0) break;
        }
    }
    for (const image of loaded) if (!next.has(image)) release(image);
    for (const image of next) {
        if (loaded.has(image)) continue;
        const preview = watched.get(image)!;
        if (typeof preview.source === 'string') {
            image.src = preview.source;
        } else {
            try {
                preview.url = URL.createObjectURL(preview.source);
                image.src = preview.url;
            } catch {
                // A shell without object URLs still shows the attachment name and sends the file.
                continue;
            }
        }
        loaded.add(image);
    }
}

function hide(): void {
    for (const image of loaded) release(image);
}

function visibilityChanged(): void {
    pressured = false;
    refresh();
}

function trim(): void {
    pressured = true;
    refresh();
}

export function observePreview(image: HTMLImageElement, source: Source): () => void {
    if (!watched.size) {
        document.addEventListener('visibilitychange', visibilityChanged);
        window.addEventListener('pagehide', hide);
        window.addEventListener('pageshow', visibilityChanged);
        window.addEventListener('memorypressure', trim);
        if (typeof IntersectionObserver !== 'undefined') {
            observer = new IntersectionObserver(entries => {
                for (const entry of entries) {
                    const target = entry.target as HTMLImageElement;
                    if (!watched.has(target)) continue;
                    if (entry.isIntersecting) visible.add(target);
                    else visible.delete(target);
                }
                refresh();
            });
        }
    }
    const preview = { source, pixels: 0 };
    watched.set(image, preview);
    const onLoad = (): void => {
        if (!loaded.has(image)) return;
        image.style.width = image.style.height = '';
        preview.pixels = image.naturalWidth * image.naturalHeight;
        refresh();
    };
    const prioritize = (): void => {
        if (loaded.has(image)) return;
        const others = [...visible];
        visible.clear();
        visible.add(image);
        for (const other of others) visible.add(other);
        refresh();
    };
    const button = image.closest('button');
    image.addEventListener('load', onLoad);
    image.addEventListener('pointerenter', prioritize);
    button?.addEventListener('focus', prioritize);
    if (observer) observer.observe(image);
    else {
        visible.add(image);
        refresh();
    }
    return () => {
        observer?.unobserve(image);
        image.removeEventListener('load', onLoad);
        image.removeEventListener('pointerenter', prioritize);
        button?.removeEventListener('focus', prioritize);
        visible.delete(image);
        const vacated = loaded.has(image);
        release(image);
        image.style.width = image.style.height = '';
        watched.delete(image);
        if (watched.size) {
            // Wait until the whole subtree has unmounted before starting another load.
            if (vacated && visible.size > loaded.size) queueMicrotask(refresh);
            return;
        }
        observer?.disconnect();
        observer = undefined;
        pressured = false;
        document.removeEventListener('visibilitychange', visibilityChanged);
        window.removeEventListener('pagehide', hide);
        window.removeEventListener('pageshow', visibilityChanged);
        window.removeEventListener('memorypressure', trim);
    };
}

export function PreviewImage({ source, ...props }: { source?: Source; className?: string; alt: string; onClick?: () => void }) {
    const ref = React.useRef<HTMLImageElement>(null);
    React.useLayoutEffect(() => {
        if (ref.current && source) return observePreview(ref.current, source);
    }, [source]);
    return <img {...props} decoding="async" ref={ref} />;
}
