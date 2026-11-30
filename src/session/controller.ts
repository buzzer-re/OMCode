// Glue between omc (OmcClient), the transcript model, the chat view, the editor bridge and Pair Programming.
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { ClientRejection, type RequestContext } from "../acp/connection";
import type {
  ContentBlock,
  ElicitationRequest,
  ElicitationResponse,
  FsReadRequest,
  FsWriteRequest,
  JsonSchemaProperty,
  PermissionRequest,
  PermissionResponse,
  SessionUpdate,
} from "../acp/types";
import { ChangeTracker } from "../bridge/changeTracker";
import { Follow } from "../bridge/follow";
import { SnapshotStore } from "../bridge/snapshots";
import { buildSpawnConfig, pairSpawnShape, settings } from "../config";
import { loginProviders, type OmcRunner, parseModels, parseRoles, parseUsage, readCredentials, runOmc } from "../hub";
import { pickImages } from "../imagePicker";
import { omcEnv, omcVersion, resolveOnPath, MIN_OMC_VERSION, versionLess } from "../omc/launcher";
import { agentDir, localRootFor, listFiles, newestPlan, sessionFileFor } from "../omc/sessionFiles";
import { describeEditor, formatEditorContext, wrapAttachment } from "./editorContext";
import { PairMcpServer } from "../pair/mcpServer";
import { LineComments } from "../pair/comments";
import { ProposalManager } from "../pair/proposalManager";
import { ProposalStore } from "../pair/proposals";
import { PairGate } from "../pair/review";
import { AutosaveGuard } from "../pair/stage";
import type { Attachment, ChatItem, CommandView, FormField, HubRequest, HubTab, ImageView, WebviewMessage } from "../shared/protocol";
import type { ChatViewProvider } from "../views/chatView";
import { configOptionViews, ChatModel } from "./model";
import { OmcClient, type StartMode } from "./omcClient";

/** omc builtins that only exist in the TUI (no text-mode handler over ACP). */
export const TUI_ONLY = [
  "settings", "setup", "tree", "branch", "rewind", "subagents", "agents", "context", "jobs",
  "goal", "guided-goal", "loop", "btw", "session", "tools", "hotkeys", "debug", "record", "pause", "skills", "restart", "clear",
  "delete", "queue", "quiet", "migrate", "open", "todo", "exit", "quit",
];

const LOCAL_COMMANDS: CommandView[] = [
  { name: "new", description: "Start a new session", source: "local" },
  { name: "resume", description: "Resume a session of this folder", source: "local" },
  { name: "plan", description: "Toggle plan mode", hint: "[prompt]", source: "local" },
  { name: "plan-review", description: "Open the newest plan of this session", source: "local" },
  { name: "model", description: "Select the model", source: "local" },
  { name: "effort", description: "Thinking level", hint: "[off|minimal|low|medium|high|xhigh|max|auto]", source: "local" },
  { name: "fork", description: "Fork this session", source: "local" },
  { name: "export", description: "Export the session to HTML", hint: "[path]", source: "local" },
  { name: "local", description: "Open a local:// file of this session", source: "local" },
  { name: "copy", description: "Copy the last answer", source: "local" },
  { name: "hub", description: "Models, usage and providers", source: "local" },
  { name: "models", description: "Browse models, set the session model and roles", source: "local" },
  { name: "usage", description: "Context, cost and provider usage limits", source: "local" },
  { name: "providers", description: "Signed-in accounts; log in or out", source: "local" },
  { name: "login", description: "Log in to a provider", hint: "[provider]", source: "local" },
  { name: "logout", description: "Log out of a provider", source: "local" },
];

interface Interaction {
  kind: "permission" | "elicitation" | "plan";
  key: string;
  resolve: (v: PermissionResponse | ElicitationResponse) => void;
}

type QueuedSend = { text: string; attachments: Attachment[] };

const PAIR_LABEL = { off: "Off", simple: "Simple", medium: "Medium", high: "High" } as const;

export class Controller implements vscode.Disposable {
  readonly model = new ChatModel();
  readonly snapshots = new SnapshotStore();
  readonly follow: Follow;
  readonly changes: ChangeTracker;
  readonly store = new ProposalStore(os.homedir());
  readonly gate: PairGate;
  readonly proposals: ProposalManager;
  readonly comments: LineComments;
  readonly guard: AutosaveGuard;
  readonly client: OmcClient;
  readonly log: vscode.OutputChannel;
  private view?: ChatViewProvider;
  private readonly interactions = new Map<string, Interaction>();
  private readonly queue: QueuedSend[] = [];
  private flushTimer?: NodeJS.Timeout;
  private sending = 0;
  private idleWaiters: (() => void)[] = [];
  private pairServer?: PairMcpServer;
  private spawnShape = "off";
  private writeChain: Promise<unknown> = Promise.resolve();
  private versionChecked = false;
  private tuiTerminal?: vscode.Terminal;
  private readonly subs: vscode.Disposable[] = [];
  private stateListeners: (() => void)[] = [];
  /** last text editor the user had in front (the chat webview takes focus when they send) */
  private lastEditor = vscode.window.activeTextEditor;
  folder?: string;

  constructor(private readonly ctx: vscode.ExtensionContext) {
    this.log = vscode.window.createOutputChannel("OMCode");
    this.follow = new Follow(() => settings(this.folder).followAgent);
    this.changes = new ChangeTracker(this.snapshots);
    const host = {
      model: this.model,
      flush: () => this.flush(),
      focusChat: () => void this.view?.reveal(),
      cwd: () => this.folder,
    };
    this.guard = new AutosaveGuard(ctx.workspaceState);
    void this.guard.recover();
    const stageOptions = () => {
      const s = settings(this.folder);
      return { linesPerSecond: s.typingSpeed, dim: s.dimFile };
    };
    this.comments = new LineComments({
      ranges: (doc) => [...this.proposals.ranges(doc), ...this.gate.ranges(doc)],
      submit: (uri, line, text) => void (this.proposals.onComment(uri, line, text) || this.gate.onComment(uri, line, text)),
    });
    this.gate = new PairGate(host, this.snapshots, this.store, this.guard, stageOptions, () => this.comments);
    this.proposals = new ProposalManager(host, this.store, this.guard, stageOptions, () => this.comments);
    this.model.setMeta({ pairLevel: settings().pairLevel, connection: "nofolder" });
    this.client = new OmcClient({
      spawnConfig: () => buildSpawnConfig(this.ctx, this.folder!, () => this.ensurePairServer()),
      onUpdate: (u) => this.onUpdate(u),
      onCompaction: (phase, n) => {
        this.model.setMeta({ compacting: phase === "start" ? (n.reason ?? "compacting") : undefined });
        if (phase === "end" && n.errorMessage) this.model.notice("warning", `Compaction failed: ${n.errorMessage}`);
        this.flush();
      },
      onState: () => this.onState(),
      onSessionReset: () => {
        this.model.clear();
        this.model.setMeta({ title: undefined, todos: [], usage: undefined });
        void this.proposals.reset();
        this.flush();
      },
      fsRead: (p) => this.fsRead(p),
      fsWrite: (p) => this.serializedWrite(p),
      permission: (p, c) => this.permission(p, c),
      elicitation: (p, c) => this.elicitation(p, c),
      settlePending: async (reason) => {
        await this.gate.settle();
        await this.proposals.settle();
        if (reason === "close") for (const i of [...this.interactions.values()]) this.cancelInteraction(i);
      },
      log: (l) => {
        this.log.appendLine(l);
        // e2e runs mirror omc's log to a file (scripts/run-vscode-tests.mjs)
        if (process.env.OMCODE_E2E_LOG) fs.appendFileSync(process.env.OMCODE_E2E_LOG, l + "\n");
      },
      trace: () => settings(this.folder).trace,
    });
    this.subs.push(
      this.log,
      this.snapshots,
      this.follow,
      this.gate,
      vscode.workspace.registerTextDocumentContentProvider("omcode-snapshot", this.snapshots),
      this.comments,
      vscode.languages.registerCodeLensProvider([{ scheme: "omcode-snapshot" }, { scheme: "file" }, { scheme: "untitled" }], this.gate),
      vscode.languages.registerCodeLensProvider([{ scheme: "file" }, { scheme: "untitled" }], {
        provideCodeLenses: (doc) => this.proposals.lenses(doc),
        onDidChangeCodeLenses: this.proposals.onDidChangeLenses,
      }),
      vscode.workspace.onDidChangeConfiguration((e) => this.onConfigChange(e)),
      vscode.window.onDidChangeActiveTextEditor((ed) => {
        if (ed && ed.document.uri.scheme !== "output") this.lastEditor = ed;
      }),
      vscode.window.onDidCloseTerminal((t) => {
        if (t === this.tuiTerminal) void this.reopenFromTui();
      }),
    );
  }

  dispose(): void {
    void this.client.stop();
    this.pairServer?.dispose();
    for (const s of this.subs) s.dispose();
  }

  attachView(view: ChatViewProvider): void {
    this.view = view;
  }

  onViewReady(): void {
    this.model.forceReset();
    this.flush(true);
    void this.ensureStarted();
  }

  onStateChange(f: () => void): void {
    this.stateListeners.push(f);
  }

  // ───────────────────────── lifecycle ─────────────────────────

  pickFolder(): string | undefined {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (!folders.length) return undefined;
    const stored = this.ctx.workspaceState.get<string>("omcode.folder");
    if (stored && folders.some((f) => f.uri.fsPath === stored)) return stored;
    const active = vscode.window.activeTextEditor?.document.uri;
    const fromEditor = active ? vscode.workspace.getWorkspaceFolder(active) : undefined;
    return (fromEditor ?? folders[0]).uri.fsPath;
  }

  async ensureStarted(mode?: StartMode, sessionId?: string): Promise<boolean> {
    if (this.client.running && !mode) return true;
    if (this.model.meta.connection === "tui" && !mode) return false;
    this.folder = this.folder ?? this.pickFolder();
    if (!this.folder) {
      this.model.setMeta({ connection: "nofolder" });
      this.flush();
      return false;
    }
    this.store.setCwd(this.folder);
    const s = settings(this.folder);
    await this.checkVersion(s.omcPath, s.agentDir);
    this.spawnShape = pairSpawnShape(s.pairLevel);
    this.model.setMeta({ pairLevel: s.pairLevel, cwd: this.folder, cwdLabel: this.cwdLabel(this.folder) });
    try {
      await this.client.start(this.folder, mode ?? (s.autoContinue ? "continue" : "new"), sessionId);
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log.appendLine(`start failed: ${msg}`);
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        void vscode.window
          .showErrorMessage(`omc not found at "${s.omcPath}". Install omc or set omcode.omcPath.`, "Open Settings")
          .then((b) => b && vscode.commands.executeCommand("workbench.action.openSettings", "omcode.omcPath"));
      }
      return false;
    }
  }

  private async checkVersion(omcPath: string, agentDir?: string): Promise<void> {
    if (this.versionChecked) return;
    this.versionChecked = true;
    void agentDir;
    const v = await omcVersion(omcPath);
    if (v) {
      this.model.setMeta({ omcVersion: v });
      if (versionLess(v, MIN_OMC_VERSION)) {
        const where = resolveOnPath(omcPath) ?? omcPath;
        void vscode.window
          .showWarningMessage(
            `${where} is omc ${v}; OMCode needs ${MIN_OMC_VERSION} or newer. Update it (omc update, or make install in your omc checkout) or point omcode.omcPath at a newer build.`,
            "Open Settings",
          )
          .then((b) => b && vscode.commands.executeCommand("workbench.action.openSettings", "omcode.omcPath"));
      }
    }
  }

  private cwdLabel(p: string): string {
    const home = os.homedir();
    const s = p === home ? "~" : p.startsWith(home + path.sep) ? "~" + p.slice(home.length) : p;
    return s.length > 40 ? "…" + s.slice(-39) : s;
  }

  async selectFolder(): Promise<void> {
    const pick = await vscode.window.showWorkspaceFolderPick({ placeHolder: "Folder for OMCode sessions" });
    if (!pick || pick.uri.fsPath === this.folder) return;
    await this.ctx.workspaceState.update("omcode.folder", pick.uri.fsPath);
    this.folder = pick.uri.fsPath;
    await this.ensureStarted("continue");
  }

  async restart(): Promise<void> {
    const id = this.client.sessionId;
    this.versionChecked = false;
    await this.ensureStarted(id ? "load" : "continue", id);
  }

  private onConfigChange(e: vscode.ConfigurationChangeEvent): void {
    if (!e.affectsConfiguration("omcode")) return;
    const s = settings(this.folder);
    if (e.affectsConfiguration("omcode.pairProgramming.level")) {
      this.model.setMeta({ pairLevel: s.pairLevel });
      const shape = pairSpawnShape(s.pairLevel);
      const needsRestart = shape !== this.spawnShape && this.client.running;
      this.spawnShape = shape;
      if (needsRestart) {
        const deferred = this.client.busy;
        this.model.notice("info", `Pair Programming: ${PAIR_LABEL[s.pairLevel]}${deferred ? " (applies after the current turn)" : ""}`);
        void this.client.restart().catch((err) => this.log.appendLine(`restart failed: ${String(err)}`));
      } else this.model.notice("info", `Pair Programming: ${PAIR_LABEL[s.pairLevel]}`);
      this.flush();
    }
    if (["omcode.omcPath", "omcode.extraArgs", "omcode.agentDir"].some((k) => e.affectsConfiguration(k)) && this.client.running) {
      this.versionChecked = false;
      void this.client.restart().catch((err) => this.log.appendLine(`restart failed: ${String(err)}`));
    }
  }

  private async ensurePairServer(): Promise<PairMcpServer> {
    if (!this.pairServer) {
      const version = String((this.ctx.extension.packageJSON as { version?: string }).version ?? "0");
      this.pairServer = new PairMcpServer(version, (args) => this.proposals.propose(args), (l) => this.log.appendLine(l));
      await this.pairServer.listen();
    }
    return this.pairServer;
  }

  // ───────────────────────── state & view ─────────────────────────

  private onState(): void {
    const c = this.client;
    const connection = this.model.meta.connection === "tui" && c.connection === "stopped" ? "tui" : c.connection === "stopped" && !this.folder ? "nofolder" : c.connection;
    this.model.setMeta({
      connection,
      connectionDetail: c.connectionDetail,
      busy: c.busy || this.sending > 0,
      sessionId: c.sessionId,
      configOptions: configOptionViews(c.configOptions),
      mode: c.configOptions.find((o) => o.id === "mode")?.currentValue ?? this.model.meta.mode,
      omcVersion: c.agentVersion ?? this.model.meta.omcVersion,
    });
    if (c.connection === "crashed") {
      void this.gate.settle();
      void this.proposals.settle();
      for (const i of [...this.interactions.values()]) this.cancelInteraction(i);
    }
    this.flush();
    this.checkIdle();
    for (const f of this.stateListeners) f();
  }

  flush(now = false): void {
    if (now) {
      this.doFlush();
      return;
    }
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => this.doFlush(), 16);
  }

  private doFlush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    for (const f of this.stateListeners) f();
    if (!this.view?.isReady) return;
    const p = this.model.take();
    if (!p) return;
    if (p.reset) this.view.post({ type: "reset", items: p.items, meta: p.meta });
    else this.view.post({ type: "patch", upserts: p.upserts, removes: p.removes, meta: p.meta });
  }

  get idle(): boolean {
    return this.sending === 0 && this.client.idle && this.model.meta.connection === "ready" && !this.gate.active && this.interactions.size === 0;
  }

  whenIdle(): Promise<void> {
    if (this.idle) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    this.idleWaiters.push(resolve);
    return promise;
  }

  private checkIdle(): void {
    if (!this.idle) return;
    for (const w of this.idleWaiters.splice(0)) w();
  }

  private onUpdate(u: SessionUpdate): void {
    this.model.apply(u);
    if (u.sessionUpdate === "available_commands_update") this.mergeCommands();
    if (u.sessionUpdate === "config_option_update") this.onState();
    this.flush();
  }

  private mergeCommands(): void {
    const local = new Set(LOCAL_COMMANDS.map((c) => c.name).concat(TUI_ONLY, ["switch"]));
    const omc = this.model.meta.commands.filter((c) => c.source === "omc" && !local.has(c.name));
    const tui: CommandView[] = TUI_ONLY.map((name) => ({ name, description: "Runs in the omc TUI", source: "tui" }));
    this.model.setMeta({ commands: [...LOCAL_COMMANDS, ...omc, ...tui] });
  }

  // ───────────────────────── editor bridge ─────────────────────────

  private openDoc(file: string): vscode.TextDocument | undefined {
    return vscode.workspace.textDocuments.find((d) => d.uri.scheme === "file" && d.uri.fsPath === file);
  }

  private async readDisk(file: string): Promise<string | null> {
    try {
      return Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.file(file))).toString("utf8");
    } catch {
      return null;
    }
  }

  private async fsRead(p: FsReadRequest): Promise<{ content: string }> {
    // a staged buffer holds proposed code that is not on disk: omc must read the real file
    const staged = this.gate.reviewingPath === p.path || this.proposals.stage?.uri.fsPath === p.path;
    const doc = staged ? undefined : this.openDoc(p.path);
    const text = doc ? doc.getText() : await this.readDisk(p.path);
    if (text === null) throw new ClientRejection(`ENOENT: ${p.path}`);
    return { content: text };
  }

  private serializedWrite(p: FsWriteRequest): Promise<object> {
    const run = this.writeChain.then(() => this.fsWrite(p));
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  private async fsWrite(p: FsWriteRequest): Promise<object> {
    const file = p.path;
    const oldText = await this.readDisk(file);
    const doc = this.openDoc(file);
    if (doc?.isDirty) {
      void vscode.window.showWarningMessage(`omc tried to write ${path.basename(file)}, which has unsaved changes.`, "Save", "Revert").then(async (b) => {
        if (!b) return;
        await vscode.window.showTextDocument(doc);
        await vscode.commands.executeCommand(b === "Save" ? "workbench.action.files.save" : "workbench.action.files.revert");
      });
      throw new ClientRejection(
        `The user has unsaved changes to ${file} in VS Code; nothing was written. Wait for the user to save or revert, re-read the file, then redo the change.`,
      );
    }
    const level = settings(this.folder).pairLevel;
    let write: string | null = p.content;
    let reject: string | undefined;
    if (level !== "off") {
      const o = await this.gate.review(level, file, oldText, p.content);
      write = o.write;
      if (o.reply !== "ok") reject = o.reply.reject;
    } else if (oldText === p.content) write = null;
    if (write !== null) {
      const uri = vscode.Uri.file(file);
      await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(file)));
      await vscode.workspace.fs.writeFile(uri, Buffer.from(write, "utf8"));
      this.changes.record(file, oldText, write);
      void this.follow.onWrite(file, oldText, write);
    }
    if (reject !== undefined) throw new ClientRejection(reject);
    return {};
  }

  // ───────────────────────── permissions, forms, plans ─────────────────────────

  private cancelInteraction(i: Interaction): void {
    this.interactions.delete(i.key);
    if (i.kind === "permission") {
      this.model.update(i.key, "permission", (it) => (it.state = "cancelled"));
      i.resolve({ outcome: { outcome: "cancelled" } });
    } else if (i.kind === "elicitation") {
      this.model.update(i.key, "elicitation", (it) => (it.state = "cancelled"));
      i.resolve({ action: "cancel" });
    } else {
      this.model.update(i.key, "planReview", (it) => (it.state = "cancelled"));
      i.resolve({ action: "cancel" });
    }
    this.flush();
    this.checkIdle();
  }

  private wait<T extends PermissionResponse | ElicitationResponse>(kind: Interaction["kind"], key: string, ctx: RequestContext): Promise<T> {
    const { promise, resolve } = Promise.withResolvers<T>();
    const i: Interaction = { kind, key, resolve: resolve as Interaction["resolve"] };
    this.interactions.set(key, i);
    ctx.signal.addEventListener("abort", () => this.interactions.has(key) && this.cancelInteraction(i));
    for (const w of this.permissionWaiters.splice(0)) if (kind === "permission") w(key);
    void this.view?.reveal();
    return promise;
  }

  private permissionWaiters: ((key: string) => void)[] = [];

  whenPermission(): Promise<{ requestKey: string; title: string }> {
    const pending = [...this.interactions.values()].find((i) => i.kind === "permission");
    const titleOf = (key: string) => {
      const it = this.model.get(key);
      return it?.kind === "permission" ? it.title : "";
    };
    if (pending) return Promise.resolve({ requestKey: pending.key, title: titleOf(pending.key) });
    const { promise, resolve } = Promise.withResolvers<{ requestKey: string; title: string }>();
    this.permissionWaiters.push((key) => resolve({ requestKey: key, title: titleOf(key) }));
    return promise;
  }

  private async permission(p: PermissionRequest, ctx: RequestContext): Promise<PermissionResponse> {
    const s = settings(this.folder);
    const allowOnce = p.options.find((o) => o.kind === "allow_once")?.optionId ?? "allow_once";
    if (s.pairLevel === "off" && !s.confirmShellCommands) return { outcome: { outcome: "selected", optionId: allowOnce } };
    const key = this.model.nextKey("perm");
    const cmd = p.toolCall.content?.find((c) => c.type === "content" && c.content.type === "text");
    this.model.closeAssistant();
    this.model.upsert({
      kind: "permission",
      key,
      requestKey: key,
      title: p.toolCall.title ?? "Tool call",
      command: cmd && cmd.type === "content" && cmd.content.type === "text" ? cmd.content.text : undefined,
      options: p.options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
      pair: s.pairLevel !== "off",
      state: "pending",
    });
    this.flush();
    return this.wait<PermissionResponse>("permission", key, ctx);
  }

  answerPermission(requestKey: string, optionId: string): void {
    const i = this.interactions.get(requestKey);
    if (!i || i.kind !== "permission") return;
    this.interactions.delete(requestKey);
    this.model.update(requestKey, "permission", (it) => {
      it.state = "answered";
      it.answer = it.options.find((o) => o.optionId === optionId)?.name ?? optionId;
    });
    this.flush();
    i.resolve({ outcome: { outcome: "selected", optionId } });
    this.checkIdle();
  }

  private async elicitation(p: ElicitationRequest, ctx: RequestContext): Promise<ElicitationResponse> {
    const key = this.model.nextKey("el");
    this.model.closeAssistant();
    if (p.message.startsWith('Approve plan "')) {
      const sessionFile = this.client.sessionId && this.folder ? sessionFileFor(this.client.sessionId, this.folder, omcEnv(settings(this.folder).agentDir)) : undefined;
      const planPath = sessionFile ? newestPlan(localRootFor(sessionFile)) : undefined;
      this.model.upsert({ kind: "planReview", key, requestKey: key, message: p.message, planPath, state: "pending" });
      this.flush();
      if (planPath) void this.openPlan(planPath);
      return this.wait<ElicitationResponse>("plan", key, ctx);
    }
    this.model.upsert({ kind: "elicitation", key, requestKey: key, message: p.message, fields: formFields(p), state: "pending" });
    this.flush();
    return this.wait<ElicitationResponse>("elicitation", key, ctx);
  }

  private async openPlan(planPath: string): Promise<void> {
    const uri = vscode.Uri.file(planPath);
    try {
      await vscode.commands.executeCommand("markdown.showPreviewToSide", uri);
    } catch {
      await vscode.window.showTextDocument(uri, { viewColumn: vscode.ViewColumn.Beside, preview: true, preserveFocus: true });
    }
  }

  answerElicitation(requestKey: string, action: "accept" | "cancel", content?: Record<string, unknown>): void {
    const i = this.interactions.get(requestKey);
    if (!i || i.kind !== "elicitation") return;
    this.interactions.delete(requestKey);
    this.model.update(requestKey, "elicitation", (it) => (it.state = action === "accept" ? "submitted" : "cancelled"));
    this.flush();
    i.resolve(action === "accept" ? { action: "accept", content: content ?? {} } : { action: "cancel" });
    this.checkIdle();
  }

  answerPlan(requestKey: string, choice: "approve" | "refine", feedback: string): void {
    const i = this.interactions.get(requestKey);
    if (!i || i.kind !== "plan") return;
    this.interactions.delete(requestKey);
    this.model.update(requestKey, "planReview", (it) => (it.state = choice === "approve" ? "approved" : "refined"));
    this.flush();
    i.resolve({ action: "accept", content: { value: choice === "approve" ? "Approve and execute" : "Refine plan" } });
    const fb = feedback.trim();
    if (choice === "refine" && fb) void this.steerOrQueue({ text: `Refinement feedback on the plan:\n${fb}`, attachments: [] });
    this.checkIdle();
  }

  // ───────────────────────── prompting ─────────────────────────

  /** Date/time and the open file, attached to every message (prompt and steering). */
  private editorContext(): string {
    const active = vscode.window.activeTextEditor;
    const ed = active && active.document.uri.scheme !== "output" ? active : this.lastEditor;
    const open = ed && !ed.document.isClosed ? ed : undefined;
    return formatEditorContext(new Date(), Intl.DateTimeFormat().resolvedOptions().timeZone, describeEditor(open, this.folder));
  }

  private blocks(q: QueuedSend): { blocks: ContentBlock[]; images: ImageView[] } {
    const blocks: ContentBlock[] = [];
    const images: ImageView[] = [];
    if (q.text.trim()) blocks.push({ type: "text", text: q.text });
    for (const a of q.attachments) {
      if (a.kind === "image") {
        blocks.push({ type: "image", data: a.data, mimeType: a.mimeType });
        images.push({ data: a.data, mimeType: a.mimeType, name: a.name });
      } else blocks.push({ type: "resource", resource: { uri: a.uri, text: wrapAttachment(a.label, a.text), mimeType: "text/plain" } });
    }
    if (settings(this.folder).editorContext) blocks.push({ type: "text", text: this.editorContext() });
    return { blocks, images };
  }

  private displayText(q: QueuedSend): string {
    const res = q.attachments.filter((a) => a.kind === "resource").map((a) => (a.kind === "resource" ? `📎 ${a.label}` : ""));
    return [q.text, ...res].filter(Boolean).join("\n");
  }

  async send(text: string, attachments: Attachment[] = []): Promise<void> {
    const q: QueuedSend = { text, attachments };
    const t = text.trim();
    if (t.startsWith("/") && !attachments.length && (await this.slash(t))) return;
    if (!t && !attachments.length) return;
    if (!(await this.ensureStarted())) {
      this.model.notice("error", "omc is not running.", [{ label: "Restart", command: "omcode.restart" }]);
      this.flush();
      return;
    }
    if (this.client.busy || this.sending > 0) {
      await this.steerOrQueue(q);
      return;
    }
    await this.runPrompt(q);
  }

  private async steerOrQueue(q: QueuedSend): Promise<void> {
    if (!this.client.busy) {
      if (this.sending > 0) this.enqueue(q);
      else await this.runPrompt(q);
      return;
    }
    try {
      const { blocks, images } = this.blocks(q);
      const r = await this.client.steer(blocks);
      if (r.outcome === "injected") {
        this.model.addUser(this.displayText(q), images);
        this.flush();
        return;
      }
    } catch (e) {
      this.log.appendLine(`steering failed: ${String(e)}`);
    }
    this.enqueue(q);
  }

  private enqueue(q: QueuedSend): void {
    this.queue.push(q);
    this.model.setMeta({ queue: this.queue.map((x) => x.text) });
    this.flush();
  }

  dequeue(): void {
    const q = this.queue.pop();
    if (!q) return;
    this.model.setMeta({ queue: this.queue.map((x) => x.text) });
    this.flush();
    this.view?.post({ type: "insertText", text: q.text });
  }

  private async runPrompt(q: QueuedSend): Promise<void> {
    const { blocks, images } = this.blocks(q);
    this.model.addUser(this.displayText(q), images);
    this.follow.clearAll();
    this.sending++;
    this.onState();
    try {
      const r = await this.client.prompt(blocks);
      if (r.stopReason === "cancelled") this.model.notice("info", "Stopped.");
      else if (r.stopReason === "max_tokens") this.model.notice("warning", "The model hit its output token limit.");
      else if (r.stopReason === "refusal") this.model.notice("error", "The model refused to answer.");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg !== "omc exited") this.model.notice("error", msg);
    } finally {
      this.model.closeAssistant();
      const files = this.changes.endTurn(this.folder);
      if (files.length) this.model.upsert({ kind: "changes", key: this.model.nextKey("ch"), files });
      this.sending--;
      this.onState();
    }
    const next = this.queue.shift();
    if (next) {
      this.model.setMeta({ queue: this.queue.map((x) => x.text) });
      void this.runPrompt(next);
    }
  }

  async cancel(): Promise<void> {
    this.queue.length = 0;
    this.model.setMeta({ queue: [] });
    await this.client.cancel();
    this.flush();
  }

  // ───────────────────────── slash commands ─────────────────────────

  private async slash(t: string): Promise<boolean> {
    const m = /^\/([\w:-]+)\s*([\s\S]*)$/.exec(t);
    if (!m) return false;
    const [, name, rest] = m;
    const arg = rest.trim();
    switch (name) {
      case "new":
        await this.newSession();
        return true;
      case "resume":
        await this.pickSession();
        return true;
      case "plan":
        await this.togglePlan();
        if (arg) await this.send(arg);
        return true;
      case "plan-review":
        await this.planReview();
        return true;
      case "model":
      case "switch":
        if (arg) return false;
        await this.selectConfig("model");
        return true;
      case "effort":
        if (arg) return false;
        await this.selectConfig("thinking");
        return true;
      case "fork":
        await this.fork();
        return true;
      case "export":
        await this.exportHtml(arg);
        return true;
      case "local":
        await this.openLocal();
        return true;
      case "copy": {
        const last = this.model.lastAssistantText();
        if (last) await vscode.env.clipboard.writeText(last);
        this.model.notice("info", last ? "Copied the last answer." : "Nothing to copy yet.");
        this.flush();
        return true;
      }
      case "hub":
      case "models":
        await this.openHub("models");
        return true;
      case "usage":
        if (arg) return false;
        await this.openHub("usage");
        return true;
      case "login":
        if (arg) {
          this.login(arg);
          return true;
        }
        await this.openHub("providers");
        return true;
      case "providers":
      case "logout":
        await this.openHub("providers");
        return true;
    }
    if (TUI_ONLY.includes(name)) {
      this.model.notice("info", `/${name} runs in the omc TUI.`, [{ label: "Open in omc TUI", command: "omcode.openInTui" }]);
      this.flush();
      return true;
    }
    return false;
  }

  private refuseWhileBusy(): boolean {
    if (!this.client.busy && this.sending === 0) return false;
    void vscode.window.showWarningMessage("Wait for the current turn to finish.");
    return true;
  }

  async newSession(): Promise<void> {
    if (this.refuseWhileBusy()) return;
    if (!this.client.running) {
      await this.ensureStarted("new");
      return;
    }
    await this.client.switchSession("new");
  }

  async pickSession(): Promise<void> {
    if (this.refuseWhileBusy()) return;
    if (!(await this.ensureStarted())) return;
    const list = (await this.client.listSessions()).filter((s) => (s._meta?.messageCount ?? 0) > 0);
    if (!list.length) {
      void vscode.window.showInformationMessage("No saved sessions for this folder.");
      return;
    }
    const items = list.map((s) => ({
      label: s.title || "(untitled)",
      description: s.updatedAt ? relativeTime(s.updatedAt) : "",
      detail: `${s._meta?.messageCount ?? 0} messages · ${s.sessionId.slice(0, 8)}${s.sessionId === this.client.sessionId ? " · current" : ""}`,
      id: s.sessionId,
    }));
    const pick = await vscode.window.showQuickPick(items, { placeHolder: "Resume a session", matchOnDetail: true });
    if (!pick || pick.id === this.client.sessionId) return;
    await this.client.switchSession("load", pick.id);
  }

  async togglePlan(): Promise<void> {
    if (!(await this.ensureStarted())) return;
    const mode = this.client.configOptions.find((o) => o.id === "mode");
    if (!mode?.options.some((o) => o.value === "plan")) {
      void vscode.window.showWarningMessage("Plan mode is not available (plan.enabled is off or tools are disabled).");
      return;
    }
    await this.setConfig("mode", mode.currentValue === "plan" ? "default" : "plan");
  }

  async setConfig(configId: string, value: string): Promise<void> {
    try {
      await this.client.setConfig(configId, value);
    } catch (e) {
      void vscode.window.showErrorMessage(e instanceof Error ? e.message : String(e));
    }
  }

  async selectConfig(id: "model" | "thinking"): Promise<void> {
    if (!(await this.ensureStarted())) return;
    const opt = this.client.configOptions.find((o) => o.id === id);
    if (!opt) {
      void vscode.window.showWarningMessage(id === "model" ? "No models available. Log in to a provider first (/login)." : "This model has no thinking levels.");
      return;
    }
    const pick = await vscode.window.showQuickPick(
      opt.options.map((o) => ({ label: o.name, description: o.value === opt.currentValue ? "current" : o.description, value: o.value })),
      { placeHolder: id === "model" ? "Model" : "Thinking level", matchOnDescription: true },
    );
    if (pick) await this.setConfig(id, pick.value);
  }

  async cycleThinking(): Promise<void> {
    const opt = this.client.configOptions.find((o) => o.id === "thinking");
    if (!opt?.options.length) return;
    const i = opt.options.findIndex((o) => o.value === opt.currentValue);
    await this.setConfig("thinking", opt.options[(i + 1) % opt.options.length].value);
  }

  // ───────────────────────── hub: models, usage, providers ─────────────────────────

  private omcRunner(): OmcRunner {
    const s = settings(this.folder);
    return { omcPath: s.omcPath, env: omcEnv(s.agentDir), cwd: this.folder };
  }

  async openHub(tab: HubTab): Promise<void> {
    await this.view?.focus();
    this.view?.post({ type: "hubOpen", tab });
  }

  /** Webview Hub requests (also driven directly by the e2e tests). */
  async hub(req: HubRequest): Promise<void> {
    const r = this.omcRunner();
    const fail = (part: HubTab, e: unknown): void => this.view?.post({ type: "hubData", data: { part, error: e instanceof Error ? e.message : String(e) } });
    switch (req.op) {
      case "load":
        if (req.part === "models") {
          try {
            const [models, roles] = await Promise.all([runOmc(r, ["models", "--json"], 60_000), runOmc(r, ["config", "get", "modelRoles", "--json"]).catch(() => "{}")]);
            this.view?.post({ type: "hubData", data: { part: "models", models: parseModels(models), roles: parseRoles(roles) } });
          } catch (e) {
            fail("models", e);
          }
        } else if (req.part === "usage") {
          try {
            if (req.refresh) await runOmc(r, ["usage", "invalidate"]).catch(() => "");
            this.view?.post({ type: "hubData", data: parseUsage(await runOmc(r, ["usage", "--json"], 60_000)) });
          } catch (e) {
            fail("usage", e);
          }
        } else {
          try {
            const providers = await loginProviders(r);
            this.view?.post({ type: "hubData", data: { part: "providers", providers, credentials: readCredentials(agentDir(r.env)) } });
          } catch (e) {
            fail("providers", e);
          }
        }
        return;
      case "useModel": {
        const opt = this.client.configOptions.find((o) => o.id === "model");
        if (!opt?.options.some((o) => o.value === req.selector)) {
          void vscode.window.showWarningMessage(`${req.selector} is not available to this session (omc's enabledModels, or it needs a restart after a login).`);
          return;
        }
        await this.setConfig("model", req.selector);
        return;
      }
      case "setRole":
        try {
          // `config set modelRoles` replaces the whole record: merge into what the global config.yml has
          const global: unknown = JSON.parse(await runOmc(r, ["config", "list", "--scope", "global", "--json"]));
          const entry = typeof global === "object" && global !== null ? (global as Record<string, { value?: unknown }>).modelRoles : undefined;
          const roles = entry && typeof entry.value === "object" && entry.value !== null ? { ...(entry.value as Record<string, unknown>) } : {};
          roles[req.role] = req.selector;
          const out: unknown = JSON.parse(await runOmc(r, ["config", "set", "modelRoles", JSON.stringify(roles), "--json"]));
          const by = typeof out === "object" && out !== null ? (out as { overriddenBy?: string }).overriddenBy : undefined;
          if (by) void vscode.window.showWarningMessage(`Saved the ${req.role} role, but the ${by} setting overrides it.`);
          await this.hub({ op: "load", part: "models" });
        } catch (e) {
          void vscode.window.showErrorMessage(`Could not set the ${req.role} model: ${e instanceof Error ? e.message : String(e)}`);
        }
        return;
      case "login":
        this.login(req.provider);
        return;
      case "logout": {
        const ok = await vscode.window.showWarningMessage(`Log out of ${req.provider}? omc forgets its stored credentials.`, { modal: true }, "Log out");
        if (ok !== "Log out") return;
        try {
          await runOmc(r, ["logout", req.provider]);
        } catch (e) {
          void vscode.window.showErrorMessage(`Logout failed: ${e instanceof Error ? e.message : String(e)}`);
        }
        await this.credentialsChanged();
        return;
      }
    }
  }

  /** `omc login <id>` needs prompts (browser, pasted code, API key): it runs in a terminal; omc restarts after. */
  login(provider: string): void {
    const r = this.omcRunner();
    const term = vscode.window.createTerminal({ name: `omc login ${provider}`, shellPath: r.omcPath, shellArgs: ["login", provider], cwd: r.cwd, env: r.env });
    term.show();
    const sub = vscode.window.onDidCloseTerminal((t) => {
      if (t !== term) return;
      sub.dispose();
      void this.credentialsChanged();
    });
    this.subs.push(sub);
  }

  /** New or removed credentials: refresh the Hub and restart omc (deferred past a running turn) so models follow. */
  private async credentialsChanged(): Promise<void> {
    await this.hub({ op: "load", part: "providers" });
    if (this.client.running) {
      this.model.notice("info", `Accounts changed: omc restarts to pick them up${this.client.busy ? " after the current turn" : ""}.`);
      this.flush();
      void this.client.restart().catch((err) => this.log.appendLine(`restart failed: ${String(err)}`));
    }
  }

  private async fork(): Promise<void> {
    if (this.refuseWhileBusy() || !(await this.ensureStarted())) return;
    try {
      const id = await this.client.fork();
      await this.client.switchSession("load", id);
      this.model.notice("info", "Forked into a new session.");
      this.flush();
    } catch (e) {
      void vscode.window.showErrorMessage(`Fork failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private sessionFile(): string | undefined {
    if (!this.client.sessionId || !this.folder) return undefined;
    return sessionFileFor(this.client.sessionId, this.folder, omcEnv(settings(this.folder).agentDir));
  }

  private async exportHtml(arg: string): Promise<void> {
    const file = this.sessionFile();
    if (!file) {
      void vscode.window.showWarningMessage("This session is not on disk yet.");
      return;
    }
    const s = settings(this.folder);
    const out = arg ? path.resolve(this.folder ?? os.homedir(), arg) : path.join(os.tmpdir(), `omc-${this.client.sessionId}.html`);
    const { promise, resolve } = Promise.withResolvers<string | undefined>();
    execFile(s.omcPath, ["--export", file, out], { env: omcEnv(s.agentDir), cwd: this.folder, timeout: 60_000 }, (err, _o, stderr) =>
      resolve(err ? stderr.trim() || err.message : undefined),
    );
    const err = await promise;
    if (err) {
      void vscode.window.showErrorMessage(`Export failed: ${err}`);
      return;
    }
    this.model.notice("info", `Exported to ${out}`);
    this.flush();
    await vscode.env.openExternal(vscode.Uri.file(out));
  }

  async planReview(): Promise<void> {
    const file = this.sessionFile();
    const plan = file ? newestPlan(localRootFor(file)) : undefined;
    if (!plan) {
      this.model.notice("info", "No plan file in this session.");
      this.flush();
      return;
    }
    await this.openPlan(plan);
  }

  private async openLocal(): Promise<void> {
    const file = this.sessionFile();
    const root = file ? localRootFor(file) : undefined;
    const files = root ? listFiles(root) : [];
    if (!root || !files.length) {
      this.model.notice("info", "No local:// files in this session.");
      this.flush();
      return;
    }
    const pick = await vscode.window.showQuickPick(
      files.map((f) => ({ label: path.relative(root, f.path), description: relativeTime(new Date(f.mtimeMs).toISOString()), p: f.path })),
      { placeHolder: "local:// files" },
    );
    if (pick) await vscode.window.showTextDocument(vscode.Uri.file(pick.p));
  }

  // ───────────────────────── TUI hand-off ─────────────────────────

  async openInTui(): Promise<void> {
    if (this.refuseWhileBusy()) return;
    if (!this.folder && !(await this.ensureStarted())) return;
    const s = settings(this.folder);
    const sessionFile = this.sessionFile();
    await this.client.stop();
    this.model.setMeta({ connection: "tui" });
    this.flush();
    const args = [...(sessionFile ? ["--resume", sessionFile] : []), ...(s.pairLevel !== "off" ? ["--approval-mode", "always-ask"] : []), ...s.extraArgs];
    const env: Record<string, string> = { OMC_NO_UPDATE_CHECK: "1" };
    if (s.agentDir) env.OMC_CODING_AGENT_DIR = s.agentDir;
    this.tuiTerminal = vscode.window.createTerminal({ name: "omc", cwd: this.folder, shellPath: s.omcPath, shellArgs: args, env });
    this.tuiTerminal.show();
  }

  async reopenFromTui(): Promise<void> {
    const t = this.tuiTerminal;
    this.tuiTerminal = undefined;
    t?.dispose();
    if (this.model.meta.connection !== "tui") return;
    this.model.setMeta({ connection: "starting" });
    await this.ensureStarted("continue");
  }

  // ───────────────────────── webview messages ─────────────────────────

  async onWebviewMessage(m: WebviewMessage): Promise<void> {
    switch (m.type) {
      case "send":
        await this.send(m.text, m.attachments);
        return;
      case "cancel":
        await this.cancel();
        return;
      case "dequeue":
        this.dequeue();
        return;
      case "setConfig":
        await this.setConfig(m.configId, m.value);
        return;
      case "permission":
        this.answerPermission(m.requestKey, m.optionId);
        return;
      case "elicitation":
        this.answerElicitation(m.requestKey, m.action, m.content);
        return;
      case "planReview":
        this.answerPlan(m.requestKey, m.choice, m.feedback);
        return;
      case "review":
        await this.gate.decide(m.reviewId, m.decision);
        return;
      case "proposal":
        this.proposals.decide(m.proposalId, m.decision);
        return;
      case "openFile":
        await this.openFile(m.path, m.line);
        return;
      case "openDiff":
        await this.openToolDiff(m.toolCallId);
        return;
      case "openUrl":
        if (/^(https?|mailto):/i.test(m.url)) await vscode.env.openExternal(vscode.Uri.parse(m.url));
        return;
      case "command":
        await vscode.commands.executeCommand(m.command, ...(m.args ?? []));
        return;
      case "copy":
        await vscode.env.clipboard.writeText(m.text);
        return;
      case "findFiles":
        this.view?.post({ type: "fileMatches", requestId: m.requestId, files: await this.findFiles(m.query) });
        return;
      case "pickImage":
        await this.attachImage();
        return;
      case "hub":
        await this.hub(m.request);
        return;
      case "error":
        this.log.appendLine(`[webview] ${m.message}`);
        return;
      case "ready":
        return;
    }
  }

  private async openFile(p: string, line?: number): Promise<void> {
    const abs = path.isAbsolute(p) ? p : path.resolve(this.folder ?? os.homedir(), p);
    if (!fs.existsSync(abs)) {
      void vscode.window.showWarningMessage(`File not found: ${p}`);
      return;
    }
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
    const ed = await vscode.window.showTextDocument(doc, { preview: true, viewColumn: vscode.ViewColumn.One });
    if (line && line > 0) {
      const pos = new vscode.Position(Math.min(line - 1, doc.lineCount - 1), 0);
      ed.selection = new vscode.Selection(pos, pos);
      ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
    }
  }

  private async openToolDiff(toolCallId: string): Promise<void> {
    const t = this.model.tool(toolCallId);
    const d = t?.content.find((c) => c.type === "diff");
    if (!t || !d || d.type !== "diff") return;
    const left = this.snapshots.put("before", d.path, d.oldText ?? "");
    const right = this.snapshots.put("after", d.path, d.newText);
    await vscode.commands.executeCommand("vscode.diff", left, right, `omc: ${path.basename(d.path)}`, { preview: true });
  }

  private async findFiles(query: string): Promise<string[]> {
    const safe = query.replace(/[[\]{}*?!\\]/g, "");
    const uris = await vscode.workspace.findFiles(`**/*${safe}*`, "**/{node_modules,.git,out,build,dist}/**", 50);
    return uris.map((u) => vscode.workspace.asRelativePath(u, false)).sort((a, b) => a.length - b.length);
  }

  async attachImage(): Promise<void> {
    const home = this.folder ?? os.homedir();
    const start = vscode.workspace.workspaceFolders?.find((f) => f.uri.fsPath === home)?.uri ?? vscode.Uri.file(home);
    const picks = await pickImages(start);
    for (const uri of picks) {
      const bytes = await vscode.workspace.fs.readFile(uri);
      if (bytes.byteLength > 20 * 1024 * 1024) {
        void vscode.window.showErrorMessage(`Image file too large: ${path.basename(uri.fsPath)} exceeds 20 MB limit.`);
        continue;
      }
      const ext = path.extname(uri.fsPath).slice(1).toLowerCase();
      const mimeType = ext === "jpg" ? "image/jpeg" : `image/${ext}`;
      this.view?.post({ type: "addAttachment", attachment: { kind: "image", data: Buffer.from(bytes).toString("base64"), mimeType, name: path.basename(uri.fsPath) } });
    }
    await this.view?.reveal();
  }

  async addSelection(): Promise<void> {
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.selection.isEmpty) return;
    const sel = ed.selection;
    const l1 = sel.start.line + 1;
    const l2 = sel.end.character === 0 && sel.end.line > sel.start.line ? sel.end.line : sel.end.line + 1;
    const rel = vscode.workspace.asRelativePath(ed.document.uri, false);
    await this.view?.focus();
    this.view?.post({
      type: "addAttachment",
      attachment: { kind: "resource", uri: `${ed.document.uri.toString()}#L${l1}-L${l2}`, text: ed.document.getText(sel), label: `${rel}:${l1}-${l2}` },
    });
    this.view?.post({ type: "focusComposer" });
  }

  async addFile(uri?: vscode.Uri): Promise<void> {
    const target = uri ?? vscode.window.activeTextEditor?.document.uri;
    if (!target) return;
    const bytes = await vscode.workspace.fs.readFile(target);
    if (bytes.byteLength > 1024 * 1024) {
      void vscode.window.showErrorMessage("File too large to attach (max 1 MiB).");
      return;
    }
    await this.view?.reveal();
    this.view?.post({
      type: "addAttachment",
      attachment: { kind: "resource", uri: target.toString(), text: Buffer.from(bytes).toString("utf8"), label: vscode.workspace.asRelativePath(target, false) },
    });
    this.view?.post({ type: "focusComposer" });
  }

  lastItems(): ChatItem[] {
    return this.model.items;
  }
}

function relativeTime(iso: string): string {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

/** ACP elicitation schema → form fields (ask tool). */
export function formFields(p: ElicitationRequest): FormField[] {
  const required = new Set(p.requestedSchema.required ?? []);
  const out: FormField[] = [];
  for (const [name, prop] of Object.entries(p.requestedSchema.properties) as [string, JsonSchemaProperty][]) {
    const title = prop.title ?? name;
    const req = required.has(name);
    if (prop.type === "array") {
      const choices = prop.items?.anyOf ?? (prop.items?.enum ?? []).map((v) => ({ const: v, title: v }));
      out.push({
        kind: "checkboxes",
        name,
        title,
        options: choices.map((c) => ({ value: c.const, label: c.title ?? c.const })),
        value: Array.isArray(prop.default) ? (prop.default as string[]) : [],
        required: req,
      });
    } else if (prop.type === "boolean") {
      out.push({ kind: "checkbox", name, title, value: prop.default === true });
    } else if (prop.type === "number" || prop.type === "integer") {
      out.push({
        kind: "number",
        name,
        title,
        value: typeof prop.default === "number" ? prop.default : "",
        min: prop.minimum,
        max: prop.maximum,
        integer: prop.type === "integer",
        required: req,
      });
    } else if (prop.oneOf || prop.enum) {
      const choices = prop.oneOf ?? (prop.enum ?? []).map((v) => ({ const: v, title: v }));
      out.push({
        kind: "radio",
        name,
        title,
        options: choices.map((c) => ({ value: c.const, label: c.title ?? c.const })),
        value: typeof prop.default === "string" ? prop.default : "",
        required: req,
      });
    } else {
      out.push({
        kind: "text",
        name,
        title,
        description: prop.description,
        value: typeof prop.default === "string" ? prop.default : "",
        required: req,
        other: name.endsWith("__other"),
      });
    }
  }
  return out;
}
