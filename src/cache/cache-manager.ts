import { stat } from "node:fs/promises";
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
        context_tokens, context_ratio
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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

  await saveDb();
  return result;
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

/**
 * Clear the entire cache (drop and recreate tables).
 */
export async function clearCache(): Promise<void> {
  const db = await getDb();
  db.run("DELETE FROM tool_uses");
  db.run("DELETE FROM turns");
  db.run("DELETE FROM sessions");
  db.run("DELETE FROM session_files");
  await saveDb();
}
