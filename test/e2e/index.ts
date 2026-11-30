// Runs inside a throwaway VS Code (scripts/run-vscode-tests.mjs) against the real omc and ohmyc's mock model.
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { OmcodeTestApi } from "../../src/extension";
import type { PairLevel } from "../../src/shared/protocol";
import { runVisual } from "./visual";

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
      await withTimeout("send", api.send("read:hello.txt"));
      await idle("read");
      assert.equal(c.model.findTool((t) => t.name === "read")?.status, "completed");
      assert.equal(vscode.window.visibleTextEditors.length, 0, "a read opened an editor");
    });

    await step("b. simple: reject with feedback writes nothing", async () => {
      await setLevel("simple");
      const sent = api.send("write:a.txt:x");
      const r = await withTimeout("review", api.whenReview());
      assert.equal(r.path, file("a.txt"));
      await until("proposed file visible", () => vscode.window.visibleTextEditors.some((e) => e.document.uri.scheme === "omcode-snapshot"));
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
      await vscode.commands.executeCommand("omcode.pair.decideHunk", 1, "approve");
      await vscode.commands.executeCommand("omcode.pair.decideHunk", 2, "reject", "keep e");
      await vscode.commands.executeCommand("omcode.pair.submit");
      await withTimeout("send", sent);
      await idle("partial");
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

    log(`all ${results.length} steps passed`);
  } catch (e) {
    log(`FAILED after [${results.join(", ")}]: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    log(`omc log:\n${c.log ? "(see OMCode output channel)" : ""}`);
    throw e;
  } finally {
    await c.client.stop();
  }
}
