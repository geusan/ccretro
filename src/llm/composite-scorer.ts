/**
 * Composite scoring: blends structural PQS, heuristic PTQS, and LLM scores.
 */

import type { LLMTurnScore } from "./turn-evaluator.js";
import type { PromptTextQuality } from "../analysis/prompt-coach.js";

// ─── Interfaces ──────────────────────────────────────────────────────

export type ScoreConfidence = "high" | "medium" | "low";

export interface CompositeTurnScore {
  turnIndex: number;
  /** Original structural PQS (0-100) */
  structuralPQS: number;
  /** Heuristic PTQS (0-100) */
  heuristicPTQS: number;
  /** LLM scores (null if not evaluated) */
  llmScores: LLMTurnScore | null;
  /** Final composite PQS (0-100) */
  compositePQS: number;
  /** Confidence level */
  confidence: ScoreConfidence;
}

export interface CalibrationData {
  /** Per-category bias: mean(heuristicPTQS - llmEffectiveness) */
  categoryBiases: Record<string, number>;
  /** Pearson correlation between heuristic PTQS and LLM effectiveness */
  heuristicLLMCorrelation: number;
  /** Sample size used for calibration */
  sampleSize: number;
}

// ─── Composite Score Computation ─────────────────────────────────────

/**
 * Compute composite PQS for a single turn.
 *
 * With LLM evaluation:
 *   rawScore = 0.30 * structuralPQS + 0.15 * heuristicPTQS
 *            + 0.35 * llmEffectiveness + 0.10 * llmContext + 0.10 * llmScope
 *
 *   outcomeAttribution dampening:
 *     attribution = outcomeAttribution / 100  (0 = task-driven, 1 = prompt-driven)
 *     compositePQS = 50 + (rawScore - 50) * attribution
 *
 *   When attribution is low (task was trivially easy or impossibly hard),
 *   the score is pulled toward neutral (50), reducing unfair penalties/rewards.
 *   When attribution is high (prompt quality determined outcome), score is preserved.
 *
 * Without LLM (calibrated):
 *   compositePQS = 0.60 * structuralPQS + 0.40 * calibratedPTQS
 *
 * Without LLM (uncalibrated):
 *   compositePQS = 0.60 * structuralPQS + 0.40 * heuristicPTQS
 */
export function computeCompositeScore(
  turnIndex: number,
  structuralPQS: number,
  ptqs: PromptTextQuality,
  llmScore: LLMTurnScore | null,
  calibration: CalibrationData | null,
  category: string
): CompositeTurnScore {
  const heuristicPTQS = ptqs.total;

  // LLM score is valid if effectiveness is >= 0 (not a fallback)
  const hasValidLLM = llmScore !== null && llmScore.effectiveness >= 0;

  let compositePQS: number;
  let confidence: ScoreConfidence;

  if (hasValidLLM && llmScore) {
    // Full LLM-augmented scoring
    const rawScore =
      0.30 * structuralPQS +
      0.15 * heuristicPTQS +
      0.35 * llmScore.effectiveness +
      0.10 * llmScore.contextSufficiency +
      0.10 * llmScore.scopeAppropriateness;

    // Dampen by outcomeAttribution: low attribution → pull toward neutral (50)
    const attribution = Math.max(0.3, llmScore.outcomeAttribution / 100);
    compositePQS = 50 + (rawScore - 50) * attribution;
    confidence = "high";
  } else if (calibration && calibration.sampleSize >= 30) {
    // Calibrated heuristic (adjusted by learned category bias)
    const calibratedPTQS = applyCategoryBias(heuristicPTQS, category, calibration);
    compositePQS = 0.60 * structuralPQS + 0.40 * calibratedPTQS;
    confidence = "medium";
  } else {
    // Pure heuristic fallback
    compositePQS = 0.60 * structuralPQS + 0.40 * heuristicPTQS;
    confidence = "low";
  }

  compositePQS = Math.round(Math.max(0, Math.min(100, compositePQS)));

  return {
    turnIndex,
    structuralPQS,
    heuristicPTQS,
    llmScores: hasValidLLM ? llmScore : null,
    compositePQS,
    confidence,
  };
}

/**
 * Compute composite scores for all turns in a session.
 */
export function computeSessionCompositeScores(
  turns: Array<{
    index: number;
    structuralPQS: number;
    ptqs: PromptTextQuality;
    category: string;
  }>,
  llmScores: Map<number, LLMTurnScore>,
  calibration: CalibrationData | null
): CompositeTurnScore[] {
  return turns.map((turn) => {
    const llmScore = llmScores.get(turn.index) ?? null;
    return computeCompositeScore(
      turn.index,
      turn.structuralPQS,
      turn.ptqs,
      llmScore,
      calibration,
      turn.category
    );
  });
}

// ─── Calibration ─────────────────────────────────────────────────────

/**
 * Adjust heuristic PTQS by subtracting the learned category bias.
 * If heuristic consistently overscores "continuation" by 15, subtract 15 from continuations.
 */
function applyCategoryBias(
  heuristicPTQS: number,
  category: string,
  calibration: CalibrationData
): number {
  const bias = calibration.categoryBiases[category] ?? 0;
  return Math.max(0, Math.min(100, heuristicPTQS - bias));
}

/**
 * Compute calibration data from turns that have both heuristic and LLM scores.
 * Requires at least 30 samples for meaningful calibration.
 */
export function computeCalibration(
  samples: Array<{
    category: string;
    heuristicPTQS: number;
    llmEffectiveness: number;
  }>
): CalibrationData | null {
  if (samples.length < 30) return null;

  // Per-category bias
  const categoryGroups = new Map<string, Array<{ heuristic: number; llm: number }>>();
  for (const s of samples) {
    const arr = categoryGroups.get(s.category) ?? [];
    arr.push({ heuristic: s.heuristicPTQS, llm: s.llmEffectiveness });
    categoryGroups.set(s.category, arr);
  }

  const categoryBiases: Record<string, number> = {};
  for (const [category, pairs] of categoryGroups) {
    if (pairs.length >= 5) {
      const avgBias =
        pairs.reduce((sum, p) => sum + (p.heuristic - p.llm), 0) / pairs.length;
      categoryBiases[category] = Math.round(avgBias * 10) / 10;
    }
  }

  // Overall correlation
  const heuristics = samples.map((s) => s.heuristicPTQS);
  const llms = samples.map((s) => s.llmEffectiveness);
  const correlation = pearsonCorrelation(heuristics, llms);

  return {
    categoryBiases,
    heuristicLLMCorrelation: correlation,
    sampleSize: samples.length,
  };
}

function pearsonCorrelation(xs: number[], ys: number[]): number {
  const n = xs.length;
  if (n < 3) return 0;

  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;

  let num = 0;
  let denomX = 0;
  let denomY = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    num += dx * dy;
    denomX += dx * dx;
    denomY += dy * dy;
  }

  const denom = Math.sqrt(denomX * denomY);
  return denom > 0 ? Math.round((num / denom) * 1000) / 1000 : 0;
}
