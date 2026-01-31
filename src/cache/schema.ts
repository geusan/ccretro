import type { Database } from "sql.js";

const CURRENT_SCHEMA_VERSION = 7;

/**
 * Initialize database schema. Creates tables if they don't exist.
 * Uses user_version pragma for migration tracking.
 */
export function initSchema(db: Database): void {
  const versionRow = db.exec("PRAGMA user_version");
  const currentVersion = (versionRow[0]?.values[0]?.[0] as number) ?? 0;

  if (currentVersion < CURRENT_SCHEMA_VERSION) {
    // Drop old tables and recreate with new schema
    db.run("DROP TABLE IF EXISTS tool_uses");
    db.run("DROP TABLE IF EXISTS turns");
    db.run("DROP TABLE IF EXISTS sessions");
    db.run("DROP TABLE IF EXISTS session_files");
  }

  createTables(db);
  db.run(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION}`);
}

function createTables(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS session_files (
      session_id TEXT PRIMARY KEY,
      project_path TEXT NOT NULL,
      file_path TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      file_mtime_ms INTEGER NOT NULL,
      indexed_at TEXT NOT NULL
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      project_path TEXT NOT NULL,
      start_time TEXT,
      end_time TEXT,
      duration_minutes REAL,
      branch TEXT,
      model TEXT,
      message_count INTEGER,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cache_creation_tokens INTEGER,
      cache_read_tokens INTEGER,
      cache_hit_rate REAL,
      estimated_cost_usd REAL,
      total_turns INTEGER,
      avg_pqs REAL,
      total_waste_tokens INTEGER,
      waste_rate REAL,
      error_rate REAL,
      analysis_json TEXT NOT NULL,
      session_pattern TEXT,
      FOREIGN KEY (session_id) REFERENCES session_files(session_id)
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      turn_index INTEGER NOT NULL,
      timestamp TEXT,
      prompt_text TEXT,
      prompt_length INTEGER,
      input_tokens INTEGER,
      output_tokens INTEGER,
      tool_errors INTEGER,
      corrections INTEGER,
      pqs_total INTEGER,
      pqs_first_attempt INTEGER,
      pqs_token_efficiency INTEGER,
      pqs_error_avoidance INTEGER,
      pqs_completion INTEGER,
      tools_used TEXT,
      stop_reason TEXT,
      model TEXT,
      -- V2 enriched columns
      time_gap_seconds REAL,
      tool_call_count INTEGER,
      tool_result_size INTEGER,
      thinking_used INTEGER DEFAULT 0,
      text_block_count INTEGER,
      api_errors INTEGER DEFAULT 0,
      had_compaction INTEGER DEFAULT 0,
      was_followed_by_correction INTEGER DEFAULT 0,
      cwd TEXT,
      -- V3 context tracking
      context_tokens INTEGER,
      context_ratio REAL,
      -- V4 prompt coaching (PTQS)
      ptqs_total INTEGER,
      ptqs_specificity INTEGER,
      ptqs_clarity INTEGER,
      ptqs_scope INTEGER,
      ptqs_context INTEGER,
      FOREIGN KEY (session_id) REFERENCES session_files(session_id)
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS tool_uses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      turn_index INTEGER NOT NULL,
      tool_name TEXT NOT NULL,
      is_error INTEGER DEFAULT 0,
      FOREIGN KEY (session_id) REFERENCES session_files(session_id)
    )
  `);

  // Cross-session analytics tables
  db.run(`
    CREATE TABLE IF NOT EXISTS project_analytics (
      project_path TEXT PRIMARY KEY,
      computed_at TEXT NOT NULL,
      session_count INTEGER NOT NULL,
      ewma_pqs REAL,
      ewma_alpha REAL DEFAULT 0.3,
      pqs_mean REAL,
      pqs_stddev REAL,
      waste_rate_mean REAL,
      waste_rate_stddev REAL,
      error_rate_mean REAL,
      error_rate_stddev REAL
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS session_anomalies (
      session_id TEXT PRIMARY KEY,
      project_path TEXT NOT NULL,
      is_anomaly INTEGER DEFAULT 0,
      pqs_zscore REAL,
      waste_rate_zscore REAL,
      error_rate_zscore REAL,
      is_pqs_anomaly INTEGER DEFAULT 0,
      is_waste_anomaly INTEGER DEFAULT 0,
      is_error_anomaly INTEGER DEFAULT 0
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS weekly_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_path TEXT NOT NULL,
      week_start TEXT NOT NULL,
      week_end TEXT NOT NULL,
      session_count INTEGER,
      avg_pqs REAL,
      waste_rate REAL,
      error_rate REAL,
      total_cost_usd REAL,
      total_duration_minutes REAL,
      pattern_distribution TEXT,
      UNIQUE(project_path, week_start)
    )
  `);

  // Indexes
  db.run("CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_path)");
  db.run("CREATE INDEX IF NOT EXISTS idx_sessions_start ON sessions(start_time)");
  db.run("CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_id)");
  db.run("CREATE INDEX IF NOT EXISTS idx_tool_uses_session ON tool_uses(session_id)");
  db.run("CREATE INDEX IF NOT EXISTS idx_tool_uses_name ON tool_uses(tool_name)");
  db.run("CREATE INDEX IF NOT EXISTS idx_anomalies_project ON session_anomalies(project_path)");
  db.run("CREATE INDEX IF NOT EXISTS idx_weekly_project ON weekly_snapshots(project_path)");
  db.run("CREATE INDEX IF NOT EXISTS idx_weekly_week ON weekly_snapshots(week_start)");

  // Plans table (independent of session data — survives session table drops)
  db.run(`
    CREATE TABLE IF NOT EXISTS plans (
      filename TEXT PRIMARY KEY,
      title TEXT,
      summary TEXT,
      mtime_ms INTEGER NOT NULL,
      size_bytes INTEGER NOT NULL,
      synced_at TEXT NOT NULL
    )
  `);
}
