import type { Database } from "sql.js";

// ─── Interfaces ─────────────────────────────────────────────────────

export interface CrossSessionAnalysis {
  project: string;
  sessionCount: number;
  ewma: {
    current: number;
    alpha: number;
    mean: number;
    stddev: number;
  };
  waste: { mean: number; stddev: number };
  error: { mean: number; stddev: number };
  anomalies: {
    total: number;
    sessions: AnomalousSession[];
  };
  weeklyComparison: WeeklyComparison | null;
  patternDistribution: Record<string, number>;
  weeklyTrend: WeeklySnapshot[];
}

export interface AnomalousSession {
  sessionId: string;
  startTime: string;
  avgPQS: number;
  wasteRate: number;
  errorRate: number;
  pattern: string | null;
  zScores: { pqs: number; waste: number; error: number };
  anomalyTypes: ("pqs" | "waste" | "error")[];
  severity: "high" | "moderate";
}

export interface WeeklySnapshot {
  weekStart: string;
  weekEnd: string;
  sessionCount: number;
  avgPQS: number;
  wasteRate: number;
  errorRate: number;
  totalCostUsd: number;
  totalDurationMinutes: number;
  patternDistribution: Record<string, number>;
}

export interface WeeklyComparison {
  thisWeek: WeeklySnapshot;
  lastWeek: WeeklySnapshot | null;
  deltas: {
    avgPQS: number;
    wasteRate: number;
    errorRate: number;
    costUsd: number;
    sessionCount: number;
  } | null;
}

// ─── Main query function ────────────────────────────────────────────

/**
 * Query cross-session analytics from pre-computed DB tables.
 * Returns null if no project_analytics data exists.
 */
export function getCrossSessionAnalysis(
  db: Database,
  projectPath: string
): CrossSessionAnalysis | null {
  // 1. Project analytics (EWMA, mean/stddev)
  const analyticsRows = db.exec(
    `SELECT session_count, ewma_pqs, ewma_alpha,
            pqs_mean, pqs_stddev,
            waste_rate_mean, waste_rate_stddev,
            error_rate_mean, error_rate_stddev
     FROM project_analytics WHERE project_path = ?`,
    [projectPath]
  );
  if (!analyticsRows[0] || analyticsRows[0].values.length === 0) return null;

  const [
    sessionCount, ewmaPqs, ewmaAlpha,
    pqsMean, pqsStddev,
    wasteMean, wasteStddev,
    errorMean, errorStddev,
  ] = analyticsRows[0].values[0] as number[];

  // 2. Anomalous sessions
  const anomalyRows = db.exec(
    `SELECT sa.session_id, s.start_time, s.avg_pqs, s.waste_rate, s.error_rate,
            s.session_pattern,
            sa.pqs_zscore, sa.waste_rate_zscore, sa.error_rate_zscore,
            sa.is_pqs_anomaly, sa.is_waste_anomaly, sa.is_error_anomaly
     FROM session_anomalies sa
     JOIN sessions s ON sa.session_id = s.session_id
     WHERE sa.project_path = ? AND sa.is_anomaly = 1
     ORDER BY s.start_time DESC`,
    [projectPath]
  );

  const anomalousSessions: AnomalousSession[] = [];
  if (anomalyRows[0]) {
    for (const row of anomalyRows[0].values) {
      const [
        sessionId, startTime, avgPQS, wasteRate, errorRate,
        pattern,
        pqsZ, wasteZ, errorZ,
        isPqsA, isWasteA, isErrorA,
      ] = row as [string, string, number, number, number, string | null, number, number, number, number, number, number];

      const types: ("pqs" | "waste" | "error")[] = [];
      if (isPqsA) types.push("pqs");
      if (isWasteA) types.push("waste");
      if (isErrorA) types.push("error");

      const maxAbsZ = Math.max(Math.abs(pqsZ), Math.abs(wasteZ), Math.abs(errorZ));

      anomalousSessions.push({
        sessionId,
        startTime,
        avgPQS: avgPQS ?? 0,
        wasteRate: wasteRate ?? 0,
        errorRate: errorRate ?? 0,
        pattern,
        zScores: { pqs: pqsZ, waste: wasteZ, error: errorZ },
        anomalyTypes: types,
        severity: maxAbsZ >= 3 ? "high" : "moderate",
      });
    }
  }

  // 3. Weekly snapshots (last 8 weeks)
  const weeklyRows = db.exec(
    `SELECT week_start, week_end, session_count, avg_pqs,
            waste_rate, error_rate, total_cost_usd, total_duration_minutes,
            pattern_distribution
     FROM weekly_snapshots
     WHERE project_path = ?
     ORDER BY week_start DESC
     LIMIT 8`,
    [projectPath]
  );

  const weeklyTrend: WeeklySnapshot[] = [];
  if (weeklyRows[0]) {
    for (const row of weeklyRows[0].values) {
      const [ws, we, sc, ap, wr, er, tc, td, pd] = row as [
        string, string, number, number, number, number, number, number, string
      ];
      weeklyTrend.push({
        weekStart: ws,
        weekEnd: we,
        sessionCount: sc,
        avgPQS: ap,
        wasteRate: wr,
        errorRate: er,
        totalCostUsd: tc,
        totalDurationMinutes: td,
        patternDistribution: pd ? JSON.parse(pd) : {},
      });
    }
  }
  // Reverse to chronological order
  weeklyTrend.reverse();

  // 4. Weekly comparison (latest 2 weeks)
  let weeklyComparison: WeeklyComparison | null = null;
  if (weeklyTrend.length >= 1) {
    const thisWeek = weeklyTrend[weeklyTrend.length - 1];
    const lastWeek = weeklyTrend.length >= 2 ? weeklyTrend[weeklyTrend.length - 2] : null;
    weeklyComparison = {
      thisWeek,
      lastWeek,
      deltas: lastWeek
        ? {
            avgPQS: thisWeek.avgPQS - lastWeek.avgPQS,
            wasteRate: thisWeek.wasteRate - lastWeek.wasteRate,
            errorRate: thisWeek.errorRate - lastWeek.errorRate,
            costUsd: thisWeek.totalCostUsd - lastWeek.totalCostUsd,
            sessionCount: thisWeek.sessionCount - lastWeek.sessionCount,
          }
        : null,
    };
  }

  // 5. Pattern distribution (overall)
  const patternRows = db.exec(
    `SELECT session_pattern, COUNT(*) as cnt
     FROM sessions WHERE project_path = ?
     GROUP BY session_pattern ORDER BY cnt DESC`,
    [projectPath]
  );

  const patternDistribution: Record<string, number> = {};
  if (patternRows[0]) {
    const total = patternRows[0].values.reduce((s, r) => s + (r[1] as number), 0);
    for (const row of patternRows[0].values) {
      const pattern = (row[0] as string) ?? "unknown";
      const count = row[1] as number;
      patternDistribution[pattern] = count / total;
    }
  }

  return {
    project: projectPath,
    sessionCount,
    ewma: {
      current: ewmaPqs,
      alpha: ewmaAlpha,
      mean: pqsMean,
      stddev: pqsStddev,
    },
    waste: { mean: wasteMean, stddev: wasteStddev },
    error: { mean: errorMean, stddev: errorStddev },
    anomalies: {
      total: anomalousSessions.length,
      sessions: anomalousSessions,
    },
    weeklyComparison,
    patternDistribution,
    weeklyTrend,
  };
}
