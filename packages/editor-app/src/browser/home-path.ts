export function expandHomePath(value: string, homePath: string | undefined, isWindows: boolean): string {
    if (!value || !homePath || value[0] !== '~') {
        return value;
    }
    const stripped = homePath.replace(isWindows ? /[\\/]+$/ : /\/+$/, '');
    const base = stripped || homePath;
    if (value === '~') {
        return base;
    }
    const next = value[1];
    if (next !== '/' && !(isWindows && next === '\\')) {
        return value;
    }
    const separator = isWindows ? '\\' : '/';
    let rest = value.slice(2);
    if (isWindows) {
        rest = rest.replaceAll('/', '\\');
    }
    // A root home has an empty trimmed prefix, so the join yields a single leading separator.
    return rest ? stripped + separator + rest : stripped + separator;
}
