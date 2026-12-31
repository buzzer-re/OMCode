// scripts/publish-marketplace.mjs against a stand-in for GitHub's OIDC endpoint and the Marketplace gallery.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const root = path.join(__dirname, "..", "..", "..");
const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { version: string };

interface Gallery {
  /** versions the gallery has; undefined: the extension does not exist */
  versions?: string[];
  /** statuses the next uploads answer with; "lost" stores the upload and then answers 503 */
  uploads?: (number | "lost")[];
  rejectPolicy?: boolean;
}

async function publish(g: Gallery): Promise<{ code: number; out: string; calls: string[]; body?: string }> {
  const calls: string[] = [];
  let body: string | undefined;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", (): unknown => {
      const url = new URL(req.url!, "http://x");
      const reply = (status: number, json: object) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(json));
      const auth = req.headers.authorization;
      if (url.pathname === "/oidc") {
        assert.equal(auth, "Bearer request-token");
        return reply(200, { value: `jwt-for-${url.searchParams.get("audience")}` });
      }
      if (url.pathname === "/_apis/gallery/token") {
        assert.equal(auth, "FederatedToken jwt-for-marketplace.visualstudio.com");
        assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), { publisherName: "buzzer-re" });
        return g.rejectPolicy ? reply(403, { message: "no matching policy" }) : reply(200, { credential: "cred" });
      }
      calls.push(`${req.method} ${url.pathname}`);
      if (auth !== `Basic ${Buffer.from("OAuth:cred").toString("base64")}`) return res.writeHead(302, { Location: "/signin" }).end();
      if (req.method === "GET") return g.versions ? reply(200, { versions: g.versions.map((v) => ({ version: v })) }) : reply(404, { message: "not found" });
      const status = g.uploads?.shift() ?? 200;
      if (status === 200 || status === "lost") {
        g.versions = [...(g.versions ?? []), version];
        body = Buffer.concat(chunks).toString();
      }
      return reply(status === "lost" ? 503 : status, { message: "answer" });
    });
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omcode-pub-"));
  const vsix = path.join(dir, `omcode-${version}.vsix`);
  fs.writeFileSync(vsix, "vsix bytes");
  const p = spawn(process.execPath, [path.join(root, "scripts", "publish-marketplace.mjs"), vsix], {
    env: { ...process.env, MARKETPLACE_URL: base, MARKETPLACE_RETRY_MS: "1,1", ACTIONS_ID_TOKEN_REQUEST_URL: `${base}/oidc?v=1`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token" },
  });
  let out = "";
  p.stdout.on("data", (c) => (out += c));
  p.stderr.on("data", (c) => (out += c));
  const [code] = (await once(p, "close")) as [number];
  server.close();
  fs.rmSync(dir, { recursive: true });
  return { code, out, calls, body };
}

const EXT = "/_apis/gallery/publishers/buzzer-re/extensions/omcode";

test("marketplace: the first release creates the extension, the next one updates it", async () => {
  const first = await publish({});
  assert.equal(first.code, 0, first.out);
  assert.deepEqual(first.calls, [`GET ${EXT}`, "POST /_apis/gallery/extensions"]);
  assert.equal(first.body, "vsix bytes");
  const next = await publish({ versions: ["0.0.1"] });
  assert.equal(next.code, 0, next.out);
  assert.deepEqual(next.calls, [`GET ${EXT}`, `PUT ${EXT}`]);
});

test("marketplace: a version that is there, or whose upload arrived despite an error, is not uploaded again", async () => {
  const again = await publish({ versions: [version] });
  assert.equal(again.code, 0, again.out);
  assert.deepEqual(again.calls, [`GET ${EXT}`]);
  const lost = await publish({ uploads: ["lost"] });
  assert.equal(lost.code, 0, lost.out);
  assert.deepEqual(lost.calls, [`GET ${EXT}`, "POST /_apis/gallery/extensions", `GET ${EXT}`]);
});

test("marketplace: transient errors are retried a few times, a refusal fails at once with its message", async () => {
  const down = await publish({ uploads: [503, 503, 503] });
  assert.equal(down.code, 1);
  assert.equal(down.calls.filter((c) => c.startsWith("POST")).length, 3);
  const refused = await publish({ uploads: [400] });
  assert.equal(refused.code, 1);
  assert.equal(refused.calls.length, 2);
  assert.match(refused.out, /HTTP 400 answer/);
  const policy = await publish({ rejectPolicy: true });
  assert.equal(policy.code, 1);
  assert.equal(policy.out, "publish-marketplace: Marketplace token exchange: HTTP 403 no matching policy\n", "the reason, no stack and no token");
});
