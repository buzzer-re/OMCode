// Where a proposal goes in the current file: the 0-based first line and how many existing lines it replaces.
import type { ProposalArgs } from "./proposals";

export interface Placement {
  start: number;
  oldCount: number;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Last line of the brace block starting at `from` (0-based); `from` itself when that line is a one-line unit. */
export function blockEnd(lines: string[], from: number): number {
  let depth = 0;
  let opened = false;
  for (let i = from; i < lines.length; i++) {
    // ignore braces inside strings, chars and // comments; good enough for placement
    const code = lines[i].replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/.*$/g, "");
    for (const ch of code) {
      if (ch === "{") {
        depth++;
        opened = true;
      } else if (ch === "}") depth--;
    }
    if (opened && depth <= 0) return i;
    // no block yet and this line ends a declaration/statement (or is blank/preprocessor): it is a one-line unit
    if (!opened && (i - from >= 3 || /;\s*$/.test(code) || !code.trim() || code.trimStart().startsWith("#"))) return from;
  }
  return opened ? lines.length - 1 : from;
}

/** First line that names the symbol like a definition (`name(` / `name {` / `name =` / `name;`), else any mention. */
export function findSymbol(lines: string[], symbol: string): number {
  const name = symbol.replace(/\(.*$/, "").split(/[.:]+/).pop()?.trim() ?? "";
  if (!name || !/\w/.test(name)) return -1;
  const def = new RegExp(`\\b${escapeRe(name)}\\b\\s*(\\(|\\{|=|;|:)`);
  const hit = lines.findIndex((l) => def.test(l) && !/^\s*(\/\/|\*|\/\*)/.test(l));
  if (hit >= 0) return hit;
  const any = new RegExp(`\\b${escapeRe(name)}\\b`);
  return lines.findIndex((l) => any.test(l));
}

export function placeProposal(a: ProposalArgs, lines: string[]): Placement {
  const n = lines.length;
  const clamp = (v: number) => Math.max(0, Math.min(v, n));
  if (a.change === "add") return { start: a.line !== undefined ? clamp(a.line - 1) : n, oldCount: 0 };
  let start = a.line !== undefined ? clamp(a.line - 1) : findSymbol(lines, a.symbol);
  if (start < 0 || start >= n) return { start: n, oldCount: 0 };
  // a 1-line comment block or attribute right above is fine to leave; only the declared range is replaced
  const end = a.endLine !== undefined ? Math.min(n - 1, Math.max(start, a.endLine - 1)) : blockEnd(lines, start);
  if (a.endLine === undefined && a.line === undefined) start = Math.min(start, end);
  return { start, oldCount: end - start + 1 };
}
