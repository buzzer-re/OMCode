// Where omc keeps sessions on disk (ohmyc src/session/session.c:75-144, src/core/fs.c:539-549).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function agentDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.OMC_CODING_AGENT_DIR || env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".omc", "agent");
}

const win = process.platform === "win32";

/** omc's canonical form of a path: resolved, `\\?\` prefix dropped, `/` separators on Windows; undefined when it
 * cannot be resolved. */
function canonical(p: string): string | undefined {
  let r: string;
  try {
    r = fs.realpathSync(p);
  } catch {
    return undefined;
  }
  return win ? r.replace(/^\\\\\?\\(UNC\\)?/, (_m, unc) => (unc ? "\\\\" : "")).replace(/\\/g, "/") : r;
}

const sep = (s: string) => s.replace(/[/\\:]/g, "-");

/** The part of `p` under `root` ("" for root itself), or undefined; names compare without case on Windows. */
function relWithin(root: string, p: string): string | undefined {
  const r = root.replace(/(.)\/+$/, "$1");
  const head = p.slice(0, r.length);
  if (win ? head.toLowerCase() !== r.toLowerCase() : head !== r) return undefined;
  if (p.length === r.length) return "";
  return p[r.length] === "/" ? p.slice(r.length + 1) : undefined;
}

/** Session bucket directory name for a working directory, as omc's session_dir_for_cwd computes it. */
export function bucketFor(cwd: string, home: string = os.homedir(), tmp: string = process.env.TMPDIR || "/tmp"): string {
  const real = canonical(cwd) ?? (win ? path.resolve(cwd).replace(/\\/g, "/") : path.resolve(cwd));
  const t = canonical(tmp);
  const h = canonical(home);
  const inTmp = t === undefined ? undefined : relWithin(t, real);
  if (inTmp !== undefined) return inTmp ? `-tmp-${sep(inTmp)}` : "-tmp";
  const inHome = h === undefined ? undefined : relWithin(h, real);
  if (inHome !== undefined) return `-${sep(inHome)}`;
  return `--${sep(real.startsWith("/") ? real.slice(1) : real)}--`;
}

/** Absolute path of `<agentDir>/sessions/<bucket>/<ts>_<sessionId>.jsonl`, if it exists. */
export function sessionFileFor(sessionId: string, cwd: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const sessions = path.join(agentDir(env), "sessions");
  const suffix = `_${sessionId}.jsonl`;
  const find = (dir: string): string | undefined => {
    try {
      const hit = fs.readdirSync(dir).find((n) => n.endsWith(suffix));
      return hit ? path.join(dir, hit) : undefined;
    } catch {
      return undefined;
    }
  };
  const direct = find(path.join(sessions, bucketFor(cwd, os.homedir(), env.TMPDIR || "/tmp")));
  if (direct) return direct;
  let buckets: string[] = [];
  try {
    buckets = fs.readdirSync(sessions);
  } catch {
    return undefined;
  }
  for (const b of buckets) {
    const hit = find(path.join(sessions, b));
    if (hit) return hit;
  }
  return undefined;
}

/** Lists the session file `target` in `folder` too, as omc's /switch-folder does (session.c session_link_here): the file
 *  stays where it is and both folders' /resume show the one session. */
export function linkSession(target: string, id: string, fromCwd: string, folder: string, env: NodeJS.ProcessEnv = process.env): void {
  const dir = path.join(agentDir(env), "sessions", bucketFor(folder, os.homedir(), env.TMPDIR || "/tmp"));
  if (path.dirname(target) === dir) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${id}.link.json`);
  const link = { type: "omc-session-link", version: 1, id, target, fromCwd, linkedAt: new Date().toISOString() };
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(link, null, 2), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

/** The session's `local://` root. */
export function localRootFor(sessionFile: string): string {
  return path.join(sessionFile.replace(/\.jsonl$/, ""), "local");
}

/** Files under a directory, recursively, newest first. */
export function listFiles(dir: string): { path: string; mtimeMs: number }[] {
  const out: { path: string; mtimeMs: number }[] = [];
  const walk = (d: string) => {
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const n of names) {
      const p = path.join(d, n.name);
      if (n.isDirectory()) walk(p);
      else if (n.isFile()) out.push({ path: p, mtimeMs: fs.statSync(p).mtimeMs });
    }
  };
  walk(dir);
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** Newest plan file (`*plan.md`) under a local root. */
export function newestPlan(localRoot: string): string | undefined {
  return listFiles(localRoot).find((f) => path.basename(f.path).toLowerCase().endsWith("plan.md"))?.path;
}
