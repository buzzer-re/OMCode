import assert from "node:assert/strict";
import { test } from "node:test";
import { applyHunks, diffHunks, diffLines, splitLines } from "../../src/pair/diff";

const all = (n: number) => new Set(Array.from({ length: n }, (_, i) => i + 1));

test("splitLines keeps terminators and a missing final newline", () => {
  assert.deepEqual(splitLines("a\r\nb\nc"), ["a\r\n", "b\n", "c"]);
  assert.deepEqual(splitLines(""), []);
  assert.deepEqual(splitLines(null), []);
});

test("identical texts give no hunks", () => {
  assert.deepEqual(diffHunks("a\nb\n", "a\nb\n"), []);
});

test("pure insert, pure delete, replace", () => {
  assert.deepEqual(diffHunks("a\nc\n", "a\nb\nc\n"), [{ id: 1, oldStart: 1, oldLines: [], newStart: 1, newLines: ["b\n"] }]);
  assert.deepEqual(diffHunks("a\nb\nc\n", "a\nc\n"), [{ id: 1, oldStart: 1, oldLines: ["b\n"], newStart: 1, newLines: [] }]);
  assert.deepEqual(diffHunks("a\nb\nc\n", "a\nB\nc\n"), [{ id: 1, oldStart: 1, oldLines: ["b\n"], newStart: 1, newLines: ["B\n"] }]);
});

test("new file is one hunk of all lines", () => {
  assert.deepEqual(diffHunks(null, "x\ny"), [{ id: 1, oldStart: 0, oldLines: [], newStart: 0, newLines: ["x\n", "y"] }]);
});

test("CRLF line change is a change; final-newline change is a change", () => {
  assert.equal(diffHunks("a\r\nb\r\n", "a\nb\r\n").length, 1);
  assert.deepEqual(diffHunks("a\nb", "a\nb\n"), [{ id: 1, oldStart: 1, oldLines: ["b"], newStart: 1, newLines: ["b\n"] }]);
});

test("partial apply of multiple hunks gives the exact expected text", () => {
  const oldText = "a\nb\nc\nd\ne\n";
  const newText = "A\nb\nc\nd\nE\n";
  const hs = diffHunks(oldText, newText);
  assert.deepEqual(hs.map((h) => h.id), [1, 2]);
  const oldLines = splitLines(oldText);
  assert.equal(applyHunks(oldLines, hs, new Set([1])), "A\nb\nc\nd\ne\n");
  assert.equal(applyHunks(oldLines, hs, new Set([2])), "a\nb\nc\nd\nE\n");
  assert.equal(applyHunks(oldLines, hs, all(2)), newText);
  assert.equal(applyHunks(oldLines, hs, new Set()), oldText);
});

test("applying every hunk reproduces the new text for scrambled inputs", () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 6;
  for (let round = 0; round < 200; round++) {
    const a = Array.from({ length: rnd() * 3 }, () => `${rnd()}\n`).join("");
    const b = Array.from({ length: rnd() * 3 }, () => `${rnd()}\n`).join("");
    const hs = diffHunks(a, b);
    assert.equal(applyHunks(splitLines(a), hs, all(hs.length)), b, `round ${round}: ${JSON.stringify([a, b])}`);
    const ops = diffLines(splitLines(a), splitLines(b));
    assert.equal(ops.filter((o) => o.kind !== "insert").map((o) => o.line).join(""), a);
  }
});
