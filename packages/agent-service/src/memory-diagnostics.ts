import type { FastifyInstance } from "fastify";
import type { AgentService } from "./agents.js";
import { sessionListCacheStats } from "./session-list.js";
import type { TerminalService } from "./terminal.js";

interface MemoryDiagnosticsOptions {
  agents: Pick<AgentService, "memoryStats">;
  terminals: Pick<TerminalService, "memoryStats">;
  sseSubscribers: { readonly size: number };
}

export function registerMemoryDiagnostics(app: FastifyInstance, { agents, terminals, sseSubscribers }: MemoryDiagnosticsOptions): void {
  app.get("/api/diagnostics/memory", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    return {
      process: process.memoryUsage(),
      ...agents.memoryStats(),
      terminals: terminals.memoryStats(),
      sessionList: sessionListCacheStats(),
      sseSubscribers: sseSubscribers.size,
    };
  });
}
