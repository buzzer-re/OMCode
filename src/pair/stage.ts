// Live inline staging for Pair Programming: proposed code is typed into the real editor buffer, line by line,
// at the place it will go, with each line's note beside it. Nothing is saved: the buffer is reverted when the
// user decides, and approved code reaches disk only through omc's own write (the editor bridge).
import * as vscode from "vscode";

export interface StageBlock {
  /** hunk id (reviews) or 1 (proposals) */
  id: number;
  /** 0-based first line in the original text */
  oldStart: number;
  /** existing lines this block replaces (shown struck through while staged), without EOL */
  oldLines: string[];
  /** proposed lines, without EOL */
  newLines: string[];
  /** index in newLines → note */
  notes: Map<number, string>;
  /** indexes of newLines that changed since the previous revision */
  changed: Set<number>;
  state: "pending" | "approved" | "rejected";
  /** already decided (covered by an approved proposal): shown at once, not typed */
  auto: boolean;
}

export interface StageOptions {
  /** lines per second; 0 = instant */
  linesPerSecond: number;
  /** dim everything outside the blocks */
  dim: boolean;
}

export type StagedLine = { block: StageBlock; kind: "old" | "new"; index: number };

const DECO = {
  dim: vscode.window.createTextEditorDecorationType({ opacity: "0.45" }),
  // mock 1: proposed lines are translucent over a faint green wash, with a dashed green gutter edge
  ghost: vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor("diffEditor.insertedLineBackground"),
    borderColor: new vscode.ThemeColor("editorGutter.addedBackground"),
    borderStyle: "dashed",
    borderWidth: "0 0 0 2px",
    opacity: "0.6",
    overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.addedForeground"),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  }),
  glow: vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor("editor.findMatchHighlightBackground"),
    borderColor: new vscode.ThemeColor("editorWarning.foreground"),
    borderStyle: "solid",
    borderWidth: "0 0 0 3px",
  }),
  caret: vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderColor: new vscode.ThemeColor("editorCursor.foreground"),
    borderStyle: "solid",
    borderWidth: "0 0 1px 0",
  }),
  approved: vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor("diffEditor.insertedTextBackground"),
    borderColor: new vscode.ThemeColor("testing.iconPassed"),
    borderStyle: "solid",
    borderWidth: "0 0 0 3px",
  }),
  rejected: vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor("diffEditor.removedLineBackground"),
    textDecoration: "line-through",
    opacity: "0.7",
  }),
  removed: vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor("diffEditor.removedLineBackground"),
    textDecoration: "line-through",
    opacity: "0.75",
    overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.deletedForeground"),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  }),
  note: vscode.window.createTextEditorDecorationType({}),
};

export function disposeStageDecorations(): void {
  for (const d of Object.values(DECO)) d.dispose();
}

/** Turns files.autoSave off while something is staged, and restores the previous value afterwards. */
export class AutosaveGuard {
  private holders = 0;
  private static readonly KEY = "omcode.autosaveRestore";

  constructor(private readonly state: vscode.Memento) {}

  /** A previous session may have died while autosave was paused. */
  async recover(): Promise<void> {
    const saved = this.state.get<{ target: number; value: unknown }>(AutosaveGuard.KEY);
    if (!saved) return;
    await vscode.workspace.getConfiguration("files").update("autoSave", saved.value, saved.target as vscode.ConfigurationTarget);
    await this.state.update(AutosaveGuard.KEY, undefined);
  }

  async acquire(uri: vscode.Uri): Promise<void> {
    this.holders++;
    if (this.holders > 1 || this.state.get(AutosaveGuard.KEY)) return;
    const cfg = vscode.workspace.getConfiguration("files", uri);
    if (cfg.get<string>("autoSave", "off") === "off") return;
    const target = vscode.workspace.workspaceFolders?.length ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    const info = cfg.inspect<string>("autoSave");
    const value = target === vscode.ConfigurationTarget.Workspace ? info?.workspaceValue : info?.globalValue;
    await this.state.update(AutosaveGuard.KEY, { target, value });
    await cfg.update("autoSave", "off", target);
  }

  async release(): Promise<void> {
    this.holders = Math.max(0, this.holders - 1);
    if (this.holders === 0) await this.recover();
  }
}

export class InlineStage implements vscode.Disposable {
  readonly blocks: StageBlock[];
  private readonly typed: number[];
  private timer?: NodeJS.Timeout;
  private applying = 0;
  private readonly subs: vscode.Disposable[] = [];
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  paused = false;
  /** playback multiplier on top of `linesPerSecond` (the chat's 1x/3x) */
  speed = 1;
  /** the user typed into the staged buffer */
  userEdited = false;
  private closed = false;
  /** last typed line, for the caret and the caption */
  last?: { block: number; index: number };

  private constructor(
    readonly doc: vscode.TextDocument,
    private readonly originalLines: string[],
    blocks: StageBlock[],
    private readonly opts: StageOptions,
    private readonly guard: AutosaveGuard,
  ) {
    this.blocks = [...blocks].sort((a, b) => a.oldStart - b.oldStart);
    this.typed = this.blocks.map(() => 0);
    this.subs.push(
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document !== this.doc || this.applying > 0 || !e.contentChanges.length || this.closed) return;
        this.userEdited = true;
        this.stopTimer();
        this.changed.fire();
      }),
      vscode.window.onDidChangeVisibleTextEditors(() => this.decorate()),
    );
  }

  /**
   * Opens `uri` (an untitled buffer with that path when the file does not exist) and starts typing the blocks
   * `make` builds from the document's current lines. Returns undefined when the document has unsaved user
   * changes: those must never be mixed with staged code.
   */
  static async open(uri: vscode.Uri, make: (lines: string[]) => StageBlock[], opts: StageOptions, guard: AutosaveGuard): Promise<InlineStage | undefined> {
    let doc: vscode.TextDocument;
    try {
      await vscode.workspace.fs.stat(uri);
      doc = await vscode.workspace.openTextDocument(uri);
    } catch {
      doc = await vscode.workspace.openTextDocument(uri.with({ scheme: "untitled" }));
    }
    if (doc.isDirty && !doc.isUntitled) return undefined;
    const original = doc.getText();
    const lines = original === "" ? [] : original.split(/\r?\n/);
    if (original.endsWith("\n")) lines.pop();
    await guard.acquire(uri);
    const stage = new InlineStage(doc, lines, make(lines), opts, guard);
    try {
      await stage.show();
      await stage.typeAuto();
    } catch (e) {
      // never leave staged lines or a paused autosave behind
      await stage.close();
      throw e;
    }
    stage.startTimer();
    return stage;
  }

  get uri(): vscode.Uri {
    return this.doc.uri;
  }

  get typing(): boolean {
    return !!this.timer;
  }

  get done(): boolean {
    return this.blocks.every((b, i) => this.typed[i] >= b.newLines.length);
  }

  progress(): { typed: number; total: number } {
    let typed = 0;
    let total = 0;
    this.blocks.forEach((b, i) => {
      if (b.auto) return;
      typed += this.typed[i];
      total += b.newLines.length;
    });
    return { typed, total };
  }

  /** Current note: the one of the line just typed, or the next line's when paused before it. */
  caption(): string | undefined {
    if (!this.last) return undefined;
    return this.blocks[this.last.block].notes.get(this.last.index);
  }

  private eol(): string {
    return this.doc.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
  }

  /** 0-based first buffer line of a block (its old lines, then its typed new lines). */
  private startOf(bi: number): number {
    let off = 0;
    for (let i = 0; i < bi; i++) off += this.typed[i];
    return this.blocks[bi].oldStart + off;
  }

  /** What a buffer line is, or undefined outside the blocks. */
  lineAt(line: number): StagedLine | undefined {
    for (let i = 0; i < this.blocks.length; i++) {
      const b = this.blocks[i];
      const s = this.startOf(i);
      if (line >= s && line < s + b.oldLines.length) return { block: b, kind: "old", index: line - s };
      const ns = s + b.oldLines.length;
      if (line >= ns && line < ns + this.typed[i]) return { block: b, kind: "new", index: line - ns };
    }
    return undefined;
  }

  /** Buffer range of a block (old + typed new lines); an empty range at its insertion point when nothing is shown. */
  rangeOf(b: StageBlock): vscode.Range {
    const i = this.blocks.indexOf(b);
    const s = this.startOf(i);
    const n = b.oldLines.length + this.typed[i];
    const last = Math.max(0, this.doc.lineCount - 1);
    const a = Math.min(s, last);
    return new vscode.Range(a, 0, Math.min(Math.max(s, s + n - 1), last), 0);
  }

  /** First buffer line of the block's new lines (where an "add" lands). */
  anchorOf(b: StageBlock): number {
    const i = this.blocks.indexOf(b);
    return Math.min(this.startOf(i) + b.oldLines.length, Math.max(0, this.doc.lineCount - 1));
  }

  private async edit(f: (e: vscode.WorkspaceEdit) => void): Promise<boolean> {
    const e = new vscode.WorkspaceEdit();
    f(e);
    this.applying++;
    try {
      return await vscode.workspace.applyEdit(e);
    } finally {
      this.applying--;
    }
  }

  private async insertLine(bi: number): Promise<void> {
    const b = this.blocks[bi];
    const at = this.startOf(bi) + b.oldLines.length + this.typed[bi];
    const text = b.newLines[this.typed[bi]];
    const eol = this.eol();
    await this.edit((e) => {
      if (this.doc.getText() === "") e.insert(this.doc.uri, new vscode.Position(0, 0), text);
      else if (at < this.doc.lineCount) e.insert(this.doc.uri, new vscode.Position(at, 0), text + eol);
      else e.insert(this.doc.uri, this.doc.lineAt(this.doc.lineCount - 1).range.end, eol + text);
    });
    this.typed[bi]++;
    this.last = { block: bi, index: this.typed[bi] - 1 };
  }

  private async typeAuto(): Promise<void> {
    for (let i = 0; i < this.blocks.length; i++) {
      if (!this.blocks[i].auto) continue;
      while (this.typed[i] < this.blocks[i].newLines.length) await this.insertLine(i);
    }
    this.last = undefined;
    this.decorate();
  }

  private nextBlock(): number {
    return this.blocks.findIndex((b, i) => !b.auto && this.typed[i] < b.newLines.length);
  }

  private startTimer(): void {
    if (this.closed || this.paused || this.userEdited || this.timer) return;
    if (this.opts.linesPerSecond <= 0) {
      void this.skip();
      return;
    }
    const tick = async () => {
      this.timer = undefined;
      if (this.closed || this.paused || this.userEdited) return;
      const bi = this.nextBlock();
      if (bi < 0) {
        this.decorate();
        this.changed.fire();
        return;
      }
      await this.insertLine(bi);
      this.decorate();
      this.revealLast();
      this.changed.fire();
      if (this.nextBlock() >= 0) this.timer = setTimeout(() => void tick(), 1000 / (this.opts.linesPerSecond * this.speed));
      else this.changed.fire();
    };
    this.timer = setTimeout(() => void tick(), 120);
  }

  private stopTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  pause(): void {
    this.paused = true;
    this.stopTimer();
    this.changed.fire();
  }

  resume(): void {
    this.paused = false;
    this.startTimer();
    this.changed.fire();
  }

  setSpeed(factor: number): void {
    this.speed = factor;
    this.changed.fire();
  }

  /** Type everything that is left at once. */
  async skip(): Promise<void> {
    this.stopTimer();
    let bi: number;
    while (!this.closed && (bi = this.nextBlock()) >= 0) await this.insertLine(bi);
    this.decorate();
    this.revealLast();
    this.changed.fire();
  }

  /** Remove the typed lines and type them again. */
  async rewind(): Promise<void> {
    if (this.userEdited) return;
    this.stopTimer();
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      const b = this.blocks[i];
      if (b.auto || this.typed[i] === 0) continue;
      const s = this.startOf(i) + b.oldLines.length;
      const n = this.typed[i];
      await this.edit((e) => e.delete(this.doc.uri, new vscode.Range(s, 0, s + n, 0)));
      this.typed[i] = 0;
    }
    this.last = undefined;
    this.paused = false;
    this.decorate();
    this.reveal();
    this.changed.fire();
    this.startTimer();
  }

  /** Text of a block's proposed lines as the buffer holds them now (the user may have edited them). */
  editedLines(b: StageBlock): string[] | undefined {
    const lines = this.doc.getText().split(/\r?\n/);
    if (this.doc.getText().endsWith("\n")) lines.pop();
    const before = this.originalLines.slice(0, b.oldStart).concat(b.oldLines);
    const after = this.originalLines.slice(b.oldStart + b.oldLines.length);
    if (this.blocks.length !== 1 || lines.length < before.length + after.length) return undefined;
    for (let i = 0; i < before.length; i++) if (lines[i] !== before[i]) return undefined;
    for (let i = 0; i < after.length; i++) if (lines[lines.length - after.length + i] !== after[i]) return undefined;
    return lines.slice(before.length, lines.length - after.length);
  }

  setState(b: StageBlock, state: StageBlock["state"]): void {
    b.state = state;
    this.decorate();
  }

  /** Whole text of a line: opacity and strike-through only apply to text that a range covers. */
  private lineRange(line: number): vscode.Range {
    return line < this.doc.lineCount ? this.doc.lineAt(line).range : new vscode.Range(line, 0, line, 0);
  }

  private editors(): vscode.TextEditor[] {
    return vscode.window.visibleTextEditors.filter((e) => e.document === this.doc);
  }

  /** Shows the document with the first block in view, without taking focus from the chat. */
  async show(): Promise<void> {
    const ed = await vscode.window.showTextDocument(this.doc, { preview: false, preserveFocus: true, viewColumn: vscode.ViewColumn.One });
    this.decorate();
    const first = this.blocks.find((b) => !b.auto) ?? this.blocks[0];
    if (first) ed.revealRange(this.rangeOf(first), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  reveal(b?: StageBlock): void {
    const target = b ?? this.blocks.find((x) => !x.auto) ?? this.blocks[0];
    if (!target) return;
    for (const ed of this.editors()) ed.revealRange(this.rangeOf(target), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  private revealLast(): void {
    if (!this.last) return;
    const b = this.blocks[this.last.block];
    const line = this.startOf(this.last.block) + b.oldLines.length + this.last.index;
    for (const ed of this.editors()) ed.revealRange(new vscode.Range(line, 0, line, 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  decorate(): void {
    const eds = this.editors();
    if (!eds.length) return;
    const ghost: vscode.Range[] = [];
    const glow: vscode.Range[] = [];
    const approved: vscode.Range[] = [];
    const rejected: vscode.Range[] = [];
    const removed: vscode.Range[] = [];
    const notes: vscode.DecorationOptions[] = [];
    const inside = new Set<number>();
    let caret: vscode.Range[] = [];
    this.blocks.forEach((b, i) => {
      const s = this.startOf(i);
      for (let k = 0; k < b.oldLines.length; k++) {
        inside.add(s + k);
        removed.push(this.lineRange(s + k));
      }
      const ns = s + b.oldLines.length;
      for (let k = 0; k < this.typed[i]; k++) {
        const line = ns + k;
        inside.add(line);
        const r = this.lineRange(line);
        if (b.state === "approved") approved.push(r);
        else if (b.state === "rejected") rejected.push(r);
        else if (b.changed.has(k)) glow.push(r);
        else ghost.push(r);
        const note = b.notes.get(k);
        if (note && b.state !== "rejected") {
          const hover = new vscode.MarkdownString();
          hover.appendMarkdown(`**L${k + 1}** · ${note.replace(/[\\`*_[\]<>]/g, (c) => `\\${c}`)}`);
          notes.push({
            range: new vscode.Range(line, Number.MAX_SAFE_INTEGER, line, Number.MAX_SAFE_INTEGER),
            hoverMessage: hover,
            renderOptions: {
              after: {
                contentText: note.length > 96 ? note.slice(0, 95) + "…" : note,
                color: new vscode.ThemeColor("editorCodeLens.foreground"),
                fontStyle: "italic",
                margin: "0 0 0 4ch",
              },
            },
          });
        }
      }
      if (this.last?.block === i && this.typing) caret = [new vscode.Range(ns + this.last.index, 0, ns + this.last.index, 0)];
    });
    const dim: vscode.Range[] = [];
    if (this.opts.dim) {
      for (let l = 0; l < this.doc.lineCount; l++) if (!inside.has(l)) dim.push(this.lineRange(l));
    }
    for (const ed of eds) {
      ed.setDecorations(DECO.dim, dim);
      ed.setDecorations(DECO.ghost, ghost);
      ed.setDecorations(DECO.glow, glow);
      ed.setDecorations(DECO.approved, approved);
      ed.setDecorations(DECO.rejected, rejected);
      ed.setDecorations(DECO.removed, removed);
      ed.setDecorations(DECO.note, notes);
      ed.setDecorations(DECO.caret, caret);
    }
  }

  private clearDecorations(): void {
    for (const ed of this.editors()) for (const d of Object.values(DECO)) ed.setDecorations(d, []);
  }

  /** Puts the buffer back exactly as it was (revert without saving) and ends the stage. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopTimer();
    this.clearDecorations();
    for (const s of this.subs) s.dispose();
    try {
      if (this.doc.isDirty || this.doc.isUntitled) {
        // revert acts on the active editor of the active group
        await vscode.window.showTextDocument(this.doc, { preserveFocus: true, preview: false, viewColumn: this.editors()[0]?.viewColumn ?? vscode.ViewColumn.One });
        await vscode.commands.executeCommand("workbench.action.files.revert");
        if (this.doc.isUntitled) {
          const tabs = vscode.window.tabGroups.all
            .flatMap((g) => g.tabs)
            .filter((t) => t.input instanceof vscode.TabInputText && t.input.uri.toString() === this.doc.uri.toString());
          if (tabs.length) await vscode.window.tabGroups.close(tabs, true);
        }
      }
    } finally {
      await this.guard.release();
      this.changed.fire();
      this.changed.dispose();
    }
  }

  dispose(): void {
    void this.close();
  }
}
