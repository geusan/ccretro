import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import initSqlJs, { type Database } from "sql.js";
import { initSchema } from "./schema.js";

const DB_PATH = join(homedir(), ".claude", "review-claude.db");

let db: Database | null = null;

/**
 * Get or create the SQLite database instance.
 * Initializes sql.js WASM and loads existing DB file if present.
 */
export async function getDb(): Promise<Database> {
  if (db) return db;

  const SQL = await initSqlJs();

  try {
    const buffer = await readFile(DB_PATH);
    db = new SQL.Database(buffer);
  } catch {
    // DB file doesn't exist yet — create new
    db = new SQL.Database();
  }

  initSchema(db);
  return db;
}

/**
 * Persist the database to disk.
 */
export async function saveDb(): Promise<void> {
  if (!db) return;
  const data = db.export();
  const buffer = Buffer.from(data);
  await mkdir(dirname(DB_PATH), { recursive: true });
  await writeFile(DB_PATH, buffer);
}

/**
 * Close and persist the database.
 */
export async function closeDb(): Promise<void> {
  if (!db) return;
  await saveDb();
  db.close();
  db = null;
}

/**
 * Get the database file path (for status display).
 */
export function getDbPath(): string {
  return DB_PATH;
}
