// Where omc keeps sessions on disk (ohmyc src/session/session.c:75-144, src/core/fs.c:539-549).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function agentDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.OMC_CODING_AGENT_DIR || env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".omc", "agent");
}

function realpathOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

const sep = (s: string) => s.replace(/[/\\:]/g, "-");

/** Session bucket directory name for a working directory, as omc's session_dir_for_cwd computes it. */
export function bucketFor(cwd: string, home: string = os.homedir(), tmp: string = process.env.TMPDIR || "/tmp"): string {
  const real = realpathOr(cwd);
  const h = realpathOr(home);
  const t = realpathOr(tmp);
  const under = (base: string) => real === base || real.startsWith(base.endsWith("/") ? base : base + "/");
  if (under(t)) {
    const rel = real === t ? "" : real.slice(t.length + (t.endsWith("/") ? 0 : 1));
    return rel ? `-tmp-${sep(rel)}` : "-tmp";
  }
  if (under(h)) {
    const rel = real === h ? "" : real.slice(h.length + (h.endsWith("/") ? 0 : 1));
    return `-${sep(rel)}`;
  }
  return `--${sep(real.replace(/^\/+/, ""))}--`;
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
