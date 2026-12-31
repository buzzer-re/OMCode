// Runs inside a throwaway VS Code (scripts/run-vscode-tests.mjs) against the real omc and ohmyc's mock model.
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { OmcodeTestApi } from "../../src/extension";
import { omcEnv } from "../../src/omc/launcher";
import type { PairLevel } from "../../src/shared/protocol";
import { runVisual } from "./visual";
import { parseModels, parseRoles, runOmc } from "../../src/hub";

const work = process.env.OMCODE_E2E_WORK!;
const logFile = process.env.OMCODE_E2E_LOG;

function log(s: string): void {
  const line = `[e2e] ${s}`;
  console.log(line);
  if (logFile) fs.appendFileSync(logFile, line + "\n");
}

/** Waits for a condition the extension reaches asynchronously (no event exposed for it). */
async function until(what: string, f: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function withTimeout<T>(what: string, p: Promise<T>, ms = 60_000): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<T>((_, rej) => (t = setTimeout(() => rej(new Error(`timed out: ${what}`)), ms)))]).finally(() => clearTimeout(t));
}

export async function run(): Promise<void> {
  const ext = vscode.extensions.getExtension<OmcodeTestApi>("buzzer-re.omcode");
  assert.ok(ext, "extension not found");
  const api = await ext.activate();
  if (process.env.OMCODE_E2E_VISUAL) {
    try {
      await runVisual(api);
    } finally {
      await api.client().stop();
    }
    return;
  }
  const c = api.controller();
  const file = (n: string) => path.join(work, n);
  const read = (n: string) => fs.readFileSync(file(n), "utf8");
  const lastText = () => c.model.lastAssistantText();
  const idle = (what: string) => withTimeout(`idle after ${what}`, api.whenIdle());

  const setLevel = async (level: PairLevel) => {
    await vscode.workspace.getConfiguration("omcode").update("pairProgramming.level", level, vscode.ConfigurationTarget.Workspace);
    await until(`pair level ${level}`, () => c.model.meta.pairLevel === level);
    await idle(`level ${level}`);
  };

  const results: string[] = [];
  const step = async (name: string, f: () => Promise<void>) => {
    log(`▶ ${name}`);
    await f();
    results.push(name);
    log(`✓ ${name}`);
  };

  try {
    await step("start: continue mode opens a fresh session", async () => {
      assert.equal(await c.ensureStarted(), true);
      await idle("start");
      assert.equal(c.model.meta.connection, "ready");
      assert.ok(c.client.sessionId);
      assert.ok(c.model.meta.configOptions.some((o) => o.id === "model"));
    });

    await step("a. off: write goes to disk, card completes, editor follows", async () => {
      await withTimeout("send", api.send("write:hello.txt:hi"));
      await idle("write");
      assert.equal(read("hello.txt"), "hi");
      const card = c.model.findTool((t) => t.name === "write");
      assert.equal(card?.status, "completed");
      await until("hello.txt visible", () => vscode.window.visibleTextEditors.some((e) => e.document.uri.fsPath === file("hello.txt")));
      assert.ok(c.model.items.some((i) => i.kind === "changes"), "changes footer");
    });

    await step("a2. reads never open or move an editor", async () => {
      await vscode.commands.executeCommand("workbench.action.closeAllEditors");
      const users = () => c.model.items.filter((i) => i.kind === "user").length;
      const before = users();
      await withTimeout("send", api.send("read:hello.txt"));
      await idle("read");
      assert.equal(users(), before + 1, "the prompt shows once and the tool's output is not a user message");
      assert.equal(c.model.findTool((t) => t.name === "read")?.status, "completed");
      assert.equal(vscode.window.visibleTextEditors.length, 0, "a read opened an editor");
    });

    await step("a3. ask: a deck of cards comes as yes/no questions, and a skipped card stays out of the answer", async () => {
      const html = '<form><p>Fix which?</p><booldeck><card name="leak"><p>Leak in parse()</p></card><card name="typo"><p>Typo in README</p></card><card name="style"><p>Long lines</p></card></booldeck></form>';
      const sent = api.send(`seq:[["ask",${JSON.stringify({ html })}]]`);
      await until("the form", () => c.model.items.some((i) => i.kind === "elicitation" && i.state === "pending"));
      const form = c.model.items.find((i) => i.kind === "elicitation" && i.state === "pending");
      assert.ok(form?.kind === "elicitation");
      assert.deepEqual(form.fields.map((f) => [f.kind, f.name, f.title]), [["yesno", "leak", "Leak in parse()"], ["yesno", "typo", "Typo in README"], ["yesno", "style", "Long lines"]]);
      c.answerElicitation(form.requestKey, "accept", { leak: true, typo: false });
      await withTimeout("send", sent);
      await idle("ask");
      assert.match(lastText(), /"?leak"?: ?true/);
      assert.match(lastText(), /"?typo"?: ?false/);
      assert.doesNotMatch(lastText(), /style/);
    });

    await step("b. simple: reject with feedback writes nothing", async () => {
      await setLevel("simple");
      const sent = api.send("write:a.txt:x");
      const r = await withTimeout("review", api.whenReview());
      assert.equal(r.path, file("a.txt"));
      // new file: typed into an untitled buffer with that path, never saved
      await until("staged buffer", () => vscode.workspace.textDocuments.some((d) => d.uri.scheme === "untitled" && d.uri.path.endsWith("/a.txt") && d.getText() === "x"));
      await vscode.commands.executeCommand("omcode.pair.rejectAll", "use y");
      await withTimeout("send", sent);
      await idle("reject");
      assert.equal(fs.existsSync(file("a.txt")), false);
      assert.match(lastText(), /Pair programming: the user rejected your change to/);
      assert.match(lastText(), /User feedback: use y/);
    });

    await step("b2. simple: approve writes exactly the proposal", async () => {
      const sent = api.send("write:b.txt:yes");
      await withTimeout("review", api.whenReview());
      await vscode.commands.executeCommand("omcode.pair.approveAll");
      await withTimeout("send", sent);
      await idle("approve");
      assert.equal(read("b.txt"), "yes");
    });

    await step("c. medium: partial hunk approval", async () => {
      await setLevel("medium");
      fs.writeFileSync(file("m.txt"), "a\nb\nc\nd\ne\n");
      const sent = api.send('seq:[["write",{"path":"m.txt","content":"A\\nb\\nc\\nd\\nE\\n"}]]');
      const r = await withTimeout("review", api.whenReview());
      assert.deepEqual(r.hunkIds, [1, 2]);
      // typed into the real buffer: removed lines kept (struck through) above the new ones; disk untouched
      const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === file("m.txt"));
      assert.ok(doc, "m.txt staged in an editor");
      await until("hunks typed", () => doc.getText() === "a\nA\nb\nc\nd\ne\nE\n");
      assert.equal(read("m.txt"), "a\nb\nc\nd\ne\n");
      await vscode.commands.executeCommand("omcode.pair.decideHunk", 1, "approve");
      await vscode.commands.executeCommand("omcode.pair.decideHunk", 2, "reject", "keep e");
      await vscode.commands.executeCommand("omcode.pair.submit");
      await withTimeout("send", sent);
      await idle("partial");
      assert.equal(doc.isDirty, false, "staged buffer reverted");
      assert.equal(read("m.txt"), "A\nb\nc\nd\ne\n");
      assert.match(lastText(), /approved 1 of 2 hunk\(s\)/);
      assert.match(lastText(), /keep e/);
    });

    await step("d. high: write covered by an approved proposal needs no review", async () => {
      await setLevel("high");
      let reviewed = false;
      void api.whenReview().then(() => (reviewed = true));
      const sent = api.send(
        'seq:[["mcp__omcode_propose",{"path":"h.txt","symbol":"greeting","change":"add","code":"hello world","explanation":"x"}],["write",{"path":"h.txt","content":"hello world\\n"}]]',
      );
      const p = await withTimeout("proposal", api.whenProposal());
      assert.equal(p.symbol, "greeting");
      await vscode.commands.executeCommand("omcode.pair.decideProposal", "approve");
      await withTimeout("send", sent);
      await idle("high covered");
      assert.equal(read("h.txt"), "hello world\n");
      assert.equal(reviewed, false);
      // settle the dangling whenReview waiter in the next step
    });

    await step("e. high: uncovered lines go to review", async () => {
      const sent = api.send(
        'seq:[["mcp__omcode_propose",{"path":"h2.txt","symbol":"greeting","change":"add","code":"hello world","explanation":"x"}],["write",{"path":"h2.txt","content":"hello world\\nevil\\n"}]]',
      );
      await withTimeout("proposal", api.whenProposal());
      await vscode.commands.executeCommand("omcode.pair.decideProposal", "approve");
      const r = await withTimeout("review", api.whenReview());
      assert.equal(r.path, file("h2.txt"));
      await vscode.commands.executeCommand("omcode.pair.rejectAll", "no");
      await withTimeout("send", sent);
      await idle("high uncovered");
      assert.equal(fs.existsSync(file("h2.txt")), false);
    });

    await step("e2. high: rejected proposal sends feedback", async () => {
      const sent = api.send('seq:[["mcp__omcode_propose",{"path":"h3.txt","symbol":"f","change":"add","code":"x","explanation":"y"}]]');
      await withTimeout("proposal", api.whenProposal());
      await vscode.commands.executeCommand("omcode.pair.decideProposal", "reject", "use a loop");
      await withTimeout("send", sent);
      await idle("proposal reject");
      assert.match(lastText(), /Rejected: f in h3\.txt\.\nUser feedback: use a loop/);
    });

    await step("e3. high: proposal typed live into the real file at `line`, disk untouched, buffer reverted", async () => {
      fs.writeFileSync(file("s.c"), "int a;\nint b;\n");
      const proposal = {
        path: "s.c",
        symbol: "one",
        change: "add",
        line: 2,
        code: "int one(void)\n{\n    return 1;\n}",
        explanation: "Constant helper.",
        notes: [{ line: 3, note: "always one" }],
      };
      const sent = api.send(`seq:[["mcp__omcode_propose",${JSON.stringify(proposal)}]]`);
      await withTimeout("proposal", api.whenProposal());
      const doc = await until("s.c staged", () => !!vscode.workspace.textDocuments.find((d) => d.uri.fsPath === file("s.c") && d.isDirty)).then(() =>
        vscode.workspace.textDocuments.find((d) => d.uri.fsPath === file("s.c"))!,
      );
      await until("typed", () => doc.getText() === "int a;\nint one(void)\n{\n    return 1;\n}\nint b;\n");
      assert.equal(read("s.c"), "int a;\nint b;\n", "nothing written while proposing");
      // the card follows the buffer on the stage's change event, a tick after the text lands
      await until("card caught up", () => c.model.items.some((i) => i.kind === "proposal" && i.state === "pending" && i.typed === 4));
      const card = c.model.items.find((i) => i.kind === "proposal" && i.state === "pending");
      assert.ok(card?.kind === "proposal" && card.live && card.line === 2 && card.typed === 4 && card.total === 4, JSON.stringify(card));
      await vscode.commands.executeCommand("omcode.pair.primary");
      await withTimeout("send", sent);
      await idle("live approve");
      assert.equal(doc.isDirty, false);
      assert.equal(doc.getText(), "int a;\nint b;\n");
      assert.match(lastText(), /Approved: one in s\.c/);
    });

    await step("e4. high: objecting to a line rejects with that line quoted; edit in place approves the user's version", async () => {
      const prop = (code: string) =>
        JSON.stringify({ path: "s.c", symbol: "two", change: "add", line: 3, code, explanation: "x", notes: [{ line: 1, note: "n" }] });
      let sent = api.send(`seq:[["mcp__omcode_propose",${prop("int two(void) { return 3; }")}]]`);
      await withTimeout("proposal", api.whenProposal());
      const doc = await until("s.c staged", () => !!c.proposals.stage).then(() => c.proposals.stage!.doc);
      await until("typed", () => doc.getText().includes("return 3"));
      // the stage maps buffer lines to proposal lines on its change event, a tick after the text lands
      await until("stage mapped", () => c.proposals.stage?.lineAt(2)?.kind === "new");
      c.proposals.onComment(doc.uri, 2, "should return 2");
      await withTimeout("send", sent);
      await idle("objection");
      assert.match(lastText(), /User objection on line 1 of your code \(`int two\(void\) \{ return 3; \}`\): should return 2/);
      assert.equal(doc.isDirty, false);

      sent = api.send(`seq:[["mcp__omcode_propose",${prop("int two(void) { return 3; }")}]]`);
      await withTimeout("proposal", api.whenProposal());
      await until("typed again", () => !!c.proposals.stage && c.proposals.stage.doc.getText().includes("return 3"));
      const card = c.model.items.find((i) => i.kind === "proposal" && i.state === "pending");
      assert.ok(card?.kind === "proposal" && card.rev === 2, "second proposal of the same symbol is rev 2");
      const st = c.proposals.stage!;
      const line = st.doc.getText().split("\n").findIndex((l) => l.includes("return 3"));
      const edit = new vscode.WorkspaceEdit();
      edit.replace(st.doc.uri, new vscode.Range(line, 0, line, st.doc.lineAt(line).text.length), "int two(void) { return 2; }");
      await vscode.workspace.applyEdit(edit);
      await until("editing noticed", () => st.userEdited);
      await vscode.commands.executeCommand("omcode.pair.decideProposal", "approve");
      await withTimeout("send", sent);
      await idle("edited approve");
      assert.match(lastText(), /Approved with user modifications: two in s\.c/);
      assert.match(lastText(), /return 2/);
      assert.equal(st.doc.isDirty, false);
      assert.equal(read("s.c"), "int a;\nint b;\n");
    });

    await step("e5. autosave is paused while code is staged and restored after", async () => {
      const files = vscode.workspace.getConfiguration("files");
      await files.update("autoSave", "afterDelay", vscode.ConfigurationTarget.Workspace);
      const sent = api.send(`seq:[["mcp__omcode_propose",${JSON.stringify({ path: "s.c", symbol: "three", change: "add", code: "int three;", explanation: "x" })}]]`);
      await withTimeout("proposal", api.whenProposal());
      await until("staged", () => !!c.proposals.stage?.done);
      assert.equal(vscode.workspace.getConfiguration("files").inspect("autoSave")?.workspaceValue, "off");
      await new Promise((r) => setTimeout(r, 1500)); // longer than files.autoSaveDelay: nothing may be saved
      assert.equal(read("s.c"), "int a;\nint b;\n");
      await vscode.commands.executeCommand("omcode.pair.decideProposal", "reject", "not needed");
      await withTimeout("send", sent);
      await idle("autosave");
      await until("autosave restored", () => vscode.workspace.getConfiguration("files").inspect("autoSave")?.workspaceValue === "afterDelay");
      assert.equal(read("s.c"), "int a;\nint b;\n");
      await files.update("autoSave", "off", vscode.ConfigurationTarget.Workspace);
    });

    await step("f. pair: bash asks first", async () => {
      await setLevel("simple");
      const sent = api.send("bash:echo pp");
      const perm = await withTimeout("permission", api.whenPermission());
      assert.match(perm.title, /echo pp/);
      api.answerPermission(perm.requestKey, "reject_once");
      await withTimeout("send", sent);
      await idle("bash reject");
      assert.match(lastText(), /Tool call rejected by user \(bash\)/);
    });

    await step("p. plan mode: plan approval card, approve exits plan mode", async () => {
      await setLevel("off");
      await c.togglePlan();
      await until("plan mode", () => c.model.meta.mode === "plan");
      const sent = api.send('seq:[["write",{"path":"local://t-plan.md","content":"# Plan T\\n\\nstep\\n"}],["bash",{"command":"propose t"}]]');
      await until("plan review card", () => c.model.items.some((i) => i.kind === "planReview" && i.state === "pending"), 60_000);
      const card = c.model.items.find((i) => i.kind === "planReview" && i.state === "pending");
      assert.ok(card && card.kind === "planReview");
      assert.ok(card.planPath?.endsWith("t-plan.md"), `plan path ${card.planPath}`);
      c.answerPlan(card.requestKey, "approve", "");
      await withTimeout("send", sent);
      await idle("plan");
      await until("default mode", () => c.model.meta.mode === "default");
    });

    await step("g. continue: a restart replays the session", async () => {
      await c.ensureStarted("continue");
      await idle("continue");
      assert.ok(
        c.model.items.some((i) => i.kind === "user" && i.text.includes("bash:echo pp")),
        `replayed items: ${c.model.items.map((i) => i.kind).join(",")}`,
      );
    });

    await step("h. dirty buffer is never overwritten", async () => {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file("hello.txt")));
      await vscode.window.showTextDocument(doc);
      const edit = new vscode.WorkspaceEdit();
      edit.insert(doc.uri, new vscode.Position(0, 0), "mine ");
      await vscode.workspace.applyEdit(edit);
      assert.ok(doc.isDirty);
      await withTimeout("send", api.send("write:hello.txt:new"));
      await idle("dirty");
      assert.equal(read("hello.txt"), "hi");
      assert.match(lastText(), /unsaved changes/);
      await vscode.commands.executeCommand("workbench.action.files.revert");
    });

    await step("i. image attachment reaches the model", async () => {
      // 1x1 red PNG
      const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
      await withTimeout("send", c.send("say:got it", [{ kind: "image", data: png, mimeType: "image/png", name: "shot.png" }]));
      await idle("image");
      const user = [...c.model.items].reverse().find((i) => i.kind === "user");
      assert.ok(user?.kind === "user" && user.images.length === 1, "user bubble shows the image");
      const reqs = fs.readFileSync(process.env.OMCODE_E2E_REQLOG!, "utf8").trim().split("\n");
      assert.match(reqs[reqs.length - 1], /"image_url".*data:image\/\w+;base64,/); // omc re-encodes (webp)
    });

    await step("k. every message carries the date and the open file; the transcript does not show them", async () => {
      await vscode.workspace.getConfiguration("omcode").update("editorContext", true, vscode.ConfigurationTarget.Workspace);
      const doc = await vscode.workspace.openTextDocument(path.join(work, "hello.txt"));
      await vscode.window.showTextDocument(doc);
      await withTimeout("send", c.send("say:ok"));
      await idle("context");
      const reqs = fs.readFileSync(process.env.OMCODE_E2E_REQLOG!, "utf8").trim().split("\n");
      const last = reqs[reqs.length - 1];
      assert.match(last, /Current date and time: \w+day, \d{4}-\d\d-\d\d \d\d:\d\d:\d\d [+-]\d\d:\d\d/);
      assert.match(last, /File open in the user's editor: hello\.txt \(plaintext, cursor on line 1 of 1/);
      const user = [...c.model.items].reverse().find((i) => i.kind === "user");
      assert.equal(user?.kind === "user" && user.text, "say:ok");
      await vscode.workspace.getConfiguration("omcode").update("editorContext", false, vscode.ConfigurationTarget.Workspace);
    });

    await step("l. hub: roles merge into omc's modelRoles; models come from omc", async () => {
      const s = vscode.workspace.getConfiguration("omcode");
      const runner = { omcPath: s.get<string>("omcPath")!, env: omcEnv(s.get<string>("agentDir")), cwd: work };
      await c.hub({ op: "setRole", role: "smol", selector: "mock/mock-1" });
      await c.hub({ op: "setRole", role: "plan", selector: "mock/mock-1:high" });
      const roles = parseRoles(await runOmc(runner, ["config", "get", "modelRoles", "--json"]));
      assert.equal(roles.smol, "mock/mock-1");
      assert.equal(roles.plan, "mock/mock-1:high", "the second role did not replace the first");
      const models = parseModels(await runOmc(runner, ["models", "--json"]));
      assert.ok(models.some((m) => m.selector === "mock/mock-1"), JSON.stringify(models));
    });

    await step("m. goal: /goal sends the objective with the goal context, continues on its own, pauses without progress", async () => {
      const reqlog = process.env.OMCODE_E2E_REQLOG!;
      const seen = fs.readFileSync(reqlog, "utf8").trim().split("\n").length;
      const fresh = () => fs.readFileSync(reqlog, "utf8").trim().split("\n").slice(seen);
      await withTimeout("send", c.send("/goal say:working on it"));
      await until("goal paused for lack of progress", () => c.model.meta.goal?.status === "paused");
      await idle("goal");
      const reqs = fresh();
      assert.match(reqs[0], /say:working on it/);
      assert.match(reqs[0], /<goal_context>/);
      assert.match(reqs[0], /mcp__omcode_goal/, "omc offers the OMCode goal tool to the model");
      assert.equal(reqs.filter((r) => r.includes("Continue active goal.")).length, 1, "one continuation, then the no-progress stop");
      const users = c.model.items.filter((i) => i.kind === "user");
      assert.equal(users[users.length - 1].kind === "user" && users[users.length - 1].text, "say:working on it", "the continuation is not a user bubble");
      await withTimeout("drop", c.send("/goal drop"));
      assert.equal(c.model.meta.goal, undefined);
    });

    await step("n. autocomplete: a typing pause asks a hidden fork of the chat; moving around does not", async () => {
      const reqlog = process.env.OMCODE_E2E_REQLOG!;
      const auto = () => fs.readFileSync(reqlog, "utf8").trim().split("\n").filter((r) => r.includes("Hidden autocomplete request"));
      await vscode.workspace.getConfiguration("omcode.autocomplete").update("enabled", true, vscode.ConfigurationTarget.Workspace);
      fs.writeFileSync(file("ac.c"), "int add(int a, int b) {\n    \n}\n");
      const ed = await vscode.window.showTextDocument(vscode.Uri.file(file("ac.c")));
      const items = c.model.items.length;

      // typing then pausing: one request, made in a fork that carries the chat (earlier prompts are in it)
      ed.selection = new vscode.Selection(1, 4, 1, 4);
      await ed.edit((e) => e.insert(new vscode.Position(1, 4), "return"));
      await until("autocomplete request", () => auto().length === 1);
      const req = auto()[0];
      assert.match(req, /say:working on it/, "the fork has the chat's history");
      assert.match(req, /<code>\\nint add\(int a, int b\) \{\\n    return<cursor\/>\\n\}/);
      assert.doesNotMatch(req, /"tools"\s*:\s*\[\s*\{/, "the shadow session has no tools");
      const forks = c.hiddenSessions();
      assert.equal(forks.size, 1);
      assert.ok(!forks.has(c.client.sessionId!), "the chat itself is not the fork");
      assert.equal(c.model.items.length, items, "nothing shows up in the chat");

      // typing, then clicking elsewhere before the pause ends: no request
      await ed.edit((e) => e.insert(new vscode.Position(1, 10), " a"));
      await new Promise((r) => setTimeout(r, 120));
      ed.selection = new vscode.Selection(0, 0, 0, 0);
      await new Promise((r) => setTimeout(r, 900));
      assert.equal(auto().length, 1, "moving the cursor cancelled the pending completion");
      await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
      await vscode.workspace.getConfiguration("omcode.autocomplete").update("enabled", false, vscode.ConfigurationTarget.Workspace);
    });

    await step("o. a session of another folder opens here, linked; its transcript exports and imports", async () => {
      const agentDir = vscode.workspace.getConfiguration("omcode").get<string>("agentDir")!;
      const other = path.join(path.dirname(work), "other");
      fs.mkdirSync(other);
      const env = omcEnv(agentDir);
      execFileSync(process.env.OMC_BIN!, ["--model", "mock/mock-1", "-p", `say:notes are in ${other}/notes.md`], { cwd: other, env, stdio: "ignore" });
      const before = c.client.sessionId;
      const switched = c.switchFolder();
      await until("the other folder's session", () => {
        void vscode.commands.executeCommand("workbench.action.acceptSelectedQuickOpenItem");
        return c.client.sessionId !== before;
      });
      await withTimeout("switch", switched);
      await idle("switch");
      const linked = c.client.sessionId!;
      const texts = () => c.model.items.map((i) => ("text" in i ? `${i.kind}: ${i.text}` : i.kind));
      assert.ok(texts().includes(`user: say:notes are in ${other}/notes.md`), texts().join("\n"));
      assert.ok(texts().some((t) => t.startsWith(`notice: This session now works in \`${work}\``)), texts().join("\n"));
      const here: string[] = [];
      for await (const page of c.client.sessionPages()) here.push(...page.map((s) => s.sessionId));
      assert.ok(here.includes(linked), "resume in this folder lists it");

      await c.exportTranscript(`"${path.join(other, "moved session.jsonl")}"`);
      await c.importTranscript(`"${path.join(other, "moved session.jsonl")}" --map ${other}=/elsewhere/other`);
      await idle("import");
      assert.notEqual(c.client.sessionId, linked);
      assert.ok(texts().includes("user: say:notes are in /elsewhere/other/notes.md"), texts().join("\n"));
      await withTimeout("send", api.send("say:continued"));
      await idle("continued");
      assert.match(lastText(), /continued/);
    });

    await step("j. TUI hand-off and back", async () => {
      const id = c.client.sessionId;
      await c.openInTui();
      assert.equal(c.model.meta.connection, "tui");
      await until("omc terminal", () => vscode.window.terminals.some((t) => t.name === "omc"));
      await vscode.commands.executeCommand("omcode.reopenFromTui");
      await idle("reopen");
      assert.equal(c.model.meta.connection, "ready");
      assert.equal(c.client.sessionId, id);
    });

    await step("q. no omc on the machine: OMCode downloads it and starts", async () => {
      const cfg = vscode.workspace.getConfiguration("omcode");
      const home = path.join(path.dirname(work), "newhome");
      await c.client.stop();
      await cfg.update("omcPath", undefined, vscode.ConfigurationTarget.Workspace);
      Object.assign(process.env, { HOME: home, PATH: "/usr/bin:/bin" });
      const seen = new Set<string>();
      const started = c.ensureStarted("new");
      await until("the download shown", () => {
        if (c.model.meta.connectionDetail) seen.add(c.model.meta.connectionDetail);
        return c.model.meta.connection === "ready";
      }, 120_000);
      assert.equal(await started, true);
      assert.ok([...seen].some((s) => /^Setting up omc \d/.test(s)), [...seen].join());
      assert.deepEqual(fs.readdirSync(path.join(home, ".local", "bin")), ["omc"]);
      await withTimeout("send", api.send("say:from a new omc"));
      await idle("new omc");
      assert.match(lastText(), /from a new omc/);
    });

    log(`all ${results.length} steps passed`);
  } catch (e) {
    log(`FAILED after [${results.join(", ")}]: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    log(`omc log:\n${c.log ? "(see OMCode output channel)" : ""}`);
    throw e;
  } finally {
    await c.client.stop();
  }
}
