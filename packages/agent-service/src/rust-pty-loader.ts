import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { IPty } from "node-pty";
import type { resolveTerminalShell } from "./terminal-shells.js";

// The service is ESM. Both the source IDE package and the standalone adapter
// shipped in the service archive are CommonJS, outside this project's rootDir.
export type TerminalProcess = Pick<IPty, "onData" | "onExit" | "resize" | "kill"> & {
  readonly pid?: number;
  write(data: string): void;
};
type Launch = ReturnType<typeof resolveTerminalShell> & { cwd: string; cols: number; rows: number };
type Spawn = (directory: string, launch: Launch, fallback: () => IPty, log: (message: string) => void) => TerminalProcess;

export function spawnServicePty(launch: Launch, fallback: () => IPty, log: (message: string) => void): TerminalProcess {
  if (process.env.ARKCODE_RUST_PTY !== "1") return fallback();
  const source = process.env.ARKCODE_SOURCE_MODE === "1";
  const module = source ? "../../agents/lib/backend/terminal/rust-pty.js" : "../native/rust-pty.cjs";
  const directory = source ? "../../../rust/pty-host/target/release" : "../native";
  let spawn: Spawn | undefined;
  try {
    spawn = createRequire(import.meta.url)(fileURLToPath(new URL(module, import.meta.url))).spawnRustPty;
  } catch { /* An installation can omit the optional native package. */ }
  if (typeof spawn !== "function") {
    log("Rust PTY adapter unavailable; using node-pty.");
    return fallback();
  }
  // Only module loading can be retried here. The adapter owns launch failures.
  return spawn(fileURLToPath(new URL(directory, import.meta.url)), launch, fallback, log);
}
