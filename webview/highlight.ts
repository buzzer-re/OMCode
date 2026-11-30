// Small syntax highlighter for the chat (code blocks, write previews, diffs, shell commands) plus an ANSI SGR renderer
// for command output. Regex-free hand scanner; output is DOM text nodes in <span class="tk-…">, never parsed HTML.

type Tok = [cls: string, text: string];

interface Spec {
  line?: string[];
  block?: [string, string];
  quotes: string;
  /** Python-style """ / ''' strings */
  triple?: boolean;
  keywords: Set<string>;
  control?: Set<string>;
  types?: Set<string>;
  consts?: Set<string>;
  /** `#include`-style directives at the start of a line */
  preproc?: boolean;
  /** Capitalized identifiers are types (JS/TS/Rust/Go/Java/Swift/Kotlin) */
  capTypes?: boolean;
  /** `foo_t` identifiers are types (C) */
  tSuffix?: boolean;
  /** JSON/YAML: object keys get their own color */
  keys?: boolean;
}

const words = (s: string): Set<string> => new Set(s.split(/\s+/).filter(Boolean));

const C_KW = words("auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while bool _Bool _Atomic _Noreturn _Static_assert alignas alignof class namespace template typename public private protected virtual override final new delete this operator using friend explicit constexpr noexcept nullptr static_cast dynamic_cast reinterpret_cast const_cast try catch throw decltype mutable concept requires co_await co_return co_yield");
const C_CTRL = words("if else for while do switch case default break continue return goto try catch throw co_return co_yield");
const C_TYPES = words("int char short long float double void bool signed unsigned size_t ssize_t ptrdiff_t uintptr_t intptr_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t FILE wchar_t char8_t char16_t char32_t auto");
const C_CONSTS = words("NULL true false nullptr EOF stdin stdout stderr");

const JS_KW = words("var let const function class extends implements interface type enum namespace module declare abstract public private protected readonly static async await yield new delete typeof instanceof in of void this super import export from as default get set keyof infer satisfies is asserts unique override accessor");
const JS_CTRL = words("if else for while do switch case default break continue return throw try catch finally await yield");
const JS_CONSTS = words("true false null undefined NaN Infinity");
const JS_TYPES = words("string number boolean any unknown never object symbol bigint void");

const PY_KW = words("and as assert async await class def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case print self cls");
const PY_CTRL = words("if elif else for while try except finally return raise break continue pass with yield match case await");
const PY_CONSTS = words("True False None NotImplemented Ellipsis __name__ __file__");
const PY_TYPES = words("int str float bool bytes list dict set tuple object type complex frozenset bytearray");

const RS_KW = words("as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while union macro_rules");
const RS_CTRL = words("if else for while loop match return break continue await");
const RS_TYPES = words("i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 bool char str String Vec Option Result Box");
const RS_CONSTS = words("true false None Some Ok Err");

const GO_KW = words("break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var");
const GO_CTRL = words("if else for switch case default break continue return goto defer go select fallthrough range");
const GO_TYPES = words("bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any");
const GO_CONSTS = words("true false nil iota");

const JAVA_KW = words("abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while var record sealed permits fun val when object companion data suspend override open internal lateinit init is");
const CSS_KW = words("important media import supports keyframes font-face from to and not only");

const SPECS: Record<string, Spec> = {
  c: { line: ["//"], block: ["/*", "*/"], quotes: "\"'", keywords: C_KW, control: C_CTRL, types: C_TYPES, consts: C_CONSTS, preproc: true, tSuffix: true },
  js: { line: ["//"], block: ["/*", "*/"], quotes: "\"'`", keywords: JS_KW, control: JS_CTRL, types: JS_TYPES, consts: JS_CONSTS, capTypes: true },
  py: { line: ["#"], quotes: "\"'", triple: true, keywords: PY_KW, control: PY_CTRL, types: PY_TYPES, consts: PY_CONSTS, capTypes: true },
  rust: { line: ["//"], block: ["/*", "*/"], quotes: "\"", keywords: RS_KW, control: RS_CTRL, types: RS_TYPES, consts: RS_CONSTS, capTypes: true },
  go: { line: ["//"], block: ["/*", "*/"], quotes: "\"'`", keywords: GO_KW, control: GO_CTRL, types: GO_TYPES, consts: GO_CONSTS, capTypes: true },
  java: { line: ["//"], block: ["/*", "*/"], quotes: "\"'", keywords: JAVA_KW, control: C_CTRL, types: C_TYPES, consts: C_CONSTS, capTypes: true },
  json: { quotes: "\"", keywords: new Set(), consts: words("true false null"), keys: true },
  yaml: { line: ["#"], quotes: "\"'", keywords: new Set(), consts: words("true false null yes no on off ~"), keys: true },
  toml: { line: ["#"], quotes: "\"'", keywords: new Set(), consts: words("true false"), keys: true },
  css: { block: ["/*", "*/"], quotes: "\"'", keywords: CSS_KW, consts: new Set() },
  asm: { line: [";", "#", "//"], quotes: "\"'", keywords: new Set(), consts: new Set() },
};

const ALIASES: Record<string, string> = {
  c: "c", h: "c", cc: "c", cpp: "c", cxx: "c", hpp: "c", hh: "c", hxx: "c", "c++": "c", cuda: "c", cu: "c", m: "c", mm: "c", objc: "c", ino: "c",
  js: "js", jsx: "js", mjs: "js", cjs: "js", ts: "js", tsx: "js", mts: "js", cts: "js", javascript: "js", typescript: "js",
  py: "py", pyi: "py", python: "py", python3: "py",
  rs: "rust", rust: "rust",
  go: "go", golang: "go",
  java: "java", kt: "java", kts: "java", kotlin: "java", scala: "java", swift: "java", cs: "java", csharp: "java", dart: "java",
  json: "json", jsonc: "json", jsonl: "json", json5: "json",
  yaml: "yaml", yml: "yaml",
  toml: "toml", ini: "toml", cfg: "toml", conf: "toml",
  css: "css", scss: "css", less: "css",
  asm: "asm", s: "asm", nasm: "asm", x86asm: "asm", armasm: "asm",
  sh: "sh", bash: "sh", zsh: "sh", shell: "sh", console: "sh", shellsession: "sh", fish: "sh", ksh: "sh", dockerfile: "sh", makefile: "sh", make: "sh", mk: "sh",
};

/** Highlighter name for a fence label, file extension or file path ("" = plain). */
export function langOf(nameOrPath: string): string {
  const base = nameOrPath.toLowerCase().split(/[\\/]/).pop() ?? "";
  if (base === "makefile" || base === "dockerfile" || base === "gnumakefile") return "sh";
  const ext = base.includes(".") ? base.slice(base.lastIndexOf(".") + 1) : base;
  return ALIASES[ext] ?? "";
}

const isIdStart = (c: string): boolean => /[A-Za-z_$@]/.test(c);
const isId = (c: string): boolean => /[A-Za-z0-9_$]/.test(c);
const isDigit = (c: string): boolean => c >= "0" && c <= "9";

function scanCode(src: string, spec: Spec): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  let lineStart = true;
  const push = (cls: string, text: string): void => {
    out.push([cls, text]);
  };
  while (i < src.length) {
    const c = src[i];
    if (c === "\n") {
      push("", c);
      i++;
      lineStart = true;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      let j = i;
      while (j < src.length && (src[j] === " " || src[j] === "\t" || src[j] === "\r")) j++;
      push("", src.slice(i, j));
      i = j;
      continue;
    }
    if (spec.preproc && lineStart && c === "#") {
      const end = src.indexOf("\n", i);
      const lineEnd = end < 0 ? src.length : end;
      const m = /^#\s*[a-z_]+/.exec(src.slice(i, lineEnd));
      if (m) {
        push("tk-pp", m[0]);
        const rest = src.slice(i + m[0].length, lineEnd);
        const inc = /^(\s*)(<[^>]*>)/.exec(rest);
        if (inc) {
          push("", inc[1]);
          push("tk-str", inc[2]);
          i += m[0].length + inc[0].length;
        } else i += m[0].length;
        lineStart = false;
        continue;
      }
    }
    lineStart = false;
    if (spec.block && src.startsWith(spec.block[0], i)) {
      const end = src.indexOf(spec.block[1], i + spec.block[0].length);
      const j = end < 0 ? src.length : end + spec.block[1].length;
      push("tk-com", src.slice(i, j));
      i = j;
      continue;
    }
    const lc = spec.line?.find((p) => src.startsWith(p, i));
    if (lc) {
      const end = src.indexOf("\n", i);
      const j = end < 0 ? src.length : end;
      push("tk-com", src.slice(i, j));
      i = j;
      continue;
    }
    if (spec.quotes.includes(c)) {
      const triple = spec.triple && src.startsWith(c.repeat(3), i) ? c.repeat(3) : "";
      let j = i + (triple ? 3 : 1);
      while (j < src.length) {
        if (src[j] === "\\") {
          j += 2;
          continue;
        }
        if (triple ? src.startsWith(triple, j) : src[j] === c) {
          j += triple ? 3 : 1;
          break;
        }
        if (!triple && c !== "`" && src[j] === "\n") break;
        j++;
      }
      const text = src.slice(i, j);
      // JSON/YAML keys: a string followed by ':'
      let k = j;
      while (src[k] === " ") k++;
      push(spec.keys && src[k] === ":" ? "tk-key" : "tk-str", text);
      i = j;
      continue;
    }
    if (isDigit(c) || (c === "." && isDigit(src[i + 1] ?? ""))) {
      let j = i + 1;
      while (j < src.length && /[0-9A-Fa-fxXoObB_.eEpP+\-uUlLfFi]/.test(src[j])) {
        if ((src[j] === "+" || src[j] === "-") && !/[eEpP]/.test(src[j - 1])) break;
        j++;
      }
      push("tk-num", src.slice(i, j));
      i = j;
      continue;
    }
    if (isIdStart(c)) {
      let j = i + 1;
      while (j < src.length && isId(src[j])) j++;
      const w = src.slice(i, j);
      let k = j;
      while (src[k] === " ") k++;
      let cls = "";
      if (spec.keys && src[k] === ":" && src[k + 1] !== ":") cls = "tk-key";
      else if (spec.control?.has(w)) cls = "tk-ctrl";
      else if (spec.consts?.has(w)) cls = "tk-const";
      else if (spec.types?.has(w)) cls = "tk-type";
      else if (spec.keywords.has(w)) cls = "tk-kw";
      else if (c === "@") cls = "tk-pp";
      else if (src[k] === "(" || (src[j] === "!" && src[j + 1] === "(")) cls = "tk-fn";
      else if (spec.tSuffix && /_t$/.test(w)) cls = "tk-type";
      else if (spec.capTypes && /^[A-Z][a-z0-9]+[A-Za-z0-9]*$/.test(w)) cls = "tk-type";
      else if (/^[A-Z][A-Z0-9_]{2,}$/.test(w)) cls = "tk-const";
      push(cls, w);
      i = j;
      continue;
    }
    push(/[{}()[\];,.]/.test(c) ? "tk-punct" : "tk-op", c);
    i++;
  }
  return out;
}

const SH_OPS = ["&&", "||", ";;", "|&", ">>", "<<", "2>&1", "&>", "2>", "|", ";", "&", ">", "<", "(", ")"];
const SH_KW = words("if then else elif fi for in do done while until case esac function select time return export local readonly declare unset set source alias");

function scanShell(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  let cmdPos = true;
  const push = (cls: string, text: string): void => {
    out.push([cls, text]);
  };
  while (i < src.length) {
    const c = src[i];
    if (c === "\n") {
      push("", c);
      i++;
      cmdPos = true;
      continue;
    }
    if (c === " " || c === "\t") {
      let j = i;
      while (j < src.length && (src[j] === " " || src[j] === "\t")) j++;
      push("", src.slice(i, j));
      i = j;
      continue;
    }
    if (c === "\\" && src[i + 1] === "\n") {
      push("tk-op", "\\");
      i++;
      continue;
    }
    if (c === "#" && (i === 0 || /\s/.test(src[i - 1]))) {
      const end = src.indexOf("\n", i);
      const j = end < 0 ? src.length : end;
      push("tk-com", src.slice(i, j));
      i = j;
      continue;
    }
    const op = SH_OPS.find((o) => src.startsWith(o, i));
    if (op) {
      push("tk-ctrl", op);
      i += op.length;
      cmdPos = op !== ">" && op !== ">>" && op !== "<" && op !== "2>" && op !== "&>" && op !== "<<" && op !== "2>&1";
      continue;
    }
    // one shell word: quotes, $vars and plain text, until whitespace or an operator
    let j = i;
    const parts: Tok[] = [];
    let plain = "";
    const flush = (): void => {
      if (plain) parts.push(["", plain]);
      plain = "";
    };
    while (j < src.length && !/\s/.test(src[j]) && !SH_OPS.some((o) => src.startsWith(o, j))) {
      const d = src[j];
      if (d === "'" || d === '"') {
        flush();
        let k = j + 1;
        while (k < src.length && src[k] !== d) k += src[k] === "\\" && d === '"' ? 2 : 1;
        parts.push(["tk-str", src.slice(j, Math.min(k + 1, src.length))]);
        j = k + 1;
        continue;
      }
      if (d === "$") {
        flush();
        let k = j + 1;
        if (src[k] === "{") k = src.indexOf("}", k) < 0 ? src.length : src.indexOf("}", k) + 1;
        else if (src[k] === "(") {
          parts.push(["tk-var", "$("]);
          j += 2;
          continue;
        } else while (k < src.length && /[A-Za-z0-9_?#@*!$-]/.test(src[k]) && (k === j + 1 || /[A-Za-z0-9_]/.test(src[k]))) k++;
        parts.push(["tk-var", src.slice(j, k)]);
        j = k;
        continue;
      }
      plain += d;
      j++;
    }
    flush();
    const word = src.slice(i, j);
    if (parts.length === 1 && parts[0][0] === "") {
      let cls = "";
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) && cmdPos) {
        const eq = word.indexOf("=");
        push("tk-var", word.slice(0, eq));
        push("tk-op", "=");
        if (eq + 1 < word.length) push("tk-str", word.slice(eq + 1));
        i = j;
        continue;
      }
      if (cmdPos && SH_KW.has(word)) cls = "tk-kw";
      else if (cmdPos) cls = "tk-cmd";
      else if (word.startsWith("-")) cls = "tk-flag";
      else if (/^\d+$/.test(word)) cls = "tk-num";
      else if (/[/~]/.test(word) || /\.[A-Za-z0-9]+$/.test(word)) cls = "tk-path";
      push(cls, word);
      cmdPos = cls === "tk-kw" && word !== "in";
    } else {
      for (const p of parts) push(p[0], p[1]);
      cmdPos = false;
    }
    i = j;
  }
  return out;
}

function tokens(code: string, lang: string): Tok[] {
  if (lang === "sh") return scanShell(code);
  const spec = SPECS[lang];
  return spec ? scanCode(code, spec) : [["", code]];
}

function append(parent: Node, toks: Tok[]): void {
  for (const [cls, text] of toks) {
    if (!cls) {
      parent.appendChild(document.createTextNode(text));
      continue;
    }
    const s = document.createElement("span");
    s.className = cls;
    s.textContent = text;
    parent.appendChild(s);
  }
}

/** Highlighted code as DOM nodes (plain text when the language is unknown). */
export function highlight(code: string, lang: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  append(frag, tokens(code, lang));
  return frag;
}

/** One fragment per line, with multi-line comments/strings colored across lines. */
export function highlightLines(lines: string[], lang: string): DocumentFragment[] {
  const out: DocumentFragment[] = [document.createDocumentFragment()];
  for (const [cls, text] of tokens(lines.join("\n"), lang)) {
    const parts = text.split("\n");
    parts.forEach((p, idx) => {
      if (idx > 0) out.push(document.createDocumentFragment());
      if (p) append(out[out.length - 1], [[cls, p]]);
    });
  }
  while (out.length < lines.length) out.push(document.createDocumentFragment());
  return out.slice(0, lines.length);
}

// ------------------------------------------------------------------ ANSI SGR

const ANSI_NAMES = ["Black", "Red", "Green", "Yellow", "Blue", "Magenta", "Cyan", "White"];

function color256(n: number): string {
  if (n < 8) return `var(--vscode-terminal-ansi${ANSI_NAMES[n]})`;
  if (n < 16) return `var(--vscode-terminal-ansiBright${ANSI_NAMES[n - 8]})`;
  if (n < 232) {
    const v = n - 16;
    const c = (x: number): number => (x === 0 ? 0 : 55 + x * 40);
    return `rgb(${c(Math.floor(v / 36))}, ${c(Math.floor(v / 6) % 6)}, ${c(v % 6)})`;
  }
  const g = 8 + (n - 232) * 10;
  return `rgb(${g}, ${g}, ${g})`;
}

interface Sgr {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  inverse?: boolean;
}

/** True when text carries ANSI escapes worth rendering. */
export function hasAnsi(text: string): boolean {
  return text.includes("\x1b[");
}

/** Renders SGR colors/styles; every other escape sequence (cursor movement, OSC titles…) is dropped. */
export function ansi(text: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  let st: Sgr = {};
  const re = /\x1b\[([0-9;:?]*)([A-Za-z])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\x1b[=>78]/g;
  let last = 0;
  const emit = (s: string): void => {
    if (!s) return;
    if (!st.fg && !st.bg && !st.bold && !st.dim && !st.italic && !st.underline && !st.strike && !st.inverse) {
      frag.appendChild(document.createTextNode(s));
      return;
    }
    const span = document.createElement("span");
    span.textContent = s;
    const fg = st.inverse ? st.bg ?? "var(--vscode-editor-background)" : st.fg;
    const bg = st.inverse ? st.fg ?? "var(--vscode-foreground)" : st.bg;
    if (fg) span.style.color = fg;
    if (bg) span.style.backgroundColor = bg;
    if (st.bold) span.style.fontWeight = "600";
    if (st.dim) span.style.opacity = "0.7";
    if (st.italic) span.style.fontStyle = "italic";
    const deco = [st.underline ? "underline" : "", st.strike ? "line-through" : ""].filter(Boolean).join(" ");
    if (deco) span.style.textDecoration = deco;
    frag.appendChild(span);
  };
  for (let m = re.exec(text); m; m = re.exec(text)) {
    emit(text.slice(last, m.index));
    last = re.lastIndex;
    if (m[2] !== "m") continue;
    const codes = (m[1] || "0").split(/[;:]/).map((x) => parseInt(x || "0", 10));
    for (let k = 0; k < codes.length; k++) {
      const n = codes[k];
      if (n === 0) st = {};
      else if (n === 1) st.bold = true;
      else if (n === 2) st.dim = true;
      else if (n === 3) st.italic = true;
      else if (n === 4) st.underline = true;
      else if (n === 7) st.inverse = true;
      else if (n === 9) st.strike = true;
      else if (n === 22) st.bold = st.dim = false;
      else if (n === 23) st.italic = false;
      else if (n === 24) st.underline = false;
      else if (n === 27) st.inverse = false;
      else if (n === 29) st.strike = false;
      else if (n >= 30 && n <= 37) st.fg = color256(n - 30);
      else if (n >= 90 && n <= 97) st.fg = color256(n - 90 + 8);
      else if (n >= 40 && n <= 47) st.bg = color256(n - 40);
      else if (n >= 100 && n <= 107) st.bg = color256(n - 100 + 8);
      else if (n === 39) st.fg = undefined;
      else if (n === 49) st.bg = undefined;
      else if ((n === 38 || n === 48) && codes[k + 1] === 5) {
        const c = color256(codes[k + 2] ?? 0);
        if (n === 38) st.fg = c;
        else st.bg = c;
        k += 2;
      } else if ((n === 38 || n === 48) && codes[k + 1] === 2) {
        const c = `rgb(${codes[k + 2] ?? 0}, ${codes[k + 3] ?? 0}, ${codes[k + 4] ?? 0})`;
        if (n === 38) st.fg = c;
        else st.bg = c;
        k += 4;
      }
    }
  }
  emit(text.slice(last));
  return frag;
}

/** Text without any escape sequences (for copying and line counting). */
export function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;:?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\x1b[=>78]/g, "");
}
