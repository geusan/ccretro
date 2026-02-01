import type {
  SessionRecord,
  UserRecord,
  AssistantRecord,
  SystemRecord,
  ContentBlock,
  ToolUseContent,
  ToolResultContent,
  TokenUsage,
} from "../parser/session-types.js";

export interface Turn {
  index: number;
  /** The user prompt that started this turn */
  promptText: string;
  promptLength: number;
  timestamp: Date;
  /** All assistant response content blocks in this turn */
  assistantBlocks: ContentBlock[];
  /** All tool uses in this turn */
  toolUses: ToolUseContent[];
  /** All tool results in this turn */
  toolResults: ToolResultContent[];
  /** Number of tool errors in this turn */
  toolErrors: number;
  /** Total output tokens across all assistant messages in this turn */
  outputTokens: number;
  /** Total input tokens across all assistant messages in this turn */
  inputTokens: number;
  /** Aggregated token usage for this turn */
  usage: TokenUsage;
  /** Tools used (unique names) */
  toolsUsed: string[];
  /** Stop reason of the last assistant message */
  stopReason: string | null;
  /** Model used */
  model: string | null;
  /** Whether the next turn is a correction (detected heuristically) */
  wasFollowedByCorrection: boolean;
  /** Number of corrections after this turn */
  corrections: number;
  /** All raw records belonging to this turn */
  records: SessionRecord[];
  // ── V2 enriched fields ──
  /** Total number of tool calls (not unique — includes duplicates) */
  toolCallCount: number;
  /** Sum of tool result content lengths in bytes */
  toolResultSize: number;
  /** Whether the assistant used thinking blocks */
  thinkingUsed: boolean;
  /** Number of text content blocks in assistant response */
  textBlockCount: number;
  /** Number of API errors (system records with subtype=api_error) in this turn */
  apiErrors: number;
  /** Whether context compaction occurred in this turn */
  hadCompaction: boolean;
  /** Working directory at the start of this turn */
  cwd: string | null;
  /** Context tokens from the last API call (input + cache_creation + cache_read) */
  lastCallContextTokens: number;
  // ── V3 correction chain fields (set by post-processing) ──
  /** Correction chain ID this turn belongs to (null if not in a chain) */
  chainId: number | null;
  /** Role within the correction chain */
  chainRole: "origin" | "correction" | "resolution" | null;
}

/**
 * Build turns from session records.
 * A turn starts with a non-meta user message whose content is a string (not tool_result).
 * All subsequent messages until the next such user message belong to the current turn.
 */
export function buildTurns(records: SessionRecord[]): Turn[] {
  // Filter out summaries and file-history-snapshots
  const messages = records.filter(
    (r): r is UserRecord | AssistantRecord | SystemRecord =>
      r.type === "user" || r.type === "assistant" || r.type === "system"
  );

  // Sort by timestamp
  messages.sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
  );

  const turns: Turn[] = [];
  let currentTurnRecords: (UserRecord | AssistantRecord | SystemRecord)[] = [];
  let currentPrompt: string | null = null;
  let currentTimestamp: Date | null = null;

  for (const msg of messages) {
    const isNewTurn = isHumanPrompt(msg);

    if (isNewTurn && currentPrompt !== null) {
      // Finalize previous turn
      turns.push(
        buildSingleTurn(
          turns.length,
          currentPrompt,
          currentTimestamp!,
          currentTurnRecords
        )
      );
      currentTurnRecords = [];
    }

    if (isNewTurn) {
      currentPrompt = extractPromptText(msg as UserRecord);
      currentTimestamp = new Date(msg.timestamp);
    }

    currentTurnRecords.push(msg);
  }

  // Finalize last turn
  if (currentPrompt !== null && currentTurnRecords.length > 0) {
    turns.push(
      buildSingleTurn(
        turns.length,
        currentPrompt,
        currentTimestamp!,
        currentTurnRecords
      )
    );
  }

  // Detect corrections
  detectCorrections(turns);

  return turns;
}

/** System/command message patterns to exclude from turns */
const SYSTEM_PATTERNS = [
  /^<command-name>/,
  /^<local-command/,
  /^<system-reminder>/,
  /^Caveat: The messages below/,
];

function isHumanPrompt(record: SessionRecord): boolean {
  if (record.type !== "user") return false;
  const userRec = record as UserRecord;
  if (userRec.isMeta) return false;
  const content = userRec.message?.content;
  // Must be a string prompt (not a tool_result array)
  if (typeof content !== "string" || content.length === 0) return false;
  // Exclude system/command messages
  if (SYSTEM_PATTERNS.some((p) => p.test(content))) return false;
  return true;
}

function extractPromptText(record: UserRecord): string {
  const content = record.message?.content;
  if (typeof content === "string") return content;
  return "";
}

function buildSingleTurn(
  index: number,
  promptText: string,
  timestamp: Date,
  records: (UserRecord | AssistantRecord | SystemRecord)[]
): Turn {
  const assistantBlocks: ContentBlock[] = [];
  const toolUses: ToolUseContent[] = [];
  const toolResults: ToolResultContent[] = [];
  let toolErrors = 0;
  let outputTokens = 0;
  let inputTokens = 0;
  let stopReason: string | null = null;
  let model: string | null = null;
  let lastCallContextTokens = 0;
  const usage: TokenUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };

  for (const rec of records) {
    if (rec.type === "assistant") {
      const asst = rec as AssistantRecord;
      model = asst.message.model ?? model;
      stopReason = asst.message.stop_reason ?? stopReason;

      if (asst.message.usage) {
        const u = asst.message.usage;
        usage.input_tokens += u.input_tokens ?? 0;
        usage.output_tokens += u.output_tokens ?? 0;
        usage.cache_creation_input_tokens +=
          u.cache_creation_input_tokens ?? 0;
        usage.cache_read_input_tokens += u.cache_read_input_tokens ?? 0;
        outputTokens += u.output_tokens ?? 0;
        inputTokens += u.input_tokens ?? 0;
        // Track the last API call's context size (not cumulative)
        lastCallContextTokens =
          (u.input_tokens ?? 0) +
          (u.cache_creation_input_tokens ?? 0) +
          (u.cache_read_input_tokens ?? 0);
      }

      if (Array.isArray(asst.message.content)) {
        for (const block of asst.message.content) {
          assistantBlocks.push(block);
          if (block.type === "tool_use") {
            toolUses.push(block);
          }
        }
      }
    }

    if (rec.type === "user") {
      const user = rec as UserRecord;
      const content = user.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === "tool_result") {
            const tr = block as ToolResultContent;
            toolResults.push(tr);
            if (tr.is_error) toolErrors++;
          }
        }
      }
    }
  }

  const toolsUsed = [...new Set(toolUses.map((t) => t.name))];

  // V2 enriched fields
  const thinkingUsed = assistantBlocks.some((b) => b.type === "thinking");
  const textBlockCount = assistantBlocks.filter((b) => b.type === "text").length;
  const toolCallCount = toolUses.length;
  const toolResultSize = toolResults.reduce(
    (sum, r) => sum + (r.content?.length ?? 0),
    0
  );

  let apiErrors = 0;
  let hadCompaction = false;
  let cwd: string | null = null;

  for (const rec of records) {
    if (rec.type === "system") {
      const sys = rec as SystemRecord;
      if (sys.subtype === "api_error") apiErrors++;
      if (sys.subtype === "compact_boundary") hadCompaction = true;
    }
    if (rec.type === "user" && !cwd) {
      cwd = (rec as UserRecord).cwd ?? null;
    }
  }

  return {
    index,
    promptText,
    promptLength: promptText.length,
    timestamp,
    assistantBlocks,
    toolUses,
    toolResults,
    toolErrors,
    outputTokens,
    inputTokens,
    usage,
    toolsUsed,
    stopReason,
    model,
    wasFollowedByCorrection: false,
    corrections: 0,
    records,
    toolCallCount,
    toolResultSize,
    thinkingUsed,
    textBlockCount,
    apiErrors,
    hadCompaction,
    cwd,
    lastCallContextTokens,
    chainId: null,
    chainRole: null,
  };
}

const CORRECTION_KEYWORDS = [
  // English
  "no,",
  "no ",
  "not that",
  "wrong",
  "instead",
  "actually",
  "try again",
  "undo",
  "revert",
  "go back",
  "start over",
  // Korean
  "아니",
  "다시",
  "되돌",
  "취소",
  "잘못",
  "아닌데",
  "그게 아니라",
];

function detectCorrections(turns: Turn[]): void {
  for (let i = 0; i < turns.length - 1; i++) {
    const current = turns[i];
    const next = turns[i + 1];

    const timeDiff =
      next.timestamp.getTime() - current.timestamp.getTime();
    const isQuickFollowUp = timeDiff < 60_000; // within 60 seconds

    const promptLower = next.promptText.toLowerCase();
    const hasCorrection = CORRECTION_KEYWORDS.some((kw) =>
      promptLower.includes(kw.toLowerCase())
    );

    if (isQuickFollowUp && hasCorrection) {
      current.wasFollowedByCorrection = true;
      current.corrections++;
    }
  }
}

export interface LLMCorrectionOverride {
  turnIndex: number;
  isCorrection: boolean;
  correctionTarget: number | null;
}

/**
 * Apply LLM-detected correction overrides to turns.
 * LLM can detect implicit corrections that keyword matching misses.
 */
export function applyLLMCorrectionOverrides(
  turns: Turn[],
  overrides: LLMCorrectionOverride[]
): void {
  // Build a map of overrides by turn index
  const overrideMap = new Map<number, LLMCorrectionOverride>();
  for (const o of overrides) {
    overrideMap.set(o.turnIndex, o);
  }

  // Reset correction flags first for turns that have LLM data
  const turnMap = new Map<number, Turn>();
  for (const turn of turns) {
    turnMap.set(turn.index, turn);
  }

  for (const override of overrides) {
    if (!override.isCorrection) continue;

    // This turn IS a correction — mark the target as followed by correction
    const targetIdx = override.correctionTarget;
    if (targetIdx !== null) {
      const targetTurn = turnMap.get(targetIdx);
      if (targetTurn) {
        // Only upgrade (don't downgrade) — if heuristic already caught it, keep it
        if (!targetTurn.wasFollowedByCorrection) {
          targetTurn.wasFollowedByCorrection = true;
          targetTurn.corrections++;
        }
      }
    }
  }
}
