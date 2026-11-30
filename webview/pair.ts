// Pair-programming cards: per-file/per-hunk review and High-level symbol proposals. Both block the agent,
// so they are rendered prominently.

import type { ChatItem, HunkView, ProposalDecision, ReviewDecision } from "../src/shared/protocol.js";
import { btn, h } from "./dom.js";
import { codeBlock, renderMarkdown } from "./markdown.js";
import { clearUi, getBool, setUi, uk } from "./ui.js";
import { post } from "./vscode.js";
import { type Ctx, type DiffEntry, diffRowEl, draftArea, draftInput, fileLink } from "./widgets.js";

type ReviewItem = Extract<ChatItem, { kind: "review" }>;
type ProposalItem = Extract<ChatItem, { kind: "proposal" }>;

const stripEol = (s: string): string => s.replace(/\r?\n$/, "");

function hunkRows(hk: HunkView): DiffEntry[] {
  const rows: DiffEntry[] = [];
  hk.oldLines.forEach((l, i) => rows.push({ t: -1, a: hk.oldStart + 1 + i, b: 0, text: stripEol(l) }));
  hk.newLines.forEach((l, i) => rows.push({ t: 1, a: 0, b: hk.newStart + 1 + i, text: stripEol(l) }));
  return rows;
}

function hunkLabel(hk: HunkView): string {
  return `hunk ${hk.id} · -${hk.oldStart + 1},${hk.oldLines.length} +${hk.newStart + 1},${hk.newLines.length}`;
}

function rowsEl(rows: DiffEntry[]): HTMLElement {
  const body = h("div", "rows");
  for (const r of rows) body.append(diffRowEl(r));
  return h("div", "diff", body);
}

export function renderReview(it: ReviewItem, ctx: Ctx): HTMLElement {
  const pending = it.state === "pending";
  const card = h("div", `item card review${pending ? " blocking" : " done"}`);
  const sendDecision = (decision: ReviewDecision): void => post({ type: "review", reviewId: it.reviewId, decision });

  const head = h("div", "card-head", h("span", "card-title", "Pair review: "), fileLink(ctx, it.path, undefined, it.relPath));
  if (it.created) head.append(h("span", "dim", " (new file)"));
  head.append(h("span", "spacer"));
  if (pending) head.append(btn("Open diff", "mini-btn", () => sendDecision({ op: "openDiff" })));
  else head.append(h("span", `state-tag state-${it.state}`, it.state));
  card.append(head);
  if (it.subtitle) card.append(h("div", "card-sub dim", it.subtitle));

  const approved = it.hunks.filter((x) => x.state === "approved").length;
  const rejected = it.hunks.filter((x) => x.state === "rejected").length;
  const pendingCount = it.hunks.length - approved - rejected;

  if (!pending) {
    const showKey = uk(it.key, "show");
    const show = getBool(showKey);
    const summary = h("div", "card-foot dim", `${approved} approved · ${rejected} rejected · ${pendingCount} pending `);
    summary.append(
      btn(show ? "Hide diff" : "Show diff", "link-btn", () => {
        setUi(showKey, !show);
        ctx.rerender(it.key);
      }),
    );
    card.append(summary);
    if (it.comment) card.append(h("div", "dim feedback", `Comment: ${it.comment}`));
    if (show) for (const hk of it.hunks) card.append(h("div", `hunk hunk-${hk.state}`, h("div", "hunk-head dim", hunkLabel(hk), " · ", hk.state), rowsEl(hunkRows(hk))));
    return card;
  }

  const commentKey = uk(it.key, "comment");
  if (it.granularity === "file") {
    const block = h("div", "diff");
    const body = h("div", "rows");
    it.hunks.forEach((hk) => {
      body.append(h("div", "drow hunk-sep", h("span", "ln", ""), h("span", "sign", ""), h("span", "code", `@@ -${hk.oldStart + 1},${hk.oldLines.length} +${hk.newStart + 1},${hk.newLines.length} @@`)));
      for (const r of hunkRows(hk)) body.append(diffRowEl(r));
    });
    block.append(body);
    card.append(block);
    const ta = draftArea(commentKey, it.comment, "Comment for omc (optional; sent with Reject)", 2);
    card.append(ta);
    card.append(
      h(
        "div",
        "card-actions",
        btn("Approve", "primary", () => {
          sendDecision({ op: "approveAll" });
          sendDecision({ op: "submit" });
        }),
        btn("Reject", "secondary", () => {
          const comment = ta.value.trim();
          sendDecision(comment ? { op: "rejectAll", comment } : { op: "rejectAll" });
        }),
      ),
    );
    return card;
  }

  for (const hk of it.hunks) {
    const box = h("div", `hunk hunk-${hk.state}`);
    const hhead = h("div", "hunk-head", h("span", "", hunkLabel(hk)), h("span", "spacer"), h("span", `state-tag state-${hk.state}`, hk.state));
    box.append(hhead);
    if (hk.auto) {
      const openKey = uk(it.key, `auto${hk.id}`);
      const open = getBool(openKey);
      const label = h("div", "auto-label dim toggle " + (open ? "open" : "closed"), "covered by approved proposal");
      label.addEventListener("click", () => {
        setUi(openKey, !open);
        ctx.rerender(it.key);
      });
      box.append(label);
      if (open) box.append(rowsEl(hunkRows(hk)));
      card.append(box);
      continue;
    }
    box.append(rowsEl(hunkRows(hk)));
    const cKey = uk(it.key, `hc${hk.id}`);
    const input = draftInput(cKey, hk.comment, "Comment (sent with Reject)");
    box.append(
      h(
        "div",
        "hunk-actions",
        input,
        btn("Approve", hk.state === "approved" ? "primary active" : "secondary", () => sendDecision({ op: "hunk", hunkId: hk.id, decision: "approve" })),
        btn("Reject", hk.state === "rejected" ? "danger active" : "secondary", () => {
          const comment = input.value.trim();
          sendDecision(comment ? { op: "hunk", hunkId: hk.id, decision: "reject", comment } : { op: "hunk", hunkId: hk.id, decision: "reject" });
        }),
      ),
    );
    card.append(box);
  }

  const ta = draftArea(commentKey, it.comment, "Overall comment (sent with Reject all)", 1);
  const submit = btn("Submit", "primary", () => sendDecision({ op: "submit" }));
  submit.disabled = pendingCount > 0;
  if (pendingCount > 0) submit.title = "Decide every hunk first";
  card.append(
    h("div", "card-foot", h("span", "counts-line", `${approved} approved · ${rejected} rejected · ${pendingCount} pending`)),
    ta,
    h(
      "div",
      "card-actions",
      btn("Approve all", "secondary", () => sendDecision({ op: "approveAll" })),
      btn("Reject all", "secondary", () => {
        const comment = ta.value.trim();
        sendDecision(comment ? { op: "rejectAll", comment } : { op: "rejectAll" });
      }),
      submit,
    ),
  );
  return card;
}

/**
 * High-level proposal, "now playing" style: the code is being typed live into the file (InlineStage); this card
 * mirrors it with progress, transport controls, the current line's note as a caption, and the decisions.
 */
export function renderProposal(it: ProposalItem, ctx: Ctx): HTMLElement {
  const pending = it.state === "pending";
  const card = h("div", `item card proposal${pending ? " blocking" : " done"}${it.live && pending ? " live" : ""}`);
  const decide = (decision: ProposalDecision): void => post({ type: "proposal", proposalId: it.proposalId, decision });
  const where = it.line ? `${it.relPath}:${it.line}` : it.relPath;
  const head = h(
    "div",
    "card-head",
    h("span", "card-title", "◆ "),
    h("span", "symbol", it.symbol),
    h("span", `change-badge change-${it.change}`, it.change),
  );
  if (it.rev > 1) head.append(h("span", "rev-tag", `rev ${it.rev}${it.changed ? ` · ${it.changed} changed` : ""}`));
  head.append(h("span", "spacer"), fileLink(ctx, it.path, it.line, where));
  if (!pending) head.append(h("span", `state-tag state-${it.state}`, it.state));
  card.append(head);

  if (!pending) {
    if (it.feedback) card.append(h("div", "dim feedback", `Feedback: ${it.feedback}`));
    return card;
  }

  // live status + transport
  if (it.queued) card.append(h("div", "live-status dim", "Queued: waits for the proposal before it."));
  else if (!it.live) card.append(h("div", "live-status warn", it.notLive ?? "Not shown in the editor."));
  else {
    const typedAll = it.typed >= it.total;
    const status = it.editing
      ? "✎ You are editing it in the file — Approve takes your version"
      : typedAll
        ? "✓ Typed — your turn"
        : it.paused
          ? `⏸ Paused at L${it.typed}/${it.total}`
          : `● LIVE  typing L${it.typed}/${it.total}`;
    const bar = h("div", "live-bar");
    const fill = h("div", "live-fill");
    fill.style.width = `${it.total ? Math.round((it.typed / it.total) * 100) : 100}%`;
    bar.append(fill);
    const transport = h(
      "div",
      "transport",
      btn("⏮", "icon-btn", () => decide({ op: "rewind" }), "Rewind (Alt+[)"),
      it.paused || typedAll ? btn("▶", "icon-btn", () => decide({ op: "resume" }), "Resume") : btn("⏸", "icon-btn", () => decide({ op: "pause" }), "Pause"),
      btn("⏭", "icon-btn", () => decide({ op: "skip" }), "Skip (Alt+])"),
      h("span", "spacer"),
      btn("Show in file", "link-btn", () => decide({ op: "reveal" })),
    );
    card.append(h("div", `live-status${typedAll ? " your-turn" : ""}`, status), bar, transport);
    if (it.caption) card.append(h("div", "caption", h("span", "caption-line", `L${it.typed}`), h("span", "", it.caption)));
  }

  if (it.explanation) {
    const md = h("div", "md why");
    md.append(renderMarkdown(it.explanation, { post }));
    card.append(md);
  }

  const editingKey = uk(it.key, "editing");
  const rejectingKey = uk(it.key, "rejecting");
  const codeKey = uk(it.key, "code");
  const fbKey = uk(it.key, "feedback");
  const showCodeKey = uk(it.key, "showCode");
  const editing = getBool(editingKey);
  const rejecting = getBool(rejectingKey);
  const toggle = (key: string, value: boolean, focusKey?: string): void => {
    setUi(key, value);
    ctx.rerender(it.key);
    if (focusKey) document.querySelector<HTMLElement>(`[data-ui="${CSS.escape(focusKey)}"]`)?.focus();
  };

  if (editing) {
    const ta = draftArea(codeKey, it.code, "", Math.min(24, Math.max(4, it.code.split("\n").length)));
    ta.classList.add("code-edit");
    ta.spellcheck = false;
    card.append(
      h("div", "code-lang-label dim", it.language || "text"),
      ta,
      h(
        "div",
        "card-actions",
        btn("Approve edited", "primary", () => decide({ op: "edit", code: ta.value })),
        btn("Cancel", "secondary", () => {
          clearUi(codeKey);
          toggle(editingKey, false);
        }),
      ),
    );
    return card;
  }

  // the code itself is in the editor when live; here it is one click away
  const showCode = !it.live || getBool(showCodeKey);
  if (it.live) card.append(btn(showCode ? "▾ Hide code and line notes" : `▸ Code and line notes (${it.notes.length})`, "link-btn toggle-code", () => toggle(showCodeKey, !showCode)));
  if (showCode) {
    card.append(codeBlock(it.code, it.language, { post }));
    if (it.notes.length) {
      const list = h("div", "line-notes");
      for (const n of it.notes) list.append(h("div", "line-note", h("span", "caption-line", `L${n.line}`), h("span", "", n.note)));
      card.append(list);
    }
  }

  if (rejecting) {
    const ta = draftArea(fbKey, "", "Why reject? omc will use this feedback (required)", 2);
    const err = h("div", "form-error");
    card.append(
      ta,
      err,
      h(
        "div",
        "card-actions",
        btn("Send", "danger", () => {
          const feedback = ta.value.trim();
          if (!feedback) {
            err.textContent = "Feedback is required to reject.";
            ta.focus();
            return;
          }
          decide({ op: "reject", feedback });
        }),
        btn("Cancel", "secondary", () => toggle(rejectingKey, false)),
      ),
    );
    return card;
  }

  card.append(
    h(
      "div",
      "card-actions",
      btn(it.editing ? "Approve edited" : "Approve", "primary", () => decide({ op: "approve" }), "Ctrl+Enter in the editor"),
      it.live ? btn("Edit in file", "secondary", () => decide({ op: "editInPlace" })) : btn("Edit…", "secondary", () => toggle(editingKey, true, codeKey)),
      btn("Reject", "secondary", () => toggle(rejectingKey, true, fbKey)),
    ),
  );
  if (it.live) card.append(h("div", "hint dim", "In the editor: Alt+X objects to a line · Alt+R rejects · Ctrl+Enter approves"));
  return card;
}
