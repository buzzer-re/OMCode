// TUI-style tool call cards.

import type { ChatItem, ToolContentView } from "../src/shared/protocol.js";
import { diffLines, splitLines, withContext } from "./diff.js";
import { btn, h, icon } from "./dom.js";
import { getBool, setUi, uk } from "./ui.js";
import { post } from "./vscode.js";
import { type Ctx, diffBlock, diffCounts, fileLink, numberedBlock, statusGlyph, str, textBlock, thumbs } from "./widgets.js";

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

function line(...kids: (Node | string | null)[]): HTMLElement {
  const el = h("div", "tool-head");
  for (const k of kids) if (k !== null) el.append(k);
  return el;
}

/** Text + image content shown under a card; failures always shown. */
function contentBody(ctx: Ctx, it: ToolItem, max = 12): HTMLElement | null {
  const text = textContent(it.content);
  const imgs = images(it.content);
  if (!text && imgs.length === 0) return null;
  const body = h("div", "tool-body");
  if (text) body.append(textBlock(ctx, it.key, "out", text, max, false, it.status === "failed" ? "err" : ""));
  if (imgs.length) body.append(thumbs(imgs));
  return body;
}

export function renderTool(it: ToolItem, ctx: Ctx): HTMLElement {
  const variant = toolVariant(it);
  const card = h("div", `item tool tool-${variant} status-${it.status}`);
  const glyph = statusGlyph(it.status);
  const failedBody = (): HTMLElement | null => (it.status === "failed" ? contentBody(ctx, it) : null);

  switch (variant) {
    case "read": {
      const path = toolPath(it);
      const loc = it.locations[0];
      const lineNo = loc && (!path || loc.path === path) ? loc.line : undefined;
      card.append(
        h("div", "read-group-label"),
        line(h("span", "tree"), glyph, h("span", "tool-name", "Read "), path ? fileLink(ctx, path, lineNo) : h("span", "dim", it.title)),
      );
      // peek: hover shows what omc read, without touching the editor
      const text = textContent(it.content);
      if (text && it.status !== "failed") {
        const lines = text.replace(/\n+$/, "").split("\n");
        card.append(h("div", "peek", h("pre", "", lines.slice(0, 18).join("\n") + (lines.length > 18 ? `\n… ${lines.length - 18} more lines` : ""))));
      }
      const fb = failedBody();
      if (fb) card.append(fb);
      break;
    }
    case "write": {
      const path = toolPath(it);
      const content = str(it.rawInput.content) ?? it.content.find((c): c is Extract<ToolContentView, { type: "diff" }> => c.type === "diff")?.newText ?? "";
      const lines = splitLines(content);
      card.append(
        line(glyph, h("span", "tool-name", "✎ Write: "), path ? fileLink(ctx, path) : h("span", "dim", it.title), lines.length ? h("span", "dim", ` · ${lines.length} line${lines.length === 1 ? "" : "s"}`) : null),
      );
      if (lines.length) card.append(h("div", "tool-body", numberedBlock(ctx, it.key, "preview", lines, 6)));
      const fb = failedBody();
      if (fb) card.append(fb);
      break;
    }
    case "edit": {
      const path = toolPath(it);
      const diff = it.content.find((c): c is Extract<ToolContentView, { type: "diff" }> => c.type === "diff");
      const head = line(glyph, h("span", "tool-name", "✎ Edit: "), path ? fileLink(ctx, path) : h("span", "dim", it.title));
      card.append(head);
      if (diff) {
        const rows = withContext(diffLines(splitLines(diff.oldText), splitLines(diff.newText)));
        const { added, removed } = diffCounts(rows);
        head.append(
          h("span", "counts", " ⟦", h("span", "add-c", `+${added}`), "/", h("span", "del-c", `-${removed}`), "⟧"),
          h("span", "spacer"),
          btn(h("span", "", icon("diff"), " Diff"), "mini-btn", () => post({ type: "openDiff", toolCallId: it.toolCallId }), "Open diff in editor"),
        );
        card.append(h("div", "tool-body", rows.length ? diffBlock(ctx, it.key, "diff", rows, 40) : h("div", "dim", "No changes")));
        const fb = failedBody();
        if (fb) card.append(fb);
      } else {
        const body = contentBody(ctx, it);
        if (body) card.append(body);
      }
      break;
    }
    case "bash": {
      const command = str(it.rawInput.command) ?? it.title;
      const box = h("div", "bash-box");
      box.append(h("div", "bash-cmd", glyph, h("span", "prompt", "$ "), h("span", "cmd", command)));
      const out = textContent(it.content);
      if (out) box.append(textBlock(ctx, it.key, "out", out, 10, true, it.status === "failed" ? "err" : ""));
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
      const head = line(glyph, h("span", "tool-name", "⌕ "), h("span", "", it.title), count && !open ? h("span", "dim", ` · ${count} line${count === 1 ? "" : "s"}`) : null);
      if (text) {
        head.classList.add("toggle", open ? "open" : "closed");
        head.addEventListener("click", () => {
          setUi(openKey, !open);
          ctx.rerender(it.key);
        });
      }
      card.append(head);
      if (open) {
        const body = contentBody(ctx, it);
        if (body) card.append(body);
      }
      break;
    }
    case "todo":
      card.append(line(glyph, h("span", "dim", "☑ Todo updated")));
      break;
    case "ask":
      card.append(line(glyph, h("span", "dim", "? Asked the user")));
      break;
    case "propose":
      card.append(line(glyph, h("span", "tool-name", "◆ Proposal: "), h("span", "", str(it.rawInput.symbol) ?? it.title)));
      break;
    default: {
      const openKey = uk(it.key, "open");
      const open = getBool(openKey, true);
      const body = contentBody(ctx, it);
      const head = line(glyph, h("span", "tool-name", it.title || it.name));
      if (body) {
        head.classList.add("toggle", open ? "open" : "closed");
        head.addEventListener("click", () => {
          setUi(openKey, !open);
          ctx.rerender(it.key);
        });
      }
      card.append(head);
      if (body && open) card.append(body);
      break;
    }
  }
  return card;
}
