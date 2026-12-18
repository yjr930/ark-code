/**
 * Keyboard conventions of the system that runs the interface.
 *
 * The Web shell can run on another system than the host, so the check reads the client and not
 * the host platform.
 */
export const IS_MAC_CLIENT = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);

/** Shortcut that copies the terminal selection. */
export const TERMINAL_COPY_SHORTCUT = IS_MAC_CLIENT ? '⌘C' : 'Ctrl+Shift+C';
/** Shortcut that pastes into the terminal. */
export const TERMINAL_PASTE_SHORTCUT = IS_MAC_CLIENT ? '⌘V' : 'Ctrl+V';
/** Shortcut that creates a terminal tab. */
export const TERMINAL_NEW_TAB_SHORTCUT = IS_MAC_CLIENT ? '⌘T' : 'Ctrl+Shift+T';
/** Shortcut that closes the current terminal tab. */
export const TERMINAL_CLOSE_TAB_SHORTCUT = IS_MAC_CLIENT ? '⌘W' : 'Ctrl+Shift+W';
/** Shortcut that opens the terminal search bar. */
export const TERMINAL_FIND_SHORTCUT = IS_MAC_CLIENT ? '⌘F' : 'Ctrl+Shift+F';
/** Shortcut that opens the session search bar. */
export const SESSION_FIND_SHORTCUT = IS_MAC_CLIENT ? '⌘F' : 'Ctrl+F';
/** Shortcut that increases the terminal font zoom. */
export const TERMINAL_ZOOM_IN_SHORTCUT = IS_MAC_CLIENT ? '⌘=' : 'Ctrl+Shift+=';
/** Shortcut that decreases the terminal font zoom. */
export const TERMINAL_ZOOM_OUT_SHORTCUT = IS_MAC_CLIENT ? '⌘-' : 'Ctrl+Shift+-';
/** Shortcut that resets the terminal font zoom. */
export const TERMINAL_ZOOM_RESET_SHORTCUT = IS_MAC_CLIENT ? '⌘0' : 'Ctrl+Shift+0';
/** Modifier and click that opens a terminal link. */
export const TERMINAL_LINK_SHORTCUT = IS_MAC_CLIENT ? '⌘+click' : 'Ctrl+click';
/** Shortcut that clears the terminal buffer. */
export const TERMINAL_CLEAR_SHORTCUT = IS_MAC_CLIENT ? '⌘K' : 'Ctrl+Shift+K';
/** Shortcut that selects all terminal buffer text; Windows and Linux reserve Ctrl+A for the shell. */
export const TERMINAL_SELECT_ALL_SHORTCUT = IS_MAC_CLIENT ? '⌘A' : '';
