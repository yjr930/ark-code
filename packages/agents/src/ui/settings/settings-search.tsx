import * as React from 'react';
import {
    SettingsSearchContext,
    useSettingsSearch,
    type SettingsSearch
} from '@arkcode/app-bar/lib/browser/settings-page';

export { useSettingsSearch };

export type SettingsSearchText = string | number | boolean | null | undefined;

const unfilteredSearch: SettingsSearch = {
    query: '',
    active: false,
    matches: () => true
};

/**
 * Lets a composite row opt out of filtering for its own subtree. Dialogs mounted inside the settings
 * page content keep every form row, because typing a search query must never blank a dialog form.
 */
export function SettingsSearchUnfiltered(props: { children?: React.ReactNode }): React.ReactElement {
    return <SettingsSearchContext.Provider value={unfilteredSearch}>{props.children}</SettingsSearchContext.Provider>;
}

/**
 * Section, block and group containers wrap their children in this provider. When the heading text
 * matches the active query the provider hands down an inactive search, so every row inside a
 * matched section stays visible.
 */
export function SettingsHeadingScope(props: { heading: SettingsSearchText[]; children?: React.ReactNode }): React.ReactElement {
    const search = useSettingsSearch();
    const matched = search.active && search.matches(...props.heading);
    const value = React.useMemo<SettingsSearch>(() => matched
        ? { query: search.query, active: false, matches: () => true }
        : search, [matched, search]);
    return <SettingsSearchContext.Provider value={value}>{props.children}</SettingsSearchContext.Provider>;
}

export interface SettingsSearchRowProps {
    /** The visible text of the row: title, description, hint and any other identifying value. */
    texts: SettingsSearchText[];
    className?: string;
    /** Renders a paragraph for diagnostic and informational rows. */
    as?: 'div' | 'p';
    /** Marks action rows that belong to a field without counting as a setting row of their own. */
    mark?: boolean;
    role?: string;
    title?: string;
    children?: React.ReactNode;
}

/**
 * One row of the shared settings page. A row whose text does not match the active query renders
 * nothing, so the shell empty state appears when no row of the category matches. Matched rows carry
 * the marker attribute the shell and the section hide rules look for.
 */
export function SettingsSearchRow(props: SettingsSearchRowProps): React.ReactElement | null {
    const search = useSettingsSearch();
    if (!search.matches(...props.texts)) {
        return null;
    }
    const marker = props.mark === false ? {} : { 'data-settings-search-item': '' };
    if (props.as === 'p') {
        return <p className={props.className} role={props.role} title={props.title} {...marker}>{props.children}</p>;
    }
    return <div className={props.className} role={props.role} title={props.title} {...marker}>{props.children}</div>;
}
