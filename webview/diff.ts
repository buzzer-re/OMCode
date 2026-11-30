// Myers O(ND) line diff. Common prefix/suffix are trimmed first; beyond MAX_D edits we fall back to
// "delete all, insert all" for the differing middle so pathological inputs stay cheap.

export interface DiffRow {
  /** 0 = context, 1 = added, -1 = removed */
  t: 0 | 1 | -1;
  /** 1-based old line number (0 for additions) */
  a: number;
  /** 1-based new line number (0 for removals) */
  b: number;
  text: string;
}

const MAX_D = 2000;

export function splitLines(text: string | null): string[] {
  if (text === null || text === "") return [];
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function diffLines(a: string[], b: string[]): DiffRow[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;

  const ops: (0 | 1 | -1)[] = [];
  for (let i = 0; i < pre; i++) ops.push(0);
  middle(a.slice(pre, a.length - suf), b.slice(pre, b.length - suf), ops);
  for (let i = 0; i < suf; i++) ops.push(0);

  const rows: DiffRow[] = [];
  let ai = 0;
  let bi = 0;
  for (const t of ops) {
    if (t === 0) {
      rows.push({ t, a: ai + 1, b: bi + 1, text: b[bi] });
      ai++;
      bi++;
    } else if (t === -1) {
      rows.push({ t, a: ai + 1, b: 0, text: a[ai] });
      ai++;
    } else {
      rows.push({ t, a: 0, b: bi + 1, text: b[bi] });
      bi++;
    }
  }
  return rows;
}

function middle(A: string[], B: string[], out: (0 | 1 | -1)[]): void {
  const N = A.length;
  const M = B.length;
  if (N === 0 || M === 0) {
    for (let i = 0; i < N; i++) out.push(-1);
    for (let i = 0; i < M; i++) out.push(1);
    return;
  }
  const max = N + M;
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  const limit = Math.min(max, MAX_D);
  for (let d = 0; d <= limit && found < 0; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < N && y < M && A[x] === B[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= N && y >= M) found = d;
    }
    trace.push(v.slice(off - d, off + d + 1));
  }
  if (found < 0) {
    for (let i = 0; i < N; i++) out.push(-1);
    for (let i = 0; i < M; i++) out.push(1);
    return;
  }

  const rev: (0 | 1 | -1)[] = [];
  let x = N;
  let y = M;
  for (let d = found; d > 0; d--) {
    const prev = trace[d - 1];
    const k = x - y;
    const get = (kk: number): number => prev[kk + d - 1];
    const down = k === -d || (k !== d && get(k - 1) < get(k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = get(prevK);
    const prevY = prevX - prevK;
    const startX = down ? prevX : prevX + 1;
    while (x > startX) {
      rev.push(0);
      x--;
      y--;
    }
    rev.push(down ? 1 : -1);
    x = prevX;
    y = prevY;
  }
  while (x > 0) {
    rev.push(0);
    x--;
  }
  for (let i = rev.length - 1; i >= 0; i--) out.push(rev[i]);
}

/** Collapse long unchanged runs, keeping `context` lines around each change; skipped runs become `{ gap }`. */
export function withContext(rows: DiffRow[], context = 3): (DiffRow | { gap: number })[] {
  const keep = new Uint8Array(rows.length);
  rows.forEach((r, i) => {
    if (r.t === 0) return;
    for (let j = Math.max(0, i - context); j <= Math.min(rows.length - 1, i + context); j++) keep[j] = 1;
  });
  const out: (DiffRow | { gap: number })[] = [];
  let gap = 0;
  rows.forEach((r, i) => {
    if (keep[i]) {
      if (gap) out.push({ gap });
      gap = 0;
      out.push(r);
    } else gap++;
  });
  if (gap && out.length) out.push({ gap });
  return out;
}
