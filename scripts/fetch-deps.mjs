// Installs the pinned dev dependencies without a package manager: downloads each tarball from
// registry.npmjs.org, checks it against the pinned sha512 integrity, and unpacks it into node_modules/.
// Nothing is executed from the packages. Also (re)writes package-lock.json so `npm ci --ignore-scripts`
// reproduces the same tree where npm exists.
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const PKGS = [
  {
    name: "typescript",
    version: "5.9.3",
    integrity: "sha512-jl1vZzPDinLr9eUt3J/t7V6FgNEw9QjvBPdysz9KfQDD41fQrC2Y4vKQdiaUpFT4bXlb1RHhLpp8wtm6M5TgSw==",
    license: "Apache-2.0",
    bin: { tsc: "bin/tsc", tsserver: "bin/tsserver" },
    engines: { node: ">=14.17" },
  },
  {
    name: "@types/vscode",
    version: "1.105.0",
    integrity: "sha512-Lotk3CTFlGZN8ray4VxJE7axIyLZZETQJVWi/lYoUVQuqfRxlQhVOfoejsD2V3dVXPSbS15ov5ZyowMAzgUqcw==",
    license: "MIT",
  },
  {
    name: "@types/node",
    version: "22.20.5",
    integrity: "sha512-U2+DNr+wSjpsTS/wZGYHq7GcwfuSmKiKvoPvK22zwTlRhU91yOniN4qRR5KhIjvif7ysw/dz/hKmfDH0Ris4aA==",
    license: "MIT",
    dependencies: { "undici-types": "~6.21.0" },
  },
  {
    name: "undici-types",
    version: "6.21.0",
    integrity: "sha512-iwDZqg0QAGrg9Rav5H4n0M64c3mkR59cJ6wQp+7C4nI0gsmExaedaYLNO44eT4AtBBwjbTiGPMlt2Md0T9H9JQ==",
    license: "MIT",
  },
];

const tarballUrl = (p) => `https://registry.npmjs.org/${p.name}/-/${p.name.split("/").pop()}-${p.version}.tgz`;

function get(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.hostname !== "registry.npmjs.org") {
      reject(new Error(`refusing to fetch ${url}`));
      return;
    }
    https
      .get(u, (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 3) {
          res.resume();
          resolve(get(new URL(res.headers.location, u).toString(), redirects + 1));
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`${url}: HTTP ${res.statusCode}`));
          return;
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve(Buffer.concat(chunks)));
        res.on("error", reject);
      })
      .on("error", reject);
  });
}

function checkIntegrity(buf, integrity) {
  const [algo, expected] = integrity.split("-", 2);
  if (algo !== "sha512") throw new Error(`unsupported integrity ${algo}`);
  const actual = crypto.createHash("sha512").update(buf).digest("base64");
  if (actual !== expected) throw new Error(`integrity mismatch: expected ${expected}, got ${actual}`);
}

const cstr = (b) => {
  const z = b.indexOf(0);
  return b.subarray(0, z < 0 ? b.length : z).toString("utf8");
};

// Minimal ustar/pax reader: regular files and directories only, every path confined to dest.
function untar(tar, dest) {
  let off = 0;
  let paxPath;
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const size = parseInt(cstr(h.subarray(124, 136)).trim() || "0", 8);
    const type = String.fromCharCode(h[156] || 48);
    const prefix = cstr(h.subarray(345, 500));
    let name = cstr(h.subarray(0, 100));
    if (prefix) name = `${prefix}/${name}`;
    const body = tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString("utf8"));
      paxPath = m ? m[1] : undefined;
      continue;
    }
    if (type === "g") continue;
    if (paxPath) {
      name = paxPath;
      paxPath = undefined;
    }
    // npm tarballs put everything under one top-level directory (usually "package/")
    const rel = name.split("/").slice(1).join("/");
    if (!rel) continue;
    const target = path.resolve(dest, rel);
    if (!target.startsWith(dest + path.sep)) throw new Error(`unsafe path in tarball: ${name}`);
    if (type === "5") fs.mkdirSync(target, { recursive: true });
    else if (type === "0") {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, body, { mode: 0o644 });
    } else throw new Error(`unsupported tar entry type "${type}" for ${name}`);
  }
}

const nm = path.join(root, "node_modules");
fs.mkdirSync(nm, { recursive: true });
for (const p of PKGS) {
  const dest = path.join(nm, p.name);
  const installed = path.join(dest, "package.json");
  if (fs.existsSync(installed) && JSON.parse(fs.readFileSync(installed, "utf8")).version === p.version) continue;
  const url = tarballUrl(p);
  process.stdout.write(`fetch ${p.name}@${p.version}\n`);
  const tgz = await get(url);
  checkIntegrity(tgz, p.integrity);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  untar(zlib.gunzipSync(tgz), dest);
}

// node_modules/.bin/tsc for convenience (the build calls node_modules/typescript/bin/tsc directly)
const bin = path.join(nm, ".bin");
fs.mkdirSync(bin, { recursive: true });
for (const [cmd, rel] of Object.entries(PKGS[0].bin)) {
  const link = path.join(bin, cmd);
  fs.rmSync(link, { force: true });
  fs.symlinkSync(path.join("..", "typescript", rel), link);
  fs.chmodSync(path.join(nm, "typescript", rel), 0o755);
}

const pkgJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const lock = {
  name: pkgJson.name,
  version: pkgJson.version,
  lockfileVersion: 3,
  requires: true,
  packages: {
    "": {
      name: pkgJson.name,
      version: pkgJson.version,
      license: pkgJson.license,
      devDependencies: pkgJson.devDependencies,
      engines: pkgJson.engines,
    },
  },
};
for (const p of PKGS) {
  const e = { version: p.version, resolved: tarballUrl(p), integrity: p.integrity, dev: true, license: p.license };
  if (p.dependencies) e.dependencies = p.dependencies;
  if (p.bin) e.bin = p.bin;
  if (p.engines) e.engines = p.engines;
  lock.packages[`node_modules/${p.name}`] = e;
}
fs.writeFileSync(path.join(root, "package-lock.json"), JSON.stringify(lock, null, 2) + "\n");
