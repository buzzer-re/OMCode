// Spawning omc in ACP mode.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn, type ChildProcess } from "node:child_process";

export interface SpawnOptions {
  omcPath: string;
  cwd: string;
  extraArgs: string[];
  configOverlay?: string;
  agentDir?: string;
}

/** Environment every omc child gets (ACP and the TUI hand-off). */
export function omcEnv(agentDir?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OMC_NO_UPDATE_CHECK: "1",
    // MCP servers still connecting after omc's 250 ms startup window never register their tools in ACP;
    // wait for all of them. A pair-programming proposal can wait on a human for longer than the default
    // 10-minute tools/call deadline; 0 disables it for stdio servers (ohmyc src/mcp/mcp.c:796, 1631-1727).
    OMC_MCP_STARTUP_TIMEOUT_MS: "0",
    OMP_MCP_STARTUP_TIMEOUT_MS: "0",
    OMC_MCP_TIMEOUT_MS: "0",
    OMP_MCP_TIMEOUT_MS: "0",
  };
  // VS Code's own variables must not leak into omc (it would treat them as its terminal host)
  delete env.ELECTRON_RUN_AS_NODE;
  if (agentDir) env.OMC_CODING_AGENT_DIR = agentDir;
  return env;
}

export function spawnOmc(o: SpawnOptions): ChildProcess {
  const args = ["acp", ...(o.configOverlay ? ["--config", o.configOverlay] : []), ...o.extraArgs];
  return spawn(o.omcPath, args, { cwd: o.cwd, env: omcEnv(o.agentDir), stdio: ["pipe", "pipe", "pipe"] });
}

/** `omc --version` → "19.9.0", or undefined when it cannot be run or parsed. */
export function omcVersion(omcPath: string): Promise<string | undefined> {
  const { promise, resolve } = Promise.withResolvers<string | undefined>();
  execFile(omcPath, ["--version"], { timeout: 10_000, env: omcEnv() }, (err, stdout) => {
    if (err) resolve(undefined);
    else resolve(/omc\/(\d+\.\d+\.\d+)/.exec(stdout)?.[1]);
  });
  return promise;
}

export function versionLess(a: string, b: string): boolean {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0);
  return false;
}

/** The omc release OMCode is tested against and installs (install.ts); install.sh pins the same one. */
export const MIN_OMC_VERSION = "19.9.0";

/** Where omc's own installer puts omc, and ours too. */
export function omcInstallPath(home: string = os.homedir()): string {
  if (process.platform !== "win32") return path.join(home, ".local", "bin", "omc");
  return path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Programs", "omc", "omc.exe");
}

/** The omc to run for the `omcode.omcPath` setting. The default `omc` falls back to where the installers put it: a
 *  VS Code started from the Dock or a launcher often has no such directory on its PATH. */
export function resolveOmc(setting: string, home: string = os.homedir()): string {
  if (setting !== "omc" || resolveOnPath(setting)) return setting;
  const installed = omcInstallPath(home);
  return fs.existsSync(installed) ? installed : setting;
}

/** Absolute path of a command as the spawn would find it (PATH lookup for bare names). */
export function resolveOnPath(cmd: string): string | undefined {
  if (path.isAbsolute(cmd) || cmd.includes(path.sep)) return path.resolve(cmd);
  const file = process.platform === "win32" && !path.extname(cmd) ? `${cmd}.exe` : cmd;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, file);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // not here
    }
  }
  return undefined;
}
