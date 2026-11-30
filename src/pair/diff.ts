// Line diff (Myers) and hunk application for Pair Programming reviews. Lines keep their terminators, so
// CRLF/LF and a missing final newline round-trip byte-for-byte.

export interface Hunk {
  id: number; // 1-based
  oldStart: number; // 0-based index into old lines
  oldLines: string[];
  newStart: number; // 0-based index into new lines
  newLines: string[];
}

export type Op = { kind: "equal" | "delete" | "insert"; aIndex: number; bIndex: number; line: string };

export function splitLines(text: string | null): string[] {
  if (!text) return [];
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      out.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/** Myers O(ND) diff with common prefix/suffix trimmed first. */
export function diffLines(a: string[], b: string[]): Op[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf);
  const B = b.slice(pre, b.length - suf);
  const ops: Op[] = [];
  for (let i = 0; i < pre; i++) ops.push({ kind: "equal", aIndex: i, bIndex: i, line: a[i] });
  ops.push(...myers(A, B).map((o) => ({ ...o, aIndex: o.aIndex + pre, bIndex: o.bIndex + pre })));
  for (let i = 0; i < suf; i++) {
    const ai = a.length - suf + i;
    const bi = b.length - suf + i;
    ops.push({ kind: "equal", aIndex: ai, bIndex: bi, line: a[ai] });
  }
  return ops;
}

function myers(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((line, j) => ({ kind: "insert", aIndex: 0, bIndex: j, line }));
  if (m === 0) return a.map((line, i) => ({ kind: "delete", aIndex: i, bIndex: 0, line }));
  const max = n + m;
  const off = max;
  let v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  outer: for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    const next = v.slice();
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      next[off + k] = x;
      if (x >= n && y >= m) {
        trace.push(next);
        break outer;
      }
    }
    v = next;
  }
  // backtrack
  const ops: Op[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 2; d >= 0 && (x > 0 || y > 0); d--) {
    const vd = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && vd[off + k - 1] < vd[off + k + 1]) ? k + 1 : k - 1;
    const prevX = vd[off + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      ops.push({ kind: "equal", aIndex: x, bIndex: y, line: a[x] });
    }
    if (d === 0) break;
    if (x === prevX) {
      y--;
      ops.push({ kind: "insert", aIndex: x, bIndex: y, line: b[y] });
    } else {
      x--;
      ops.push({ kind: "delete", aIndex: x, bIndex: y, line: a[x] });
    }
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    ops.push({ kind: "equal", aIndex: x, bIndex: y, line: a[x] });
  }
  return ops.reverse();
}

/** Each maximal run of non-equal ops is one hunk. */
export function hunks(ops: Op[]): Hunk[] {
  const out: Hunk[] = [];
  let cur: Hunk | undefined;
  let aPos = 0;
  let bPos = 0;
  for (const o of ops) {
    if (o.kind === "equal") {
      cur = undefined;
      aPos = o.aIndex + 1;
      bPos = o.bIndex + 1;
      continue;
    }
    if (!cur) {
      cur = { id: out.length + 1, oldStart: aPos, oldLines: [], newStart: bPos, newLines: [] };
      out.push(cur);
    }
    if (o.kind === "delete") {
      cur.oldLines.push(o.line);
      aPos++;
    } else {
      cur.newLines.push(o.line);
      bPos++;
    }
  }
  return out;
}

export function diffHunks(oldText: string | null, newText: string): Hunk[] {
  return hunks(diffLines(splitLines(oldText), splitLines(newText)));
}

/** Old text with the approved hunks replaced by their new lines. */
export function applyHunks(oldLines: string[], hs: Hunk[], approved: ReadonlySet<number>): string {
  const out: string[] = [];
  let pos = 0;
  for (const h of hs) {
    out.push(...oldLines.slice(pos, h.oldStart));
    out.push(...(approved.has(h.id) ? h.newLines : h.oldLines));
    pos = h.oldStart + h.oldLines.length;
  }
  out.push(...oldLines.slice(pos));
  return out.join("");
}
