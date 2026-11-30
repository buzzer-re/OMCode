// Hub: models, usage and providers for the chat's Hub panel, read from omc's own CLI (never its config files, except
// auth.json's non-secret fields) so what is shown is exactly what omc sees.
//   models    `omc models --json`                  (only providers with credentials)
//   roles     `omc config get|list modelRoles --json`, `omc config set modelRoles <json>`
//   usage     `omc usage --json` (5-minute shared cache; `usage invalidate` forces a fetch)
//   providers RPC `get_login_providers` (the only machine-readable login list), auth.json for signed-in accounts
//   login     `omc login <id>` in a terminal (browser / paste code / API key prompts), `omc logout <id>`
import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { HubCredential, HubData, HubLimit, HubModel, HubProvider, HubUsageReport } from "./shared/protocol";

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export interface OmcRunner {
  omcPath: string;
  env: NodeJS.ProcessEnv;
  cwd?: string;
}

export function runOmc(r: OmcRunner, args: string[], timeoutMs = 30_000): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  execFile(r.omcPath, args, { env: r.env, cwd: r.cwd, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (err) reject(new Error((stderr || err.message).trim().split("\n").slice(-3).join("\n")));
    else resolve(stdout);
  });
  return promise;
}

// ───────────────────────── models ─────────────────────────

export function parseModels(stdout: string): HubModel[] {
  const doc: unknown = JSON.parse(stdout);
  const out: HubModel[] = [];
  for (const m of arr(isObj(doc) ? doc.models : undefined)) {
    if (!isObj(m) || (m.kind !== undefined && m.kind !== "chat")) continue;
    const selector = str(m.selector) ?? `${str(m.provider)}/${str(m.id)}`;
    const cost = isObj(m.cost) ? { input: num(m.cost.input) ?? 0, output: num(m.cost.output) ?? 0 } : undefined;
    out.push({
      selector,
      provider: str(m.provider) ?? selector.split("/")[0],
      name: str(m.name) ?? str(m.id) ?? selector,
      contextWindow: num(m.contextWindow) ?? null,
      maxTokens: num(m.maxTokens) ?? null,
      reasoning: m.reasoning === true,
      thinking: Array.isArray(m.thinking) ? m.thinking.filter((t): t is string => typeof t === "string") : null,
      image: arr(m.input).includes("image"),
      cost: cost && (cost.input > 0 || cost.output > 0) ? cost : undefined,
    });
  }
  return out;
}

/** Effective `modelRoles` (role → "provider/id[:level]"); arrays keep their first entry. */
export function parseRoles(stdout: string): Record<string, string> {
  const doc: unknown = JSON.parse(stdout);
  const value = isObj(doc) ? doc.value : undefined;
  const out: Record<string, string> = {};
  if (!isObj(value)) return out;
  for (const [role, v] of Object.entries(value)) {
    const s = typeof v === "string" ? v : str(arr(v)[0]);
    if (s) out[role] = s;
  }
  return out;
}

// ───────────────────────── usage ─────────────────────────

function fraction(a: Json): number | undefined {
  const used = num(a.used);
  const limit = num(a.limit);
  const f = num(a.usedFraction) ?? (used !== undefined && limit ? used / limit : undefined) ?? (a.unit === "percent" && used !== undefined ? used / 100 : undefined);
  const rem = num(a.remainingFraction);
  const v = f ?? (rem !== undefined ? 1 - rem : undefined);
  return v === undefined ? undefined : Math.max(0, Math.min(1, v));
}

function amountText(a: Json): string | undefined {
  const unit = str(a.unit);
  const used = num(a.used);
  const limit = num(a.limit);
  if (unit === "percent" || used === undefined) return undefined;
  const fmt = (n: number): string => (unit === "usd" ? `$${n.toFixed(2)}` : n >= 10_000 ? `${Math.round(n / 1000)}k` : String(Math.round(n * 100) / 100));
  return limit !== undefined ? `${fmt(used)} / ${fmt(limit)}${unit && unit !== "usd" ? ` ${unit}` : ""}` : `${fmt(used)}${unit && unit !== "usd" ? ` ${unit}` : ""}`;
}

export function parseUsage(stdout: string): Extract<HubData, { part: "usage"; reports: HubUsageReport[] }> {
  const doc: unknown = JSON.parse(stdout);
  const d = isObj(doc) ? doc : {};
  const reports: HubUsageReport[] = [];
  for (const r of arr(d.reports)) {
    if (!isObj(r)) continue;
    const meta = isObj(r.metadata) ? r.metadata : {};
    const limits: HubLimit[] = [];
    for (const l of arr(r.limits)) {
      if (!isObj(l)) continue;
      const w = isObj(l.window) ? l.window : {};
      const a = isObj(l.amount) ? l.amount : {};
      const status = str(l.status);
      limits.push({
        label: str(l.label) ?? str(l.id) ?? "limit",
        window: str(w.label),
        resetsAt: num(w.resetsAt),
        used: fraction(a),
        amount: amountText(a),
        status: status === "ok" || status === "warning" || status === "exhausted" ? status : undefined,
      });
    }
    reports.push({
      provider: str(r.provider) ?? "?",
      account: str(meta.email) ?? str(meta.orgName) ?? str(meta.account),
      plan: str(meta.subscriptionPlan) ?? str(meta.planType) ?? str(meta.plan),
      fetchedAt: num(r.fetchedAt) ?? Date.now(),
      limits,
      notes: [...arr(r.notes), ...arr(meta.notes)].filter((n): n is string => typeof n === "string"),
    });
  }
  const unreported = arr(d.accountsWithoutUsage)
    .filter(isObj)
    .map((a) => ({ provider: str(a.provider) ?? "?", type: str(a.type) ?? "", account: str(a.email) ?? str(a.orgName) }));
  return { part: "usage", reports, unreported, generatedAt: num(d.generatedAt) ?? Date.now() };
}

// ───────────────────────── providers ─────────────────────────

/** Signed-in accounts from auth.json: only ids and non-secret fields ever leave this function. */
export function readCredentials(agentDir: string): HubCredential[] {
  let doc: unknown;
  try {
    doc = JSON.parse(fs.readFileSync(path.join(agentDir, "auth.json"), "utf8"));
  } catch {
    return [];
  }
  if (!isObj(doc)) return [];
  const out: HubCredential[] = [];
  for (const [id, c] of Object.entries(doc)) {
    if (!isObj(c)) continue;
    out.push({ id, type: str(c.type) ?? "unknown", email: str(c.email) ?? str(c.orgName), expires: num(c.expires) });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** `get_login_providers` over a throwaway `omc --mode rpc` (the CLI has no machine-readable login list). */
export function loginProviders(r: OmcRunner, timeoutMs = 20_000): Promise<HubProvider[]> {
  const { promise, resolve, reject } = Promise.withResolvers<HubProvider[]>();
  const args = ["--mode", "rpc", "--no-session", "--no-tools", "--no-lsp", "--no-skills", "--no-rules", "--no-context-files", "--no-title"];
  const p = spawn(r.omcPath, args, { env: r.env, cwd: r.cwd, stdio: ["pipe", "pipe", "pipe"] });
  let buf = "";
  let err = "";
  let done = false;
  const finish = (e?: Error, v?: HubProvider[]): void => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    p.stdin.end();
    p.kill();
    if (e) reject(e);
    else resolve(v ?? []);
  };
  const timer = setTimeout(() => finish(new Error("omc did not answer get_login_providers in time")), timeoutMs);
  p.on("error", (e) => finish(e));
  p.stderr.on("data", (d: Buffer) => (err += d.toString()));
  p.on("exit", (code) => finish(new Error(err.trim().split("\n").slice(-3).join("\n") || `omc exited (${code})`)));
  p.stdout.on("data", (d: Buffer) => {
    buf += d.toString();
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let f: unknown;
      try {
        f = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isObj(f) || f.type !== "response" || f.id !== "hub") continue;
      if (f.success !== true) return finish(new Error(str(f.error) ?? "get_login_providers failed"));
      const data = isObj(f.data) ? f.data : {};
      const list = arr(data.providers)
        .filter(isObj)
        .map((x) => ({ id: str(x.id) ?? "", name: str(x.name) ?? str(x.id) ?? "", authenticated: x.authenticated === true }))
        .filter((x) => x.id);
      return finish(undefined, list);
    }
  });
  p.stdin.write(JSON.stringify({ id: "hub", type: "get_login_providers" }) + "\n");
  return promise;
}
