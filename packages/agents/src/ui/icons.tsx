import * as React from 'react';

export type AgentsIconName =
    | 'arrow-up'
    | 'arrow-down'
    | 'check'
    | 'chevron-down'
    | 'chevron-left'
    | 'chevron-right'
    | 'chevron-up'
    | 'clipboard'
    | 'clock'
    | 'copy'
    | 'cpu'
    | 'file'
    | 'folder'
    | 'folder-plus'
    | 'globe'
    | 'expand'
    | 'eye'
    | 'eye-off'
    | 'package'
    | 'puzzle'
    | 'refresh'
    | 'search'
    | 'star'
    | 'fork'
    | 'info'
    | 'link'
    | 'loader'
    | 'menu'
    | 'more'
    | 'paperclip'
    | 'pencil'
    | 'pin'
    | 'archive'
    | 'archive-restore'
    | 'plus'
    | 'question'
    | 'sparkles'
    | 'stop'
    | 'tag'
    | 'terminal'
    | 'trash'
    | 'user'
    | 'warning'
    | 'wrench'
    | 'x';

const paths: Record<AgentsIconName, string> = {
    terminal: 'M4 5h16v14H4zM8 10l2 2-2 2M13 14h3',
    tag: 'M20 13l-7 7-9-9V4h7zM7.5 7.5h.01',
    'arrow-up': 'M12 19V5M5 12l7-7 7 7',
    'arrow-down': 'M12 5v14M19 12l-7 7-7-7',
    check: 'M20 6L9 17l-5-5',
    'chevron-down': 'M6 9l6 6 6-6',
    'chevron-left': 'M15 18l-6-6 6-6',
    'chevron-right': 'M9 18l6-6-6-6',
    'chevron-up': 'M18 15l-6-6-6 6',
    clock: 'M12 3a9 9 0 100 18 9 9 0 000-18zM12 7v5l3 2',
    clipboard: 'M9 4h6v3H9zM8 4H5v17h14V4h-3',
    copy: 'M9 9h10v11H9zM15 9V5H5v11h4',
    cpu: 'M7 7h10v10H7zM9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3',
    file: 'M14 3H6v18h12V7zM14 3v4h4',
    folder: 'M3 6h7l2 2h9v12H3z',
    'folder-plus': 'M3 6h7l2 2h9v12H3zM12 12v6M9 15h6',
    globe: 'M12 3a9 9 0 100 18 9 9 0 000-18zM3 12h18M12 3c2.5 2.3 4 5.5 4 9s-1.5 6.7-4 9c-2.5-2.3-4-5.5-4-9s1.5-6.7 4-9z',
    expand: 'M4 9V4h5M20 15v5h-5M15 4h5v5M9 20H4v-5',
    eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 15a3 3 0 100-6 3 3 0 000 6z',
    'eye-off': 'M3 3l18 18M10.6 10.6a2 2 0 002.8 2.8M9.9 5.2A10.8 10.8 0 0112 5c6.5 0 10 7 10 7a17 17 0 01-3.2 4.1M6.2 6.2C3.6 8 2 12 2 12s3.5 7 10 7a10 10 0 004.1-.9',
    package: 'M12 3l9 5v8l-9 5-9-5V8zM3 8l9 5 9-5M12 13v8',
    puzzle: 'M19 14h2v6h-6v-2a2 2 0 10-4 0v2H5v-6h2a2 2 0 100-4H5V4h6v2a2 2 0 104 0V4h6v6h-2a2 2 0 100 4z',
    refresh: 'M20 11a8 8 0 10-2.3 5.7M20 5v6h-6',
    search: 'M11 19a8 8 0 100-16 8 8 0 000 16zM21 21l-4.3-4.3',
    star: 'M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z',
    fork: 'M8 6a3 3 0 11-6 0 3 3 0 016 0zM22 6a3 3 0 11-6 0 3 3 0 016 0zM16 18a3 3 0 11-6 0 3 3 0 016 0zM5 9v3a3 3 0 003 3h3M19 9v3a3 3 0 01-3 3h-3',
    info: 'M12 3a9 9 0 100 18 9 9 0 000-18zM12 11v5M12 8h.01',
    link: 'M10 13a5 5 0 007 0l2-2a5 5 0 00-7-7l-1 1M14 11a5 5 0 00-7 0l-2 2a5 5 0 007 7l1-1',
    loader: 'M12 3a9 9 0 019 9',
    menu: 'M4 6h16M4 12h16M4 18h16',
    more: 'M12 5h.01M12 12h.01M12 19h.01',
    paperclip: 'M21 11l-8.5 8.5a5 5 0 01-7-7L14 4a3.5 3.5 0 015 5l-8.5 8.5a2 2 0 01-3-3L16 6',
    pencil: 'M12 20h9M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z',
    pin: 'M12 17v5M9 3h6l-1 6 3 3v2H7v-2l3-3z',
    archive: 'M3 4h18v4H3zM5 8h14v12H5zM10 12h4',
    'archive-restore': 'M3 4h18v4H3zM5 8h14v12H5zM9 15l3-3 3 3M12 12v5',
    plus: 'M12 5v14M5 12h14',
    question: 'M12 3a9 9 0 100 18 9 9 0 000-18zM9.5 9a2.5 2.5 0 114 2c-.8.6-1.5 1-1.5 2M12 17h.01',
    sparkles: 'M12 3l1.8 4.7L18.5 9.5 13.8 11.3 12 16l-1.8-4.7L5.5 9.5l4.7-1.8zM18 15l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9z',
    stop: 'M12 3a9 9 0 100 18 9 9 0 000-18zM9 9h6v6H9z',
    trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
    user: 'M12 12a4 4 0 100-8 4 4 0 000 8zM4 21a8 8 0 0116 0',
    warning: 'M12 3l9 16H3zM12 9v5M12 17h.01',
    wrench: 'M15 4a4 4 0 00-3.9 5L4 16.1V20h3.9l7.1-7.1A4 4 0 0019 9l-2.5 2.5-2-2z',
    x: 'M18 6L6 18M6 6l12 12'
};

export interface AgentsIconProps {
    name: AgentsIconName;
    size?: number;
    className?: string;
}

/** Stroke icons shared by both shells; avoids a platform-specific icon dependency. */
export function AgentsIcon(props: AgentsIconProps): React.ReactElement {
    const size = props.size ?? 14;
    return (
        <svg
            className={props.className}
            width={size}
            height={size}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.7}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            focusable="false"
        >
            <path d={paths[props.name]} />
        </svg>
    );
}
