// Transcript + session metadata for the chat view, fed by omc's session/update stream and local events.
// Tracks which items changed so the view receives small patches.
import type { ConfigOption, SessionUpdate, ToolCallContent, ToolCallUpdateFields } from "../acp/types";
import type { ChatItem, ImageView, Meta, ToolContentView } from "../shared/protocol";
import { EDITOR_CONTEXT_RE } from "./editorContext";
import { GOAL_CONTEXT_RE, HIDDEN_PROMPT_RE } from "../goal";

/** omc's own notes, sent as user messages: a finished background job (src/modes/acp.c displayed_note_content), a session
 *  opened in another folder or moved to one (src/coding/app.c app_announce_switch_folder, prompts/session/move.md) */
const OMC_NOTE_RE = /^(?:Background job \S+ (?:finished|failed|was cancelled)\b|This session now works in `|This session's working directory moved from `)/;

type ToolItem = Extract<ChatItem, { kind: "tool" }>;
type AssistantItem = Extract<ChatItem, { kind: "assistant" }>;
type UserItem = Extract<ChatItem, { kind: "user" }>;

export function initialMeta(): Meta {
  return { busy: false, mode: "default", configOptions: [], todos: [], pairLevel: "off", connection: "starting", queue: [], commands: [] };
}

export function configOptionViews(opts: ConfigOption[] | undefined): Meta["configOptions"] {
  return (opts ?? []).map((o) => ({ id: o.id, name: o.name, currentValue: o.currentValue, options: o.options.map((v) => ({ ...v })) }));
}

function contentViews(content: ToolCallContent[] | undefined): ToolContentView[] {
  const out: ToolContentView[] = [];
  for (const c of content ?? []) {
    if (c.type === "diff") out.push({ type: "diff", path: c.path, oldText: c.oldText ?? null, newText: c.newText ?? "" });
    else if (c.type === "content") {
      const b = c.content;
      if (b.type === "text") {
        // omc sends a bash call's streamed output and then the same text again as the merged result
        const t = b.text.trimEnd();
        if (!out.some((o) => o.type === "text" && o.text.trimEnd() === t)) out.push({ type: "text", text: b.text });
      }
      else if (b.type === "image") out.push({ type: "image", data: b.data, mimeType: b.mimeType });
      else if (b.type === "resource" && b.resource.text) out.push({ type: "text", text: b.resource.text });
      else if (b.type === "resource_link") out.push({ type: "text", text: b.title ?? b.name ?? b.uri });
    }
  }
  return out;
}

export class ChatModel {
  items: ChatItem[] = [];
  meta: Meta = initialMeta();
  private readonly index = new Map<string, number>();
  private dirty = new Set<string>();
  private removed = new Set<string>();
  private metaDirty = false;
  private resetPending = true;
  private seq = 0;
  /** assistant item receiving chunks without a messageId */
  private openAssistant?: string;
  private replayingUserKey?: string;
  /** assistant key → when its current thinking span started; settles into `thinkingMs` when the answer (or the turn) begins */
  private readonly thinkStart = new Map<string, number>();
  /** replayed user messages that were OMCode's own hidden prompts */
  private readonly hiddenUser = new Set<string>();
  /** toolCallId → card key; providers may reuse call ids across turns, so a finished card is never reused */
  private readonly toolKeys = new Map<string, string>();

  nextKey(prefix: string): string {
    return `${prefix}:${++this.seq}`;
  }

  get(key: string): ChatItem | undefined {
    const i = this.index.get(key);
    return i === undefined ? undefined : this.items[i];
  }

  upsert(item: ChatItem): void {
    const i = this.index.get(item.key);
    if (i === undefined) {
      this.index.set(item.key, this.items.length);
      this.items.push(item);
    } else this.items[i] = item;
    this.removed.delete(item.key);
    this.dirty.add(item.key);
  }

  remove(key: string): void {
    const i = this.index.get(key);
    if (i === undefined) return;
    this.items.splice(i, 1);
    this.index.clear();
    this.items.forEach((it, j) => this.index.set(it.key, j));
    this.dirty.delete(key);
    this.removed.add(key);
  }

  /** Mutate an existing item in place and mark it dirty. */
  update<K extends ChatItem["kind"]>(key: string, kind: K, f: (it: Extract<ChatItem, { kind: K }>) => void): void {
    const it = this.get(key);
    if (!it || it.kind !== kind) return;
    f(it as Extract<ChatItem, { kind: K }>);
    this.dirty.add(key);
  }

  setMeta(patch: Partial<Meta>): void {
    Object.assign(this.meta, patch);
    this.metaDirty = true;
  }

  clear(): void {
    this.items = [];
    this.index.clear();
    this.dirty.clear();
    this.removed.clear();
    this.openAssistant = undefined;
    this.replayingUserKey = undefined;
    this.toolKeys.clear();
    this.thinkStart.clear();
    this.hiddenUser.clear();
    this.resetPending = true;
  }

  /** Ends streaming state of the open assistant message (turn end, tool call, user message). */
  closeAssistant(): void {
    if (this.openAssistant) {
      this.settleThinking(this.openAssistant);
      this.update(this.openAssistant, "assistant", (a) => (a.streaming = false));
    }
    this.openAssistant = undefined;
  }

  /** Replayed history arrives in one burst, so sub-second spans are not shown as a duration. */
  private settleThinking(key: string): void {
    const start = this.thinkStart.get(key);
    if (start === undefined) return;
    this.thinkStart.delete(key);
    const ms = Date.now() - start;
    if (ms >= 1000) this.update(key, "assistant", (a) => (a.thinkingMs = (a.thinkingMs ?? 0) + ms));
  }

  addUser(text: string, images: ImageView[]): string {
    this.closeAssistant();
    const key = this.nextKey("u");
    this.upsert({ kind: "user", key, text, images });
    return key;
  }

  notice(level: "info" | "warning" | "error", text: string, actions?: Extract<ChatItem, { kind: "notice" }>["actions"]): string {
    this.closeAssistant();
    const key = this.nextKey("n");
    this.upsert({ kind: "notice", key, level, text, actions });
    return key;
  }

  /** Pending view changes since the last call; a full reset after clear(). */
  take(): { reset: true; items: ChatItem[]; meta: Meta } | { reset: false; upserts: ChatItem[]; removes: string[]; meta?: Meta } | undefined {
    if (this.resetPending) {
      this.resetPending = false;
      this.dirty.clear();
      this.removed.clear();
      this.metaDirty = false;
      return { reset: true, items: this.items.slice(), meta: { ...this.meta } };
    }
    if (!this.dirty.size && !this.removed.size && !this.metaDirty) return undefined;
    const upserts = [...this.dirty].map((k) => this.get(k)).filter((x): x is ChatItem => !!x);
    const removes = [...this.removed];
    const meta = this.metaDirty ? { ...this.meta } : undefined;
    this.dirty.clear();
    this.removed.clear();
    this.metaDirty = false;
    return { reset: false, upserts, removes, meta };
  }

  forceReset(): void {
    this.resetPending = true;
  }

  apply(u: SessionUpdate, live = false): void {
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        this.replayingUserKey = undefined;
        const text = u.content.type === "text" ? u.content.text : "";
        if (!text) return;
        const key = u.messageId ? `a:${u.messageId}` : (this.openAssistant ?? this.nextKey("a"));
        let it = this.get(key) as AssistantItem | undefined;
        if (!it) {
          if (this.openAssistant && this.openAssistant !== key) this.closeAssistant();
          it = { kind: "assistant", key, text: "", thinking: "", streaming: true };
          this.upsert(it);
        }
        this.openAssistant = key;
        this.update(key, "assistant", (a) => {
          if (u.sessionUpdate === "agent_message_chunk") a.text += text;
          else a.thinking += text;
          a.streaming = true;
        });
        if (u.sessionUpdate === "agent_message_chunk") this.settleThinking(key);
        else if (!this.thinkStart.has(key)) this.thinkStart.set(key, Date.now());
        return;
      }
      case "user_message_chunk": {
        if (u.content.type === "text" && OMC_NOTE_RE.test(u.content.text)) {
          this.closeAssistant();
          this.notice("info", u.content.text);
          return;
        }
        // While a turn runs, omc (19.8.11 and newer) also sends back the prompt OMCode just sent and the text of every
        // tool result. Both are on screen already, as the user's message and as the tool's card.
        if (live) return;
        this.closeAssistant();
        const key = u.messageId ? `r:${u.messageId}` : (this.replayingUserKey ?? this.nextKey("r"));
        // prompts OMCode sent on its own (goal continuations, the guided-goal interview) stay out of the transcript
        if (this.hiddenUser.has(key) || (u.content.type === "text" && HIDDEN_PROMPT_RE.test(u.content.text))) {
          this.hiddenUser.add(key);
          this.replayingUserKey = key;
          return;
        }
        if (!this.get(key)) this.upsert({ kind: "user", key, text: "", images: [] });
        this.replayingUserKey = key;
        this.update(key, "user", (m: UserItem) => {
          if (u.content.type === "text") {
            // the date/open-file and goal context OMCode attaches to messages are for the model, not the transcript
            const text = u.content.text.replace(EDITOR_CONTEXT_RE, "\n\n").replace(GOAL_CONTEXT_RE, "\n\n").trim();
            if (text) m.text = m.text ? `${m.text}\n\n${text}` : text;
          }
          else if (u.content.type === "image") m.images.push({ data: u.content.data, mimeType: u.content.mimeType });
        });
        return;
      }
      case "tool_call":
      case "tool_call_update":
        this.applyTool(u);
        return;
      case "plan":
        this.setMeta({ todos: u.entries.map((e) => ({ content: e.content, status: e.status })) });
        return;
      case "available_commands_update":
        this.setMeta({
          commands: u.availableCommands.map((c) => ({ name: c.name, description: c.description, hint: c.input?.hint, source: "omc" as const })),
        });
        return;
      case "current_mode_update":
        this.setMeta({ mode: u.currentModeId });
        return;
      case "config_option_update": {
        const opts = configOptionViews(u.configOptions);
        this.setMeta({ configOptions: opts, mode: opts.find((o) => o.id === "mode")?.currentValue ?? this.meta.mode });
        return;
      }
      case "usage_update":
        this.setMeta({ usage: { used: u.used ?? 0, size: u.size ?? 0, costUSD: u.cost?.amount } });
        return;
      case "session_info_update":
        if (u.title !== undefined) this.setMeta({ title: u.title });
        return;
    }
  }

  private applyTool(u: ToolCallUpdateFields & { sessionUpdate: "tool_call" | "tool_call_update" }): void {
    this.replayingUserKey = undefined;
    let key = this.toolKeys.get(u.toolCallId) ?? `t:${u.toolCallId}`;
    let it = this.get(key) as ToolItem | undefined;
    if (it && u.sessionUpdate === "tool_call" && (it.status === "completed" || it.status === "failed")) {
      key = this.nextKey(`t:${u.toolCallId}`);
      it = undefined;
    }
    this.toolKeys.set(u.toolCallId, key);
    if (!it) {
      this.closeAssistant();
      it = {
        kind: "tool",
        key,
        toolCallId: u.toolCallId,
        name: u.name ?? "",
        title: u.title ?? u.name ?? "tool",
        toolKind: u.kind ?? "other",
        status: u.status ?? "pending",
        rawInput: u.rawInput ?? {},
        content: [],
        locations: [],
      };
      this.upsert(it);
    }
    this.update(key, "tool", (t) => {
      if (u.name) t.name = u.name;
      if (u.title) t.title = u.title;
      if (u.kind) t.toolKind = u.kind;
      if (u.status) t.status = u.status;
      if (u.rawInput) t.rawInput = u.rawInput;
      if (u.content) {
        const cmd = typeof t.rawInput.command === "string" ? `$ ${t.rawInput.command}` : undefined;
        t.content = contentViews(u.content).filter((c) => !(c.type === "text" && cmd && c.text.trim() === cmd));
      }
      if (u.locations) t.locations = u.locations.map((l) => ({ path: l.path, line: l.line }));
    });
  }

  tool(toolCallId: string): ToolItem | undefined {
    const it = this.get(this.toolKeys.get(toolCallId) ?? `t:${toolCallId}`);
    return it?.kind === "tool" ? it : undefined;
  }

  /** Most recent tool card matching a predicate (newest first). */
  findTool(pred: (t: ToolItem) => boolean): ToolItem | undefined {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i];
      if (it.kind === "tool" && pred(it)) return it;
    }
    return undefined;
  }

  lastAssistantText(): string {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i];
      if (it.kind === "assistant" && it.text) return it.text;
    }
    return "";
  }
}
