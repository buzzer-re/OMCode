// Autocomplete requests to the shadow fork, and the parsing of what comes back. The model answers in a side
// conversation the user never sees; only the code inside <completion> becomes ghost text at the cursor.

export interface CompletionRequest {
  /** workspace-relative path (or the URI for non-file documents) */
  path: string;
  language: string;
  /** document text before the cursor (already windowed) */
  prefix: string;
  /** document text after the cursor (already windowed) */
  suffix: string;
  /** code the user marked before asking (Cmd+; Cmd+;) */
  focus?: string;
  /** asked explicitly instead of after a typing pause */
  manual: boolean;
  /** what the previous suggestion was and whether the user took it */
  previous?: { text: string; accepted: boolean };
}

/** Leading comment: the request is a hidden prompt (replays hide it, like goal continuations). */
export const AUTOCOMPLETE_MARK = "<!-- Hidden autocomplete request. -->";

const RULES = `You are now the inline code autocomplete in the user's editor. This side conversation is invisible to the user: they only see the code you return, as ghost text at their cursor, and accept it with Tab or ignore it by typing on.

Output contract (strict, a program parses it):
- Reply with exactly one <completion>…</completion> element and nothing else: no prose, no markdown, no code fences, no explanation before or after it.
- The element's content is inserted verbatim at <cursor/>. Continue from the exact character before the cursor; never repeat text that already precedes the cursor, and never include text that already follows it.
- Match the file's language, indentation (tabs vs spaces, width), naming and style exactly. Keep newlines meaningful; no trailing commentary.
- Prefer the smallest useful completion: finish the current line, statement or block (at most about 25 lines). Stop where a programmer would naturally pause.
- If nothing useful is certain enough, reply <completion></completion>.
- Never call tools, never ask questions, never describe what you did.
- Use the earlier conversation only as background about what the user is building; the code below is the current truth.`;

function cdata(s: string): string {
  return s.replace(/<\/?(completion|code|marked|previous_suggestion)>/g, (m) => m.replace("<", "&lt;"));
}

export function buildCompletionPrompt(r: CompletionRequest): string {
  const parts = [AUTOCOMPLETE_MARK, "", RULES, "", `File: ${r.path} (${r.language})`];
  if (r.previous) {
    parts.push(
      `<previous_suggestion accepted="${r.previous.accepted}">\n${cdata(r.previous.text)}\n</previous_suggestion>`,
      r.previous.accepted ? "The user accepted your previous suggestion; it is part of the code now." : "The user did not take your previous suggestion; do not insist on it.",
    );
  }
  if (r.focus) {
    parts.push(
      `<marked>\n${cdata(r.focus)}\n</marked>`,
      "The user marked this code and asked for a completion: treat it as the focus (implement the TODO or stub it describes, finish or continue it). Your completion still goes at <cursor/>, right after the marked code.",
    );
  } else if (r.manual) parts.push("The user asked for a completion explicitly: offer your best one rather than an empty answer.");
  parts.push(`<code>\n${cdata(r.prefix)}<cursor/>${cdata(r.suffix)}\n</code>`, "", "Reply now with the single <completion> element.");
  return parts.join("\n");
}

/** Longest k ≥ min such that a ends with the first k characters of b. */
function overlap(a: string, b: string, min: number): number {
  for (let k = Math.min(a.length, b.length); k >= min; k--) if (a.endsWith(b.slice(0, k))) return k;
  return 0;
}

/**
 * The code to insert from a raw reply: the last <completion> element (tolerating a missing close tag or stray
 * fences), minus whatever the model repeated from before the cursor or from the rest of the line after it.
 */
export function parseCompletion(raw: string, ctx: { linePrefix: string; lineSuffix: string }): string {
  const open = raw.lastIndexOf("<completion>");
  if (open < 0) return "";
  let text = raw.slice(open + "<completion>".length);
  const close = text.indexOf("</completion>");
  if (close >= 0) text = text.slice(0, close);
  text = text.replace(/<cursor\s*\/>/g, "");
  // a fenced block despite the contract
  const fence = /^\s*```[\w+-]*\n([\s\S]*?)\n?```\s*$/.exec(text);
  if (fence) text = fence[1];
  // a lone leading newline right after the tag is formatting, unless the cursor is at the end of a non-empty line
  if (text.startsWith("\n") && !ctx.linePrefix.trim()) text = text.slice(1);
  if (!text.trim()) return "";
  // repeated the current line from its start
  const typed = ctx.linePrefix.trimStart();
  if (typed && text.trimStart().startsWith(typed) && text.trimStart() !== typed) text = text.trimStart().slice(typed.length);
  else {
    const k = overlap(ctx.linePrefix, text, 4);
    if (k) text = text.slice(k);
  }
  // repeated what follows the cursor on this line (closing brackets, quotes, semicolons)
  const rest = ctx.lineSuffix.trim();
  if (rest) {
    const lastLine = text.slice(text.lastIndexOf("\n") + 1);
    for (let k = Math.min(rest.length, lastLine.length); k >= 1; k--) {
      if (lastLine.endsWith(rest.slice(0, k)) && rest.slice(0, k).trim()) {
        text = text.slice(0, text.length - k);
        break;
      }
    }
  }
  // a trailing newline would leave a blank line before the next one; with code after the cursor it moves that code down
  return rest ? text : text.replace(/\s+$/, (ws) => (ws.includes("\n") ? "" : ws));
}
