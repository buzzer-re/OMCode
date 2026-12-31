// Visual walkthrough for manual inspection: drives the chat through its main states and saves screenshots of
// the (Xvfb) screen into $OMCODE_E2E_SHOTS. Run with OMCODE_E2E_VISUAL=1 OMCODE_E2E_KEEP=1 make e2e.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { OmcodeTestApi } from "../../src/extension";
import type { PairLevel } from "../../src/shared/protocol";

const shots = process.env.OMCODE_E2E_SHOTS!;
const work = process.env.OMCODE_E2E_WORK!;

async function pause(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms)); // let the webview paint before the screenshot
}

async function shot(name: string): Promise<void> {
  await pause(900);
  fs.mkdirSync(shots, { recursive: true });
  execFileSync("import", ["-window", "root", path.join(shots, `${name}.png`)]);
  console.log(`[visual] ${name}.png`);
}

export async function runVisual(api: OmcodeTestApi): Promise<void> {
  const c = api.controller();
  const setLevel = async (level: PairLevel) => {
    await vscode.workspace.getConfiguration("omcode").update("pairProgramming.level", level, vscode.ConfigurationTarget.Workspace);
    while (c.model.meta.pairLevel !== level) await pause(25);
    await api.whenIdle();
  };
  await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  await vscode.commands.executeCommand("omcode.focusChat");
  while (c.model.meta.connection !== "ready") await pause(50);
  await api.whenIdle();

  // no omc on the machine: the download, and the download failing (its folder cannot be created)
  const cfg = vscode.workspace.getConfiguration("omcode");
  const { omcPath, env } = { omcPath: cfg.get("omcPath"), env: { HOME: process.env.HOME, PATH: process.env.PATH } };
  await c.client.stop();
  await cfg.update("omcPath", undefined, vscode.ConfigurationTarget.Workspace);
  Object.assign(process.env, { HOME: "/dev/null", PATH: "/usr/bin:/bin" });
  const setup = c.ensureStarted("new");
  await shot("00-omc-setup");
  await setup;
  await shot("00b-omc-setup-failed");
  Object.assign(process.env, env);
  await cfg.update("omcPath", omcPath, vscode.ConfigurationTarget.Workspace);
  await c.ensureStarted("new");
  await api.whenIdle();
  await shot("01-empty");

  await api.send("md:basic");
  await shot("02-markdown");

  fs.writeFileSync(path.join(work, "calc.c"), "int add(int a, int b) {\n    return a + b;\n}\n\nint sub(int a, int b) {\n    return a - b;\n}\n");
  await api.send('seq:[["bash",{"command":"ls -la && echo done"}],["read",{"path":"calc.c"}],["grep",{"pattern":"mul"}],["read",{"path":"calc.c"}],["write",{"path":"calc.c","content":"int add(int a, int b) {\\n    return a + b;\\n}\\n\\nint mul(int a, int b) {\\n    return a * b;\\n}\\n"}]]');
  await shot("03-tools");

  const deck = '<form><p>Which findings should I fix?</p><booldeck><card name="leak"><p>Leak in parse()</p><p>The buffer is not freed on the error path.</p></card><card name="typo"><p>Typo in README</p></card></booldeck></form>';
  const asked = api.send(`seq:[["ask",${JSON.stringify({ html: deck })}]]`);
  while (!c.model.items.some((i) => i.kind === "elicitation" && i.state === "pending")) await pause(50);
  await shot("03b-ask-cards");
  const form = c.model.items.find((i) => i.kind === "elicitation" && i.state === "pending");
  if (form?.kind === "elicitation") c.answerElicitation(form.requestKey, "accept", { leak: true });
  await asked;
  await api.whenIdle();

  await setLevel("medium");
  const sent = api.send(
    'seq:[["write",{"path":"calc.c","content":"#include <stdint.h>\\n\\nint add(int a, int b) {\\n    return a + b;\\n}\\n\\nint64_t mul(int64_t a, int64_t b) {\\n    return a * b;\\n}\\n"}]]',
  );
  await api.whenReview();
  await shot("04-medium-review");
  await vscode.commands.executeCommand("omcode.pair.decideHunk", 1, "approve");
  await shot("05-medium-one-approved");
  await vscode.commands.executeCommand("omcode.pair.decideHunk", 2, "reject", "keep int, the ABI is fixed");
  await vscode.commands.executeCommand("omcode.pair.submit");
  await sent;
  await api.whenIdle();
  await shot("06-medium-done");

  await setLevel("high");
  await vscode.workspace.getConfiguration("omcode").update("pairProgramming.typingSpeed", 2, vscode.ConfigurationTarget.Workspace);
  const divProposal = {
    path: "calc.c",
    symbol: "div",
    change: "add",
    line: 9,
    code: "int div(int a, int b)\n{\n    if (b == 0)\n        return 0;\n    return a / b;\n}\n",
    explanation: "Integer division that never traps: the firmware has no fault handler for divide-by-zero.",
    notes: [
      { line: 1, note: "Same signature style as add/mul." },
      { line: 3, note: "Cortex-M traps on /0 when DIV_0_TRP is set; check first." },
      { line: 4, note: "0 is the documented 'no result' value for callers." },
      { line: 5, note: "Plain signed division; truncates toward zero (C99)." },
    ],
  };
  const sent2 = api.send(`seq:[["mcp__omcode_propose",${JSON.stringify(divProposal)}]]`);
  await api.whenProposal();
  for (let i = 0; i < 100 && (c.proposals.stage?.progress().typed ?? 0) < 3; i++) await pause(20);
  await c.proposals.decide(undefined, { op: "pause" });
  await pause(400);
  await shot("07-high-typing");
  await c.proposals.decide(undefined, { op: "speed", factor: 3 });
  await c.proposals.decide(undefined, { op: "resume" });
  const live = c.model.items.find((it) => it.kind === "proposal" && it.state === "pending");
  console.log(`[visual] speed: ${live?.kind === "proposal" ? live.speed : "none"}x`);
  while (!c.proposals.stage?.done) await pause(100);
  await shot("07b-high-typed");
  // Click the card's Approve button for real (webview → host path); OMCODE_E2E_CLICK="x,y" in screen pixels.
  const click = process.env.OMCODE_E2E_CLICK?.split(",").map(Number);
  if (click?.length === 2) {
    execFileSync("xdotool", ["mousemove", String(click[0]), String(click[1]), "click", "1"]);
    for (let i = 0; i < 100 && c.model.items.some((it) => it.kind === "proposal" && it.state === "pending"); i++) await pause(50);
    console.log(`[visual] click approve: ${c.model.items.some((it) => it.kind === "proposal" && it.state === "approved") ? "ok" : "NOT APPROVED"}`);
  }
  if (c.model.items.some((it) => it.kind === "proposal" && it.state === "pending")) await vscode.commands.executeCommand("omcode.pair.decideProposal", "approve");
  await sent2;
  await api.whenIdle();

  await setLevel("off");
  await c.togglePlan();
  const sent3 = api.send('seq:[["write",{"path":"local://div-plan.md","content":"# Add div\\n\\n1. Propose `div`\\n2. Write it\\n"}],["bash",{"command":"propose div"}]]');
  while (!c.model.items.some((i) => i.kind === "planReview" && i.state === "pending")) await pause(50);
  await shot("08-plan-review");
  const card = c.model.items.find((i) => i.kind === "planReview" && i.state === "pending");
  if (card?.kind === "planReview") c.answerPlan(card.requestKey, "approve", "");
  await sent3;
  await api.whenIdle();
  await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  await shot("09-final");

  // attach-image picker: its own title bar with Up / Attach / Close; Enter on the focused image attaches it
  fs.mkdirSync(path.join(work, "shots"), { recursive: true });
  fs.writeFileSync(path.join(work, "shots", "tiny.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
  const picked = vscode.commands.executeCommand("omcode.attachImage");
  await pause(800);
  await shot("10-attach-picker");
  await vscode.commands.executeCommand("workbench.action.acceptSelectedQuickOpenItem");
  await pause(500);
  await shot("10b-attach-folder");
  await vscode.commands.executeCommand("workbench.action.acceptSelectedQuickOpenItem");
  await picked;
  await pause(300);
  await shot("10c-attached");

  // Ctrl+. in the editor with a selection: chat gets focus and the selection as an attachment; Ctrl+. again: back
  const calc = await vscode.window.showTextDocument(vscode.Uri.file(path.join(work, "calc.c")));
  calc.selection = new vscode.Selection(0, 0, 2, 0);
  await pause(300);
  execFileSync("xdotool", ["key", "ctrl+period"]);
  await pause(800);
  await shot("11-ctrl-dot-chat");
  execFileSync("xdotool", ["key", "ctrl+period"]);
  await pause(500);
  execFileSync("xdotool", ["type", "ZZ"]);
  await pause(300);
  console.log(`[visual] ctrl+. back to editor: ${calc.document.getText().includes("ZZ") ? "ok" : "FOCUS NOT IN EDITOR"}`);
  await vscode.commands.executeCommand("workbench.action.files.revert");

  // Hub tabs (data from the omc CLI against the e2e agent dir: the mock provider's models, no usage, the login list)
  for (const tab of ["models", "usage", "providers"]) {
    await vscode.commands.executeCommand("omcode.hub", tab);
    await pause(tab === "providers" ? 4000 : 2500);
    await shot(`12-hub-${tab}`);
  }
}
