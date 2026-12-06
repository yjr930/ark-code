/**
 * The mounted composer textarea as seen from the desktop shell.
 *
 * The Theia keybinding registry cancels the browser default for the clipboard shortcut, so the
 * browser never emits the native paste event on its own. The desktop frontend therefore routes
 * the shortcut back into the composer through this registry. The module holds no dependencies
 * and no state until a composer registers, so the Web build shares it without a shell.
 */
export interface ComposerEditingTarget {
    /** The textarea that holds the composer draft. */
    readonly element: HTMLTextAreaElement;
    /** Moves the focus into the textarea. */
    focus(): void;
    /** Appends files to the composer attachments. */
    addFiles(files: readonly File[]): void;
}

let current: ComposerEditingTarget | undefined;
let focusRequested = false;

/** Registers the textarea of the mounted composer and returns a disposer for the registration. */
export function registerComposerEditingTarget(target: ComposerEditingTarget): () => void {
    current = target;
    // An activation of the app runs before the shell renders its composer, so the focus request waits here.
    if (focusRequested) {
        focusRequested = false;
        target.focus();
    }
    return () => {
        if (current === target) {
            current = undefined;
        }
    };
}

/** Returns the registered composer while its textarea owns the focus. */
export function activeComposerEditingTarget(): ComposerEditingTarget | undefined {
    if (!current || current.element !== document.activeElement) {
        return undefined;
    }
    return current;
}

/** Moves the focus into the registered textarea, or keeps the request for the next composer mount. */
export function focusComposerEditingTarget(): boolean {
    if (!current) {
        focusRequested = true;
        return false;
    }
    focusRequested = false;
    current.focus();
    return true;
}
