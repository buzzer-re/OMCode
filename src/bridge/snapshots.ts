// Read-only virtual documents (`omcode-snapshot:/<id>/<side>/<basename>`) used for diffs.
import * as path from "node:path";
import * as vscode from "vscode";

export const SNAPSHOT_SCHEME = "omcode-snapshot";

export class SnapshotStore implements vscode.TextDocumentContentProvider {
  private readonly texts = new Map<string, string>();
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;
  private seq = 0;

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.texts.get(uri.path) ?? "";
  }

  /** Stores `text` and returns its URI. The basename keeps language detection working. */
  put(side: string, filePath: string, text: string, id: string | number = ++this.seq): vscode.Uri {
    const p = `/${id}/${side}/${path.basename(filePath)}`;
    this.texts.set(p, text);
    const uri = vscode.Uri.from({ scheme: SNAPSHOT_SCHEME, path: p });
    this.changed.fire(uri);
    return uri;
  }

  drop(uri: vscode.Uri): void {
    this.texts.delete(uri.path);
  }

  dispose(): void {
    this.changed.dispose();
    this.texts.clear();
  }
}
