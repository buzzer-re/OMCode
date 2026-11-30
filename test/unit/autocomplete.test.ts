import assert from "node:assert/strict";
import { test } from "node:test";
import { AUTOCOMPLETE_MARK, buildCompletionPrompt, parseCompletion } from "../../src/autocomplete/prompt";

const at = (linePrefix: string, lineSuffix = "") => ({ linePrefix, lineSuffix });

test("parse: the last <completion> element only, with prose, fences and a missing close tag tolerated", () => {
  assert.equal(parseCompletion("Sure!\n<completion>return a + b;</completion>\nDone.", at("    ")), "return a + b;");
  assert.equal(parseCompletion("<completion>x</completion><completion>y</completion>", at("")), "y");
  assert.equal(parseCompletion("<completion>\n```c\nreturn 1;\n```\n</completion>", at("    ")), "return 1;");
  assert.equal(parseCompletion("<completion>int x = 1;", at("")), "int x = 1;");
  assert.equal(parseCompletion("no tag at all", at("")), "");
  assert.equal(parseCompletion("<completion>  \n </completion>", at("")), "");
});

test("parse: text the model repeats from before the cursor or after it on the line is dropped", () => {
  // repeated the whole current line
  assert.equal(parseCompletion("<completion>int sum = add(a, b);</completion>", at("    int sum = ")), "add(a, b);");
  // overlapping tail of the typed text
  assert.equal(parseCompletion("<completion>printf(\"hi\\n\");</completion>", at("    printf(")), "\"hi\\n\");");
  // closing characters already after the cursor
  assert.equal(parseCompletion("<completion>a, b);</completion>", at("    f(", ");")), "a, b");
  // multi-line: only the last line is compared with the rest of the line
  assert.equal(parseCompletion("<completion>\n    return 0;\n}</completion>", at("int f() {", "}")), "\n    return 0;\n");
});

test("prompt: hidden marker, strict contract, cursor placement, previous suggestion and marked focus", () => {
  const p = buildCompletionPrompt({
    path: "src/a.c",
    language: "c",
    prefix: "int add(int a, int b) {\n    ",
    suffix: "\n}\n",
    focus: "// TODO: add",
    manual: true,
    previous: { text: "return a;", accepted: false },
  });
  assert.ok(p.startsWith(AUTOCOMPLETE_MARK));
  assert.match(p, /exactly one <completion>…<\/completion> element and nothing else/);
  assert.match(p, /<code>\nint add\(int a, int b\) \{\n    <cursor\/>\n\}\n\n<\/code>/);
  assert.match(p, /<previous_suggestion accepted="false">\nreturn a;\n<\/previous_suggestion>/);
  assert.match(p, /<marked>\n\/\/ TODO: add\n<\/marked>/);
  // a </code> inside the user's code cannot close the element early
  assert.doesNotMatch(buildCompletionPrompt({ path: "x", language: "html", prefix: "</code>", suffix: "", manual: false }), /<code>\n<\/code><cursor/);
});
