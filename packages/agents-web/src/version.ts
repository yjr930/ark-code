declare const __ARKCODE_WEB_VERSION__: string;
declare const __ARKCODE_WEB_SERVICE_API__: number[];

/** Version of this web bundle, injected at build time from packages/agents-web/package.json. */
export const WEB_VERSION: string = __ARKCODE_WEB_VERSION__;

/** serviceApi versions this web bundle supports, injected at build time by vite.config.ts. */
export const WEB_SERVICE_API: readonly number[] = __ARKCODE_WEB_SERVICE_API__;

export function supportsServiceApi(serviceApi: number | null | undefined): boolean {
  return typeof serviceApi === "number" && WEB_SERVICE_API.includes(serviceApi);
}

export function formatServiceApiRange(values: readonly number[]): string {
  return values.length ? `[${values.join(", ")}]` : "[none]";
}
