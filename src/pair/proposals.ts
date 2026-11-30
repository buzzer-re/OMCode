// Pair Programming level High: function-level proposals the user approves before code is written, and
// the coverage check that lets writes made of approved code through without another review.
import path from "node:path";
import type { Hunk } from "./diff";

export interface ProposalArgs {
  path: string;
  symbol: string;
  change: "add" | "modify" | "remove";
  code: string;
  explanation: string;
  /** 1-based line in the current file: add → the code is inserted before it; modify/remove → first existing line */
  line?: number;
  /** 1-based last existing line replaced/removed (modify/remove) */
  endLine?: number;
  /** per-line notes, `line` 1-based within `code` */
  notes?: { line: number; note: string }[];
}

export const PROPOSE_TOOL = {
  name: "propose",
  description:
    "Propose one function/method/type/block to the user before writing it. The user watches it being typed into the file at `line` with your per-line notes, and approves, edits, or rejects it. Blocks until the user decides.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      path: { type: "string", description: "File the code goes into (absolute or relative to the workspace root)" },
      symbol: { type: "string", description: 'Name of the function/method/type, or a short label such as "imports"' },
      change: { type: "string", enum: ["add", "modify", "remove"] },
      code: { type: "string", description: "Exact final code as it will appear in the file (for remove: the code being deleted)" },
      explanation: { type: "string", description: "Why this code is needed and the constraints it respects (short; per-line detail goes in notes)" },
      line: {
        type: "integer",
        minimum: 1,
        description: "1-based line in the file as it is now. add: the code is inserted before this line (omit to append at the end). modify/remove: first line of the existing code",
      },
      endLine: { type: "integer", minimum: 1, description: "modify/remove: last line (1-based, inclusive) of the existing code being replaced or removed" },
      notes: {
        type: "array",
        description: "One entry per non-trivial line of `code`: what the line does and why it is written that way",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            line: { type: "integer", minimum: 1, description: "1-based line number within `code`" },
            note: { type: "string" },
          },
          required: ["line", "note"],
        },
      },
    },
    required: ["path", "symbol", "change", "code", "explanation"],
  },
} as const;

export const PROPOSE_TOOL_MODEL_NAME = "mcp__omcode_propose";

export const HIGH_INSTRUCTIONS = `OMCode Pair Programming is at level High. The user must understand and approve every piece of code before it exists. They watch each proposal being typed into the file, line by line, with your notes beside each line.
1. Before writing or editing code, call mcp__omcode_propose once per function, method, type, or top-level block you add, change, or remove, in the order you will write them. Put the exact final code in \`code\`. Give \`line\` (and \`endLine\` for modify/remove) using the file's current line numbers so it appears in the right place. In \`notes\`, explain every non-trivial line: what it does and why it is written that way, including the constraints it respects. Keep \`explanation\` to the overall why.
2. Wait for the result. "Approved" means write exactly that code. "Approved with user modifications" means write exactly the code in the result. "Rejected" means rethink with the feedback (it may point at a specific line) and propose again; never write rejected code.
3. Imports/includes and other glue need their own proposal (symbol "imports" or a short label).
4. Then use write/edit as usual. Added lines that no approved proposal contains go to the user for hunk review; rejected hunks come back to you as tool errors with feedback.
5. Files under local:// (plans, notes) are not reviewed.`;

export function parseProposalArgs(raw: unknown): ProposalArgs | string {
  if (!raw || typeof raw !== "object") return "arguments must be an object";
  const r = raw as Record<string, unknown>;
  for (const k of ["path", "symbol", "change", "code", "explanation"]) {
    if (typeof r[k] !== "string") return `missing string argument "${k}"`;
  }
  if (!["add", "modify", "remove"].includes(r.change as string)) return `"change" must be add, modify or remove`;
  const int = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : undefined);
  const notes = Array.isArray(r.notes)
    ? r.notes.flatMap((n) => {
        if (!n || typeof n !== "object") return [];
        const o = n as Record<string, unknown>;
        const line = int(o.line);
        return line !== undefined && typeof o.note === "string" && o.note.trim() ? [{ line, note: o.note.trim() }] : [];
      })
    : undefined;
  return {
    path: r.path as string,
    symbol: r.symbol as string,
    change: r.change as ProposalArgs["change"],
    code: r.code as string,
    explanation: r.explanation as string,
    line: int(r.line),
    endLine: int(r.endLine),
    notes,
  };
}

export const proposalText = {
  approve: (a: ProposalArgs) => `Approved: ${a.symbol} in ${a.path}. Write exactly this code, then propose the next unit.`,
  edit: (a: ProposalArgs, code: string) =>
    `Approved with user modifications: ${a.symbol} in ${a.path}. Write exactly this code instead of your proposal:\n\`\`\`\n${code}\n\`\`\``,
  reject: (a: ProposalArgs, feedback: string) =>
    `Rejected: ${a.symbol} in ${a.path}.\nUser feedback: ${feedback}\nRethink it using the feedback and call mcp__omcode_propose again. Do not write the rejected code.`,
  /** The user objected to a specific line while watching it being typed. */
  objection: (a: ProposalArgs, line: number, text: string, feedback: string) =>
    `Rejected: ${a.symbol} in ${a.path}.\nUser objection on line ${line} of your code (\`${text.trim()}\`): ${feedback}\nRethink it using the feedback and call mcp__omcode_propose again. Do not write the rejected code.`,
  cancelled: (a: ProposalArgs) => `Cancelled: the user stopped the turn. Do not write ${a.symbol}.`,
};

export const isTrivialLine = (line: string): boolean => /^[\s{}()[\];,]*$/.test(line);

function significant(lines: string[]): string[] {
  return lines.map((l) => l.trim()).filter((l) => l && !isTrivialLine(l));
}

interface ApprovedUnit {
  change: ProposalArgs["change"];
  lines: Set<string>;
}

export class ProposalStore {
  private readonly units = new Map<string, ApprovedUnit[]>();

  constructor(private cwd: string) {}

  setCwd(cwd: string): void {
    this.cwd = cwd;
  }

  resolve(p: string): string {
    return path.resolve(this.cwd, p);
  }

  approve(filePath: string, change: ProposalArgs["change"], code: string): void {
    const abs = this.resolve(filePath);
    const lines = new Set(code.split("\n").map((l) => l.trim()).filter(Boolean));
    const list = this.units.get(abs) ?? [];
    list.push({ change, lines });
    this.units.set(abs, list);
  }

  clear(): void {
    this.units.clear();
  }

  /** Ids of hunks whose significant lines are all in approved proposals for the file. */
  covered(filePath: string, hs: Hunk[]): Set<number> {
    const units = this.units.get(this.resolve(filePath)) ?? [];
    if (!units.length) return new Set();
    const added = new Set<string>();
    const removed = new Set<string>();
    for (const u of units) for (const l of u.lines) (u.change === "remove" ? removed : added).add(l);
    const out = new Set<number>();
    for (const h of hs) {
      const plus = significant(h.newLines);
      if (plus.length) {
        if (plus.every((l) => added.has(l))) out.add(h.id);
        continue;
      }
      const minus = significant(h.oldLines);
      if (minus.every((l) => removed.has(l))) out.add(h.id);
    }
    return out;
  }
}
