import type { TurnAnalysis } from "./session-analyzer.js";
import { getContextWindow } from "../utils/cost.js";

// ─── Interfaces ──────────────────────────────────────────────────────

export interface ContextEfficiency {
  /** Context window size for the session model */
  contextWindow: number;
  /** Number of compaction events */
  compactionCount: number;
  /** Effective turns before first compaction (or all turns if none) */
  turnsBeforeFirstCompaction: number;
  /** Peak context ratio observed (0.0~1.0) */
  peakContextRatio: number;
  /** Turn index where peak occurred */
  peakTurnIndex: number;
  /** Average context growth per turn (tokens) */
  avgContextGrowthPerTurn: number;
  /** Estimated turns remaining until context exhaustion (from last turn) */
  estimatedTurnsRemaining: number | null;
  /** Context budget score (0~100) */
  budgetScore: number;
  /** Actionable advice */
  advice: ContextAdvice[];
}

export interface ContextAdvice {
  type: "split_session" | "approaching_limit" | "compaction_waste" | "efficient";
  severity: "info" | "warning" | "critical";
  message: string;
}

// ─── Computation ─────────────────────────────────────────────────────

export function computeContextEfficiency(
  turns: TurnAnalysis[],
  sessionModel: string | null,
): ContextEfficiency {
  const model = sessionModel ?? "claude-sonnet-4-5-20250929";
  const contextWindow = getContextWindow(model);

  if (turns.length === 0) {
    return {
      contextWindow,
      compactionCount: 0,
      turnsBeforeFirstCompaction: 0,
      peakContextRatio: 0,
      peakTurnIndex: 0,
      avgContextGrowthPerTurn: 0,
      estimatedTurnsRemaining: null,
      budgetScore: 100,
      advice: [],
    };
  }

  // Compaction events
  const compactionIndices = turns
    .filter(t => t.hadCompaction)
    .map(t => t.index);
  const compactionCount = compactionIndices.length;

  // Turns before first compaction
  const firstCompactionIdx = compactionIndices.length > 0
    ? compactionIndices[0]
    : turns.length;
  const turnsBeforeFirstCompaction = firstCompactionIdx;

  // Peak context ratio
  let peakContextRatio = 0;
  let peakTurnIndex = 0;
  for (const t of turns) {
    if (t.contextRatio > peakContextRatio) {
      peakContextRatio = t.contextRatio;
      peakTurnIndex = t.index;
    }
  }

  // Average context growth per turn
  // Use turns that have context data and are not post-compaction
  const contextValues: number[] = [];
  for (const t of turns) {
    if (t.contextTokens > 0) {
      contextValues.push(t.contextTokens);
    }
  }

  let avgContextGrowthPerTurn = 0;
  if (contextValues.length >= 2) {
    // Calculate average growth between consecutive measurements
    let totalGrowth = 0;
    let growthCount = 0;
    for (let i = 1; i < contextValues.length; i++) {
      const growth = contextValues[i] - contextValues[i - 1];
      if (growth > 0) {
        totalGrowth += growth;
        growthCount++;
      }
    }
    avgContextGrowthPerTurn = growthCount > 0
      ? Math.round(totalGrowth / growthCount)
      : 0;
  }

  // Estimated turns remaining
  const lastContextTokens = turns[turns.length - 1].contextTokens;
  const remaining = contextWindow - lastContextTokens;
  const estimatedTurnsRemaining = avgContextGrowthPerTurn > 0
    ? Math.max(0, Math.round(remaining / avgContextGrowthPerTurn))
    : null;

  // Budget score (0-100)
  const budgetScore = computeBudgetScore(
    compactionCount,
    peakContextRatio,
    turns.length,
    turnsBeforeFirstCompaction,
  );

  // Advice
  const advice = generateAdvice(
    compactionCount,
    peakContextRatio,
    estimatedTurnsRemaining,
    turns.length,
    turnsBeforeFirstCompaction,
  );

  return {
    contextWindow,
    compactionCount,
    turnsBeforeFirstCompaction,
    peakContextRatio: Math.round(peakContextRatio * 1000) / 1000,
    peakTurnIndex,
    avgContextGrowthPerTurn,
    estimatedTurnsRemaining,
    budgetScore,
    advice,
  };
}

function computeBudgetScore(
  compactionCount: number,
  peakContextRatio: number,
  totalTurns: number,
  turnsBeforeFirstCompaction: number,
): number {
  let score = 100;

  // Compaction penalty: -20 per compaction (major efficiency loss)
  score -= compactionCount * 20;

  // Peak context ratio penalty: if >80% of window was used
  if (peakContextRatio > 0.8) {
    score -= Math.round((peakContextRatio - 0.8) * 100);
  }

  // Reward for productive use before compaction
  // If compaction happened but many turns were completed, partial credit
  if (compactionCount > 0 && turnsBeforeFirstCompaction >= 5) {
    score += Math.min(10, turnsBeforeFirstCompaction);
  }

  return Math.max(0, Math.min(100, score));
}

function generateAdvice(
  compactionCount: number,
  peakContextRatio: number,
  estimatedTurnsRemaining: number | null,
  totalTurns: number,
  turnsBeforeFirstCompaction: number,
): ContextAdvice[] {
  const advice: ContextAdvice[] = [];

  if (compactionCount >= 2) {
    advice.push({
      type: "compaction_waste",
      severity: "critical",
      message: `컨텍스트 압축이 ${compactionCount}회 발생 — 세션을 나눠서 작업하면 맥락 손실과 비용을 줄일 수 있습니다`,
    });
  } else if (compactionCount === 1) {
    advice.push({
      type: "split_session",
      severity: "warning",
      message: `${turnsBeforeFirstCompaction}턴 후 컨텍스트 압축 발생 — 작업 ${turnsBeforeFirstCompaction}턴 전후로 새 세션을 시작하면 효율적`,
    });
  }

  if (estimatedTurnsRemaining !== null && estimatedTurnsRemaining <= 3 && compactionCount === 0) {
    advice.push({
      type: "approaching_limit",
      severity: "warning",
      message: `현재 속도로 약 ${estimatedTurnsRemaining}턴 후 컨텍스트 한계 도달 예상 — 새 세션 시작을 고려하세요`,
    });
  }

  if (peakContextRatio > 0.9 && compactionCount === 0) {
    advice.push({
      type: "approaching_limit",
      severity: "warning",
      message: `컨텍스트 사용률이 ${(peakContextRatio * 100).toFixed(0)}%까지 상승 — 한계에 가깝습니다`,
    });
  }

  if (advice.length === 0) {
    advice.push({
      type: "efficient",
      severity: "info",
      message: "컨텍스트 예산을 효율적으로 사용했습니다",
    });
  }

  return advice;
}
