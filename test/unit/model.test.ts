import assert from "node:assert/strict";
import { test } from "node:test";
import { formatEditorContext } from "../../src/session/editorContext";
import { ChatModel } from "../../src/session/model";

test("chunks with one messageId build one assistant item; text and thinking separate", () => {
  const m = new ChatModel();
  m.take();
  m.apply({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm " }, messageId: "m1" });
  m.apply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" }, messageId: "m1" });
  m.apply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " world" }, messageId: "m1" });
  m.apply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Next" }, messageId: "m2" });
  const a = m.items.filter((i) => i.kind === "assistant");
  assert.equal(a.length, 2);
  assert.deepEqual(
    a.map((x) => x.kind === "assistant" && [x.text, x.thinking, x.streaming]),
    [["Hello world", "hmm ", false], ["Next", "", true]],
  );
  const p = m.take();
  assert.ok(p && !p.reset && p.upserts.length === 2);
});

test("replayed user messages hide the attached editor context, whether omc keeps it separate or merged", () => {
  const ctx = formatEditorContext(new Date(2026, 10, 30, 9, 5, 7), "UTC", { path: "src/a.c", line: 3, lines: 10, dirty: false, language: "c" });
  assert.match(ctx, /^<system-reminder>\n/);
  assert.match(ctx, /2026-11-30 09:05:07 /);
  assert.match(ctx, /File open in the user's editor: src\/a\.c \(c, cursor on line 3 of 10\)/);
  assert.match(formatEditorContext(new Date(), "", undefined), /File open in the user's editor: none/);
  const m = new ChatModel();
  m.apply({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "fix it" }, messageId: "u1" });
  m.apply({ sessionUpdate: "user_message_chunk", content: { type: "text", text: ctx }, messageId: "u1" });
  m.apply({ sessionUpdate: "user_message_chunk", content: { type: "text", text: `seq:[1]\n\n${ctx}` }, messageId: "u2" });
  // another tool's reminder is not ours and stays
  m.apply({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "<system-reminder>\nother\n</system-reminder>" }, messageId: "u3" });
  assert.deepEqual(
    m.items.map((i) => i.kind === "user" && i.text),
    ["fix it", "seq:[1]", "<system-reminder>\nother\n</system-reminder>"],
  );
});

test("tool_call then updates merge into one card; content replaced only when present", () => {
  const m = new ChatModel();
  m.apply({ sessionUpdate: "tool_call", toolCallId: "c1", name: "edit", title: "edit: a.c", kind: "edit", status: "pending", rawInput: { path: "a.c" }, locations: [{ path: "/w/a.c" }] });
  m.apply({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "in_progress", content: [{ type: "content", content: { type: "text", text: "working" } }] });
  m.apply({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" });
  const t = m.tool("c1");
  assert.equal(t?.status, "completed");
  assert.deepEqual(t?.content, [{ type: "text", text: "working" }]);
  assert.deepEqual(t?.locations, [{ path: "/w/a.c", line: undefined }]);
  m.apply({ sessionUpdate: "tool_call_update", toolCallId: "c1", content: [{ type: "diff", path: "/w/a.c", oldText: null, newText: "x" }] });
  assert.deepEqual(m.tool("c1")?.content, [{ type: "diff", path: "/w/a.c", oldText: null, newText: "x" }]);
  assert.equal(m.items.length, 1);
});

test("live user chunks: omc's echo of the prompt and of tool results is dropped, a finished job becomes a notice", () => {
  const m = new ChatModel();
  const user = (text: string, messageId: string) => ({ sessionUpdate: "user_message_chunk" as const, content: { type: "text" as const, text }, messageId });
  m.apply(user("fix it", "u1"), true);
  m.apply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Rea" }, messageId: "m1" }, true);
  m.apply(user("contents of a.txt", "u2"), true);
  m.apply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ding" }, messageId: "m1" }, true);
  m.apply(user("Background job b1 finished after 3s: make", "u3"), true);
  assert.deepEqual(
    m.items.map((i) => [i.kind, "text" in i && i.text]),
    [["assistant", "Reading"], ["notice", "Background job b1 finished after 3s: make"]],
  );
  m.apply(user("Background job b1 finished after 3s: make", "u4"));
  assert.equal(m.items.at(-1)?.kind, "notice", "the same on replay");
});

test("replayed user chunks with one messageId join; plan, usage, mode, title go to meta", () => {
  const m = new ChatModel();
  m.apply({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "fix it" }, messageId: "u1" });
  m.apply({ sessionUpdate: "user_message_chunk", content: { type: "image", data: "AAA", mimeType: "image/png" }, messageId: "u1" });
  m.apply({ sessionUpdate: "plan", entries: [{ content: "step", status: "in_progress", priority: "medium" }] });
  m.apply({ sessionUpdate: "usage_update", size: 1000, used: 250, cost: { amount: 0.5, currency: "USD" } });
  m.apply({ sessionUpdate: "current_mode_update", currentModeId: "plan" });
  m.apply({ sessionUpdate: "session_info_update", title: "Fix parser", updatedAt: "x" });
  assert.deepEqual(m.items, [{ kind: "user", key: "r:u1", text: "fix it", images: [{ data: "AAA", mimeType: "image/png" }] }]);
  assert.deepEqual(m.meta.todos, [{ content: "step", status: "in_progress" }]);
  assert.deepEqual(m.meta.usage, { used: 250, size: 1000, costUSD: 0.5 });
  assert.equal(m.meta.mode, "plan");
  assert.equal(m.meta.title, "Fix parser");
});

test("take(): reset after clear, then incremental patches with removals", () => {
  const m = new ChatModel();
  const k = m.notice("info", "a");
  let p = m.take();
  assert.ok(p?.reset && p.items.length === 1);
  assert.equal(m.take(), undefined);
  m.remove(k);
  m.setMeta({ busy: true });
  p = m.take();
  assert.ok(p && !p.reset);
  if (p && !p.reset) {
    assert.deepEqual(p.removes, [k]);
    assert.equal(p.meta?.busy, true);
  }
  m.clear();
  assert.ok(m.take()?.reset);
});

test("a reused toolCallId after the card finished starts a new card at the end", () => {
  const m = new ChatModel();
  m.apply({ sessionUpdate: "tool_call", toolCallId: "call_1", name: "bash", status: "pending", rawInput: { command: "ls" } });
  m.apply({
    sessionUpdate: "tool_call_update",
    toolCallId: "call_1",
    status: "completed",
    content: [
      { type: "content", content: { type: "text", text: "$ ls" } },
      { type: "content", content: { type: "text", text: "a\nb\n" } },
      { type: "content", content: { type: "text", text: "a\nb" } },
    ],
  });
  assert.deepEqual(m.tool("call_1")?.content, [{ type: "text", text: "a\nb\n" }], "command echo and repeated result dropped");
  m.notice("info", "between");
  m.apply({ sessionUpdate: "tool_call", toolCallId: "call_1", name: "write", status: "pending", rawInput: { path: "x" } });
  assert.deepEqual(m.items.map((i) => (i.kind === "tool" ? i.name : i.kind)), ["bash", "notice", "write"]);
  assert.equal(m.tool("call_1")?.name, "write");
});
