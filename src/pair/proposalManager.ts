// Pair Programming level High: each `mcp__omcode_propose` call is typed live into the real file at the place it
// will go, with the per-line notes beside it (InlineStage). The user approves, edits in place, objects to a line
// (inline comment) or rejects; the buffer is then reverted and the answer goes back to omc.
import * as path from "node:path";
import * as vscode from "vscode";
import type { ChatItem, ProposalDecision } from "../shared/protocol";
import type { LineComments } from "./comments";
import type { ToolResult } from "./mcpServer";
import { placeProposal } from "./placement";
import { parseProposalArgs, proposalText, type ProposalArgs, type ProposalStore } from "./proposals";
import type { ReviewHost } from "./review";
import { InlineStage, type AutosaveGuard, type StageBlock, type StageOptions } from "./stage";

type ProposalItem = Extract<ChatItem, { kind: "proposal" }>;

interface Pending {
  id: number;
  key: string;
  args: ProposalArgs;
  abs: string;
  codeLines: string[];
  rev: number;
  changed: Set<number>;
  resolve: (r: ToolResult) => void;
  stage?: InlineStage;
  block?: StageBlock;
  /** placement line (1-based) once staged */
  line?: number;
  notLive?: string;
}

const splitCode = (code: string) => {
  const lines = code.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
};

export class ProposalManager {
  private seq = 0;
  private readonly queue: Pending[] = [];
  private active?: Pending;
  /** last rejected revision per file+symbol, to number revisions and highlight what changed */
  private readonly history = new Map<string, { rev: number; lines: Set<string> }>();
  private readonly waiters: ((p: { proposalId: number; symbol: string }) => void)[] = [];
  private readonly lensChanged = new vscode.EventEmitter<void>();
  readonly onDidChangeLenses = this.lensChanged.event;

  constructor(
    private readonly host: ReviewHost,
    private readonly store: ProposalStore,
    private readonly guard: AutosaveGuard,
    private readonly stageOptions: () => StageOptions,
    private readonly comments: () => LineComments,
  ) {}

  whenProposal(): Promise<{ proposalId: number; symbol: string }> {
    const first = this.active ?? this.queue[0];
    if (first) return Promise.resolve({ proposalId: first.id, symbol: first.args.symbol });
    const { promise, resolve } = Promise.withResolvers<{ proposalId: number; symbol: string }>();
    this.waiters.push(resolve);
    return promise;
  }

  /** A proposal is waiting for the user. */
  get pending(): boolean {
    return !!this.active || this.queue.length > 0;
  }

  get stage(): InlineStage | undefined {
    return this.active?.stage;
  }

  /** Called by the MCP server for every `propose` tool call; resolves when the user decides. */
  async propose(raw: unknown): Promise<ToolResult> {
    const args = parseProposalArgs(raw);
    if (typeof args === "string") return { text: `Invalid proposal: ${args}`, isError: true };
    const id = ++this.seq;
    const cwd = this.host.cwd() ?? "";
    const abs = path.resolve(cwd, args.path);
    const rel = path.relative(cwd, abs);
    const codeLines = splitCode(args.code);
    const prev = this.history.get(`${abs}#${args.symbol}`);
    const changed = new Set<number>();
    if (prev) codeLines.forEach((l, i) => l.trim() && !prev.lines.has(l.trim()) && changed.add(i));
    const { promise, resolve } = Promise.withResolvers<ToolResult>();
    const p: Pending = { id, key: `pp:${id}`, args, abs, codeLines, rev: prev ? prev.rev + 1 : 1, changed, resolve };
    this.host.model.closeAssistant();
    this.host.model.upsert({
      kind: "proposal",
      key: p.key,
      proposalId: id,
      path: abs,
      relPath: rel && !rel.startsWith("..") ? rel : abs,
      symbol: args.symbol,
      change: args.change,
      code: args.code,
      explanation: args.explanation,
      language: path.extname(abs).slice(1),
      state: "pending",
      rev: p.rev,
      notes: args.notes ?? [],
      live: false,
      typed: 0,
      total: codeLines.length,
      typing: false,
      paused: false,
      speed: 1,
      editing: false,
      changed: changed.size,
      queued: !!this.active,
    });
    this.host.flush();
    this.queue.push(p);
    if (!this.active) await this.activateNext();
    for (const w of this.waiters.splice(0)) w({ proposalId: id, symbol: args.symbol });
    return promise;
  }

  private async activateNext(): Promise<void> {
    const p = this.queue.shift();
    this.active = p;
    void vscode.commands.executeCommand("setContext", "omcode.proposalActive", !!p);
    if (!p) return;
    this.host.focusChat();
    const notes = new Map((p.args.notes ?? []).map((n) => [n.line - 1, n.note] as [number, string]));
    try {
      p.stage = await InlineStage.open(
        vscode.Uri.file(p.abs),
        (lines) => {
          const at = placeProposal(p.args, lines);
          p.line = at.start + 1;
          p.block = {
            id: 1,
            oldStart: at.start,
            oldLines: lines.slice(at.start, at.start + at.oldCount),
            newLines: p.args.change === "remove" ? [] : p.codeLines,
            notes,
            changed: p.changed,
            state: "pending",
            auto: false,
          };
          return [p.block];
        },
        this.stageOptions(),
        this.guard,
      );
      if (!p.stage) p.notLive = `${path.basename(p.abs)} has unsaved changes: save or revert it to watch the proposal typed in place.`;
    } catch (e) {
      p.notLive = `Could not open ${path.basename(p.abs)}: ${e instanceof Error ? e.message : String(e)}`;
    }
    p.stage?.onDidChange(() => {
      this.sync(p);
      this.lensChanged.fire();
    });
    this.sync(p);
    this.lensChanged.fire();
  }

  private sync(p: Pending): void {
    const st = p.stage;
    const prog = st?.progress();
    this.host.model.update(p.key, "proposal", (it: ProposalItem) => {
      it.queued = false;
      it.live = !!st;
      it.line = p.line;
      it.notLive = p.notLive;
      it.typed = prog?.typed ?? 0;
      it.total = prog?.total ?? p.codeLines.length;
      it.typing = !!st?.typing;
      it.paused = !!st?.paused;
      it.speed = st?.speed ?? 1;
      it.editing = !!st?.userEdited;
      it.caption = st?.caption();
    });
    this.host.flush();
  }

  private find(proposalId: number | undefined): Pending | undefined {
    if (proposalId === undefined) return this.active ?? this.queue[0];
    if (this.active?.id === proposalId) return this.active;
    return this.queue.find((p) => p.id === proposalId);
  }

  async decide(proposalId: number | undefined, d: ProposalDecision): Promise<void> {
    const p = this.find(proposalId);
    if (!p) return;
    const st = p === this.active ? p.stage : undefined;
    switch (d.op) {
      case "pause":
        st?.pause();
        return;
      case "resume":
        st?.resume();
        return;
      case "skip":
        await st?.skip();
        return;
      case "rewind":
        await st?.rewind();
        return;
      case "speed":
        st?.setSpeed(d.factor);
        return;
      case "reveal":
        if (st) {
          await st.show();
          st.reveal();
        } else await this.openAt(p.abs, p.line);
        return;
      case "editInPlace":
        if (!st || !p.block) return;
        await st.skip();
        await this.focusBlock(st, p.block);
        return;
      case "approve": {
        if (st?.userEdited && p.block) {
          const lines = st.editedLines(p.block);
          if (!lines) {
            void vscode.window.showWarningMessage("Only the proposed lines may be edited before approving. Undo the edits outside the green block, or use Edit in the chat.");
            return;
          }
          const code = lines.join("\n");
          if (code !== p.codeLines.join("\n")) {
            await this.finish(p, "edited", { text: proposalText.edit(p.args, code), isError: false }, { code });
            return;
          }
        }
        await this.finish(p, "approved", { text: proposalText.approve(p.args), isError: false });
        return;
      }
      case "edit":
        await this.finish(p, "edited", { text: proposalText.edit(p.args, d.code), isError: false }, { code: d.code });
        return;
      case "reject": {
        const fb = d.feedback.trim();
        if (!fb) {
          void vscode.window.showWarningMessage("Tell omc why the proposal is rejected.");
          return;
        }
        await this.finish(p, "rejected", { text: proposalText.reject(p.args, fb), isError: true }, { feedback: fb });
        return;
      }
    }
  }

  private async openAt(file: string, line?: number): Promise<void> {
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      const ed = await vscode.window.showTextDocument(doc, { preview: true, viewColumn: vscode.ViewColumn.One });
      if (line) ed.revealRange(new vscode.Range(line - 1, 0, line - 1, 0), vscode.TextEditorRevealType.InCenter);
    } catch {
      // new file: nothing to show yet
    }
  }

  private async focusBlock(st: InlineStage, b: StageBlock): Promise<void> {
    const ed = await vscode.window.showTextDocument(st.doc, { preserveFocus: false, preview: false });
    const r = st.rangeOf(b);
    const first = st.anchorOf(b);
    ed.selection = new vscode.Selection(first, 0, r.end.line, st.doc.lineAt(r.end.line).text.length);
    ed.revealRange(r, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  private async finish(
    p: Pending,
    state: "approved" | "edited" | "rejected" | "cancelled",
    result: ToolResult,
    extra: { code?: string; feedback?: string } = {},
  ): Promise<void> {
    if (this.active === p) this.active = undefined;
    else {
      const i = this.queue.indexOf(p);
      if (i < 0) return;
      this.queue.splice(i, 1);
    }
    if (state === "approved") this.store.approve(p.args.path, p.args.change, p.args.code);
    if (state === "edited") this.store.approve(p.args.path, p.args.change, extra.code ?? p.args.code);
    const hk = `${p.abs}#${p.args.symbol}`;
    if (state === "rejected") this.history.set(hk, { rev: p.rev, lines: new Set(p.codeLines.map((l) => l.trim()).filter(Boolean)) });
    else this.history.delete(hk);
    this.host.model.update(p.key, "proposal", (it) => {
      it.state = state;
      it.typing = false;
      it.caption = undefined;
      if (extra.code !== undefined) it.code = extra.code;
      if (extra.feedback !== undefined) it.feedback = extra.feedback;
    });
    this.host.flush();
    this.comments().clear();
    await p.stage?.close();
    this.lensChanged.fire();
    p.resolve(result);
    if (!this.active) await this.activateNext();
  }

  /** An inline comment on the staged code: objection to a line (or the whole proposal). */
  onComment(uri: vscode.Uri, line: number, text: string): boolean {
    const p = this.active;
    const st = p?.stage;
    if (!p || !st || st.uri.toString() !== uri.toString()) return false;
    const at = st.lineAt(line);
    const result =
      at?.kind === "new"
        ? proposalText.objection(p.args, at.index + 1, p.codeLines[at.index] ?? "", text)
        : proposalText.reject(p.args, text);
    void this.finish(p, "rejected", { text: result, isError: true }, { feedback: at?.kind === "new" ? `L${at.index + 1}: ${text}` : text });
    return true;
  }

  /** Opens an objection thread on the cursor line (inside the staged code) or the last typed line. */
  objectLine(): boolean {
    const st = this.active?.stage;
    if (!st) return false;
    st.pause();
    const ed = vscode.window.activeTextEditor;
    let line = ed && ed.document === st.doc ? ed.selection.active.line : -1;
    if (!st.lineAt(line)) {
      const b = st.blocks[0];
      line = st.last ? st.anchorOf(b) + st.last.index : st.anchorOf(b);
    }
    void this.comments().openAt(st.uri, line, "Object to this line");
    return true;
  }

  /** Opens a "why?" thread at the top of the staged proposal. */
  rejectInline(): boolean {
    const p = this.active;
    if (!p?.stage || !p.block) return false;
    p.stage.pause();
    void this.comments().openAt(p.stage.uri, p.stage.rangeOf(p.block).start.line, `Reject ${p.args.symbol}: why?`);
    return true;
  }

  ranges(doc: vscode.TextDocument): vscode.Range[] {
    const st = this.active?.stage;
    if (!st || st.doc !== doc || !this.active?.block) return [];
    return [st.rangeOf(this.active.block)];
  }

  lenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    const p = this.active;
    const st = p?.stage;
    if (!p || !st || !p.block || st.doc !== doc) return [];
    const at = new vscode.Range(st.rangeOf(p.block).start.line, 0, st.rangeOf(p.block).start.line, 0);
    const lens = (title: string, command = "", args: unknown[] = []) => new vscode.CodeLens(at, { title, command, arguments: args });
    const head = `✦ omc proposes ${p.args.symbol}() · ${p.args.change} · rev ${p.rev}${p.changed.size ? ` · ${p.changed.size} changed` : ""}`;
    if (!st.done && !st.userEdited) {
      return [
        // no line counter here: CodeLens refreshes lag behind fast typing; the chat dock shows progress
        lens(`${head} · writing…`),
        st.paused ? lens("▶ Resume", "omcode.pair.resume") : lens("⏸ Pause", "omcode.pair.pause"),
        lens("⏭ Type the rest  Alt+]", "omcode.pair.skip"),
        lens("✗ Object to a line  Alt+X", "omcode.pair.objectLine"),
      ];
    }
    return [
      lens(head),
      lens(st.userEdited ? "✓ Approve edited  Ctrl+↵" : "✓ Approve  Ctrl+↵", "omcode.pair.decideProposal", ["approve"]),
      lens("✎ Edit", "omcode.pair.editInPlace"),
      lens("✗ Reject…  Alt+R", "omcode.pair.rejectInline"),
      lens("⏮ Replay", "omcode.pair.rewind"),
    ];
  }

  /** Stop pressed / session closing: answer every pending proposal. */
  async settle(): Promise<void> {
    const all = [...(this.active ? [this.active] : []), ...this.queue];
    for (const p of all) await this.finish(p, "cancelled", { text: proposalText.cancelled(p.args), isError: true });
  }

  /** A different session: approvals and revision history do not carry over. */
  async reset(): Promise<void> {
    await this.settle();
    this.store.clear();
    this.history.clear();
  }
}
