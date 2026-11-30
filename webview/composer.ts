// Prompt composer: attachments, auto-growing textarea, slash/@file completion, config selects, send/stop.

import type { Attachment, ConfigOptionView, Meta } from "../src/shared/protocol.js";
import { btn, h, icon } from "./dom.js";
import { getDraft, setDraft } from "./ui.js";
import { post } from "./vscode.js";

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const FILE_DEBOUNCE_MS = 120;

interface CompletionEntry {
  label: string;
  hint?: string;
  desc?: string;
  tag?: string;
  insert: string;
}

interface Completion {
  kind: "slash" | "file";
  entries: CompletionEntry[];
  index: number;
  /** replaced range in the textarea */
  start: number;
  end: number;
  query: string;
  loading: boolean;
}

function imageExt(mime: string): string {
  const sub = mime.split("/")[1] ?? "png";
  return sub === "jpeg" ? "jpg" : sub.replace(/\+.*$/, "");
}

function readAsBase64(file: Blob): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const r = new FileReader();
  r.addEventListener("load", () => {
    const res = typeof r.result === "string" ? r.result : "";
    resolve(res.slice(res.indexOf(",") + 1));
  });
  r.addEventListener("error", () => reject(r.error ?? new Error("read failed")));
  r.readAsDataURL(file);
  return promise;
}

export class Composer {
  readonly el: HTMLElement;
  private readonly ta: HTMLTextAreaElement;
  private readonly chips: HTMLElement;
  private readonly error: HTMLElement;
  private readonly popup: HTMLElement;
  private readonly selects: HTMLElement;
  private readonly sendSlot: HTMLElement;
  private attachments: Attachment[] = [];
  private meta: Meta | null = null;
  private configSig = "";
  private busyShown: boolean | null = null;
  private completion: Completion | null = null;
  private fileReq = 0;
  private fileTimer = 0;
  private errorTimer = 0;

  constructor() {
    this.ta = h("textarea", "prompt-input");
    this.ta.rows = 1;
    this.ta.value = getDraft();
    this.ta.setAttribute("aria-label", "Message omc");
    this.chips = h("div", "chips");
    this.error = h("div", "composer-error");
    this.popup = h("div", "completion");
    this.popup.hidden = true;
    this.selects = h("div", "selects");
    this.sendSlot = h("div", "send-slot");
    const attach = btn(icon("image"), "icon-btn", () => post({ type: "pickImage" }), "Attach image");
    const toolbar = h("div", "toolbar", this.selects, h("span", "spacer"), attach, this.sendSlot);
    const box = h("div", "composer-box", this.chips, this.ta, toolbar);
    this.el = h("div", "composer", this.popup, this.error, box);

    this.ta.addEventListener("input", () => {
      setDraft(this.ta.value);
      this.autoGrow();
      this.updateCompletion();
    });
    this.ta.addEventListener("keydown", (e) => this.onKey(e));
    this.ta.addEventListener("click", () => this.updateCompletion());
    this.ta.addEventListener("blur", () => window.setTimeout(() => this.closeCompletion(), 150));
    this.ta.addEventListener("paste", (e) => this.onPaste(e));
    box.addEventListener("dragover", (e) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files")) {
        e.preventDefault();
        box.classList.add("drop");
      }
    });
    box.addEventListener("dragleave", () => box.classList.remove("drop"));
    box.addEventListener("drop", (e) => {
      box.classList.remove("drop");
      const files = e.dataTransfer ? Array.from(e.dataTransfer.files).filter((f) => f.type.startsWith("image/")) : [];
      if (files.length === 0) return;
      e.preventDefault();
      for (const f of files) void this.addImageFile(f, f.name);
    });
    // Clicking the box (outside controls) focuses the textarea.
    box.addEventListener("mousedown", (e) => {
      if (e.target === box) {
        e.preventDefault();
        this.ta.focus();
      }
    });
    this.renderSend();
    requestAnimationFrame(() => this.autoGrow());
  }

  setMeta(meta: Meta): void {
    this.meta = meta;
    if (this.busyShown !== meta.busy) {
      this.busyShown = meta.busy;
      this.ta.placeholder = meta.busy ? "Steer omc…  (Esc stops)" : "Ask omc…  ( / commands, @ files )";
      this.renderSend();
    }
    const wanted = ["mode", "model", "thinking"];
    const opts = wanted.map((id) => meta.configOptions.find((o) => o.id === id)).filter((o): o is ConfigOptionView => o !== undefined);
    const sig = JSON.stringify(opts);
    if (sig !== this.configSig) {
      this.configSig = sig;
      this.selects.replaceChildren(...opts.map((o) => this.select(o)));
    }
  }

  focus(): void {
    this.ta.focus();
  }

  insertText(text: string): void {
    const s = this.ta.selectionStart;
    const e = this.ta.selectionEnd;
    this.ta.setRangeText(text, s, e, "end");
    setDraft(this.ta.value);
    this.autoGrow();
    this.ta.focus();
  }

  addAttachment(a: Attachment): void {
    this.attachments.push(a);
    this.renderChips();
  }

  onFileMatches(requestId: number, files: string[]): void {
    const c = this.completion;
    if (!c || c.kind !== "file" || requestId !== this.fileReq) return;
    c.loading = false;
    c.entries = files.map((f) => ({ label: f, insert: `@${/\s/.test(f) ? `"${f}"` : f} ` }));
    c.index = 0;
    this.renderCompletion();
  }

  // ---------------------------------------------------------------- internals

  private select(o: ConfigOptionView): HTMLSelectElement {
    const sel = h("select", `cfg cfg-${o.id}`);
    sel.title = o.name;
    sel.setAttribute("aria-label", o.name);
    for (const opt of o.options) {
      const el = h("option", "", opt.name);
      el.value = opt.value;
      if (opt.description) el.title = opt.description;
      el.selected = opt.value === o.currentValue;
      sel.append(el);
    }
    sel.addEventListener("change", () => post({ type: "setConfig", configId: o.id, value: sel.value }));
    return sel;
  }

  private renderSend(): void {
    const busy = this.meta?.busy ?? false;
    this.sendSlot.replaceChildren(
      busy ? btn(icon("stop", true), "icon-btn stop", () => post({ type: "cancel" }), "Stop (Esc)") : btn(icon("send"), "icon-btn send", () => this.send(), "Send (Enter)"),
    );
  }

  private autoGrow(): void {
    const max = Math.max(120, window.innerHeight * 0.4);
    this.ta.style.height = "auto";
    this.ta.style.height = `${Math.min(this.ta.scrollHeight, max)}px`;
    this.ta.style.overflowY = this.ta.scrollHeight > max ? "auto" : "hidden";
  }

  private showError(msg: string): void {
    this.error.textContent = msg;
    window.clearTimeout(this.errorTimer);
    this.errorTimer = window.setTimeout(() => (this.error.textContent = ""), 6000);
  }

  private send(): void {
    const text = this.ta.value.replace(/^\s*\n/, "").trimEnd();
    if (text.trim() === "" && this.attachments.length === 0) return;
    post({ type: "send", text, attachments: this.attachments });
    this.attachments = [];
    this.renderChips();
    this.ta.value = "";
    setDraft("");
    this.autoGrow();
    this.closeCompletion();
  }

  private onKey(e: KeyboardEvent): void {
    if (e.isComposing) return;
    const c = this.completion;
    if (c && !this.popup.hidden) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (c.entries.length) {
          e.preventDefault();
          const d = e.key === "ArrowDown" ? 1 : -1;
          c.index = (c.index + d + c.entries.length) % c.entries.length;
          this.renderCompletion();
        }
        return;
      }
      if ((e.key === "Tab" || e.key === "Enter") && !e.shiftKey && c.entries.length) {
        e.preventDefault();
        this.accept(c.entries[c.index]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.closeCompletion();
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      this.send();
      return;
    }
    if (e.key === "Escape" && this.meta?.busy) {
      e.preventDefault();
      post({ type: "cancel" });
      return;
    }
    if (e.key === "ArrowUp" && this.ta.value === "" && (this.meta?.queue.length ?? 0) > 0) {
      e.preventDefault();
      post({ type: "dequeue" });
    }
  }

  private onPaste(e: ClipboardEvent): void {
    const dt = e.clipboardData;
    if (!dt) return;
    const files: File[] = [];
    let hasText = false;
    for (const item of Array.from(dt.items)) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) files.push(f);
      } else if (item.kind === "string" && item.type === "text/plain") hasText = true;
    }
    if (files.length === 0) return;
    if (!hasText) e.preventDefault();
    for (const f of files) void this.addImageFile(f, `pasted-image.${imageExt(f.type)}`);
  }

  private async addImageFile(file: File, name: string): Promise<void> {
    if (file.size > MAX_IMAGE_BYTES) {
      this.showError(`Image file too large: ${name} exceeds 20 MB limit.`);
      return;
    }
    try {
      const data = await readAsBase64(file);
      this.addAttachment({ kind: "image", data, mimeType: file.type || "image/png", name });
    } catch (err) {
      this.showError(`Could not read ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private renderChips(): void {
    let imageNo = 0;
    const chips = this.attachments.map((a, idx) => {
      const remove = btn("×", "chip-x", () => {
        this.attachments.splice(idx, 1);
        this.renderChips();
        this.ta.focus();
      }, "Remove attachment");
      if (a.kind === "image") {
        imageNo++;
        const preview = h("img", "chip-preview");
        preview.src = `data:${a.mimeType};base64,${a.data}`;
        preview.alt = a.name;
        return h("span", "chip image", `📷 #${imageNo} ${a.name}`, preview, remove);
      }
      const chip = h("span", "chip resource", a.label, remove);
      chip.title = a.uri;
      return chip;
    });
    this.chips.replaceChildren(...chips);
    this.chips.hidden = chips.length === 0;
  }

  // ---------------------------------------------------------------- completion

  private updateCompletion(): void {
    const v = this.ta.value;
    const caret = this.ta.selectionStart;
    if (caret !== this.ta.selectionEnd) return this.closeCompletion();
    const before = v.slice(0, caret);

    if (v.startsWith("/") && !/\s/.test(before)) {
      const q = before.slice(1).toLowerCase();
      const ws = v.search(/\s/);
      const end = ws < 0 ? v.length : ws;
      const cmds = this.meta?.commands ?? [];
      const starts = cmds.filter((c) => c.name.toLowerCase().startsWith(q));
      const contains = cmds.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q));
      const entries = [...starts, ...contains].slice(0, 60).map((c) => ({
        label: `/${c.name}`,
        hint: c.hint,
        desc: c.description,
        tag: c.source === "tui" ? "TUI" : undefined,
        insert: `/${c.name} `,
      }));
      if (entries.length === 0) return this.closeCompletion();
      const prev = this.completion;
      const index = prev && prev.kind === "slash" && prev.query === q ? Math.min(prev.index, entries.length - 1) : 0;
      this.completion = { kind: "slash", entries, index, start: 0, end, query: q, loading: false };
      this.renderCompletion();
      return;
    }

    const m = /(?:^|\s)@([^\s@"]*)$/.exec(before);
    if (m) {
      const query = m[1];
      const start = caret - query.length - 1;
      const rest = /^[^\s]*/.exec(v.slice(caret));
      const end = caret + (rest ? rest[0].length : 0);
      const prev = this.completion;
      if (prev && prev.kind === "file") {
        prev.start = start;
        prev.end = end;
        if (prev.query === query) return;
        prev.query = query;
        prev.loading = true;
        window.clearTimeout(this.fileTimer);
        this.fileTimer = window.setTimeout(() => this.requestFiles(query), FILE_DEBOUNCE_MS);
        this.renderCompletion();
        return;
      }
      this.completion = { kind: "file", entries: [], index: 0, start, end, query, loading: true };
      this.requestFiles(query);
      this.renderCompletion();
      return;
    }
    this.closeCompletion();
  }

  private requestFiles(query: string): void {
    this.fileReq++;
    post({ type: "findFiles", requestId: this.fileReq, query });
  }

  private accept(entry: CompletionEntry): void {
    const c = this.completion;
    if (!c) return;
    this.ta.setRangeText(entry.insert, c.start, c.end, "end");
    setDraft(this.ta.value);
    this.closeCompletion();
    this.autoGrow();
    this.ta.focus();
  }

  private closeCompletion(): void {
    window.clearTimeout(this.fileTimer);
    this.completion = null;
    this.popup.hidden = true;
    this.popup.replaceChildren();
  }

  private renderCompletion(): void {
    const c = this.completion;
    if (!c) return this.closeCompletion();
    const rows: HTMLElement[] = [];
    if (c.entries.length === 0) {
      rows.push(h("div", "completion-empty", c.loading ? "Searching files…" : "No matching files"));
    }
    c.entries.forEach((entry, i) => {
      const row = h(
        "div",
        `completion-row${i === c.index ? " selected" : ""}`,
        h("span", "c-label", entry.label),
        entry.hint ? h("span", "c-hint", ` ${entry.hint}`) : null,
        entry.tag ? h("span", "c-tag", entry.tag) : null,
        entry.desc ? h("span", "c-desc", entry.desc) : null,
      );
      row.addEventListener("mousedown", (e) => {
        e.preventDefault();
        this.accept(entry);
      });
      rows.push(row);
    });
    this.popup.replaceChildren(...rows);
    this.popup.hidden = false;
    this.popup.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
  }
}
