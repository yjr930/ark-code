import { homedir } from "node:os";

export function expandHomePath(value: string, home: string | undefined = homedir(), windows: boolean = process.platform === "win32"): string {
  if (!value || !home || value[0] !== "~") return value;
  const stripped = home.replace(windows ? /[\\/]+$/ : /\/+$/, "");
  const base = stripped || home;
  if (value === "~") return base;
  const next = value[1];
  if (next !== "/" && !(windows && next === "\\")) return value;
  const separator = windows ? "\\" : "/";
  let rest = value.slice(2);
  if (windows) rest = rest.replaceAll("/", "\\");
  // A root home has an empty trimmed prefix, so the join yields a single leading separator.
  return rest ? `${stripped}${separator}${rest}` : `${stripped}${separator}`;
}
