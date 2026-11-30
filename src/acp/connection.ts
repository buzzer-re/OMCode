// JSON-RPC 2.0 over newline-delimited JSON, both directions (omc acp).
import type { Readable, Writable } from "node:stream";

export class AcpError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "AcpError";
  }
}

/** Thrown by a request handler to answer with a JSON-RPC error whose message omc passes to the model verbatim. */
export class ClientRejection extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClientRejection";
  }
}

export interface RequestContext {
  id: number | string;
  signal: AbortSignal;
}

type RequestHandler = (params: unknown, ctx: RequestContext) => Promise<unknown>;
type NotificationHandler = (params: unknown) => void;

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

/** One parsed NDJSON line; fields are checked before use. */
interface RpcMessage {
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export class AcpConnection {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly requestHandlers = new Map<string, RequestHandler>();
  private readonly notificationHandlers = new Map<string, NotificationHandler>();
  private readonly inflight = new Map<string, AbortController>();
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;

  constructor(
    stdout: Readable,
    private readonly stdin: Writable,
    private readonly log?: (dir: "in" | "out", line: string) => void,
  ) {
    stdout.on("data", (chunk: Buffer) => this.onData(chunk));
    stdin.on("error", () => this.close());
  }

  get isClosed(): boolean {
    return this.closed;
  }

  request<T>(method: string, params: unknown): Promise<T> {
    if (this.closed) return Promise.reject(new AcpError(-1, "omc exited"));
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    this.write({ jsonrpc: "2.0", id, method, params });
    return promise;
  }

  notify(method: string, params: unknown): void {
    if (this.closed) return;
    this.write({ jsonrpc: "2.0", method, params });
  }

  /** `P` is the wire shape omc sends for `method` (ohmyc src/modes/acp.c); it is not validated here. */
  onRequest<P>(method: string, handler: (params: P, ctx: RequestContext) => Promise<unknown>): void {
    this.requestHandlers.set(method, handler as RequestHandler);
  }

  onNotification<P>(method: string, handler: (params: P) => void): void {
    this.notificationHandlers.set(method, handler as NotificationHandler);
  }

  /** Rejects every pending request and aborts in-flight handlers; later writes are dropped. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(new AcpError(-1, "omc exited"));
    this.pending.clear();
    for (const c of this.inflight.values()) c.abort();
    this.inflight.clear();
  }

  private write(msg: object): void {
    if (this.closed) return;
    const line = JSON.stringify(msg);
    this.log?.("out", line);
    this.stdin.write(line + "\n");
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf(0x0a)) >= 0) {
      const line = this.buffer.subarray(0, nl).toString("utf8").trim();
      this.buffer = this.buffer.subarray(nl + 1);
      if (line) this.onLine(line);
    }
  }

  private onLine(line: string): void {
    this.log?.("in", line);
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const msg = parsed as RpcMessage;
    if (typeof msg.method === "string" && msg.id !== undefined && msg.id !== null) {
      void this.handleRequest(msg.id, msg.method, msg.params);
      return;
    }
    if (typeof msg.method === "string") {
      if (msg.method === "$/cancel_request") {
        const p = msg.params as { requestId?: unknown } | undefined;
        this.inflight.get(String(p?.requestId))?.abort();
        return;
      }
      const h = this.notificationHandlers.get(msg.method);
      if (!h) return;
      try {
        h(msg.params);
      } catch (e) {
        this.log?.("in", `notification handler for ${msg.method} threw: ${String(e)}`);
      }
      return;
    }
    if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new AcpError(msg.error.code ?? -32603, msg.error.message ?? "error", msg.error.data));
      else p.resolve(msg.result);
    }
  }

  private async handleRequest(id: number | string, method: string, params: unknown): Promise<void> {
    const handler = this.requestHandlers.get(method);
    if (!handler) {
      this.write({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
      return;
    }
    const controller = new AbortController();
    this.inflight.set(String(id), controller);
    try {
      const result = await handler(params, { id, signal: controller.signal });
      this.write({ jsonrpc: "2.0", id, result: result ?? {} });
    } catch (e) {
      if (e instanceof ClientRejection) this.write({ jsonrpc: "2.0", id, error: { code: -32000, message: e.message } });
      else this.write({ jsonrpc: "2.0", id, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } });
    } finally {
      this.inflight.delete(String(id));
    }
  }
}
