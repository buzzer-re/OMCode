// Transcript item renderers (one element per ChatItem).

import type { ChatItem, FormField } from "../src/shared/protocol.js";
import { btn, h, icon } from "./dom.js";
import { highlight } from "./highlight.js";
import { renderMarkdown } from "./markdown.js";
import { renderProposal, renderReview } from "./pair.js";
import { renderTool } from "./tools.js";
import { getBool, getStr, getStrArr, hasUi, setUi, uk } from "./ui.js";
import { post } from "./vscode.js";
import { type Ctx, draftArea, fileLink, thumbs } from "./widgets.js";

type Of<K extends ChatItem["kind"]> = Extract<ChatItem, { kind: K }>;

const md = (text: string, cls = "md"): HTMLElement => {
  const el = h("div", cls);
  el.append(renderMarkdown(text, { post }));
  return el;
};

export function renderItem(item: ChatItem, ctx: Ctx): HTMLElement {
  let el: HTMLElement;
  switch (item.kind) {
    case "user":
      el = renderUser(item);
      break;
    case "assistant":
      el = renderAssistant(item);
      break;
    case "tool":
      el = renderTool(item, ctx);
      break;
    case "notice":
      el = renderNotice(item);
      break;
    case "permission":
      el = renderPermission(item);
      break;
    case "elicitation":
      el = renderElicitation(item);
      break;
    case "planReview":
      el = renderPlanReview(item, ctx);
      break;
    case "review":
      el = renderReview(item, ctx);
      break;
    case "proposal":
      el = renderProposal(item, ctx);
      break;
    case "changes":
      el = renderChanges(item, ctx);
      break;
  }
  el.dataset.key = item.key;
  return el;
}

function renderUser(it: Of<"user">): HTMLElement {
  const bubble = h("div", "bubble");
  if (it.text) bubble.append(h("div", "user-text", it.text));
  if (it.images.length) bubble.append(thumbs(it.images));
  const el = h("div", `item user${it.queued ? " queued" : ""}`, bubble);
  if (it.queued) bubble.append(h("div", "queued-tag", "queued"));
  return el;
}

/** Descend into the last text-bearing block so the streaming cursor sits at the end of the text. */
function appendCursor(root: HTMLElement): void {
  const descend = new Set(["P", "UL", "OL", "LI", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6", "DIV", "PRE", "CODE"]);
  let node: Element = root;
  for (;;) {
    const last: Element | null = node.lastElementChild;
    if (!last || !descend.has(last.tagName)) break;
    node = last;
  }
  node.append(h("span", "cursor"));
}

function thoughtLabel(it: Of<"assistant">): string {
  if (it.thinkingMs === undefined) return "Thought";
  const s = Math.round(it.thinkingMs / 1000);
  return s < 60 ? `Thought for ${s}s` : `Thought for ${Math.floor(s / 60)}m ${s % 60}s`;
}

function renderAssistant(it: Of<"assistant">): HTMLElement {
  const el = h("div", `item assistant${it.streaming ? " streaming" : ""}`);
  if (it.thinking.trim()) {
    const det = h("details", "thinking");
    const openKey = uk(it.key, "thinking");
    det.open = getBool(openKey);
    const live = it.streaming && !it.text;
    det.append(h("summary", "", h("span", live ? "shimmer" : "", live ? "Thinking…" : thoughtLabel(it)), h("span", "chev", icon("chevron"))), h("div", "thinking-body", it.thinking));
    det.addEventListener("toggle", () => setUi(openKey, det.open));
    el.append(det);
  }
  if (it.text) {
    const body = md(it.text);
    if (it.streaming) appendCursor(body);
    el.append(body);
  }
  if (it.text && !it.streaming) {
    el.append(btn(icon("copy"), "copy-msg icon-btn", () => post({ type: "copy", text: it.text }), "Copy message"));
  }
  return el;
}

function renderNotice(it: Of<"notice">): HTMLElement {
  const el = h("div", `item notice lvl-${it.level}`, h("span", "notice-text", it.text));
  for (const a of it.actions ?? []) {
    el.append(btn(a.label, "mini-btn", () => post(a.args ? { type: "command", command: a.command, args: a.args } : { type: "command", command: a.command })));
  }
  return el;
}

function renderPermission(it: Of<"permission">): HTMLElement {
  const pending = it.state === "pending";
  const card = h("div", `item card permission${pending ? " blocking" : " done"}`);
  card.append(h("div", "card-head", h("span", "card-ic", icon(it.command ? "terminal" : "tool")), h("span", "card-title", it.pair ? "Run this command?" : "Allow tool?")));
  if (it.title) card.append(h("div", "card-sub", it.title));
  if (it.command) card.append(h("pre", "cmd-block", h("span", "prompt", "$ "), highlight(it.command, "sh")));
  if (pending) {
    const actions = h("div", "card-actions");
    for (const o of it.options) {
      const b = btn(o.name, o.kind.startsWith("allow") ? "primary" : "secondary", () => {
        for (const x of actions.querySelectorAll("button")) x.disabled = true;
        post({ type: "permission", requestKey: it.requestKey, optionId: o.optionId });
      });
      actions.append(b);
    }
    card.append(actions);
  } else {
    card.append(h("div", "answer dim", it.state === "cancelled" ? "cancelled" : (it.answer ?? "answered")));
  }
  return card;
}

// ------------------------------------------------------------------ elicitation

function fieldLabel(f: FormField): HTMLElement {
  const required = f.kind !== "checkbox" && f.kind !== "yesno" && f.required;
  return h("div", "field-title", f.title, required ? h("span", "req", " *") : null);
}

function renderElicitation(it: Of<"elicitation">): HTMLElement {
  const pending = it.state === "pending";
  const card = h("div", `item card elicitation${pending ? " blocking" : " done"}`);
  card.append(md(it.message));
  if (!pending) {
    card.append(h("div", "answer dim", it.state === "submitted" ? "Submitted" : "Cancelled"));
    return card;
  }

  const errors = new Map<string, HTMLElement>();
  const form = h("div", "form");

  for (const f of it.fields) {
    const key = uk(it.key, `f:${f.name}`);
    const field = h("div", `field field-${f.kind}`);
    const err = h("div", "form-error");
    errors.set(f.name, err);
    switch (f.kind) {
      case "radio": {
        field.append(fieldLabel(f));
        const cur = hasUi(key) ? getStr(key) : f.value;
        for (const o of f.options) {
          const inp = h("input");
          inp.type = "radio";
          inp.name = `${it.requestKey}::${f.name}`;
          inp.value = o.value;
          inp.checked = cur === o.value;
          inp.addEventListener("change", () => inp.checked && setUi(key, o.value));
          field.append(h("label", "opt", inp, " ", o.label));
        }
        break;
      }
      case "checkboxes": {
        field.append(fieldLabel(f));
        const cur = new Set(getStrArr(key, f.value));
        for (const o of f.options) {
          const inp = h("input");
          inp.type = "checkbox";
          inp.checked = cur.has(o.value);
          inp.addEventListener("change", () => {
            const set = new Set(getStrArr(key, f.value));
            if (inp.checked) set.add(o.value);
            else set.delete(o.value);
            setUi(key, f.options.map((x) => x.value).filter((v) => set.has(v)));
          });
          field.append(h("label", "opt", inp, " ", o.label));
        }
        break;
      }
      case "checkbox": {
        const inp = h("input");
        inp.type = "checkbox";
        inp.checked = getBool(key, f.value);
        inp.addEventListener("change", () => setUi(key, inp.checked));
        field.append(h("label", "opt", inp, " ", f.title));
        break;
      }
      case "yesno": {
        field.append(fieldLabel(f));
        if (f.description) field.append(h("div", "field-desc dim", f.description));
        for (const [value, label] of [["yes", "Yes"], ["no", "No"], ["", "Skip"]]) {
          const inp = h("input");
          inp.type = "radio";
          inp.name = `${it.requestKey}::${f.name}`;
          inp.checked = getStr(key) === value;
          inp.addEventListener("change", () => inp.checked && setUi(key, value));
          field.append(h("label", "opt", inp, " ", label));
        }
        break;
      }
      case "number": {
        field.append(fieldLabel(f));
        const inp = h("input", "num");
        inp.type = "number";
        if (f.min !== undefined) inp.min = String(f.min);
        if (f.max !== undefined) inp.max = String(f.max);
        inp.step = f.integer ? "1" : "any";
        inp.value = hasUi(key) ? getStr(key) : String(f.value);
        inp.dataset.ui = key;
        inp.addEventListener("input", () => setUi(key, inp.value));
        field.append(inp);
        break;
      }
      case "text": {
        const inp = h("input", "text");
        inp.type = "text";
        inp.value = hasUi(key) ? getStr(key) : f.value;
        inp.dataset.ui = key;
        inp.addEventListener("input", () => setUi(key, inp.value));
        if (f.other) {
          field.classList.add("field-other");
          inp.placeholder = f.description ?? "";
          field.append(h("label", "other-label", "Other: ", inp));
        } else {
          field.append(fieldLabel(f));
          if (f.description) field.append(h("div", "field-desc dim", f.description));
          field.append(inp);
        }
        break;
      }
    }
    field.append(err);
    form.append(field);
  }
  card.append(form);

  const actions = h("div", "card-actions");
  const submit = btn("Submit", "primary", () => {
    const content: Record<string, unknown> = {};
    let ok = true;
    for (const f of it.fields) {
      const key = uk(it.key, `f:${f.name}`);
      const err = errors.get(f.name);
      let msg = "";
      switch (f.kind) {
        case "radio": {
          const v = hasUi(key) ? getStr(key) : f.value;
          if (v) content[f.name] = v;
          else if (f.required) msg = "Please choose an option.";
          break;
        }
        case "checkboxes": {
          const v = getStrArr(key, f.value);
          if (f.required && v.length === 0) msg = "Please select at least one option.";
          else content[f.name] = v;
          break;
        }
        case "checkbox":
          content[f.name] = getBool(key, f.value);
          break;
        case "yesno": {
          const v = getStr(key);
          if (v) content[f.name] = v === "yes";
          break;
        }
        case "number": {
          const raw = (hasUi(key) ? getStr(key) : String(f.value)).trim();
          if (raw === "") {
            if (f.required) msg = "A number is required.";
            break;
          }
          const n = Number(raw);
          if (!Number.isFinite(n)) msg = "Enter a valid number.";
          else if (f.integer && !Number.isInteger(n)) msg = "Enter a whole number.";
          else if (f.min !== undefined && n < f.min) msg = `Must be at least ${f.min}.`;
          else if (f.max !== undefined && n > f.max) msg = `Must be at most ${f.max}.`;
          else content[f.name] = n;
          break;
        }
        case "text": {
          const v = (hasUi(key) ? getStr(key) : f.value).trim();
          if (v) content[f.name] = v;
          else if (f.required) msg = "This field is required.";
          break;
        }
      }
      if (err) err.textContent = msg;
      if (msg) ok = false;
    }
    if (!ok) return;
    for (const b of actions.querySelectorAll("button")) b.disabled = true;
    post({ type: "elicitation", requestKey: it.requestKey, action: "accept", content });
  });
  const cancel = btn("Cancel", "secondary", () => {
    for (const b of actions.querySelectorAll("button")) b.disabled = true;
    post({ type: "elicitation", requestKey: it.requestKey, action: "cancel" });
  });
  actions.append(submit, cancel);
  card.append(actions);
  return card;
}

// ------------------------------------------------------------------ plan review

function renderPlanReview(it: Of<"planReview">, ctx: Ctx): HTMLElement {
  const pending = it.state === "pending";
  const card = h("div", `item card plan-review${pending ? " blocking" : " done"}`);
  const head = h("div", "card-head", h("span", "card-ic", icon("list")), h("span", "card-title", "Plan ready for review"), h("span", "spacer"));
  if (it.planPath) head.append(fileLink(ctx, it.planPath, undefined, "Open plan"));
  card.append(head);
  card.append(md(it.message));
  if (!pending) {
    const result = it.state === "approved" ? "Approved — executing" : it.state === "refined" ? "Sent back for refinement" : "Cancelled";
    card.append(h("div", "answer dim", result));
    return card;
  }
  const ta = draftArea(uk(it.key, "feedback"), "", "Feedback (optional for approve, guides refinement)", 2);
  const actions = h("div", "card-actions");
  const send = (choice: "approve" | "refine"): void => {
    for (const b of actions.querySelectorAll("button")) b.disabled = true;
    post({ type: "planReview", requestKey: it.requestKey, choice, feedback: ta.value.trim() });
  };
  actions.append(btn("Approve and execute", "primary", () => send("approve")), btn("Refine plan", "secondary", () => send("refine")));
  card.append(ta, actions);
  return card;
}

// ------------------------------------------------------------------ changes footer

function renderChanges(it: Of<"changes">, ctx: Ctx): HTMLElement {
  const el = h("div", "item changes");
  const head = h("div", "changes-head", h("span", "card-ic", icon("diff")), h("span", "", `${it.files.length} file${it.files.length === 1 ? "" : "s"} changed`), h("span", "spacer"));
  head.append(btn("Review", "mini-btn", () => post({ type: "command", command: "omcode.reviewTurnChanges" }), "Review this turn's changes"));
  el.append(head);
  const list = h("div", "changes-list");
  for (const f of it.files) {
    list.append(h("div", "change-row", fileLink(ctx, f.path, undefined, f.relPath), h("span", "counts", h("span", "add-c", `+${f.added}`), h("span", "del-c", `−${f.removed}`))));
  }
  el.append(list);
  return el;
}
