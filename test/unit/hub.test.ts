import assert from "node:assert/strict";
import { test } from "node:test";
import { parseModels, parseRoles, parseUsage } from "../../src/hub";

test("models: chat models only, price only when known, image input flagged", () => {
  const out = parseModels(
    JSON.stringify({
      models: [
        { provider: "anthropic", kind: "chat", id: "x", selector: "anthropic/x", name: "X", contextWindow: 200000, maxTokens: 64000, reasoning: true, thinking: ["low", "high"], input: ["text", "image"], cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
        { provider: "ollama", kind: "chat", id: "llama", selector: "ollama/llama", name: "llama", contextWindow: null, maxTokens: null, reasoning: false, thinking: null, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        { provider: "openai", kind: "embedding", id: "e", selector: "openai/e", name: "E" },
      ],
    }),
  );
  assert.deepEqual(out.map((m) => [m.selector, m.image, m.cost, m.contextWindow]), [
    ["anthropic/x", true, { input: 3, output: 15 }, 200000],
    ["ollama/llama", false, undefined, null],
  ]);
});

test("roles: effective record; array roles keep their first model", () => {
  assert.deepEqual(parseRoles(JSON.stringify({ key: "modelRoles", value: { default: "anthropic/x:high", smol: ["openai/m", "openai/n"] } })), { default: "anthropic/x:high", smol: "openai/m" });
  assert.deepEqual(parseRoles(JSON.stringify({ key: "modelRoles" })), {});
});

test("usage: used fraction from usedFraction, used/limit, percent, or remainingFraction; amounts in their unit", () => {
  const d = parseUsage(
    JSON.stringify({
      generatedAt: 1,
      reports: [
        {
          provider: "anthropic",
          fetchedAt: 5,
          metadata: { email: "a@b", subscriptionPlan: "max" },
          limits: [
            { id: "anthropic:5h", label: "5 Hour", window: { label: "5 Hour", resetsAt: 99 }, amount: { used: 42, limit: 100, usedFraction: 0.42, unit: "percent" }, status: "ok" },
            { id: "s:usd", label: "Spend", amount: { used: 30, limit: 40, unit: "usd" }, status: "warning" },
            { id: "p", label: "Pct", amount: { used: 7, unit: "percent" } },
            { id: "r", label: "Rem", amount: { remainingFraction: 0.25, unit: "requests" } },
            { id: "c", label: "Codex empty window", amount: { unit: "percent" } },
          ],
        },
      ],
      accountsWithoutUsage: [{ provider: "openai-codex", type: "oauth", email: "c@d" }],
    }),
  );
  const l = d.reports[0].limits;
  assert.deepEqual(l.map((x) => x.used), [0.42, 0.75, 0.07, 0.75, undefined]);
  assert.equal(l[1].amount, "$30.00 / $40.00");
  assert.equal(l[0].amount, undefined);
  assert.equal(l[1].status, "warning");
  assert.deepEqual([d.reports[0].account, d.reports[0].plan], ["a@b", "max"]);
  assert.deepEqual(d.unreported, [{ provider: "openai-codex", type: "oauth", account: "c@d" }]);
});
