// Per-card UI state (expanded flags, textarea drafts) keyed by item key + field, so it survives re-renders
// caused by patches. Persisted through the webview state so it also survives the panel being hidden.

import { getPersisted, setPersisted } from "./vscode.js";

type UiValue = string | boolean | string[];

const store = new Map<string, UiValue>();
let draft = "";
let persistTimer = 0;

export function uk(itemKey: string, field: string): string {
  return `${itemKey}\u0001${field}`;
}

export function getBool(key: string, def = false): boolean {
  const v = store.get(key);
  return typeof v === "boolean" ? v : def;
}

export function getStr(key: string, def = ""): string {
  const v = store.get(key);
  return typeof v === "string" ? v : def;
}

export function getStrArr(key: string, def: string[]): string[] {
  const v = store.get(key);
  return Array.isArray(v) ? v : def;
}

export function hasUi(key: string): boolean {
  return store.has(key);
}

export function setUi(key: string, value: UiValue): void {
  store.set(key, value);
  schedulePersist();
}

export function clearUi(key: string): void {
  if (store.delete(key)) schedulePersist();
}

/** Drop state belonging to items that no longer exist (called on reset). Keys under "$…" are global. */
export function pruneUi(liveKeys: Set<string>): void {
  for (const k of store.keys()) {
    const itemKey = k.slice(0, k.indexOf("\u0001"));
    if (!itemKey.startsWith("$") && !liveKeys.has(itemKey)) store.delete(k);
  }
  schedulePersist();
}

export function getDraft(): string {
  return draft;
}

export function setDraft(text: string): void {
  draft = text;
  schedulePersist();
}

function schedulePersist(): void {
  if (persistTimer) return;
  persistTimer = window.setTimeout(() => {
    persistTimer = 0;
    setPersisted({ ui: Array.from(store.entries()), draft });
  }, 300);
}

export function loadUi(): void {
  const s = getPersisted();
  if (typeof s !== "object" || s === null) return;
  const rec = s as { ui?: unknown; draft?: unknown };
  if (typeof rec.draft === "string") draft = rec.draft;
  if (!Array.isArray(rec.ui)) return;
  for (const entry of rec.ui) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") continue;
    const v: unknown = entry[1];
    if (typeof v === "string" || typeof v === "boolean") store.set(entry[0], v);
    else if (Array.isArray(v) && v.every((x) => typeof x === "string")) store.set(entry[0], v as string[]);
  }
}
