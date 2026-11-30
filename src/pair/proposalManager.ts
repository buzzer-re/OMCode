// Pair Programming level High: proposal cards for `mcp__omcode_propose` calls.
import * as path from "node:path";
import * as vscode from "vscode";
import type { ProposalDecision } from "../shared/protocol";
import type { ToolResult } from "./mcpServer";
import { parseProposalArgs, proposalText, type ProposalArgs, type ProposalStore } from "./proposals";
import type { ReviewHost } from "./review";

interface Pending {
  id: number;
  key: string;
  args: ProposalArgs;
  resolve: (r: ToolResult) => void;
}

export class ProposalManager {
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly waiters: ((p: { proposalId: number; symbol: string }) => void)[] = [];

  constructor(
    private readonly host: ReviewHost,
    private readonly store: ProposalStore,
    private readonly reveal: (file: string, line?: number) => Promise<unknown>,
  ) {}

  whenProposal(): Promise<{ proposalId: number; symbol: string }> {
    const first = [...this.pending.values()][0];
    if (first) return Promise.resolve({ proposalId: first.id, symbol: first.args.symbol });
    const { promise, resolve } = Promise.withResolvers<{ proposalId: number; symbol: string }>();
    this.waiters.push(resolve);
    return promise;
  }

  /** Called by the MCP server for every `propose` tool call; resolves when the user decides. */
  async propose(raw: unknown): Promise<ToolResult> {
    const parsed = parseProposalArgs(raw);
    if (typeof parsed === "string") return { text: `Invalid proposal: ${parsed}`, isError: true };
    const id = ++this.seq;
    const key = `pp:${id}`;
    const cwd = this.host.cwd() ?? "";
    const abs = path.resolve(cwd, parsed.path);
    const rel = path.relative(cwd, abs);
    this.host.model.closeAssistant();
    this.host.model.upsert({
      kind: "proposal",
      key,
      proposalId: id,
      path: abs,
      relPath: rel && !rel.startsWith("..") ? rel : abs,
      symbol: parsed.symbol,
      change: parsed.change,
      code: parsed.code,
      explanation: parsed.explanation,
      language: path.extname(abs).slice(1),
      state: "pending",
    });
    this.host.flush();
    this.host.focusChat();
    void this.showWhere(abs, parsed);
    const { promise, resolve } = Promise.withResolvers<ToolResult>();
    this.pending.set(id, { id, key, args: parsed, resolve });
    for (const w of this.waiters.splice(0)) w({ proposalId: id, symbol: parsed.symbol });
    return promise;
  }

  /** Opens the target file where the unit lives (modify/remove) or at its end (add). */
  private async showWhere(file: string, a: ProposalArgs): Promise<void> {
    let text: string;
    try {
      text = Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.file(file))).toString("utf8");
    } catch {
      return; // new file: nothing to show yet
    }
    const lines = text.split("\n");
    const name = a.symbol.replace(/\(.*$/, "").split(/[.:]+/).pop() ?? a.symbol;
    let line = a.change === "add" ? lines.length : 0;
    if (name && /\w/.test(name)) {
      const re = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
      const hit = lines.findIndex((l) => re.test(l));
      if (hit >= 0) line = hit + 1;
    }
    await this.reveal(file, line || undefined);
  }

  decide(proposalId: number | undefined, d: ProposalDecision): void {
    const p = proposalId === undefined ? [...this.pending.values()][0] : this.pending.get(proposalId);
    if (!p) return;
    if (d.op === "reject" && !d.feedback.trim()) {
      void vscode.window.showWarningMessage("Tell omc why the proposal is rejected.");
      return;
    }
    this.pending.delete(p.id);
    let result: ToolResult;
    let state: "approved" | "edited" | "rejected";
    if (d.op === "approve") {
      this.store.approve(p.args.path, p.args.change, p.args.code);
      result = { text: proposalText.approve(p.args), isError: false };
      state = "approved";
    } else if (d.op === "edit") {
      this.store.approve(p.args.path, p.args.change, d.code);
      result = { text: proposalText.edit(p.args, d.code), isError: false };
      state = "edited";
    } else {
      result = { text: proposalText.reject(p.args, d.feedback.trim()), isError: true };
      state = "rejected";
    }
    this.host.model.update(p.key, "proposal", (it) => {
      it.state = state;
      if (d.op === "edit") it.code = d.code;
      if (d.op === "reject") it.feedback = d.feedback.trim();
    });
    this.host.flush();
    p.resolve(result);
  }

  /** Stop pressed / session closing: answer every pending proposal. */
  settle(): void {
    for (const p of this.pending.values()) {
      this.host.model.update(p.key, "proposal", (it) => (it.state = "cancelled"));
      p.resolve({ text: proposalText.cancelled(p.args), isError: true });
    }
    this.pending.clear();
    this.host.flush();
  }

  /** A different session: approvals do not carry over. */
  reset(): void {
    this.settle();
    this.store.clear();
  }
}
