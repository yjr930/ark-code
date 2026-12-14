import { loadApprovalSettings, normalizeApprovalSettings, type ApprovalSettings, type WorkspaceDefinition } from "./config.js";
import { normalizeDeleteCommandDenyMessage, parseDeleteCommandApprovalMode } from "./tool-approvals.js";
import { awaitWorkspaceSettingsFileWrites, isWorkspaceSettingsRecord, readWorkspaceSettingsFile, updateWorkspaceSettingsFile, writeWorkspaceSettingsFile } from "./workspace-settings-file.js";

export interface ApprovalSettingsView {
  global: ApprovalSettings;
  override: ApprovalSettings | null;
  effective: ApprovalSettings;
}

/** A missing or null approvals object means the workspace inherits the global setting. */
export async function loadWorkspaceApprovalSettings(workspace: WorkspaceDefinition): Promise<ApprovalSettings | undefined> {
  await awaitWorkspaceSettingsFileWrites(workspace);
  const file = await readWorkspaceSettingsFile(workspace);
  if (!file || !Object.hasOwn(file, "approvals") || file.approvals === null) return undefined;
  return normalizeApprovalSettings(file.approvals);
}

export async function loadEffectiveApprovalSettings(workspace: WorkspaceDefinition): Promise<ApprovalSettings> {
  const global = await loadApprovalSettings();
  const override = await loadWorkspaceApprovalSettings(workspace).catch(() => undefined);
  return override ?? global;
}

export async function getApprovalSettingsView(workspace: WorkspaceDefinition): Promise<ApprovalSettingsView> {
  const global = await loadApprovalSettings();
  const override = await loadWorkspaceApprovalSettings(workspace) ?? null;
  return { global, override, effective: override ?? global };
}

export async function saveWorkspaceApprovalSettings(workspace: WorkspaceDefinition, input: unknown): Promise<ApprovalSettingsView> {
  if (!isWorkspaceSettingsRecord(input)) throw Object.assign(new Error("Invalid workspace approval settings"), { statusCode: 400 });
  if (typeof input.useGlobal !== "boolean") throw Object.assign(new Error("useGlobal must be a boolean"), { statusCode: 400 });
  let override: ApprovalSettings | undefined;
  if (!input.useGlobal) {
    const mode = parseDeleteCommandApprovalMode(input.deleteCommands);
    if (!mode) throw Object.assign(new Error("deleteCommands must be on, off, or deny"), { statusCode: 400 });
    if (typeof input.deleteCommandsDenyMessage !== "string") throw Object.assign(new Error("deleteCommandsDenyMessage must be a string"), { statusCode: 400 });
    const message = normalizeDeleteCommandDenyMessage(input.deleteCommandsDenyMessage);
    if (!message) throw Object.assign(new Error("deleteCommandsDenyMessage must not be empty"), { statusCode: 400 });
    override = { deleteCommands: mode, deleteCommandsDenyMessage: message };
  }
  await updateWorkspaceSettingsFile(workspace, async (file) => {
    if (input.useGlobal) {
      if (!Object.hasOwn(file, "approvals")) return;
      delete file.approvals;
    } else {
      file.version = typeof file.version === "number" ? file.version : 1;
      file.approvals = override;
    }
    await writeWorkspaceSettingsFile(workspace, file);
  });
  return getApprovalSettingsView(workspace);
}
