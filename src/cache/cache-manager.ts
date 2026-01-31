import { stat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import type { Database } from "sql.js";
import { getDb, saveDb } from "./db.js";
import {
  listProjects,
  listSessionFiles,
  type ProjectInfo,
} from "../parser/project-discovery.js";
import { readAllRecords } from "../parser/session-reader.js";
import {
  analyzeSession,
  type SessionAnalysis,
} from "../analysis/session-analyzer.js";
import { analyzeSessionPatterns } from "../analysis/session-pattern-analyzer.js";
import { computePTQS } from "../analysis/prompt-coach.js";

interface CacheEntry {
  sessionId: string;
  fileSize: number;
  fileMtimeMs: number;
}

/**
 * Check if a session is cached and still valid (file unchanged).
 */
function isSessionFresh(
  db: Database,
  sessionId: string,
  fileSize: number,
  fileMtimeMs: number
): boolean {
  const rows = db.exec(
    "SELECT file_size, file_mtime_ms FROM session_files WHERE session_id = ?",
    [sessionId]
  );
  if (!rows[0] || rows[0].values.length === 0) return false;
  const [cachedSize, cachedMtime] = rows[0].values[0] as [number, number];
  return cachedSize === fileSize && cachedMtime === fileMtimeMs;
}

/**
 * Get cached analysis for a session.
 */
export function getCachedAnalysis(
  db: Database,
  sessionId: string
): SessionAnalysis | null {
  const rows = db.exec(
    "SELECT analysis_json FROM sessions WHERE session_id = ?",
    [sessionId]
  );
  if (!rows[0] || rows[0].values.length === 0) return null;
  return JSON.parse(rows[0].values[0][0] as string) as SessionAnalysis;
}

/**
 * Store a session analysis in the cache.
 */
function cacheSessionAnalysis(
  db: Database,
  sessionId: string,
  filePath: string,
  fileSize: number,
  fileMtimeMs: number,
  projectPath: string,
  analysis: SessionAnalysis
): void {
  // Upsert session_files
  db.run(
    `INSERT OR REPLACE INTO session_files (session_id, project_path, file_path, file_size, file_mtime_ms, indexed_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [sessionId, projectPath, filePath, fileSize, fileMtimeMs, new Date().toISOString()]
  );

  // Upsert sessions
  db.run(
    `INSERT OR REPLACE INTO sessions (
      session_id, project_path, start_time, end_time, duration_minutes,
      branch, model, message_count,
      input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens,
      cache_hit_rate, estimated_cost_usd,
      total_turns, avg_pqs, total_waste_tokens, waste_rate, error_rate,
      analysis_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      sessionId,
      projectPath,
      analysis.session.startTime,
      analysis.session.endTime,
      analysis.session.durationMinutes,
      analysis.session.branch,
      analysis.session.model,
      analysis.session.messageCount,
      analysis.tokens.input,
      analysis.tokens.output,
      analysis.tokens.cacheCreation,
      analysis.tokens.cacheRead,
      analysis.tokens.cacheHitRate,
      analysis.tokens.estimatedCostUsd,
      analysis.summary.totalTurns,
      analysis.summary.avgPQS,
      analysis.summary.totalWasteTokens,
      analysis.summary.wasteRate,
      analysis.summary.errorRate,
      JSON.stringify(analysis),
    ]
  );

  // Clear old turns and tool_uses for this session
  db.run("DELETE FROM turns WHERE session_id = ?", [sessionId]);
  db.run("DELETE FROM tool_uses WHERE session_id = ?", [sessionId]);

  // Insert turns
  for (let i = 0; i < analysis.turns.length; i++) {
    const turn = analysis.turns[i];
    const prevTurn = i > 0 ? analysis.turns[i - 1] : null;
    const timeGapSeconds = prevTurn
      ? (new Date(turn.timestamp).getTime() - new Date(prevTurn.timestamp).getTime()) / 1000
      : null;

    const ptqs = computePTQS(turn.promptText);

    db.run(
      `INSERT INTO turns (
        session_id, turn_index, timestamp, prompt_text, prompt_length,
        input_tokens, output_tokens, tool_errors, corrections,
        pqs_total, pqs_first_attempt, pqs_token_efficiency,
        pqs_error_avoidance, pqs_completion,
        tools_used, stop_reason, model,
        time_gap_seconds, tool_call_count, tool_result_size,
        thinking_used, text_block_count, api_errors,
        had_compaction, was_followed_by_correction, cwd,
        context_tokens, context_ratio,
        ptqs_total, ptqs_specificity, ptqs_clarity, ptqs_scope, ptqs_context
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sessionId,
        turn.index,
        turn.timestamp,
        turn.promptText,
        turn.promptLength,
        turn.inputTokens,
        turn.outputTokens,
        turn.toolErrors,
        turn.corrections,
        turn.structuralPQS.total,
        turn.structuralPQS.firstAttemptSuccess,
        turn.structuralPQS.tokenEfficiency,
        turn.structuralPQS.errorAvoidance,
        turn.structuralPQS.completion,
        JSON.stringify(turn.toolsUsed),
        turn.stopReason,
        turn.model,
        timeGapSeconds,
        turn.toolCallCount,
        turn.toolResultSize,
        turn.thinkingUsed ? 1 : 0,
        turn.textBlockCount,
        turn.apiErrors,
        turn.hadCompaction ? 1 : 0,
        turn.wasFollowedByCorrection ? 1 : 0,
        turn.cwd,
        turn.contextTokens,
        turn.contextRatio,
        ptqs.total,
        ptqs.specificity,
        ptqs.clarity,
        ptqs.scope,
        ptqs.contextProvision,
      ]
    );

    // Insert tool uses (from toolsUsed array — we don't have per-call error info here,
    // so we use toolErrors count distributed across tools)
    for (const toolName of turn.toolsUsed) {
      db.run(
        `INSERT INTO tool_uses (session_id, turn_index, tool_name, is_error)
         VALUES (?, ?, ?, 0)`,
        [sessionId, turn.index, toolName]
      );
    }
  }
}

/**
 * Remove a session from all cache tables.
 */
function removeSession(db: Database, sessionId: string): void {
  db.run("DELETE FROM tool_uses WHERE session_id = ?", [sessionId]);
  db.run("DELETE FROM turns WHERE session_id = ?", [sessionId]);
  db.run("DELETE FROM sessions WHERE session_id = ?", [sessionId]);
  db.run("DELETE FROM session_files WHERE session_id = ?", [sessionId]);
}

export interface SyncResult {
  total: number;
  cached: number;
  indexed: number;
  removed: number;
  errors: number;
}

/**
 * Synchronize all sessions for a project into the cache.
 * Only parses/analyzes sessions whose files have changed.
 */
export async function syncProject(
  projectPath: string,
  options?: { since?: string; onProgress?: (msg: string) => void }
): Promise<SyncResult> {
  const db = await getDb();
  const sessions = await listSessionFiles(projectPath);
  const result: SyncResult = { total: sessions.length, cached: 0, indexed: 0, removed: 0, errors: 0 };

  // Find project info for resolving the actual project path
  const projects = await listProjects();
  const project = projects.find(
    (p) =>
      p.path === projectPath ||
      p.encodedName === projectPath ||
      p.path.endsWith(projectPath)
  );
  const resolvedPath = project?.path ?? projectPath;

  // Track which session IDs exist on disk
  const diskSessionIds = new Set(sessions.map((s) => s.sessionId));

  // Remove cached sessions that no longer exist on disk
  const cachedRows = db.exec(
    "SELECT session_id FROM session_files WHERE project_path = ?",
    [resolvedPath]
  );
  if (cachedRows[0]) {
    for (const row of cachedRows[0].values as unknown[][]) {
      const cachedId = row[0] as string;
      if (!diskSessionIds.has(cachedId)) {
        removeSession(db, cachedId);
        result.removed++;
      }
    }
  }

  // Process each session
  for (const s of sessions) {
    try {
      const fileStat = await stat(s.filePath);
      const fileSize = fileStat.size;
      const fileMtimeMs = Math.round(fileStat.mtimeMs);

      if (isSessionFresh(db, s.sessionId, fileSize, fileMtimeMs)) {
        // Optionally filter by since date from cached data
        if (options?.since) {
          const cached = getCachedAnalysis(db, s.sessionId);
          if (cached && cached.session.startTime < options.since) {
            result.cached++;
            continue;
          }
        }
        result.cached++;
        continue;
      }

      // Need to parse and analyze
      options?.onProgress?.(`Indexing ${s.sessionId}...`);
      const records = await readAllRecords(s.filePath);
      const analysis = analyzeSession(records, s.sessionId, resolvedPath);

      cacheSessionAnalysis(
        db,
        s.sessionId,
        s.filePath,
        fileSize,
        fileMtimeMs,
        resolvedPath,
        analysis
      );
      result.indexed++;
    } catch (err) {
      result.errors++;
    }
  }

  // Backfill cross-session analytics
  backfillSessionPatterns(db, resolvedPath);
  computeProjectAnalytics(db, resolvedPath);
  computeSessionAnomalies(db, resolvedPath);
  computeWeeklySnapshots(db, resolvedPath);

  await saveDb();
  return result;
}

// ─── Cross-session backfill functions ────────────────────────────────

/**
 * Fill session_pattern for sessions that don't have one yet.
 */
function backfillSessionPatterns(db: Database, projectPath: string): void {
  const rows = db.exec(
    "SELECT session_id FROM sessions WHERE project_path = ? AND session_pattern IS NULL",
    [projectPath]
  );
  if (!rows[0]) return;

  for (const row of rows[0].values) {
    const sessionId = row[0] as string;
    const result = analyzeSessionPatterns(db, sessionId);
    if (result) {
      db.run(
        "UPDATE sessions SET session_pattern = ? WHERE session_id = ?",
        [result.pattern, sessionId]
      );
    }
  }
}

/**
 * Compute project-level analytics: mean, stddev, EWMA for PQS/waste/error.
 */
function computeProjectAnalytics(db: Database, projectPath: string): void {
  const rows = db.exec(
    "SELECT avg_pqs, waste_rate, error_rate FROM sessions WHERE project_path = ? ORDER BY start_time ASC",
    [projectPath]
  );
  if (!rows[0] || rows[0].values.length === 0) return;

  const values = rows[0].values as [number, number, number][];
  const n = values.length;

  const pqsValues = values.map((v) => v[0] ?? 0);
  const wasteValues = values.map((v) => v[1] ?? 0);
  const errorValues = values.map((v) => v[2] ?? 0);

  const mean = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / arr.length;
  const stddev = (arr: number[], m: number) =>
    Math.sqrt(arr.reduce((sum, x) => sum + (x - m) ** 2, 0) / arr.length);

  const pqsMean = mean(pqsValues);
  const pqsStddev = stddev(pqsValues, pqsMean);
  const wasteMean = mean(wasteValues);
  const wasteStddev = stddev(wasteValues, wasteMean);
  const errorMean = mean(errorValues);
  const errorStddev = stddev(errorValues, errorMean);

  // EWMA: α=0.3, chronological order
  const alpha = 0.3;
  let ewma = pqsValues[0];
  for (let i = 1; i < pqsValues.length; i++) {
    ewma = alpha * pqsValues[i] + (1 - alpha) * ewma;
  }

  db.run(
    `INSERT OR REPLACE INTO project_analytics (
      project_path, computed_at, session_count,
      ewma_pqs, ewma_alpha,
      pqs_mean, pqs_stddev,
      waste_rate_mean, waste_rate_stddev,
      error_rate_mean, error_rate_stddev
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      projectPath,
      new Date().toISOString(),
      n,
      ewma,
      alpha,
      pqsMean,
      pqsStddev,
      wasteMean,
      wasteStddev,
      errorMean,
      errorStddev,
    ]
  );
}

/**
 * Compute z-score anomalies for each session in the project.
 * Only activates with >= 10 sessions.
 */
function computeSessionAnomalies(db: Database, projectPath: string): void {
  const analyticsRows = db.exec(
    `SELECT session_count, pqs_mean, pqs_stddev, waste_rate_mean, waste_rate_stddev, error_rate_mean, error_rate_stddev
     FROM project_analytics WHERE project_path = ?`,
    [projectPath]
  );
  if (!analyticsRows[0] || analyticsRows[0].values.length === 0) return;

  const [count, pqsMean, pqsStd, wasteMean, wasteStd, errorMean, errorStd] =
    analyticsRows[0].values[0] as number[];

  if (count < 10) return; // Need enough data for meaningful z-scores

  // Clear existing anomalies for this project
  db.run("DELETE FROM session_anomalies WHERE project_path = ?", [projectPath]);

  const sessionRows = db.exec(
    "SELECT session_id, avg_pqs, waste_rate, error_rate FROM sessions WHERE project_path = ?",
    [projectPath]
  );
  if (!sessionRows[0]) return;

  const THRESHOLD = 2.5;

  for (const row of sessionRows[0].values) {
    const [sessionId, avgPqs, wasteRate, errorRate] = row as [string, number, number, number];

    const pqsZ = pqsStd > 0 ? ((avgPqs ?? 0) - pqsMean) / pqsStd : 0;
    const wasteZ = wasteStd > 0 ? ((wasteRate ?? 0) - wasteMean) / wasteStd : 0;
    const errorZ = errorStd > 0 ? ((errorRate ?? 0) - errorMean) / errorStd : 0;

    // PQS: bidirectional (both too high and too low are interesting)
    const isPqsAnomaly = Math.abs(pqsZ) >= THRESHOLD ? 1 : 0;
    // Waste/Error: only flag high values (positive z-score)
    const isWasteAnomaly = wasteZ >= THRESHOLD ? 1 : 0;
    const isErrorAnomaly = errorZ >= THRESHOLD ? 1 : 0;
    const isAnomaly = isPqsAnomaly || isWasteAnomaly || isErrorAnomaly ? 1 : 0;

    db.run(
      `INSERT OR REPLACE INTO session_anomalies (
        session_id, project_path, is_anomaly,
        pqs_zscore, waste_rate_zscore, error_rate_zscore,
        is_pqs_anomaly, is_waste_anomaly, is_error_anomaly
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sessionId,
        projectPath,
        isAnomaly,
        pqsZ,
        wasteZ,
        errorZ,
        isPqsAnomaly,
        isWasteAnomaly,
        isErrorAnomaly,
      ]
    );
  }
}

/**
 * Compute weekly snapshots from cached session data.
 * Groups sessions by ISO week (Monday start).
 */
function computeWeeklySnapshots(db: Database, projectPath: string): void {
  const rows = db.exec(
    `SELECT session_id, start_time, avg_pqs, waste_rate, error_rate,
            estimated_cost_usd, duration_minutes, session_pattern
     FROM sessions WHERE project_path = ? AND start_time IS NOT NULL
     ORDER BY start_time ASC`,
    [projectPath]
  );
  if (!rows[0] || rows[0].values.length === 0) return;

  // Group by ISO week (Monday start)
  const weeks = new Map<string, {
    weekStart: string;
    weekEnd: string;
    sessions: Array<{
      avgPqs: number;
      wasteRate: number;
      errorRate: number;
      costUsd: number;
      durationMinutes: number;
      pattern: string | null;
    }>;
  }>();

  for (const row of rows[0].values) {
    const [, startTime, avgPqs, wasteRate, errorRate, costUsd, duration, pattern] =
      row as [string, string, number, number, number, number, number, string | null];

    const date = new Date(startTime);
    const monday = getMonday(date);
    const sunday = new Date(monday);
    sunday.setDate(sunday.getDate() + 6);

    const weekKey = monday.toISOString().slice(0, 10);

    if (!weeks.has(weekKey)) {
      weeks.set(weekKey, {
        weekStart: weekKey,
        weekEnd: sunday.toISOString().slice(0, 10),
        sessions: [],
      });
    }

    weeks.get(weekKey)!.sessions.push({
      avgPqs: avgPqs ?? 0,
      wasteRate: wasteRate ?? 0,
      errorRate: errorRate ?? 0,
      costUsd: costUsd ?? 0,
      durationMinutes: duration ?? 0,
      pattern,
    });
  }

  // Upsert weekly snapshots
  for (const week of weeks.values()) {
    const s = week.sessions;
    const n = s.length;
    const avgPqs = s.reduce((sum, x) => sum + x.avgPqs, 0) / n;
    const wasteRate = s.reduce((sum, x) => sum + x.wasteRate, 0) / n;
    const errorRate = s.reduce((sum, x) => sum + x.errorRate, 0) / n;
    const totalCost = s.reduce((sum, x) => sum + x.costUsd, 0);
    const totalDuration = s.reduce((sum, x) => sum + x.durationMinutes, 0);

    // Pattern distribution
    const patternCounts: Record<string, number> = {};
    for (const sess of s) {
      const p = sess.pattern ?? "unknown";
      patternCounts[p] = (patternCounts[p] ?? 0) + 1;
    }
    const patternDist: Record<string, number> = {};
    for (const [p, c] of Object.entries(patternCounts)) {
      patternDist[p] = c / n;
    }

    db.run(
      `INSERT OR REPLACE INTO weekly_snapshots (
        project_path, week_start, week_end,
        session_count, avg_pqs, waste_rate, error_rate,
        total_cost_usd, total_duration_minutes, pattern_distribution
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        projectPath,
        week.weekStart,
        week.weekEnd,
        n,
        avgPqs,
        wasteRate,
        errorRate,
        totalCost,
        totalDuration,
        JSON.stringify(patternDist),
      ]
    );
  }
}

/**
 * Get the Monday of the week containing the given date.
 */
function getMonday(date: Date): Date {
  const d = new Date(date);
  const day = d.getDay();
  const diff = d.getDate() - day + (day === 0 ? -6 : 1);
  d.setDate(diff);
  d.setHours(0, 0, 0, 0);
  return d;
}

/**
 * Get all cached analyses for a project, optionally filtered by date.
 */
export async function getProjectAnalyses(
  projectPath: string,
  options?: { since?: string; limit?: number }
): Promise<SessionAnalysis[]> {
  const db = await getDb();

  // Resolve project path
  const projects = await listProjects();
  const project = projects.find(
    (p) =>
      p.path === projectPath ||
      p.encodedName === projectPath ||
      p.path.endsWith(projectPath)
  );
  const resolvedPath = project?.path ?? projectPath;

  let query = "SELECT analysis_json FROM sessions WHERE project_path = ?";
  const params: (string | number)[] = [resolvedPath];

  if (options?.since) {
    query += " AND start_time >= ?";
    params.push(options.since);
  }

  query += " ORDER BY start_time DESC";

  if (options?.limit) {
    query += " LIMIT ?";
    params.push(options.limit);
  }

  const rows = db.exec(query, params);
  if (!rows[0]) return [];

  return rows[0].values.map(
    (row) => JSON.parse(row[0] as string) as SessionAnalysis
  );
}

/**
 * Get cache statistics.
 */
export async function getCacheStats(): Promise<{
  totalSessions: number;
  totalTurns: number;
  totalToolUses: number;
  projects: Array<{ path: string; sessionCount: number }>;
}> {
  const db = await getDb();

  const sessionCount = db.exec("SELECT COUNT(*) FROM sessions");
  const turnCount = db.exec("SELECT COUNT(*) FROM turns");
  const toolUseCount = db.exec("SELECT COUNT(*) FROM tool_uses");
  const projectRows = db.exec(
    "SELECT project_path, COUNT(*) as cnt FROM sessions GROUP BY project_path ORDER BY cnt DESC"
  );

  return {
    totalSessions: (sessionCount[0]?.values[0]?.[0] as number) ?? 0,
    totalTurns: (turnCount[0]?.values[0]?.[0] as number) ?? 0,
    totalToolUses: (toolUseCount[0]?.values[0]?.[0] as number) ?? 0,
    projects: projectRows[0]?.values.map((row: unknown[]) => ({
      path: row[0] as string,
      sessionCount: row[1] as number,
    })) ?? [],
  };
}

// ─── Plans sync ──────────────────────────────────────────────────────

export interface PlanEntry {
  filename: string;
  title: string | null;
  summary: string | null;
  mtimeMs: number;
  sizeBytes: number;
  syncedAt: string;
}

/**
 * Call Anthropic API (haiku) to generate a 1-line summary of a plan document.
 * Returns null if API key is not set or request fails.
 */
async function summarizeWithHaiku(content: string): Promise<string | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;

  try {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-haiku-4-20250414",
        max_tokens: 100,
        messages: [
          {
            role: "user",
            content: `다음 계획 문서를 한국어 1줄(50자 이내)로 요약해줘. 요약만 출력해:\n\n${content.slice(0, 4000)}`,
          },
        ],
      }),
    });

    if (!resp.ok) return null;

    const data = await resp.json() as { content: Array<{ type: string; text: string }> };
    const textBlock = data.content?.find((b) => b.type === "text");
    return textBlock?.text?.trim() ?? null;
  } catch {
    return null;
  }
}

/**
 * Extract title from first `# ` heading in markdown content.
 */
function extractTitle(content: string): string | null {
  const match = content.match(/^#\s+(.+)$/m);
  return match?.[1]?.trim() ?? null;
}

/**
 * Synchronize plan files from ~/.claude/plans/ into the cache.
 * Only re-summarizes files whose mtime/size have changed.
 */
export async function syncPlans(
  options?: { onProgress?: (msg: string) => void }
): Promise<{ total: number; updated: number; removed: number }> {
  const db = await getDb();
  const plansDir = join(homedir(), ".claude", "plans");
  const result = { total: 0, updated: 0, removed: 0 };

  // Scan directory
  let files: string[];
  try {
    const entries = await readdir(plansDir);
    files = entries.filter((f) => f.endsWith(".md"));
  } catch {
    // Directory doesn't exist
    return result;
  }

  result.total = files.length;
  const diskFilenames = new Set(files);

  // Remove plans that no longer exist on disk
  const cachedRows = db.exec("SELECT filename FROM plans");
  if (cachedRows[0]) {
    for (const row of cachedRows[0].values) {
      const cachedFilename = row[0] as string;
      if (!diskFilenames.has(cachedFilename)) {
        db.run("DELETE FROM plans WHERE filename = ?", [cachedFilename]);
        result.removed++;
      }
    }
  }

  // Process each file
  for (const filename of files) {
    const filePath = join(plansDir, filename);
    try {
      const fileStat = await stat(filePath);
      const mtimeMs = Math.round(fileStat.mtimeMs);
      const sizeBytes = fileStat.size;

      // Check if cached entry is fresh
      const existing = db.exec(
        "SELECT mtime_ms, size_bytes FROM plans WHERE filename = ?",
        [filename]
      );
      if (existing[0] && existing[0].values.length > 0) {
        const [cachedMtime, cachedSize] = existing[0].values[0] as [number, number];
        if (cachedMtime === mtimeMs && cachedSize === sizeBytes) {
          continue; // Fresh, skip
        }
      }

      // Read and process
      options?.onProgress?.(`Syncing plan: ${filename}`);
      const content = await readFile(filePath, "utf-8");
      const title = extractTitle(content);
      const summary = await summarizeWithHaiku(content);

      db.run(
        `INSERT OR REPLACE INTO plans (filename, title, summary, mtime_ms, size_bytes, synced_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [filename, title, summary, mtimeMs, sizeBytes, new Date().toISOString()]
      );
      result.updated++;
    } catch {
      // Skip files that can't be read
    }
  }

  await saveDb();
  return result;
}

/**
 * Get all cached plan entries.
 */
export async function getPlans(): Promise<PlanEntry[]> {
  const db = await getDb();
  const rows = db.exec(
    "SELECT filename, title, summary, mtime_ms, size_bytes, synced_at FROM plans ORDER BY mtime_ms DESC"
  );
  if (!rows[0]) return [];
  return rows[0].values.map((row) => ({
    filename: row[0] as string,
    title: row[1] as string | null,
    summary: row[2] as string | null,
    mtimeMs: row[3] as number,
    sizeBytes: row[4] as number,
    syncedAt: row[5] as string,
  }));
}

/**
 * Clear the entire cache (drop and recreate tables).
 */
export async function clearCache(): Promise<void> {
  const db = await getDb();
  db.run("DELETE FROM weekly_snapshots");
  db.run("DELETE FROM session_anomalies");
  db.run("DELETE FROM project_analytics");
  db.run("DELETE FROM tool_uses");
  db.run("DELETE FROM turns");
  db.run("DELETE FROM sessions");
  db.run("DELETE FROM session_files");
  db.run("DELETE FROM plans");
  await saveDb();
}
