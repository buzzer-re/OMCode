import assert from "node:assert/strict";
import { test } from "node:test";
import { diffHunks } from "../../src/pair/diff";
import { ProposalStore, isTrivialLine, parseProposalArgs } from "../../src/pair/proposals";

test("hunks made of approved lines are covered; others are not", () => {
  const s = new ProposalStore("/w");
  s.approve("src/a.c", "add", "int add(int a, int b) {\n    return a + b;\n}");
  const hs = diffHunks("x\n", "x\nint add(int a, int b) {\n  return a + b;\n}\n\nint evil(void);\n");
  // one hunk containing an approved function and an unapproved prototype
  assert.equal(hs.length, 1);
  assert.deepEqual([...s.covered("/w/src/a.c", hs)], []);
  const ok = diffHunks("x\n", "x\nint add(int a, int b) {\n\treturn a + b;\n}\n");
  assert.deepEqual([...s.covered("/w/src/a.c", ok)], [1], "indentation differences do not matter");
  assert.deepEqual([...s.covered("/w/src/b.c", ok)], [], "other files are not covered");
});

test("trivial-only hunks are covered once the file has an approved unit; never without one", () => {
  const s = new ProposalStore("/w");
  const hs = diffHunks("a\n", "a\n}\n\n");
  assert.deepEqual([...s.covered("/w/f.c", hs)], []);
  s.approve("/w/f.c", "add", "a");
  assert.deepEqual([...s.covered("/w/f.c", hs)], [1]);
});

test("deletion-only hunks need an approved remove", () => {
  const s = new ProposalStore("/w");
  s.approve("f.c", "add", "keep();");
  const hs = diffHunks("keep();\nold();\n", "keep();\n");
  assert.deepEqual([...s.covered("f.c", hs)], []);
  s.approve("f.c", "remove", "old();");
  assert.deepEqual([...s.covered("f.c", hs)], [1]);
});

test("trivial line rule and argument validation", () => {
  assert.ok(isTrivialLine("  });"));
  assert.ok(isTrivialLine(""));
  assert.ok(!isTrivialLine("x;"));
  assert.equal(parseProposalArgs({ path: "a", symbol: "s", change: "nope", code: "", explanation: "" }), '"change" must be add, modify or remove');
  assert.equal(parseProposalArgs({ path: "a" }), 'missing string argument "symbol"');
  assert.deepEqual(parseProposalArgs({ path: "a", symbol: "s", change: "add", code: "c", explanation: "e", line: 3, notes: [{ line: 1, note: " n " }, { line: 0, note: "bad" }] }), {
    path: "a",
    symbol: "s",
    change: "add",
    code: "c",
    explanation: "e",
    line: 3,
    endLine: undefined,
    notes: [{ line: 1, note: "n" }],
  });
});
