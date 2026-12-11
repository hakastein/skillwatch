import type Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export type Db = Database.Database;

export function openDb(bb: BbPluginApi): Db {
  const db = bb.storage.database() as Db;
  bb.storage.migrate(db, [
    `CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      kind TEXT NOT NULL,
      target TEXT NOT NULL,
      title TEXT NOT NULL,
      file TEXT,
      action TEXT NOT NULL,
      actor TEXT NOT NULL,
      thread_id TEXT,
      before TEXT,
      after TEXT,
      source_ref TEXT NOT NULL UNIQUE,
      review_id INTEGER,
      status TEXT NOT NULL,
      status_note TEXT
    )`,
    `CREATE INDEX events_status ON events(status, id)`,
    `CREATE INDEX events_target ON events(kind, target, id)`,
    `CREATE TABLE reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      mode TEXT NOT NULL,
      provider TEXT,
      tool TEXT,
      thread_id TEXT,
      input_json TEXT NOT NULL,
      memory_ids TEXT NOT NULL DEFAULT '[]',
      skill_paths TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL,
      verdict TEXT,
      what TEXT,
      where_ TEXT,
      note TEXT,
      agent_note TEXT,
      rule TEXT,
      error TEXT,
      duration REAL,
      version_id INTEGER,
      reviewer_thread_id TEXT,
      event_id INTEGER
    )`,
    `CREATE INDEX reviews_live ON reviews(mode, status, ts)`,
    `CREATE TABLE versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      sha TEXT NOT NULL UNIQUE,
      config_json TEXT NOT NULL,
      rules TEXT NOT NULL
    )`,
    `CREATE TABLE labels (
      event_id INTEGER PRIMARY KEY,
      verdict TEXT NOT NULL,
      comment TEXT NOT NULL DEFAULT '',
      ts INTEGER NOT NULL
    )`,
    `CREATE TABLE review_feedback (
      review_id INTEGER PRIMARY KEY,
      verdict TEXT NOT NULL,
      comment TEXT NOT NULL DEFAULT '',
      ts INTEGER NOT NULL
    )`,
    `CREATE TABLE calibration_queue (
      event_id INTEGER PRIMARY KEY,
      added INTEGER NOT NULL
    )`,
    `CREATE TABLE skill_files (
      path TEXT PRIMARY KEY,
      skill TEXT NOT NULL,
      hash TEXT NOT NULL,
      content TEXT
    )`,
    `CREATE TABLE agent_threads (
      thread_id TEXT PRIMARY KEY,
      role TEXT NOT NULL,
      ts INTEGER NOT NULL
    )`,
  ]);
  return db;
}

export interface EventRow {
  id: number;
  ts: number;
  kind: "memory" | "skill" | "instructions" | "note";
  target: string;
  title: string;
  file: string | null;
  action: string;
  actor: string;
  thread_id: string | null;
  before: string | null;
  after: string | null;
  source_ref: string;
  review_id: number | null;
  status: string;
  status_note: string | null;
}

export interface ReviewRow {
  id: number;
  ts: number;
  mode: "live" | "retro" | "calibration";
  provider: string | null;
  tool: string | null;
  thread_id: string | null;
  input_json: string;
  memory_ids: string;
  skill_paths: string;
  status: "running" | "done" | "error" | "blocked";
  verdict: "pass" | "reject" | null;
  what: string | null;
  where_: string | null;
  note: string | null;
  agent_note: string | null;
  rule: string | null;
  error: string | null;
  duration: number | null;
  version_id: number | null;
  reviewer_thread_id: string | null;
  event_id: number | null;
}

export type NewEvent = Omit<EventRow, "id" | "review_id" | "status_note">;

export function insertEvent(db: Db, event: NewEvent): number | null {
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO events (ts, kind, target, title, file, action, actor, thread_id, before, after, source_ref, status)
       VALUES (@ts, @kind, @target, @title, @file, @action, @actor, @thread_id, @before, @after, @source_ref, @status)`,
    )
    .run(event);
  return result.changes === 0 ? null : Number(result.lastInsertRowid);
}

export function threadRole(db: Db, threadId: string | null): string | null {
  if (threadId === null) return null;
  const row = db
    .prepare(`SELECT role FROM agent_threads WHERE thread_id = ?`)
    .get(threadId) as { role: string } | undefined;
  return row?.role ?? null;
}

export function setThreadRole(db: Db, threadId: string, role: string): void {
  db.prepare(
    `INSERT OR REPLACE INTO agent_threads (thread_id, role, ts) VALUES (?, ?, ?)`,
  ).run(threadId, role, Date.now());
}
