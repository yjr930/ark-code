/**
 * Keyboard conventions of the system that runs the interface.
 *
 * The Web shell can run on another system than the host, so the check reads the client and not
 * the host platform.
 */
export const IS_MAC_CLIENT = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);

/** Shortcut that copies the terminal selection. */
export const TERMINAL_COPY_SHORTCUT = IS_MAC_CLIENT ? '⌘C' : 'Ctrl+Shift+C';
