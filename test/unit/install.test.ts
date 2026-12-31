// What installOmc refuses. That it installs the real archives is scripts/ci.sh plugin-omc, on every system CI runs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import { installOmc, omcAsset } from "../../src/omc/install";

test("omc's archive for each machine", () => {
  const target = (...a: [string, string, string?]) => omcAsset(a[0], a[1], a[2] ?? "")?.file.replace(/^omc-[\d.]+-/, "");
  assert.equal(target("darwin", "arm64"), "macos-arm64.tar.gz");
  assert.equal(target("darwin", "x64", "Apple M3"), "macos-arm64.tar.gz", "an Intel VS Code on Apple silicon");
  assert.equal(target("darwin", "x64", "Intel(R) Core(TM) i7"), undefined);
  assert.equal(target("linux", "x64"), "linux-x86_64.tar.gz");
  assert.equal(target("linux", "arm"), undefined);
  assert.equal(target("win32", "arm64"), "windows-x86_64.zip");
});

test("a wrong hash, a missing release, or an archive without a working omc leaves nothing behind", async () => {
  const archive = zlib.gzipSync(Buffer.alloc(1024));
  const server = http.createServer((req, res) => (req.url!.endsWith("/omc-t.tar.gz") ? res.end(archive) : res.writeHead(404).end()));
  await once(server.listen(0, "127.0.0.1"), "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omcode-in-"));
  const install = (file: string, sha256: string, from = url) => installOmc(undefined, path.join(dir, "bin", "omc"), { file, sha256 }, from);
  try {
    await assert.rejects(install("omc-t.tar.gz", "0".repeat(64)), /does not match its pinned sha256/);
    await assert.rejects(install("omc-none.tar.gz", ""), /HTTP 404/);
    await assert.rejects(install("omc-t.tar.gz", createHash("sha256").update(archive).digest("hex")), /no omc-t\/omc in the archive/);
    server.close();
    await assert.rejects(install("omc-t.tar.gz", "", "http://127.0.0.1:1"), /127\.0\.0\.1:1/, "offline: says what could not be reached");
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true });
  }
});
