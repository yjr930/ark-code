import * as React from 'react';
import {
    Archive,
    ArchiveRestore,
    ArrowDown,
    ArrowUp,
    BookOpen,
    Check,
    ChevronDown,
    ChevronLeft,
    ChevronRight,
    ChevronUp,
    CircleStop,
    Clipboard,
    Clock3,
    Copy,
    Cpu,
    ExternalLink,
    Eye,
    EyeOff,
    File,
    Filter,
    Folder,
    FolderPlus,
    GitFork,
    Globe2,
    Info,
    Link2,
    LoaderCircle,
    Maximize2,
    Menu,
    MessageCircleQuestion,
    MoreHorizontal,
    Package,
    PackageOpen,
    PanelRight,
    Paperclip,
    Pencil,
    Pin,
    Plus,
    Puzzle,
    RefreshCw,
    RotateCcw,
    Search,
    Settings,
    Sparkles,
    Star,
    Tag,
    TerminalSquare,
    Trash2,
    TriangleAlert,
    UserRound,
    Wrench,
    X,
    type LucideIcon
} from 'lucide-react';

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
    | 'filter'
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
    | 'x'
    | 'panel-right'
    | 'book-open'
    | 'package-open'
    | 'rotate-ccw'
    | 'external-link'
    | 'gear';

/**
 * Lucide components for every name the shells use. The choice mirrors the icon the Web UI
 * renders for the same concept, so the desktop IDE and the browser share one visual language.
 */
const icons: Record<AgentsIconName, LucideIcon> = {
    'arrow-up': ArrowUp,
    'arrow-down': ArrowDown,
    check: Check,
    'chevron-down': ChevronDown,
    'chevron-left': ChevronLeft,
    'chevron-right': ChevronRight,
    'chevron-up': ChevronUp,
    clipboard: Clipboard,
    clock: Clock3,
    copy: Copy,
    cpu: Cpu,
    file: File,
    folder: Folder,
    'folder-plus': FolderPlus,
    globe: Globe2,
    expand: Maximize2,
    eye: Eye,
    'eye-off': EyeOff,
    filter: Filter,
    package: Package,
    puzzle: Puzzle,
    refresh: RefreshCw,
    search: Search,
    star: Star,
    fork: GitFork,
    info: Info,
    link: Link2,
    /* Rotation comes from the caller's CSS animation, for example `.arkcode-agents-memory-spinner`. */
    loader: LoaderCircle,
    menu: Menu,
    more: MoreHorizontal,
    paperclip: Paperclip,
    pencil: Pencil,
    pin: Pin,
    archive: Archive,
    'archive-restore': ArchiveRestore,
    plus: Plus,
    question: MessageCircleQuestion,
    sparkles: Sparkles,
    stop: CircleStop,
    tag: Tag,
    terminal: TerminalSquare,
    trash: Trash2,
    user: UserRound,
    warning: TriangleAlert,
    wrench: Wrench,
    x: X,
    'panel-right': PanelRight,
    'book-open': BookOpen,
    'package-open': PackageOpen,
    'rotate-ccw': RotateCcw,
    'external-link': ExternalLink,
    gear: Settings
};

/** Size the shells used before the switch to Lucide; call sites override it per placement. */
const defaultSize = 14;

export interface AgentsIconProps {
    name: AgentsIconName;
    size?: number;
    className?: string;
    /** Accessible name. Supplying one renders a `<title>` and exposes the icon to assistive technology. */
    title?: string;
}

/** Lucide stroke icons shared by both shells so the IDE matches the Web UI. */
export function AgentsIcon(props: AgentsIconProps): React.ReactElement {
    const Icon = icons[props.name];
    const labelled = Boolean(props.title);
    return (
        <Icon
            size={props.size ?? defaultSize}
            strokeWidth={2}
            className={props.className}
            aria-hidden={labelled ? undefined : true}
            aria-label={props.title}
            role={labelled ? 'img' : undefined}
            focusable={labelled ? undefined : false}
        >
            {labelled ? <title>{props.title}</title> : null}
        </Icon>
    );
}
