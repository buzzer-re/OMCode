import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { GOAL_TOOL } from "../../src/goal";
import { OmcodeMcpServer } from "../../src/pair/mcpServer";
import { HIGH_INSTRUCTIONS, PROPOSE_TOOL } from "../../src/pair/proposals";

interface Reply {
  id: number;
  result?: { instructions?: string; tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean };
  error?: { code: number };
}

test("relay + server: initialize, tools/list, unknown method, propose round trip, bad token", async () => {
  type Release = (r: { text: string; isError: boolean }) => void;
  const called = Promise.withResolvers<Release>();
  const propose = (args: unknown) => {
    assert.deepEqual(args, { symbol: "f" });
    const { promise, resolve } = Promise.withResolvers<{ text: string; isError: boolean }>();
    called.resolve(resolve);
    return promise;
  };
  const server = new OmcodeMcpServer("0.1.0", () => ({
    tools: [
      { ...GOAL_TOOL, call: async () => ({ text: "No active goal.", isError: false }) },
      { ...PROPOSE_TOOL, call: propose },
    ],
    instructions: HIGH_INSTRUCTIONS,
  }));
  await server.listen();
  try {
    const relay = path.join(__dirname, "..", "..", "src", "pair", "relay.js");
    const child = spawn(process.execPath, [relay], {
      env: { ...process.env, OMCODE_PAIR_SOCKET: server.socketPath, OMCODE_PAIR_TOKEN: server.token },
      stdio: ["pipe", "pipe", "inherit"],
    });
    const replies = new Map<number, Reply>();
    const waiters = new Map<number, (r: Reply) => void>();
    let buf = "";
    child.stdout.on("data", (c: Buffer) => {
      buf += c.toString();
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const r = JSON.parse(buf.slice(0, i)) as Reply;
        buf = buf.slice(i + 1);
        replies.set(r.id, r);
        waiters.get(r.id)?.(r);
      }
    });
    const call = (id: number, method: string, params: object = {}) => {
      const { promise, resolve } = Promise.withResolvers<Reply>();
      waiters.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      return promise;
    };
    const init = await call(1, "initialize", { protocolVersion: "2025-11-25" });
    assert.equal(init.result?.instructions, HIGH_INSTRUCTIONS);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    assert.deepEqual((await call(2, "tools/list")).result?.tools?.map((t) => t.name), ["goal", "propose"]);
    assert.equal((await call(3, "server/discover")).error?.code, -32601);
    const pending = call(4, "tools/call", { name: "propose", arguments: { symbol: "f" } });
    const release = await called.promise;
    assert.equal(replies.has(4), false);
    release({ text: "Cancelled: the user stopped the turn. Do not write f.", isError: true });
    const done = await pending;
    assert.deepEqual(done.result, { content: [{ type: "text", text: "Cancelled: the user stopped the turn. Do not write f." }], isError: true });
    child.stdin.end();
    await new Promise((r) => child.once("exit", r));

    const bad = spawn(process.execPath, [relay], {
      env: { ...process.env, OMCODE_PAIR_SOCKET: server.socketPath, OMCODE_PAIR_TOKEN: "wrong" },
      stdio: ["pipe", "pipe", "ignore"],
    });
    bad.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    let got = "";
    bad.stdout.on("data", (c: Buffer) => (got += c.toString()));
    await new Promise((r) => bad.once("exit", r));
    assert.equal(got, "");
  } finally {
    server.dispose();
  }
});
