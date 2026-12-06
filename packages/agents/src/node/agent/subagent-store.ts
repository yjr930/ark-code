import { readFile, readdir } from 'node:fs/promises';
import { isSubagentActive, type SubagentRun, type SubagentSessionState } from '../../common/subagent-types';
import type { AgentPaths } from './paths';
import { writeFileAtomic } from './paths';

interface TaskSource {
    run: SubagentRun;
    task: SubagentRun['tasks'][number];
}

/** Delegation records under `<workspace>/.arkcode/agents/subagent-runs`. */
export class SubagentStore {
    private readonly loaded = new Map<string, Promise<Map<string, SubagentRun>>>();
    private readonly records = new Map<string, Map<string, SubagentRun>>();
    private readonly writes = new Map<string, Promise<void>>();

    constructor(private readonly paths: AgentPaths) {}

    async load(): Promise<Map<string, SubagentRun>> {
        const key = this.paths.workspacePath;
        let loading = this.loaded.get(key);
        if (!loading) {
            loading = this.loadWorkspace();
            this.loaded.set(key, loading);
            loading.catch(() => {
                this.loaded.delete(key);
            });
        }
        return loading;
    }

    private async loadWorkspace(): Promise<Map<string, SubagentRun>> {
        await this.paths.ensure();
        const directory = this.paths.subagentRunsDir;
        const records = new Map<string, SubagentRun>();
        this.records.set(this.paths.workspacePath, records);
        for (const name of await readdir(directory)) {
            if (!/^[0-9a-f-]{36}\.json$/.test(name)) {
                continue;
            }
            const run = JSON.parse(await readFile(this.paths.subagentRunFile(runIdOf(name)), 'utf8')) as SubagentRun;
            if (run.version !== 1 || `${run.id}.json` !== name || !Array.isArray(run.tasks)) {
                throw new Error(`Invalid subagent record: ${name}`);
            }
            records.set(run.id, run);
            let changed = false;
            for (const task of run.tasks) {
                if (!isSubagentActive(task.state)) {
                    continue;
                }
                task.state = 'interrupted';
                task.finishedAt = new Date().toISOString();
                task.updatedAt = task.finishedAt;
                task.error = 'The runtime stopped before the delegated task finished. Delegate a new task to continue.';
                task.currentTool = undefined;
                changed = true;
            }
            if (changed) {
                await this.save(run);
            }
        }
        return records;
    }

    async save(run: SubagentRun): Promise<void> {
        const records = this.records.get(this.paths.workspacePath);
        if (!records) {
            throw new Error('Subagent store is not loaded');
        }
        records.set(run.id, run);
        run.revision += 1;
        const target = this.paths.subagentRunFile(run.id);
        const content = `${JSON.stringify(run, null, 2)}\n`;
        const previous = this.writes.get(target) ?? Promise.resolve();
        const operation = previous
            .catch(() => undefined)
            .then(() => writeFileAtomic(target, content));
        this.writes.set(target, operation);
        try {
            await operation;
        } finally {
            if (this.writes.get(target) === operation) {
                this.writes.delete(target);
            }
        }
    }

    state(sessionId: string): SubagentSessionState {
        const records = [...(this.records.get(this.paths.workspacePath)?.values() ?? [])];
        const source = this.findTask(sessionId);
        const run = source?.task.deleted ? undefined : source?.run;
        const task = run ? source?.task : undefined;
        return {
            runs: records.filter((record) => record.parentSessionId === sessionId).sort((left, right) => left.createdAt.localeCompare(right.createdAt)),
            ...(run
                ? {
                      parentRuns: records
                          .filter((record) => record.parentSessionId === run.parentSessionId)
                          .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
                  }
                : {}),
            ...(run && task
                ? {
                      origin: {
                          runId: run.id,
                          parentSessionId: run.parentSessionId,
                          parentLink: run.parentLink,
                          parentLeafEntryId: run.parentLeafEntryId,
                          parentDeleted: run.parentDeleted,
                          title: task.title,
                          state: task.state
                      }
                  }
                : {}),
            managed: Boolean(task && isSubagentActive(task.state))
        };
    }

    findTask(sessionId: string): TaskSource | undefined {
        const records = [...(this.records.get(this.paths.workspacePath)?.values() ?? [])].sort((left, right) =>
            right.createdAt.localeCompare(left.createdAt)
        );
        for (const run of records) {
            const task = run.tasks.find((item) => item.sessionId === sessionId);
            if (task) {
                return { run, task };
            }
        }
        return undefined;
    }
}

function runIdOf(fileName: string): string {
    return fileName.slice(0, -'.json'.length);
}
