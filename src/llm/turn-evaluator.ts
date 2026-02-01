/**
 * LLM-based turn quality evaluation.
 * Evaluates turns in batches for cost efficiency.
 */

import { LLMClient } from "./client.js";
import type { TurnAnalysis } from "../analysis/session-analyzer.js";

// ─── Interfaces ──────────────────────────────────────────────────────

export interface LLMTurnScore {
  turnIndex: number;
  effectiveness: number;      // 0-100: 의도 전달 명확도
  contextSufficiency: number;  // 0-100: 충분한 컨텍스트 제공 여부
  scopeAppropriateness: number; // 0-100: 적절한 범위
  outcomeAttribution: number;  // 0-100: 결과가 프롬프트 때문 vs 태스크 난이도
  isCorrection: boolean;
  correctionTarget: number | null;
  category: string;
  suggestion: string | null;
  reasoning: string;
}

export interface LLMEvaluationResult {
  scores: LLMTurnScore[];
}

// ─── Turn Selection ──────────────────────────────────────────────────

/** Select turns that benefit most from LLM evaluation. */
export function selectTurnsForEvaluation(
  turns: TurnAnalysis[],
  options?: { maxTurns?: number }
): TurnAnalysis[] {
  const maxTurns = options?.maxTurns ?? 20;
  const selected: TurnAnalysis[] = [];
  const selectedIdxSet = new Set<number>();

  function add(turn: TurnAnalysis) {
    if (!selectedIdxSet.has(turn.index)) {
      selected.push(turn);
      selectedIdxSet.add(turn.index);
    }
  }

  for (const turn of turns) {
    // Always evaluate: correction targets, high-error turns, compaction turns
    if (turn.wasFollowedByCorrection) add(turn);
    else if (turn.toolErrors >= 2) add(turn);
    else if (turn.hadCompaction) add(turn);
    // Short prompts that might be valid continuations
    else if (turn.promptLength < 10) add(turn);
  }

  // Sample remaining turns (30% random)
  const remaining = turns.filter((t) => !selectedIdxSet.has(t.index));
  const sampleCount = Math.ceil(remaining.length * 0.3);
  // Deterministic sampling: pick evenly spaced turns
  const step = remaining.length / sampleCount;
  for (let i = 0; i < sampleCount && selected.length < maxTurns; i++) {
    const idx = Math.floor(i * step);
    if (idx < remaining.length) {
      add(remaining[idx]);
    }
  }

  return selected.slice(0, maxTurns).sort((a, b) => a.index - b.index);
}

// ─── Batch Evaluation ────────────────────────────────────────────────

const SYSTEM_PROMPT = `You evaluate the quality of prompts sent to an AI coding assistant (Claude Code).
You receive a batch of turns from a single session. Each turn has the user's prompt, execution metadata, and surrounding context.

IMPORTANT context-dependent scoring rules:
- A continuation prompt ("ㄱㄱ", "continue", "계속") following a clear task setup should score HIGH on effectiveness — do NOT penalize brevity when intent is clear from context.
- A short prompt referencing a previous clear instruction should NOT be penalized for brevity.
- A correction prompt indicates the PREVIOUS turn's prompt was insufficient, not this one.
- For debugging prompts, higher effectiveness if error messages or file paths are included.

Output a JSON array (no other text) with one object per turn, in the same order as input.`;

function buildBatchPrompt(
  turns: TurnAnalysis[],
  allTurns: TurnAnalysis[],
  sessionContext: { project: string; branch: string | null; model: string | null }
): string {
  const lines: string[] = [
    `Session: project=${sessionContext.project}, branch=${sessionContext.branch ?? "unknown"}, model=${sessionContext.model ?? "unknown"}`,
    `Total turns in session: ${allTurns.length}`,
    "",
    "For each turn, rate (0-100):",
    "- effectiveness: How clearly does this communicate the desired outcome?",
    "- contextSufficiency: Does it provide enough context (files, error messages)?",
    "- scopeAppropriateness: Is it appropriately scoped for a single interaction?",
    "- outcomeAttribution: How much is the execution quality due to prompt quality? (0=task was trivial/impossible regardless, 100=prompt quality determined outcome entirely)",
    "",
    "Also classify:",
    "- isCorrection: boolean (true if correcting a previous turn's result)",
    "- correctionTarget: turn index being corrected (null if not a correction)",
    "- category: one of [generation, continuation, correction, debugging, exploration, review, refactor, other]",
    "- suggestion: 1-sentence improvement tip (null if effectiveness > 70)",
    "- reasoning: 1-sentence explanation of the score",
    "",
    "Turns to evaluate:",
  ];

  for (const turn of turns) {
    const prevTurn = turn.index > 0 ? allTurns.find((t) => t.index === turn.index - 1) : null;
    const nextTurn = allTurns.find((t) => t.index === turn.index + 1);

    lines.push(`\n[Turn ${turn.index}]`);
    lines.push(`Prompt: ${turn.promptText.slice(0, 400)}`);
    if (prevTurn) {
      lines.push(`Previous prompt (turn ${prevTurn.index}): ${prevTurn.promptText.slice(0, 150)}`);
    }
    lines.push(`Tools used: ${turn.toolsUsed.join(", ") || "none"}`);
    lines.push(`Tool call count: ${turn.toolCallCount}`);
    lines.push(`Tool errors: ${turn.toolErrors}`);
    lines.push(`Output tokens: ${turn.outputTokens}`);
    lines.push(`Stop reason: ${turn.stopReason ?? "unknown"}`);
    lines.push(`Was followed by correction: ${turn.wasFollowedByCorrection}`);
    if (nextTurn && turn.wasFollowedByCorrection) {
      lines.push(`Next prompt (correction): ${nextTurn.promptText.slice(0, 150)}`);
    }
    lines.push(`Had compaction: ${turn.hadCompaction}`);
    lines.push(`API errors: ${turn.apiErrors}`);
  }

  return lines.join("\n");
}

function parseBatchResponse(text: string, expectedTurns: TurnAnalysis[]): LLMTurnScore[] {
  // Try parsing as JSON array
  let parsed: unknown[];
  try {
    const jsonStr = extractJSON(text);
    parsed = JSON.parse(jsonStr);
    if (!Array.isArray(parsed)) {
      return fallbackScores(expectedTurns);
    }
  } catch {
    return fallbackScores(expectedTurns);
  }

  const scores: LLMTurnScore[] = [];

  for (let i = 0; i < expectedTurns.length; i++) {
    const turn = expectedTurns[i];
    const raw = parsed[i] as Record<string, unknown> | undefined;

    if (!raw) {
      scores.push(fallbackScore(turn.index));
      continue;
    }

    scores.push({
      turnIndex: turn.index,
      effectiveness: clamp(toNumber(raw.effectiveness), 0, 100),
      contextSufficiency: clamp(toNumber(raw.contextSufficiency), 0, 100),
      scopeAppropriateness: clamp(toNumber(raw.scopeAppropriateness), 0, 100),
      outcomeAttribution: clamp(toNumber(raw.outcomeAttribution), 0, 100),
      isCorrection: !!raw.isCorrection,
      correctionTarget: typeof raw.correctionTarget === "number" ? raw.correctionTarget : null,
      category: typeof raw.category === "string" ? raw.category : "other",
      suggestion: typeof raw.suggestion === "string" ? raw.suggestion : null,
      reasoning: typeof raw.reasoning === "string" ? raw.reasoning : "",
    });
  }

  return scores;
}

/**
 * Evaluate a batch of turns using LLM.
 */
export async function evaluateTurns(
  client: LLMClient,
  turnsToEval: TurnAnalysis[],
  allTurns: TurnAnalysis[],
  sessionContext: { project: string; branch: string | null; model: string | null },
  options?: { batchSize?: number }
): Promise<LLMEvaluationResult> {
  const batchSize = options?.batchSize ?? 6;
  const allScores: LLMTurnScore[] = [];

  // Split into batches
  for (let i = 0; i < turnsToEval.length; i += batchSize) {
    const batch = turnsToEval.slice(i, i + batchSize);
    const prompt = buildBatchPrompt(batch, allTurns, sessionContext);

    const result = await client.completeJSON<unknown[]>(
      [{ role: "user", content: prompt }],
      { system: SYSTEM_PROMPT }
    );

    if (result) {
      const scores = parseBatchResponse(JSON.stringify(result.data), batch);
      allScores.push(...scores);
    } else {
      // Fallback for failed batch
      allScores.push(...batch.map((t) => fallbackScore(t.index)));
    }
  }

  return { scores: allScores };
}

// ─── Helpers ─────────────────────────────────────────────────────────

function fallbackScore(turnIndex: number): LLMTurnScore {
  return {
    turnIndex,
    effectiveness: -1,
    contextSufficiency: -1,
    scopeAppropriateness: -1,
    outcomeAttribution: -1,
    isCorrection: false,
    correctionTarget: null,
    category: "other",
    suggestion: null,
    reasoning: "LLM evaluation failed for this turn",
  };
}

function fallbackScores(turns: TurnAnalysis[]): LLMTurnScore[] {
  return turns.map((t) => fallbackScore(t.index));
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function toNumber(val: unknown): number {
  if (typeof val === "number") return val;
  if (typeof val === "string") {
    const n = parseFloat(val);
    return isNaN(n) ? 0 : n;
  }
  return 0;
}

function extractJSON(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) return trimmed;

  const codeBlockMatch = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)```/);
  if (codeBlockMatch) return codeBlockMatch[1].trim();

  const startIdx = Math.min(
    trimmed.indexOf("[") === -1 ? Infinity : trimmed.indexOf("["),
    trimmed.indexOf("{") === -1 ? Infinity : trimmed.indexOf("{")
  );
  if (startIdx !== Infinity) return trimmed.slice(startIdx);

  return trimmed;
}
