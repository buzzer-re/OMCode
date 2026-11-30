import assert from "node:assert/strict";
import { test } from "node:test";
import { blockEnd, findSymbol, placeProposal } from "../../src/pair/placement";
import type { ProposalArgs } from "../../src/pair/proposals";

const file = [
  '#include "dma.h"', // 0
  "",
  "void dma_init(void)", // 2
  "{",
  "    g_head = g_tail = 0u;",
  "}", // 5
  "",
  "void dma_start(const dma_desc_t *d)", // 7
  "{",
  '    puts("}{");',
  "    if (d) { x(); }",
  "}", // 11
];
const args = (o: Partial<ProposalArgs>): ProposalArgs => ({ path: "a.c", symbol: "x", change: "add", code: "", explanation: "", ...o });

test("add goes before `line`, or at the end without one; out of range clamps", () => {
  assert.deepEqual(placeProposal(args({ line: 7 }), file), { start: 6, oldCount: 0 });
  assert.deepEqual(placeProposal(args({}), file), { start: 12, oldCount: 0 });
  assert.deepEqual(placeProposal(args({ line: 99 }), file), { start: 12, oldCount: 0 });
});

test("modify uses line..endLine, or the brace block from line, or the symbol's block", () => {
  assert.deepEqual(placeProposal(args({ change: "modify", line: 3, endLine: 6 }), file), { start: 2, oldCount: 4 });
  assert.deepEqual(placeProposal(args({ change: "modify", line: 8 }), file), { start: 7, oldCount: 5 });
  assert.deepEqual(placeProposal(args({ change: "remove", symbol: "dma_init" }), file), { start: 2, oldCount: 4 });
  assert.deepEqual(placeProposal(args({ change: "modify", symbol: "nope" }), file), { start: 12, oldCount: 0 });
});

test("brace matching ignores braces in strings; a line without a block is its own block", () => {
  assert.equal(blockEnd(file, 7), 11);
  assert.equal(blockEnd(file, 0), 0);
  assert.equal(findSymbol(file, "dma_start(const dma_desc_t *d)"), 7);
});
