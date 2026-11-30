import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { AcpConnection, AcpError, ClientRejection } from "../../src/acp/connection";

interface Frame {
  id?: number;
  method?: string;
  result?: unknown;
  error?: { code: number; message: string };
}

function pair() {
  const agentOut = new PassThrough(); // what omc writes
  const agentIn = new PassThrough(); // what we write to omc
  const conn = new AcpConnection(agentOut, agentIn);
  const sent: Frame[] = [];
  let buf = "";
  agentIn.on("data", (c: Buffer) => {
    buf += c.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      sent.push(JSON.parse(buf.slice(0, i)) as Frame);
      buf = buf.slice(i + 1);
    }
  });
  const fromAgent = (o: object) => agentOut.write(JSON.stringify(o) + "\n");
  const tick = () => new Promise((r) => setImmediate(r));
  return { conn, sent, fromAgent, agentOut, tick };
}

test("matches responses to requests by id and maps errors", async () => {
  const { conn, sent, fromAgent, tick } = pair();
  const a = conn.request<{ ok: number }>("one", { x: 1 });
  const b = conn.request("two", {});
  await tick();
  assert.deepEqual(sent.map((m) => [m.id, m.method]), [[1, "one"], [2, "two"]]);
  fromAgent({ jsonrpc: "2.0", id: 2, error: { code: -32002, message: "Unknown session" } });
  fromAgent({ jsonrpc: "2.0", id: 1, result: { ok: 7 } });
  assert.deepEqual(await a, { ok: 7 });
  await assert.rejects(b, (e: unknown) => e instanceof AcpError && e.code === -32002 && e.message === "Unknown session");
});

test("reassembles frames split across chunks, including multi-byte UTF-8", async () => {
  const { conn, agentOut } = pair();
  const got: unknown[] = [];
  conn.onNotification("session/update", (p) => got.push(p));
  const bytes = Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { t: "héllo ✎" } }) + "\n");
  for (let i = 0; i < bytes.length; i += 3) agentOut.write(bytes.subarray(i, i + 3));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(got, [{ t: "héllo ✎" }]);
});

test("answers incoming requests: result, ClientRejection message, unknown method", async () => {
  const { conn, sent, fromAgent, tick } = pair();
  conn.onRequest<{ path: string }>("fs/write_text_file", async (p) => {
    if (p.path === "bad") throw new ClientRejection("Rejected by user: use a guard clause");
    return {};
  });
  fromAgent({ jsonrpc: "2.0", id: 5, method: "fs/write_text_file", params: { path: "ok" } });
  fromAgent({ jsonrpc: "2.0", id: 6, method: "fs/write_text_file", params: { path: "bad" } });
  fromAgent({ jsonrpc: "2.0", id: 7, method: "terminal/create", params: {} });
  await tick();
  await tick();
  const byId = new Map(sent.map((m) => [m.id, m]));
  assert.deepEqual(byId.get(5)?.result, {});
  assert.deepEqual(byId.get(6)?.error, { code: -32000, message: "Rejected by user: use a guard clause" });
  assert.equal(byId.get(7)?.error?.code, -32601);
});

test("$/cancel_request aborts the handler signal; the handler still answers", async () => {
  const { conn, sent, fromAgent, tick } = pair();
  conn.onRequest("session/request_permission", (_p, ctx) => {
    const { promise, resolve } = Promise.withResolvers<unknown>();
    ctx.signal.addEventListener("abort", () => resolve({ outcome: { outcome: "cancelled" } }));
    return promise;
  });
  fromAgent({ jsonrpc: "2.0", id: 9, method: "session/request_permission", params: {} });
  await tick();
  assert.equal(sent.length, 0);
  fromAgent({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 9 } });
  await tick();
  await tick();
  assert.deepEqual(sent[0], { jsonrpc: "2.0", id: 9, result: { outcome: { outcome: "cancelled" } } });
});

test("close rejects pending requests", async () => {
  const { conn } = pair();
  const p = conn.request("session/prompt", {});
  conn.close();
  await assert.rejects(p, (e: unknown) => e instanceof AcpError && e.message === "omc exited");
  await assert.rejects(conn.request("x", {}), /omc exited/);
});
