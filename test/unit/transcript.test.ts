import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { exportTranscript, importTranscript, pathRewriter, splitArgs } from "../../src/omc/transcript";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omcode-tr-")));
after(() => fs.rmSync(base, { recursive: true, force: true }));

const machine = (name: string) => {
  const home = path.join(base, name);
  const cwd = path.join(home, "proj");
  fs.mkdirSync(cwd, { recursive: true });
  return { home, cwd, env: { HOME: home, OMC_CODING_AGENT_DIR: path.join(home, "agent"), TMPDIR: path.join(base, "none") } };
};
const jsonl = (file: string) => fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const write = (file: string, records: object[]) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return file;
};
/** the session file importTranscript wrote */
const imported = (env: { OMC_CODING_AGENT_DIR: string }, id: string) => {
  const sessions = path.join(env.OMC_CODING_AGENT_DIR, "sessions");
  const hit = fs.readdirSync(sessions, { recursive: true, encoding: "utf8" }).find((f) => f.endsWith(`_${id}.jsonl`));
  assert.ok(hit);
  return path.join(sessions, hit);
};

test("folders are rewritten as whole path prefixes, the longest first", () => {
  const r = pathRewriter([["/home/a", "/Users/b"], ["/home/a/proj", "/work"], ["/", "/never"], ["C:\\src", "/src"]]);
  assert.equal(r("see /home/a/proj/x.c, /home/a/other and /home/a."), "see /work/x.c, /Users/b/other and /Users/b.");
  for (const other of ["/home/ab", "/home/a.txt", "/x/home/a", "/home/a-b", "/home/aé"]) assert.equal(r(other), other);
  assert.equal(r("C:\\src\\a C:/src/a"), "/src\\a /src/a");
  assert.equal(pathRewriter([["/a", "$&$1"]])("/a/b"), "$&$1/b", "the new folder is taken literally");
});

test("a session travels whole: images, artifacts, title; folders follow, signed payloads do not change", () => {
  const a = machine("alice");
  const b = machine("bob");
  const image = crypto.randomBytes(2000);
  const hash = crypto.createHash("sha256").update(image).digest("hex");
  const blobs = path.join(a.env.OMC_CODING_AGENT_DIR, "blobs");
  fs.mkdirSync(blobs, { recursive: true });
  fs.writeFileSync(path.join(blobs, hash), image);
  const session = path.join(a.env.OMC_CODING_AGENT_DIR, "sessions", "-proj", "2026_old.jsonl");
  const note = `${a.cwd}/notes.md`;
  write(session, [
    { type: "title", v: 1, title: "My title", source: "user", pad: "  " },
    { type: "session", version: 3, id: "old", timestamp: "t", cwd: a.cwd, parentSession: "p", additionalDirectories: [`${a.home}/gone`] },
    { type: "message", id: "1", parentId: null, message: { role: "user", content: [{ type: "text", text: `read ${note}` }, { type: "image", mimeType: "image/png", data: `blob:sha256:${hash}` }] } },
    { type: "message", id: "2", parentId: "1", message: { role: "assistant", content: [{ type: "thinking", thinking: note, thinkingSignature: "s" }, { type: "toolCall", id: a.cwd, arguments: { path: note } }] } },
    { type: "compaction", id: "3", payload: { content: note, signature: "s" }, encrypted_content: note },
  ]);
  const artifacts = session.replace(/\.jsonl$/, "");
  fs.mkdirSync(path.join(artifacts, "local"), { recursive: true });
  fs.writeFileSync(path.join(artifacts, "local", "plan.md"), `# in ${a.cwd}\n`);
  fs.writeFileSync(path.join(artifacts, "0.bin"), Buffer.from([0, 255, 1]));
  if (process.platform !== "win32") fs.symlinkSync("/etc/passwd", path.join(artifacts, "link"));

  const out = path.join(base, "t.jsonl");
  assert.deepEqual(exportTranscript(session, out, "19.9.0", a.env), { entries: 3, files: 2, droppedDirs: 0 });
  assert.equal(jsonl(out)[1].title, "My title");
  assert.equal(jsonl(out)[2].message.content[1].data, image.toString("base64"));

  const r = importTranscript(out, b.cwd, [], b.env);
  assert.deepEqual([r.entries, r.files, r.droppedDirs], [3, 2, 1]);
  const file = imported(b.env, r.sessionId);
  const [header, user, assistant, compaction] = jsonl(file);
  assert.deepEqual([header.id, header.cwd, header.title, header.parentSession, header.additionalDirectories], [r.sessionId, b.cwd, "My title", undefined, undefined]);
  assert.equal(user.message.content[0].text, `read ${b.cwd}/notes.md`);
  assert.equal(assistant.message.content[0].thinking, note);
  assert.deepEqual([assistant.message.content[1].id, assistant.message.content[1].arguments.path], [a.cwd, `${b.cwd}/notes.md`]);
  assert.deepEqual([compaction.payload.content, compaction.encrypted_content], [note, note]);
  const carried = file.replace(/\.jsonl$/, "");
  assert.equal(fs.readFileSync(path.join(carried, "local", "plan.md"), "utf8"), `# in ${b.cwd}\n`);
  assert.deepEqual([...fs.readFileSync(path.join(carried, "0.bin"))], [0, 255, 1]);
});

test("a transcript that is not one, or whose files would leave the session, imports nothing", () => {
  const c = machine("carol");
  const meta = { type: "omc-transcript", version: 1, home: "/h", cwd: "/h/p" };
  const head = [meta, { type: "session", id: "x", cwd: "/h/p" }];
  const entry = { type: "message", id: "1", message: { role: "user", content: "hi" } };
  const refused = (records: object[], why: RegExp, maps: string[] = []) => assert.throws(() => importTranscript(write(path.join(base, "bad.jsonl"), records), c.cwd, maps, c.env), why);
  refused([head[1], entry], /not an omc transcript/);
  refused([{ ...meta, version: 2 }, head[1], entry], /needs a newer OMCode/);
  refused([meta, entry], /no session header/);
  refused(head, /holds no conversation/);
  refused([...head, entry], /OLD=NEW/, ["/h"]);
  for (const p of ["../x", "artifacts/../../x", "artifacts/a/../../../x", "local/", "artifacts//x", "artifacts/C:/x", "artifacts/..\\x", "/etc/x"])
    refused([...head, entry, { type: "omc-transcript-file", path: p, encoding: "utf8", data: "x" }], /invalid file record/);
  assert.equal(fs.existsSync(path.join(c.env.OMC_CODING_AGENT_DIR, "sessions")), false);
});

test("arguments split like omc's: quotes around one or after =", () => {
  assert.deepEqual(splitArgs(`"/a b/t.jsonl" --map "/old dir=/new" --map='/x y=/z' don't`), ["/a b/t.jsonl", "--map", "/old dir=/new", "--map=/x y=/z", "don't"]);
  assert.deepEqual(splitArgs("  "), []);
});
