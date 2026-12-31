// OMCode chat webview entry: owns the transcript state and the chrome around it (header, banners, todo panel,
// queue band, composer, status line).

import type { ChatItem, HostMessage, Meta } from "../src/shared/protocol.js";
import { renderItem } from "./cards.js";
import { renderNowPlaying } from "./pair.js";
import { Hub } from "./hub.js";
import { Composer } from "./composer.js";
import { btn, clickable, h, icon } from "./dom.js";
import { getBool, loadUi, pruneUi, setUi, uk } from "./ui.js";
import { post } from "./vscode.js";
import { type Ctx, spinner, statusIcon } from "./widgets.js";

loadUi();

const app = document.getElementById("app") ?? document.body.appendChild(h("div"));
app.classList.add("omc-app");

const header = h("div", "header");
const banner = h("div", "banner");
const items = h("div", "items");
const working = h("div", "working");
const empty = h("div", "empty-state");
const scroller = h("div", "transcript", items, working, empty);
const todoPanel = h("div", "todo-panel");
const queueBand = h("div", "queue-band");
const pill = h("div", "wait-pill");
const goalBar = h("div", "goal-slot");
const dock = h("div", "np-slot");
const composer = new Composer();
const status = h("div", "status-line");
// the Hub (models, usage, providers) replaces the transcript area while open; the composer stays
const hub = new Hub((open) => {
  app.classList.toggle("hub-open", open);
  if (!open) composer.focus();
});
app.replaceChildren(header, banner, hub.el, scroller, todoPanel, queueBand, pill, goalBar, dock, composer.el, status);
goalBar.hidden = true;
pill.hidden = true;
dock.hidden = true;

let state: ChatItem[] = [];
const byKey = new Map<string, ChatItem>();
const els = new Map<string, HTMLElement>();
let meta: Meta | null = null;

// ------------------------------------------------------------------ scrolling

let stick = true;
scroller.addEventListener("scroll", () => {
  stick = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;
});
function followBottom(): void {
  if (stick) scroller.scrollTop = scroller.scrollHeight;
}
new ResizeObserver(followBottom).observe(items);

// ------------------------------------------------------------------ rendering

function relPath(path: string): string {
  const cwd = meta?.cwd;
  if (!cwd) return path;
  const base = cwd.replace(/[\\/]+$/, "");
  if (path.startsWith(base) && (path[base.length] === "/" || path[base.length] === "\\")) return path.slice(base.length + 1);
  return path;
}

const ctx: Ctx = {
  rerender(key: string): void {
    if (key === dockKey) renderDock();
    const item = byKey.get(key);
    const old = els.get(key);
    if (!item || !old) return;
    swap(old, render(item));
    groupReads();
  },
  rel: relPath,
};

function render(item: ChatItem): HTMLElement {
  const el = renderItem(item, ctx);
  els.set(item.key, el);
  return el;
}

/** Replace a card, keeping keyboard focus and caret in the field that had it. */
function swap(old: HTMLElement, next: HTMLElement): void {
  const active = document.activeElement;
  let focusKey: string | undefined;
  let selStart: number | null = null;
  let selEnd: number | null = null;
  if ((active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) && old.contains(active) && active.dataset.ui) {
    focusKey = active.dataset.ui;
    try {
      selStart = active.selectionStart;
      selEnd = active.selectionEnd;
    } catch {
      // number inputs have no selection
    }
  }
  old.replaceWith(next);
  if (!focusKey) return;
  const target = next.querySelector(`[data-ui="${CSS.escape(focusKey)}"]`);
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
    target.focus();
    if (selStart !== null && selEnd !== null) {
      try {
        target.setSelectionRange(selStart, selEnd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Agent activity log: adjacent read/search rows collapse into one line, `Read 3 files · 1 search ›`, that expands to
 * the list (each read row peeks the file on hover). Nothing here ever touches the editor.
 */
function groupReads(): void {
  let run: { el: HTMLElement; key: string; search: boolean; running: boolean }[] = [];
  const flush = (): void => {
    const grouped = run.length > 1;
    const openKey = grouped ? uk(run[0].key, "activityOpen") : "";
    const open = grouped && getBool(openKey);
    const reads = run.filter((r) => !r.search).length;
    const searches = run.length - reads;
    const running = run.some((r) => r.running);
    run.forEach((r, i) => {
      const el = r.el;
      el.classList.toggle("read-run", grouped);
      el.classList.toggle("read-run-first", grouped && i === 0);
      el.classList.toggle("read-run-last", grouped && i === run.length - 1);
      el.classList.toggle("activity-hidden", grouped && !open);
      let label = el.querySelector<HTMLElement>(":scope > .read-group-label");
      if (grouped && i === 0) {
        if (!label) {
          label = h("div", "read-group-label");
          el.prepend(label);
        }
        const parts = [reads ? `Read ${reads} file${reads === 1 ? "" : "s"}` : "", searches ? `${searches} search${searches === 1 ? "" : "es"}` : ""].filter(Boolean);
        const sig = `${open}|${running}|${parts.join(" · ")}`;
        if (label.dataset.sig !== sig) {
          label.dataset.sig = sig;
          label.className = `read-group-label act-row toggle ${open ? "open" : "closed"}`;
          label.replaceChildren(statusIcon(running ? "in_progress" : "completed", "file"), h("span", "verb", parts.join(" · ")), h("span", "chev", icon("chevron")));
        }
        label.onclick = () => {
          setUi(openKey, !open);
          groupReads();
        };
      } else if (label) {
        label.replaceChildren();
        delete label.dataset.sig;
        label.onclick = null;
      }
    });
    run = [];
  };
  for (const it of state) {
    const el = els.get(it.key);
    const search = !!el?.classList.contains("tool-search");
    if (it.kind === "tool" && el && (el.classList.contains("tool-read") || search)) run.push({ el, key: it.key, search, running: it.status === "in_progress" || it.status === "pending" });
    else flush();
  }
  flush();
}

function reset(next: ChatItem[]): void {
  state = next.slice();
  byKey.clear();
  els.clear();
  for (const it of state) byKey.set(it.key, it);
  pruneUi(new Set(byKey.keys()));
  const frag = document.createDocumentFragment();
  for (const it of state) frag.append(render(it));
  items.replaceChildren(frag);
  groupReads();
  renderDock();
  stick = true;
}

function patch(upserts: ChatItem[], removes: string[]): void {
  if (removes.length) {
    const gone = new Set(removes);
    for (const key of gone) {
      els.get(key)?.remove();
      els.delete(key);
      byKey.delete(key);
    }
    state = state.filter((it) => !gone.has(it.key));
  }
  for (const it of upserts) {
    const old = els.get(it.key);
    if (byKey.has(it.key) && old) {
      const idx = state.findIndex((x) => x.key === it.key);
      state[idx] = it;
      byKey.set(it.key, it);
      swap(old, render(it));
    } else {
      state.push(it);
      byKey.set(it.key, it);
      const el = render(it);
      el.classList.add("enter");
      items.append(el);
    }
  }
  groupReads();
  renderDock();
}

type ProposalItem = Extract<ChatItem, { kind: "proposal" }>;
type ReviewItem = Extract<ChatItem, { kind: "review" }>;
let dockKey = "";

/**
 * Pair chrome above the composer: the now-playing dock for the active High proposal, and a "Waiting for you in
 * file:line →" pill for a pending review (its card may be scrolled away).
 */
function renderDock(): void {
  const proposals = state.filter((i): i is ProposalItem => i.kind === "proposal" && i.state === "pending");
  const active = proposals.find((p) => !p.queued) ?? proposals[0];
  if (!active) {
    dockKey = "";
    dock.hidden = true;
    dock.replaceChildren();
  } else {
    const next = renderNowPlaying(active, ctx, { index: proposals.indexOf(active) + 1, count: proposals.length });
    const old = dock.firstElementChild;
    if (old instanceof HTMLElement && dockKey === active.key) swap(old, next);
    else dock.replaceChildren(next);
    dockKey = active.key;
    dock.hidden = false;
  }

  const review = state.find((i): i is ReviewItem => i.kind === "review" && i.state === "pending");
  pill.hidden = !review;
  if (!review) {
    pill.replaceChildren();
    delete pill.dataset.sig;
    return;
  }
  const hunk = review.hunks.find((x) => x.state === "pending" && !x.auto) ?? review.hunks[0];
  const line = hunk ? hunk.newStart + 1 : undefined;
  const where = line ? `${review.relPath}:${line}` : review.relPath;
  const sig = `${review.key}|${where}`;
  if (pill.dataset.sig === sig) return;
  pill.dataset.sig = sig;
  const el = clickable(h("div", "pill-btn", h("span", "np-dot"), h("span", "", `Waiting for you in ${where}`), icon("arrow")), () => {
    els.get(review.key)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    post(line ? { type: "openFile", path: review.path, line } : { type: "openFile", path: review.path });
  });
  el.title = "Show the change in the editor";
  pill.replaceChildren(el);
}

// ------------------------------------------------------------------ chrome

const PAIR_LABEL: Record<string, string> = { simple: "Simple", medium: "Medium", high: "High" };
const command = (cmd: string): void => post({ type: "command", command: cmd });

function renderHeader(m: Meta): void {
  const title = clickable(h("span", "title", m.title || "New session"), () => command("omcode.sessions"));
  title.title = "Switch session";
  const badges = h("div", "badges");
  if (m.pairLevel !== "off") badges.append(btn(`Pair: ${PAIR_LABEL[m.pairLevel] ?? m.pairLevel}`, "badge pair", () => command("omcode.setPairLevel"), "Change pair programming level"));
  if (m.mode === "plan") badges.append(btn("Plan", "badge plan", () => command("omcode.togglePlanMode"), "Leave plan mode"));
  // New / History / TUI / Hub live in the view's title bar (package.json view/title menu)
  header.replaceChildren(title, badges, h("span", "spacer"));
}

function renderBanner(m: Meta): boolean {
  const actions = (...b: HTMLButtonElement[]): HTMLElement => h("div", "banner-actions", ...b);
  let content: HTMLElement[] = [];
  switch (m.connection) {
    case "starting":
      content = [h("div", "banner-text", spinner(), ` ${m.connectionDetail ?? "Starting omc…"}`)];
      break;
    case "noomc":
      content = [
        h("div", "banner-text err", "Could not set up omc"),
        h("pre", "banner-detail", m.connectionDetail ?? ""),
        actions(btn("Try Again", "primary", () => command("omcode.restart")), btn("Show Log", "secondary", () => command("omcode.showLog"))),
      ];
      break;
    case "nofolder":
      content = [h("div", "banner-text", "Open a folder to use OMCode."), actions(btn("Open Folder", "primary", () => command("vscode.openFolder")))];
      break;
    case "crashed":
      content = [
        h("div", "banner-text err", "omc exited"),
        m.connectionDetail ? h("pre", "banner-detail", m.connectionDetail) : h("span"),
        actions(btn("Restart", "primary", () => command("omcode.restart")), btn("Show Log", "secondary", () => command("omcode.showLog"))),
      ];
      break;
    case "tui":
      content = [h("div", "banner-text", "Session is open in the omc TUI."), actions(btn("Reopen here", "primary", () => command("omcode.reopenFromTui")))];
      break;
    case "stopped":
      content = [h("div", "banner-text", "omc is not running."), actions(btn("Restart", "primary", () => command("omcode.restart")))];
      break;
    case "ready":
      break;
  }
  banner.replaceChildren(...content);
  banner.hidden = content.length === 0;
  banner.className = `banner conn-${m.connection}`;
  // Transcript stays visible when ready, and under the crash banner.
  return m.connection === "ready" || m.connection === "crashed";
}

function renderTodos(m: Meta): void {
  todoPanel.hidden = m.todos.length === 0;
  if (todoPanel.hidden) return;
  const key = uk("$global", "todosCollapsed");
  const collapsed = getBool(key);
  const done = m.todos.filter((t) => t.status === "completed").length;
  const head = h("div", `todo-head toggle ${collapsed ? "closed" : "open"}`, h("span", "", "Todos"), h("span", "dim", ` ${done}/${m.todos.length}`));
  head.addEventListener("click", () => {
    setUi(key, !collapsed);
    renderTodos(m);
  });
  const list = h("div", "todo-list");
  if (!collapsed) {
    for (const t of m.todos) {
      const glyph = t.status === "completed" ? "☑" : t.status === "in_progress" ? "◐" : "☐";
      list.append(h("div", `todo todo-${t.status}`, h("span", "todo-glyph", glyph + " "), h("span", "todo-text", t.content)));
    }
  }
  todoPanel.replaceChildren(head, list);
}

function tokensShort(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : String(n);
}

/** Goal mode strip above the composer: status, objective, spend, and the controls (they run the /goal commands). */
function renderGoal(m: Meta): void {
  const g = m.goal;
  const sig = JSON.stringify(g ?? null);
  if (goalBar.dataset.sig === sig) return;
  goalBar.dataset.sig = sig;
  goalBar.hidden = !g;
  if (!g) {
    goalBar.replaceChildren();
    return;
  }
  const run = (cmd: string): void => post({ type: "send", text: cmd, attachments: [] });
  const label: Record<string, [string, string]> = { active: ["GOAL", "live"], paused: ["PAUSED", "off"], "budget-limited": ["BUDGET SPENT", "turn"] };
  const [text, cls] = label[g.status] ?? [g.status.toUpperCase(), "off"];
  const mins = Math.floor(g.timeUsedSeconds / 60);
  const spend = `${tokensShort(g.tokensUsed)}${g.tokenBudget ? ` / ${tokensShort(g.tokenBudget)}` : ""} tokens · ${mins ? `${mins}m ` : ""}${g.timeUsedSeconds % 60}s · ${g.continuations} turn${g.continuations === 1 ? "" : "s"}`;
  const openKey = uk("$global", "goalOpen");
  const objective = h("div", `goal-obj${getBool(openKey) ? " open" : ""}`, g.objective);
  objective.addEventListener("click", () => {
    setUi(openKey, !getBool(openKey));
    objective.classList.toggle("open");
  });
  const bar = g.tokenBudget ? h("div", "np-bar", h("i")) : null;
  if (bar) (bar.firstChild as HTMLElement).style.width = `${Math.min(100, Math.round((g.tokensUsed / g.tokenBudget) * 100))}%`;
  goalBar.replaceChildren(
    h(
      "div",
      "goal",
      h(
        "div",
        "np-top",
        h("span", `np-state st-${cls}`, h("span", "np-dot"), text),
        h("span", "goal-spend", spend),
        h("span", "spacer"),
        g.status === "active"
          ? btn(icon("pause"), "tp", () => run("/goal pause"), "Pause the goal")
          : btn(icon("play", true), "tp", () => run("/goal resume"), "Resume the goal"),
        btn(icon("close"), "tp", () => run("/goal drop"), "Drop the goal"),
      ),
      objective,
      bar,
    ),
  );
}

function renderQueue(m: Meta): void {
  queueBand.hidden = m.queue.length === 0;
  if (queueBand.hidden) return;
  const rows = m.queue.map((q, i) => h("div", "queue-row", `${i + 1}. ${q.replace(/\r?\n/g, " ↵ ")}`));
  queueBand.replaceChildren(h("div", "queue-head", h("span", "", `Queued · ${m.queue.length}`), h("span", "spacer"), h("span", "dim", "↑ to edit")), ...rows);
}

function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 100_000 ? 1 : 0).replace(/\.0$/, "")}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

function renderStatus(m: Meta): void {
  const segs: string[] = [];
  const model = m.configOptions.find((o) => o.id === "model");
  const thinking = m.configOptions.find((o) => o.id === "thinking");
  if (model) {
    const name = (model.options.find((o) => o.value === model.currentValue)?.name ?? model.currentValue).replace(/^Claude\s+/, "");
    segs.push(thinking ? `${name} ${thinking.currentValue}` : name);
  } else if (thinking) segs.push(thinking.currentValue);
  if (m.mode === "plan") segs.push("Plan");
  if (m.pairLevel !== "off") segs.push(`Pair: ${PAIR_LABEL[m.pairLevel] ?? m.pairLevel}`);
  if (m.cwdLabel) segs.push(m.cwdLabel);
  if (m.usage && m.usage.size > 0) segs.push(`${Math.round((m.usage.used / m.usage.size) * 100)}% (${formatTokens(m.usage.used)}/${formatTokens(m.usage.size)})`);
  if (m.usage?.costUSD !== undefined) segs.push(`$${m.usage.costUSD.toFixed(2)}`);
  if (m.compacting) segs.push("compacting…");
  status.textContent = segs.join(" · ");
  status.title = m.omcVersion ? `omc ${m.omcVersion}` : "";
}

/** "Working…" line while busy, unless the streaming assistant message already shows progress or omc waits for the
 * user (a pending card, the dock or the pill says so); welcome when empty. */
function renderActivity(): void {
  const m = meta;
  const last = state[state.length - 1];
  const streaming = last?.kind === "assistant" && last.streaming && (last.text !== "" || last.thinking.trim() !== "");
  const waiting = state.some((i) => (i.kind === "proposal" || i.kind === "review" || i.kind === "permission" || i.kind === "planReview" || i.kind === "elicitation") && i.state === "pending");
  const showWorking = !!m && m.busy && m.connection === "ready" && !streaming && !waiting;
  working.hidden = !showWorking;
  if (showWorking && !working.firstChild) working.replaceChildren(h("span", "np-dot"), h("span", "shimmer", "Working…"));
  else if (!showWorking) working.replaceChildren();
  const showEmpty = !!m && m.connection === "ready" && state.length === 0 && !m.busy;
  empty.hidden = !showEmpty;
  if (showEmpty && !empty.firstChild) {
    empty.replaceChildren(
      h("div", "empty-logo", icon("sparkle")),
      h("div", "empty-title", "What are we building?"),
      h("div", "empty-hints", h("span", "", h("kbd", "", "/"), " commands"), h("span", "", h("kbd", "", "@"), " files"), h("span", "", "paste images")),
    );
  }
}

function applyMeta(m: Meta): void {
  meta = m;
  renderHeader(m);
  const showTranscript = renderBanner(m);
  scroller.hidden = !showTranscript;
  app.dataset.connection = m.connection;
  renderTodos(m);
  renderQueue(m);
  renderGoal(m);
  composer.setMeta(m);
  renderStatus(m);
  hub.setMeta(m);
}

// ------------------------------------------------------------------ messages

function isHostMessage(v: unknown): v is HostMessage {
  return typeof v === "object" && v !== null && typeof (v as { type?: unknown }).type === "string";
}

window.addEventListener("message", (e: MessageEvent<unknown>) => {
  const msg = e.data;
  if (!isHostMessage(msg)) return;
  switch (msg.type) {
    case "reset":
      applyMeta(msg.meta);
      reset(msg.items);
      break;
    case "patch":
      if (msg.meta) applyMeta(msg.meta);
      patch(msg.upserts, msg.removes);
      break;
    case "focusComposer":
      composer.focus();
      return;
    case "insertText":
      composer.insertText(msg.text);
      return;
    case "addAttachment":
      composer.addAttachment(msg.attachment);
      return;
    case "fileMatches":
      composer.onFileMatches(msg.requestId, msg.files);
      return;
    case "hubOpen":
      hub.open(msg.tab);
      return;
    case "hubData":
      hub.setData(msg.data);
      return;
  }
  renderActivity();
  followBottom();
});

window.addEventListener("error", (e) => post({ type: "error", message: `${e.message} (${e.filename}:${e.lineno})` }));

// Ctrl+. (Cmd+. on macOS) goes back to the editor; the same key in the editor comes here (package.json keybinding).
// Handled in the webview because a focused webview does not reliably reach the workbench's when-clauses.
const isMac = navigator.platform.toLowerCase().includes("mac");
window.addEventListener(
  "keydown",
  (e) => {
    if (e.key !== "." || e.altKey || e.shiftKey || !(isMac ? e.metaKey : e.ctrlKey)) return;
    e.preventDefault();
    e.stopPropagation();
    post({ type: "command", command: "workbench.action.focusActiveEditorGroup" });
  },
  true,
);

post({ type: "ready" });
composer.focus();
