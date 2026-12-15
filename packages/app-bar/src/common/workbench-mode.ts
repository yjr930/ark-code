/**
 * Views allowed in the left panel of the Editor workbench: Explorer, Search and Source Control. The activity bar hides
 * every other view.
 */
export const EDITOR_LEFT_VIEW_CONTAINERS: readonly string[] = Object.freeze([
    'explorer-view-container',
    'search-view-container',
    'scm-view-container'
]);

/**
 * Workbench features the Editor does not show.
 *
 * Theia names its own commands `feature:action` while plugin commands use `feature.action`, so both
 * separators are blocked. Menus, the command palette and keybindings read command visibility from
 * the command registry, so this list drives every surface.
 */
const EDITOR_BLOCKED_FEATURES: readonly string[] = Object.freeze([
    'svn',
    'debug',
    'task',
    'terminal',
    'output',
    'console',
    'problems',
    'markers',
    'outline',
    'test',
    'notebook',
    'vsx-registry',
    'extensions',
    'ai',
    'chat',
    'memory-inspector',
    'timeline'
]);

/** Extra prefixes for commands whose feature name comes after a workbench action prefix. */
const EDITOR_BLOCKED_ACTION_PREFIXES: readonly string[] = Object.freeze([
    'workbench.action.debug.',
    'editor.debug.',
    'workbench.action.tasks.',
    'workbench.action.terminal.',
    'workbench.action.output.',
    'workbench.action.problems.',
    'workbench.action.extensions.',
    'workbench.extensions.',
    'workbench.view.debug',
    'workbench.view.extensions',
    'workbench.view.extension.'
]);

/** Commands that the built-in plugins register for features the Editor does not show. */
const EDITOR_BLOCKED_PLUGIN_PREFIXES: readonly string[] = Object.freeze([
    'editor.action.debug',
    'extension.js-debug.',
    'extension.jsProfileVisualizer.',
    'extension.node-debug.',
    'extension.pwa-node-debug.',
    'ipynb.',
    'jsDebugNetworkTree.',
    'notebookActions.',
    'npm.',
    'openInTerminal',
    'plugin.view-container.',
    'select.debug.',
    'test-view-container:',
    'testing.',
    'workbench.action.showAllTerminals'
]);

export const EDITOR_BLOCKED_COMMAND_PREFIXES: readonly string[] = Object.freeze([
    ...EDITOR_BLOCKED_FEATURES.flatMap(feature => [`${feature}.`, `${feature}:`]),
    ...EDITOR_BLOCKED_ACTION_PREFIXES,
    ...EDITOR_BLOCKED_PLUGIN_PREFIXES
]);

export const ARK_OPEN_WORKSPACE_ID = 'arkcode.workspace.open';
export const ARK_RECENT_WORKSPACE_ID = 'arkcode.workspace.recent';

/** Keep old shortcuts and command links functional without listing legacy pickers in menus or the palette. */
export const WORKSPACE_COMMAND_ALIASES: ReadonlyMap<string, string> = new Map([
    ['workspace:openFolder', ARK_OPEN_WORKSPACE_ID],
    ['workspace:openWorkspace', ARK_OPEN_WORKSPACE_ID],
    ['workspace:openRecent', ARK_RECENT_WORKSPACE_ID],
    ['workbench.action.files.openFolder', ARK_OPEN_WORKSPACE_ID],
    ['workbench.action.openRecent', ARK_RECENT_WORKSPACE_ID]
]);

/** Individual commands that switch to workbench features the Editor does not show. */
export const EDITOR_BLOCKED_COMMANDS: readonly string[] = Object.freeze([
    'workspace:addFolder',
    'workspace:removeFolder',
    'workspace:close',
    'workspace:saveAs',
    'workspace:openConfigFile',
    'navigator.addRootFolder',
    'workbench.action.addRootFolder',
    'workbench.action.saveWorkspaceAs',
    'workbench.action.openWorkspaceConfigFile',
    'core.openView',
    'core.toggle.bottom.panel',
    'callhierarchy:toggle',
    'debug:toggle',
    'debug:console:toggle',
    'memory-inspector-command',
    'outlineView:toggle',
    'output:toggle',
    'pluginsView:toggle',
    'port-forwarding:toggle',
    'problemsView:toggle',
    'property-view:toggle',
    'typehierarchy:toggle',
    'vsxExtensions.toggle',
    'workbench.action.togglePanel',
    'workbench.action.toggleBottomPanel',
    'workbench.action.toggleProblems',
    'workbench.actions.view.problems',
    'workbench.action.output.toggleOutput',
    'editor.action.marker.next',
    'editor.action.marker.prev',
    'editor.action.marker.nextInFiles',
    'editor.action.marker.prevInFiles'
]);

/** Status bar entries of workbench features the Editor does not show. */
export const EDITOR_BLOCKED_STATUS_BAR_ENTRIES: readonly string[] = Object.freeze([
    'problem-marker-status',
    'bottom-panel-toggle',
    'debug-status',
    'task-status',
    'terminal-status',
    'output-status',
    'test-status',
    'notebook-status',
    'ai-status'
]);

/**
 * Widget ids of views that belong to workbench features the Editor does not show.
 *
 * The list holds both view containers (`*-view-container`) and the widgets that a kept container may receive as a
 * part, for example the Timeline view of the Explorer (`timeline-view`) and the Outline view (`outline-view`).
 */
export const EDITOR_BLOCKED_VIEWS: readonly string[] = Object.freeze([
    'vsx-extensions-view-container',
    'debug',
    'debug-view-container',
    'test-view-container',
    'notebooks',
    'outputView',
    'problems',
    'outline-view',
    'memory-inspector',
    'timeline',
    'timeline-view'
]);

/**
 * Plugin views are created as `plugin-view:<view id>` widgets and the plugin host adds them as parts of the
 * view containers it hooks into, for example `explorer-view-container`. The Editor keeps no plugin view there.
 */
export const EDITOR_BLOCKED_VIEW_PART_PREFIX = 'plugin-view:';

export function isEditorCommandBlocked(commandId: string): boolean {
    if (EDITOR_BLOCKED_COMMANDS.includes(commandId)) {
        return true;
    }
    return EDITOR_BLOCKED_COMMAND_PREFIXES.some(prefix => commandId.startsWith(prefix));
}

export function isEditorLeftViewAllowed(viewId: string): boolean {
    return EDITOR_LEFT_VIEW_CONTAINERS.includes(viewId);
}

export function isEditorStatusBarEntryBlocked(entryId: string): boolean {
    return EDITOR_BLOCKED_STATUS_BAR_ENTRIES.includes(entryId);
}

export function isEditorViewBlocked(viewId: string): boolean {
    return EDITOR_BLOCKED_VIEWS.includes(viewId);
}

/**
 * `wrappedViewId` is the id of the widget a view container part wraps.
 *
 * A part is refused when its widget is a plugin view, or when the widget belongs to one of the blocked views. The
 * Theia views that are blocked this way are parts of a kept container, for example the Timeline view of the Explorer,
 * so the blocked ids of `EDITOR_BLOCKED_VIEWS` cover them as well.
 */
export function isEditorViewPartBlocked(wrappedViewId: string): boolean {
    if (wrappedViewId.startsWith(EDITOR_BLOCKED_VIEW_PART_PREFIX)) {
        return true;
    }
    return isEditorViewBlocked(wrappedViewId);
}
