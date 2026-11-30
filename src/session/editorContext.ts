// Context attached to every message the user sends: the date/time and the file open in the editor. It travels as its
// own `<system-reminder>` text block (the convention omc's models know for injected context), recognizable by its
// first line so replayed sessions can hide it from the transcript (the user never typed it).
import * as path from "node:path";
import type * as vscode from "vscode";

const HEAD = "Editor context, attached automatically by OMCode (VS Code) to every user message; it may be unrelated to the request.";
/** Every attached context block, wherever omc's replay puts it inside the user's text. */
export const EDITOR_CONTEXT_RE = /\s*<system-reminder>\nEditor context, attached automatically by OMCode[\s\S]*?<\/system-reminder>\s*/g;

export interface OpenFile {
  /** workspace-relative when inside `cwd`, else absolute (or the URI for non-file schemes) */
  path: string;
  line: number;
  lines: number;
  selection?: [number, number];
  dirty: boolean;
  language: string;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** `Monday, 2026-11-30 11:20:05 -03:00 (America/Sao_Paulo)` in the machine's local time. */
export function formatNow(now: Date, timeZone: string): string {
  const off = -now.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const tz = `${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
  const day = now.toLocaleDateString("en-US", { weekday: "long" });
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  return `${day}, ${date} ${time} ${tz}${timeZone ? ` (${timeZone})` : ""}`;
}

export function formatEditorContext(now: Date, timeZone: string, file: OpenFile | undefined): string {
  let open = "none";
  if (file) {
    const sel = file.selection ? `, selected lines ${file.selection[0]}-${file.selection[1]}` : "";
    open = `${file.path} (${file.language}, cursor on line ${file.line} of ${file.lines}${sel}${file.dirty ? ", unsaved changes" : ""})`;
  }
  return ["<system-reminder>", HEAD, `Current date and time: ${formatNow(now, timeZone)}`, `File open in the user's editor: ${open}`, "</system-reminder>"].join("\n");
}

/** The editor the user is looking at: the active one, else the last text editor that was active. */
export function describeEditor(ed: vscode.TextEditor | undefined, cwd: string | undefined): OpenFile | undefined {
  if (!ed) return undefined;
  const doc = ed.document;
  let p = doc.uri.scheme === "file" ? doc.uri.fsPath : doc.uri.toString();
  if (doc.uri.scheme === "file" && cwd) {
    const rel = path.relative(cwd, p);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) p = rel;
  }
  const s = ed.selection;
  const endLine = s.end.character === 0 && s.end.line > s.start.line ? s.end.line : s.end.line + 1;
  return {
    path: p,
    line: s.active.line + 1,
    lines: doc.lineCount,
    selection: s.isEmpty ? undefined : [s.start.line + 1, endLine],
    dirty: doc.isDirty,
    language: doc.languageId,
  };
}

/**
 * Attached file/selection text as the model sees it. omc inlines a resource block's text bare, so the source
 * (`src/a.c:10-20`) and a code fence go around it; the fence is longer than any backtick run inside.
 */
export function wrapAttachment(label: string, text: string): string {
  const runs = text.match(/`{3,}/g) ?? [];
  const fence = "`".repeat(Math.max(3, ...runs.map((r) => r.length + 1)));
  const file = label.replace(/:\d+(-\d+)?$/, "");
  const lang = file.includes(".") ? file.slice(file.lastIndexOf(".") + 1) : "";
  const body = text.endsWith("\n") ? text : `${text}\n`;
  return `<attachment source="${label.replace(/"/g, "&quot;")}">\n${fence}${lang}\n${body}${fence}\n</attachment>`;
}
