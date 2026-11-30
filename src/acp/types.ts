// Wire shapes of omc's Agent Client Protocol endpoint (`omc acp`, ohmyc src/modes/acp.c).

export interface ConfigOptionValue {
  value: string;
  name: string;
  description?: string;
}

export interface ConfigOption {
  id: string; // "mode" | "model" | "thinking"
  name: string;
  category?: string;
  type: "select";
  currentValue: string;
  options: ConfigOptionValue[];
}

export interface SessionModes {
  availableModes: { id: string; name: string; description?: string }[];
  currentModeId: string;
}

export interface InitializeResult {
  protocolVersion: number;
  agentInfo?: { name: string; title?: string; version?: string };
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean; embeddedContext?: boolean; audio?: boolean };
    sessionCapabilities?: Record<string, unknown>;
  };
  authMethods?: { id: string; name: string; description?: string }[];
}

export interface NewSessionResult {
  sessionId: string;
  configOptions?: ConfigOption[];
  modes?: SessionModes;
}

export interface LoadSessionResult {
  configOptions?: ConfigOption[];
  modes?: SessionModes;
}

export interface SessionListEntry {
  sessionId: string;
  cwd: string;
  title?: string;
  updatedAt?: string;
  _meta?: { messageCount?: number; size?: number };
}

export interface SessionListResult {
  sessions: SessionListEntry[];
  nextCursor?: string;
}

export type StopReason = "end_turn" | "cancelled" | "max_tokens" | "refusal";

export interface PromptResult {
  stopReason: StopReason;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number; cachedReadTokens?: number; cachedWriteTokens?: number };
}

export interface SteeringResult {
  outcome: "injected" | "promptRequired";
  queue?: "steering" | "followUp";
}

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string; uri?: string }
  | { type: "resource"; resource: { uri: string; text?: string; blob?: string; mimeType?: string } }
  | { type: "resource_link"; uri: string; name?: string; title?: string }
  | { type: "audio"; data: string; mimeType: string };

export interface McpServerStdio {
  name: string;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
}

export type ToolKind = "read" | "edit" | "delete" | "move" | "execute" | "search" | "fetch" | "think" | "other";
export type ToolStatus = "pending" | "in_progress" | "completed" | "failed";

export type ToolCallContent =
  | { type: "diff"; path: string; oldText: string | null; newText?: string }
  | { type: "content"; content: ContentBlock }
  | { type: "terminal"; terminalId: string };

export interface ToolLocation {
  path: string;
  line?: number;
}

export interface ToolCallUpdateFields {
  toolCallId: string;
  name?: string;
  title?: string;
  kind?: ToolKind;
  status?: ToolStatus;
  rawInput?: Record<string, unknown>;
  rawOutput?: { content?: unknown; details?: Record<string, unknown> } | unknown;
  content?: ToolCallContent[];
  locations?: ToolLocation[];
}

export interface PlanEntry {
  content: string;
  priority?: string;
  status: "pending" | "in_progress" | "completed";
}

export interface AvailableCommand {
  name: string;
  description?: string;
  input?: { hint?: string } | null;
}

export type SessionUpdate =
  | { sessionUpdate: "agent_message_chunk"; content: ContentBlock; messageId?: string }
  | { sessionUpdate: "agent_thought_chunk"; content: ContentBlock; messageId?: string }
  | { sessionUpdate: "user_message_chunk"; content: ContentBlock; messageId?: string }
  | ({ sessionUpdate: "tool_call" } & ToolCallUpdateFields)
  | ({ sessionUpdate: "tool_call_update" } & ToolCallUpdateFields)
  | { sessionUpdate: "plan"; entries: PlanEntry[] }
  | { sessionUpdate: "available_commands_update"; availableCommands: AvailableCommand[] }
  | { sessionUpdate: "current_mode_update"; currentModeId: string }
  | { sessionUpdate: "config_option_update"; configOptions: ConfigOption[] }
  | { sessionUpdate: "usage_update"; size?: number; used?: number; cost?: { amount: number; currency: string } }
  | { sessionUpdate: "session_info_update"; title?: string; updatedAt?: string };

export interface SessionNotification {
  sessionId: string;
  update: SessionUpdate;
}

export interface CompactionNotification {
  sessionId: string;
  reason?: string;
  action?: string;
  aborted?: boolean;
  willRetry?: boolean;
  skipped?: boolean;
  errorMessage?: string;
  tokensBefore?: number;
}

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

export interface PermissionRequest {
  sessionId: string;
  toolCall: ToolCallUpdateFields;
  options: PermissionOption[];
}

export type PermissionResponse =
  | { outcome: { outcome: "selected"; optionId: string } }
  | { outcome: { outcome: "cancelled" } };

export interface JsonSchemaProperty {
  type?: string;
  title?: string;
  description?: string;
  enum?: string[];
  oneOf?: { const: string; title?: string }[];
  items?: { anyOf?: { const: string; title?: string }[]; enum?: string[]; type?: string };
  default?: unknown;
  minimum?: number;
  maximum?: number;
}

export interface ElicitationRequest {
  mode?: "form";
  sessionId: string;
  message: string;
  requestedSchema: {
    type: "object";
    properties: Record<string, JsonSchemaProperty>;
    required?: string[];
  };
}

export type ElicitationResponse = { action: "accept"; content: Record<string, unknown> } | { action: "cancel" } | { action: "decline" };

export interface FsReadRequest {
  sessionId: string;
  path: string;
  line?: number;
  limit?: number;
}

export interface FsWriteRequest {
  sessionId: string;
  path: string;
  content: string;
}
