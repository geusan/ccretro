import type { SessionRecord, SystemRecord } from "../parser/session-types.js";
import type { Turn } from "./turn-builder.js";
import { getContextWindow } from "../utils/cost.js";
import { trigramJaccard } from "../utils/text-similarity.js";

export interface ErrorRetryLoop {
  turnIndex: number;
  tool: string;
  errorCount: number;
  wasteTokens: number;
}

export interface CorrectionEvent {
  turnIndex: number;
  triggerWords: string[];
}

export interface DuplicatePrompt {
  turnA: number;
  turnB: number;
  similarity: number;
}

export interface InefficientToolUse {
  turnIndex: number;
  tool: string;
  suggestion: string;
}

export type AntiPatternType =
  | "shotgun_debugging"   // 3+ consecutive corrections in short time
  | "context_stuffing"    // single turn consuming 30%+ of context window
  | "premature_session"   // session with ≤3 turns (wasted session init cost)
  | "blind_retry"         // duplicate prompt after error with no new info
  | "model_mismatch";     // simple task on expensive model (exploration/review on opus)

export interface AntiPattern {
  type: AntiPatternType;
  severity: "high" | "medium" | "low";
  turnIndices: number[];
  description: string;
  wasteTokens: number;
  suggestion: string;
}

export interface WasteReport {
  errorRetryLoops: ErrorRetryLoop[];
  corrections: CorrectionEvent[];
  duplicatePrompts: DuplicatePrompt[];
  inefficientTools: InefficientToolUse[];
  antiPatterns: AntiPattern[];
  contextCompactions: number;
  totalWasteTokens: number;
  wasteRate: number;
}

const CORRECTION_KEYWORDS_EN = [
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
];
const CORRECTION_KEYWORDS_KO = [
  "아니",
  "다시",
  "되돌",
  "취소",
  "잘못",
  "아닌데",
  "그게 아니라",
];
const ALL_CORRECTION_KEYWORDS = [
  ...CORRECTION_KEYWORDS_EN,
  ...CORRECTION_KEYWORDS_KO,
];

// Tool inefficiency patterns: { badPattern, suggestion }
const TOOL_INEFFICIENCIES: Array<{
  pattern: RegExp;
  suggestion: string;
}> = [
  { pattern: /^Bash\(cat\s/, suggestion: "Read tool is more efficient than Bash(cat)" },
  { pattern: /^Bash\(grep\s/, suggestion: "Grep tool is more efficient than Bash(grep)" },
  { pattern: /^Bash\(find\s/, suggestion: "Glob tool is more efficient than Bash(find)" },
  { pattern: /^Bash\(head\s/, suggestion: "Read tool with offset/limit is more efficient" },
  { pattern: /^Bash\(tail\s/, suggestion: "Read tool with offset/limit is more efficient" },
];

export function detectWaste(
  turns: Turn[],
  records: SessionRecord[]
): WasteReport {
  const errorRetryLoops = detectErrorRetryLoops(turns);
  const corrections = detectCorrections(turns);
  const duplicatePrompts = detectDuplicatePrompts(turns);
  const inefficientTools = detectInefficientTools(turns);
  const contextCompactions = countCompactions(records);
  const antiPatterns = detectAntiPatterns(turns, corrections, duplicatePrompts);

  // Calculate waste tokens
  let totalWasteTokens = 0;
  for (const loop of errorRetryLoops) {
    totalWasteTokens += loop.wasteTokens;
  }
  // Corrections waste = output tokens of turns that were corrected
  for (const corr of corrections) {
    if (corr.turnIndex < turns.length) {
      totalWasteTokens += turns[corr.turnIndex].outputTokens;
    }
  }
  // Duplicate prompts waste = output tokens of the later (redundant) turn
  const countedDupTurns = new Set<number>();
  for (const dup of duplicatePrompts) {
    if (!countedDupTurns.has(dup.turnB) && dup.turnB < turns.length) {
      totalWasteTokens += turns[dup.turnB].outputTokens;
      countedDupTurns.add(dup.turnB);
    }
  }
  // Inefficient tool waste = proportional output tokens for each inefficient tool call
  for (const ineff of inefficientTools) {
    if (ineff.turnIndex < turns.length) {
      const turn = turns[ineff.turnIndex];
      const tokensPerTool = turn.outputTokens / Math.max(turn.toolUses.length, 1);
      totalWasteTokens += Math.round(tokensPerTool);
    }
  }
  // Context compaction waste = output tokens of turns where compaction occurred
  for (const turn of turns) {
    if (turn.hadCompaction) {
      totalWasteTokens += turn.outputTokens;
    }
  }
  // Anti-pattern waste (only add waste not already counted above)
  for (const ap of antiPatterns) {
    totalWasteTokens += ap.wasteTokens;
  }

  const totalOutputTokens = turns.reduce((s, t) => s + t.outputTokens, 0);
  const wasteRate =
    totalOutputTokens > 0 ? totalWasteTokens / totalOutputTokens : 0;

  return {
    errorRetryLoops,
    corrections,
    duplicatePrompts,
    inefficientTools,
    antiPatterns,
    contextCompactions,
    totalWasteTokens,
    wasteRate: Math.round(wasteRate * 1000) / 1000,
  };
}

function detectErrorRetryLoops(turns: Turn[]): ErrorRetryLoop[] {
  const loops: ErrorRetryLoop[] = [];

  for (const turn of turns) {
    // Group consecutive tool uses by name, checking for errors between them
    const toolSequence: Array<{
      name: string;
      hadError: boolean;
      tokens: number;
    }> = [];

    for (let i = 0; i < turn.toolUses.length; i++) {
      const toolUse = turn.toolUses[i];
      // Check if there's a corresponding error result
      const result = turn.toolResults.find(
        (r) => r.tool_use_id === toolUse.id
      );
      const hadError = result?.is_error === true;
      toolSequence.push({
        name: toolUse.name,
        hadError,
        tokens: turn.outputTokens / Math.max(turn.toolUses.length, 1),
      });
    }

    // Find consecutive same-tool calls with errors
    let currentTool: string | null = null;
    let errorCount = 0;
    let wasteTokens = 0;

    for (const item of toolSequence) {
      if (item.name === currentTool && item.hadError) {
        errorCount++;
        wasteTokens += item.tokens;
      } else if (item.hadError) {
        if (errorCount >= 2) {
          loops.push({
            turnIndex: turn.index,
            tool: currentTool!,
            errorCount,
            wasteTokens: Math.round(wasteTokens),
          });
        }
        currentTool = item.name;
        errorCount = 1;
        wasteTokens = item.tokens;
      } else {
        if (errorCount >= 2 && currentTool) {
          loops.push({
            turnIndex: turn.index,
            tool: currentTool,
            errorCount,
            wasteTokens: Math.round(wasteTokens),
          });
        }
        currentTool = item.name;
        errorCount = 0;
        wasteTokens = 0;
      }
    }

    if (errorCount >= 2 && currentTool) {
      loops.push({
        turnIndex: turn.index,
        tool: currentTool,
        errorCount,
        wasteTokens: Math.round(wasteTokens),
      });
    }
  }

  return loops;
}

function detectCorrections(turns: Turn[]): CorrectionEvent[] {
  const corrections: CorrectionEvent[] = [];

  for (let i = 1; i < turns.length; i++) {
    const prev = turns[i - 1];
    const curr = turns[i];

    const timeDiff = curr.timestamp.getTime() - prev.timestamp.getTime();
    if (timeDiff > 60_000) continue; // More than 60s apart

    const promptLower = curr.promptText.toLowerCase();
    const found = ALL_CORRECTION_KEYWORDS.filter((kw) =>
      promptLower.includes(kw.toLowerCase())
    );

    if (found.length > 0) {
      corrections.push({
        turnIndex: i - 1, // The turn that was corrected
        triggerWords: found,
      });
    }
  }

  return corrections;
}

function detectDuplicatePrompts(turns: Turn[]): DuplicatePrompt[] {
  const duplicates: DuplicatePrompt[] = [];

  for (let i = 0; i < turns.length; i++) {
    for (let j = i + 1; j < turns.length; j++) {
      const sim = trigramJaccard(turns[i].promptText, turns[j].promptText);
      if (sim > 0.7) {
        duplicates.push({
          turnA: i,
          turnB: j,
          similarity: Math.round(sim * 100) / 100,
        });
      }
    }
  }

  return duplicates;
}

function detectInefficientTools(turns: Turn[]): InefficientToolUse[] {
  const inefficient: InefficientToolUse[] = [];

  for (const turn of turns) {
    for (const toolUse of turn.toolUses) {
      const toolName = toolUse.name;
      const input = JSON.stringify(toolUse.input);
      const fullName = `${toolName}(${input.slice(0, 50)}`;

      for (const { pattern, suggestion } of TOOL_INEFFICIENCIES) {
        if (pattern.test(fullName)) {
          inefficient.push({
            turnIndex: turn.index,
            tool: toolName,
            suggestion,
          });
          break;
        }
      }
    }
  }

  return inefficient;
}

function countCompactions(records: SessionRecord[]): number {
  return records.filter(
    (r): r is SystemRecord =>
      r.type === "system" &&
      (r as SystemRecord).subtype === "compact_boundary"
  ).length;
}

// ─── Anti-pattern Detection ──────────────────────────────────────────

// Models considered "expensive" for anti-pattern detection
const EXPENSIVE_MODELS = ["opus"];
// Categories that don't need expensive models
const SIMPLE_CATEGORIES = ["exploration", "review", "continuation"];

function detectAntiPatterns(
  turns: Turn[],
  corrections: CorrectionEvent[],
  duplicatePrompts: DuplicatePrompt[],
): AntiPattern[] {
  const patterns: AntiPattern[] = [];

  // 1. Shotgun debugging: 3+ corrections within a 5-turn window
  detectShotgunDebugging(turns, corrections, patterns);

  // 2. Context stuffing: single turn consuming 30%+ of context window
  detectContextStuffing(turns, patterns);

  // 3. Premature session: ≤3 turns total (wasted session init overhead)
  detectPrematureSession(turns, patterns);

  // 4. Blind retry: duplicate prompt right after an error, no new context added
  detectBlindRetry(turns, duplicatePrompts, patterns);

  // 5. Model mismatch: simple task on expensive model
  detectModelMismatch(turns, patterns);

  return patterns;
}

function detectShotgunDebugging(
  turns: Turn[],
  corrections: CorrectionEvent[],
  patterns: AntiPattern[],
): void {
  if (corrections.length < 3) return;

  // Sort corrections by turn index
  const sorted = [...corrections].sort((a, b) => a.turnIndex - b.turnIndex);

  // Sliding window: find 3+ corrections within 5 consecutive turns
  for (let i = 0; i <= sorted.length - 3; i++) {
    const windowStart = sorted[i].turnIndex;
    // Find how many corrections fall within 5 turns of the first
    const windowEnd = windowStart + 5;
    const inWindow = sorted.filter(
      (c) => c.turnIndex >= windowStart && c.turnIndex < windowEnd,
    );

    if (inWindow.length >= 3) {
      const turnIndices = inWindow.map((c) => c.turnIndex);
      // Estimate waste: output tokens of correction turns
      let wasteTokens = 0;
      for (const idx of turnIndices) {
        if (idx + 1 < turns.length) {
          // The correction turn is idx+1 (the one that corrects idx)
          wasteTokens += Math.round(turns[idx + 1].outputTokens * 0.5);
        }
      }

      patterns.push({
        type: "shotgun_debugging",
        severity: "high",
        turnIndices,
        description: `${inWindow.length}회 연속 수정 (turn ${windowStart}~${windowEnd - 1}) — 체계적 디버깅 없이 반복 시도`,
        wasteTokens,
        suggestion: "에러 메시지를 정확히 읽고, 재현 조건과 기대 결과를 명시한 후 한 번에 수정하세요",
      });

      // Skip past this window to avoid duplicates
      i += inWindow.length - 3;
    }
  }
}

function detectContextStuffing(
  turns: Turn[],
  patterns: AntiPattern[],
): void {
  for (const turn of turns) {
    const model = turn.model ?? "claude-sonnet-4-5-20250929";
    const contextWindow = getContextWindow(model);
    if (contextWindow === 0) continue;

    // Check if tool result size is very large (30%+ of context)
    const contextRatio = turn.toolResultSize / contextWindow;
    if (contextRatio >= 0.3) {
      patterns.push({
        type: "context_stuffing",
        severity: contextRatio >= 0.5 ? "high" : "medium",
        turnIndices: [turn.index],
        description: `턴 ${turn.index}에서 도구 결과가 컨텍스트의 ${(contextRatio * 100).toFixed(0)}% 차지 (${turn.toolResultSize.toLocaleString()} tokens)`,
        wasteTokens: 0, // Already counted via context efficiency
        suggestion: "Read tool에 offset/limit을 사용하거나, 필요한 부분만 선택적으로 읽으세요",
      });
    }
  }
}

function detectPrematureSession(
  turns: Turn[],
  patterns: AntiPattern[],
): void {
  // Only flag if total turns ≤ 3 and session seems abandoned
  if (turns.length === 0 || turns.length > 3) return;

  // Don't flag if the session actually completed successfully
  const lastTurn = turns[turns.length - 1];
  const hasErrors = turns.some((t) => t.toolErrors > 0);
  const totalOutput = turns.reduce((s, t) => s + t.outputTokens, 0);

  // Flag only if it looks like the session was abandoned or problematic
  if (hasErrors || totalOutput < 500) {
    patterns.push({
      type: "premature_session",
      severity: "low",
      turnIndices: turns.map((t) => t.index),
      description: `${turns.length}턴만에 세션 종료 — 세션 초기화 비용 대비 낮은 활용도`,
      wasteTokens: 0, // Hard to quantify; init cost is in input tokens
      suggestion: "작업 계획을 먼저 정리한 후 세션을 시작하면 짧은 세션을 줄일 수 있습니다",
    });
  }
}

function detectBlindRetry(
  turns: Turn[],
  duplicatePrompts: DuplicatePrompt[],
  patterns: AntiPattern[],
): void {
  for (const dup of duplicatePrompts) {
    // Check if turnA had errors and turnB is a near-identical retry
    if (dup.turnA >= turns.length || dup.turnB >= turns.length) continue;
    const turnA = turns[dup.turnA];
    const turnB = turns[dup.turnB];

    // Only flag if the first attempt had errors
    if (turnA.toolErrors === 0) continue;

    // Check if turnB is immediately after turnA (or within 2 turns)
    if (dup.turnB - dup.turnA > 2) continue;

    // Check if the prompt text is nearly identical (>0.8 similarity means no new info)
    if (dup.similarity < 0.8) continue;

    patterns.push({
      type: "blind_retry",
      severity: "medium",
      turnIndices: [dup.turnA, dup.turnB],
      description: `턴 ${dup.turnA} 에러 후 턴 ${dup.turnB}에서 동일 프롬프트 재시도 (유사도 ${(dup.similarity * 100).toFixed(0)}%)`,
      wasteTokens: 0, // Already counted in duplicate prompt waste
      suggestion: "에러가 발생하면 같은 프롬프트를 반복하지 말고, 에러 메시지를 포함하여 다른 접근을 시도하세요",
    });
  }
}

function detectModelMismatch(
  turns: Turn[],
  patterns: AntiPattern[],
): void {
  for (const turn of turns) {
    if (!turn.model) continue;

    const isExpensive = EXPENSIVE_MODELS.some((m) => turn.model!.includes(m));
    if (!isExpensive) continue;

    // Classify the prompt category using simple heuristics
    // (We can't import from prompt-coach here to avoid circular deps,
    //  so use a lightweight check)
    const prompt = turn.promptText.toLowerCase();
    const isSimple =
      // Exploration patterns
      /^(어떻게|뭐가|how|what|where|찾아|search|find|show me|보여|explain|설명|알려)/i.test(prompt) ||
      /\?$/.test(prompt.trim()) ||
      // Continuation patterns
      /^(계속|continue|다음|next|그리고|and then|go ahead|진행|이어서|ㄱㄱ)/i.test(prompt) ||
      // Review patterns
      /^(확인|검토|review|check|verify|테스트|test|validate|검증|보여줘|diff)\b/i.test(prompt);

    if (isSimple && turn.toolCallCount <= 3 && turn.outputTokens < 2000) {
      patterns.push({
        type: "model_mismatch",
        severity: "low",
        turnIndices: [turn.index],
        description: `턴 ${turn.index}: 단순 작업(${turn.toolCallCount} tools, ${turn.outputTokens} tokens)에 고비용 모델 사용`,
        wasteTokens: 0, // Cost difference is in pricing, not waste tokens
        suggestion: "탐색/확인/이어서 등 단순 작업은 Sonnet으로 충분합니다 (비용 5배 절감)",
      });
    }
  }
}

