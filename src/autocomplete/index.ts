// AI autocomplete: when the user pauses while typing, the code around the cursor goes to a hidden fork of the current
// chat (src/autocomplete/shadow.ts) and the answer comes back as VS Code inline ghost text (Tab accepts). Only typing
// triggers it: clicking or moving around cancels. Cmd+; Cmd+; (Ctrl+; Ctrl+;) asks right away, with the marked
// code as the focus. Whether a suggestion was taken goes back to the fork with the next request.
import * as path from "node:path";
import * as vscode from "vscode";
import { settings } from "../config";
import { buildCompletionPrompt, parseCompletion } from "./prompt";
import { deleteForkFile, SHADOW_FORKS_KEY as FORKS_KEY, type ShadowConfig, ShadowSession } from "./shadow";

const BEFORE_LINES = 150;
const BEFORE_CHARS = 12_000;
const AFTER_LINES = 50;
const AFTER_CHARS = 4_000;
/** a selection change this long after the last edit is the user moving around, not the cursor following typing */
const NAVIGATION_MS = 80;

export interface AutocompleteHost {
  /** the chat session to fork, and whether a turn is running there */
  chat(): { sessionId?: string; folder?: string; busy: boolean; items: number };
  /** documents Pair Programming is typing into (never complete those) */
  isStaged(doc: vscode.TextDocument): boolean;
  log(line: string): void;
}

interface Suggestion {
  id: number;
  uri: string;
  anchor: vscode.Position;
  text: string;
}

export class Autocomplete implements vscode.InlineCompletionItemProvider, vscode.Disposable {
  private readonly subs: vscode.Disposable[] = [];
  private readonly shadow: ShadowSession;
  private readonly status = vscode.window.createStatusBarItem("omcode.autocomplete", vscode.StatusBarAlignment.Right, 101);
  private timer?: NodeJS.Timeout;
  private inflight?: AbortController;
  private lastEdit = 0;
  private suggestion?: Suggestion;
  private previous?: { text: string; accepted: boolean };
  private seq = 0;
  /** the chat's item count when it was last idle: forks follow finished turns, not a turn in progress */
  private chatVersion = 0;

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly host: AutocompleteHost,
  ) {
    this.shadow = new ShadowSession(
      (l) => host.log(l),
      (id, cwd) => void ctx.globalState.update(FORKS_KEY, [...this.forks().filter((f) => f.id !== id), { id, cwd }]),
      (id) => void ctx.globalState.update(FORKS_KEY, this.forks().filter((f) => f.id !== id)),
    );
    this.status.name = "OMCode Autocomplete";
    this.cleanLeftovers();
    this.subs.push(
      this.status,
      vscode.languages.registerInlineCompletionItemProvider([{ scheme: "file" }, { scheme: "untitled" }], this),
      vscode.workspace.onDidChangeTextDocument((e) => this.onEdit(e)),
      vscode.window.onDidChangeTextEditorSelection((e) => this.onSelection(e)),
      vscode.commands.registerCommand("omcode.autocomplete.trigger", () => this.manual()),
      vscode.commands.registerCommand("omcode.autocomplete.accepted", (id: number) => this.accepted(id)),
    );
  }

  /** Fork ids this extension created (the session picker hides them). */
  forks(): { id: string; cwd: string }[] {
    return this.ctx.globalState.get<{ id: string; cwd: string }[]>(FORKS_KEY) ?? [];
  }

  /** Forks left behind by a previous run (crash, reload) are deleted at startup. */
  private cleanLeftovers(): void {
    const agentDir = settings().agentDir;
    for (const f of this.forks()) {
      try {
        deleteForkFile(f.id, f.cwd, agentDir);
      } catch (e) {
        this.host.log(`autocomplete: could not delete fork ${f.id}: ${String(e)}`);
      }
    }
    void this.ctx.globalState.update(FORKS_KEY, []);
  }

  private config(folder: string): ShadowConfig {
    const s = settings(folder);
    const c = vscode.workspace.getConfiguration("omcode.autocomplete", vscode.Uri.file(folder));
    return { omcPath: s.omcPath, extraArgs: s.extraArgs, agentDir: s.agentDir, cwd: folder, model: c.get<string>("model", ""), thinking: c.get<string>("thinking", "off") };
  }

  private enabled(doc: vscode.TextDocument): boolean {
    return vscode.workspace.getConfiguration("omcode.autocomplete", doc.uri).get<boolean>("enabled", true);
  }

  // ───────────────────────── triggers ─────────────────────────

  private onEdit(e: vscode.TextDocumentChangeEvent): void {
    const ed = vscode.window.activeTextEditor;
    if (!ed || e.document !== ed.document || !e.contentChanges.length) return;
    if (e.reason !== undefined) return; // undo / redo
    const doc = e.document;
    if (doc.uri.scheme !== "file" && doc.uri.scheme !== "untitled") return;
    // typed by the user, not a Pair Programming stage (whether it is a disk reload is known when the timer fires:
    // isDirty flips in a second change event after the first keystroke on a clean buffer)
    if (!this.enabled(doc) || this.host.isStaged(doc)) return;
    this.lastEdit = Date.now();
    // where the cursor lands after this change (the selection event comes after the document event)
    const ch = e.contentChanges[e.contentChanges.length - 1];
    const caret = doc.positionAt(doc.offsetAt(ch.range.start) + ch.text.length);
    // typing through the ghost text keeps it (typing all of it is accepting it); anything else starts over
    const s = this.suggestion;
    const typed = s ? this.typedThrough(doc, caret) : undefined;
    if (s && typed !== undefined && typed.length === s.text.length) this.accepted(s.id);
    else if (s && typed === undefined) this.retire();
    this.inflight?.abort();
    clearTimeout(this.timer);
    const delay = Math.max(200, vscode.workspace.getConfiguration("omcode.autocomplete", doc.uri).get<number>("delay", 1500));
    this.timer = setTimeout(() => {
      const now = vscode.window.activeTextEditor;
      // typing leaves the buffer dirty; a reload from disk does not
      if (now?.document === doc && now.selection.isEmpty && doc.isDirty) void this.request(now, false);
    }, delay);
  }

  private onSelection(e: vscode.TextEditorSelectionChangeEvent): void {
    if (e.textEditor !== vscode.window.activeTextEditor) return;
    if (Date.now() - this.lastEdit < NAVIGATION_MS) return; // the cursor following the typing
    // clicking or moving around: no completion
    clearTimeout(this.timer);
    this.inflight?.abort();
    if (this.suggestion && this.typedThrough(e.textEditor.document, e.selections[0].active) === undefined) this.retire();
  }

  /** Cmd+; Cmd+;: complete now; marked code becomes the focus and the cursor moves to its end. */
  private async manual(): Promise<void> {
    const ed = vscode.window.activeTextEditor;
    if (!ed) return;
    let focus: string | undefined;
    if (!ed.selection.isEmpty) {
      focus = ed.document.getText(ed.selection);
      const end = ed.selection.end;
      this.lastEdit = Date.now(); // this collapse is ours, not the user moving away
      ed.selection = new vscode.Selection(end, end); // ghost text only shows at an empty selection
    }
    clearTimeout(this.timer);
    this.retire();
    await this.request(ed, true, focus);
  }

  // ───────────────────────── request ─────────────────────────

  private async request(ed: vscode.TextEditor, manual: boolean, focus?: string): Promise<void> {
    const chat = this.host.chat();
    if (!chat.busy) this.chatVersion = chat.items;
    if (!chat.sessionId || !chat.folder) {
      if (manual) void vscode.window.showInformationMessage("Autocomplete forks the OMCode chat: open the chat first.");
      return;
    }
    const doc = ed.document;
    const pos = ed.selection.active;
    const version = doc.version;
    const before = doc.getText(new vscode.Range(Math.max(0, pos.line - BEFORE_LINES), 0, pos.line, pos.character)).slice(-BEFORE_CHARS);
    const last = Math.min(doc.lineCount - 1, pos.line + AFTER_LINES);
    const after = doc.getText(new vscode.Range(pos, doc.lineAt(last).range.end)).slice(0, AFTER_CHARS);
    const line = doc.lineAt(pos.line).text;
    const rel = doc.uri.scheme === "file" ? path.relative(chat.folder, doc.uri.fsPath) || path.basename(doc.uri.fsPath) : doc.uri.toString();
    const prompt = buildCompletionPrompt({ path: rel, language: doc.languageId, prefix: before, suffix: after, focus, manual, previous: this.previous });
    this.previous = undefined;

    this.inflight?.abort();
    const ac = new AbortController();
    this.inflight = ac;
    const id = ++this.seq;
    this.status.text = "$(loading~spin) completing";
    this.status.tooltip = "OMCode autocomplete is asking the shadow session";
    this.status.show();
    try {
      const raw = await this.shadow.ask(this.config(chat.folder), chat.sessionId, this.chatVersion, prompt, ac.signal);
      const now = vscode.window.activeTextEditor;
      // the user moved on while it was thinking
      if (ac.signal.aborted || now?.document !== doc || doc.version !== version || !now.selection.active.isEqual(pos)) return;
      const text = parseCompletion(raw, { linePrefix: line.slice(0, pos.character), lineSuffix: line.slice(pos.character) });
      if (!text) {
        if (manual) vscode.window.setStatusBarMessage("$(circle-slash) OMCode: no completion here", 2500);
        return;
      }
      this.suggestion = { id, uri: doc.uri.toString(), anchor: pos, text };
      await vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
    } catch (e) {
      if (!ac.signal.aborted && !(e instanceof Error && e.message === "aborted")) this.host.log(`autocomplete: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (this.inflight === ac) {
        this.inflight = undefined;
        this.status.hide();
      }
    }
  }

  // ───────────────────────── ghost text ─────────────────────────

  /** The text typed since the suggestion's anchor, when it is a prefix of (or all of) the suggestion. */
  private typedThrough(doc: vscode.TextDocument, pos: vscode.Position): string | undefined {
    const s = this.suggestion;
    if (!s || doc.uri.toString() !== s.uri || pos.isBefore(s.anchor)) return undefined;
    const typed = doc.getText(new vscode.Range(s.anchor, pos));
    return s.text.startsWith(typed) ? typed : undefined;
  }

  provideInlineCompletionItems(doc: vscode.TextDocument, pos: vscode.Position): vscode.InlineCompletionItem[] {
    const s = this.suggestion;
    if (!s) return [];
    const typed = this.typedThrough(doc, pos);
    if (typed === undefined || typed.length >= s.text.length) return [];
    const item = new vscode.InlineCompletionItem(s.text.slice(typed.length), new vscode.Range(pos, pos));
    item.command = { command: "omcode.autocomplete.accepted", title: "Accepted", arguments: [s.id] };
    return [item];
  }

  private accepted(id: number): void {
    const s = this.suggestion;
    if (!s || s.id !== id) return;
    this.previous = { text: s.text, accepted: true };
    this.suggestion = undefined;
  }

  /** Drop the current suggestion; the fork hears it was not taken with the next request. */
  private retire(): void {
    if (this.suggestion) this.previous = { text: this.suggestion.text, accepted: false };
    this.suggestion = undefined;
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.inflight?.abort();
    const folder = this.host.chat().folder;
    void this.shadow.dispose(folder ? { cwd: folder, agentDir: settings(folder).agentDir } : undefined);
    for (const s of this.subs) s.dispose();
  }
}
