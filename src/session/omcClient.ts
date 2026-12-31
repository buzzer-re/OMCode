// One omc process in ACP mode plus the active ACP session of one workspace folder.
import type { ChildProcess } from "node:child_process";
import { AcpConnection, AcpError, type RequestContext } from "../acp/connection";
import type {
  CompactionNotification,
  ConfigOption,
  ContentBlock,
  ElicitationRequest,
  ElicitationResponse,
  FsReadRequest,
  FsWriteRequest,
  InitializeResult,
  LoadSessionResult,
  McpServerStdio,
  NewSessionResult,
  PermissionRequest,
  PermissionResponse,
  PromptResult,
  SessionListEntry,
  SessionListResult,
  SessionNotification,
  SessionUpdate,
  SteeringResult,
} from "../acp/types";
import { spawnOmc } from "../omc/launcher";

export interface SpawnConfig {
  omcPath: string;
  extraArgs: string[];
  agentDir?: string;
  overlayPath?: string;
  mcpServers: McpServerStdio[];
}

export type StartMode = "continue" | "new" | "load" | "resume";

export interface ClientHooks {
  spawnConfig(): Promise<SpawnConfig>;
  /** `live`: sent by a running session, not by session/load replaying its history */
  onUpdate(u: SessionUpdate, live: boolean): void;
  onCompaction(phase: "start" | "end", n: CompactionNotification): void;
  /** connection, busy, session or config changed */
  onState(): void;
  /** about to clear the transcript because a different session is being loaded or created */
  onSessionReset(): void;
  fsRead(p: FsReadRequest, ctx: RequestContext): Promise<{ content: string }>;
  fsWrite(p: FsWriteRequest, ctx: RequestContext): Promise<object>;
  permission(p: PermissionRequest, ctx: RequestContext): Promise<PermissionResponse>;
  elicitation(p: ElicitationRequest, ctx: RequestContext): Promise<ElicitationResponse>;
  /** Answer everything omc would otherwise wait on forever (pending reviews, proposals) before an abort/close. */
  settlePending(reason: "cancel" | "close"): Promise<void>;
  log(line: string): void;
  trace(): boolean;
  /** sessions OMCode made for itself (autocomplete forks): never continued or listed */
  hiddenSession(id: string): boolean;
}

export type ClientConnection = "stopped" | "starting" | "ready" | "crashed";

export class OmcClient {
  private proc?: ChildProcess;
  /** session/load is replaying the transcript */
  private replaying = false;
  private conn?: AcpConnection;
  private stopping = false;
  private stderrTail: string[] = [];
  private promptsInFlight = 0;
  private clientRequestsInFlight = 0;
  private restartPending = false;
  private restarting = false;
  private exitWaiters: (() => void)[] = [];

  folder?: string;
  sessionId?: string;
  connection: ClientConnection = "stopped";
  connectionDetail?: string;
  configOptions: ConfigOption[] = [];
  agentVersion?: string;

  constructor(private readonly hooks: ClientHooks) {}

  get busy(): boolean {
    return this.promptsInFlight > 0;
  }

  get idle(): boolean {
    return (
      this.connection !== "starting" && this.promptsInFlight === 0 && this.clientRequestsInFlight === 0 && !this.restartPending && !this.restarting
    );
  }

  get running(): boolean {
    return !!this.conn && !this.conn.isClosed;
  }

  async start(folder: string, mode: StartMode, sessionId?: string): Promise<void> {
    if (this.running) await this.stop();
    this.folder = folder;
    this.connection = "starting";
    this.connectionDetail = undefined;
    this.hooks.onState();
    const cfg = await this.hooks.spawnConfig();
    try {
      await this.spawn(folder, cfg);
      const init = await this.conn!.request<InitializeResult>("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false, elicitation: { form: {} } },
      });
      this.agentVersion = init.agentInfo?.version;
      await this.openSession(folder, mode, sessionId, cfg.mcpServers);
      this.connection = "ready";
    } catch (e) {
      if (this.connection === "starting") {
        this.connection = "crashed";
        this.connectionDetail = this.describeFailure(e);
      }
      this.hooks.onState();
      throw e;
    }
    this.hooks.onState();
  }

  private async openSession(folder: string, mode: StartMode, sessionId: string | undefined, mcpServers: McpServerStdio[]): Promise<void> {
    const conn = this.conn!;
    if (mode === "continue") {
      const list = await conn.request<SessionListResult>("session/list", { cwd: folder });
      const hit = list.sessions.find((s) => (s._meta?.messageCount ?? 0) > 0 && !this.hooks.hiddenSession(s.sessionId));
      if (hit) {
        mode = "load";
        sessionId = hit.sessionId;
      } else mode = "new";
    }
    if ((mode === "load" || mode === "resume") && sessionId) {
      if (mode === "load") this.hooks.onSessionReset();
      const prev = this.sessionId;
      this.sessionId = sessionId;
      this.replaying = mode === "load";
      try {
        const r = await conn.request<LoadSessionResult>(mode === "load" ? "session/load" : "session/resume", { sessionId, cwd: folder, mcpServers });
        this.configOptions = r.configOptions ?? [];
        return;
      } catch (e) {
        this.sessionId = prev;
        if (!(e instanceof AcpError) || e.code !== -32002) throw e;
        this.hooks.log(`session ${sessionId} not found; starting a new session`);
      } finally {
        this.replaying = false;
      }
    }
    this.hooks.onSessionReset();
    const r = await conn.request<NewSessionResult>("session/new", { cwd: folder, mcpServers });
    this.sessionId = r.sessionId;
    this.configOptions = r.configOptions ?? [];
  }

  private async spawn(folder: string, cfg: SpawnConfig): Promise<void> {
    this.stopping = false;
    this.stderrTail = [];
    const proc = spawnOmc({ omcPath: cfg.omcPath, cwd: folder, extraArgs: cfg.extraArgs, configOverlay: cfg.overlayPath, agentDir: cfg.agentDir });
    this.proc = proc;
    const conn = new AcpConnection(proc.stdout!, proc.stdin!, (dir, line) => {
      if (this.hooks.trace()) this.hooks.log(`${dir === "in" ? "<<" : ">>"} ${line.length > 2000 ? line.slice(0, 2000) + "…" : line}`);
    });
    this.conn = conn;
    let errBuf = "";
    proc.stderr!.on("data", (c: Buffer) => {
      errBuf += c.toString("utf8");
      let i;
      while ((i = errBuf.indexOf("\n")) >= 0) {
        const line = errBuf.slice(0, i);
        errBuf = errBuf.slice(i + 1);
        this.hooks.log(`[omc] ${line}`);
        this.stderrTail.push(line);
        if (this.stderrTail.length > 20) this.stderrTail.shift();
      }
    });
    const { promise: spawned, resolve, reject } = Promise.withResolvers<void>();
    proc.once("spawn", () => resolve());
    proc.once("error", (err) => {
      reject(err);
      this.onExit(null, null, err);
    });
    proc.once("exit", (code, signal) => this.onExit(code, signal));

    conn.onNotification<SessionNotification>("session/update", (p) => {
      if (p.sessionId !== this.sessionId) return;
      if (p.update.sessionUpdate === "config_option_update") this.configOptions = p.update.configOptions;
      this.hooks.onUpdate(p.update, !this.replaying);
    });
    conn.onNotification<CompactionNotification>("_omp/compaction/start", (p) => p.sessionId === this.sessionId && this.hooks.onCompaction("start", p));
    conn.onNotification<CompactionNotification>("_omp/compaction/end", (p) => p.sessionId === this.sessionId && this.hooks.onCompaction("end", p));
    const counted =
      <P, R>(f: (p: P, ctx: RequestContext) => Promise<R>) =>
      async (p: P, ctx: RequestContext): Promise<R> => {
        this.clientRequestsInFlight++;
        try {
          return await f(p, ctx);
        } finally {
          this.clientRequestsInFlight--;
          this.hooks.onState();
        }
      };
    conn.onRequest("fs/read_text_file", (p: FsReadRequest, ctx) => this.hooks.fsRead(p, ctx));
    conn.onRequest("fs/write_text_file", counted((p: FsWriteRequest, ctx) => this.hooks.fsWrite(p, ctx)));
    conn.onRequest("session/request_permission", counted((p: PermissionRequest, ctx) => this.hooks.permission(p, ctx)));
    conn.onRequest("elicitation/create", counted((p: ElicitationRequest, ctx) => this.hooks.elicitation(p, ctx)));
    await spawned;
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null, err?: Error): void {
    const wasStopping = this.stopping;
    this.conn?.close();
    this.conn = undefined;
    this.proc = undefined;
    this.promptsInFlight = 0;
    this.clientRequestsInFlight = 0;
    for (const w of this.exitWaiters.splice(0)) w();
    if (wasStopping) return;
    this.connection = "crashed";
    const tail = this.stderrTail.slice(-3).join("\n");
    this.connectionDetail = err
      ? this.describeFailure(err)
      : `omc exited (${signal ? `signal ${signal}` : `code ${code}`}).${tail ? `\n${tail}` : ""}`;
    this.hooks.log(this.connectionDetail);
    this.hooks.onState();
  }

  private describeFailure(e: unknown): string {
    const err = e as NodeJS.ErrnoException;
    if (err?.code === "ENOENT") return `omc not found. Install omc or set omcode.omcPath.`;
    const tail = this.stderrTail.slice(-3).join("\n");
    return `${e instanceof Error ? e.message : String(e)}${tail ? `\n${tail}` : ""}`;
  }

  /** Close the session and end the process (waits up to 3 s, then kills). */
  async stop(): Promise<void> {
    const proc = this.proc;
    const conn = this.conn;
    if (!proc) {
      this.connection = "stopped";
      return;
    }
    this.stopping = true;
    await this.hooks.settlePending("close");
    const exited = new Promise<void>((r) => this.exitWaiters.push(r));
    if (conn && this.sessionId) {
      await Promise.race([conn.request("session/close", { sessionId: this.sessionId }).catch(() => undefined), delay(2000)]);
    }
    proc.stdin?.end();
    const timer = setTimeout(() => proc.kill("SIGTERM"), 3000);
    const hard = setTimeout(() => proc.kill("SIGKILL"), 6000);
    await exited;
    clearTimeout(timer);
    clearTimeout(hard);
    this.connection = "stopped";
    this.hooks.onState();
  }

  /** Respawn on the same session without replay; deferred while a turn or a client request is in flight. */
  async restart(): Promise<void> {
    if (!this.folder) return;
    if (this.promptsInFlight > 0 || this.clientRequestsInFlight > 0) {
      this.restartPending = true;
      this.hooks.onState();
      return;
    }
    this.restartPending = false;
    this.restarting = true;
    this.hooks.onState();
    try {
      const id = this.sessionId;
      await this.start(this.folder, id ? "resume" : "new", id);
    } finally {
      this.restarting = false;
      this.hooks.onState();
    }
  }

  get restartIsPending(): boolean {
    return this.restartPending;
  }

  private requireConn(): AcpConnection {
    if (!this.conn || !this.sessionId) throw new Error("omc is not running");
    return this.conn;
  }

  async prompt(blocks: ContentBlock[]): Promise<PromptResult> {
    const conn = this.requireConn();
    this.promptsInFlight++;
    this.hooks.onState();
    try {
      return await conn.request<PromptResult>("session/prompt", { sessionId: this.sessionId, prompt: blocks });
    } finally {
      this.promptsInFlight = Math.max(0, this.promptsInFlight - 1);
      this.hooks.onState();
      if (this.restartPending && this.promptsInFlight === 0 && this.clientRequestsInFlight === 0) {
        void this.restart().catch((e) => this.hooks.log(`restart failed: ${String(e)}`));
      }
    }
  }

  steer(text: string | ContentBlock[], followUp = false): Promise<SteeringResult> {
    const conn = this.requireConn();
    return conn.request<SteeringResult>("_session/steering", {
      sessionId: this.sessionId,
      prompt: text,
      ...(followUp ? { _meta: { steering: { queue: "followUp" } } } : {}),
    });
  }

  async cancel(): Promise<void> {
    if (!this.conn || !this.sessionId) return;
    await this.hooks.settlePending("cancel");
    this.conn.notify("session/cancel", { sessionId: this.sessionId });
  }

  async setConfig(configId: string, value: string): Promise<void> {
    const conn = this.requireConn();
    const r = await conn.request<{ configOptions?: ConfigOption[] }>("session/set_config_option", { sessionId: this.sessionId, configId, value });
    if (r.configOptions) {
      this.configOptions = r.configOptions;
      this.hooks.onUpdate({ sessionUpdate: "config_option_update", configOptions: r.configOptions }, true);
    }
  }

  /** Stored sessions, newest first, a page at a time: the folder's, or every folder's. */
  async *sessionPages(everywhere = false): AsyncGenerator<SessionListEntry[]> {
    const conn = this.requireConn();
    let cursor: string | undefined;
    do {
      const r = await conn.request<SessionListResult>("session/list", { ...(everywhere ? {} : { cwd: this.folder }), ...(cursor ? { cursor } : {}) });
      yield r.sessions;
      cursor = r.nextCursor;
    } while (cursor);
  }

  /** Switch the running process to another stored session (replays it), or to a new one. */
  async switchSession(mode: "load" | "new", sessionId?: string): Promise<void> {
    const conn = this.requireConn();
    const cfg = await this.hooks.spawnConfig();
    const old = this.sessionId;
    if (old && old !== sessionId) {
      await this.hooks.settlePending("close");
      await conn.request("session/close", { sessionId: old }).catch(() => undefined);
    }
    await this.openSession(this.folder!, mode, sessionId, cfg.mcpServers);
    this.hooks.onState();
  }

  async fork(): Promise<string> {
    const conn = this.requireConn();
    const cfg = await this.hooks.spawnConfig();
    const r = await conn.request<NewSessionResult>("session/fork", { sessionId: this.sessionId, cwd: this.folder, mcpServers: cfg.mcpServers });
    return r.sessionId;
  }
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}
