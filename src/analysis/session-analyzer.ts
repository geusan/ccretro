import type {
  SessionRecord,
  AssistantRecord,
  UserRecord,
  SystemRecord,
  TokenUsage,
} from "../parser/session-types.js";
import type { Turn } from "./turn-builder.js";
import { buildTurns } from "./turn-builder.js";
import { detectWaste, type WasteReport, type AntiPattern } from "./waste-detector.js";
import { segmentTasks, summarizeSegments, type TaskSegment, type TaskSegmentSummary } from "./task-segmenter.js";
import { computeContextEfficiency, type ContextEfficiency } from "./context-efficiency.js";
import { generateActionableFeedback, type ActionableFeedback } from "./actionable-feedback.js";
import { estimateCost, getContextWindow } from "../utils/cost.js";
import { classifyPrompt, normalizePQS, CATEGORY_BASELINES, type PromptCategory } from "./prompt-coach.js";
import type { LLMTurnScore } from "../llm/turn-evaluator.js";
import type { ScoreConfidence } from "../llm/composite-scorer.js";
import {
  buildCorrectionSignals,
  buildCorrectionChains,
  annotateTurnsWithChains,
  type CorrectionChain,
  type ChainDetectionResult,
  type AnalysisUnit,
} from "./correction-chain.js";

export interface TurnAnalysis {
  index: number;
  promptText: string;
  promptLength: number;
  timestamp: string;
  outputTokens: number;
  inputTokens: number;
  toolsUsed: string[];
  toolErrors: number;
  corrections: number;
  stopReason: string | null;
  model: string | null;
  structuralPQS: {
    firstAttemptSuccess: number;
    scopeEfficiency: number;
    errorAvoidance: number;
    completion: number;
    total: number;
  };
  // V2 enriched fields
  toolCallCount: number;
  toolResultSize: number;
  thinkingUsed: boolean;
  textBlockCount: number;
  apiErrors: number;
  hadCompaction: boolean;
  wasFollowedByCorrection: boolean;
  cwd: string | null;
  // V3 context tracking
  contextTokens: number;
  contextRatio: number;
  // V4 category-normalised PQS
  category: PromptCategory;
  normalizedPQS: number; // 100 = meeting category baseline
  // V4 LLM scoring (optional — populated when --llm flag is used)
  llmScores?: LLMTurnScore | null;
  compositePQS?: number;
  compositeConfidence?: ScoreConfidence;
  // V5 correction chain
  chainId: number | null;
  chainRole: "origin" | "correction" | "resolution" | null;
}

export interface SessionAnalysis {
  session: {
    id: string;
    project: string;
    startTime: string;
    endTime: string;
    durationMinutes: number;
    branch: string | null;
    model: string | null;
    messageCount: number;
  };
  tokens: {
    input: number;
    output: number;
    cacheCreation: number;
    cacheRead: number;
    cacheHitRate: number;
    estimatedCostUsd: number;
  };
  turns: TurnAnalysis[];
  waste: WasteReport;
  taskSegments: TaskSegment[];
  taskSummary: TaskSegmentSummary;
  correctionChains: CorrectionChain[];
  chainSummary: {
    totalChains: number;
    avgChainLength: number;
    avgReliability: number;
    sessionAnalysisUnit: AnalysisUnit;
    resolvedRate: number;
  };
  contextEfficiency: ContextEfficiency;
  actionableFeedback: ActionableFeedback;
  summary: {
    totalTurns: number;
    avgPQS: number;
    avgNormalizedPQS: number; // 100 = meeting category baselines on average
    avgCompositePQS?: number;
    totalWasteTokens: number;
    wasteRate: number;
    topTools: Array<{ name: string; count: number }>;
    errorRate: number;
    iterationRatio: number; // 0.0~1.0 — effective turns / total turns
    categoryBreakdown: Array<{
      category: PromptCategory;
      count: number;
      avgPQS: number;
      avgNormalizedPQS: number;
      baseline: number;
    }>;
  };
}

export function analyzeSession(
  records: SessionRecord[],
  sessionId: string,
  projectPath: string
): SessionAnalysis {
  const turns = buildTurns(records);

  // Aggregate token usage
  const totalUsage: TokenUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };

  let primaryModel: string | null = null;
  const modelCounts = new Map<string, number>();

  for (const rec of records) {
    if (rec.type === "assistant") {
      const asst = rec as AssistantRecord;
      const u = asst.message.usage;
      if (u) {
        totalUsage.input_tokens += u.input_tokens ?? 0;
        totalUsage.output_tokens += u.output_tokens ?? 0;
        totalUsage.cache_creation_input_tokens +=
          u.cache_creation_input_tokens ?? 0;
        totalUsage.cache_read_input_tokens += u.cache_read_input_tokens ?? 0;
      }
      if (asst.message.model) {
        const c = modelCounts.get(asst.message.model) ?? 0;
        modelCounts.set(asst.message.model, c + 1);
      }
    }
  }

  // Most common model
  if (modelCounts.size > 0) {
    primaryModel = [...modelCounts.entries()].sort(
      (a, b) => b[1] - a[1]
    )[0][0];
  }

  // Timestamps
  const timestamps = records
    .filter((r) => "timestamp" in r && r.timestamp)
    .map((r) => new Date((r as { timestamp: string }).timestamp))
    .sort((a, b) => a.getTime() - b.getTime());

  const startTime = timestamps[0] ?? new Date();
  const endTime = timestamps[timestamps.length - 1] ?? new Date();
  const durationMinutes =
    Math.round((endTime.getTime() - startTime.getTime()) / 60000 * 10) / 10;

  // Git branch
  const branch =
    records.find(
      (r): r is UserRecord | AssistantRecord =>
        "gitBranch" in r && !!r.gitBranch
    )?.gitBranch ?? null;

  // Cache hit rate
  const totalInputContext =
    totalUsage.input_tokens +
    totalUsage.cache_creation_input_tokens +
    totalUsage.cache_read_input_tokens;
  const cacheHitRate =
    totalInputContext > 0
      ? totalUsage.cache_read_input_tokens / totalInputContext
      : 0;

  // Cost estimate
  const cost = estimateCost(totalUsage, primaryModel ?? "claude-sonnet-4-5-20250929");

  // Analyze turns
  const sessionModel = primaryModel ?? "claude-sonnet-4-5-20250929";
  const turnAnalyses = turns.map((turn) => analyzeTurn(turn, turns, sessionModel));

  // Waste detection
  const waste = detectWaste(turns, records);

  // Correction chain detection
  const correctionSignals = buildCorrectionSignals(turns);
  const chainResult = buildCorrectionChains(turns, correctionSignals);
  annotateTurnsWithChains(turns, chainResult.chains);

  // Propagate chain info to turnAnalyses
  for (const ta of turnAnalyses) {
    const turn = turns[ta.index];
    if (turn) {
      ta.chainId = turn.chainId;
      ta.chainRole = turn.chainRole;
    }
  }

  // Task segmentation
  const taskSegments = segmentTasks(turnAnalyses, waste, primaryModel);
  const taskSummary = summarizeSegments(taskSegments);

  // Context efficiency
  const contextEfficiency = computeContextEfficiency(turnAnalyses, primaryModel);

  // Actionable feedback will be computed after the full analysis is assembled
  // (placeholder — set below after return object is built)

  // Tool frequency
  const toolCounts = new Map<string, number>();
  for (const turn of turns) {
    for (const tool of turn.toolUses) {
      toolCounts.set(tool.name, (toolCounts.get(tool.name) ?? 0) + 1);
    }
  }
  const topTools = [...toolCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([name, count]) => ({ name, count }));

  // Error rate
  const totalToolResults = turns.reduce(
    (sum, t) => sum + t.toolResults.length,
    0
  );
  const totalToolErrors = turns.reduce((sum, t) => sum + t.toolErrors, 0);
  const errorRate = totalToolResults > 0 ? totalToolErrors / totalToolResults : 0;

  // Average PQS
  const avgPQS =
    turnAnalyses.length > 0
      ? Math.round(
          turnAnalyses.reduce((sum, t) => sum + t.structuralPQS.total, 0) /
            turnAnalyses.length
        )
      : 0;

  // Average Normalized PQS
  const avgNormalizedPQS =
    turnAnalyses.length > 0
      ? Math.round(
          turnAnalyses.reduce((sum, t) => sum + t.normalizedPQS, 0) /
            turnAnalyses.length
        )
      : 100;

  // Category breakdown
  const catMap = new Map<PromptCategory, { sum: number; normSum: number; count: number }>();
  for (const t of turnAnalyses) {
    const entry = catMap.get(t.category) ?? { sum: 0, normSum: 0, count: 0 };
    entry.sum += t.structuralPQS.total;
    entry.normSum += t.normalizedPQS;
    entry.count++;
    catMap.set(t.category, entry);
  }
  const categoryBreakdown = [...catMap.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .map(([category, v]) => ({
      category,
      count: v.count,
      avgPQS: Math.round(v.sum / v.count),
      avgNormalizedPQS: Math.round(v.normSum / v.count),
      baseline: CATEGORY_BASELINES[category].expectedPQS,
    }));

  // Iteration ratio: effective turns / total turns
  const correctionTurnCount = waste.corrections.length + waste.duplicatePrompts.length;
  const effectiveTurns = Math.max(0, turns.length - correctionTurnCount);
  const iterationRatio = turns.length > 0
    ? Math.round((effectiveTurns / turns.length) * 1000) / 1000
    : 1.0;

  const result: SessionAnalysis = {
    session: {
      id: sessionId,
      project: projectPath,
      startTime: startTime.toISOString(),
      endTime: endTime.toISOString(),
      durationMinutes,
      branch,
      model: primaryModel,
      messageCount: records.filter(
        (r) => r.type === "user" || r.type === "assistant"
      ).length,
    },
    tokens: {
      input: totalUsage.input_tokens,
      output: totalUsage.output_tokens,
      cacheCreation: totalUsage.cache_creation_input_tokens,
      cacheRead: totalUsage.cache_read_input_tokens,
      cacheHitRate: Math.round(cacheHitRate * 1000) / 1000,
      estimatedCostUsd: cost,
    },
    turns: turnAnalyses,
    waste,
    correctionChains: chainResult.chains,
    chainSummary: {
      totalChains: chainResult.chains.length,
      avgChainLength:
        chainResult.chains.length > 0
          ? Math.round(
              (chainResult.chains.reduce((s, c) => s + c.length, 0) /
                chainResult.chains.length) *
                10
            ) / 10
          : 0,
      avgReliability: chainResult.avgChainReliability,
      sessionAnalysisUnit: chainResult.sessionAnalysisUnit,
      resolvedRate:
        chainResult.chains.length > 0
          ? Math.round(
              (chainResult.chains.filter((c) => c.resolved).length /
                chainResult.chains.length) *
                1000
            ) / 1000
          : 0,
    },
    taskSegments,
    taskSummary,
    contextEfficiency,
    actionableFeedback: { totalSavingsUsd: 0, totalTurnsSaved: 0, actions: [], verdict: "" },
    summary: {
      totalTurns: turns.length,
      avgPQS,
      avgNormalizedPQS,
      totalWasteTokens: waste.totalWasteTokens,
      wasteRate: waste.wasteRate,
      topTools,
      errorRate: Math.round(errorRate * 1000) / 1000,
      iterationRatio,
      categoryBreakdown,
    },
  };

  // Compute actionable feedback (needs full analysis object)
  result.actionableFeedback = generateActionableFeedback(result);

  return result;
}

function analyzeTurn(turn: Turn, allTurns: Turn[], sessionModel: string): TurnAnalysis {
  const pqs = computeStructuralPQS(turn, allTurns);

  const model = turn.model ?? sessionModel;
  const contextWindow = getContextWindow(model);
  const contextTokens = turn.lastCallContextTokens;
  const contextRatio = contextWindow > 0
    ? Math.round((contextTokens / contextWindow) * 1000) / 1000
    : 0;

  const category = classifyPrompt(turn.promptText);
  const normalizedPQS = normalizePQS(pqs.total, category);

  return {
    index: turn.index,
    promptText: turn.promptText,
    promptLength: turn.promptLength,
    timestamp: turn.timestamp.toISOString(),
    outputTokens: turn.outputTokens,
    inputTokens: turn.inputTokens,
    toolsUsed: turn.toolsUsed,
    toolErrors: turn.toolErrors,
    corrections: turn.corrections,
    stopReason: turn.stopReason,
    model: turn.model,
    structuralPQS: pqs,
    toolCallCount: turn.toolCallCount,
    toolResultSize: turn.toolResultSize,
    thinkingUsed: turn.thinkingUsed,
    textBlockCount: turn.textBlockCount,
    apiErrors: turn.apiErrors,
    hadCompaction: turn.hadCompaction,
    wasFollowedByCorrection: turn.wasFollowedByCorrection,
    cwd: turn.cwd,
    contextTokens,
    contextRatio,
    category,
    normalizedPQS,
    chainId: turn.chainId,
    chainRole: turn.chainRole,
  };
}

function computeStructuralPQS(
  turn: Turn,
  _allTurns: Turn[]
): TurnAnalysis["structuralPQS"] {
  // 1. First-attempt success (0-30) — strongest prompt-quality signal
  let firstAttemptSuccess: number;
  if (turn.corrections === 0 && !turn.wasFollowedByCorrection) {
    firstAttemptSuccess = 30;
  } else if (turn.corrections <= 1) {
    firstAttemptSuccess = 18;
  } else {
    firstAttemptSuccess = 0;
  }

  // 2. Scope efficiency (0-25) — tool success rate + conciseness
  //    Replaces tokenEfficiency which was mostly model-driven noise.
  //    Measures whether the prompt led to efficient tool usage.
  let scopeEfficiency: number;
  if (turn.toolCallCount === 0) {
    scopeEfficiency = 15; // no tools needed — neutral
  } else {
    const successRate = (turn.toolCallCount - turn.toolErrors) / turn.toolCallCount;
    const conciseness = turn.toolCallCount <= 3 ? 10 : turn.toolCallCount <= 6 ? 5 : 0;
    scopeEfficiency = Math.min(25, Math.round(successRate * 15) + conciseness);
  }

  // 3. Error avoidance (0-30) — specific file/path info reduces errors
  let errorAvoidance: number;
  if (turn.toolErrors === 0) {
    errorAvoidance = 30;
  } else if (turn.toolErrors === 1) {
    errorAvoidance = 18;
  } else {
    errorAvoidance = 0;
  }

  // 4. Completion signal (0-15) — mostly model-driven, reduced weight
  let completion: number;
  if (turn.stopReason === "end_turn" || turn.stopReason === "stop_sequence") {
    completion = 15;
  } else if (turn.stopReason === "tool_use" && turn.toolErrors === 0) {
    completion = 10;
  } else if (turn.wasFollowedByCorrection) {
    completion = 3;
  } else {
    completion = 7;
  }

  const total = firstAttemptSuccess + scopeEfficiency + errorAvoidance + completion;

  return { firstAttemptSuccess, scopeEfficiency, errorAvoidance, completion, total };
}
