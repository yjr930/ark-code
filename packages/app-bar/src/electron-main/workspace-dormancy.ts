// Keep recently visited views warm for quick switches. Under pressure let the oldest
// settle for at least one sweep, and stagger releases to avoid simultaneous cache purges.
const sweepMs = 30_000;
const idleMs = 5 * 60_000;
const warmBackgroundViews = 2;

/** A single window-owned timer, armed only while there are candidates. */
export class WorkspaceDormancy<T> {
    private readonly idle = new Map<T, number>();
    private timer?: NodeJS.Timeout;
    private disposed = false;

    constructor(private readonly sleep: (page: T) => boolean) { }

    background(page: T): void {
        if (this.disposed || process.env.ARKCODE_WORKSPACE_DORMANCY === '0' || this.idle.has(page)) {
            return;
        }
        this.idle.set(page, performance.now());
        this.timer ??= setInterval(() => this.sweep(), sweepMs).unref();
    }

    private sweep(): void {
        const now = performance.now();
        let excess = this.idle.size - warmBackgroundViews;
        for (const [page, since] of this.idle) {
            if (now - since < (excess-- > 0 ? sweepMs : idleMs)) {
                break;
            }
            if (this.sleep(page)) {
                this.forget(page);
                break;
            }
        }
    }

    forget(page: T): void {
        this.idle.delete(page);
        if (!this.idle.size) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
    }

    dispose(): void {
        this.disposed = true;
        clearInterval(this.timer);
        this.timer = undefined;
        this.idle.clear();
    }
}
