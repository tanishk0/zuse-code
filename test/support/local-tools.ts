// Only tests explicitly opt into real host tools in temporary workspaces.
import {
  type ToolDefinition, createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition,
  createBashToolDefinition, createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition,
} from "@earendil-works/pi-coding-agent";

export function localTools(cwd: string) {
  return { toolWorkspace: cwd, environmentDescription: "", tools: [
    createReadToolDefinition(cwd), createWriteToolDefinition(cwd), createEditToolDefinition(cwd),
    createBashToolDefinition(cwd), createGrepToolDefinition(cwd), createFindToolDefinition(cwd), createLsToolDefinition(cwd),
  ] as ToolDefinition[] };
}
