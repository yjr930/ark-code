/**
 * The single source of truth for the Ark Code color palettes.
 *
 * The values were copied from `packages/agents-web/src/styles.css`, which was the first copy of the
 * palette, and the identifiers, labels and descriptions repeat `packages/agents-web/src/theme.ts`
 * and `packages/ide-themes/src/browser/themes.ts`.
 *
 * `scripts/generate-palette-css.mjs` writes the CSS files from this module, so the Web shell and the
 * desktop shell read the same colors.
 */

export type PaletteRole =
    | 'bg'
    | 'sidebar'
    | 'surface'
    | 'surface2'
    | 'surface3'
    | 'hover'
    | 'line'
    | 'lineSoft'
    | 'muted'
    | 'muted2'
    | 'text'
    | 'textSoft'
    | 'accent'
    | 'accentInk'
    | 'accentSoft'
    | 'danger'
    | 'warning'
    | 'info'
    | 'saved'
    | 'sessionReady'
    | 'runSurface'
    | 'runSurfaceOpen'
    | 'runLine'
    | 'toolSurface'
    | 'toolSurfaceOpen'
    | 'toolLine'
    | 'userCard'
    | 'userCardLine'
    | 'userAccent'
    | 'input';

export interface Palette {
    id: string;
    label: string;
    group: 'light' | 'dark';
    description: string;
    colors: Record<PaletteRole, string>;
}

/** Every palette role, in the order the generated declarations use. */
export const PALETTE_ROLES: PaletteRole[] = [
    'bg',
    'sidebar',
    'surface',
    'surface2',
    'surface3',
    'hover',
    'line',
    'lineSoft',
    'muted',
    'muted2',
    'text',
    'textSoft',
    'accent',
    'accentInk',
    'accentSoft',
    'danger',
    'warning',
    'info',
    'saved',
    'sessionReady',
    'runSurface',
    'runSurfaceOpen',
    'runLine',
    'toolSurface',
    'toolSurfaceOpen',
    'toolLine',
    'userCard',
    'userCardLine',
    'userAccent',
    'input',
];

export const PALETTE_IDS = ['ark-dark', 'graphite', 'midnight', 'paper', 'snow'] as const;

export type PaletteId = (typeof PALETTE_IDS)[number];

export const palettes: Record<PaletteId, Palette> = {
    'ark-dark': {
        id: 'ark-dark',
        label: 'Ark Dark',
        group: 'dark',
        description: 'Neutral charcoal with mint accents',
        colors: {
            bg: '#0d0d0e',
            sidebar: '#111112',
            surface: '#121213',
            surface2: '#181819',
            surface3: '#202022',
            hover: '#202022',
            line: '#29292c',
            lineSoft: '#202022',
            muted: '#929297',
            muted2: '#65656a',
            text: '#e8e8e9',
            textSoft: '#c9c9cc',
            accent: '#d8f7e8',
            accentInk: '#10281d',
            accentSoft: '#17231d',
            danger: '#fda4af',
            warning: '#f2c66d',
            info: '#93c5fd',
            saved: '#c4b5fd',
            sessionReady: '#4ade80',
            runSurface: '#151c18',
            runSurfaceOpen: '#1a241e',
            runLine: '#2d3d34',
            toolSurface: '#202023',
            toolSurfaceOpen: '#26262a',
            toolLine: '#3a3a40',
            userCard: '#121b21',
            userCardLine: '#2b3d49',
            userAccent: '#83c9ff',
            input: '#101011',
        },
    },
    graphite: {
        id: 'graphite',
        label: 'Graphite',
        group: 'dark',
        description: 'Soft gray with amber accents',
        colors: {
            bg: '#151515',
            sidebar: '#1b1b1b',
            surface: '#1d1d1d',
            surface2: '#242424',
            surface3: '#2d2d2d',
            hover: '#292929',
            line: '#353535',
            lineSoft: '#292929',
            muted: '#a09d98',
            muted2: '#77736d',
            text: '#eeeae3',
            textSoft: '#d3cfc7',
            accent: '#f4c97a',
            accentInk: '#32230b',
            accentSoft: '#302819',
            danger: '#ffaca8',
            warning: '#f4c97a',
            info: '#8ec5d6',
            saved: '#c7a7e8',
            sessionReady: '#74c991',
            runSurface: '#28241b',
            runSurfaceOpen: '#30291c',
            runLine: '#4b402d',
            toolSurface: '#303030',
            toolSurfaceOpen: '#363636',
            toolLine: '#484848',
            userCard: '#22272a',
            userCardLine: '#3c464b',
            userAccent: '#8ec5d6',
            input: '#171717',
        },
    },
    midnight: {
        id: 'midnight',
        label: 'Midnight',
        group: 'dark',
        description: 'Deep navy with blue accents',
        colors: {
            bg: '#090d18',
            sidebar: '#0d1321',
            surface: '#0f1626',
            surface2: '#151f33',
            surface3: '#1c2941',
            hover: '#17233a',
            line: '#26344f',
            lineSoft: '#18243a',
            muted: '#8d9ab1',
            muted2: '#64718a',
            text: '#e8eef9',
            textSoft: '#c7d2e6',
            accent: '#a9c7ff',
            accentInk: '#10264c',
            accentSoft: '#15294a',
            danger: '#ffabb8',
            warning: '#f5c26b',
            info: '#7dd3fc',
            saved: '#c4b5fd',
            sessionReady: '#5ee0a0',
            runSurface: '#14213a',
            runSurfaceOpen: '#192a49',
            runLine: '#32486b',
            toolSurface: '#1d2738',
            toolSurfaceOpen: '#243149',
            toolLine: '#3a4860',
            userCard: '#10201f',
            userCardLine: '#28504a',
            userAccent: '#63d5c6',
            input: '#0b1120',
        },
    },
    paper: {
        id: 'paper',
        label: 'Paper',
        group: 'light',
        description: 'Warm paper with forest accents',
        colors: {
            bg: '#f4f1e8',
            sidebar: '#ebe7dc',
            surface: '#fffdf7',
            surface2: '#f7f3e9',
            surface3: '#e9e4d7',
            hover: '#e5e0d4',
            line: '#d5d0c3',
            lineSoft: '#e3ded2',
            muted: '#716d65',
            muted2: '#8a857b',
            text: '#292824',
            textSoft: '#48463f',
            accent: '#287052',
            accentInk: '#f3fff9',
            accentSoft: '#dcebe3',
            danger: '#b33f52',
            warning: '#9a6200',
            info: '#2d6f9f',
            saved: '#7356a8',
            sessionReady: '#2f8a5c',
            runSurface: '#e9eee7',
            runSurfaceOpen: '#e2e9e1',
            runLine: '#c8d2c8',
            toolSurface: '#fffdf8',
            toolSurfaceOpen: '#faf8f1',
            toolLine: '#d8d3c8',
            userCard: '#edf3f7',
            userCardLine: '#c4d2db',
            userAccent: '#2f6f9e',
            input: '#fffefb',
        },
    },
    snow: {
        id: 'snow',
        label: 'Snow',
        group: 'light',
        description: 'Cool white with indigo accents',
        colors: {
            bg: '#f4f6fa',
            sidebar: '#edf0f6',
            surface: '#ffffff',
            surface2: '#f7f8fc',
            surface3: '#e7eaf2',
            hover: '#e8ebf3',
            line: '#d7dbe6',
            lineSoft: '#e5e8ef',
            muted: '#667085',
            muted2: '#8991a2',
            text: '#222838',
            textSoft: '#41495c',
            accent: '#5267d9',
            accentInk: '#ffffff',
            accentSoft: '#e0e5ff',
            danger: '#b53e55',
            warning: '#956000',
            info: '#3976b8',
            saved: '#7357ba',
            sessionReady: '#339566',
            runSurface: '#e9eefb',
            runSurfaceOpen: '#e1e8fa',
            runLine: '#c5cfea',
            toolSurface: '#ffffff',
            toolSurfaceOpen: '#f7f8fc',
            toolLine: '#d3d8e4',
            userCard: '#eaf5f4',
            userCardLine: '#bfd9d6',
            userAccent: '#247b80',
            input: '#ffffff',
        },
    },
};

/** The document attribute that selects a palette in the DOM. */
export const PALETTE_ATTRIBUTE = 'data-arkcode-palette';

export function isPaletteId(value: unknown): value is PaletteId {
    return typeof value === 'string' && (PALETTE_IDS as readonly string[]).includes(value);
}

export function getPalette(id: string): Palette | undefined {
    return isPaletteId(id) ? palettes[id] : undefined;
}

/** Turns a camelCase role into the kebab-case name that follows the variable prefix. */
export function kebabRole(role: PaletteRole): string {
    return role.replace(/([A-Z0-9])/g, character => '-' + character.toLowerCase());
}

/** Renders the declarations of one palette, one `--<prefix><kebab-role>: <value>; ` per role. */
export function paletteDeclarations(colors: Record<PaletteRole, string>, prefix: string): string {
    return PALETTE_ROLES.map(role => `--${prefix}${kebabRole(role)}: ${colors[role]}; `).join('');
}

/** Renders the palette CSS for the Agents interface, one line per palette. */
export function agentsPaletteCss(): string {
    return PALETTE_IDS.map(id =>
        `:root[${PALETTE_ATTRIBUTE}="${id}"] { ${paletteDeclarations(palettes[id].colors, 'arkcode-agents-')}}\n`
    ).join('');
}

/** Renders the palette CSS for the Web shell, one line per palette. */
export function webPaletteCss(): string {
    return PALETTE_IDS.map(id =>
        `[data-theme="${id}"] { ${paletteDeclarations(palettes[id].colors, '')}}\n`
    ).join('');
}
