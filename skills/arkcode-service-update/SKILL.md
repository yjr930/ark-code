---
name: arkcode-service-update
description: >
  Update the Ark Code agent service from inside an Ark Code agent session. Use when the user
  asks to update Ark Code or the agent service, when an update is available, when a prepared
  update waits for a restart, or when an update failed. Covers checking the release feed,
  installing without a restart, restarting after the user confirms, cancelling, rolling back
  and recovering. Never ends the service process by pid.
---

# Ark Code service update

The agent service runs the session you are in. Restarting it ends every running session, including this one. An update is therefore always two steps.

1. Install: downloads, verifies and stages the release, then records a pending switch. The service keeps running and sessions keep working. Nothing restarts.
2. Restart: stops the old process and starts the new one from the pending switch. Run it only after the user agrees.

## Commands

Use the CLI form that matches the installation. `arkcode status --json` reports `installed`.

| Installation | Command prefix |
| --- | --- |
| `arkcode` is on PATH | `arkcode` |
| installed without a PATH entry | `node <install-prefix>/bin/arkcode.mjs` |
| source checkout | `node app/bin/arkcode.mjs` |

| Step | Command |
| --- | --- |
| Read the state | `arkcode status --json` |
| Check the feed | `arkcode update service --check --json` |
| Install a version | `arkcode update service --to <version> --no-restart --wait` |
| Install the newest compatible version | `arkcode update service --no-restart --wait` |
| Cancel a prepared update | `arkcode update service --cancel` |
| Apply the prepared update | `arkcode restart` |
| Roll back | `arkcode rollback service --no-restart --wait` then `arkcode restart` |

## Sequence

1. Run `arkcode status --json`.
   - `installed: false` means a source checkout. A component update is impossible there. Report the command `node <app>/bin/arkcode.mjs service restart` for the operator, then stop.
   - A non-null `pending` means an installed update waits for its restart. Skip to step 4.
2. Run `arkcode update service --check --json`. Report `current`, `candidate.version`, `candidate.size`, `compatible` and `reason`. When `candidate` is null, the installed version is the newest compatible one; stop here.
3. Run `arkcode update service --to <candidate.version> --no-restart --wait`. Report the final `status`, the `phase` and the log path. `status: ready` is the success state of this step.
4. Ask the user to confirm the restart. State that the restart ends every running session, including this conversation, and that the browser page reloads when the new version answers.
5. Run `arkcode restart`. This tool call is interrupted while the service restarts. The interruption is expected and is not a failure.
6. When the user reconnects, run `arkcode status --json` and report the version. When step 5 reported `rolled-back`, report the restored version and the log path.

## Rules

- Run an update only through these commands. Editing `components.json`, `run/arkcode.json`, `run/restart.json`, `run/jobs/*` or the release directories by hand leaves the registry and the running process out of step.
- Never end the service process yourself. `kill`, `pkill`, `killall`, `taskkill`, `Stop-Process` and container commands skip the pending transaction. `arkcode restart` hands the work to a detached process that outlives the service, checks health and restores the previous release when the new one fails.
- Never start a second service with `node dist/index.js`. `arkcode start` stays safe because it detects the recorded process.
- When the service runs under a service manager, run the install step and leave the restart to the manager. Report the command: `systemctl --user restart arkcode`, `launchctl kickstart -k gui/$(id -u)/<label>` or `docker restart <container>`.
- Run one update at a time. Jobs in `queued` or `running` are in progress. A job in `ready` must be restarted or cancelled before another install.
- Retry a failed install at most once. Report `phase`, `error` and `logPath` first.
- The Web UI Maintenance page runs the same two steps with a progress display. When the user prefers the page, point them there and stop.

## Failures

| Symptom | Action |
| --- | --- |
| `--check --json` exits non-zero | report `reason`; the release feed is unreachable |
| install job `failed` | read the job file and the log tail, report `phase`, `error`, `logPath`; do not retry blindly |
| `arkcode restart` gives no answer within 60 s | run `arkcode status --json`; a missing state file means the service needs `arkcode start` |
| job `rolled-back` | the previous release runs; report it and the log path |
| `pending` remains after a failed restart | run `arkcode restart` once; it completes or restores the transaction |

Job files live in `<install-prefix>/run/jobs/<jobId>.json`. Logs live in `<install-prefix>/logs/update-<jobId>.log`.
