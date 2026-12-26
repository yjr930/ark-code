export const LIGHT_REMOTE_CHANNEL = 'arkcode:light-remote';

export function isSshAlias(value: unknown): value is string {
    return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
}

declare global {
    interface Window {
        readonly arkLightRemote?: { open(alias: string): Promise<boolean> };
    }
}
