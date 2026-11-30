// Files omc wrote during the current turn, for the "N files changed" footer and the multi-diff review.
import * as path from "node:path";
import * as vscode from "vscode";
import { diffHunks } from "../pair/diff";
import type { SnapshotStore } from "./snapshots";

interface Change {
  path: string;
  before: string | null;
  after: string;
}

export class ChangeTracker {
  private turn = new Map<string, Change>();
  private last: Change[] = [];

  constructor(private readonly snapshots: SnapshotStore) {}

  record(file: string, before: string | null, after: string): void {
    const prev = this.turn.get(file);
    this.turn.set(file, { path: file, before: prev ? prev.before : before, after });
  }

  /** Ends the turn; returns the files changed with line counts. */
  endTurn(cwd: string | undefined): { path: string; relPath: string; added: number; removed: number }[] {
    const changes = [...this.turn.values()].filter((c) => c.before !== c.after);
    this.turn = new Map();
    if (!changes.length) return [];
    this.last = changes;
    return changes.map((c) => {
      let added = 0;
      let removed = 0;
      for (const h of diffHunks(c.before, c.after)) {
        added += h.newLines.length;
        removed += h.oldLines.length;
      }
      return { path: c.path, relPath: cwd ? path.relative(cwd, c.path) || c.path : c.path, added, removed };
    });
  }

  async openLast(): Promise<void> {
    if (!this.last.length) {
      void vscode.window.showInformationMessage("omc has not changed any files yet.");
      return;
    }
    const resources: [vscode.Uri, vscode.Uri | undefined, vscode.Uri | undefined][] = this.last.map((c) => [
      vscode.Uri.file(c.path),
      this.snapshots.put("before", c.path, c.before ?? ""),
      vscode.Uri.file(c.path),
    ]);
    await vscode.commands.executeCommand("vscode.changes", "omc changes", resources);
  }
}
