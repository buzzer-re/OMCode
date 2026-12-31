// OMCode settings and the omc spawn configuration they imply.
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { McpServerStdio } from "./acp/types";
import type { OmcodeMcpServer } from "./pair/mcpServer";
import { resolveOmc } from "./omc/launcher";
import type { SpawnConfig } from "./session/omcClient";
import type { PairLevel } from "./shared/protocol";

export function settings(folder?: string) {
  const c = vscode.workspace.getConfiguration("omcode", folder ? vscode.Uri.file(folder) : undefined);
  const level = c.get<string>("pairProgramming.level", "off");
  return {
    omcPath: resolveOmc(c.get<string>("omcPath", "omc") || "omc"),
    extraArgs: c.get<string[]>("extraArgs", []) ?? [],
    agentDir: c.get<string>("agentDir", "") || undefined,
    autoContinue: c.get<boolean>("autoContinue", true),
    followAgent: c.get<boolean>("followAgent", true),
    editorContext: c.get<boolean>("editorContext", true),
    confirmShellCommands: c.get<boolean>("confirmShellCommands", false),
    pairLevel: (["off", "simple", "medium", "high"].includes(level) ? level : "off") as PairLevel,
    trace: c.get<boolean>("trace", false),
    typingSpeed: Math.max(0, c.get<number>("pairProgramming.typingSpeed", 4)),
    dimFile: c.get<boolean>("pairProgramming.dimFile", true),
  };
}

/** Builtins kept at level High, plus the propose tool pinned as a native tool (`--tools` keeps named tools top-level). */
export const HIGH_TOOLS = "read,bash,edit,ask,glob,grep,find,wait,todo,web_search,write,mcp__omcode_propose,mcp__omcode_goal";

/** Pair Programming closes the write paths that bypass the editor bridge (subagents, ast_edit, LSP code actions,
 *  eval, debug). Bash stays: it always asks first, and plan mode's `propose` is a bash tool command. */
export const PAIR_OVERLAY = `# Written by OMCode for Pair Programming; regenerated on every omc start.
tools:
  approval:
    eval: deny
    task: deny
    ast_edit: deny
    lsp: deny
    debug: deny
astEdit:
  enabled: false
task:
  maxRecursionDepth: 0
debug:
  enabled: false
`;

export async function buildSpawnConfig(
  ctx: vscode.ExtensionContext,
  folder: string,
  mcpServer: () => Promise<OmcodeMcpServer>,
): Promise<SpawnConfig> {
  const s = settings(folder);
  let overlayPath: string | undefined;
  if (s.pairLevel !== "off") {
    const dir = ctx.globalStorageUri.fsPath;
    fs.mkdirSync(dir, { recursive: true });
    overlayPath = path.join(dir, "pair-overlay.yml");
    fs.writeFileSync(overlayPath, PAIR_OVERLAY);
  }
  // OMCode's MCP server is always attached: it serves the goal tool, and `propose` at level High
  const server = await mcpServer();
  const mcpServers: McpServerStdio[] = [
    {
      name: "omcode",
      command: process.execPath,
      args: [ctx.asAbsolutePath(path.join("out", "src", "pair", "relay.js"))],
      env: [
        { name: "ELECTRON_RUN_AS_NODE", value: "1" },
        { name: "OMCODE_PAIR_SOCKET", value: server.socketPath },
        { name: "OMCODE_PAIR_TOKEN", value: server.token },
      ],
    },
  ];
  // High: pin the OMCode tools as native tools (MCP tools are otherwise mounted as bash commands) and keep only the
  // builtins whose writes go through the editor bridge. Before the user's extraArgs, so a user --tools wins.
  const extraArgs = s.pairLevel === "high" ? ["--tools", HIGH_TOOLS, ...s.extraArgs] : s.extraArgs;
  return { omcPath: s.omcPath, extraArgs, agentDir: s.agentDir, overlayPath, mcpServers };
}

/** The spawn-relevant part of the pair level: changes here need an omc restart. */
export function pairSpawnShape(level: PairLevel): string {
  // the MCP server is always on now; High still differs by its --tools pinning (and the propose tool)
  return level === "off" ? "off" : level === "high" ? "overlay+high" : "overlay";
}
