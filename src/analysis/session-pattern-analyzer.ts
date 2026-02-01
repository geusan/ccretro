/**
 * Intra-session PQS pattern analysis (V2 — enriched).
 *
 * Analyzes turn-by-turn PQS changes within a single session to detect:
 * 1. Dip detection & cause — sudden PQS drops and their triggers
 * 2. Recovery speed — how many turns to recover after a dip
 * 3. Moving average — smoothed PQS trend (5-turn window)
 * 4. Phase segmentation — early/mid/late phase comparison with profiles
 * 5. Correction clustering — contiguous correction-heavy zones
 * 6. Dip reason inference — WHY did each dip happen
 * 7. Session insights — actionable recommendations
 */

import type { Database } from "sql.js";

// ─── Types ──────────────────────────────────────────────────────────

export interface TurnPQS {
  turnIndex: number;
  total: number;
  firstAttempt: number;
  scopeEfficiency: number;
  errorAvoidance: number;
  completion: number;
  toolErrors: number;
  corrections: number;
  promptText: string | null;
  // V2 enriched
  timeGapSeconds: number | null;
  toolCallCount: number;
  toolResultSize: number;
  thinkingUsed: boolean;
  textBlockCount: number;
  apiErrors: number;
  hadCompaction: boolean;
  wasFollowedByCorrection: boolean;
  cwd: string | null;
  // V3 context tracking
  contextRatio: number;
}

export type PromptCategory =
  | "generation"
  | "continuation"
  | "correction"
  | "debugging"
  | "exploration"
  | "review"
  | "refactor"
  | "other";

/** A sudden PQS drop of >= threshold points. */
export interface PQSDip {
  turnIndex: number;
  pqsBefore: number;
  pqsAt: number;
  drop: number;
  causes: DipCause[];
  promptSnippet: string;
  promptCategory: PromptCategory;
  reason: DipReason;
}

export interface DipCause {
  component: "firstAttempt" | "scopeEfficiency" | "errorAvoidance" | "completion";
  valueBefore: number;
  valueAt: number;
  delta: number;
}

export interface DipReason {
  primary: string;
  description: string;
  evidence: string[];
}

/** Recovery measurement after a dip. */
export interface Recovery {
  dipTurnIndex: number;
  dipPQS: number;
  recoveredTurnIndex: number | null;
  turnsToRecover: number | null;
  recoveredPQS: number | null;
}

/** 5-turn moving average data point. */
export interface MovingAveragePoint {
  turnIndex: number;
  rawPQS: number;
  ma5: number;
}

/** Session divided into 3 equal phases with profile. */
export interface PhaseSegment {
  phase: "early" | "mid" | "late";
  turnRange: [number, number];
  avgPQS: number;
  minPQS: number;
  maxPQS: number;
  stddev: number;
  turnCount: number;
  profile: PhaseProfile;
}

export interface PhaseProfile {
  categoryDistribution: Partial<Record<PromptCategory, number>>;
  avgToolCallCount: number;
  thinkingRatio: number;
  avgIdleSeconds: number | null;
  avgContextRatio: number;
}

/** A cluster of consecutive correction-heavy turns. */
export interface CorrectionCluster {
  startTurn: number;
  endTurn: number;
  turnCount: number;
  avgPQS: number;
  totalCorrections: number;
  totalToolErrors: number;
}

export interface SessionInsight {
  key: string;
  description: string;
  recommendation: string;
}

/** Aggregate session pattern result. */
export interface SessionPatternAnalysis {
  sessionId: string;
  turnCount: number;
  baselinePQS: number;
  dips: PQSDip[];
  recoveries: Recovery[];
  movingAverage: MovingAveragePoint[];
  phases: PhaseSegment[];
  correctionClusters: CorrectionCluster[];
  pattern: SessionPatternType;
  insights: SessionInsight[];
}

export type SessionPatternType =
  | "stable"
  | "warmup"
  | "fatigue"
  | "volatile"
  | "recovery"
  | "crash"
  | "mixed";

// ─── Constants ──────────────────────────────────────────────────────

const DIP_THRESHOLD = 20;
const MA_WINDOW = 5;
const RECOVERY_BASELINE_MARGIN = 10;
const CORRECTION_CLUSTER_MIN_TURNS = 2;

// ─── Prompt Classification ──────────────────────────────────────────

const CATEGORY_RULES: { category: PromptCategory; patterns: RegExp[] }[] = [
  {
    category: "correction",
    patterns: [
      /^(no[, ]|not that|wrong|instead|actually|try again|undo|revert|go back|start over)/i,
      /^(아니|다시|되돌|취소|잘못|아닌데|그게 아니라)/,
    ],
  },
  {
    category: "debugging",
    patterns: [
      /\b(error|에러|bug|버그|fail|실패|왜|why|안 ?되|안 ?돼|doesn't work|not working|broken|문제|issue|로그|log|stack ?trace)\b/i,
    ],
  },
  {
    category: "exploration",
    patterns: [
      /^(어떻게|뭐가|how|what|where|찾아|search|find|show me|보여|explain|설명|알려)/i,
      /\?$/,
    ],
  },
  {
    category: "review",
    patterns: [
      /\b(확인|검토|review|check|verify|테스트|test|validate|검증|보여줘|diff)\b/i,
    ],
  },
  {
    category: "refactor",
    patterns: [
      /\b(리팩|refactor|개선|optimize|정리|clean ?up|simplify|rename|extract|reorganize)\b/i,
    ],
  },
  {
    category: "continuation",
    patterns: [
      /^(계속|continue|다음|next|그리고|and then|go ahead|진행|이어서|ㄱㄱ)/i,
    ],
  },
  {
    category: "generation",
    patterns: [
      /\b(만들어|생성|create|add|구현|implement|build|write|작성|new|추가|설치|install|배포|deploy)\b/i,
    ],
  },
];

function classifyPrompt(text: string | null): PromptCategory {
  if (!text) return "other";
  const trimmed = text.trim();
  for (const rule of CATEGORY_RULES) {
    if (rule.patterns.some((p) => p.test(trimmed))) {
      return rule.category;
    }
  }
  return "other";
}

// ─── Main Analysis ──────────────────────────────────────────────────

export function analyzeSessionPatterns(
  db: Database,
  sessionId: string
): SessionPatternAnalysis | null {
  const turns = loadTurnPQS(db, sessionId);
  if (turns.length < 3) return null;

  const baselinePQS = computeBaseline(turns);
  const dips = detectDips(turns);
  const recoveries = measureRecoveries(turns, dips, baselinePQS);
  const movingAverage = computeMovingAverage(turns);
  const phases = segmentPhases(turns);
  const correctionClusters = detectCorrectionClusters(turns);
  const pattern = classifyPattern(phases, dips, recoveries, turns);
  const insights = generateInsights(dips, recoveries, phases, correctionClusters, turns, pattern);

  return {
    sessionId,
    turnCount: turns.length,
    baselinePQS,
    dips,
    recoveries,
    movingAverage,
    phases,
    correctionClusters,
    pattern,
    insights,
  };
}

// ─── Data Loading ───────────────────────────────────────────────────

function loadTurnPQS(db: Database, sessionId: string): TurnPQS[] {
  const rows = db.exec(
    `SELECT turn_index, pqs_total, pqs_first_attempt, pqs_scope_efficiency,
            pqs_error_avoidance, pqs_completion, tool_errors, corrections, prompt_text,
            time_gap_seconds, tool_call_count, tool_result_size,
            thinking_used, text_block_count, api_errors,
            had_compaction, was_followed_by_correction, cwd,
            context_ratio
     FROM turns
     WHERE session_id = ?
     ORDER BY turn_index`,
    [sessionId]
  );

  if (!rows[0]) return [];

  return rows[0].values.map((r) => ({
    turnIndex: r[0] as number,
    total: r[1] as number,
    firstAttempt: r[2] as number,
    scopeEfficiency: r[3] as number,
    errorAvoidance: r[4] as number,
    completion: r[5] as number,
    toolErrors: r[6] as number,
    corrections: r[7] as number,
    promptText: r[8] as string | null,
    timeGapSeconds: r[9] as number | null,
    toolCallCount: (r[10] as number) ?? 0,
    toolResultSize: (r[11] as number) ?? 0,
    thinkingUsed: (r[12] as number) === 1,
    textBlockCount: (r[13] as number) ?? 0,
    apiErrors: (r[14] as number) ?? 0,
    hadCompaction: (r[15] as number) === 1,
    wasFollowedByCorrection: (r[16] as number) === 1,
    cwd: r[17] as string | null,
    contextRatio: (r[18] as number) ?? 0,
  }));
}

function computeBaseline(turns: TurnPQS[]): number {
  const sorted = [...turns].map((t) => t.total).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? Math.round((sorted[mid - 1] + sorted[mid]) / 2)
    : sorted[mid];
}

// ─── 1. Dip Detection + Reason ──────────────────────────────────────

function detectDips(turns: TurnPQS[]): PQSDip[] {
  const dips: PQSDip[] = [];

  for (let i = 1; i < turns.length; i++) {
    const prev = turns[i - 1];
    const curr = turns[i];
    const drop = prev.total - curr.total;

    if (drop >= DIP_THRESHOLD) {
      const causes: DipCause[] = [];
      const components = [
        { key: "firstAttempt" as const, before: prev.firstAttempt, at: curr.firstAttempt },
        { key: "scopeEfficiency" as const, before: prev.scopeEfficiency, at: curr.scopeEfficiency },
        { key: "errorAvoidance" as const, before: prev.errorAvoidance, at: curr.errorAvoidance },
        { key: "completion" as const, before: prev.completion, at: curr.completion },
      ];

      for (const c of components) {
        const delta = c.before - c.at;
        if (delta > 0) {
          causes.push({ component: c.key, valueBefore: c.before, valueAt: c.at, delta });
        }
      }
      causes.sort((a, b) => b.delta - a.delta);

      const snippet = curr.promptText
        ? curr.promptText.slice(0, 120).replace(/\n/g, " ")
        : "";

      const promptCategory = classifyPrompt(curr.promptText);
      const reason = inferDipReason(curr, causes, promptCategory);

      dips.push({
        turnIndex: curr.turnIndex,
        pqsBefore: prev.total,
        pqsAt: curr.total,
        drop,
        causes,
        promptSnippet: snippet,
        promptCategory,
        reason,
      });
    }
  }

  return dips;
}

function inferDipReason(
  turn: TurnPQS,
  causes: DipCause[],
  category: PromptCategory
): DipReason {
  const evidence: string[] = [];

  // Check for tool cascade failure
  if (turn.toolCallCount >= 5 && turn.toolErrors >= 2) {
    evidence.push(`${turn.toolCallCount} tool calls, ${turn.toolErrors} errors`);
    return {
      primary: "tool_cascade_failure",
      description: "여러 도구 호출 중 연쇄 실패",
      evidence,
    };
  }

  // Check for context compaction
  if (turn.hadCompaction) {
    evidence.push("context compaction occurred");
    return {
      primary: "context_overflow",
      description: "컨텍스트 압축 발생으로 품질 저하",
      evidence,
    };
  }

  // Check for API errors
  if (turn.apiErrors > 0) {
    evidence.push(`${turn.apiErrors} API errors`);
    return {
      primary: "api_instability",
      description: "API 에러로 재시도 비용 발생",
      evidence,
    };
  }

  // Check for cold start after long idle
  if (turn.timeGapSeconds !== null && turn.timeGapSeconds > 300) {
    const minutes = Math.round(turn.timeGapSeconds / 60);
    evidence.push(`${minutes}min idle before this turn`);
    return {
      primary: "context_cold_start",
      description: "긴 중단 후 컨텍스트 로스",
      evidence,
    };
  }

  // Check for correction overhead
  if (category === "correction") {
    evidence.push(`prompt classified as correction`);
    return {
      primary: "correction_overhead",
      description: "이전 턴 결과 수정으로 인한 비용",
      evidence,
    };
  }

  // Check for large scope (token efficiency drop + many tool calls)
  const hasEffDrop = causes.some((c) => c.component === "scopeEfficiency" && c.delta >= 15);
  if (hasEffDrop && turn.toolCallCount >= 3) {
    evidence.push(`${turn.toolCallCount} tool calls, scope_efficiency dropped`);
    if (turn.promptText) evidence.push(`prompt ${turn.promptText.length} chars`);
    return {
      primary: "large_scope_request",
      description: "범위가 큰 요청으로 큰 응답 생성",
      evidence,
    };
  }

  // Check for tool errors (fewer than cascade)
  if (turn.toolErrors >= 2) {
    evidence.push(`${turn.toolErrors} tool errors`);
    return {
      primary: "tool_errors",
      description: "도구 실행 에러 발생",
      evidence,
    };
  }

  // Token efficiency drop without many tools = large response
  if (hasEffDrop) {
    evidence.push("scope_efficiency dropped to 0");
    return {
      primary: "large_response",
      description: "평균보다 큰 응답 생성 (토큰 효율 저하)",
      evidence,
    };
  }

  // Fallback
  const topCause = causes[0];
  if (topCause) {
    evidence.push(`${topCause.component}: ${topCause.valueBefore} -> ${topCause.valueAt}`);
  }
  return {
    primary: "unknown",
    description: "명확한 단일 원인 없음",
    evidence,
  };
}

// ─── 2. Recovery Speed ─────────────────────────────────────────────

function measureRecoveries(
  turns: TurnPQS[],
  dips: PQSDip[],
  baseline: number
): Recovery[] {
  const recoveryTarget = baseline - RECOVERY_BASELINE_MARGIN;

  return dips.map((dip) => {
    const dipIdx = turns.findIndex((t) => t.turnIndex === dip.turnIndex);
    if (dipIdx === -1) {
      return { dipTurnIndex: dip.turnIndex, dipPQS: dip.pqsAt, recoveredTurnIndex: null, turnsToRecover: null, recoveredPQS: null };
    }

    for (let j = dipIdx + 1; j < turns.length; j++) {
      if (turns[j].total >= recoveryTarget) {
        return {
          dipTurnIndex: dip.turnIndex,
          dipPQS: dip.pqsAt,
          recoveredTurnIndex: turns[j].turnIndex,
          turnsToRecover: j - dipIdx,
          recoveredPQS: turns[j].total,
        };
      }
    }

    return {
      dipTurnIndex: dip.turnIndex,
      dipPQS: dip.pqsAt,
      recoveredTurnIndex: null,
      turnsToRecover: null,
      recoveredPQS: null,
    };
  });
}

// ─── 3. Moving Average ─────────────────────────────────────────────

function computeMovingAverage(turns: TurnPQS[]): MovingAveragePoint[] {
  return turns.map((turn, i) => {
    const windowStart = Math.max(0, i - Math.floor(MA_WINDOW / 2));
    const windowEnd = Math.min(turns.length, windowStart + MA_WINDOW);
    const actualStart = Math.max(0, windowEnd - MA_WINDOW);

    const window = turns.slice(actualStart, windowEnd);
    const ma = Math.round(
      window.reduce((sum, t) => sum + t.total, 0) / window.length
    );

    return { turnIndex: turn.turnIndex, rawPQS: turn.total, ma5: ma };
  });
}

// ─── 4. Phase Segmentation with Profile ─────────────────────────────

function segmentPhases(turns: TurnPQS[]): PhaseSegment[] {
  const n = turns.length;
  if (n < 3) return [];

  const thirdLen = Math.ceil(n / 3);
  const segments: { phase: "early" | "mid" | "late"; turns: TurnPQS[] }[] = [
    { phase: "early", turns: turns.slice(0, thirdLen) },
    { phase: "mid", turns: turns.slice(thirdLen, thirdLen * 2) },
    { phase: "late", turns: turns.slice(thirdLen * 2) },
  ];

  return segments
    .filter((s) => s.turns.length > 0)
    .map((s) => {
      const pqs = s.turns.map((t) => t.total);
      const avg = pqs.reduce((a, b) => a + b, 0) / pqs.length;
      const variance = pqs.reduce((sum, v) => sum + (v - avg) ** 2, 0) / pqs.length;

      // Build phase profile
      const catCounts: Partial<Record<PromptCategory, number>> = {};
      for (const t of s.turns) {
        const cat = classifyPrompt(t.promptText);
        catCounts[cat] = (catCounts[cat] ?? 0) + 1;
      }

      const avgToolCallCount = s.turns.length > 0
        ? Math.round(s.turns.reduce((sum, t) => sum + t.toolCallCount, 0) / s.turns.length * 10) / 10
        : 0;

      const thinkingCount = s.turns.filter((t) => t.thinkingUsed).length;
      const thinkingRatio = s.turns.length > 0
        ? Math.round(thinkingCount / s.turns.length * 100) / 100
        : 0;

      const idleTurns = s.turns.filter((t) => t.timeGapSeconds !== null);
      const avgIdleSeconds = idleTurns.length > 0
        ? Math.round(idleTurns.reduce((sum, t) => sum + t.timeGapSeconds!, 0) / idleTurns.length)
        : null;

      const avgContextRatio = s.turns.length > 0
        ? Math.round(s.turns.reduce((sum, t) => sum + t.contextRatio, 0) / s.turns.length * 1000) / 1000
        : 0;

      return {
        phase: s.phase,
        turnRange: [s.turns[0].turnIndex, s.turns[s.turns.length - 1].turnIndex] as [number, number],
        avgPQS: Math.round(avg * 10) / 10,
        minPQS: Math.min(...pqs),
        maxPQS: Math.max(...pqs),
        stddev: Math.round(Math.sqrt(variance) * 10) / 10,
        turnCount: pqs.length,
        profile: {
          categoryDistribution: catCounts,
          avgToolCallCount,
          thinkingRatio,
          avgIdleSeconds,
          avgContextRatio,
        },
      };
    });
}

// ─── 5. Correction Clustering ──────────────────────────────────────

function detectCorrectionClusters(turns: TurnPQS[]): CorrectionCluster[] {
  const clusters: CorrectionCluster[] = [];
  let clusterStart = -1;

  for (let i = 0; i < turns.length; i++) {
    const isTroubled = turns[i].corrections > 0 || turns[i].toolErrors >= 2;

    if (isTroubled) {
      if (clusterStart === -1) clusterStart = i;
    } else {
      if (clusterStart !== -1) {
        maybeAddCluster(turns, clusterStart, i - 1, clusters);
        clusterStart = -1;
      }
    }
  }

  if (clusterStart !== -1) {
    maybeAddCluster(turns, clusterStart, turns.length - 1, clusters);
  }

  return clusters;
}

function maybeAddCluster(
  turns: TurnPQS[],
  startIdx: number,
  endIdx: number,
  clusters: CorrectionCluster[]
): void {
  const count = endIdx - startIdx + 1;
  if (count < CORRECTION_CLUSTER_MIN_TURNS) return;

  const slice = turns.slice(startIdx, endIdx + 1);
  clusters.push({
    startTurn: turns[startIdx].turnIndex,
    endTurn: turns[endIdx].turnIndex,
    turnCount: count,
    avgPQS: Math.round(slice.reduce((s, t) => s + t.total, 0) / slice.length),
    totalCorrections: slice.reduce((s, t) => s + t.corrections, 0),
    totalToolErrors: slice.reduce((s, t) => s + t.toolErrors, 0),
  });
}

// ─── Pattern Classification ─────────────────────────────────────────

function classifyPattern(
  phases: PhaseSegment[],
  dips: PQSDip[],
  recoveries: Recovery[],
  turns: TurnPQS[]
): SessionPatternType {
  if (phases.length < 3) return "mixed";

  const early = phases.find((p) => p.phase === "early")!;
  const mid = phases.find((p) => p.phase === "mid")!;
  const late = phases.find((p) => p.phase === "late")!;

  const allPQS = turns.map((t) => t.total);
  const globalAvg = allPQS.reduce((a, b) => a + b, 0) / allPQS.length;
  const globalStddev = Math.sqrt(
    allPQS.reduce((sum, v) => sum + (v - globalAvg) ** 2, 0) / allPQS.length
  );

  if (globalStddev >= 15) return "volatile";
  if (globalStddev < 8 && dips.length === 0) return "stable";

  const midLateAvg = (mid.avgPQS + late.avgPQS) / 2;
  if (midLateAvg - early.avgPQS >= 8) return "warmup";

  const earlyMidAvg = (early.avgPQS + mid.avgPQS) / 2;
  if (earlyMidAvg - late.avgPQS >= 8) return "fatigue";

  const lateDips = dips.filter((d) => {
    const turnIdx = turns.findIndex((t) => t.turnIndex === d.turnIndex);
    return turnIdx >= turns.length * 0.66;
  });
  const unrecoveredLateDips = lateDips.filter((d) => {
    const r = recoveries.find((rec) => rec.dipTurnIndex === d.turnIndex);
    return r && r.recoveredTurnIndex === null;
  });
  if (unrecoveredLateDips.length > 0) return "crash";

  if (dips.length > 0) {
    const allRecovered = recoveries.every(
      (r) => r.turnsToRecover !== null && r.turnsToRecover <= 3
    );
    if (allRecovered) return "recovery";
  }

  if (globalStddev < 8) return "stable";

  return "mixed";
}

// ─── 6. Session Insights ────────────────────────────────────────────

function generateInsights(
  dips: PQSDip[],
  recoveries: Recovery[],
  phases: PhaseSegment[],
  clusters: CorrectionCluster[],
  turns: TurnPQS[],
  pattern: SessionPatternType
): SessionInsight[] {
  const insights: SessionInsight[] = [];

  // Insight: dips concentrated in a prompt category
  if (dips.length >= 2) {
    const catCounts = new Map<PromptCategory, number>();
    for (const d of dips) {
      catCounts.set(d.promptCategory, (catCounts.get(d.promptCategory) ?? 0) + 1);
    }
    const dominant = [...catCounts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (dominant && dominant[1] >= 2 && dominant[1] / dips.length >= 0.5) {
      const catLabel = CATEGORY_LABELS[dominant[0]] ?? dominant[0];
      insights.push({
        key: "dip_category_concentration",
        description: `Dip이 "${catLabel}" 유형 프롬프트에 집중됨 (${dominant[1]}/${dips.length})`,
        recommendation: dominant[0] === "generation"
          ? "복잡한 생성 요청을 더 작은 단위로 분할하면 PQS 안정성 향상 가능"
          : dominant[0] === "debugging"
          ? "디버깅 시 에러 메시지와 재현 조건을 함께 전달하면 도구 에러 감소 가능"
          : `${catLabel} 요청의 구체성을 높이면 dip 빈도 감소 가능`,
      });
    }
  }

  // Insight: dips with same reason
  if (dips.length >= 2) {
    const reasonCounts = new Map<string, number>();
    for (const d of dips) {
      reasonCounts.set(d.reason.primary, (reasonCounts.get(d.reason.primary) ?? 0) + 1);
    }
    const dominantReason = [...reasonCounts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (dominantReason && dominantReason[1] >= 2 && dominantReason[0] !== "unknown") {
      const reasonLabel = REASON_LABELS[dominantReason[0]] ?? dominantReason[0];
      insights.push({
        key: "recurring_dip_reason",
        description: `반복되는 dip 원인: ${reasonLabel} (${dominantReason[1]}회)`,
        recommendation: REASON_RECOMMENDATIONS[dominantReason[0]] ?? "패턴을 분석하여 원인 제거 필요",
      });
    }
  }

  // Insight: correction clusters
  if (clusters.length > 0) {
    const totalClusterTurns = clusters.reduce((s, c) => s + c.turnCount, 0);
    insights.push({
      key: "correction_clusters",
      description: `${clusters.length}개의 correction 집중 구간 (총 ${totalClusterTurns}턴)`,
      recommendation: "요구사항을 더 구체적으로 전달하면 correction 줄일 수 있음",
    });
  }

  // Insight: fatigue + compaction
  if (pattern === "fatigue" || pattern === "crash") {
    const latePhase = phases.find((p) => p.phase === "late");
    const lateCompactions = turns
      .filter((t) => {
        if (!latePhase) return false;
        return t.turnIndex >= latePhase.turnRange[0] && t.hadCompaction;
      }).length;
    if (lateCompactions > 0) {
      insights.push({
        key: "late_compaction",
        description: `후반부에서 context compaction ${lateCompactions}회 발생`,
        recommendation: "세션이 길어지면 새 세션 시작 권장 (컨텍스트 압축이 품질에 영향)",
      });
    }
  }

  // Insight: healthy recovery
  if (dips.length > 0 && recoveries.every((r) => r.turnsToRecover !== null && r.turnsToRecover <= 2)) {
    insights.push({
      key: "healthy_recovery",
      description: `모든 dip에서 1-2턴 내 회복`,
      recommendation: "전반적으로 건강한 세션. 현재 프롬프트 전략 유지",
    });
  }

  // Insight: long idle gaps correlating with dips
  const idleDips = dips.filter((d) => {
    const turn = turns.find((t) => t.turnIndex === d.turnIndex);
    return turn && turn.timeGapSeconds !== null && turn.timeGapSeconds > 180;
  });
  if (idleDips.length >= 2) {
    insights.push({
      key: "idle_dip_correlation",
      description: `${idleDips.length}개 dip이 3분+ 대기 후 발생`,
      recommendation: "긴 중단 후 복귀 시 간단한 확인 프롬프트로 컨텍스트를 워밍업하면 도움",
    });
  }

  return insights;
}

const CATEGORY_LABELS: Record<string, string> = {
  generation: "생성/구현",
  continuation: "계속/진행",
  correction: "수정/되돌림",
  debugging: "디버깅",
  exploration: "탐색/질문",
  review: "검토/확인",
  refactor: "리팩토링",
  other: "기타",
};

const REASON_LABELS: Record<string, string> = {
  tool_cascade_failure: "도구 연쇄 실패",
  large_scope_request: "큰 범위 요청",
  large_response: "큰 응답 생성",
  correction_overhead: "수정 비용",
  context_overflow: "컨텍스트 압축",
  api_instability: "API 에러",
  context_cold_start: "긴 중단 후 복귀",
  tool_errors: "도구 에러",
};

const REASON_RECOMMENDATIONS: Record<string, string> = {
  tool_cascade_failure: "요청 범위를 줄이거나, 단계별로 나누어 진행하면 연쇄 에러 방지 가능",
  large_scope_request: "큰 요청을 작은 단위로 분할하면 토큰 효율 향상",
  large_response: "응답 범위를 제한하는 지시(예: 파일 하나씩)를 추가하면 효율 향상",
  correction_overhead: "초기 요구사항을 구체적으로 전달하면 수정 빈도 감소",
  context_overflow: "세션이 길어지면 새 세션 시작 권장",
  api_instability: "API 상태 확인 필요. 재시도가 자동 처리되므로 큰 조치 불필요",
  context_cold_start: "긴 중단 후 복귀 시 상태 확인 프롬프트로 워밍업 권장",
  tool_errors: "에러 발생 도구의 입력 패턴을 점검하면 에러율 감소 가능",
};
