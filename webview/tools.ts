// TUI-style tool call cards.

import type { ChatItem, ToolContentView } from "../src/shared/protocol.js";
import { diffLines, splitLines, withContext } from "./diff.js";
import { btn, h, icon } from "./dom.js";
import { getBool, setUi, uk } from "./ui.js";
import { post } from "./vscode.js";
import { highlight, langOf } from "./highlight.js";
import { type Ctx, diffBlock, diffCounts, fileLink, numberedBlock, statusIcon, str, textBlock, thumbs } from "./widgets.js";

export type ToolItem = Extract<ChatItem, { kind: "tool" }>;
export type ToolVariant = "read" | "write" | "edit" | "bash" | "search" | "todo" | "ask" | "propose" | "other";

export function toolVariant(it: ToolItem): ToolVariant {
  const n = it.name.toLowerCase();
  if (n.includes("omcode_propose")) return "propose";
  if (n === "read" || n === "read_file") return "read";
  if (n === "write" || n === "write_file") return "write";
  if (n === "edit" || n === "multi_edit" || n === "multiedit" || n === "apply_patch") return "edit";
  if (n === "bash" || n === "shell" || n === "exec") return "bash";
  if (n === "grep" || n === "glob" || n === "find" || n === "search" || n === "ast_grep") return "search";
  if (n.startsWith("todo")) return "todo";
  if (n === "ask" || n === "ask_user" || n === "askuserquestion") return "ask";
  switch (it.toolKind) {
    case "execute":
      return "bash";
    case "search":
      return "search";
    case "edit":
      return it.content.some((c) => c.type === "diff") ? "edit" : "other";
    default:
      return "other";
  }
}

function textContent(content: ToolContentView[]): string {
  const parts: string[] = [];
  for (const c of content) if (c.type === "text" && c.text) parts.push(c.text);
  return parts.join("\n");
}

function images(content: ToolContentView[]): { data: string; mimeType: string }[] {
  const out: { data: string; mimeType: string }[] = [];
  for (const c of content) if (c.type === "image") out.push({ data: c.data, mimeType: c.mimeType });
  return out;
}

function toolPath(it: ToolItem): string | undefined {
  return str(it.rawInput.path) ?? str(it.rawInput.file_path) ?? it.locations[0]?.path ?? it.content.find((c) => c.type === "diff")?.path;
}

/** One-line activity row: status icon, verb, target, muted meta. */
function row(it: ToolItem, iconName: string, verb: string, ...kids: (Node | string | null)[]): HTMLElement {
  const el = h("div", "act-row", statusIcon(it.status, iconName), h("span", "verb", verb));
  for (const k of kids) if (k !== null) el.append(k);
  return el;
}

function meta(text: string): HTMLElement {
  return h("span", "meta", text);
}

/** Make a row/header toggle `open` in UI state; adds the chevron. */
function toggler(ctx: Ctx, it: ToolItem, el: HTMLElement, openKey: string, open: boolean): void {
  el.classList.add("toggle", open ? "open" : "closed");
  el.append(h("span", "chev", icon("chevron")));
  el.addEventListener("click", () => {
    setUi(openKey, !open);
    ctx.rerender(it.key);
  });
}

/** Text + image content shown under a row; failures always shown. */
function contentBody(ctx: Ctx, it: ToolItem, max = 12): HTMLElement | null {
  const text = textContent(it.content);
  const imgs = images(it.content);
  if (!text && imgs.length === 0) return null;
  const body = h("div", "tool-body");
  if (text) body.append(textBlock(ctx, it.key, "out", text, max, false, it.status === "failed" ? "err" : ""));
  if (imgs.length) body.append(thumbs(imgs));
  return body;
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

export function renderTool(it: ToolItem, ctx: Ctx): HTMLElement {
  const variant = toolVariant(it);
  const card = h("div", `item tool tool-${variant} status-${it.status}`);
  const running = it.status === "in_progress" || it.status === "pending";
  const failedBody = (): HTMLElement | null => (it.status === "failed" ? contentBody(ctx, it) : null);

  switch (variant) {
    case "read": {
      const path = toolPath(it);
      const loc = it.locations[0];
      const lineNo = loc && (!path || loc.path === path) ? loc.line : undefined;
      card.append(h("div", "read-group-label"), row(it, "file", running ? "Reading" : "Read", path ? fileLink(ctx, path, lineNo) : meta(it.title)));
      // peek: hover shows what omc read, without touching the editor
      const text = textContent(it.content);
      if (text && it.status !== "failed") {
        const lines = text.replace(/\n+$/, "").split("\n");
        card.append(h("div", "peek", h("pre", "", highlight(lines.slice(0, 18).join("\n"), langOf(path ?? "")), lines.length > 18 ? `\n… ${lines.length - 18} more lines` : "")));
      }
      const fb = failedBody();
      if (fb) card.append(fb);
      break;
    }
    case "write":
    case "edit": {
      const path = toolPath(it);
      const diff = it.content.find((c): c is Extract<ToolContentView, { type: "diff" }> => c.type === "diff");
      const head = h("div", "box-head", statusIcon(it.status, "pencil"));
      const openKey = uk(it.key, "open");
      const open = getBool(openKey, true);
      let body: HTMLElement | null = null;
      if (variant === "write") {
        const content = str(it.rawInput.content) ?? diff?.newText ?? "";
        const lines = splitLines(content);
        head.append(h("span", "verb", running ? "Writing" : "Wrote"), path ? fileLink(ctx, path) : meta(it.title));
        if (lines.length) head.append(meta(plural(lines.length, "line")));
        if (lines.length) body = numberedBlock(ctx, it.key, "preview", lines, 6, langOf(path ?? ""));
      } else {
        head.append(h("span", "verb", running ? "Editing" : "Edited"), path ? fileLink(ctx, path) : meta(it.title));
        if (diff) {
          const rows = withContext(diffLines(splitLines(diff.oldText), splitLines(diff.newText)));
          const { added, removed } = diffCounts(rows);
          head.append(h("span", "counts", h("span", "add-c", `+${added}`), h("span", "del-c", `−${removed}`)));
          body = rows.length ? diffBlock(ctx, it.key, "diff", rows, 24, langOf(path ?? diff.path)) : h("div", "meta pad", "No changes");
        } else body = contentBody(ctx, it);
      }
      head.append(h("span", "spacer"));
      if (diff) head.append(btn(icon("diff"), "icon-btn", () => post({ type: "openDiff", toolCallId: it.toolCallId }), "Open diff in editor"));
      const box = h("div", "tool-box", head);
      if (body) {
        toggler(ctx, it, head, openKey, open);
        if (open) box.append(body);
      }
      card.append(box);
      const fb = variant === "write" || diff ? failedBody() : null;
      if (fb) card.append(fb);
      break;
    }
    case "bash": {
      const command = str(it.rawInput.command) ?? it.title;
      const box = h("div", "tool-box bash-box");
      box.append(h("div", "box-head bash-cmd", statusIcon(it.status, "terminal"), h("span", "cmd", highlight(command, "sh"))));
      const out = textContent(it.content);
      if (out) box.append(textBlock(ctx, it.key, "out", out, 8, true, it.status === "failed" ? "err" : ""));
      const imgs = images(it.content);
      if (imgs.length) box.append(thumbs(imgs));
      card.append(box);
      break;
    }
    case "search": {
      const text = textContent(it.content);
      const openKey = uk(it.key, "open");
      const open = getBool(openKey, it.status === "failed");
      const count = text ? text.replace(/\n+$/, "").split("\n").length : 0;
      const head = row(it, "search", running ? "Searching" : "Searched", h("span", "target", it.title), count ? meta(plural(count, "line")) : null);
      if (text) toggler(ctx, it, head, openKey, open);
      card.append(head);
      if (open) {
        const body = contentBody(ctx, it);
        if (body) card.append(body);
      }
      break;
    }
    case "todo":
      card.append(row(it, "list", "Updated todos"));
      break;
    case "ask":
      card.append(row(it, "question", "Asked you"));
      break;
    case "propose":
      // the proposal entry right below it says everything; only a failed call needs its own row
      card.append(row(it, "diamond", "Proposed", h("span", "target sym", str(it.rawInput.symbol) ?? it.title)));
      if (it.status === "failed") {
        const fb = failedBody();
        if (fb) card.append(fb);
      } else card.hidden = true;
      break;
    default: {
      const openKey = uk(it.key, "open");
      const open = getBool(openKey, it.status === "failed");
      const body = contentBody(ctx, it);
      const head = row(it, "tool", it.title || it.name);
      if (body) toggler(ctx, it, head, openKey, open);
      card.append(head);
      if (body && open) card.append(body);
      break;
    }
  }
  return card;
}
