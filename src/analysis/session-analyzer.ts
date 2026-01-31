import type {
  SessionRecord,
  AssistantRecord,
  UserRecord,
  SystemRecord,
  TokenUsage,
} from "../parser/session-types.js";
import type { Turn } from "./turn-builder.js";
import { buildTurns } from "./turn-builder.js";
import { detectWaste, type WasteReport } from "./waste-detector.js";
import { estimateCost, getContextWindow } from "../utils/cost.js";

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
    tokenEfficiency: number;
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
  summary: {
    totalTurns: number;
    avgPQS: number;
    totalWasteTokens: number;
    wasteRate: number;
    topTools: Array<{ name: string; count: number }>;
    errorRate: number;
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

  return {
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
    summary: {
      totalTurns: turns.length,
      avgPQS,
      totalWasteTokens: waste.totalWasteTokens,
      wasteRate: waste.wasteRate,
      topTools,
      errorRate: Math.round(errorRate * 1000) / 1000,
    },
  };
}

function analyzeTurn(turn: Turn, allTurns: Turn[], sessionModel: string): TurnAnalysis {
  const pqs = computeStructuralPQS(turn, allTurns);

  const model = turn.model ?? sessionModel;
  const contextWindow = getContextWindow(model);
  const contextTokens =
    turn.usage.input_tokens +
    turn.usage.cache_creation_input_tokens +
    turn.usage.cache_read_input_tokens;
  const contextRatio = contextWindow > 0
    ? Math.round((contextTokens / contextWindow) * 1000) / 1000
    : 0;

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
  };
}

function computeStructuralPQS(
  turn: Turn,
  allTurns: Turn[]
): TurnAnalysis["structuralPQS"] {
  // 1. First-attempt success (0-25)
  let firstAttemptSuccess: number;
  if (turn.corrections === 0 && !turn.wasFollowedByCorrection) {
    firstAttemptSuccess = 25;
  } else if (turn.corrections <= 1) {
    firstAttemptSuccess = 15;
  } else {
    firstAttemptSuccess = 0;
  }

  // 2. Token efficiency (0-25) — compare to session average
  const avgOutputTokens =
    allTurns.length > 0
      ? allTurns.reduce((s, t) => s + t.outputTokens, 0) / allTurns.length
      : turn.outputTokens;

  let tokenEfficiency: number;
  if (avgOutputTokens === 0) {
    tokenEfficiency = 15;
  } else {
    const ratio = turn.outputTokens / avgOutputTokens;
    if (ratio <= 0.5) tokenEfficiency = 25;
    else if (ratio <= 1.0) tokenEfficiency = 20;
    else if (ratio <= 1.5) tokenEfficiency = 15;
    else if (ratio <= 2.0) tokenEfficiency = 10;
    else tokenEfficiency = 0;
  }

  // 3. Error avoidance (0-25)
  let errorAvoidance: number;
  if (turn.toolErrors === 0) {
    errorAvoidance = 25;
  } else if (turn.toolErrors === 1) {
    errorAvoidance = 15;
  } else {
    errorAvoidance = 0;
  }

  // 4. Completion signal (0-25)
  let completion: number;
  if (turn.stopReason === "end_turn" || turn.stopReason === "stop_sequence") {
    completion = 25;
  } else if (turn.stopReason === "tool_use" && turn.toolErrors === 0) {
    completion = 15;
  } else if (turn.wasFollowedByCorrection) {
    completion = 5;
  } else {
    completion = 10;
  }

  const total = firstAttemptSuccess + tokenEfficiency + errorAvoidance + completion;

  return { firstAttemptSuccess, tokenEfficiency, errorAvoidance, completion, total };
}
