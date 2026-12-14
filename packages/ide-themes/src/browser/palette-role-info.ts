import { PaletteRole } from '@arkcode/palette';

/** One row of the Theme Designer: a palette role with the words that explain where it shows up. */
export interface PaletteRoleInfo {
    readonly role: PaletteRole;
    /** Short name of the UI element that the role paints. */
    readonly label: string;
    /** Concrete places of the element in the IDE, editor and Agents interface. */
    readonly description: string;
}

/** A group of roles that the Theme Designer shows under one heading. */
export interface PaletteRoleGroup {
    readonly id: string;
    readonly label: string;
    readonly roles: readonly PaletteRole[];
}

/**
 * The role groups in the order of the Theme Designer, from the shell surfaces down to the Agents
 * conversation cards.
 */
export const PALETTE_ROLE_GROUPS: readonly PaletteRoleGroup[] = [
    {
        id: 'surfaces',
        label: 'Surfaces & borders',
        roles: ['bg', 'sidebar', 'surface', 'surface2', 'surface3', 'hover', 'line', 'lineSoft', 'input'],
    },
    {
        id: 'text',
        label: 'Text',
        roles: ['text', 'textSoft', 'muted', 'muted2'],
    },
    {
        id: 'accent',
        label: 'Accent',
        roles: ['accent', 'accentInk', 'accentSoft'],
    },
    {
        id: 'status',
        label: 'Status',
        roles: ['danger', 'warning', 'info', 'saved', 'sessionReady'],
    },
    {
        id: 'agents',
        label: 'Agents conversation cards',
        roles: [
            'runSurface',
            'runSurfaceOpen',
            'runLine',
            'toolSurface',
            'toolSurfaceOpen',
            'toolLine',
            'userCard',
            'userCardLine',
            'userAccent',
        ],
    },
];

/**
 * The description of every role. Each description names the concrete panels, controls and cards,
 * so a reader knows which part of the window a color paints without opening the stylesheet.
 */
export const PALETTE_ROLE_INFO: Record<PaletteRole, PaletteRoleInfo> = {
    bg: {
        role: 'bg',
        label: 'Page background',
        description: 'Editor and terminal background, Agents conversation and settings backgrounds, and the app rail background while Agents is active.',
    },
    sidebar: {
        role: 'sidebar',
        label: 'Side bar & bars',
        description: 'Left activity bar and Explorer side bar, title bar, status bar, bottom panel, and the Agents settings navigation.',
    },
    surface: {
        role: 'surface',
        label: 'Cards & dialogs',
        description: 'Raised panels: settings cards, dialogs, context menus, notifications, quick pick, and editor hover widgets.',
    },
    surface2: {
        role: 'surface2',
        label: 'Secondary panels',
        description: 'Second-level panels: Agents settings navigation, session cards, code and quote blocks, and secondary buttons.',
    },
    surface3: {
        role: 'surface3',
        label: 'Elevated panels & tooltips',
        description: 'Highest panels: tooltips, editor suggest widgets, hover status bars, active toolbar buttons, and selected cells.',
    },
    hover: {
        role: 'hover',
        label: 'Hover & selected rows',
        description: 'Hover and selected rows in the file tree, lists, Agents session list, settings tabs and menus, plus hovered tabs.',
    },
    line: {
        role: 'line',
        label: 'Borders & dividers',
        description: 'Input and control borders, panel and tab dividers, menu separators, list focus outlines, and the scrollbar slider.',
    },
    lineSoft: {
        role: 'lineSoft',
        label: 'Subtle dividers',
        description: 'Faint separators between rows and sections, indentation guides, whitespace markers, and inner card dividers.',
    },
    input: {
        role: 'input',
        label: 'Input field background',
        description: 'Background of text fields, textareas, selects, search boxes, settings inputs, and checkboxes.',
    },
    text: {
        role: 'text',
        label: 'Primary text',
        description: 'Editor text, headings, active tab labels, settings values, and primary body copy.',
    },
    textSoft: {
        role: 'textSoft',
        label: 'Soft text',
        description: 'Message body text, code operators, secondary labels, and option text.',
    },
    muted: {
        role: 'muted',
        label: 'Secondary text',
        description: 'Descriptions, inactive tab labels, secondary icons, timestamps, helper text, and line numbers.',
    },
    muted2: {
        role: 'muted2',
        label: 'Faint text',
        description: 'Placeholder text, faint metadata captions, disabled labels, and inactive line numbers.',
    },
    accent: {
        role: 'accent',
        label: 'Accent & focus',
        description: 'Focus outline, primary buttons, active tab top border, editor cursor, links, selected-row highlight, and the active app rail marker.',
    },
    accentInk: {
        role: 'accentInk',
        label: 'Text on accent',
        description: 'Text and icons drawn on accent-filled buttons, badges, checkboxes, and the send button.',
    },
    accentSoft: {
        role: 'accentSoft',
        label: 'Accent tint',
        description: 'Accent-tinted backgrounds: selected rows, editor selection, active suggestions, selected settings tabs, and soft badges.',
    },
    danger: {
        role: 'danger',
        label: 'Danger & errors',
        description: 'Error messages and icons, failed tool status, destructive actions, invalid code, deleted diff marks, and red terminal ANSI.',
    },
    warning: {
        role: 'warning',
        label: 'Warning & running',
        description: 'Warnings, running status, modified tab marker, numbers in code, and warning notifications.',
    },
    info: {
        role: 'info',
        label: 'Info & activity',
        description: 'Waiting-for-approval status, info icons, modified file decorations, result tool status, function names in code, and blue terminal ANSI.',
    },
    saved: {
        role: 'saved',
        label: 'Saved & completed',
        description: 'Saved tool results, completed subagents, pending auth status, type names in code, and magenta terminal ANSI.',
    },
    sessionReady: {
        role: 'sessionReady',
        label: 'Ready & success',
        description: 'Ready and unread session dots, added files, completed questions, auth success, strings in code, and green terminal ANSI.',
    },
    runSurface: {
        role: 'runSurface',
        label: 'Agent run card background',
        description: 'Background of the collapsible command Run card in the Agents conversation feed.',
    },
    runSurfaceOpen: {
        role: 'runSurfaceOpen',
        label: 'Agent run card header',
        description: 'Background of the hovered or expanded header of the Agents Run card.',
    },
    runLine: {
        role: 'runLine',
        label: 'Agent run card border',
        description: 'Outer border of the Run card and the divider below its header.',
    },
    toolSurface: {
        role: 'toolSurface',
        label: 'Tool & question cards',
        description: 'Background of tool-call cards, question cards, and tool approval cards in the conversation.',
    },
    toolSurfaceOpen: {
        role: 'toolSurfaceOpen',
        label: 'Tool card header',
        description: 'Background of the hovered or expanded header of a tool-call card.',
    },
    toolLine: {
        role: 'toolLine',
        label: 'Tool card borders',
        description: 'Border of tool-call cards, question cards, question icon boxes, and option checkboxes.',
    },
    userCard: {
        role: 'userCard',
        label: 'User message background',
        description: 'Background of the user message card and the sticky user message header in the conversation.',
    },
    userCardLine: {
        role: 'userCardLine',
        label: 'User message border',
        description: 'Top and bottom borders of the user message card and the sticky user message header.',
    },
    userAccent: {
        role: 'userAccent',
        label: 'User message accent',
        description: 'User label, avatar border, and tinted user-message elements; also the cyan terminal ANSI color.',
    },
};
