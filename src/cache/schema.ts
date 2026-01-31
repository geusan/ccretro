import type { Database } from "sql.js";

const CURRENT_SCHEMA_VERSION = 1;

/**
 * Initialize database schema. Creates tables if they don't exist.
 * Uses user_version pragma for migration tracking.
 */
export function initSchema(db: Database): void {
  const result = db.exec("PRAGMA user_version");
  const version = result[0]?.values[0]?.[0] as number ?? 0;

  if (version < 1) {
    migrateV1(db);
  }

  db.run(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION}`);
}

function migrateV1(db: Database): void {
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

  db.run("CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_path)");
  db.run("CREATE INDEX IF NOT EXISTS idx_sessions_start ON sessions(start_time)");
  db.run("CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_id)");
  db.run("CREATE INDEX IF NOT EXISTS idx_tool_uses_session ON tool_uses(session_id)");
  db.run("CREATE INDEX IF NOT EXISTS idx_tool_uses_name ON tool_uses(tool_name)");
}
