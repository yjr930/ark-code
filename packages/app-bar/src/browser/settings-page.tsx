import { codicon } from '@theia/core/lib/browser';
import * as React from '@theia/core/shared/react';

export interface SettingsScopeOption {
    id: string;
    label: string;
    disabled?: boolean;
}

export interface SettingsCategoryOption {
    id: string;
    label: string;
    icon?: React.ReactNode;
    count?: number;
    children?: SettingsCategoryOption[];
}

export interface SettingsPageProps {
    title?: string;
    headerActions?: React.ReactNode;
    scopes?: SettingsScopeOption[];
    activeScope?: string;
    onSelectScope?: (id: string) => void;
    searchValue: string;
    onSearchChange: (value: string) => void;
    searchPlaceholder?: string;
    categories: SettingsCategoryOption[];
    activeCategory: string;
    onSelectCategory: (id: string) => void;
    categoriesLabel?: string;
    emptyMessage?: string;
    className?: string;
    children?: React.ReactNode;
}

export interface SettingsSearch {
    query: string;
    active: boolean;
    matches: (...texts: Array<string | number | boolean | null | undefined>) => boolean;
}

const DEFAULT_SEARCH_PLACEHOLDER = 'Search settings';
const DEFAULT_CATEGORIES_LABEL = 'Settings categories';
const DEFAULT_EMPTY_MESSAGE = 'No settings match your search.';

function createSettingsSearch(query: string): SettingsSearch {
    const trimmed = query.trim();
    const terms = trimmed.length > 0 ? trimmed.toLowerCase().split(/\s+/) : [];
    const active = terms.length > 0;
    return {
        query,
        active,
        matches: (...texts) => {
            if (!active) {
                return true;
            }
            const haystack = texts
                .filter(value => value !== null && value !== undefined)
                .map(value => String(value).toLowerCase())
                .join(' ');
            return terms.every(term => haystack.includes(term));
        }
    };
}

export const SettingsSearchContext: React.Context<SettingsSearch> = React.createContext<SettingsSearch>(createSettingsSearch(''));

export function useSettingsSearch(): SettingsSearch {
    return React.useContext(SettingsSearchContext);
}

/**
 * Lets a page render its own empty state without the shell rendering a second one. When a custom empty state is
 * mounted inside the settings page content, the fallback rendered by SettingsPage unmounts.
 */
interface SettingsEmptyRegistry {
    register(): () => void;
}

const SettingsEmptyRegistryContext = React.createContext<SettingsEmptyRegistry | null>(null);

function SettingsSearchEmptyView(props: { message?: string }): React.ReactElement {
    return (
        <div className='arkcode-settings-search-empty' role='status'>
            <p>{props.message ?? DEFAULT_EMPTY_MESSAGE}</p>
        </div>
    );
}

/**
 * The empty state is hidden by default and shown through CSS only when the content root has
 * data-searching="true" and contains no [data-settings-search-item] element. Pages that mark their matching
 * rows with data-settings-search-item get the default message automatically. Pages that want a custom message
 * can render <SettingsSearchEmpty message='...' /> themselves.
 */
export function SettingsSearchEmpty(props: { message?: string }): React.ReactElement {
    const registry = React.useContext(SettingsEmptyRegistryContext);
    React.useEffect(() => registry?.register(), [registry]);
    return <SettingsSearchEmptyView message={props.message} />;
}

/**
 * Returns the ids of all categories on the path from the root to the target category, excluding the target
 * itself. Returns undefined when the target is not present in the tree.
 */
function findAncestorIds(
    categories: SettingsCategoryOption[],
    targetId: string,
    trail: string[] = []
): string[] | undefined {
    for (const category of categories) {
        if (category.id === targetId) {
            return trail;
        }
        if (category.children && category.children.length > 0) {
            const found = findAncestorIds(category.children, targetId, [...trail, category.id]);
            if (found) {
                return found;
            }
        }
    }
    return undefined;
}

export function SettingsPage(props: SettingsPageProps): React.ReactElement {
    const {
        title = 'Settings',
        headerActions,
        scopes,
        activeScope,
        onSelectScope,
        searchValue,
        onSearchChange,
        searchPlaceholder = DEFAULT_SEARCH_PLACEHOLDER,
        categories,
        activeCategory,
        onSelectCategory,
        categoriesLabel = DEFAULT_CATEGORIES_LABEL,
        emptyMessage = DEFAULT_EMPTY_MESSAGE,
        className,
        children
    } = props;

    const search = React.useMemo(() => createSettingsSearch(searchValue), [searchValue]);
    const [customEmptyCount, setCustomEmptyCount] = React.useState(0);
    const emptyRegistry = React.useMemo<SettingsEmptyRegistry>(() => ({
        register: () => {
            setCustomEmptyCount(count => count + 1);
            return () => setCustomEmptyCount(count => Math.max(0, count - 1));
        }
    }), []);

    const [expandedCategories, setExpandedCategories] = React.useState<Set<string>>(() => {
        return new Set(findAncestorIds(categories, activeCategory) ?? []);
    });

    React.useEffect(() => {
        const ancestors = findAncestorIds(categories, activeCategory) ?? [];
        if (ancestors.length === 0) {
            return;
        }
        setExpandedCategories(previous => {
            const missing = ancestors.filter(id => !previous.has(id));
            if (missing.length === 0) {
                return previous;
            }
            const next = new Set(previous);
            for (const id of missing) {
                next.add(id);
            }
            return next;
        });
    }, [activeCategory, categories]);

    const toggleCategory = React.useCallback((id: string) => {
        setExpandedCategories(previous => {
            const next = new Set(previous);
            if (next.has(id)) {
                next.delete(id);
            } else {
                next.add(id);
            }
            return next;
        });
    }, []);

    const renderCategory = (category: SettingsCategoryOption, depth: number): React.ReactNode => {
        const active = category.id === activeCategory;
        const childCategories = category.children ?? [];
        const hasChildren = childCategories.length > 0;
        const expanded = expandedCategories.has(category.id);
        const toggleLabel = `${expanded ? 'Collapse' : 'Expand'} ${category.label}`;
        return (
            <React.Fragment key={category.id}>
                <div className='arkcode-settings-category-row' data-depth={depth}>
                    <button
                        type='button'
                        className='arkcode-settings-category'
                        aria-current={active ? 'page' : undefined}
                        title={category.label}
                        onClick={() => onSelectCategory(category.id)}
                    >
                        {category.icon !== undefined && category.icon !== null && (
                            <span className='arkcode-settings-category-icon' aria-hidden='true'>{category.icon}</span>
                        )}
                        <span className='arkcode-settings-category-label'>{category.label}</span>
                        {category.count !== undefined && (
                            <span className='arkcode-settings-category-count'>{category.count}</span>
                        )}
                    </button>
                    {hasChildren && (
                        <button
                            type='button'
                            className='arkcode-settings-category-toggle'
                            aria-expanded={expanded}
                            aria-label={toggleLabel}
                            title={toggleLabel}
                            onClick={() => toggleCategory(category.id)}
                        >
                            <span
                                className={codicon(expanded ? 'chevron-down' : 'chevron-right')}
                                aria-hidden='true'
                            />
                        </button>
                    )}
                </div>
                {hasChildren && expanded && (
                    <div className='arkcode-settings-category-children' role='group' aria-label={category.label}>
                        {childCategories.map(child => renderCategory(child, depth + 1))}
                    </div>
                )}
            </React.Fragment>
        );
    };

    const rootClassName = className ? `arkcode-settings-page ${className}` : 'arkcode-settings-page';
    const showScopes = scopes !== undefined && scopes.length > 1;

    return (
        <div className={rootClassName}>
            <div className='arkcode-settings-header'>
                <h1 className='arkcode-settings-title'>{title}</h1>
                {headerActions !== undefined && headerActions !== null && (
                    <div className='arkcode-settings-header-actions'>{headerActions}</div>
                )}
            </div>
            <div className='arkcode-settings-toolbar'>
                <div className='arkcode-settings-search'>
                    <span className={`arkcode-settings-search-icon ${codicon('search')}`} aria-hidden='true' />
                    <input
                        className='arkcode-settings-search-input'
                        type='search'
                        value={searchValue}
                        placeholder={searchPlaceholder}
                        aria-label={searchPlaceholder}
                        onChange={event => onSearchChange(event.target.value)}
                    />
                    {searchValue.length > 0 && (
                        <button
                            type='button'
                            className='arkcode-settings-search-clear'
                            aria-label='Clear search'
                            title='Clear search'
                            onClick={() => onSearchChange('')}
                        >
                            <span className={codicon('close')} aria-hidden='true' />
                        </button>
                    )}
                </div>
                {showScopes && (
                    <div className='arkcode-settings-scopes' role='tablist' aria-label='Settings scopes'>
                        {scopes.map(scope => {
                            const selected = scope.id === activeScope;
                            return (
                                <button
                                    key={scope.id}
                                    type='button'
                                    role='tab'
                                    className='arkcode-settings-scope'
                                    aria-selected={selected}
                                    disabled={scope.disabled}
                                    onClick={() => onSelectScope?.(scope.id)}
                                >
                                    {scope.label}
                                </button>
                            );
                        })}
                    </div>
                )}
            </div>
            <div className='arkcode-settings-body'>
                <nav className='arkcode-settings-nav' aria-label={categoriesLabel}>
                    {categories.map(category => renderCategory(category, 0))}
                </nav>
                <div
                    className='arkcode-settings-page-content'
                    data-searching={search.active ? 'true' : 'false'}
                >
                    <SettingsSearchContext.Provider value={search}>
                        <SettingsEmptyRegistryContext.Provider value={emptyRegistry}>
                            {children}
                            {customEmptyCount === 0 && <SettingsSearchEmptyView message={emptyMessage} />}
                        </SettingsEmptyRegistryContext.Provider>
                    </SettingsSearchContext.Provider>
                </div>
            </div>
        </div>
    );
}
