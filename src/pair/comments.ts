// Inline comment threads on staged code: object to a line while it is typed, or say why a change is rejected,
// right where the code is. Uses VS Code's native comment UI; the text goes back to omc.
import * as vscode from "vscode";

export interface CommentTarget {
  /** ranges where a comment may be started (the staged blocks) */
  ranges(doc: vscode.TextDocument): vscode.Range[];
  /** a comment was submitted on `line` (0-based) of `uri` */
  submit(uri: vscode.Uri, line: number, text: string): void;
}

export class LineComments implements vscode.Disposable {
  private readonly controller = vscode.comments.createCommentController("omcode.pair", "OMCode Pair Programming");
  private readonly threads = new Set<vscode.CommentThread>();

  constructor(private readonly target: CommentTarget) {
    this.controller.commentingRangeProvider = { provideCommentingRanges: (doc) => this.target.ranges(doc) };
    this.controller.options = { prompt: "Tell omc what to change here…", placeHolder: "Object to this line (sent to omc)" };
  }

  /**
   * Opens the reply box on `line` with the keyboard in it, through VS Code's own "Add Comment" (a thread made with
   * createCommentThread shows its box but leaves the focus in the editor, where the user's words would land in the
   * staged code). Falls back to an unfocused thread when the file is not in a visible editor.
   */
  async openAt(uri: vscode.Uri, line: number, label = "Object to this line"): Promise<void> {
    this.controller.options = { prompt: "Tell omc what to change here…", placeHolder: `${label} (sent to omc)` };
    const ed = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uri.toString());
    if (ed) {
      await vscode.window.showTextDocument(ed.document, { viewColumn: ed.viewColumn, preserveFocus: false });
      ed.selection = new vscode.Selection(line, 0, line, 0);
      await vscode.commands.executeCommand("workbench.action.addComment");
      return;
    }
    const t = this.controller.createCommentThread(uri, new vscode.Range(line, 0, line, 0), []);
    t.label = label;
    t.canReply = true;
    t.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    t.contextValue = "omcode.pending";
    this.threads.add(t);
  }

  /** Handles the thread's submit button (package.json comments/commentThread/context menu). */
  reply(r: vscode.CommentReply): void {
    const text = r.text.trim();
    if (!text) return;
    r.thread.comments = [
      ...r.thread.comments,
      { body: new vscode.MarkdownString(text), mode: vscode.CommentMode.Preview, author: { name: "you" } },
    ];
    r.thread.canReply = false;
    r.thread.label = "Sent to omc";
    r.thread.contextValue = "omcode.sent";
    this.threads.add(r.thread);
    this.target.submit(r.thread.uri, r.thread.range?.start.line ?? 0, text);
  }

  /** Removes every thread (the staged code they point at is gone). */
  clear(): void {
    for (const t of this.threads) t.dispose();
    this.threads.clear();
  }

  dispose(): void {
    this.clear();
    this.controller.dispose();
  }
}
