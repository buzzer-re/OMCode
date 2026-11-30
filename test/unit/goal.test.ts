import assert from "node:assert/strict";
import { test } from "node:test";
import { account, goalContext, goalTool, newGoal, restoredGoal, shouldContinue } from "../../src/goal";

test("goal tool follows omc's rules: create once, not in plan mode; complete reports the spend; paused goals only get/resume", () => {
  assert.equal(goalTool(undefined, { op: "get" }, false).text, "Goal mode is not active.");
  assert.equal(goalTool(undefined, { op: "create", objective: " " }, false).text, "objective is required when op=create");
  assert.equal(goalTool(undefined, { op: "create", objective: "x" }, true).text, "cannot start goal mode while plan mode is active");
  assert.equal(goalTool(undefined, { op: "create", objective: "x", token_budget: 0 }, false).text, "token_budget must be a positive integer when provided");
  const created = goalTool(undefined, { op: "create", objective: "ship it", token_budget: 1000 }, false);
  assert.equal(created.goal?.status, "active");
  assert.equal(goalTool(created.goal, { op: "create", objective: "other" }, false).text, "cannot create a new goal because this session already has a goal");

  const paused = goalTool(created.goal, { op: "pause" }, false).goal;
  assert.equal(paused?.status, "paused");
  assert.equal(goalTool(paused, { op: "complete" }, false).text, "Goal mode is not active.");
  assert.equal(goalTool(paused, { op: "resume" }, false).goal?.status, "active");

  const spent = { ...account(created.goal!, 400, 7), status: "active" as const };
  const done = goalTool(spent, { op: "complete" }, false);
  assert.equal(done.goal?.status, "complete");
  assert.match(done.text, /Goal achieved\. Report final budget usage to the user: tokens used: 400 of 1000; time used: 7 seconds\./);
  assert.deepEqual(goalTool(spent, { op: "drop" }, false), { goal: undefined, text: "Goal dropped.", isError: false });
});

test("budget: crossing it flips active to budget-limited, and a restored active goal comes back paused", () => {
  const g = newGoal("x", 100);
  assert.equal(account(g, 99, 1).status, "active");
  const over = account(account(g, 99, 1), 1, 1);
  assert.deepEqual([over.status, over.tokensUsed, over.timeUsedSeconds], ["budget-limited", 100, 2]);
  assert.equal(restoredGoal(g)?.status, "paused");
  assert.equal(restoredGoal({ ...g, status: "complete" }), undefined);
});

test("continuation: only an active goal after a normal turn; a continuation with no new activity stops the loop", () => {
  const g = newGoal("x", 0);
  const base = { planMode: false, stopReason: "end_turn", wasContinuation: false, activity: "" };
  assert.equal(shouldContinue(g, base), true);
  assert.equal(shouldContinue(g, { ...base, stopReason: "cancelled" }), false);
  assert.equal(shouldContinue(g, { ...base, planMode: true }), false);
  assert.equal(shouldContinue({ ...g, status: "paused" }, base), false);
  assert.equal(shouldContinue(g, { ...base, wasContinuation: true, activity: "" }), false);
  assert.equal(shouldContinue(g, { ...base, wasContinuation: true, activity: "a", prevActivity: "a" }), false);
  assert.equal(shouldContinue(g, { ...base, wasContinuation: true, activity: "b", prevActivity: "a" }), true);
});

test("goal context escapes the objective and names the tool the model actually has", () => {
  const c = goalContext(newGoal("fix <a> & b", 0));
  assert.match(c, /<objective>\nfix &lt;a&gt; &amp; b\n<\/objective>/);
  assert.match(c, /Token budget: none\n- Tokens remaining: unbounded/);
  assert.match(c, /`mcp__omcode_goal\(\{op:"complete"\}\)`: only verified completion/);
});
