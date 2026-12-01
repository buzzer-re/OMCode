// "Follow the agent": open the files omc writes and highlight the written lines. Reads, greps and searches never
// touch the editor: they are visible in the chat only.
import * as vscode from "vscode";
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
    if (!ed) return;
    // the ranges are the new text's: set on a document still holding the old text, they would ride its reload
    // and land below the inserted lines
    await caughtUp(ed.document, newText);
    if (this.marks.get(file) === ranges) ed.setDecorations(this.deco, ranges);
  }

  clearFile(file: string): void {
    this.marks.delete(file);
    for (const ed of vscode.window.visibleTextEditors) if (ed.document.uri.fsPath === file) ed.setDecorations(this.deco, []);
  }

  /** Called when a new turn starts. */
  clearAll(): void {
    for (const f of [...this.marks.keys()]) this.clearFile(f);
  }

  dispose(): void {
    this.deco.dispose();
    for (const s of this.subs) s.dispose();
  }
}

/**
 * Resolves once `doc` holds `text`: VS Code reloads a file written on disk a moment after the write. Gives up after
 * `ms` (a file with CRLF line ends never compares equal).
 */
function caughtUp(doc: vscode.TextDocument, text: string, ms = 3000): Promise<void> {
  if (doc.getText() === text) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  const done = (): void => {
    clearTimeout(timer);
    sub.dispose();
    resolve();
  };
  const timer = setTimeout(done, ms);
  const sub = vscode.workspace.onDidChangeTextDocument((e) => {
    if (e.document === doc && doc.getText() === text) done();
  });
  return promise;
}
