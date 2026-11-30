// Status bar items: model · thinking, Pair Programming level, context usage, and the caption of a live proposal.
import * as vscode from "vscode";
import type { ChatItem, Meta } from "./shared/protocol";

type ProposalItem = Extract<ChatItem, { kind: "proposal" }>;

const LEVEL = { off: "Off", simple: "Simple", medium: "Medium", high: "High" } as const;

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(n);
}

export class StatusBar implements vscode.Disposable {
  private readonly model = vscode.window.createStatusBarItem("omcode.model", vscode.StatusBarAlignment.Right, 100);
  private readonly pair = vscode.window.createStatusBarItem("omcode.pair", vscode.StatusBarAlignment.Right, 99);
  private readonly usage = vscode.window.createStatusBarItem("omcode.usage", vscode.StatusBarAlignment.Right, 98);
  /** Live Coding Theater caption: the note of the line omc just typed, or whose turn it is */
  private readonly caption = vscode.window.createStatusBarItem("omcode.caption", vscode.StatusBarAlignment.Left, 1000);
  private last = "";
  private lastCaption = "";

  constructor() {
    this.model.name = "OMCode Model";
    this.model.command = "omcode.selectModel";
    this.pair.name = "OMCode Pair Programming";
    this.pair.command = "omcode.setPairLevel";
    this.usage.name = "OMCode Context";
    this.usage.command = { command: "omcode.hub", title: "Usage", arguments: ["usage"] };
    this.caption.name = "OMCode Live Proposal";
    this.caption.command = "omcode.focusChat";
  }

  /** The proposal being typed into the editor (undefined: none). */
  playing(p: ProposalItem | undefined): void {
    const key = p ? JSON.stringify([p.key, p.typed, p.total, p.paused, p.editing, p.caption]) : "";
    if (key === this.lastCaption) return;
    this.lastCaption = key;
    if (!p) {
      this.caption.hide();
      return;
    }
    const turn = p.typed >= p.total || p.editing;
    const note = p.caption && !turn ? ` · ${p.caption.length > 72 ? p.caption.slice(0, 71) + "…" : p.caption}` : "";
    this.caption.text = turn
      ? `$(bell) ${p.symbol}() is waiting for you · Ctrl+Enter approves`
      : `${p.paused ? "$(debug-pause)" : "$(record)"} L${p.typed}/${p.total} ${p.symbol}()${note}`;
    this.caption.tooltip = p.caption ? `L${p.typed} · ${p.caption}` : `omc proposes ${p.symbol}() in ${p.relPath}`;
    this.caption.backgroundColor = turn ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
    this.caption.show();
  }

  update(m: Meta): void {
    const key = JSON.stringify([m.connection, m.configOptions, m.pairLevel, m.usage, m.mode]);
    if (key === this.last) return;
    this.last = key;
    const ready = m.connection === "ready";
    const model = m.configOptions.find((o) => o.id === "model");
    const thinking = m.configOptions.find((o) => o.id === "thinking");
    const modelName = model?.options.find((o) => o.value === model.currentValue)?.name ?? model?.currentValue ?? "no model";
    if (ready) {
      this.model.text = `$(hubot) ${modelName.replace(/^Claude /, "")}${thinking ? ` · ${thinking.currentValue}` : ""}${m.mode === "plan" ? " · Plan" : ""}`;
      this.model.tooltip = "omc model (click to change)";
      this.model.command = "omcode.selectModel";
    } else {
      // always reachable, also before a folder is open or while omc starts
      this.model.text = "$(hubot) OMCode";
      this.model.tooltip = "Open the OMCode chat";
      this.model.command = "omcode.focusChat";
    }
    this.pair.text = `$(person) Pair: ${LEVEL[m.pairLevel]}`;
    this.pair.tooltip = "OMCode Pair Programming level";
    this.pair.backgroundColor = m.pairLevel !== "off" ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
    if (m.usage && m.usage.size > 0) {
      const pct = Math.round((m.usage.used / m.usage.size) * 100);
      this.usage.text = `$(dashboard) ${pct}%`;
      this.usage.tooltip = `${formatTokens(m.usage.used)}/${formatTokens(m.usage.size)} tokens${m.usage.costUSD !== undefined ? ` · $${m.usage.costUSD.toFixed(2)}` : ""}`;
      if (ready) this.usage.show();
    } else this.usage.hide();
    this.model.show();
    if (ready || m.pairLevel !== "off") this.pair.show();
    else this.pair.hide();
    if (!ready) this.usage.hide();
  }

  dispose(): void {
    this.model.dispose();
    this.pair.dispose();
    this.usage.dispose();
    this.caption.dispose();
  }
}
