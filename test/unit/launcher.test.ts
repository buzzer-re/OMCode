import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { omcInstallPath, resolveOmc } from "../../src/omc/launcher";

test("omc: a setting wins, then PATH, then where the installers put it (VS Code started without the shell's PATH)", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "omcode-home-"));
  const exe = process.platform === "win32" ? "omc.exe" : "omc";
  const bin = path.join(home, "bin");
  const old = { ...process.env };
  process.env.PATH = bin;
  process.env.LOCALAPPDATA = path.join(home, "Local");
  const local = omcInstallPath(home);
  fs.mkdirSync(bin);
  fs.mkdirSync(path.dirname(local), { recursive: true });
  try {
    assert.equal(resolveOmc("omc", home), "omc", "nowhere: the bare name, so the error names it");
    fs.writeFileSync(local, "", { mode: 0o755 });
    assert.equal(resolveOmc("omc", home), local);
    assert.equal(resolveOmc("/opt/omc", home), "/opt/omc");
    fs.writeFileSync(path.join(bin, exe), "", { mode: 0o755 });
    assert.equal(resolveOmc("omc", home), "omc");
  } finally {
    process.env.PATH = old.PATH;
    if (old.LOCALAPPDATA === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = old.LOCALAPPDATA;
    fs.rmSync(home, { recursive: true });
  }
});
