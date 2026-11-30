// Small CommonMark/GFM subset renderer built purely with DOM APIs (no innerHTML, no raw HTML passthrough).
// Robust to partial (streaming) input: unclosed fences render as code, unclosed emphasis renders literally.

import type { WebviewMessage } from "../src/shared/protocol.js";
import { highlight, langOf } from "./highlight.js";

export interface MarkdownHooks {
  post(msg: WebviewMessage): void;
}

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const HR = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE = /^ {0,3}>[ ]?(.*)$/;
const LIST_ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])(?:([ \t]+)(.*)|[ \t]*$)/;
const TABLE_DELIM = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const TASK = /^\[([ xX])\](?:[ \t]+|$)/;
const PUNCT = /[!-/:-@[-`{-~]/;

export function renderMarkdown(src: string, hooks: MarkdownHooks): DocumentFragment {
  const frag = document.createDocumentFragment();
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  new Parser(hooks).blocks(lines, frag);
  return frag;
}

function indentOf(line: string): number {
  let col = 0;
  for (const c of line) {
    if (c === " ") col++;
    else if (c === "\t") col += 4 - (col % 4);
    else break;
  }
  return col;
}

function stripIndent(line: string, n: number): string {
  let col = 0;
  let i = 0;
  while (i < line.length && col < n) {
    const c = line[i];
    if (c === " ") col++;
    else if (c === "\t") col += 4 - (col % 4);
    else break;
    i++;
  }
  return line.slice(i);
}

const isBlank = (s: string): boolean => s.trim() === "";

function isFenceOpen(line: string): RegExpExecArray | null {
  const m = FENCE_OPEN.exec(line);
  if (!m) return null;
  if (m[2][0] === "`" && m[3].includes("`")) return null;
  return m;
}

function isTableStart(lines: string[], i: number): boolean {
  return i + 1 < lines.length && lines[i].includes("|") && TABLE_DELIM.test(lines[i + 1]) && lines[i + 1].includes("-");
}

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  let inCode = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && s[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (c === "`") {
      let run = 1;
      while (s[i + run] === "`") run++;
      if (inCode === 0) inCode = run;
      else if (inCode === run) inCode = 0;
      cur += s.slice(i, i + run);
      i += run - 1;
    } else if (c === "|" && inCode === 0) {
      cells.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

type Align = "" | "left" | "center" | "right";

class Parser {
  constructor(private readonly hooks: MarkdownHooks) {}

  private interrupts(lines: string[], i: number): boolean {
    const line = lines[i];
    if (isFenceOpen(line) || HEADING.test(line) || HR.test(line) || QUOTE.test(line)) return true;
    const lm = LIST_ITEM.exec(line);
    if (lm && indentOf(lm[1]) < 4 && lm[4] !== undefined && lm[4].trim() !== "") {
      // Ordered lists only interrupt a paragraph when they start at 1 (CommonMark rule; avoids "2024. was" false hits).
      if (/^\d/.test(lm[2]) && parseInt(lm[2], 10) !== 1) return false;
      return true;
    }
    return isTableStart(lines, i);
  }

  blocks(lines: string[], parent: Node): void {
    let i = 0;
    const n = lines.length;
    while (i < n) {
      const line = lines[i];
      if (isBlank(line)) {
        i++;
        continue;
      }
      const fm = isFenceOpen(line);
      if (fm) {
        i = this.fence(lines, i, fm, parent);
        continue;
      }
      const hm = HEADING.exec(line);
      if (hm) {
        const level = hm[1].length as 1 | 2 | 3 | 4 | 5 | 6;
        const el = document.createElement(`h${level}`);
        this.inline(hm[2] ?? "", el);
        parent.appendChild(el);
        i++;
        continue;
      }
      if (HR.test(line)) {
        parent.appendChild(document.createElement("hr"));
        i++;
        continue;
      }
      if (QUOTE.test(line)) {
        i = this.quote(lines, i, parent);
        continue;
      }
      const lm = LIST_ITEM.exec(line);
      if (lm && indentOf(lm[1]) < 4) {
        i = this.list(lines, i, parent);
        continue;
      }
      if (isTableStart(lines, i)) {
        i = this.table(lines, i, parent);
        continue;
      }
      i = this.paragraph(lines, i, parent);
    }
  }

  private fence(lines: string[], i: number, m: RegExpExecArray, parent: Node): number {
    const indent = m[1].length;
    const marker = m[2];
    const lang = m[3].trim().split(/\s+/)[0] ?? "";
    const body: string[] = [];
    i++;
    while (i < lines.length) {
      const cm = FENCE_CLOSE.exec(lines[i]);
      if (cm && cm[1][0] === marker[0] && cm[1].length >= marker.length) {
        i++;
        break;
      }
      body.push(stripIndent(lines[i], indent));
      i++;
    }
    parent.appendChild(codeBlock(body.join("\n"), lang, this.hooks));
    return i;
  }

  private quote(lines: string[], i: number, parent: Node): number {
    const inner: string[] = [];
    while (i < lines.length) {
      const qm = QUOTE.exec(lines[i]);
      if (qm) {
        inner.push(qm[1]);
        i++;
        continue;
      }
      // Lazy continuation of a paragraph inside the quote.
      if (!isBlank(lines[i]) && inner.length > 0 && !isBlank(inner[inner.length - 1]) && !this.interrupts(lines, i)) {
        inner.push(lines[i]);
        i++;
        continue;
      }
      break;
    }
    const bq = document.createElement("blockquote");
    this.blocks(inner, bq);
    parent.appendChild(bq);
    return i;
  }

  private list(lines: string[], i: number, parent: Node): number {
    const first = LIST_ITEM.exec(lines[i]);
    if (!first) return i + 1;
    const ordered = /^\d/.test(first[2]);
    const delim = first[2].slice(-1);
    const start = ordered ? parseInt(first[2], 10) : 1;
    const listEl = ordered ? document.createElement("ol") : document.createElement("ul");
    if (listEl instanceof HTMLOListElement && start !== 1) listEl.start = start;
    let loose = false;
    const items: HTMLLIElement[] = [];
    const n = lines.length;
    while (i < n) {
      const m = LIST_ITEM.exec(lines[i]);
      if (!m || /^\d/.test(m[2]) !== ordered || m[2].slice(-1) !== delim) break;
      const markerIndent = indentOf(m[1]);
      if (markerIndent >= 4) break;
      const content = m[4] ?? "";
      let pad = m[3] ? indentOf(m[1] + m[2] + m[3]) - indentOf(m[1] + m[2]) : 1;
      if (pad > 4 || content === "") pad = 1;
      const contentIndent = markerIndent + m[2].length + pad;
      const itemLines: string[] = [content];
      i++;
      while (i < n) {
        const line = lines[i];
        if (isBlank(line)) {
          itemLines.push("");
          i++;
          continue;
        }
        const ind = indentOf(line);
        if (ind >= contentIndent) {
          itemLines.push(stripIndent(line, contentIndent));
          i++;
          continue;
        }
        const sub = LIST_ITEM.exec(line);
        if (sub && ind > markerIndent) {
          // Under-indented nested list (e.g. 2 spaces under "1. "): still a child of this item.
          itemLines.push(stripIndent(line, ind));
          i++;
          continue;
        }
        const prevBlank = itemLines[itemLines.length - 1] === "";
        if (!prevBlank && !this.interrupts(lines, i) && !sub) {
          itemLines.push(line.trimStart());
          i++;
          continue;
        }
        break;
      }
      let trailing = 0;
      while (itemLines.length > 1 && itemLines[itemLines.length - 1] === "") {
        itemLines.pop();
        trailing++;
      }
      if (itemLines.includes("") && !itemLines.some((l) => isFenceOpen(l))) loose = true;

      const li = document.createElement("li");
      const tm = TASK.exec(itemLines[0]);
      if (tm) {
        itemLines[0] = itemLines[0].slice(tm[0].length);
        const checked = tm[1] !== " ";
        li.className = checked ? "task done" : "task";
        const box = document.createElement("span");
        box.className = "task-box";
        box.textContent = checked ? "☑ " : "☐ ";
        li.appendChild(box);
      }
      this.blocks(itemLines, li);
      items.push(li);
      if (trailing > 0) {
        const next = i < n ? LIST_ITEM.exec(lines[i]) : null;
        if (next && /^\d/.test(next[2]) === ordered && next[2].slice(-1) === delim && indentOf(next[1]) < 4) {
          loose = true;
          continue;
        }
        break;
      }
    }
    for (const li of items) {
      if (!loose) {
        for (const child of Array.from(li.children)) {
          if (child.tagName === "P") child.replaceWith(...Array.from(child.childNodes));
        }
      }
      listEl.appendChild(li);
    }
    parent.appendChild(listEl);
    return i;
  }

  private table(lines: string[], i: number, parent: Node): number {
    const header = splitRow(lines[i]);
    const aligns: Align[] = splitRow(lines[i + 1]).map((c) => {
      const l = c.startsWith(":");
      const r = c.endsWith(":");
      return l && r ? "center" : r ? "right" : l ? "left" : "";
    });
    i += 2;
    const wrap = document.createElement("div");
    wrap.className = "table-wrap";
    const table = document.createElement("table");
    const thead = document.createElement("thead");
    const htr = document.createElement("tr");
    header.forEach((cell, idx) => htr.appendChild(this.cell("th", cell, aligns[idx] ?? "")));
    thead.appendChild(htr);
    table.appendChild(thead);
    const tbody = document.createElement("tbody");
    while (i < lines.length && !isBlank(lines[i]) && lines[i].includes("|")) {
      const cells = splitRow(lines[i]);
      const tr = document.createElement("tr");
      for (let c = 0; c < header.length; c++) tr.appendChild(this.cell("td", cells[c] ?? "", aligns[c] ?? ""));
      tbody.appendChild(tr);
      i++;
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    parent.appendChild(wrap);
    return i;
  }

  private cell(tag: "th" | "td", text: string, align: Align): HTMLTableCellElement {
    const el = document.createElement(tag);
    if (align) el.className = `al-${align}`;
    this.inline(text, el);
    return el;
  }

  private paragraph(lines: string[], i: number, parent: Node): number {
    const buf: string[] = [lines[i].trimStart()];
    i++;
    while (i < lines.length && !isBlank(lines[i]) && !this.interrupts(lines, i)) {
      buf.push(lines[i].trimStart());
      i++;
    }
    const p = document.createElement("p");
    this.inline(buf.join("\n").trimEnd(), p);
    parent.appendChild(p);
    return i;
  }

  // ---------------------------------------------------------------- inline

  inline(text: string, parent: Node): void {
    let buf = "";
    const flush = (): void => {
      if (buf) {
        parent.appendChild(document.createTextNode(buf));
        buf = "";
      }
    };
    const n = text.length;
    let i = 0;
    while (i < n) {
      const c = text[i];
      switch (c) {
        case "\\": {
          const next = text[i + 1];
          if (next === "\n") {
            flush();
            parent.appendChild(document.createElement("br"));
            i += 2;
            continue;
          }
          if (next !== undefined && PUNCT.test(next)) {
            buf += next;
            i += 2;
            continue;
          }
          break;
        }
        case "\n": {
          buf = buf.replace(/[ \t]+$/, "");
          flush();
          parent.appendChild(document.createElement("br"));
          i++;
          continue;
        }
        case "`": {
          let run = 1;
          while (text[i + run] === "`") run++;
          const close = findBacktickClose(text, i + run, run);
          if (close < 0) {
            buf += text.slice(i, i + run);
            i += run;
            continue;
          }
          let code = text.slice(i + run, close).replace(/\n/g, " ");
          if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "") code = code.slice(1, -1);
          flush();
          const el = document.createElement("code");
          el.textContent = code;
          parent.appendChild(el);
          i = close + run;
          continue;
        }
        case "<": {
          const m = /^<((?:https?|mailto):[^\s<>]+)>/i.exec(text.slice(i, i + 2048));
          if (m) {
            flush();
            parent.appendChild(this.link(m[1], m[1]));
            i += m[0].length;
            continue;
          }
          break;
        }
        case "!":
        case "[": {
          const isImage = c === "!";
          if (isImage && text[i + 1] !== "[") break;
          const res = parseLink(text, isImage ? i + 1 : i);
          if (!res) break;
          flush();
          const a = this.link(res.url, null);
          if (isImage) a.appendChild(document.createTextNode(res.label || res.url));
          else this.inline(res.label, a);
          parent.appendChild(a);
          i = res.end;
          continue;
        }
        case "*":
        case "_":
        case "~": {
          let run = 1;
          while (text[i + run] === c) run++;
          const prev = i > 0 ? text[i - 1] : " ";
          const after = text[i + run];
          const leftFlanking = after !== undefined && !/\s/.test(after);
          const intraword = c === "_" && /[\p{L}\p{N}]/u.test(prev);
          if (!leftFlanking || intraword || (c === "~" && run < 2)) {
            buf += text.slice(i, i + run);
            i += run;
            continue;
          }
          const tryWrap = (len: number, tags: string[]): boolean => {
            const delim = c.repeat(len);
            const close = findDelimClose(text, i + len, delim);
            if (close < 0) return false;
            flush();
            let outer: HTMLElement | null = null;
            let inner: HTMLElement | null = null;
            for (const t of tags) {
              const el = document.createElement(t);
              if (inner) inner.appendChild(el);
              else outer = el;
              inner = el;
            }
            if (!outer || !inner) return false;
            this.inline(text.slice(i + len, close), inner);
            parent.appendChild(outer);
            i = close + len;
            return true;
          };
          if (c === "~") {
            if (tryWrap(2, ["del"])) continue;
          } else {
            if (run >= 3 && tryWrap(3, ["strong", "em"])) continue;
            if (run >= 2 && tryWrap(2, ["strong"])) continue;
            if (tryWrap(1, ["em"])) continue;
          }
          buf += text.slice(i, i + run);
          i += run;
          continue;
        }
        case "h": {
          if ((text.startsWith("http://", i) || text.startsWith("https://", i)) && (i === 0 || !/[\p{L}\p{N}]/u.test(text[i - 1]))) {
            const m = /^https?:\/\/[^\s<>]+/.exec(text.slice(i, i + 4096));
            if (m) {
              let url = m[0].replace(/[.,;:!?'"*_~]+$/, "");
              // Drop unbalanced trailing parentheses: "(see https://x.y/z)".
              while (url.endsWith(")") && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0)) url = url.slice(0, -1);
              if (url.length > 8) {
                flush();
                parent.appendChild(this.link(url, url));
                i += url.length;
                continue;
              }
            }
          }
          break;
        }
        default:
          break;
      }
      buf += c;
      i++;
    }
    flush();
  }

  private link(url: string, text: string | null): HTMLAnchorElement {
    const a = document.createElement("a");
    a.className = "md-link";
    a.tabIndex = 0;
    a.title = url;
    if (text !== null) a.textContent = text;
    const target = classifyLink(url);
    if (!target) return a;
    const activate = (): void => {
      if (target.kind === "url") this.hooks.post({ type: "openUrl", url: target.url });
      else this.hooks.post(target.line !== undefined ? { type: "openFile", path: target.path, line: target.line } : { type: "openFile", path: target.path });
    };
    a.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      activate();
    });
    a.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        activate();
      }
    });
    return a;
  }
}

function findBacktickClose(text: string, from: number, run: number): number {
  let j = from;
  while (j < text.length) {
    const k = text.indexOf("`", j);
    if (k < 0) return -1;
    let r = 1;
    while (text[k + r] === "`") r++;
    if (r === run) return k;
    j = k + r;
  }
  return -1;
}

/** Find a closing emphasis delimiter, skipping code spans, escapes and (for single delimiters) nested doubles. */
function findDelimClose(text: string, from: number, delim: string): number {
  const ch = delim[0];
  const len = delim.length;
  let j = from;
  while (j < text.length) {
    const c = text[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === "`") {
      let run = 1;
      while (text[j + run] === "`") run++;
      const close = findBacktickClose(text, j + run, run);
      j = close < 0 ? j + run : close + run;
      continue;
    }
    if (c === ch) {
      let run = 1;
      while (text[j + run] === ch) run++;
      const before = text[j - 1];
      const after = text[j + run];
      const rightFlanking = j > from && before !== undefined && !/\s/.test(before);
      const okAfter = ch !== "_" || after === undefined || !/[\p{L}\p{N}]/u.test(after);
      if (rightFlanking && okAfter && run >= len && (len !== 1 || run !== 2)) return j + run - len;
      j += run;
      continue;
    }
    j++;
  }
  return -1;
}

function parseLink(text: string, start: number): { label: string; url: string; end: number } | null {
  // start points at '['
  let depth = 0;
  let j = start;
  for (; j < text.length; j++) {
    const c = text[j];
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === "`") {
      let run = 1;
      while (text[j + run] === "`") run++;
      const close = findBacktickClose(text, j + run, run);
      if (close >= 0) j = close + run - 1;
      else j += run - 1;
      continue;
    }
    if (c === "[") depth++;
    else if (c === "]") {
      depth--;
      if (depth === 0) break;
    }
  }
  if (j >= text.length || text[j + 1] !== "(") return null;
  const label = text.slice(start + 1, j);
  let k = j + 2;
  while (text[k] === " ") k++;
  let url = "";
  if (text[k] === "<") {
    const close = text.indexOf(">", k);
    if (close < 0) return null;
    url = text.slice(k + 1, close);
    k = close + 1;
  } else {
    let pdepth = 0;
    const s = k;
    for (; k < text.length; k++) {
      const c = text[k];
      if (c === "\\") {
        k++;
        continue;
      }
      if (/\s/.test(c)) break;
      if (c === "(") pdepth++;
      else if (c === ")") {
        if (pdepth === 0) break;
        pdepth--;
      }
    }
    url = text.slice(s, k);
  }
  while (text[k] === " ") k++;
  if (text[k] === '"' || text[k] === "'") {
    const q = text[k];
    const close = text.indexOf(q, k + 1);
    if (close < 0) return null;
    k = close + 1;
    while (text[k] === " ") k++;
  }
  if (text[k] !== ")") return null;
  return { label, url: url.replace(/\\([!-/:-@[-`{-~])/g, "$1"), end: k + 1 };
}

export type LinkTarget = { kind: "url"; url: string } | { kind: "file"; path: string; line?: number };

export function classifyLink(raw: string): LinkTarget | null {
  const url = raw.trim();
  if (!url || url.startsWith("#")) return null;
  if (/^(https?:|mailto:)/i.test(url)) return { kind: "url", url };
  if (/^(javascript|data|vbscript|command):/i.test(url)) return null;
  let path = url;
  if (/^file:\/\//i.test(path)) path = path.replace(/^file:\/\//i, "");
  try {
    path = decodeURIComponent(path);
  } catch {
    // keep undecoded
  }
  const m = /^(.*?)(?::(\d+)(?::\d+)?|#L(\d+)(?:-L?\d+)?)$/.exec(path);
  if (m && m[1]) {
    const line = parseInt(m[2] ?? m[3] ?? "", 10);
    return Number.isFinite(line) ? { kind: "file", path: m[1], line } : { kind: "file", path: m[1] };
  }
  return { kind: "file", path };
}

export function codeBlock(code: string, lang: string, hooks: MarkdownHooks): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "codeblock";
  const head = document.createElement("div");
  head.className = "code-head";
  const label = document.createElement("span");
  label.className = "code-lang";
  label.textContent = lang || "text";
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "code-copy";
  copy.textContent = "Copy";
  copy.title = "Copy code";
  copy.addEventListener("click", (ev) => {
    ev.stopPropagation();
    hooks.post({ type: "copy", text: code });
    copy.textContent = "Copied";
    window.setTimeout(() => (copy.textContent = "Copy"), 1200);
  });
  head.append(label, copy);
  const pre = document.createElement("pre");
  const codeEl = document.createElement("code");
  codeEl.append(highlight(code, langOf(lang)));
  pre.appendChild(codeEl);
  wrap.append(head, pre);
  return wrap;
}
