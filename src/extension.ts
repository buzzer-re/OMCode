// OMCode entry point.
import * as fs from "node:fs";
import * as vscode from "vscode";
import { Autocomplete } from "./autocomplete";
import { settings } from "./config";
import { Controller } from "./session/controller";
import type { ChatModel } from "./session/model";
import type { OmcClient } from "./session/omcClient";
import type { PairLevel, ReviewDecision } from "./shared/protocol";
import { StatusBar } from "./statusBar";
import { ChatViewProvider } from "./views/chatView";

/** Returned by activate() for the e2e tests; not a public API. */
export interface OmcodeTestApi {
  model(): ChatModel;
  client(): OmcClient;
  controller(): Controller;
  whenIdle(): Promise<void>;
  send(text: string): Promise<void>;
  whenReview(): Promise<{ reviewId: number; path: string; hunkIds: number[] }>;
  whenProposal(): Promise<{ proposalId: number; symbol: string }>;
  whenPermission(): Promise<{ requestKey: string; title: string }>;
  answerPermission(requestKey: string, optionId: string): void;
}

let controller: Controller | undefined;

const LEVELS: { level: PairLevel; label: string; detail: string }[] = [
  { level: "off", label: "Off", detail: "omc writes files directly." },
  { level: "simple", label: "Simple", detail: "Approve or reject every write/edit as one whole-file change." },
  { level: "medium", label: "Medium", detail: "Approve or reject every hunk of every change separately." },
  {
    level: "high",
    label: "High",
    detail: "omc proposes each function with a line-by-line explanation before writing; only approved code is written without review.",
  },
];

export function activate(ctx: vscode.ExtensionContext): OmcodeTestApi {
  const c = new Controller(ctx);
  controller = c;
  const view = new ChatViewProvider(ctx.extensionUri, (m) => void c.onWebviewMessage(m).catch((e) => c.log.appendLine(`webview message failed: ${String(e)}`)), () => c.onViewReady());
  c.attachView(view);
  const status = new StatusBar();
  const syncStatus = (): void => {
    status.update(c.model.meta);
    const live = c.model.items.find((i) => i.kind === "proposal" && i.state === "pending" && i.live && !i.queued);
    status.playing(live?.kind === "proposal" ? live : undefined);
  };
  c.onStateChange(syncStatus);
  syncStatus();
  // inline AI autocomplete from a hidden fork of this chat (src/autocomplete)
  const autocomplete = new Autocomplete(ctx, {
    chat: () => ({ sessionId: c.client.sessionId, folder: c.folder, busy: c.model.meta.busy, items: c.model.items.length }),
    isStaged: (doc) => c.isStaged(doc),
    log: (l) => {
      c.log.appendLine(l);
      // e2e runs mirror the log to a file (scripts/run-vscode-tests.mjs)
      if (process.env.OMCODE_E2E_LOG) fs.appendFileSync(process.env.OMCODE_E2E_LOG, l + "\n");
    },
  });
  // The chat lives in the secondary side bar, which is closed by default: open it once after install.
  if (!ctx.globalState.get<boolean>("omcode.revealedOnce")) {
    void ctx.globalState.update("omcode.revealedOnce", true);
    void vscode.commands.executeCommand(`${ChatViewProvider.viewId}.focus`);
  }

  const cmd = (id: string, f: (...args: never[]) => unknown) =>
    vscode.commands.registerCommand(id, async (...args: never[]) => {
      try {
        await f(...args);
      } catch (e) {
        c.log.appendLine(`${id} failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
        void vscode.window.showErrorMessage(`OMCode: ${e instanceof Error ? e.message : String(e)}`);
      }
    });

  const askComment = async (prompt: string) => vscode.window.showInputBox({ prompt, placeHolder: "optional" });
  const decide = (d: ReviewDecision) => c.gate.decide(undefined, d);

  ctx.subscriptions.push(
    c,
    status,
    autocomplete,
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewId, view, { webviewOptions: { retainContextWhenHidden: true } }),
    cmd("omcode.focusChat", () => view.focus()),
    // Ctrl+. from the editor: the selection (if any) goes along as an attachment
    cmd("omcode.chatFromEditor", () => (vscode.window.activeTextEditor?.selection.isEmpty === false ? c.addSelection() : view.focus())),
    cmd("omcode.hub", (tab?: unknown) => c.openHub(tab === "usage" || tab === "providers" ? tab : "models")),
    cmd("omcode.newSession", () => c.newSession()),
    cmd("omcode.sessions", () => c.pickSession()),
    cmd("omcode.switchFolder", () => c.switchFolder()),
    cmd("omcode.exportTranscript", () => c.exportTranscript()),
    cmd("omcode.importTranscript", () => c.importTranscript()),
    cmd("omcode.openInTui", () => c.openInTui()),
    cmd("omcode.reopenFromTui", () => c.reopenFromTui()),
    cmd("omcode.togglePlanMode", () => c.togglePlan()),
    cmd("omcode.selectModel", () => c.selectConfig("model")),
    cmd("omcode.selectThinking", () => c.selectConfig("thinking")),
    cmd("omcode.cycleThinking", () => c.cycleThinking()),
    cmd("omcode.cancel", () => c.cancel()),
    cmd("omcode.addSelection", () => c.addSelection()),
    cmd("omcode.addFile", (uri?: vscode.Uri) => c.addFile(uri)),
    cmd("omcode.attachImage", () => c.attachImage()),
    cmd("omcode.reviewTurnChanges", () => c.changes.openLast()),
    cmd("omcode.restart", () => c.restart()),
    cmd("omcode.showLog", () => c.log.show()),
    cmd("omcode.selectFolder", () => c.selectFolder()),
    cmd("omcode.setPairLevel", async () => {
      const current = settings(c.folder).pairLevel;
      const pick = await vscode.window.showQuickPick(
        LEVELS.map((l) => ({ label: l.label, description: l.level === current ? "current" : "", detail: l.detail, level: l.level })),
        { placeHolder: "Pair Programming level" },
      );
      if (!pick) return;
      const target = vscode.workspace.workspaceFolders?.length ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
      await vscode.workspace.getConfiguration("omcode").update("pairProgramming.level", pick.level, target);
    }),
    cmd("omcode.pair.approveAll", () => decide({ op: "approveAll" })),
    cmd("omcode.pair.rejectAll", async (comment?: string) => {
      const text = typeof comment === "string" ? comment : await askComment("Why? (optional, sent to omc)");
      if (text === undefined) return;
      await decide({ op: "rejectAll", comment: text });
    }),
    cmd("omcode.pair.submit", () => decide({ op: "submit" })),
    cmd("omcode.pair.openDiff", () => decide({ op: "openDiff" })),
    cmd("omcode.pair.decideHunk", async (hunkId: number, decision: "approve" | "reject", comment?: string) => {
      let text = comment;
      if (decision === "reject" && text === undefined) {
        text = await askComment(`Why reject hunk ${hunkId}? (optional, sent to omc)`);
        if (text === undefined) return;
      }
      await decide({ op: "hunk", hunkId, decision, comment: text });
    }),
    cmd("omcode.pair.decideProposal", async (decision: "approve" | "reject" | "edit", payload?: string) => {
      if (decision === "approve") await c.proposals.decide(undefined, { op: "approve" });
      else if (decision === "edit") await c.proposals.decide(undefined, { op: "edit", code: payload ?? "" });
      else {
        const fb = payload ?? (await vscode.window.showInputBox({ prompt: "Why is the proposal rejected? (sent to omc)" }));
        if (fb) await c.proposals.decide(undefined, { op: "reject", feedback: fb });
      }
    }),
    // live staging (proposals typed into the file, reviews typed in place)
    cmd("omcode.pair.primary", async () => {
      if (c.proposals.pending) await c.proposals.decide(undefined, { op: "approve" });
      else await c.gate.primary();
    }),
    cmd("omcode.pair.pause", () => (c.proposals.stage ?? c.gate.stage)?.pause()),
    cmd("omcode.pair.resume", () => (c.proposals.stage ?? c.gate.stage)?.resume()),
    cmd("omcode.pair.skip", () => (c.proposals.stage ?? c.gate.stage)?.skip()),
    cmd("omcode.pair.rewind", () => (c.proposals.stage ?? c.gate.stage)?.rewind()),
    cmd("omcode.pair.editInPlace", () => c.proposals.decide(undefined, { op: "editInPlace" })),
    cmd("omcode.pair.objectLine", () => c.proposals.objectLine() || c.gate.commentHunk()),
    cmd("omcode.pair.rejectInline", () => c.proposals.rejectInline() || c.gate.commentHunk()),
    cmd("omcode.pair.commentHunk", (hunkId?: number) => c.gate.commentHunk(hunkId)),
    cmd("omcode.pair.sendComment", (reply: vscode.CommentReply) => c.comments.reply(reply)),
  );

  return {
    model: () => c.model,
    client: () => c.client,
    controller: () => c,
    whenIdle: () => c.whenIdle(),
    send: (text) => c.send(text),
    whenReview: () => c.gate.whenReview(),
    whenProposal: () => c.proposals.whenProposal(),
    whenPermission: () => c.whenPermission(),
    answerPermission: (k, o) => c.answerPermission(k, o),
  };
}

export async function deactivate(): Promise<void> {
  await controller?.client.stop();
}
