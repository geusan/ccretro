import type { Turn } from "./turn-builder.js";
import type { CorrectionChain, AnalysisUnit } from "./correction-chain.js";
import type { ContentBlock, ToolUseContent } from "../parser/session-types.js";

// ─── Types ──────────────────────────────────────────────────────────

export type CorrectionCause =
  | "ambiguous_prompt"
  | "requirements_changed"
  | "model_misunderstood"
  | "technical_complexity"
  | "scope_creep"
  | "missing_context"
  | "tool_failure";

export type DetailLevel = "summary" | "detailed";

export interface CorrectionCauseResult {
  chainId: number;
  originTurnIndex: number;
  chainLength: number;
  cause: CorrectionCause;
  confidence: "high" | "medium" | "low";
  explanation: string;
  userContribution: number;
  suggestion: string;
}

export interface AssistantResponseSummary {
  textResponse: string;
  toolActions: Array<{ tool: string; inputSummary: string }>;
  toolErrors: Array<{ tool: string; errorContent: string }>;
  hadThinking: boolean;
  thinkingText?: string;
}

interface CorrectionContext {
  chainId: number;
  analysisUnit: AnalysisUnit;
  contextTurn?: { index: number; prompt: string };
  originTurn: {
    index: number;
    prompt: string;
    response: AssistantResponseSummary;
    toolsUsed: string[];
    toolErrors: number;
    outputTokens: number;
  };
  correctionTurns: Array<{
    index: number;
    prompt: string;
    timeSinceOriginMs: number;
    response?: AssistantResponseSummary;
  }>;
  resolutionTurn?: { index: number; prompt: string };
}

// ─── Assistant Response Extraction ──────────────────────────────────

export function extractAssistantResponse(
  turn: Turn,
  mode: DetailLevel
): AssistantResponseSummary {
  let textResponse = "";
  const toolActions: Array<{ tool: string; inputSummary: string }> = [];
  const toolErrors: Array<{ tool: string; errorContent: string }> = [];
  let hadThinking = false;
  let thinkingText: string | undefined;

  for (const block of turn.assistantBlocks) {
    if (block.type === "text") {
      textResponse += block.text + "\n";
    } else if (block.type === "thinking") {
      hadThinking = true;
      if (mode === "detailed") {
        thinkingText = (thinkingText ?? "") + block.thinking;
      }
    } else if (block.type === "tool_use") {
      const inputStr = JSON.stringify(block.input);
      toolActions.push({
        tool: block.name,
        inputSummary:
          mode === "detailed"
            ? inputStr.slice(0, 500)
            : block.name,
      });
    }
  }

  // Extract errors from tool results
  for (const tr of turn.toolResults) {
    if (tr.is_error) {
      const toolUse = turn.toolUses.find((t) => t.id === tr.tool_use_id);
      toolErrors.push({
        tool: toolUse?.name ?? "unknown",
        errorContent:
          mode === "detailed"
            ? (tr.content ?? "").slice(0, 300)
            : `error in ${toolUse?.name ?? "unknown"}`,
      });
    }
  }

  // Truncate based on mode
  if (mode === "summary") {
    // Head + tail strategy
    if (textResponse.length > 500) {
      textResponse =
        textResponse.slice(0, 300) +
        "\n...\n" +
        textResponse.slice(-200);
    }
  } else {
    textResponse = textResponse.slice(0, 2000);
  }

  if (thinkingText) {
    thinkingText = thinkingText.slice(0, 500);
  }

  return { textResponse: textResponse.trim(), toolActions, toolErrors, hadThinking, thinkingText };
}

// ─── Context Building ───────────────────────────────────────────────

export function buildCorrectionContexts(
  chains: CorrectionChain[],
  turns: Turn[],
  mode: DetailLevel
): CorrectionContext[] {
  const TOKEN_BUDGET_CHARS = 80_000; // ~20K tokens
  const PER_CHAIN_SUMMARY = 6_000;
  const PER_CHAIN_DETAILED = 16_000;
  const perChain = mode === "summary" ? PER_CHAIN_SUMMARY : PER_CHAIN_DETAILED;
  const maxChains = Math.floor(TOKEN_BUDGET_CHARS / perChain);

  // Priority: longer chains first (more interesting patterns)
  const sorted = [...chains].sort(
    (a, b) => b.length - a.length || a.originTurnIndex - b.originTurnIndex
  );
  const selected = sorted.slice(0, maxChains);

  return selected.map((chain) => {
    const originTurn = turns[chain.originTurnIndex];
    const originPromptMax = mode === "summary" ? 800 : 1500;
    const corrPromptMax = mode === "summary" ? 800 : 1500;

    // Context turn (1 before origin)
    let contextTurn: CorrectionContext["contextTurn"];
    if (chain.originTurnIndex > 0) {
      const prev = turns[chain.originTurnIndex - 1];
      if (prev) {
        contextTurn = {
          index: prev.index,
          prompt: prev.promptText.slice(0, 200),
        };
      }
    }

    // Origin turn
    const originResponse = extractAssistantResponse(originTurn, mode);

    // Correction turns (max 3)
    const correctionTurns = chain.correctionTurnIndices.slice(0, 3).map((idx) => {
      const turn = turns[idx];
      const timeSince = turn.timestamp.getTime() - originTurn.timestamp.getTime();
      const entry: CorrectionContext["correctionTurns"][0] = {
        index: idx,
        prompt: turn.promptText.slice(0, corrPromptMax),
        timeSinceOriginMs: timeSince,
      };
      if (mode === "detailed") {
        entry.response = extractAssistantResponse(turn, mode);
      }
      return entry;
    });

    // Resolution turn
    let resolutionTurn: CorrectionContext["resolutionTurn"];
    if (chain.resolutionTurnIndex !== null) {
      const resTurn = turns[chain.resolutionTurnIndex];
      if (resTurn) {
        resolutionTurn = {
          index: resTurn.index,
          prompt: resTurn.promptText.slice(0, 200),
        };
      }
    }

    return {
      chainId: chain.chainId,
      analysisUnit: chain.analysisUnit,
      contextTurn,
      originTurn: {
        index: chain.originTurnIndex,
        prompt: originTurn.promptText.slice(0, originPromptMax),
        response: originResponse,
        toolsUsed: originTurn.toolsUsed,
        toolErrors: originTurn.toolErrors,
        outputTokens: originTurn.outputTokens,
      },
      correctionTurns,
      resolutionTurn,
    };
  });
}

// ─── Prompt Building ────────────────────────────────────────────────

export function buildCorrectionCauseSystemPrompt(): string {
  return `You analyze WHY corrections occurred in a Claude Code coding session.

For each correction event, you receive:
- The original user prompt
- The assistant's response (summary or full)
- The correction prompt(s) that followed
- Preceding context (the turn before)

Classify each correction into exactly ONE cause:

1. ambiguous_prompt — The user's prompt was genuinely unclear, ambiguous, or could be interpreted multiple ways. The model's interpretation was reasonable given the wording.
2. requirements_changed — The user changed what they wanted after seeing the result. The original prompt was clear, but the user decided differently.
3. model_misunderstood — The prompt was clear enough, but the model made an incorrect interpretation or missed explicit instructions.
4. technical_complexity — The task required iteration. The correction is about refining an approach, not fixing a misunderstanding.
5. scope_creep — The original prompt tried to do too many things. The correction narrows or redirects focus.
6. missing_context — The user omitted critical information (file paths, constraints, environment details) that would have prevented the issue.
7. tool_failure — The model chose the right approach but a tool call failed (wrong path, syntax error, permission issue) leading to correction.

Also assess:
- confidence: how sure you are (high/medium/low)
- userContribution: 0-100 scale. 0 = entirely model's fault, 100 = entirely user's fault.
  - ambiguous_prompt: typically 60-80
  - missing_context: typically 60-80
  - model_misunderstood: typically 10-30
  - requirements_changed: typically 70-90
  - technical_complexity: typically 30-50
  - scope_creep: typically 60-80
  - tool_failure: typically 10-30
- suggestion: one actionable sentence for how the user could have avoided this correction

Output a JSON array with one object per correction event. Each object must have these fields:
chainId, originTurnIndex, chainLength, cause, confidence, explanation, userContribution, suggestion`;
}

export function buildCorrectionCauseUserPrompt(
  contexts: CorrectionContext[],
  sessionInfo: { project: string; branch: string | null; model: string | null; totalTurns: number }
): string {
  const lines: string[] = [];
  lines.push(
    `Session: project=${sessionInfo.project}, branch=${sessionInfo.branch ?? "unknown"}, model=${sessionInfo.model ?? "unknown"}, total turns=${sessionInfo.totalTurns}`
  );
  lines.push("");

  for (let i = 0; i < contexts.length; i++) {
    const ctx = contexts[i];
    const corrIndices = ctx.correctionTurns.map((c) => c.index).join(",");
    lines.push(
      `=== Correction Event #${i + 1} (Turn ${ctx.originTurn.index} -> [${corrIndices}]) ===`
    );
    lines.push(`Analysis unit: ${ctx.analysisUnit}`);
    lines.push(`Chain reliability context: chainId=${ctx.chainId}`);
    lines.push("");

    if (ctx.contextTurn) {
      lines.push(`[Context turn ${ctx.contextTurn.index}]`);
      lines.push(`Prompt: "${ctx.contextTurn.prompt}"`);
      lines.push("");
    }

    lines.push(`[Origin turn ${ctx.originTurn.index}]`);
    lines.push(`Prompt: "${ctx.originTurn.prompt}"`);
    lines.push(`Assistant response:`);
    if (ctx.originTurn.response.textResponse) {
      lines.push(ctx.originTurn.response.textResponse);
    }
    if (ctx.originTurn.response.toolActions.length > 0) {
      lines.push(
        `Tools used: ${ctx.originTurn.response.toolActions.map((a) => a.tool).join(", ")}`
      );
      if (ctx.originTurn.response.toolActions.some((a) => a.inputSummary !== a.tool)) {
        for (const action of ctx.originTurn.response.toolActions) {
          if (action.inputSummary !== action.tool) {
            lines.push(`  ${action.tool}: ${action.inputSummary}`);
          }
        }
      }
    }
    if (ctx.originTurn.response.toolErrors.length > 0) {
      lines.push(`Tool errors:`);
      for (const err of ctx.originTurn.response.toolErrors) {
        lines.push(`  ${err.tool}: ${err.errorContent}`);
      }
    }
    lines.push(`Output tokens: ${ctx.originTurn.outputTokens}`);
    lines.push("");

    for (const corr of ctx.correctionTurns) {
      lines.push(`[Correction turn ${corr.index}]`);
      lines.push(`Prompt: "${corr.prompt}"`);
      lines.push(
        `Time since origin: ${Math.round(corr.timeSinceOriginMs / 1000)}s`
      );
      if (corr.response) {
        lines.push(`Assistant response:`);
        if (corr.response.textResponse) {
          lines.push(corr.response.textResponse);
        }
      }
      lines.push("");
    }

    if (ctx.resolutionTurn) {
      lines.push(`[Resolution turn ${ctx.resolutionTurn.index}]`);
      lines.push(`Prompt: "${ctx.resolutionTurn.prompt}"`);
      lines.push("");
    }

    lines.push("---");
    lines.push("");
  }

  lines.push("Analyze each correction event. Return a JSON array.");

  return lines.join("\n");
}

// ─── Response Parsing ───────────────────────────────────────────────

const VALID_CAUSES: CorrectionCause[] = [
  "ambiguous_prompt",
  "requirements_changed",
  "model_misunderstood",
  "technical_complexity",
  "scope_creep",
  "missing_context",
  "tool_failure",
];

export function parseCorrectionCauseResponse(
  raw: string
): CorrectionCauseResult[] {
  // Extract JSON array from response
  const jsonMatch = raw.match(/\[[\s\S]*\]/);
  if (!jsonMatch) return [];

  try {
    const parsed = JSON.parse(jsonMatch[0]);
    if (!Array.isArray(parsed)) return [];

    return parsed
      .map((item: Record<string, unknown>): CorrectionCauseResult | null => {
        const cause = item.cause as string;
        if (!VALID_CAUSES.includes(cause as CorrectionCause)) return null;

        return {
          chainId: Number(item.chainId ?? 0),
          originTurnIndex: Number(item.originTurnIndex ?? 0),
          chainLength: Number(item.chainLength ?? 1),
          cause: cause as CorrectionCause,
          confidence: (["high", "medium", "low"].includes(
            item.confidence as string
          )
            ? item.confidence
            : "low") as "high" | "medium" | "low",
          explanation: String(item.explanation ?? ""),
          userContribution: Math.max(
            0,
            Math.min(100, Number(item.userContribution ?? 50))
          ),
          suggestion: String(item.suggestion ?? ""),
        };
      })
      .filter((r): r is CorrectionCauseResult => r !== null);
  } catch {
    return [];
  }
}
