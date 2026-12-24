import { api } from "./api";
import { workspaceImagePath } from "./markdown-image-paths";

export { MARKDOWN_IMAGE_MAX_SOURCE, workspaceImagePath } from "./markdown-image-paths";

/** Keep the authored source unless it points inside the Workspace. */
export function workspaceImageUrl(source: string, workspaceId: string, workspacePath: string, homePath?: string): string {
  const path = workspaceImagePath(source, workspacePath, homePath);
  return path ? api.fileImageUrl(workspaceId, path) : source;
}
