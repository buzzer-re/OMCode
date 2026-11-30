// Building blocks shared by the transcript cards.

import { type DiffRow } from "./diff.js";
import { btn, clickable, h, icon } from "./dom.js";
import { ansi, hasAnsi, highlight, highlightLines } from "./highlight.js";
import { getBool, getStr, hasUi, setUi, uk } from "./ui.js";
import { post } from "./vscode.js";

export interface Ctx {
  /** Re-render one transcript item (after a local UI state change). */
  rerender(key: string): void;
  /** Workspace-relative display form of a path. */
  rel(path: string): string;
}

/** Animated by `.spin::before` in chat.css. */
export function spinner(): HTMLElement {
  return h("span", "spin");
}

/** Leading icon of an activity row: the tool's icon, a spinner while it runs, a red cross when it failed. */
export function statusIcon(status: "pending" | "in_progress" | "completed" | "failed", name: string): HTMLElement {
  if (status === "in_progress") return h("span", "act-ic running", spinner());
  return h("span", `act-ic st-${status}`, icon(status === "failed" ? "close" : name));
}

export function fileLink(ctx: Ctx, path: string, line?: number, label?: string): HTMLElement {
  const text = label ?? ctx.rel(path) + (line !== undefined ? `:${line}` : "");
  const el = h("span", "file-link", text);
  el.title = path + (line !== undefined ? `:${line}` : "");
  return clickable(el, () => post(line !== undefined ? { type: "openFile", path, line } : { type: "openFile", path }));
}

function toggleRow(ctx: Ctx, itemKey: string, field: string, label: string, expanded: boolean): HTMLElement {
  const row = h("div", "more-row", label + " ");
  row.append(
    btn(expanded ? "Show less" : "Show all", "link-btn", () => {
      setUi(uk(itemKey, field), !expanded);
      ctx.rerender(itemKey);
    }),
  );
  return row;
}

/** Monospace text output collapsed to `max` lines (head, or tail when `tail`) with a Show all toggle; ANSI colors render. */
export function textBlock(ctx: Ctx, itemKey: string, field: string, text: string, max = 12, tail = false, cls = ""): HTMLElement {
  const wrap = h("div", `text-block ${cls}`.trim());
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n");
  const expanded = getBool(uk(itemKey, field));
  const hidden = lines.length - max;
  const out = (shown: string[]): HTMLElement => {
    const t = shown.join("\n");
    return h("pre", "out", hasAnsi(t) ? ansi(t) : t);
  };
  if (hidden <= 0 || expanded) {
    wrap.append(out(lines));
    if (hidden > 0) wrap.append(toggleRow(ctx, itemKey, field, "", true));
    return wrap;
  }
  if (tail) {
    wrap.append(toggleRow(ctx, itemKey, field, `… (${hidden} earlier lines)`, false));
    wrap.append(out(lines.slice(-max)));
  } else {
    wrap.append(out(lines.slice(0, max)));
    wrap.append(toggleRow(ctx, itemKey, field, `… (${hidden} more lines)`, false));
  }
  return wrap;
}

/** Numbered, syntax-colored code preview (write tool), `max` lines unless expanded. */
export function numberedBlock(ctx: Ctx, itemKey: string, field: string, lines: string[], max: number, lang = ""): HTMLElement {
  const wrap = h("div", "numbered");
  const expanded = getBool(uk(itemKey, field));
  const shown = expanded ? lines : lines.slice(0, max);
  const width = String(lines.length).length;
  const body = h("div", "rows");
  const colored = highlightLines(shown.map((l) => l.replace(/\r?\n$/, "")), lang);
  shown.forEach((l, i) => body.append(h("div", "row", h("span", "ln", String(i + 1).padStart(width)), h("span", "code", l.trim() ? colored[i] : " "))));
  wrap.append(body);
  if (lines.length > max) wrap.append(toggleRow(ctx, itemKey, field, expanded ? "" : `… (${lines.length - max} more lines)`, expanded));
  return wrap;
}

export type DiffEntry = DiffRow | { gap: number };

export function diffCounts(rows: DiffEntry[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const r of rows) {
    if ("gap" in r) continue;
    if (r.t === 1) added++;
    else if (r.t === -1) removed++;
  }
  return { added, removed };
}

/** One diff row; `lang` colors the code (each row on its own, so a comment spanning rows is not tracked). */
export function diffRowEl(r: DiffEntry, lang = ""): HTMLElement {
  if ("gap" in r) return h("div", "drow gap", h("span", "ln", ""), h("span", "sign", ""), h("span", "code", `⋯ ${r.gap} unchanged line${r.gap === 1 ? "" : "s"}`));
  const cls = r.t === 1 ? "add" : r.t === -1 ? "del" : "ctx";
  const sign = r.t === 1 ? "+" : r.t === -1 ? "-" : " ";
  const no = r.t === -1 ? r.a : r.b;
  return h("div", `drow ${cls}`, h("span", "ln", String(no)), h("span", "sign", sign), h("span", "code", r.text ? highlight(r.text, lang) : " "));
}

/** Diff rows limited to `limit` unless expanded. */
export function diffBlock(ctx: Ctx, itemKey: string, field: string, rows: DiffEntry[], limit = 40, lang = ""): HTMLElement {
  const wrap = h("div", "diff");
  const expanded = getBool(uk(itemKey, field));
  const shown = expanded ? rows : rows.slice(0, limit);
  const body = h("div", "rows");
  for (const r of shown) body.append(diffRowEl(r, lang));
  wrap.append(body);
  if (rows.length > limit) wrap.append(toggleRow(ctx, itemKey, field, expanded ? "" : `… (${rows.length - limit} more rows)`, expanded));
  return wrap;
}

export function thumbs(images: { data: string; mimeType: string; name?: string }[]): HTMLElement {
  const wrap = h("div", "thumbs");
  for (const im of images) {
    const img = h("img", "thumb");
    img.src = `data:${im.mimeType};base64,${im.data}`;
    img.alt = im.name ?? "image";
    img.title = (im.name ?? "image") + " (click to enlarge)";
    img.addEventListener("click", (ev) => {
      ev.stopPropagation();
      img.classList.toggle("big");
    });
    wrap.append(img);
  }
  return wrap;
}

function autoGrow(ta: HTMLTextAreaElement): void {
  ta.style.height = "auto";
  ta.style.height = `${Math.min(ta.scrollHeight + 2, 320)}px`;
  ta.style.overflowY = ta.scrollHeight + 2 > 320 ? "auto" : "hidden";
}

/** Textarea whose draft lives in UI state (survives re-renders); `data-ui` lets focus be restored. */
export function draftArea(key: string, init: string, placeholder: string, rows = 2): HTMLTextAreaElement {
  const ta = h("textarea", "draft");
  ta.rows = rows;
  ta.placeholder = placeholder;
  ta.value = hasUi(key) ? getStr(key) : init;
  ta.dataset.ui = key;
  ta.addEventListener("input", () => {
    setUi(key, ta.value);
    autoGrow(ta);
  });
  requestAnimationFrame(() => {
    if (ta.value) autoGrow(ta);
  });
  return ta;
}

export function draftInput(key: string, init: string, placeholder: string): HTMLInputElement {
  const inp = h("input", "draft-input");
  inp.type = "text";
  inp.placeholder = placeholder;
  inp.value = hasUi(key) ? getStr(key) : init;
  inp.dataset.ui = key;
  inp.addEventListener("input", () => setUi(key, inp.value));
  return inp;
}

export function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}
