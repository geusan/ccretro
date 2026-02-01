import { getDb } from "../cache/db.js";
import { getCrossSessionAnalysis, type CrossSessionAnalysis } from "./cross-session-analyzer.js";

export interface DailyBreakdown {
  date: string;
  sessionCount: number;
  totalTokens: number;
  avgPQS: number;
  costUsd: number;
}

export interface ProjectAggregation {
  project: string;
  period: { from: string; to: string };
  sessionCount: number;
  totalDurationMinutes: number;
  totalTokens: { input: number; output: number; cacheRead: number };
  totalCostUsd: number;
  avgPQS: number;
  pqsTrend: number; // linear slope (positive = improving)
  totalWasteTokens: number;
  overallWasteRate: number;
  overallErrorRate: number;
  topTools: Array<{ name: string; count: number }>;
  worstSessions: Array<{ id: string; wasteRate: number; avgPQS: number }>;
  bestSessions: Array<{ id: string; wasteRate: number; avgPQS: number }>;
  avgIterationRatio: number;
  dailyBreakdown: DailyBreakdown[];
  crossSessionAnalytics: CrossSessionAnalysis | null;
}

/**
 * Aggregate project-level statistics from cached data using SQL queries.
 */
export async function aggregateProject(
  projectPath: string,
  options?: { since?: string }
): Promise<ProjectAggregation | null> {
  const db = await getDb();

  let whereClause = "WHERE project_path = ?";
  const params: (string | number)[] = [projectPath];

  if (options?.since) {
    whereClause += " AND start_time >= ?";
    params.push(options.since);
  }

  // Basic aggregation
  const summary = db.exec(
    `SELECT
      COUNT(*) as session_count,
      COALESCE(SUM(duration_minutes), 0) as total_duration,
      COALESCE(SUM(input_tokens), 0) as total_input,
      COALESCE(SUM(output_tokens), 0) as total_output,
      COALESCE(SUM(cache_read_tokens), 0) as total_cache_read,
      COALESCE(SUM(estimated_cost_usd), 0) as total_cost,
      COALESCE(AVG(avg_pqs), 0) as avg_pqs,
      COALESCE(SUM(total_waste_tokens), 0) as total_waste,
      MIN(start_time) as first_start,
      MAX(end_time) as last_end,
      COALESCE(AVG(iteration_ratio), 1.0) as avg_iteration_ratio
    FROM sessions ${whereClause}`,
    params
  );

  if (!summary[0] || summary[0].values.length === 0) return null;
  const row = summary[0].values[0];

  const sessionCount = row[0] as number;
  if (sessionCount === 0) return null;

  const totalOutput = row[3] as number;
  const totalWaste = row[7] as number;

  // Error rate (weighted average)
  const errorRateResult = db.exec(
    `SELECT
      COALESCE(SUM(CAST(tool_errors AS REAL)), 0) as total_errors,
      COALESCE(COUNT(*), 0) as total_turns
    FROM turns t
    JOIN sessions s ON t.session_id = s.session_id
    ${whereClause.replace("project_path", "s.project_path").replace("start_time", "s.start_time")}`,
    params
  );
  const totalErrors = (errorRateResult[0]?.values[0]?.[0] as number) ?? 0;
  const totalTurns = (errorRateResult[0]?.values[0]?.[1] as number) ?? 0;

  // Top tools
  const toolRows = db.exec(
    `SELECT tu.tool_name, COUNT(*) as cnt
    FROM tool_uses tu
    JOIN sessions s ON tu.session_id = s.session_id
    ${whereClause.replace("project_path", "s.project_path").replace("start_time", "s.start_time")}
    GROUP BY tu.tool_name
    ORDER BY cnt DESC
    LIMIT 10`,
    params
  );

  const topTools = toolRows[0]?.values.map((r: unknown[]) => ({
    name: r[0] as string,
    count: r[1] as number,
  })) ?? [];

  // Worst sessions (highest waste rate, at least 2 turns)
  const worstRows = db.exec(
    `SELECT session_id, waste_rate, avg_pqs
    FROM sessions
    ${whereClause} AND total_turns >= 2
    ORDER BY waste_rate DESC
    LIMIT 3`,
    params
  );

  const worstSessions = worstRows[0]?.values.map((r: unknown[]) => ({
    id: r[0] as string,
    wasteRate: r[1] as number,
    avgPQS: r[2] as number,
  })) ?? [];

  // Best sessions (highest PQS, at least 2 turns)
  const bestRows = db.exec(
    `SELECT session_id, waste_rate, avg_pqs
    FROM sessions
    ${whereClause} AND total_turns >= 2
    ORDER BY avg_pqs DESC
    LIMIT 3`,
    params
  );

  const bestSessions = bestRows[0]?.values.map((r: unknown[]) => ({
    id: r[0] as string,
    wasteRate: r[1] as number,
    avgPQS: r[2] as number,
  })) ?? [];

  // Daily breakdown
  const dailyRows = db.exec(
    `SELECT
      DATE(start_time) as day,
      COUNT(*) as cnt,
      COALESCE(SUM(input_tokens + output_tokens), 0) as tokens,
      COALESCE(AVG(avg_pqs), 0) as pqs,
      COALESCE(SUM(estimated_cost_usd), 0) as cost
    FROM sessions
    ${whereClause}
    GROUP BY DATE(start_time)
    ORDER BY day`,
    params
  );

  const dailyBreakdown: DailyBreakdown[] = dailyRows[0]?.values.map((r: unknown[]) => ({
    date: r[0] as string,
    sessionCount: r[1] as number,
    totalTokens: r[2] as number,
    avgPQS: Math.round((r[3] as number) * 10) / 10,
    costUsd: Math.round((r[4] as number) * 100) / 100,
  })) ?? [];

  // PQS trend (simple linear regression on daily avg PQS)
  const pqsTrend = computePQSTrend(dailyBreakdown);

  const crossSessionAnalytics = getCrossSessionAnalysis(db, projectPath);

  return {
    project: projectPath,
    period: {
      from: (row[8] as string) ?? "",
      to: (row[9] as string) ?? "",
    },
    sessionCount,
    totalDurationMinutes: Math.round((row[1] as number) * 10) / 10,
    totalTokens: {
      input: row[2] as number,
      output: totalOutput,
      cacheRead: row[4] as number,
    },
    totalCostUsd: Math.round((row[5] as number) * 100) / 100,
    avgPQS: Math.round((row[6] as number) * 10) / 10,
    pqsTrend,
    totalWasteTokens: totalWaste,
    overallWasteRate:
      totalOutput > 0
        ? Math.round((totalWaste / totalOutput) * 1000) / 1000
        : 0,
    overallErrorRate:
      totalTurns > 0
        ? Math.round((totalErrors / totalTurns) * 1000) / 1000
        : 0,
    avgIterationRatio: Math.round((row[10] as number) * 1000) / 1000,
    topTools,
    worstSessions,
    bestSessions,
    dailyBreakdown,
    crossSessionAnalytics,
  };
}

/**
 * Simple linear regression on daily PQS values.
 * Returns the slope (positive = improving over time).
 */
function computePQSTrend(daily: DailyBreakdown[]): number {
  if (daily.length < 2) return 0;

  const n = daily.length;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;

  for (let i = 0; i < n; i++) {
    const x = i;
    const y = daily[i].avgPQS;
    sumX += x;
    sumY += y;
    sumXY += x * y;
    sumXX += x * x;
  }

  const denominator = n * sumXX - sumX * sumX;
  if (denominator === 0) return 0;

  const slope = (n * sumXY - sumX * sumY) / denominator;
  return Math.round(slope * 100) / 100;
}
