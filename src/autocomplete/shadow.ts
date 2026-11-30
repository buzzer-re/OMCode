// The autocomplete's shadow session: a fork of the current chat (same conversation as context) living in its own
// `omc acp --no-tools` process, so completions never run tools, never touch files, never show up in the chat, and
// never wait behind (or interrupt) the chat's own turn. Re-forked when the chat moves on; fork files are deleted
// when they are replaced or the extension stops, so they do not linger in session lists.
import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import { AcpConnection } from "../acp/connection";
import type { ConfigOption, NewSessionResult, PromptResult, SessionNotification } from "../acp/types";
import { omcEnv, spawnOmc } from "../omc/launcher";
import { sessionFileFor } from "../omc/sessionFiles";

/** globalState key: the forks OMCode created ({id, cwd}[]), hidden from session lists and deleted when replaced */
export const SHADOW_FORKS_KEY = "omcode.shadowForks";

export interface ShadowConfig {
  omcPath: string;
  extraArgs: string[];
  agentDir?: string;
  cwd: string;
  /** "" = the chat's model */
  model: string;
  /** thinking level for completions; "" = keep the chat's */
  thinking: string;
}

export class ShadowSession {
  private proc?: ChildProcess;
  private conn?: AcpConnection;
  private started?: Promise<void>;
  private cfgKey = "";
  private forkId?: string;
  /** chat session id + its version (turn count) when forked */
  private forkedFrom = "";
  private collecting?: { text: string };
  private running?: Promise<unknown>;

  constructor(
    private readonly log: (line: string) => void,
    /** fork ids are recorded so the session picker can hide them and a later start can delete leftovers */
    private readonly onFork: (id: string, cwd: string) => void,
    private readonly onForkGone: (id: string) => void,
  ) {}

  private async ensureProcess(cfg: ShadowConfig): Promise<AcpConnection> {
    const key = JSON.stringify([cfg.omcPath, cfg.extraArgs, cfg.agentDir, cfg.cwd]);
    if (this.conn && this.cfgKey === key) {
      await this.started;
      return this.conn;
    }
    this.stop();
    this.cfgKey = key;
    const proc = spawnOmc({ omcPath: cfg.omcPath, cwd: cfg.cwd, extraArgs: ["--no-tools", "--no-lsp", "--no-title", ...cfg.extraArgs], agentDir: cfg.agentDir });
    const conn = new AcpConnection(proc.stdout!, proc.stdin!, () => {});
    this.proc = proc;
    this.conn = conn;
    proc.stderr!.on("data", (c: Buffer) => this.log(`[autocomplete omc] ${c.toString("utf8").trimEnd()}`));
    proc.once("exit", () => {
      if (this.proc !== proc) return;
      this.conn?.close();
      this.conn = undefined;
      this.proc = undefined;
      this.forkId = undefined;
      this.forkedFrom = "";
    });
    proc.once("error", (e) => this.log(`autocomplete: omc failed to start: ${e.message}`));
    conn.onNotification<SessionNotification>("session/update", (p) => {
      if (p.sessionId !== this.forkId || !this.collecting) return;
      const u = p.update;
      if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") this.collecting.text += u.content.text;
    });
    this.started = conn.request("initialize", { protocolVersion: 1, clientCapabilities: {} }).then(() => undefined);
    await this.started;
    return conn;
  }

  /** The fork to ask, re-forked when the chat session (or its version) changed since the last fork. */
  private async ensureFork(conn: AcpConnection, cfg: ShadowConfig, chatSession: string, chatVersion: number): Promise<string> {
    const from = `${chatSession}@${chatVersion}`;
    if (this.forkId && this.forkedFrom === from) return this.forkId;
    await this.dropFork(cfg);
    const r = await conn.request<NewSessionResult>("session/fork", { sessionId: chatSession, cwd: cfg.cwd, mcpServers: [] });
    this.forkId = r.sessionId;
    this.forkedFrom = from;
    this.onFork(r.sessionId, cfg.cwd);
    await this.configure(conn, r.sessionId, r.configOptions ?? [], cfg);
    return r.sessionId;
  }

  private async configure(conn: AcpConnection, id: string, opts: ConfigOption[], cfg: ShadowConfig): Promise<void> {
    const set = async (configId: string, want: string): Promise<void> => {
      const o = opts.find((x) => x.id === configId);
      if (!want || !o || o.currentValue === want || !o.options.some((v) => v.value === want)) return;
      await conn.request("session/set_config_option", { sessionId: id, configId, value: want }).catch((e: unknown) => this.log(`autocomplete: ${configId}=${want}: ${String(e)}`));
    };
    await set("model", cfg.model);
    await set("thinking", cfg.thinking);
  }

  private async dropFork(cfg: ShadowConfig): Promise<void> {
    const id = this.forkId;
    if (!id) return;
    this.forkId = undefined;
    this.forkedFrom = "";
    await this.conn?.request("session/close", { sessionId: id }).catch(() => undefined);
    deleteForkFile(id, cfg.cwd, cfg.agentDir);
    this.onForkGone(id);
  }

  /**
   * Asks the fork for one completion; resolves with the raw reply. `signal` aborts it (session/cancel). Requests are
   * serialized: a new one waits for the previous to settle (it is normally cancelled first).
   */
  async ask(cfg: ShadowConfig, chatSession: string, chatVersion: number, prompt: string, signal: AbortSignal): Promise<string> {
    const prev = this.running;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.running = promise;
    try {
      await prev?.catch(() => undefined);
      if (signal.aborted) throw new Error("aborted");
      const conn = await this.ensureProcess(cfg);
      const id = await this.ensureFork(conn, cfg, chatSession, chatVersion);
      if (signal.aborted) throw new Error("aborted");
      this.collecting = { text: "" };
      const cancel = (): void => conn.notify("session/cancel", { sessionId: id });
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const r = await conn.request<PromptResult>("session/prompt", { sessionId: id, prompt: [{ type: "text", text: prompt }] });
        if (r.stopReason === "cancelled" || signal.aborted) throw new Error("aborted");
        return this.collecting.text;
      } finally {
        signal.removeEventListener("abort", cancel);
        this.collecting = undefined;
      }
    } finally {
      resolve();
    }
  }

  stop(): void {
    const proc = this.proc;
    this.conn?.close();
    this.conn = undefined;
    this.proc = undefined;
    this.started = undefined;
    proc?.kill();
  }

  /** Close and delete the current fork, then stop the process. */
  async dispose(cfg?: Pick<ShadowConfig, "cwd" | "agentDir">): Promise<void> {
    if (cfg && this.forkId) {
      const id = this.forkId;
      this.forkId = undefined;
      deleteForkFile(id, cfg.cwd, cfg.agentDir);
      this.onForkGone(id);
    }
    this.stop();
  }
}

/** The fork's session file and its local:// directory. */
export function deleteForkFile(id: string, cwd: string, agentDir?: string): void {
  const file = sessionFileFor(id, cwd, omcEnv(agentDir));
  if (!file) return;
  fs.rmSync(file, { force: true });
  fs.rmSync(file.slice(0, -".jsonl".length), { recursive: true, force: true });
}
