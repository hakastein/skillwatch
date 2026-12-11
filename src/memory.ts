import Database from "better-sqlite3";
import path from "node:path";
import { existsSync } from "node:fs";
import { bbCli } from "./bbcli.ts";

export interface Memory {
  id: string;
  scope: "global" | "project";
  projectId: string | null;
  name: string;
  summary: string;
  details: string;
  kind: string;
  tags: string[];
  importance: number;
  pinned: boolean;
  sourceThreadId: string | null;
  writeReason: string;
  version: number;
}

export interface HistoryRow {
  id: number;
  memoryId: string;
  version: number;
  action: "create" | "update" | "forget";
  snapshot: Memory;
  previous: Memory | null;
  threadId: string | null;
  reason: string;
  createdAt: number;
}

export const REVERT_REASON_PREFIX = "skillwatch:";
const USER_REASONS = ["Edited in Memory settings", "Deleted in Memory settings"];

export class MemoryStore {
  private db: Database.Database | null = null;
  private readonly file: string;
  constructor(file: string) {
    this.file = file;
  }

  static at(dataDir: string): MemoryStore {
    return new MemoryStore(path.join(dataDir, "plugins", "memory", "data.db"));
  }

  private open(): Database.Database | null {
    if (this.db === null && existsSync(this.file))
      this.db = new Database(this.file, { readonly: true, fileMustExist: true });
    return this.db;
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  maxHistoryId(): number {
    const row = this.open()
      ?.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM memory_history`)
      .get() as { id: number } | undefined;
    return row?.id ?? 0;
  }

  historyAfter(cursor: number, limit = 500): HistoryRow[] {
    const db = this.open();
    if (db === null) return [];
    const rows = db
      .prepare(
        `SELECT id, memory_id, version, action, snapshot_json, source_thread_id, write_reason, created_at
         FROM memory_history WHERE id > ? ORDER BY id LIMIT ?`,
      )
      .all(cursor, limit) as {
      id: number;
      memory_id: string;
      version: number;
      action: HistoryRow["action"];
      snapshot_json: string;
      source_thread_id: string | null;
      write_reason: string;
      created_at: number;
    }[];
    const previous = db.prepare(
      `SELECT snapshot_json FROM memory_history WHERE memory_id = ? AND version < ? ORDER BY version DESC LIMIT 1`,
    );
    return rows.map((row) => {
      const prev = previous.get(row.memory_id, row.version) as
        | { snapshot_json: string }
        | undefined;
      return {
        id: row.id,
        memoryId: row.memory_id,
        version: row.version,
        action: row.action,
        snapshot: JSON.parse(row.snapshot_json) as Memory,
        previous: prev ? (JSON.parse(prev.snapshot_json) as Memory) : null,
        threadId: row.source_thread_id,
        reason: row.write_reason,
        createdAt: row.created_at,
      };
    });
  }

  live(): Memory[] {
    const db = this.open();
    if (db === null) return [];
    return (
      db
        .prepare(
          `SELECT id, scope, project_id, name, summary, details, kind, tags_json, importance, pinned,
                  source_thread_id, write_reason, version
           FROM memories WHERE deleted_at IS NULL ORDER BY scope, project_id, name`,
        )
        .all() as Record<string, unknown>[]
    ).map(toMemory);
  }

  current(id: string): (Memory & { deleted: boolean }) | null {
    const row = this.open()
      ?.prepare(
        `SELECT id, scope, project_id, name, summary, details, kind, tags_json, importance, pinned,
                source_thread_id, write_reason, version, deleted_at
         FROM memories WHERE id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? { ...toMemory(row), deleted: row.deleted_at !== null } : null;
  }
}

function toMemory(row: Record<string, unknown>): Memory {
  return {
    id: row.id as string,
    scope: row.scope as Memory["scope"],
    projectId: (row.project_id as string | null) ?? null,
    name: row.name as string,
    summary: row.summary as string,
    details: row.details as string,
    kind: row.kind as string,
    tags: JSON.parse(row.tags_json as string) as string[],
    importance: row.importance as number,
    pinned: row.pinned === 1,
    sourceThreadId: (row.source_thread_id as string | null) ?? null,
    writeReason: row.write_reason as string,
    version: row.version as number,
  };
}

export const isUserEdit = (reason: string) =>
  USER_REASONS.some((prefix) => reason.startsWith(prefix));

export function formatMemory(memory: Memory): string {
  return [
    `name: ${memory.name} (${memory.scope}${memory.projectId ? ` ${memory.projectId}` : ""}, ${memory.kind}, importance ${memory.importance}${memory.pinned ? ", pinned" : ""})`,
    `tags: ${memory.tags.join(", ") || "-"}`,
    `summary: ${memory.summary}`,
    `details: ${memory.details}`,
  ].join("\n");
}

export async function revertMemory(
  store: MemoryStore,
  row: HistoryRow,
  reason: string,
): Promise<string> {
  const now = store.current(row.memoryId);
  const why = `${REVERT_REASON_PREFIX} ${reason}`.slice(0, 500);
  if (row.action === "create" || row.previous === null) {
    if (now === null || now.deleted) return "already gone";
    await bbCli([
      "memory",
      "forget",
      row.memoryId,
      "--expected-version",
      String(now.version),
      "--reason",
      why,
    ]);
    return "forgotten";
  }
  const prev = row.previous;
  if (row.action === "forget" || now === null || now.deleted) {
    const env: Record<string, string> =
      prev.scope === "project" && prev.projectId ? { BB_PROJECT_ID: prev.projectId } : {};
    await bbCli(
      [
        "memory",
        "add",
        "--scope",
        prev.scope,
        "--name",
        prev.name,
        "--summary",
        prev.summary,
        "--details",
        prev.details,
        "--reason",
        why,
        "--kind",
        prev.kind,
        "--importance",
        String(prev.importance),
        ...prev.tags.flatMap((tag) => ["--tag", tag]),
        ...(prev.pinned ? ["--pinned"] : []),
      ],
      env,
    );
    return "restored";
  }
  await bbCli([
    "memory",
    "update",
    row.memoryId,
    "--expected-version",
    String(now.version),
    "--reason",
    why,
    "--summary",
    prev.summary,
    "--details",
    prev.details,
    "--kind",
    prev.kind,
    "--importance",
    String(prev.importance),
    "--pinned",
    String(prev.pinned),
    ...prev.tags.flatMap((tag) => ["--tag", tag]),
  ]);
  return "rolled back";
}
