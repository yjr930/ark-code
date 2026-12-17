import { Widget } from '@theia/core/lib/browser';
import { Disposable } from '@theia/core/lib/common';
import { injectable } from '@theia/core/shared/inversify';

export interface FileRevealPosition {
    line: number;
    column: number;
}

export interface FileRevealRange {
    start: FileRevealPosition;
    end: FileRevealPosition;
}

export interface FileRevealTarget {
    range?: FileRevealRange;
    blockId?: string;
    quote?: string;
}

export interface FileRevealHandler {
    canReveal(widget: Widget): boolean;
    reveal(widget: Widget, target: FileRevealTarget): boolean | Promise<boolean>;
}

/**
 * Registry of widgets that can reveal a location or block of an open file.
 */
@injectable()
export class FileRevealService {
    protected readonly handlers: FileRevealHandler[] = [];

    register(handler: FileRevealHandler): Disposable {
        this.handlers.push(handler);
        return Disposable.create(() => {
            const index = this.handlers.indexOf(handler);
            if (index >= 0) {
                this.handlers.splice(index, 1);
            }
        });
    }

    async reveal(widget: Widget | undefined, target: FileRevealTarget): Promise<boolean> {
        if (!widget) {
            return false;
        }
        for (const handler of [...this.handlers]) {
            try {
                if (!handler.canReveal(widget)) {
                    continue;
                }
                return (await handler.reveal(widget, target)) === true;
            } catch {
                return false;
            }
        }
        return false;
    }
}
