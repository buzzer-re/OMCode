// Messages between the extension host and the chat webview. Types only: this file is compiled into both
// sides (src/ and webview/), so it must never contain runtime code.

export type PairLevel = "off" | "simple" | "medium" | "high";
export type Connection = "starting" | "ready" | "crashed" | "tui" | "nofolder" | "noomc" | "stopped";

export interface ConfigOptionView {
  id: string;
  name: string;
  currentValue: string;
  options: { value: string; name: string; description?: string }[];
}

export interface TodoView {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export interface CommandView {
  name: string;
  description?: string;
  hint?: string;
  /** "omc": sent to omc as prompt text; "local": handled by OMCode */
  source: "omc" | "local";
}

export interface Meta {
  title?: string;
  sessionId?: string;
  cwd?: string;
  cwdLabel?: string;
  busy: boolean;
  mode: string; // "default" | "plan"
  configOptions: ConfigOptionView[];
  usage?: { used: number; size: number; costUSD?: number };
  todos: TodoView[];
  pairLevel: PairLevel;
  omcVersion?: string;
  connection: Connection;
  connectionDetail?: string;
  queue: string[];
  compacting?: string;
  commands: CommandView[];
  /** goal mode (OMCode runs it over ACP; see src/goal.ts) */
  goal?: GoalView;
}

export interface GoalView {
  objective: string;
  status: "active" | "paused" | "budget-limited" | "complete" | "dropped";
  tokensUsed: number;
  tokenBudget: number;
  timeUsedSeconds: number;
  continuations: number;
}

export type ToolContentView =
  | { type: "diff"; path: string; oldText: string | null; newText: string }
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface ImageView {
  data: string; // base64
  mimeType: string;
  name?: string;
}

export interface HunkView {
  id: number;
  oldStart: number;
  oldLines: string[];
  newStart: number;
  newLines: string[];
  state: "pending" | "approved" | "rejected";
  comment: string;
  /** High: approved automatically because an approved proposal contains its lines */
  auto: boolean;
}

export interface Action {
  label: string;
  command: string;
  args?: unknown[];
}

export type ChatItem =
  | { kind: "user"; key: string; text: string; images: ImageView[]; queued?: boolean }
  | {
      kind: "assistant";
      key: string;
      text: string;
      thinking: string;
      /** how long it thought, when it was observed live (not on replay) */
      thinkingMs?: number;
      streaming: boolean;
    }
  | {
      kind: "tool";
      key: string;
      toolCallId: string;
      name: string;
      title: string;
      toolKind: string;
      status: "pending" | "in_progress" | "completed" | "failed";
      rawInput: Record<string, unknown>;
      content: ToolContentView[];
      locations: { path: string; line?: number }[];
    }
  | { kind: "notice"; key: string; level: "info" | "warning" | "error"; text: string; actions?: Action[] }
  | {
      kind: "permission";
      key: string;
      requestKey: string;
      title: string;
      command?: string;
      options: { optionId: string; name: string; kind: string }[];
      pair: boolean;
      state: "pending" | "answered" | "cancelled";
      answer?: string;
    }
  | {
      kind: "elicitation";
      key: string;
      requestKey: string;
      message: string;
      fields: FormField[];
      state: "pending" | "submitted" | "cancelled";
    }
  | {
      kind: "planReview";
      key: string;
      requestKey: string;
      message: string;
      planPath?: string;
      state: "pending" | "approved" | "refined" | "cancelled";
    }
  | {
      kind: "review";
      key: string;
      reviewId: number;
      path: string;
      relPath: string;
      granularity: "file" | "hunk";
      created: boolean;
      hunks: HunkView[];
      subtitle?: string;
      state: "pending" | "approved" | "rejected" | "partial" | "stopped";
      comment: string;
      /** typed into the real file (false: shown in a read-only proposed copy) */
      inline: boolean;
    }
  | {
      kind: "proposal";
      key: string;
      proposalId: number;
      path: string;
      relPath: string;
      symbol: string;
      change: string;
      code: string;
      explanation: string;
      language: string;
      state: "pending" | "approved" | "edited" | "rejected" | "cancelled";
      feedback?: string;
      rev: number;
      /** 1-based line in the file where it is staged */
      line?: number;
      notes: { line: number; note: string }[];
      /** live in the editor: typed lines / total */
      live: boolean;
      typed: number;
      total: number;
      typing: boolean;
      paused: boolean;
      /** playback multiplier (1x / 3x) */
      speed: number;
      /** the user is editing the staged code in the editor */
      editing: boolean;
      /** note of the line just typed */
      caption?: string;
      /** lines that changed since the previous revision */
      changed: number;
      /** waiting behind another proposal */
      queued: boolean;
      /** why it is not shown in the editor (e.g. unsaved changes) */
      notLive?: string;
    }
  | { kind: "changes"; key: string; files: { path: string; relPath: string; added: number; removed: number }[] };

export type FormField =
  | { kind: "radio"; name: string; title: string; options: { value: string; label: string }[]; value: string; required: boolean }
  | { kind: "checkboxes"; name: string; title: string; options: { value: string; label: string }[]; value: string[]; required: boolean }
  | { kind: "checkbox"; name: string; title: string; value: boolean }
  | { kind: "yesno"; name: string; title: string; description?: string }
  | { kind: "number"; name: string; title: string; value: number | ""; min?: number; max?: number; integer: boolean; required: boolean }
  | { kind: "text"; name: string; title: string; description?: string; value: string; required: boolean; other: boolean };

export type HostMessage =
  | { type: "reset"; items: ChatItem[]; meta: Meta }
  | { type: "patch"; upserts: ChatItem[]; removes: string[]; meta?: Meta }
  | { type: "focusComposer" }
  | { type: "insertText"; text: string }
  | { type: "addAttachment"; attachment: Attachment }
  | { type: "fileMatches"; requestId: number; files: string[] }
  | { type: "hubOpen"; tab: HubTab }
  | { type: "hubData"; data: HubData };

// ───────────── Hub (models, usage, providers), fed by omc's CLI (`models/usage/config --json`, RPC login list) ─────────────

export type HubTab = "models" | "usage" | "providers";

export interface HubModel {
  selector: string;
  provider: string;
  name: string;
  contextWindow: number | null;
  maxTokens: number | null;
  reasoning: boolean;
  thinking: string[] | null;
  image: boolean;
  /** $ per 1M tokens; undefined when the catalog has no price */
  cost?: { input: number; output: number };
}

export interface HubLimit {
  label: string;
  window?: string;
  resetsAt?: number;
  /** 0..1 */
  used?: number;
  amount?: string;
  status?: "ok" | "warning" | "exhausted";
}

export interface HubUsageReport {
  provider: string;
  account?: string;
  plan?: string;
  fetchedAt: number;
  limits: HubLimit[];
  notes: string[];
}

export interface HubProvider {
  id: string;
  name: string;
  authenticated: boolean;
}

export interface HubCredential {
  id: string;
  type: "oauth" | "api_key" | string;
  email?: string;
  expires?: number;
}

export type HubData =
  | { part: "models"; models: HubModel[]; roles: Record<string, string> }
  | { part: "usage"; reports: HubUsageReport[]; unreported: { provider: string; type: string; account?: string }[]; generatedAt: number }
  | { part: "providers"; providers: HubProvider[]; credentials: HubCredential[] }
  | { part: "models" | "usage" | "providers"; error: string };

export type HubRequest =
  | { op: "load"; part: HubTab; refresh?: boolean }
  | { op: "useModel"; selector: string }
  | { op: "setRole"; role: string; selector: string }
  | { op: "login"; provider: string }
  | { op: "logout"; provider: string };

export type Attachment =
  | { kind: "image"; data: string; mimeType: string; name: string }
  | { kind: "resource"; uri: string; text: string; label: string };

export type ReviewDecision =
  | { op: "hunk"; hunkId: number; decision: "approve" | "reject"; comment?: string }
  | { op: "approveAll" }
  | { op: "rejectAll"; comment?: string }
  | { op: "submit" }
  | { op: "openDiff" };

export type ProposalDecision =
  | { op: "approve" }
  | { op: "edit"; code: string }
  | { op: "reject"; feedback: string }
  | { op: "editInPlace" }
  | { op: "pause" }
  | { op: "resume" }
  | { op: "skip" }
  | { op: "rewind" }
  | { op: "reveal" }
  | { op: "speed"; factor: number };

export type WebviewMessage =
  | { type: "ready" }
  | { type: "send"; text: string; attachments: Attachment[] }
  | { type: "cancel" }
  | { type: "dequeue" }
  | { type: "setConfig"; configId: string; value: string }
  | { type: "permission"; requestKey: string; optionId: string }
  | { type: "elicitation"; requestKey: string; action: "accept" | "cancel"; content?: Record<string, unknown> }
  | { type: "planReview"; requestKey: string; choice: "approve" | "refine"; feedback: string }
  | { type: "review"; reviewId: number; decision: ReviewDecision }
  | { type: "proposal"; proposalId: number; decision: ProposalDecision }
  | { type: "openFile"; path: string; line?: number }
  | { type: "openDiff"; toolCallId: string }
  | { type: "openUrl"; url: string }
  | { type: "command"; command: string; args?: unknown[] }
  | { type: "copy"; text: string }
  | { type: "findFiles"; requestId: number; query: string }
  | { type: "pickImage" }
  | { type: "hub"; request: HubRequest }
  | { type: "error"; message: string };
