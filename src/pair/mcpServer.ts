// MCP server for omc's OMCode tools: `goal` (goal mode, always) and `propose` (Pair Programming level High). omc
// starts relay.js as a stdio MCP server; the relay connects back to this local socket, authenticates with a token,
// and pipes bytes both ways. stdio is used because omc's HTTP MCP client gives up on a reply after ~10 minutes,
// while a human may take longer to review a proposal.
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export interface ToolResult {
  text: string;
  isError: boolean;
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: object;
  call(args: unknown): Promise<ToolResult>;
}

/** What omc gets at initialize / tools/list (read when omc starts; a level change restarts omc). */
export interface McpCatalog {
  tools: McpTool[];
  instructions?: string;
}

interface RpcIn {
  id?: number | string | null;
  method?: string;
  params?: { protocolVersion?: string; name?: string; arguments?: unknown };
}

export class OmcodeMcpServer {
  readonly token = crypto.randomBytes(32).toString("hex");
  readonly socketPath: string;
  private server?: net.Server;
  private readonly sockets = new Set<net.Socket>();

  constructor(
    private readonly version: string,
    private readonly catalog: () => McpCatalog,
    private readonly log: (line: string) => void = () => {},
  ) {
    const name = `omcode-${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
    this.socketPath = process.platform === "win32" ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), `${name}.sock`);
  }

  async listen(): Promise<void> {
    if (this.server) return;
    const server = net.createServer((s) => this.accept(s));
    this.server = server;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    server.once("error", reject);
    server.listen(this.socketPath, () => resolve());
    await promise;
    if (process.platform !== "win32") fs.chmodSync(this.socketPath, 0o600);
  }

  dispose(): void {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    this.server?.close();
    this.server = undefined;
    if (process.platform !== "win32") fs.rmSync(this.socketPath, { force: true });
  }

  private accept(sock: net.Socket): void {
    this.sockets.add(sock);
    sock.on("close", () => this.sockets.delete(sock));
    sock.on("error", () => sock.destroy());
    let authed = false;
    let buf = "";
    sock.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!authed) {
          if (line !== this.token) {
            this.log("OMCode MCP: rejected a connection with a bad token");
            sock.destroy();
            return;
          }
          authed = true;
          continue;
        }
        if (line) void this.handle(sock, line);
      }
    });
  }

  private send(sock: net.Socket, msg: object): void {
    if (!sock.destroyed) sock.write(JSON.stringify(msg) + "\n");
  }

  /** Handles one JSON-RPC line from omc. Exposed for tests. */
  async handle(sock: net.Socket | { write(s: string): void; destroyed?: boolean }, line: string): Promise<void> {
    let msg: RpcIn;
    try {
      msg = JSON.parse(line) as RpcIn;
    } catch {
      return;
    }
    const target = sock as net.Socket;
    if (msg.id === undefined || msg.id === null) return; // notifications (initialized, cancelled, …)
    const id = msg.id;
    switch (msg.method) {
      case "initialize": {
        const { instructions } = this.catalog();
        this.send(target, {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: msg.params?.protocolVersion ?? "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "omcode", version: this.version },
            ...(instructions ? { instructions } : {}),
          },
        });
        return;
      }
      case "ping":
        this.send(target, { jsonrpc: "2.0", id, result: {} });
        return;
      case "tools/list":
        this.send(target, { jsonrpc: "2.0", id, result: { tools: this.catalog().tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } });
        return;
      case "tools/call": {
        const tool = this.catalog().tools.find((t) => t.name === msg.params?.name);
        if (!tool) {
          this.send(target, { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Unknown tool: ${msg.params?.name}` }], isError: true } });
          return;
        }
        let r: ToolResult;
        try {
          r = await tool.call(msg.params?.arguments);
        } catch (e) {
          r = { text: e instanceof Error ? e.message : String(e), isError: true };
        }
        this.send(target, { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: r.text }], isError: r.isError } });
        return;
      }
      default:
        this.send(target, { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
    }
  }
}
