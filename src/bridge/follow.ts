// "Follow the agent": reveal files omc reads/edits and highlight the lines it wrote.
import * as vscode from "vscode";
import type { ToolCallUpdateFields } from "../acp/types";
import { diffHunks } from "../pair/diff";

export class Follow implements vscode.Disposable {
  private readonly deco = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor("diffEditor.insertedLineBackground"),
    isWholeLine: true,
    overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.addedForeground"),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  /** fsPath → ranges currently highlighted */
  private readonly marks = new Map<string, vscode.Range[]>();
  private readonly subs: vscode.Disposable[] = [];
  private lastRevealed?: string;

  constructor(private readonly enabled: () => boolean) {
    this.subs.push(
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.contentChanges.length && this.marks.has(e.document.uri.fsPath) && e.document.isDirty) this.clearFile(e.document.uri.fsPath);
      }),
      vscode.window.onDidChangeVisibleTextEditors((eds) => {
        for (const ed of eds) {
          const r = this.marks.get(ed.document.uri.fsPath);
          if (r) ed.setDecorations(this.deco, r);
        }
      }),
    );
  }

  /** Reveal the first location of a read/edit/search tool call. */
  onTool(u: ToolCallUpdateFields): void {
    if (!this.enabled() || !u.locations?.length) return;
    if (u.kind && !["read", "edit", "search"].includes(u.kind)) return;
    const loc = u.locations[0];
    const key = `${loc.path}:${loc.line ?? ""}`;
    if (key === this.lastRevealed) return;
    this.lastRevealed = key;
    void this.reveal(loc.path, loc.line);
  }

  async reveal(file: string, line?: number): Promise<vscode.TextEditor | undefined> {
    try {
      const uri = vscode.Uri.file(file);
      const st = await vscode.workspace.fs.stat(uri);
      if (st.type & vscode.FileType.Directory) return undefined;
      const doc = await vscode.workspace.openTextDocument(uri);
      const ed = await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: true, viewColumn: vscode.ViewColumn.One });
      if (line !== undefined && line > 0) {
        const pos = new vscode.Position(Math.min(line - 1, doc.lineCount - 1), 0);
        ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      }
      return ed;
    } catch {
      return undefined;
    }
  }

  /** After a write: open the file and highlight added/changed lines. */
  async onWrite(file: string, oldText: string | null, newText: string): Promise<void> {
    if (!this.enabled()) return;
    const ranges = diffHunks(oldText, newText)
      .filter((h) => h.newLines.length)
      .map((h) => new vscode.Range(h.newStart, 0, h.newStart + h.newLines.length - 1, 0));
    this.marks.set(file, ranges);
    const ed = await this.reveal(file, ranges.length ? ranges[0].start.line + 1 : undefined);
    if (ed) ed.setDecorations(this.deco, ranges);
  }

  clearFile(file: string): void {
    this.marks.delete(file);
    for (const ed of vscode.window.visibleTextEditors) if (ed.document.uri.fsPath === file) ed.setDecorations(this.deco, []);
  }

  /** Called when a new turn starts. */
  clearAll(): void {
    for (const f of [...this.marks.keys()]) this.clearFile(f);
    this.lastRevealed = undefined;
  }

  dispose(): void {
    this.deco.dispose();
    for (const s of this.subs) s.dispose();
  }
}
