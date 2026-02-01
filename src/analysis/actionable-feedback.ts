import type { SessionAnalysis } from "./session-analyzer.js";
import type { AntiPattern } from "./waste-detector.js";
import { estimateCost } from "../utils/cost.js";
import type { TokenUsage } from "../parser/session-types.js";

// ─── Interfaces ──────────────────────────────────────────────────────

export interface ActionItem {
  /** Priority rank (1 = highest impact) */
  priority: number;
  /** Action category */
  category: "split_session" | "improve_prompt" | "reduce_context" | "switch_model" | "avoid_retry";
  /** One-line action description (Korean) */
  action: string;
  /** Estimated savings in USD */
  savingsUsd: number;
  /** Estimated turns saved */
  turnsSaved: number;
  /** Evidence: which turns/patterns triggered this */
  evidence: string;
}

export interface ActionableFeedback {
  /** Total potential savings across all actions */
  totalSavingsUsd: number;
  /** Total turns that could have been saved */
  totalTurnsSaved: number;
  /** Ordered list of action items (highest impact first) */
  actions: ActionItem[];
  /** One-line verdict */
  verdict: string;
}

// ─── Computation ─────────────────────────────────────────────────────

export function generateActionableFeedback(analysis: SessionAnalysis): ActionableFeedback {
  const actions: ActionItem[] = [];
  const model = analysis.session.model ?? "claude-sonnet-4-5-20250929";

  // 1. Session splitting savings (from compaction)
  computeSplitSessionSavings(analysis, model, actions);

  // 2. Correction/retry savings
  computeRetrySavings(analysis, model, actions);

  // 3. Context stuffing savings
  computeContextSavings(analysis, model, actions);

  // 4. Model mismatch savings
  computeModelSavings(analysis, actions);

  // 5. Anti-pattern specific actions
  computeAntiPatternActions(analysis, actions);

  // Sort by savings (highest first) and assign priorities
  actions.sort((a, b) => b.savingsUsd - a.savingsUsd || b.turnsSaved - a.turnsSaved);
  actions.forEach((a, i) => { a.priority = i + 1; });

  const totalSavingsUsd = Math.round(actions.reduce((s, a) => s + a.savingsUsd, 0) * 100) / 100;
  const totalTurnsSaved = actions.reduce((s, a) => s + a.turnsSaved, 0);

  const verdict = generateVerdict(analysis, totalSavingsUsd, totalTurnsSaved);

  return { totalSavingsUsd, totalTurnsSaved, actions, verdict };
}

// ─── Individual Savings Computations ─────────────────────────────────

function computeSplitSessionSavings(
  analysis: SessionAnalysis,
  model: string,
  actions: ActionItem[],
): void {
  const ce = analysis.contextEfficiency;
  if (!ce || ce.compactionCount === 0) return;

  // Each compaction loses context and causes regeneration.
  // Estimate: the output tokens after compaction are partially wasted
  // because the model lost context and may produce inferior results.
  const compactionTurns = analysis.turns.filter(t => t.hadCompaction);
  let wasteTokens = 0;
  for (const t of compactionTurns) {
    wasteTokens += t.outputTokens;
  }

  const usage: TokenUsage = {
    input_tokens: 0,
    output_tokens: wasteTokens,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };
  const savings = estimateCost(usage, model);

  if (savings > 0) {
    actions.push({
      priority: 0,
      category: "split_session",
      action: `${ce.turnsBeforeFirstCompaction}턴 전후로 세션을 분할했다면 ~${formatUsd(savings)} 절감 가능`,
      savingsUsd: savings,
      turnsSaved: 0,
      evidence: `${ce.compactionCount}회 컨텍스트 압축, peak ${(ce.peakContextRatio * 100).toFixed(0)}%`,
    });
  }
}

function computeRetrySavings(
  analysis: SessionAnalysis,
  model: string,
  actions: ActionItem[],
): void {
  const w = analysis.waste;
  const correctionCount = w.corrections.length;
  const duplicateCount = w.duplicatePrompts.length;

  if (correctionCount === 0 && duplicateCount === 0) return;

  // Corrections: the corrected turn's output was wasted
  let wasteTokens = 0;
  for (const corr of w.corrections) {
    if (corr.turnIndex < analysis.turns.length) {
      wasteTokens += analysis.turns[corr.turnIndex].outputTokens;
    }
  }
  // Duplicates: the later turn was redundant
  const countedDups = new Set<number>();
  for (const dup of w.duplicatePrompts) {
    if (!countedDups.has(dup.turnB) && dup.turnB < analysis.turns.length) {
      wasteTokens += analysis.turns[dup.turnB].outputTokens;
      countedDups.add(dup.turnB);
    }
  }

  const usage: TokenUsage = {
    input_tokens: 0,
    output_tokens: wasteTokens,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };
  const savings = estimateCost(usage, model);
  const turnsSaved = correctionCount + duplicateCount;

  if (savings > 0 || turnsSaved > 0) {
    actions.push({
      priority: 0,
      category: "avoid_retry",
      action: `첫 프롬프트에 의도/제약 조건을 명확히 했다면 ~${formatUsd(savings)} / ${turnsSaved}턴 절감 가능`,
      savingsUsd: savings,
      turnsSaved,
      evidence: `${correctionCount}회 수정, ${duplicateCount}회 중복 프롬프트`,
    });
  }
}

function computeContextSavings(
  analysis: SessionAnalysis,
  model: string,
  actions: ActionItem[],
): void {
  const stuffingPatterns = analysis.waste.antiPatterns?.filter(
    (ap) => ap.type === "context_stuffing"
  ) ?? [];

  if (stuffingPatterns.length === 0) return;

  // Context stuffing leads to faster context exhaustion and compaction.
  // Estimate: if large tool results were trimmed to 10% of context,
  // the saved tokens would translate to more turns before compaction.
  let totalExcessTokens = 0;
  for (const ap of stuffingPatterns) {
    for (const idx of ap.turnIndices) {
      if (idx < analysis.turns.length) {
        const turn = analysis.turns[idx];
        const model_ = turn.model ?? model;
        const contextWindow = 200_000; // simplified
        const threshold = contextWindow * 0.1;
        if (turn.toolResultSize > threshold) {
          totalExcessTokens += turn.toolResultSize - threshold;
        }
      }
    }
  }

  // Excess tokens saved in input cost (cached or not)
  const usage: TokenUsage = {
    input_tokens: totalExcessTokens,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };
  const savings = estimateCost(usage, model);

  if (savings > 0.01) {
    actions.push({
      priority: 0,
      category: "reduce_context",
      action: `Read tool에 offset/limit을 사용했다면 ~${formatUsd(savings)} 절감 가능 (${totalExcessTokens.toLocaleString()} tokens 절약)`,
      savingsUsd: savings,
      turnsSaved: 0,
      evidence: `${stuffingPatterns.length}개 턴에서 과도한 컨텍스트 소비`,
    });
  }
}

function computeModelSavings(
  analysis: SessionAnalysis,
  actions: ActionItem[],
): void {
  const mismatchPatterns = analysis.waste.antiPatterns?.filter(
    (ap) => ap.type === "model_mismatch"
  ) ?? [];

  if (mismatchPatterns.length === 0) return;

  // Calculate cost difference between opus and sonnet for these turns
  let opusCost = 0;
  let sonnetCost = 0;

  for (const ap of mismatchPatterns) {
    for (const idx of ap.turnIndices) {
      if (idx < analysis.turns.length) {
        const turn = analysis.turns[idx];
        const usage: TokenUsage = {
          input_tokens: turn.inputTokens,
          output_tokens: turn.outputTokens,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        };
        opusCost += estimateCost(usage, "claude-opus-4-5-20251101");
        sonnetCost += estimateCost(usage, "claude-sonnet-4-5-20250929");
      }
    }
  }

  const savings = Math.max(0, opusCost - sonnetCost);
  if (savings > 0.01) {
    actions.push({
      priority: 0,
      category: "switch_model",
      action: `단순 작업 ${mismatchPatterns.length}건을 Sonnet으로 전환하면 ~${formatUsd(savings)} 절감 가능`,
      savingsUsd: Math.round(savings * 100) / 100,
      turnsSaved: 0,
      evidence: `${mismatchPatterns.length}개 턴에서 Opus 사용 (탐색/확인/이어서 등)`,
    });
  }
}

function computeAntiPatternActions(
  analysis: SessionAnalysis,
  actions: ActionItem[],
): void {
  const aps = analysis.waste.antiPatterns ?? [];

  // Shotgun debugging
  const shotgun = aps.filter((ap) => ap.type === "shotgun_debugging");
  if (shotgun.length > 0) {
    const totalWaste = shotgun.reduce((s, ap) => s + ap.wasteTokens, 0);
    const model = analysis.session.model ?? "claude-sonnet-4-5-20250929";
    const usage: TokenUsage = {
      input_tokens: 0,
      output_tokens: totalWaste,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    };
    const savings = estimateCost(usage, model);
    const turnsSaved = shotgun.reduce((s, ap) => s + Math.max(0, ap.turnIndices.length - 1), 0);

    if (savings > 0 || turnsSaved > 0) {
      actions.push({
        priority: 0,
        category: "improve_prompt",
        action: `에러 메시지를 포함한 체계적 디버깅으로 ~${formatUsd(savings)} / ${turnsSaved}턴 절감 가능`,
        savingsUsd: savings,
        turnsSaved,
        evidence: `${shotgun.length}회 shotgun debugging 패턴 감지`,
      });
    }
  }

  // Blind retry
  const blindRetry = aps.filter((ap) => ap.type === "blind_retry");
  if (blindRetry.length > 0) {
    actions.push({
      priority: 0,
      category: "improve_prompt",
      action: `에러 후 다른 접근법을 시도했다면 ${blindRetry.length}턴 절감 가능`,
      savingsUsd: 0,
      turnsSaved: blindRetry.length,
      evidence: `${blindRetry.length}회 blind retry 감지`,
    });
  }
}

// ─── Verdict ─────────────────────────────────────────────────────────

function generateVerdict(
  analysis: SessionAnalysis,
  totalSavingsUsd: number,
  totalTurnsSaved: number,
): string {
  const costPct = analysis.tokens.estimatedCostUsd > 0
    ? Math.round((totalSavingsUsd / analysis.tokens.estimatedCostUsd) * 100)
    : 0;

  if (totalSavingsUsd === 0 && totalTurnsSaved === 0) {
    return "효율적인 세션입니다. 개선할 여지가 거의 없습니다.";
  }

  if (costPct >= 20) {
    return `비용의 ${costPct}%인 ~${formatUsd(totalSavingsUsd)}를 절감할 수 있었습니다. 세션 분할과 프롬프트 개선이 큰 효과를 줍니다.`;
  }

  if (totalTurnsSaved >= 3) {
    return `${totalTurnsSaved}턴을 줄일 수 있었습니다. 첫 프롬프트의 정확도를 높이면 반복이 줄어듭니다.`;
  }

  return `~${formatUsd(totalSavingsUsd)} 절감 가능. 작은 개선이지만 누적되면 의미 있습니다.`;
}

// ─── Utility ─────────────────────────────────────────────────────────

function formatUsd(usd: number): string {
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}
