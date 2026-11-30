// Hub panel: Models · Usage · Providers. Covers the transcript while open; data comes from omc's CLI through the host
// (src/hub.ts), the live session parts (current model, context, cost) from Meta.

import type { HubData, HubModel, HubTab, HubUsageReport, Meta } from "../src/shared/protocol.js";
import { btn, clickable, h, icon } from "./dom.js";
import { post } from "./vscode.js";

type Part<P extends HubTab> = Extract<HubData, { part: P; error?: never }> | { part: P; error: string };

const TABS: { id: HubTab; label: string }[] = [
  { id: "models", label: "Models" },
  { id: "usage", label: "Usage" },
  { id: "providers", label: "Providers" },
];
const ROLES = ["default", "smol", "slow", "plan"];

function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function until(ms: number): string {
  const s = Math.max(0, Math.round((ms - Date.now()) / 1000));
  if (s < 60) return "in <1m";
  const d = Math.floor(s / 86400);
  const hrs = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `in ${d}d ${hrs}h` : hrs ? `in ${hrs}h ${m}m` : `in ${m}m`;
}

/** Bar for a used fraction: green → yellow (≥ 70 %) → red (≥ 90 % or exhausted). */
function bar(used: number | undefined, status?: string): HTMLElement {
  const f = used ?? 0;
  const level = status === "exhausted" || f >= 0.9 ? "hot" : status === "warning" || f >= 0.7 ? "warm" : "ok";
  const fill = h("i", `lvl-${level}`);
  fill.style.width = `${Math.round(f * 100)}%`;
  return h("div", "hub-bar", fill);
}

export class Hub {
  readonly el = h("div", "hub");
  private tab: HubTab = "models";
  private readonly data: { models?: Part<"models">; usage?: Part<"usage">; providers?: Part<"providers"> } = {};
  private readonly loading = new Set<HubTab>();
  private meta: Meta | null = null;
  private filter = "";
  private roleFor = "";
  private readonly body = h("div", "hub-body");
  private readonly tabsEl = h("div", "hub-tabs");
  private metaSig = "";
  private readonly refreshBtn: HTMLButtonElement;

  constructor(private readonly onToggle: (open: boolean) => void) {
    this.refreshBtn = btn(icon("history"), "icon-btn", () => this.load(this.tab, true), "Refresh");
    this.el.append(h("div", "hub-top", this.tabsEl, h("span", "spacer"), this.refreshBtn, btn(icon("close"), "icon-btn", () => this.close(), "Close (Esc)")), this.body);
    this.el.hidden = true;
    this.el.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        this.close();
      }
    });
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  open(tab: HubTab): void {
    this.tab = tab;
    this.el.hidden = false;
    this.onToggle(true);
    if (!this.data[tab] && !this.loading.has(tab)) this.load(tab, false);
    this.render();
    this.el.querySelector<HTMLElement>(".hub-tab.on")?.focus();
  }

  close(): void {
    this.el.hidden = true;
    this.onToggle(false);
  }

  setMeta(m: Meta): void {
    // re-render only for what the Hub shows (a rebuild would drop focus from the search box while typing)
    const sig = JSON.stringify([m.configOptions, m.usage]);
    this.meta = m;
    if (sig === this.metaSig) return;
    this.metaSig = sig;
    if (this.isOpen && this.tab !== "providers") this.renderBody();
  }

  setData(d: HubData): void {
    this.loading.delete(d.part);
    if (d.part === "models") this.data.models = d as Part<"models">;
    else if (d.part === "usage") this.data.usage = d as Part<"usage">;
    else this.data.providers = d as Part<"providers">;
    if (this.isOpen) this.render();
  }

  private load(part: HubTab, refresh: boolean): void {
    this.loading.add(part);
    post({ type: "hub", request: refresh ? { op: "load", part, refresh } : { op: "load", part } });
    if (this.isOpen) this.render();
  }

  private render(): void {
    this.tabsEl.replaceChildren(
      ...TABS.map((t) => {
        const b = btn(t.label, `hub-tab${t.id === this.tab ? " on" : ""}`, () => {
          this.filter = "";
          this.open(t.id);
        });
        b.setAttribute("role", "tab");
        return b;
      }),
    );
    this.refreshBtn.classList.toggle("spinning", this.loading.has(this.tab));
    this.renderBody();
  }

  private renderBody(): void {
    const part = this.data[this.tab];
    const kids: HTMLElement[] = [];
    if (this.tab === "usage") kids.push(this.session());
    if (!part) kids.push(h("div", "hub-empty", h("span", "shimmer", "Asking omc…")));
    else if ("error" in part) kids.push(h("div", "hub-error", h("div", "", `omc could not answer: ${part.error}`), btn("Retry", "secondary", () => this.load(this.tab, false))));
    else if (part.part === "models") kids.push(...this.models(part.models, part.roles));
    else if (part.part === "usage") kids.push(...this.usage(part.reports, part.unreported, part.generatedAt));
    else kids.push(...this.providers(part.providers, part.credentials));
    const scroll = this.body.scrollTop;
    this.body.replaceChildren(...kids);
    this.body.scrollTop = scroll;
  }

  // ───────────────────────── models ─────────────────────────

  private search(placeholder: string, rerender: () => void): HTMLElement {
    const inp = h("input", "hub-search");
    inp.type = "search";
    inp.placeholder = placeholder;
    inp.value = this.filter;
    inp.addEventListener("input", () => {
      this.filter = inp.value;
      rerender();
    });
    return h("div", "hub-search-row", icon("search"), inp);
  }

  private models(models: HubModel[], roles: Record<string, string>): HTMLElement[] {
    const modelOpt = this.meta?.configOptions.find((o) => o.id === "model");
    const thinking = this.meta?.configOptions.find((o) => o.id === "thinking");
    const current = modelOpt?.currentValue;
    const selectable = new Set(modelOpt?.options.map((o) => o.value) ?? []);
    const curName = modelOpt?.options.find((o) => o.value === current)?.name ?? current ?? "none";

    const head = h(
      "div",
      "hub-card hub-now",
      h("div", "hub-label", "This session"),
      h("div", "hub-now-row", h("span", "hub-now-name", curName), thinking ? h("span", "pill st-info", `thinking ${thinking.currentValue}`) : null),
      h(
        "div",
        "hub-roles",
        ...ROLES.map((r) => h("span", "hub-role", h("span", "hub-role-k", r), h("span", "hub-role-v", roles[r] ? roles[r].replace(/^[^/]+\//, "") : "—"))),
      ),
    );
    const list = h("div", "hub-list");
    const fill = (): void => {
      const q = this.filter.trim().toLowerCase();
      const shown = models.filter((m) => !q || `${m.name} ${m.selector}`.toLowerCase().includes(q));
      const groups = new Map<string, HubModel[]>();
      for (const m of shown) groups.set(m.provider, [...(groups.get(m.provider) ?? []), m]);
      const kids: HTMLElement[] = [];
      for (const [provider, ms] of groups) {
        kids.push(h("div", "hub-group", h("span", "", provider), h("span", "meta", String(ms.length))));
        for (const m of ms) kids.push(this.modelRow(m, m.selector === current, selectable.has(m.selector), roles));
      }
      if (!kids.length) kids.push(h("div", "hub-empty", models.length ? "No model matches." : "No models: log in to a provider first."));
      list.replaceChildren(...kids);
    };
    fill();
    return [head, this.search(`Search ${models.length} models`, fill), list];
  }

  private modelRow(m: HubModel, current: boolean, selectable: boolean, roles: Record<string, string>): HTMLElement {
    const badges = h("span", "hub-badges");
    if (m.contextWindow) badges.append(h("span", "hub-badge", tokens(m.contextWindow)));
    if (m.reasoning) badges.append(h("span", "hub-badge c-purple", "think"));
    if (m.image) badges.append(h("span", "hub-badge c-blue", "img"));
    if (m.cost) badges.append(h("span", "hub-badge c-green", `$${m.cost.input}/$${m.cost.output}`));
    const hasRoles = ROLES.filter((r) => roles[r]?.split(":")[0] === m.selector);
    const roleBtn = btn(hasRoles.length ? hasRoles.join(" · ") : "role", `hub-rolebtn${hasRoles.length ? " set" : ""}`, () => {
      this.roleFor = this.roleFor === m.selector ? "" : m.selector;
      this.renderBody();
    }, "Use this model for an omc role (saved in omc's config)");
    const row = h(
      "div",
      `hub-model${current ? " current" : ""}${selectable ? "" : " off"}`,
      h("span", "hub-radio"),
      h("span", "hub-model-main", h("span", "hub-model-name", m.name), h("span", "hub-model-sel", m.selector)),
      badges,
      roleBtn,
    );
    row.title = selectable ? (current ? "Model of this session" : "Use in this session") : "Not offered to sessions (omc's enabledModels), or omc needs a restart after a login";
    if (selectable && !current) clickable(row, () => post({ type: "hub", request: { op: "useModel", selector: m.selector } }));
    if (this.roleFor !== m.selector) return row;
    const pick = h(
      "div",
      "hub-rolepick",
      h("span", "meta", "Set as"),
      ...ROLES.map((r) =>
        btn(r, `seg${roles[r]?.split(":")[0] === m.selector ? " on" : ""}`, () => {
          this.roleFor = "";
          post({ type: "hub", request: { op: "setRole", role: r, selector: m.selector } });
        }),
      ),
    );
    return h("div", "", row, pick);
  }

  // ───────────────────────── usage ─────────────────────────

  private session(): HTMLElement {
    const u = this.meta?.usage;
    const card = h("div", "hub-card", h("div", "hub-label", "This session"));
    if (!u || !u.size) {
      card.append(h("div", "meta", "No context usage reported yet."));
      return card;
    }
    const f = u.used / u.size;
    card.append(
      h("div", "hub-limit-head", h("span", "", "Context window"), h("span", "spacer"), h("span", "hub-pct", `${Math.round(f * 100)}%`)),
      bar(f),
      h("div", "hub-limit-foot", h("span", "", `${tokens(u.used)} / ${tokens(u.size)} tokens`), h("span", "spacer"), u.costUSD !== undefined ? h("span", "hub-cost", `$${u.costUSD.toFixed(2)}`) : null),
    );
    return card;
  }

  private usage(reports: HubUsageReport[], unreported: { provider: string; type: string; account?: string }[], generatedAt: number): HTMLElement[] {
    const out: HTMLElement[] = [];
    for (const r of reports) {
      const card = h(
        "div",
        "hub-card",
        h("div", "hub-acct", h("span", "hub-acct-p", r.provider), r.plan ? h("span", "pill st-info", r.plan) : null, h("span", "spacer"), h("span", "meta", ago(r.fetchedAt))),
      );
      if (r.account) card.append(h("div", "meta hub-acct-who", r.account));
      for (const l of r.limits) {
        card.append(
          h("div", "hub-limit-head", h("span", "", l.label), l.window && !l.label.includes(l.window) ? h("span", "meta", ` · ${l.window}`) : null, h("span", "spacer"), l.used !== undefined ? h("span", `hub-pct${l.status && l.status !== "ok" ? ` ${l.status}` : ""}`, `${Math.round(l.used * 100)}%`) : null),
          bar(l.used, l.status),
          h("div", "hub-limit-foot", l.amount ? h("span", "", l.amount) : null, h("span", "spacer"), l.resetsAt ? h("span", "meta", `resets ${until(l.resetsAt)}`) : null),
        );
      }
      for (const n of r.notes) card.append(h("div", "meta hub-note", n));
      if (!r.limits.length) card.append(h("div", "meta", "No limits reported."));
      out.push(card);
    }
    if (unreported.length) {
      out.push(
        h(
          "div",
          "hub-card",
          h("div", "hub-label", "Accounts without usage data"),
          ...unreported.map((a) => h("div", "hub-acct", h("span", "hub-acct-p", a.provider), h("span", "pill", a.type === "oauth" ? "OAuth" : "API key"), h("span", "meta", a.account ? ` ${a.account}` : ""))),
        ),
      );
    }
    if (!out.length) out.push(h("div", "hub-empty", "No provider reports usage limits. Subscriptions such as Claude Pro/Max, ChatGPT and Copilot show theirs here."));
    out.push(h("div", "hub-foot meta", `From omc usage · ${ago(generatedAt)} · cached by omc for 5 minutes; ↻ fetches fresh numbers`));
    return out;
  }

  // ───────────────────────── providers ─────────────────────────

  private providers(providers: Extract<HubData, { part: "providers"; providers: unknown }>["providers"], credentials: Extract<HubData, { part: "providers"; providers: unknown }>["credentials"]): HTMLElement[] {
    const signed = h("div", "hub-card", h("div", "hub-label", "Signed in"));
    if (!credentials.length) signed.append(h("div", "meta", "No stored credentials (providers configured through environment variables still work)."));
    for (const c of credentials) {
      signed.append(
        h(
          "div",
          "hub-prov",
          h("span", "hub-dot on"),
          h("span", "hub-prov-main", h("span", "hub-prov-name", c.id), c.email ? h("span", "meta", c.email) : null),
          h("span", "pill", c.type === "oauth" ? "OAuth" : c.type === "api_key" ? "API key" : c.type),
          btn("Log out", "secondary ghost-danger", () => post({ type: "hub", request: { op: "logout", provider: c.id } })),
        ),
      );
    }
    const list = h("div", "hub-list");
    const fill = (): void => {
      const q = this.filter.trim().toLowerCase();
      const shown = providers.filter((p) => !q || `${p.name} ${p.id}`.toLowerCase().includes(q)).sort((a, b) => Number(b.authenticated) - Number(a.authenticated));
      list.replaceChildren(
        ...shown.map((p) =>
          h(
            "div",
            "hub-prov",
            h("span", `hub-dot${p.authenticated ? " on" : ""}`),
            h("span", "hub-prov-main", h("span", "hub-prov-name", p.name), h("span", "hub-model-sel", p.id)),
            p.authenticated ? h("span", "pill st-ok", "connected") : null,
            btn(p.authenticated ? "Log in again" : "Log in", "secondary", () => post({ type: "hub", request: { op: "login", provider: p.id } })),
          ),
        ),
      );
      if (!shown.length) list.append(h("div", "hub-empty", "No provider matches."));
    };
    fill();
    return [
      signed,
      h("div", "hub-label hub-label-out", "Log in"),
      this.search(`Search ${providers.length} providers`, fill),
      list,
      h("div", "hub-foot meta", "Log in runs omc login in a terminal (browser sign-in, pasted code or API key); omc restarts afterwards to load the new models."),
    ];
  }
}
