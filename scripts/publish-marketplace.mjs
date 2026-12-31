// Publishes a VSIX to the VS Code Marketplace from GitHub Actions, without vsce and without a stored token.
//
//   node scripts/publish-marketplace.mjs dist/omcode-<version>.vsix
//
// These are the requests `vsce publish --oidc --packagePath` makes (microsoft/vscode-vsce src/oidc.ts, src/publish.ts;
// microsoft/azure-devops-node-api api/GalleryApi.ts):
//   1. GitHub signs an OIDC token that says which repository and workflow is running (`permissions: id-token: write`)
//   2. the Marketplace checks it against the publisher's Trusted Publishing policy and answers with a credential that
//      lasts 15 minutes
//   3. the VSIX is uploaded: POST for a new extension, PUT for a new version
// A version that is already there is left alone, so a failed release job can be run again.
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { publisher, name, version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const gallery = `${process.env.MARKETPLACE_URL ?? "https://marketplace.visualstudio.com"}/_apis/gallery`;
const RETRY_MS = (process.env.MARKETPLACE_RETRY_MS ?? "5000,10000,20000").split(",").map(Number);
const TRANSIENT = new Set([408, 429, 502, 503, 504]);

const die = (msg) => {
  console.error(`publish-marketplace: ${msg}`);
  process.exit(1);
};

class HttpError extends Error {
  constructor(what, status, body) {
    let detail = body.slice(0, 500);
    try {
      detail = JSON.parse(body).message ?? detail;
    } catch {
      // not JSON: the text itself
    }
    super(`${what}: HTTP ${status} ${detail}`);
    this.status = status;
  }
}

/** The JSON answer of a 2xx response. An unauthorized gallery call answers with a redirect to a login page. */
async function request(what, url, init) {
  const r = await fetch(url, { ...init, redirect: "manual" });
  const body = await r.text();
  if (!r.ok) throw new HttpError(what, r.status, r.status === 302 ? "the credential was not accepted" : body);
  return JSON.parse(body);
}

async function credential() {
  const { ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: token } = process.env;
  if (!url || !token) die("no OIDC token to ask for: run it in GitHub Actions, in a job with `permissions: id-token: write`");
  const tokenUrl = new URL(url);
  tokenUrl.searchParams.set("audience", "marketplace.visualstudio.com");
  const oidc = await request("GitHub OIDC token", tokenUrl, { headers: { Accept: "application/json", Authorization: `Bearer ${token}` } });
  const r = await request("Marketplace token exchange", `${gallery}/token?api-version=7.2-preview.1`, {
    method: "POST",
    headers: { Accept: "application/json", Authorization: `FederatedToken ${oidc.value}`, "Content-Type": "application/json" },
    body: JSON.stringify({ publisherName: publisher }),
  });
  if (!r.credential) die("the Marketplace token exchange returned no credential");
  return r.credential;
}

const file = process.argv[2];
if (!file) die("usage: publish-marketplace.mjs <file.vsix>");
if (path.basename(file) !== `${name}-${version}.vsix`) die(`${file} is not ${name}-${version}.vsix`);
const vsix = fs.readFileSync(file);

const token = await credential().catch((e) => die(e.message));
const headers = {
  Accept: "application/json;api-version=7.2-preview.2",
  Authorization: `Basic ${Buffer.from(`OAuth:${token}`).toString("base64")}`,
};
const extension = `${gallery}/publishers/${publisher}/extensions/${name}`;

/** One try: looks first, so a retry after an upload that did arrive finds it. Returns whether it uploaded. */
async function publish() {
  // flags=1: include the versions
  const published = await request("Looking up the extension", `${extension}?flags=1`, { headers }).catch((e) => {
    if (e.status === 404) return undefined;
    throw e;
  });
  if (published?.versions?.some((v) => v.version === version)) return false;
  await request("Upload", published ? extension : `${gallery}/extensions`, {
    method: published ? "PUT" : "POST",
    headers: { ...headers, "Content-Type": "application/octet-stream" },
    body: vsix,
  });
  return true;
}

for (let attempt = 0; ; attempt++) {
  try {
    const uploaded = await publish();
    console.log(`${publisher}.${name} ${version}: ${uploaded ? "published" : "already published"}`);
    console.log(`https://marketplace.visualstudio.com/items?itemName=${publisher}.${name}`);
    break;
  } catch (e) {
    // fetch reports a dropped connection as a TypeError
    if (attempt === RETRY_MS.length || !(e instanceof TypeError || TRANSIENT.has(e.status))) die(e.message);
    console.warn(`${e.message}; trying again in ${RETRY_MS[attempt] / 1000} s`);
    await sleep(RETRY_MS[attempt]);
  }
}
