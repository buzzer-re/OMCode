// Supply-chain gate: the lockfile may contain only these packages, at these exact versions and integrities.
// Runs before every compile. Exits 1 with one line per problem.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const PINS = {
  "node_modules/typescript": {
    version: "5.9.3",
    integrity: "sha512-jl1vZzPDinLr9eUt3J/t7V6FgNEw9QjvBPdysz9KfQDD41fQrC2Y4vKQdiaUpFT4bXlb1RHhLpp8wtm6M5TgSw==",
  },
  "node_modules/@types/vscode": {
    version: "1.105.0",
    integrity: "sha512-Lotk3CTFlGZN8ray4VxJE7axIyLZZETQJVWi/lYoUVQuqfRxlQhVOfoejsD2V3dVXPSbS15ov5ZyowMAzgUqcw==",
  },
  "node_modules/@types/node": {
    version: "22.20.5",
    integrity: "sha512-U2+DNr+wSjpsTS/wZGYHq7GcwfuSmKiKvoPvK22zwTlRhU91yOniN4qRR5KhIjvif7ysw/dz/hKmfDH0Ris4aA==",
  },
  "node_modules/undici-types": {
    version: "6.21.0",
    integrity: "sha512-iwDZqg0QAGrg9Rav5H4n0M64c3mkR59cJ6wQp+7C4nI0gsmExaedaYLNO44eT4AtBBwjbTiGPMlt2Md0T9H9JQ==",
  },
};

const problems = [];
const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {
    problems.push(`${path.relative(root, p)}: ${e.message}`);
    return undefined;
  }
};

const pkg = readJson(path.join(root, "package.json"));
if (pkg) {
  for (const key of ["dependencies", "optionalDependencies", "peerDependencies", "bundleDependencies", "bundledDependencies"]) {
    if (pkg[key] !== undefined) problems.push(`package.json: "${key}" is not allowed`);
  }
  const dev = pkg.devDependencies ?? {};
  for (const [name, version] of Object.entries(dev)) {
    if (!/^\d+\.\d+\.\d+$/.test(version)) problems.push(`package.json: devDependency ${name} must be an exact version, got "${version}"`);
    const pin = PINS[`node_modules/${name}`];
    if (!pin) problems.push(`package.json: devDependency ${name} is not in the pinned allowlist`);
    else if (pin.version !== version) problems.push(`package.json: devDependency ${name} is ${version}, pinned ${pin.version}`);
  }
}

const lock = readJson(path.join(root, "package-lock.json"));
if (lock) {
  if (lock.lockfileVersion !== 3) problems.push(`package-lock.json: lockfileVersion must be 3, got ${lock.lockfileVersion}`);
  const packages = lock.packages ?? {};
  for (const key of Object.keys(packages)) {
    if (key === "") continue;
    if (!PINS[key]) problems.push(`package-lock.json: unexpected package ${key}`);
  }
  for (const [key, pin] of Object.entries(PINS)) {
    const entry = packages[key];
    if (!entry) {
      problems.push(`package-lock.json: missing ${key}`);
      continue;
    }
    if (entry.version !== pin.version) problems.push(`package-lock.json: ${key} version ${entry.version}, pinned ${pin.version}`);
    if (entry.integrity !== pin.integrity) problems.push(`package-lock.json: ${key} integrity does not match the pin`);
    if (typeof entry.resolved !== "string" || !entry.resolved.startsWith("https://registry.npmjs.org/"))
      problems.push(`package-lock.json: ${key} resolved from ${entry.resolved}, expected https://registry.npmjs.org/`);
    if (entry.dev !== true) problems.push(`package-lock.json: ${key} must be dev-only`);
    if (entry.hasInstallScript) problems.push(`package-lock.json: ${key} has an install script`);
  }
}

const nm = path.join(root, "node_modules");
if (fs.existsSync(nm)) {
  for (const [key, pin] of Object.entries(PINS)) {
    const p = path.join(root, key, "package.json");
    if (!fs.existsSync(p)) {
      problems.push(`${key}: not installed (run npm ci --ignore-scripts)`);
      continue;
    }
    const installed = readJson(p);
    if (installed && installed.version !== pin.version) problems.push(`${key}: installed ${installed.version}, pinned ${pin.version}`);
  }
  // nothing else may be installed
  const allowed = new Set(Object.keys(PINS).map((k) => k.slice("node_modules/".length)));
  for (const name of fs.readdirSync(nm)) {
    if (name.startsWith(".")) continue;
    if (name.startsWith("@")) {
      for (const sub of fs.readdirSync(path.join(nm, name))) {
        if (!allowed.has(`${name}/${sub}`)) problems.push(`node_modules/${name}/${sub}: not in the pinned allowlist`);
      }
    } else if (!allowed.has(name)) problems.push(`node_modules/${name}: not in the pinned allowlist`);
  }
}

if (problems.length) {
  for (const p of problems) console.error(p);
  process.exit(1);
}
