// Pair-programming cards: per-file/per-hunk review and High-level symbol proposals. Both block the agent,
// so they are rendered prominently.

import type { ChatItem, HunkView, ProposalDecision, ReviewDecision } from "../src/shared/protocol.js";
import { btn, clickable, h, icon } from "./dom.js";
import { langOf } from "./highlight.js";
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
  return `-${hk.oldStart + 1},${hk.oldLines.length} +${hk.newStart + 1},${hk.newLines.length}`;
}

function rowsEl(rows: DiffEntry[], lang: string): HTMLElement {
  const body = h("div", "rows");
  for (const r of rows) body.append(diffRowEl(r, lang));
  return h("div", "diff", body);
}

function counts(hk: HunkView): HTMLElement {
  return h("span", "counts", h("span", "add-c", `+${hk.newLines.length}`), h("span", "del-c", `−${hk.oldLines.length}`));
}

const HUNK_STATE: Record<HunkView["state"], [string, string]> = { pending: ["waiting", "wait"], approved: ["approved", "ok"], rejected: ["rejected", "no"] };

export function renderReview(it: ReviewItem, ctx: Ctx): HTMLElement {
  const pending = it.state === "pending";
  const card = h("div", `item card review${pending ? " blocking" : " done"}`);
  const sendDecision = (decision: ReviewDecision): void => post({ type: "review", reviewId: it.reviewId, decision });
  const lang = langOf(it.path);

  const head = h("div", "card-head", h("span", "card-ic", icon("pencil")), h("span", "card-title", it.created ? "New file" : "Review"), fileLink(ctx, it.path, undefined, it.relPath));
  head.append(h("span", "spacer"));
  if (pending) head.append(btn(icon("diff"), "icon-btn", () => sendDecision({ op: "openDiff" }), "Open diff"));
  else {
    const cls = it.state === "approved" ? "ok" : it.state === "partial" ? "wait" : "no";
    head.append(h("span", `pill st-${cls}`, it.state));
  }
  card.append(head);
  if (it.subtitle) card.append(h("div", "card-sub", it.subtitle));

  const approved = it.hunks.filter((x) => x.state === "approved").length;
  const rejected = it.hunks.filter((x) => x.state === "rejected").length;
  const pendingCount = it.hunks.length - approved - rejected;

  if (!pending) {
    const showKey = uk(it.key, "show");
    const show = getBool(showKey);
    const summary = h("div", "card-foot", `${approved} approved · ${rejected} rejected`, pendingCount ? ` · ${pendingCount} pending` : "", " ");
    summary.append(
      btn(show ? "Hide diff" : "Show diff", "link-btn", () => {
        setUi(showKey, !show);
        ctx.rerender(it.key);
      }),
    );
    card.append(summary);
    if (it.comment) card.append(h("div", "feedback", h("span", "meta", "You: "), it.comment));
    if (show) for (const hk of it.hunks) card.append(h("div", `hunk hunk-${hk.state}`, h("div", "hunk-head", h("span", "", `Hunk ${hk.id}`), h("span", "meta", hunkLabel(hk)), counts(hk)), rowsEl(hunkRows(hk), lang)));
    return card;
  }

  const commentKey = uk(it.key, "comment");
  if (it.granularity === "file") {
    const block = h("div", "diff");
    const body = h("div", "rows");
    it.hunks.forEach((hk) => {
      body.append(h("div", "drow hunk-sep", h("span", "ln", ""), h("span", "sign", ""), h("span", "code", `@@ ${hunkLabel(hk)} @@`)));
      for (const r of hunkRows(hk)) body.append(diffRowEl(r, lang));
    });
    block.append(body);
    card.append(block);
    const ta = draftArea(commentKey, it.comment, "Comment for omc (optional; sent with Reject)", 1);
    card.append(ta);
    card.append(
      h(
        "div",
        "card-actions",
        btn("Approve", "primary", () => {
          sendDecision({ op: "approveAll" });
          sendDecision({ op: "submit" });
        }),
        btn("Reject", "secondary ghost-danger", () => {
          const comment = ta.value.trim();
          sendDecision(comment ? { op: "rejectAll", comment } : { op: "rejectAll" });
        }),
      ),
    );
    return card;
  }

  for (const hk of it.hunks) {
    const box = h("div", `hunk hunk-${hk.state}`);
    // inline reviews show the hunk in the editor already; here the diff is one click away
    const openKey = uk(it.key, `diff${hk.id}`);
    const open = getBool(openKey, !it.inline && !hk.auto);
    const [stText, stCls] = hk.auto ? ["auto", "ok"] : HUNK_STATE[hk.state];
    const hhead = h(
      "div",
      `hunk-head toggle ${open ? "open" : "closed"}`,
      h("span", "chev", icon("chevron")),
      h("span", "", `Hunk ${hk.id}`),
      h("span", "meta", hunkLabel(hk)),
      counts(hk),
      h("span", "spacer"),
      h("span", `pill st-${stCls}`, stText),
    );
    hhead.addEventListener("click", () => {
      setUi(openKey, !open);
      ctx.rerender(it.key);
    });
    box.append(hhead);
    if (hk.auto) {
      if (open) box.append(h("div", "meta", "Covered by an approved proposal."), rowsEl(hunkRows(hk), lang));
      card.append(box);
      continue;
    }
    if (open) box.append(rowsEl(hunkRows(hk), lang));
    const cKey = uk(it.key, `hc${hk.id}`);
    const input = draftInput(cKey, hk.comment, "Comment (sent with Reject)");
    box.append(
      h(
        "div",
        "hunk-actions",
        input,
        btn(icon("check"), `chk ok${hk.state === "approved" ? " on" : ""}`, () => sendDecision({ op: "hunk", hunkId: hk.id, decision: "approve" }), "Approve hunk"),
        btn(icon("close"), `chk no${hk.state === "rejected" ? " on" : ""}`, () => {
          const comment = input.value.trim();
          sendDecision(comment ? { op: "hunk", hunkId: hk.id, decision: "reject", comment } : { op: "hunk", hunkId: hk.id, decision: "reject" });
        }, "Reject hunk"),
      ),
    );
    card.append(box);
  }

  const ta = draftArea(commentKey, it.comment, "Overall comment (optional)", 1);
  const submit = btn(pendingCount > 0 ? `Submit (${pendingCount} left)` : "Submit", "primary", () => sendDecision({ op: "submit" }));
  submit.disabled = pendingCount > 0;
  if (pendingCount > 0) submit.title = "Decide every hunk first";
  card.append(
    ta,
    h(
      "div",
      "card-actions",
      submit,
      btn("Approve all", "secondary", () => sendDecision({ op: "approveAll" })),
      btn("Reject all", "secondary ghost-danger", () => {
        const comment = ta.value.trim();
        sendDecision(comment ? { op: "rejectAll", comment } : { op: "rejectAll" });
      }),
    ),
  );
  return card;
}

function proposalStatus(it: ProposalItem): { text: string; cls: string } {
  switch (it.state) {
    case "approved":
      return { text: "approved", cls: "ok" };
    case "edited":
      return { text: "approved · edited", cls: "ok" };
    case "rejected":
      return { text: "rejected", cls: "no" };
    case "cancelled":
      return { text: "cancelled", cls: "off" };
    case "pending":
      break;
  }
  if (it.queued) return { text: "queued", cls: "off" };
  if (!it.live) return { text: "waiting for you", cls: "wait" };
  if (it.editing) return { text: "you are editing", cls: "wait" };
  if (it.typed >= it.total) return { text: "waiting for you", cls: "wait" };
  return it.paused ? { text: "paused", cls: "off" } : { text: "typing", cls: "live" };
}

/**
 * High-level proposal in the transcript: one compact entry (`◆ div() proposal · rev 2  [waiting for you]`). The
 * live controls are in the now-playing dock above the composer.
 */
export function renderProposal(it: ProposalItem, ctx: Ctx): HTMLElement {
  const st = proposalStatus(it);
  const pending = it.state === "pending";
  const where = it.line ? `${it.relPath}:${it.line}` : it.relPath;
  const entry = h(
    "div",
    "prop-entry",
    h("span", "prop-ic", icon("diamond")),
    h("span", "prop-title", h("span", "sym", `${it.symbol}()`), h("span", "meta", it.change === "add" ? " proposal" : ` ${it.change}`)),
    h("span", `pill st-${st.cls}`, st.text),
    h("span", "prop-loc", pending ? h("span", "file-link", where) : fileLink(ctx, it.path, it.line, where), h("span", "meta", ` · rev ${it.rev}`)),
  );
  if (pending) {
    clickable(entry, () => post({ type: "proposal", proposalId: it.proposalId, decision: { op: "reveal" } }));
    entry.title = "Show it in the editor";
  }
  const el = h("div", `item prop prop-${it.state}`, entry);
  if (!pending && it.feedback) el.append(h("div", "prop-feedback", h("span", "meta", "You: "), it.feedback));
  return el;
}

/**
 * The "now playing" dock (above the composer) for the active proposal: the code is typed live into the file
 * (InlineStage); the dock mirrors it with state, progress, transport, the current line's caption and the decisions.
 */
export function renderNowPlaying(it: ProposalItem, ctx: Ctx, position: { index: number; count: number }): HTMLElement {
  const dock = h("div", "np");
  const decide = (decision: ProposalDecision): void => post({ type: "proposal", proposalId: it.proposalId, decision });
  const typedAll = it.typed >= it.total;
  const where = it.line ? `${it.relPath}:${it.line}` : it.relPath;
  const [stateText, stateCls] = it.queued
    ? ["QUEUED", "off"]
    : !it.live
      ? ["YOUR TURN", "turn"]
      : it.editing
        ? ["EDITING", "turn"]
        : typedAll
          ? ["YOUR TURN", "turn"]
          : it.paused
            ? ["PAUSED", "off"]
            : ["LIVE", "live"];
  dock.append(
    h(
      "div",
      "np-top",
      h("span", `np-state st-${stateCls}`, h("span", "np-dot"), stateText),
      h("span", "np-label", "NOW PLAYING"),
      h("span", "spacer"),
      h("span", "np-rev", `rev ${it.rev}${it.changed ? ` · ${it.changed} changed` : ""}`),
    ),
    h("div", "np-title", h("span", "sym", `${it.symbol}()`), h("span", "meta", ` ${it.change}${position.count > 1 ? ` · ${position.index}/${position.count}` : ""}`)),
  );

  if (it.live && !it.queued) {
    const fill = h("i");
    fill.style.width = `${it.total ? Math.round((it.typed / it.total) * 100) : 100}%`;
    dock.append(h("div", "np-bar", fill));
    const playing = !it.paused && !typedAll;
    const speed = (f: number): HTMLButtonElement => btn(`${f}x`, `seg${it.speed === f ? " on" : ""}`, () => decide({ op: "speed", factor: f }), `${f}x typing speed`);
    dock.append(
      h(
        "div",
        "np-tr",
        btn(icon("prev", true), "tp", () => decide({ op: "rewind" }), "Rewind (Alt+[)"),
        playing ? btn(icon("pause"), "tp", () => decide({ op: "pause" }), "Pause") : btn(icon("play", true), "tp", () => decide({ op: "resume" }), "Resume"),
        btn(icon("next", true), "tp", () => decide({ op: "skip" }), "Type the rest (Alt+])"),
        h("span", "segs", speed(1), speed(3)),
        h("span", "spacer"),
        h("span", "np-meta", `L${it.typed}/${it.total}`),
      ),
    );
    if (it.caption) dock.append(h("div", "np-cap", h("span", "lno", `L${it.typed}`), h("span", "", it.caption)));
  } else if (it.queued) dock.append(h("div", "np-note", "Waits for the proposal before it."));
  else dock.append(h("div", "np-note warn", it.notLive ?? "Not shown in the editor."));

  if (!it.queued) {
    const waiting = !it.live || typedAll || it.editing;
    const go = clickable(h("div", `np-go${waiting ? " wait" : ""}`, h("span", "", waiting ? `Waiting for you in ${where}` : `Typing into ${where}`), icon("arrow")), () => decide({ op: "reveal" }));
    go.title = "Show it in the editor";
    dock.append(go);
  }

  if (it.explanation) {
    const whyKey = uk(it.key, "why");
    const open = getBool(whyKey);
    const why = h("div", `np-why${open ? " open" : ""}`);
    why.append(renderMarkdown(it.explanation, { post }));
    why.addEventListener("click", () => {
      setUi(whyKey, !open);
      ctx.rerender(it.key);
    });
    dock.append(why);
  }

  const editingKey = uk(it.key, "editing");
  const rejectingKey = uk(it.key, "rejecting");
  const codeKey = uk(it.key, "code");
  const fbKey = uk(it.key, "feedback");
  const showCodeKey = uk(it.key, "showCode");
  const toggle = (key: string, value: boolean, focusKey?: string): void => {
    setUi(key, value);
    ctx.rerender(it.key);
    if (focusKey) document.querySelector<HTMLElement>(`[data-ui="${CSS.escape(focusKey)}"]`)?.focus();
  };

  if (getBool(editingKey)) {
    const ta = draftArea(codeKey, it.code, "", Math.min(16, Math.max(4, it.code.split("\n").length)));
    ta.classList.add("code-edit");
    ta.spellcheck = false;
    dock.append(
      ta,
      h(
        "div",
        "np-actions",
        btn("Approve edited", "primary", () => decide({ op: "edit", code: ta.value })),
        btn("Cancel", "secondary", () => {
          clearUi(codeKey);
          toggle(editingKey, false);
        }),
      ),
    );
    return dock;
  }

  // the code itself is in the editor when live; otherwise it is shown here
  const showCode = !it.live || getBool(showCodeKey);
  if (it.live && !it.queued && it.notes.length) dock.append(btn(showCode ? "Hide line notes" : `Line notes (${it.notes.length})`, "link-btn np-more", () => toggle(showCodeKey, !showCode)));
  if (showCode) {
    if (!it.live) dock.append(codeBlock(it.code, it.language, { post }));
    if (it.notes.length) {
      const list = h("div", "line-notes");
      for (const n of it.notes) list.append(h("div", "line-note", h("span", "lno", `L${n.line}`), h("span", "", n.note)));
      dock.append(list);
    }
  }

  if (getBool(rejectingKey)) {
    const ta = draftArea(fbKey, "", "Why? omc revises the proposal from this (required)", 2);
    const err = h("div", "form-error");
    dock.append(
      ta,
      err,
      h(
        "div",
        "np-actions",
        btn("Send", "danger", () => {
          const feedback = ta.value.trim();
          if (!feedback) {
            err.textContent = "Say why, so omc can revise it.";
            ta.focus();
            return;
          }
          decide({ op: "reject", feedback });
        }),
        btn("Cancel", "secondary", () => toggle(rejectingKey, false)),
      ),
    );
    return dock;
  }

  if (it.queued) return dock;
  dock.append(
    h(
      "div",
      "np-actions",
      btn(h("span", "", it.editing ? "Approve edited" : "Approve", h("kbd", "", "Ctrl+↵")), "primary", () => decide({ op: "approve" }), "Approve (Ctrl+Enter in the editor)"),
      it.live ? btn("Edit in file", "secondary", () => decide({ op: "editInPlace" })) : btn("Edit…", "secondary", () => toggle(editingKey, true, codeKey)),
      btn("Reject…", "secondary ghost-danger", () => toggle(rejectingKey, true, fbKey), "Reject with a reason (Alt+R in the editor)"),
    ),
  );
  if (it.live) dock.append(h("div", "np-hint", h("kbd", "", "Alt+X"), " object to a line · ", h("kbd", "", "Alt+R"), " reject · ", h("kbd", "", "Alt+]"), " type the rest"));
  return dock;
}
