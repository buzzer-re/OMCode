// End-to-end tests: a throwaway VS Code instance with OMCode loaded from this checkout, driving the real
// omc binary against ohmyc's scripted mock model (tests/e2e/mock_openai.py). Never touches ~/.omc or the
// user's VS Code profile, and never opens a window on the desktop session: it runs under Xvfb with the
// Wayland/X variables of the session removed.
//
// Env: OHMYC_DIR (default ../ohmyc), OMC_BIN (default $OHMYC_DIR/build/omc), VSCODE_BIN (electron binary,
// default /usr/share/code/code), OMCODE_E2E_KEEP=1 keeps the temp dir.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ohmyc = path.resolve(process.env.OHMYC_DIR ?? path.join(root, "..", "ohmyc"));
const omcBin = path.resolve(process.env.OMC_BIN ?? path.join(ohmyc, "build", "omc"));
const vscodeBin = process.env.VSCODE_BIN ?? "/usr/share/code/code";
const mock = path.join(ohmyc, "tests", "e2e", "mock_openai.py");

for (const [what, p] of [["omc", omcBin], ["mock model", mock], ["VS Code", vscodeBin]]) {
  if (!fs.existsSync(p)) {
    console.error(`${what} not found: ${p}`);
    process.exit(2);
  }
}
if (spawnSync("sh", ["-c", "command -v xvfb-run"]).status !== 0) {
  console.error("xvfb-run not found (needed to keep the test window off the desktop)");
  process.exit(2);
}

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omcode-e2e-")));
const agentDir = path.join(tmp, "agent");
const work = path.join(tmp, "work");
fs.mkdirSync(path.join(tmp, ".git"));
fs.mkdirSync(agentDir);
fs.mkdirSync(path.join(work, ".vscode"), { recursive: true });

const port = await new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});

fs.writeFileSync(
  path.join(agentDir, "models.yml"),
  `providers:
  mock:
    baseUrl: http://127.0.0.1:${port}/v1
    apiKey: MOCK_KEY
    api: openai-completions
    models:
      - id: mock-1
        contextWindow: 100000
        maxTokens: 4096
        input: [text, image]
`,
);
fs.writeFileSync(
  path.join(work, ".vscode", "settings.json"),
  JSON.stringify(
    {
      "omcode.omcPath": omcBin,
      "omcode.agentDir": agentDir,
      "omcode.extraArgs": ["--model", "mock/mock-1"],
      "omcode.trace": true,
      "omcode.pairProgramming.typingSpeed": 25,
      // the mock model reads the scripted command from the whole user text, so the context goes only where a step enables it
      "omcode.editorContext": false,
      // autocomplete would add its own model requests to every step that types; its step turns it on
      "omcode.autocomplete.enabled": false,
      "omcode.autocomplete.delay": 300,
      "files.autoSave": "off",
      "workbench.startupEditor": "none",
      "security.workspace.trust.enabled": false,
    },
    null,
    2,
  ),
);

const mockProc = spawn("python3", ["-I", mock, String(port)], {
  env: { ...process.env, MOCK_LOG: path.join(tmp, "req.jsonl") },
  stdio: ["ignore", "inherit", "inherit"],
});
for (let i = 0; i < 100; i++) {
  const ok = await new Promise((resolve) => {
    const c = net.connect(port, "127.0.0.1", () => {
      c.end();
      resolve(true);
    });
    c.on("error", () => resolve(false));
  });
  if (ok) break;
  await new Promise((r) => setTimeout(r, 100));
}

const env = { ...process.env };
for (const k of ["WAYLAND_DISPLAY", "DISPLAY", "XDG_SESSION_TYPE", "VSCODE_IPC_HOOK_CLI", "VSCODE_PID", "ELECTRON_RUN_AS_NODE"]) delete env[k];
Object.assign(env, {
  MOCK_KEY: "x",
  OMC_NO_TITLE: "1",
  OMC_NO_LOCAL_DISCOVERY: "1",
  OMC_NO_UPDATE_CHECK: "1",
  TMPDIR: tmp,
  OMCODE_E2E_WORK: work,
  OMCODE_E2E_LOG: path.join(tmp, "omcode-e2e.log"),
  OMCODE_E2E_SHOTS: path.join(tmp, "shots"),
  OMCODE_E2E_REQLOG: path.join(tmp, "req.jsonl"),
});

const args = [
  "-a",
  "-s",
  "-screen 0 1600x1000x24",
  vscodeBin,
  "--ozone-platform=x11",
  "--disable-gpu",
  "--no-sandbox",
  `--extensionDevelopmentPath=${root}`,
  `--extensionTestsPath=${path.join(root, "out", "test", "e2e", "index.js")}`,
  `--user-data-dir=${path.join(tmp, "user")}`,
  `--extensions-dir=${path.join(tmp, "ext")}`,
  "--disable-extensions",
  "--disable-workspace-trust",
  "--skip-welcome",
  "--skip-release-notes",
  "--new-window",
  work,
];
const code = await new Promise((resolve) => {
  const p = spawn("xvfb-run", args, { env, stdio: "inherit" });
  const timer = setTimeout(() => {
    console.error("e2e: timed out after 600 s");
    p.kill("SIGKILL");
  }, 600_000);
  p.on("exit", (c, sig) => {
    clearTimeout(timer);
    resolve(c ?? (sig ? 1 : 0));
  });
});

mockProc.kill();
if (code !== 0 || process.env.OMCODE_E2E_KEEP) console.error(`e2e: files kept in ${tmp}`);
else fs.rmSync(tmp, { recursive: true, force: true });
process.exit(code);
