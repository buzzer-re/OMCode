import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { bucketFor, linkSession, localRootFor, newestPlan, sessionFileFor } from "../../src/omc/sessionFiles";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omcode-sf-")));
const home = path.join(base, "home");
const tmp = path.join(base, "tmpdir");
fs.mkdirSync(path.join(home, "core", "projects", "OMCode"), { recursive: true });
fs.mkdirSync(path.join(tmp, "a", "b"), { recursive: true });
after(() => fs.rmSync(base, { recursive: true, force: true }));

test("bucket under HOME, HOME itself, TMPDIR, TMPDIR itself, elsewhere", () => {
  assert.equal(bucketFor(path.join(home, "core", "projects", "OMCode"), home, tmp), "-core-projects-OMCode");
  assert.equal(bucketFor(home, home, tmp), "-");
  assert.equal(bucketFor(path.join(tmp, "a", "b"), home, tmp), "-tmp-a-b");
  assert.equal(bucketFor(tmp, home, tmp), "-tmp");
  if (process.platform === "win32") assert.equal(bucketFor("Q:\\no\\such", home, tmp), "--Q--no-such--");
  else assert.equal(bucketFor("/opt/x", home, tmp), "--opt-x--");
});

test("bucket resolves symlinks before deciding", () => {
  const link = path.join(base, "link-to-project");
  fs.symlinkSync(path.join(home, "core", "projects", "OMCode"), link);
  assert.equal(bucketFor(link, home, tmp), "-core-projects-OMCode");
});

test("links another folder's session, and leaves a session of this folder alone", () => {
  const env = { OMC_CODING_AGENT_DIR: path.join(base, "agent-links"), TMPDIR: tmp };
  const folder = path.join(tmp, "a", "b");
  const dir = path.join(env.OMC_CODING_AGENT_DIR, "sessions", "-tmp-a-b");
  linkSession("/s/x_1.jsonl", "1", "/other", folder, env);
  const { linkedAt, ...link } = JSON.parse(fs.readFileSync(path.join(dir, "1.link.json"), "utf8"));
  assert.deepEqual(link, { type: "omc-session-link", version: 1, id: "1", target: "/s/x_1.jsonl", fromCwd: "/other" });
  assert.ok(Date.parse(linkedAt));
  linkSession(path.join(dir, "x_2.jsonl"), "2", folder, folder, env);
  assert.deepEqual(fs.readdirSync(dir), ["1.link.json"]);
});

test("finds a session file by id, its local root and newest plan", () => {
  const agent = path.join(base, "agent");
  const bucketDir = path.join(agent, "sessions", "--elsewhere--");
  fs.mkdirSync(bucketDir, { recursive: true });
  const file = path.join(bucketDir, "2026-11-29T10-15-30-123Z_0193abc.jsonl");
  fs.writeFileSync(file, "");
  const env = { OMC_CODING_AGENT_DIR: agent, TMPDIR: tmp };
  assert.equal(sessionFileFor("0193abc", "/nowhere", env), file);
  assert.equal(sessionFileFor("missing", "/nowhere", env), undefined);
  const local = localRootFor(file);
  assert.equal(local, path.join(bucketDir, "2026-11-29T10-15-30-123Z_0193abc", "local"));
  fs.mkdirSync(local, { recursive: true });
  fs.writeFileSync(path.join(local, "old-plan.md"), "a");
  fs.writeFileSync(path.join(local, "notes.md"), "b");
  const later = path.join(local, "new-plan.md");
  fs.writeFileSync(later, "c");
  fs.utimesSync(path.join(local, "old-plan.md"), new Date(1000), new Date(1000));
  assert.equal(newestPlan(local), later);
});
