// JSONL record types observed in ~/.claude/projects/*/[session].jsonl

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  cache_creation?: {
    ephemeral_5m_input_tokens: number;
    ephemeral_1h_input_tokens: number;
  };
  service_tier?: string;
}

export interface TextContent {
  type: "text";
  text: string;
}

export interface ThinkingContent {
  type: "thinking";
  thinking: string;
}

export interface ToolUseContent {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultContent {
  type: "tool_result";
  tool_use_id: string;
  content: string;
  is_error?: boolean;
}

export type ContentBlock =
  | TextContent
  | ThinkingContent
  | ToolUseContent
  | ToolResultContent;

export interface AssistantMessage {
  model: string;
  id: string;
  type: "message";
  role: "assistant";
  content: ContentBlock[];
  stop_reason: string | null;
  stop_sequence: string | null;
  usage: TokenUsage;
}

export interface UserMessage {
  role: "user";
  content: string | ContentBlock[];
}

export interface BaseRecord {
  type: string;
  sessionId: string;
  uuid: string;
  parentUuid: string | null;
  timestamp: string;
  cwd: string;
  version?: string;
  gitBranch?: string;
  isSidechain: boolean;
  userType?: string;
}

export interface UserRecord extends BaseRecord {
  type: "user";
  message: UserMessage;
  isMeta?: boolean;
  slug?: string;
  toolUseResult?: string;
  thinkingMetadata?: {
    level: string;
    disabled: boolean;
    triggers?: unknown;
  };
}

export interface AssistantRecord extends BaseRecord {
  type: "assistant";
  message: AssistantMessage;
  requestId: string;
}

export interface SystemRecord extends BaseRecord {
  type: "system";
  message: {
    role: "user";
    content: string;
  };
  subtype?: "api_error" | "local_command" | "compact_boundary";
  retryAttempt?: number;
  retryInMs?: number;
  maxRetries?: number;
  compactMetadata?: {
    trigger: string;
    preTokens: number;
  };
}

export interface SummaryRecord {
  type: "summary";
  summary: string;
  leafUuid: string;
}

export interface FileHistoryRecord extends BaseRecord {
  type: "file-history-snapshot";
}

export type SessionRecord =
  | UserRecord
  | AssistantRecord
  | SystemRecord
  | SummaryRecord
  | FileHistoryRecord;

/** A parsed message (user prompt or assistant response, excluding meta/tool_result-only) */
export interface ParsedMessage {
  record: UserRecord | AssistantRecord | SystemRecord;
  timestamp: Date;
}

/** Aggregated assistant response (merged by requestId) */
export interface MergedAssistantResponse {
  requestId: string;
  model: string;
  contentBlocks: ContentBlock[];
  usage: TokenUsage;
  stopReason: string | null;
  timestamps: Date[];
}
