/** Direction of one mouse or app-command navigation request. */
export type NavigationDirection = 'back' | 'forward';

/** Command ids of the unified navigation history. */
export const NAVIGATION_BACK_COMMAND_ID = 'arkcode.navigation.back';
export const NAVIGATION_FORWARD_COMMAND_ID = 'arkcode.navigation.forward';

/** Window event names that the Electron main process sends through the Theia preload bridge. */
export const NAVIGATION_BACK_WINDOW_EVENT = 'arkcode-browser-backward';
export const NAVIGATION_FORWARD_WINDOW_EVENT = 'arkcode-browser-forward';
