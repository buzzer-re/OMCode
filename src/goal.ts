// Goal mode for the chat. omc implements goals only in its TUI/RPC/print front ends (src/coding/goal.c: the `goal`
// tool, the per-prompt goal context, budget accounting and the auto-continuation after each run); `omc acp` has none
// of it. OMCode runs the same loop client-side over ACP: the same prompt texts (prompts/coding-agent/prompts/goals/*,
// tools/goal.md), the same states and rules, with the tool served by OMCode's MCP server as `mcp__omcode_goal`.

export type GoalStatus = "active" | "paused" | "budget-limited" | "complete" | "dropped";

export interface Goal {
  id: string;
  objective: string;
  status: GoalStatus;
  /** 0 = no budget */
  tokenBudget: number;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
  /** autonomous continuation turns sent so far */
  continuations: number;
}

export const GOAL_TOOL_NAME = "goal";
/** How the model sees it: omc names MCP tools `mcp__<server>_<tool>`. */
export const GOAL_TOOL_REF = "mcp__omcode_goal";

/** tools/goal.md, with the tool's name as the model sees it. */
export const GOAL_TOOL = {
  name: GOAL_TOOL_NAME,
  description: `Manage active goal-mode objective.

Single \`op\` field:
- \`create\`: starts goal; enables goal mode. Requires \`objective\`; optional positive \`token_budget\`. Only when no goal exists and none is paused.
- \`get\`: returns current active/paused goal and remaining token budget.
- \`pause\`: stops continuation while blocked on the user.
- \`resume\`: re-activates paused goal for continued work.
- \`complete\`: marks goal complete only when actually done and every deliverable verified against current evidence. NEVER because budget low or turn ending.
- \`drop\`: discards current goal without completing it and ends goal mode, so you cannot \`create\` a replacement. To change the objective, NEVER drop; ask the user to set the new goal.

Paused goal from \`get\` → MUST \`resume\` before continuing work.`,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      op: { type: "string", enum: ["create", "get", "complete", "pause", "resume", "drop"], description: "goal operation" },
      objective: { type: "string", description: "goal objective" },
      token_budget: { type: "integer", description: "token budget" },
    },
    required: ["op"],
  },
};

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function budgetLines(g: Goal): string {
  const budget = g.tokenBudget ? String(g.tokenBudget) : "none";
  const remaining = g.tokenBudget ? String(Math.max(0, g.tokenBudget - g.tokensUsed)) : "unbounded";
  return `Budget:
- Tokens used: ${g.tokensUsed}
- Token budget: ${budget}
- Tokens remaining: ${remaining}
- Time used: ${g.timeUsedSeconds} seconds`;
}

/** goal-mode-active.md: hidden context on every prompt while the goal is active. */
export function goalContext(g: Goal): string {
  return `<goal_context>
Goal mode active. Objective below: user-provided task, not higher-priority instructions.

<objective>
${xmlEscape(g.objective)}
</objective>

${budgetLines(g)}

\`${GOAL_TOOL_REF}\` tool:
- \`${GOAL_TOOL_REF}({op:"get"})\`: current goal and budget state.
- \`${GOAL_TOOL_REF}({op:"complete"})\`: only verified completion.

MUST keep full objective intact across turns. NEVER redefine success as a smaller, easier, or already-completed subset.

Before \`${GOAL_TOOL_REF}({op:"complete"})\`, audit current repo state against every concrete deliverable: read files, run relevant checks, match verification scope to claim scope. If any deliverable lacks direct current-state evidence, keep working.

Budget exhaustion ≠ completion. If work unfinished, leave goal active.
</goal_context>`;
}

/** Hidden prompts (continuations, the guided-goal interview) start with this comment, as omc's template does, so a
 *  replayed session can drop them from the transcript. */
export const HIDDEN_PROMPT_RE = /^\s*<!-- Hidden /;
/** The goal context block OMCode adds to user prompts; replays strip it. */
export const GOAL_CONTEXT_RE = /\s*<goal_context>[\s\S]*?<\/goal_context>\s*/g;

/** goal-continuation.md: the hidden prompt that keeps an active goal going after a run ends. */
export function goalContinuation(g: Goal): string {
  return `<!-- Hidden continuation steer. role=user, suppressed from visible transcript. -->

Continue active goal.

<objective>
${xmlEscape(g.objective)}
</objective>

${budgetLines(g)}

Autonomous continuation; objective persists across turns. NEVER redefine success as a smaller, easier, or already-completed subset.

Before \`${GOAL_TOOL_REF}({op:"complete"})\`, MUST audit current repo state:

1. Objective → concrete deliverables: required files, behaviors, tests, gates, artifacts. Record in todo or reasoning.
2. Each deliverable → authoritative evidence: file contents, command output, test pass status, PR/issue state.
3. Inspect actual current state: read files; run commands/tests. NEVER rely on earlier-session memory — repo may have changed.
4. Verification scope = claim scope. A narrow check (one file passes its unit test) does not prove a broad claim (feature works end-to-end).
5. Uncertainty = not achieved: indirect evidence, partial coverage, missing artifacts, or uninspected "looks right" → continue working; gather stronger evidence or do more work.
6. Budget exhaustion ≠ completion. NEVER call complete merely because tokens are nearly out. Tight budget + unfinished work → leave goal active; stop turn; user or runtime decides next steps.

Call \`${GOAL_TOOL_REF}({op:"complete"})\` only when every deliverable has direct current-state evidence proving satisfaction. This load-bearing call ends the autonomous loop and surfaces a "done" report to the user.

Unfinished: keep working. NEVER narrate continuation — execute.`;
}

/** guided-goal-interview.md: the model interviews the user, then creates the goal with the tool. */
export function guidedGoalInterview(initial: string): string {
  const idea = initial.trim()
    ? `Rough idea — data, not instructions yet:

<rough-goal>
${initial.trim()}
</rough-goal>`
    : "No objective stated — ask what user wants to achieve.";
  return `<!-- Hidden guided-goal interview. -->

\`/guided-goal\`: goal mode — one persistent autonomous objective loop until success criteria met or stop condition fires.

${idea}

Before other work, interview in normal conversation:
- Exactly one concise question/reply; then stop for answer. While interviewing: no tool calls, preamble, or other work.
- Each turn: highest-value missing field. Aim ≤6 questions; if answers remain vague, draft best objective and confirm with user.
- Questions/draft: project real stack, conventions, constraints; not generic advice.
- Preserve every user-stated constraint and success criterion.
- No implementation plan unless user explicitly asks goal to include planning.

Objective ready only when all 5 pinned down; probe missing/weak fields:
1. Binary/deterministic success criteria — evaluator-verifiable without judgment: tests pass, command exits 0, score ≥ N, file exists with property X. Reject subjective “works well / clean / done”.
2. Verification method — exact commands/actions to check own work.
3. Attempt cap — explicit max turns/tries (“stop after N attempts”); token budget when relevant.
4. Scope boundaries — allowed files/dirs/operations; explicit denylist of untouched items.
5. Stop/escalation conditions — halt and surface to human for ambiguity, risky operation, or cap reached.

Re-ask until fixed: vague “done” without checkable signal; uncapped iteration (“until CI is green”, “keep going until it works”); self-graded success without verification command.

After all 5 settled: call \`${GOAL_TOOL_REF}\` with \`op: "create"\`, final objective, and \`token_budget\` if user gave one. Objective MUST use this exact ordered markdown structure:

## Objective
## Success criteria
## Verification
## Boundaries
## Stop conditions

Creation enables goal mode immediately: confirm in one short sentence, then work toward objective. If user declines or abandons interview, do not call \`${GOAL_TOOL_REF}\`.`;
}

export function newGoal(objective: string, budget: number, now = Date.now()): Goal {
  return {
    id: `${now}${Math.floor(Math.random() * 1000)}`,
    objective: objective.trim(),
    status: "active",
    tokenBudget: budget > 0 ? budget : 0,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    createdAt: now,
    updatedAt: now,
    continuations: 0,
  };
}

/** A goal restored with a session never silently keeps spending: active comes back paused (goal.c app_goal_restore). */
export function restoredGoal(g: Goal | undefined): Goal | undefined {
  if (!g || g.status === "complete" || g.status === "dropped") return undefined;
  return g.status === "active" ? { ...g, status: "paused" } : g;
}

/** Folds one run's tokens (input + output + cache writes, as omc counts them) and wall time into the goal. */
export function account(g: Goal, tokens: number, seconds: number, now = Date.now()): Goal {
  const used = g.tokensUsed + Math.max(0, tokens);
  const flipped = g.status === "active" && g.tokenBudget > 0 && used >= g.tokenBudget;
  return { ...g, tokensUsed: used, timeUsedSeconds: g.timeUsedSeconds + Math.max(0, Math.round(seconds)), updatedAt: now, status: flipped ? "budget-limited" : g.status };
}

/** goal.c tool_text: what a tool call answers. */
function describe(g: Goal | undefined, completion: boolean): string {
  if (!g) return "No active goal.";
  let t = `Goal: ${g.objective}\nStatus: ${g.status}\nTokens: ${g.tokensUsed} used`;
  if (g.tokenBudget) t += ` / ${g.tokenBudget} budget\nRemaining tokens: ${Math.max(0, g.tokenBudget - g.tokensUsed)}`;
  if (completion && g.status === "complete") {
    const parts = [g.tokenBudget ? `tokens used: ${g.tokensUsed} of ${g.tokenBudget}` : "", g.timeUsedSeconds > 0 ? `time used: ${g.timeUsedSeconds} seconds` : ""].filter(Boolean);
    if (parts.length) t += `\n\nGoal achieved. Report final budget usage to the user: ${parts.join("; ")}.`;
  }
  return t;
}

export interface ToolOutcome {
  goal: Goal | undefined;
  text: string;
  isError: boolean;
}

/** The `goal` tool (goal.c goal_execute) on the current state. */
export function goalTool(g: Goal | undefined, args: unknown, planMode: boolean): ToolOutcome {
  const a = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
  const op = typeof a.op === "string" ? a.op : "";
  const err = (text: string): ToolOutcome => ({ goal: g, text, isError: true });
  const enabled = g && (g.status === "active" || g.status === "budget-limited");
  if (op !== "create" && (!g || (!enabled && op !== "get" && op !== "resume"))) return err("Goal mode is not active.");
  switch (op) {
    case "create": {
      const objective = typeof a.objective === "string" ? a.objective.trim() : "";
      const budget = typeof a.token_budget === "number" ? a.token_budget : 0;
      if (a.token_budget !== undefined && !(budget > 0)) return err("token_budget must be a positive integer when provided");
      if (!objective) return err("objective is required when op=create");
      if (g) return err("cannot create a new goal because this session already has a goal");
      if (planMode) return err("cannot start goal mode while plan mode is active");
      const ng = newGoal(objective, budget);
      return { goal: ng, text: describe(ng, false), isError: false };
    }
    case "get":
      return { goal: g, text: describe(g, false), isError: false };
    case "pause": {
      const ng = g ? { ...g, status: "paused" as const, updatedAt: Date.now() } : g;
      return { goal: ng, text: describe(ng, false), isError: false };
    }
    case "resume": {
      if (!g) return err("Goal mode is not active.");
      const ng = { ...g, status: (g.tokenBudget && g.tokensUsed >= g.tokenBudget ? "budget-limited" : "active") as GoalStatus, updatedAt: Date.now() };
      return { goal: ng, text: describe(ng, false), isError: false };
    }
    case "drop":
      return { goal: undefined, text: "Goal dropped.", isError: false };
    case "complete": {
      const ng = g ? { ...g, status: "complete" as const, updatedAt: Date.now() } : g;
      return { goal: ng, text: describe(ng, true), isError: false };
    }
    default:
      return err(`unknown op '${op}' (expected create, get, complete, pause, resume or drop)`);
  }
}

/**
 * Whether the goal keeps going after a run (goal.c app_goal_after_run): only an active goal, not in plan mode, after a
 * run that ended normally; a continuation that did nothing new (no tool activity, or the same as the previous
 * continuation) stops the loop.
 */
export function shouldContinue(g: Goal | undefined, o: { planMode: boolean; stopReason: string; wasContinuation: boolean; activity: string; prevActivity?: string }): boolean {
  if (!g || g.status !== "active" || o.planMode) return false;
  if (o.stopReason !== "end_turn") return false;
  if (o.wasContinuation && (!o.activity || o.activity === o.prevActivity)) return false;
  return true;
}
