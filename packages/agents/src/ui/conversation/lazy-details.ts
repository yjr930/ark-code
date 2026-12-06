import * as React from 'react';

/**
 * Keeps a collapsed details subtree unmounted until the user opens it for the first time.
 * The content stays mounted after a later collapse so expansion state inside it survives.
 */
export function useHasOpened(open: boolean): boolean {
    const [opened, setOpened] = React.useState(open);
    React.useEffect(() => {
        if (open && !opened) setOpened(true);
    }, [open, opened]);
    return open || opened;
}
