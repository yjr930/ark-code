import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentsFrame } from '../common/agents-api';
import {
    createServer,
    DEFAULT_SESSION_TTL_MS,
    saveAuthCredentials,
    serverHomeLayout,
    type AgentGateway,
    type ResolvedServerConfig,
    type RuntimePort
} from '../server/index';
import type { AgentRuntime } from './agent/index';

export interface WebGateway {
    readonly url: string;
    broadcast(frame: AgentsFrame): void;
    close(): Promise<void>;
}

/**
 * Starts the Web gateway inside the host process when ARKCODE_WEB_PORT is set.
 * The gateway shares the running runtime: WebSocket commands call the same
 * methods as the desktop RPC bridge, and frames are broadcast to Web clients.
 */
export async function startWebGateway(runtime: AgentRuntime, home: string, workspace: string): Promise<WebGateway | undefined> {
    const portText = process.env.ARKCODE_WEB_PORT?.trim();
    if (!portText) {
        return undefined;
    }
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid ARKCODE_WEB_PORT: ${portText}`);
    }

    const serverHome = join(home, 'server');
    const layout = serverHomeLayout(serverHome);
    const username = process.env.ARKCODE_WEB_USERNAME?.trim() || 'admin';
    const password = process.env.ARKCODE_WEB_PASSWORD;
    if (password && !existsSync(layout.authFile)) {
        await saveAuthCredentials(serverHome, username, password);
    }

    const config: ResolvedServerConfig = {
        version: 1,
        home: serverHome,
        configFile: layout.configFile,
        configFileExists: false,
        listen: {
            host: process.env.ARKCODE_WEB_HOST?.trim() || '127.0.0.1',
            port
        },
        tls: {
            enabled: false,
            keyPath: layout.tlsKeyFile,
            certPath: layout.tlsCertFile
        },
        auth: { username },
        workspaces: [{ id: 'workspace', name: 'workspace', path: workspace }],
        web: { root: process.env.ARKCODE_WEB_ROOT?.trim() || resolve(dirname(fileURLToPath(import.meta.url)), 'agents-web') },
        sessionTtlMs: DEFAULT_SESSION_TTL_MS
    };

    const listeners = new Set<(frame: AgentsFrame) => void>();
    const runtimePort: RuntimePort = {
        call: async (method, params) => {
            const implementation = (runtime as unknown as Record<string, unknown>)[method];
            if (typeof implementation !== 'function') {
                throw new Error(`Unknown method: ${method}`);
            }
            const args = Array.isArray(params) ? params : [];
            return implementation.apply(runtime, args);
        },
        subscribe: listener => {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        }
    };

    const gateway: AgentGateway = await createServer({ config, runtime: runtimePort, logger: false });
    const listening = await gateway.listen();
    console.info(`[agents-web] listening ${listening.url} (${existsSync(layout.authFile) ? 'password configured' : 'no password'})`);

    return {
        url: listening.url,
        broadcast: frame => {
            for (const listener of listeners) {
                try {
                    listener(frame);
                } catch {
                    // A broken WebSocket is removed by its own close handler.
                }
            }
        },
        close: () => gateway.close()
    };
}
