// Pair Programming reviews: every file omc wants to write waits here for the user's decision. The change is typed
// into the real file's editor buffer at the changed lines (removed lines struck through, added lines appearing one
// by one), with CodeLens actions on every hunk and inline comment threads; the same review is a card in the chat.
// The buffer is reverted when the user decides; only the editor bridge writes to disk. When the buffer cannot be
// used, a read-only proposed copy opens instead.
import * as path from "node:path";
import * as vscode from "vscode";
import type { SnapshotStore } from "../bridge/snapshots";
import { SNAPSHOT_SCHEME } from "../bridge/snapshots";
import type { ChatModel } from "../session/model";
import type { ChatItem, HunkView, PairLevel, ReviewDecision } from "../shared/protocol";
import { applyHunks, diffHunks, splitLines, type Hunk } from "./diff";
import type { LineComments } from "./comments";
import type { ProposalStore } from "./proposals";
import { InlineStage, type AutosaveGuard, type StageBlock, type StageOptions } from "./stage";

export type ReviewOutcome = { write: string | null; reply: "ok" | { reject: string } };

export interface ReviewHost {
  model: ChatModel;
  flush(): void;
  focusChat(): void;
  cwd(): string | undefined;
}

type ReviewItem = Extract<ChatItem, { kind: "review" }>;

interface Review {
  id: number;
  key: string;
  path: string;
  oldText: string | null;
  newText: string;
  hunks: Hunk[];
  granularity: "file" | "hunk";
  oldUri: vscode.Uri;
  newUri: vscode.Uri;
  resolve: (o: ReviewOutcome) => void;
  done: boolean;
  /** typed into the real buffer; undefined: shown in the read-only proposed copy */
  stage?: InlineStage;
  blocks: Map<number, StageBlock>;
}

export interface ReviewInfo {
  reviewId: number;
  path: string;
  hunkIds: number[];
}

const stripEol = (l: string) => l.replace(/\r?\n$/, "");
const firstLines = (lines: string[], n: number) =>
  lines.slice(0, n).map((l) => `\n    + ${stripEol(l)}`).join("") + (lines.length > n ? `\n    + … (${lines.length - n} more lines)` : "");

export class PairGate implements vscode.CodeLensProvider, vscode.Disposable {
  private seq = 0;
  private current?: Review;
  private readonly lensChanged = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.lensChanged.event;
  private readonly waiters: ((r: ReviewInfo) => void)[] = [];
  private readonly subs: vscode.Disposable[] = [];
  private readonly decoPending = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor("diffEditor.insertedLineBackground"),
    isWholeLine: true,
    overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.addedForeground"),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  private readonly decoApproved = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor("diffEditor.insertedTextBackground"),
    isWholeLine: true,
    borderColor: new vscode.ThemeColor("testing.iconPassed"),
    borderStyle: "solid",
    borderWidth: "0 0 0 3px",
  });
  private readonly decoRejected = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor("diffEditor.removedLineBackground"),
    isWholeLine: true,
    textDecoration: "line-through",
    opacity: "0.7",
  });
  private readonly decoRemoved = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderColor: new vscode.ThemeColor("editorOverviewRuler.deletedForeground"),
    borderStyle: "solid",
    borderWidth: "2px 0 0 0",
    overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.deletedForeground"),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });

  constructor(
    private readonly host: ReviewHost,
    private readonly snapshots: SnapshotStore,
    private readonly proposals: ProposalStore,
    private readonly guard: AutosaveGuard,
    private readonly stageOptions: () => StageOptions,
    private readonly comments: () => LineComments,
  ) {
    this.subs.push(vscode.window.onDidChangeVisibleTextEditors(() => this.decorate()));
  }

  dispose(): void {
    this.lensChanged.dispose();
    for (const s of this.subs) s.dispose();
    for (const d of [this.decoPending, this.decoApproved, this.decoRejected, this.decoRemoved]) d.dispose();
  }

  /** The review's staged buffer, when it is typed into the real file. */
  get stage(): InlineStage | undefined {
    return this.current && !this.current.done ? this.current.stage : undefined;
  }

  /** Ctrl+Enter: approve a whole-file review, submit a hunk review. */
  async primary(): Promise<void> {
    const r = this.current;
    if (!r || r.done) return;
    await this.decide(r.id, { op: r.granularity === "file" ? "approveAll" : "submit" });
  }

  get active(): boolean {
    return !!this.current && !this.current.done;
  }

  /** The file whose proposed content is on screen (reads of it must come from disk). */
  get reviewingPath(): string | undefined {
    return this.current && !this.current.done ? this.current.path : undefined;
  }

  /** Test hook: resolves with the pending review, or the next one. */
  whenReview(): Promise<ReviewInfo> {
    const r = this.current;
    if (r && !r.done) return Promise.resolve({ reviewId: r.id, path: r.path, hunkIds: r.hunks.map((h) => h.id) });
    const { promise, resolve } = Promise.withResolvers<ReviewInfo>();
    this.waiters.push(resolve);
    return promise;
  }

  async review(level: Exclude<PairLevel, "off">, file: string, oldText: string | null, newText: string): Promise<ReviewOutcome> {
    if (oldText === newText) return { write: null, reply: "ok" };
    const hunks = diffHunks(oldText, newText);
    if (!hunks.length) return { write: newText, reply: "ok" };
    const auto = level === "high" ? this.proposals.covered(file, hunks) : new Set<number>();
    if (level === "high" && auto.size === hunks.length) {
      this.host.model.notice("info", `✓ ${path.basename(file)}: ${hunks.length} hunk(s) matched approved proposals`);
      this.host.flush();
      return { write: newText, reply: "ok" };
    }
    const id = ++this.seq;
    const granularity = level === "simple" ? "file" : "hunk";
    const key = `rv:${id}`;
    const item: ReviewItem = {
      kind: "review",
      key,
      reviewId: id,
      path: file,
      relPath: this.rel(file),
      granularity,
      created: oldText === null,
      hunks: hunks.map((h) => ({ ...h, state: auto.has(h.id) ? "approved" : "pending", comment: "", auto: auto.has(h.id) })),
      subtitle: level === "high" ? "Not covered by an approved proposal" : undefined,
      state: "pending",
      comment: "",
      inline: false,
    };
    this.host.model.closeAssistant();
    this.host.model.upsert(item);
    this.host.flush();
    const { promise, resolve } = Promise.withResolvers<ReviewOutcome>();
    const r: Review = {
      id,
      key,
      path: file,
      oldText,
      newText,
      hunks,
      granularity,
      oldUri: this.snapshots.put("old", file, oldText ?? "", id),
      newUri: this.snapshots.put("proposed", file, newText, id),
      resolve,
      done: false,
      blocks: new Map(),
    };
    this.current = r;
    void vscode.commands.executeCommand("setContext", "omcode.reviewActive", true);
    this.lensChanged.fire();
    try {
      r.stage = await InlineStage.open(
        vscode.Uri.file(file),
        () =>
          hunks.map((h) => {
            const b: StageBlock = {
              id: h.id,
              oldStart: h.oldStart,
              oldLines: h.oldLines.map(stripEol),
              newLines: h.newLines.map(stripEol),
              notes: new Map(),
              changed: new Set(),
              state: auto.has(h.id) ? "approved" : "pending",
              auto: auto.has(h.id),
            };
            r.blocks.set(h.id, b);
            return b;
          }),
        { ...this.stageOptions(), dim: false },
        this.guard,
      );
    } catch (e) {
      this.host.model.notice("warning", `Could not stage the change in the editor: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (r.stage) {
      r.stage.onDidChange(() => this.lensChanged.fire());
      this.host.model.update(key, "review", (x) => (x.inline = true));
      this.host.flush();
    } else await this.openPreview(r);
    for (const w of this.waiters.splice(0)) w({ reviewId: id, path: file, hunkIds: hunks.map((h) => h.id) });
    return promise;
  }

  private rel(file: string): string {
    const cwd = this.host.cwd();
    const r = cwd ? path.relative(cwd, file) : "";
    return r && !r.startsWith("..") ? r : file;
  }

  /** Opens the proposed file at the first change, without taking focus from the chat. */
  private async openPreview(r: Review): Promise<void> {
    try {
      const doc = await vscode.workspace.openTextDocument(r.newUri);
      const lang = await this.languageFor(r.path);
      if (lang && doc.languageId !== lang) await vscode.languages.setTextDocumentLanguage(doc, lang).then(undefined, () => undefined);
      const ed = await vscode.window.showTextDocument(r.newUri, { preview: false, preserveFocus: true, viewColumn: vscode.ViewColumn.One });
      this.decorate();
      this.revealNext(ed, r);
    } catch (e) {
      this.host.model.notice("warning", `Could not open the proposed change: ${e instanceof Error ? e.message : String(e)}`);
      this.host.flush();
    }
  }

  private async languageFor(file: string): Promise<string | undefined> {
    const open = vscode.workspace.textDocuments.find((d) => d.uri.scheme === "file" && d.uri.fsPath === file);
    return open?.languageId;
  }

  private revealNext(ed: vscode.TextEditor, r: Review): void {
    const it = this.item(r);
    const h = it?.hunks.find((x) => x.state === "pending") ?? it?.hunks[0];
    if (!h) return;
    const start = Math.max(0, Math.min(h.newStart, ed.document.lineCount - 1));
    const end = Math.max(start, Math.min(h.newStart + Math.max(h.newLines.length, 1) - 1, ed.document.lineCount - 1));
    ed.revealRange(new vscode.Range(start, 0, end, 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  private decorate(): void {
    const r = this.current;
    const it = r && !r.done ? this.item(r) : undefined;
    for (const ed of vscode.window.visibleTextEditors) {
      if (ed.document.uri.scheme !== SNAPSHOT_SCHEME) continue;
      const mine = !!r && !!it && ed.document.uri.toString() === r.newUri.toString();
      const pending: vscode.Range[] = [];
      const approved: vscode.Range[] = [];
      const rejected: vscode.Range[] = [];
      const removed: vscode.DecorationOptions[] = [];
      if (mine) {
        const last = ed.document.lineCount - 1;
        for (const h of it.hunks) {
          if (h.newLines.length) {
            const range = new vscode.Range(h.newStart, 0, h.newStart + h.newLines.length - 1, 0);
            (h.state === "approved" ? approved : h.state === "rejected" ? rejected : pending).push(range);
          }
          if (h.oldLines.length) {
            const line = Math.max(0, Math.min(h.newStart, last));
            const shown = h.oldLines.slice(0, 40).map(stripEol).join("\n");
            const hover = new vscode.MarkdownString();
            hover.appendMarkdown(`**Removed by hunk ${h.id}** (old lines ${h.oldStart + 1}-${h.oldStart + h.oldLines.length})\n`);
            hover.appendCodeblock(shown + (h.oldLines.length > 40 ? "\n…" : ""));
            removed.push({
              range: new vscode.Range(line, 0, line, 0),
              hoverMessage: hover,
              renderOptions: {
                after: {
                  contentText: `  ⊖ ${h.oldLines.length} line${h.oldLines.length === 1 ? "" : "s"} removed: ${stripEol(h.oldLines[0]).trim().slice(0, 60)}`,
                  color: new vscode.ThemeColor("editorOverviewRuler.deletedForeground"),
                  fontStyle: "italic",
                },
              },
            });
          }
        }
      }
      ed.setDecorations(this.decoPending, pending);
      ed.setDecorations(this.decoApproved, approved);
      ed.setDecorations(this.decoRejected, rejected);
      ed.setDecorations(this.decoRemoved, removed);
    }
  }

  private async openDiff(r: Review): Promise<void> {
    const title = `Pair review: ${path.basename(r.path)} (${r.hunks.length} hunk${r.hunks.length === 1 ? "" : "s"})`;
    await vscode.commands.executeCommand("vscode.diff", r.oldUri, r.newUri, title, {
      preview: false,
      preserveFocus: true,
      viewColumn: vscode.ViewColumn.Beside,
    });
  }

  private item(r: Review): ReviewItem | undefined {
    const it = this.host.model.get(r.key);
    return it?.kind === "review" ? it : undefined;
  }

  private hunkView(r: Review, id: number): HunkView | undefined {
    return this.item(r)?.hunks.find((h) => h.id === id);
  }

  /** All decisions funnel through here (webview, CodeLens, editor title, commands). */
  async decide(reviewId: number | undefined, d: ReviewDecision): Promise<void> {
    const r = this.current;
    if (!r || r.done || (reviewId !== undefined && reviewId !== r.id)) return;
    const it = this.item(r);
    if (!it) return;
    switch (d.op) {
      case "openDiff":
        await this.openDiff(r);
        return;
      case "hunk": {
        const h = this.hunkView(r, d.hunkId);
        if (!h || h.auto) return;
        h.state = d.decision === "approve" ? "approved" : "rejected";
        h.comment = d.decision === "reject" ? (d.comment ?? "").trim() : "";
        const sb = r.blocks.get(h.id);
        if (sb) r.stage?.setState(sb, h.state);
        if (r.granularity === "file") {
          it.comment = h.comment;
          await this.finish(r, d.decision === "approve" ? "approved" : "rejected");
          return;
        }
        break;
      }
      case "approveAll":
        for (const h of it.hunks) if (!h.auto) h.state = "approved";
        await this.finish(r, "approved");
        return;
      case "rejectAll":
        it.comment = (d.comment ?? "").trim();
        for (const h of it.hunks) {
          if (h.auto) continue;
          h.state = "rejected";
          h.comment = it.comment;
        }
        await this.finish(r, it.hunks.some((h) => h.state === "approved") ? "partial" : "rejected");
        return;
      case "submit": {
        if (it.hunks.some((h) => h.state === "pending")) {
          void vscode.window.showWarningMessage("Decide every hunk before submitting the review.");
          return;
        }
        const anyApproved = it.hunks.some((h) => h.state === "approved");
        await this.finish(r, it.hunks.every((h) => h.state === "approved") ? "approved" : anyApproved ? "partial" : "rejected");
        return;
      }
    }
    this.host.model.upsert(it);
    this.host.flush();
    this.lensChanged.fire();
    this.decorate();
    if (r.stage) {
      const next = it.hunks.find((h) => h.state === "pending");
      const sb = next && r.blocks.get(next.id);
      if (sb) r.stage.reveal(sb);
      return;
    }
    const ed = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === r.newUri.toString());
    if (ed) this.revealNext(ed, r);
  }

  private outcome(r: Review, it: ReviewItem, state: "approved" | "rejected" | "partial" | "stopped"): ReviewOutcome {
    const p = r.path;
    if (state === "stopped") return { write: null, reply: { reject: `Pair programming: the user stopped the turn; nothing was written to ${p}.` } };
    if (r.granularity === "file") {
      if (state === "approved") return { write: r.newText, reply: "ok" };
      return {
        write: null,
        reply: {
          reject:
            `Pair programming: the user rejected your change to ${p}. Nothing was written; the file on disk is unchanged.` +
            (it.comment ? `\nUser feedback: ${it.comment}` : "") +
            `\nRevise the change according to the feedback and try again.`,
        },
      };
    }
    const approved = new Set(it.hunks.filter((h) => h.state === "approved").map((h) => h.id));
    const m = r.hunks.length;
    if (approved.size === m) return { write: r.newText, reply: "ok" };
    const list =
      `\nRejected hunks:` +
      it.hunks
        .filter((h) => h.state === "rejected")
        .map((h) => {
          const src = r.hunks.find((x) => x.id === h.id)!;
          return (
            `\n- hunk ${h.id} (old lines ${src.oldStart + 1}-${src.oldStart + src.oldLines.length}, new lines ${src.newStart + 1}-${src.newStart + src.newLines.length}): ${h.comment || "no comment"}` +
            firstLines(src.newLines, 6)
          );
        })
        .join("");
    if (approved.size === 0) {
      return {
        write: null,
        reply: {
          reject: `Pair programming: the user rejected all ${m} hunk(s) of your change to ${p}. Nothing was written.${list}\nRevise the change according to the feedback and try again.`,
        },
      };
    }
    return {
      write: applyHunks(splitLines(r.oldText), r.hunks, approved),
      reply: {
        reject: `Pair programming: the user approved ${approved.size} of ${m} hunk(s) of your change to ${p}; only the approved hunks were written.${list}\nThe file on disk now differs from what you intended. Re-read ${p} before editing it again, then redo the rejected parts according to the feedback.`,
      },
    };
  }

  private async finish(r: Review, state: "approved" | "rejected" | "partial" | "stopped"): Promise<void> {
    const it = this.item(r)!;
    if (r.done) return;
    r.done = true;
    it.state = state;
    this.host.model.upsert(it);
    this.host.flush();
    const outcome = this.outcome(r, it, state);
    this.current = undefined;
    void vscode.commands.executeCommand("setContext", "omcode.reviewActive", false);
    this.lensChanged.fire();
    this.decorate();
    this.comments().clear();
    // the staged buffer must be back to the disk text before the bridge writes the approved result
    if (r.stage) await r.stage.close();
    await this.closeTabs(r);
    r.resolve(outcome);
  }

  private async closeTabs(r: Review): Promise<void> {
    const mine = (u: vscode.Uri) => u.toString() === r.newUri.toString() || u.toString() === r.oldUri.toString();
    const tabs = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .filter((t) => (t.input instanceof vscode.TabInputTextDiff && (mine(t.input.modified) || mine(t.input.original))) || (t.input instanceof vscode.TabInputText && mine(t.input.uri)));
    if (tabs.length) await vscode.window.tabGroups.close(tabs, true).then(undefined, () => undefined);
    this.snapshots.drop(r.oldUri);
    this.snapshots.drop(r.newUri);
  }

  /** Stop pressed, session closing or omc gone: resolve the pending review as stopped. */
  async settle(): Promise<void> {
    if (this.current && !this.current.done) await this.finish(this.current, "stopped");
  }

  /** Where inline comments may be started: the pending hunks of a review staged in the buffer. */
  ranges(doc: vscode.TextDocument): vscode.Range[] {
    const r = this.current;
    if (!r?.stage || r.done || r.stage.doc !== doc) return [];
    return [...r.blocks.values()].filter((b) => !b.auto && b.newLines.length + b.oldLines.length > 0).map((b) => r.stage!.rangeOf(b));
  }

  /** An inline comment on a staged hunk rejects it with that comment (simple: rejects the whole change). */
  onComment(uri: vscode.Uri, line: number, text: string): boolean {
    const r = this.current;
    if (!r?.stage || r.done || r.stage.uri.toString() !== uri.toString()) return false;
    const at = r.stage.lineAt(line);
    const hunkId = at?.block.id ?? [...r.blocks.values()].find((b) => !b.auto)?.id;
    if (hunkId === undefined) return false;
    void this.decide(r.id, { op: "hunk", hunkId, decision: "reject", comment: text });
    return true;
  }

  /** Opens a comment thread on the cursor's hunk (or the first pending one). */
  commentHunk(hunkId?: number): boolean {
    const r = this.current;
    if (!r?.stage || r.done) return false;
    const ed = vscode.window.activeTextEditor;
    let line = -1;
    if (hunkId !== undefined && r.blocks.get(hunkId)) line = r.stage.rangeOf(r.blocks.get(hunkId)!).start.line;
    else if (ed?.document === r.stage.doc && r.stage.lineAt(ed.selection.active.line)) line = ed.selection.active.line;
    else {
      const it = this.item(r);
      const first = it?.hunks.find((h) => h.state === "pending");
      const b = first && r.blocks.get(first.id);
      if (b) line = r.stage.rangeOf(b).start.line;
    }
    if (line < 0) return false;
    this.comments().openAt(r.stage.uri, line, "Why reject this hunk? (sent to omc)");
    return true;
  }

  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    const r = this.current;
    if (!r || r.done) return [];
    const staged = !!r.stage && r.stage.doc === doc;
    if (!staged && (doc.uri.scheme !== SNAPSHOT_SCHEME || doc.uri.toString() !== r.newUri.toString())) return [];
    const it = this.item(r);
    if (!it) return [];
    const firstLine = (h: HunkView) => {
      const b = r.blocks.get(h.id);
      if (staged && b && r.stage) return r.stage.rangeOf(b).start.line;
      return Math.max(0, Math.min(h.newStart, doc.lineCount - 1));
    };
    const topLine = staged ? Math.min(...it.hunks.filter((h) => !h.auto).map(firstLine)) : 0;
    const top = new vscode.Range(topLine, 0, topLine, 0);
    const lens = (range: vscode.Range, title: string, command = "", args: unknown[] = []) => new vscode.CodeLens(range, { title, command, arguments: args });
    const diff = lens(top, "Side-by-side diff", "omcode.pair.openDiff");
    const what = it.created ? `new file ${it.relPath}` : it.relPath;
    const typing = staged && r.stage && !r.stage.done ? [lens(top, `✦ omc writes ${what} · writing…`), lens(top, "⏭ Type the rest  Alt+]", "omcode.pair.skip")] : [];
    if (r.granularity === "file") {
      return [
        ...typing,
        lens(top, "✓ Approve  Ctrl+↵", "omcode.pair.approveAll"),
        lens(top, "✗ Reject…  Alt+R", staged ? "omcode.pair.rejectInline" : "omcode.pair.rejectAll"),
        diff,
      ];
    }
    const counts = { a: 0, r: 0, p: 0 };
    for (const h of it.hunks) counts[h.state === "approved" ? "a" : h.state === "rejected" ? "r" : "p"]++;
    const out: vscode.CodeLens[] = [...typing];
    for (const h of it.hunks) {
      const line = firstLine(h);
      const range = new vscode.Range(line, 0, line, 0);
      if (h.auto) {
        out.push(lens(range, `✓ hunk ${h.id} · covered by the approved proposal`));
        continue;
      }
      if (h.state !== "pending") out.push(lens(range, `${h.state === "approved" ? "✓" : "✗"} hunk ${h.id} ${h.state}${h.comment ? ` — ${h.comment}` : ""}`));
      else out.push(lens(range, `✦ hunk ${h.id}`));
      out.push(lens(range, "✓ Approve", "omcode.pair.decideHunk", [h.id, "approve"]));
      out.push(lens(range, "✗ Reject", "omcode.pair.decideHunk", [h.id, "reject"]));
      if (staged) out.push(lens(range, "💬 Comment", "omcode.pair.commentHunk", [h.id]));
    }
    // review-wide actions after the hunk actions, so a hunk starting on line 1 keeps its buttons in front
    out.push(
      lens(top, counts.p ? `Submit · ${counts.p} left` : "Submit  Ctrl+↵", "omcode.pair.submit"),
      lens(top, "Approve all", "omcode.pair.approveAll"),
      lens(top, "Reject all", "omcode.pair.rejectAll"),
      diff,
    );
    return out;
  }
}
