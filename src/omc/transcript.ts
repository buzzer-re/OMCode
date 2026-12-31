// Portable session transcripts: omc's /export-transcript and /import-transcript, which its ACP server does not offer.
// Same format and rules as ohmyc src/session/transcript.c (version 1), so files travel both ways between OMCode and the
// TUI. One JSONL file:
//   {"type":"omc-transcript","version":1, omcVersion, exportedAt, home, agentDir, sessionDir, sessionFile, cwd}
//   the session header, then every entry, images inline
//   {"type":"omc-transcript-file","path":"artifacts/<rel>"|"local/<rel>","encoding":"utf8"|"base64","data"}
// Importing writes a new session and points the source machine's folders at this one's, except inside payloads a
// provider signed or encrypted, which have to come back byte for byte.
import { isUtf8 } from "node:buffer";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentDir, bucketFor } from "./sessionFiles";

const VERSION = 1;
const FILE_TYPE = "omc-transcript-file";
const BLOB_RE = /^blob:sha256:([0-9a-f]{64})$/;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

export interface TranscriptStats {
  entries: number;
  files: number;
  /** additional workspace folders of the source that do not exist here (import) */
  droppedDirs: number;
}

const isObject = (v: Json | undefined): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: Json | undefined): string | undefined => (typeof v === "string" ? v : undefined);
/** where a session keeps its artifacts and local:// files */
const artifactsDir = (sessionFile: string): string => sessionFile.replace(/\.jsonl$/, "");

function parseObject(line: string): JsonObject | undefined {
  try {
    const v = JSON.parse(line) as Json;
    return isObject(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Command arguments split at blanks, with quotes around an argument or after `=`. */
export function splitArgs(s: string): string[] {
  return [...s.matchAll(/(?:[^\s"'=]*=)?(?:"([^"]*)"|'([^']*)')(?=\s|$)|\S+/g)].map((m) => {
    const quoted = m[1] ?? m[2];
    return quoted === undefined ? m[0] : m[0].slice(0, m[0].length - quoted.length - 2) + quoted;
  });
}

// ---- export --------------------------------------------------------------------------------------------------

/** Puts the images omc keeps in its blob store back into an entry. Returns whether there were any. */
function inlineImages(v: Json, key: string, blobs: string): boolean {
  let changed = false;
  if (Array.isArray(v)) {
    for (const x of v) {
      const image =
        isObject(x) &&
        typeof x.data === "string" &&
        ((key === "content" && x.type === "image") || (key === "images" && (x.type === "image" || /^image\//i.test(str(x.mimeType) ?? ""))));
      if (!image) {
        if (inlineImages(x, key, blobs)) changed = true;
        continue;
      }
      const hash = BLOB_RE.exec(x.data as string)?.[1];
      const file = hash && path.join(blobs, hash);
      if (!file || !fs.existsSync(file)) continue; // a missing blob keeps its reference, as in omc
      x.data = fs.readFileSync(file).toString("base64");
      changed = true;
    }
  } else if (isObject(v)) {
    for (const k of Object.keys(v)) if (inlineImages(v[k], k, blobs)) changed = true;
  }
  return changed;
}

/** Writes the session at `sessionFile` to `out`, whole: every branch, its images, artifacts and local:// files. */
export function exportTranscript(sessionFile: string, out: string, omcVersion: string, env: NodeJS.ProcessEnv = process.env): TranscriptStats {
  const stats: TranscriptStats = { entries: 0, files: 0, droppedDirs: 0 };
  const agent = agentDir(env);
  const blobs = env.OMC_BLOBS_DIR || path.join(agent, "blobs");
  const dir = path.dirname(sessionFile);
  let header: JsonObject | undefined;
  let title: string | undefined;
  let titleSource: string | undefined;
  const entries: string[] = [];
  for (const line of fs.readFileSync(sessionFile, "utf8").split("\n")) {
    const j = line.trim() ? parseObject(line) : undefined;
    if (!j) continue;
    if (!header) {
      if (j.type === "title") {
        title = str(j.title);
        titleSource = str(j.source);
      } else if (j.type === "session") header = j;
      continue;
    }
    if (j.type === "title_change") title = str(j.title);
    // an entry without images goes out as omc wrote it
    entries.push(inlineImages(j, "", blobs) ? JSON.stringify(j) : line);
  }
  if (!header) throw new Error(`${sessionFile} is not a session file`);
  if (!entries.length) throw new Error("Nothing to export yet: the session has no messages.");
  if (title) {
    header.title = title;
    if (titleSource) header.titleSource = titleSource;
  }

  const tmp = `${out}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  let done = false;
  try {
    const put = (line: string) => fs.writeSync(fd, `${line}\n`);
    put(
      JSON.stringify({
        type: "omc-transcript",
        version: VERSION,
        omcVersion,
        exportedAt: new Date().toISOString(),
        home: env.HOME || os.homedir(),
        agentDir: agent,
        sessionDir: dir,
        sessionFile,
        cwd: header.cwd,
      }),
    );
    put(JSON.stringify(header));
    for (const e of entries) put(e);
    stats.entries = entries.length;
    const addFiles = (from: string, rel: string) => {
      if (!fs.existsSync(from)) return;
      for (const d of fs.readdirSync(from, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        // neither: a link, which is never followed out of the session's own files
        if (d.isDirectory()) addFiles(path.join(from, d.name), `${rel}/${d.name}`);
        else if (d.isFile()) {
          const data = fs.readFileSync(path.join(from, d.name));
          const text = isUtf8(data) && !data.includes(0);
          put(JSON.stringify({ type: FILE_TYPE, path: `${rel}/${d.name}`, encoding: text ? "utf8" : "base64", data: data.toString(text ? "utf8" : "base64") }));
          stats.files++;
        }
      }
    };
    addFiles(artifactsDir(sessionFile), "artifacts");
    addFiles(path.join(dir, String(header.id), "local"), "local"); // where older sessions kept local://
    done = true;
  } finally {
    fs.closeSync(fd);
    if (!done) fs.rmSync(tmp, { force: true });
  }
  fs.renameSync(tmp, out);
  return stats;
}

// ---- import --------------------------------------------------------------------------------------------------

type Rewrite = (s: string) => string;

/** Replaces each folder where it appears as a whole path prefix; the longest wins, then the first. */
export function pathRewriter(maps: [from: string, to: string][]): Rewrite {
  const to = new Map<string, string>();
  for (const [from, now] of maps) {
    if (!from || from === now || /^(?:[\\/]|[a-z]:[\\/]?)$/i.test(from)) continue;
    // a Windows source also wrote its paths with forward slashes
    for (const f of [from, from.replace(/\\/g, "/")]) if (!to.has(f)) to.set(f, now);
  }
  if (!to.size) return (s) => s;
  const folders = [...to.keys()].sort((a, b) => b.length - a.length).map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  // a match is neither preceded nor followed by a file name character; a sentence's closing "." ends it too
  const name = "A-Za-z0-9._\\-\\u0080-\\uffff";
  const re = new RegExp(`(?<![${name}])(?:${folders.join("|")})(?=$|[^${name}]|\\.(?:$|[^${name}]))`, "g");
  return (s) => s.replace(re, (m) => to.get(m)!);
}

const KEEP_KEY_RE = /ignature|ncrypt|^redacted|^(?:reasoning_details|id|parentId)$/;

function rewriteJson(v: Json, rewrite: Rewrite): Json {
  if (typeof v === "string") return rewrite(v);
  if (Array.isArray(v)) return v.map((x) => rewriteJson(x, rewrite));
  if (!isObject(v) || v.type === "thinking" || v.type === "redactedThinking" || v.type === "image") return v;
  const signed = typeof v.signature === "string"; // its content is what was signed
  for (const k of Object.keys(v)) if (!KEEP_KEY_RE.test(k) && !(signed && k === "content")) v[k] = rewriteJson(v[k], rewrite);
  return v;
}

/** The parts of a carried file's path under `artifacts/` or `local/`, or undefined when it could leave the session. */
function filePath(p: string | undefined): string[] | undefined {
  const m = /^(artifacts|local)\/(.+)$/s.exec(p ?? "");
  if (!m || /[\\:\0]/.test(m[2])) return undefined;
  const parts = m[2].split("/");
  if (parts.some((x) => x === "" || x === "." || x === "..")) return undefined;
  return m[1] === "local" ? ["local", ...parts] : parts;
}

function uuidV7(now: number): string {
  const b = crypto.randomBytes(16);
  b.writeUIntBE(now, 0, 6);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  return b.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

/** Writes the transcript at `file` as a new session of `cwd`; `maps` are extra "OLD=NEW" folders. */
export function importTranscript(file: string, cwd: string, maps: string[] = [], env: NodeJS.ProcessEnv = process.env): TranscriptStats & { sessionId: string } {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const records: JsonObject[] = [];
  const entries: JsonObject[] = [];
  const files: JsonObject[] = [];
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    const j = parseObject(line);
    if (records.length === 0) {
      if (j?.type !== "omc-transcript") throw new Error(`${file} is not an omc transcript`);
      if (Number(j.version) > VERSION) throw new Error(`${file} needs a newer OMCode (transcript version ${Number(j.version)})`);
      records.push(j);
    } else if (!j) throw new Error(`${file}: line ${i + 1} is not a JSON object`);
    else if (records.length === 1) {
      if (j.type !== "session") throw new Error(`${file} has no session header`);
      records.push(j);
    } else (j.type === FILE_TYPE ? files : entries).push(j);
  }
  if (!records.length) throw new Error(`${file} is empty`);
  if (!entries.length) throw new Error(`${file} holds no conversation`);
  const [meta, header] = records;

  const now = Date.now();
  const sessionId = uuidV7(now);
  const agent = agentDir(env);
  const dir = path.join(agent, "sessions", bucketFor(cwd, os.homedir(), env.TMPDIR || "/tmp"));
  const sessionFile = path.join(dir, `${new Date(now).toISOString().replace(/[:.]/g, "-")}_${sessionId}.jsonl`);
  const artifacts = artifactsDir(sessionFile);

  const folders: [string, string][] = maps.map((m) => {
    const eq = m.indexOf("=");
    if (eq < 1 || eq === m.length - 1) throw new Error(`--map takes OLD=NEW, got "${m}"`);
    return [m.slice(0, eq), path.resolve(cwd, m.slice(eq + 1))];
  });
  const oldDir = str(meta.sessionDir);
  const add = (from: Json | undefined, to: string) => typeof from === "string" && folders.push([from, to]);
  add(str(meta.sessionFile)?.replace(/\.jsonl$/, ""), artifacts);
  if (oldDir) add(`${oldDir}/${String(header.id)}/local`, path.join(artifacts, "local"));
  add(oldDir, dir);
  add(meta.agentDir, agent);
  add(meta.cwd, cwd);
  add(meta.home, env.HOME || os.homedir());
  const rewrite = pathRewriter(folders);

  const stats = { entries: entries.length, files: files.length, droppedDirs: 0, sessionId };
  // sessions of the other machine
  delete header.parentSession;
  delete header.branchOf;
  rewriteJson(header, rewrite);
  header.id = sessionId;
  header.cwd = cwd;
  if (Array.isArray(header.additionalDirectories)) {
    const all = header.additionalDirectories;
    const here = all.filter((d) => typeof d === "string" && fs.statSync(d, { throwIfNoEntry: false })?.isDirectory());
    stats.droppedDirs = all.length - here.length;
    if (here.length) header.additionalDirectories = here;
    else delete header.additionalDirectories;
  }

  const carried = files.map((f) => {
    const parts = filePath(str(f.path));
    if (!parts || typeof f.data !== "string" || (f.encoding !== "utf8" && f.encoding !== "base64")) throw new Error(`invalid file record "${str(f.path) ?? ""}"`);
    return { dest: path.join(artifacts, ...parts), data: f.encoding === "utf8" ? Buffer.from(rewrite(f.data)) : Buffer.from(f.data, "base64") };
  });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    for (const { dest, data } of carried) {
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      fs.writeFileSync(dest, data, { mode: 0o600 });
    }
    // the session appears last, complete
    const tmp = `${sessionFile}.tmp`;
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      for (const r of [header, ...entries.map((e) => rewriteJson(e, rewrite))]) fs.writeSync(fd, `${JSON.stringify(r)}\n`);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, sessionFile);
  } catch (e) {
    fs.rmSync(artifacts, { recursive: true, force: true });
    fs.rmSync(`${sessionFile}.tmp`, { force: true });
    throw e;
  }
  return stats;
}
