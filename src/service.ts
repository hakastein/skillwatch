import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { bbCli } from "./bbcli.ts";
import {
  type Db,
  type EventRow,
  type ReviewRow,
  insertEvent,
  threadRole,
} from "./db.ts";
import {
  type ToolCall,
  type Provider,
  type Write,
  classify,
  isWrite,
  readToolCall,
} from "./guard.ts";
import {
  type HistoryRow,
  MemoryStore,
  REVERT_REASON_PREFIX,
  formatMemory,
  isUserEdit,
  revertMemory,
} from "./memory.ts";
import {
  type ReviewerConfig,
  ReviewError,
  Slots,
  buildPrompt,
  cut,
  parseVerdict,
  runAgent,
  unifiedDiff,
  versionId,
} from "./reviewer.ts";
import {
  INSTRUCTIONS,
  type SkillDir,
  diffSnapshot,
  dirtyInGit,
  guardRoots,
  listSkills,
  scanFiles,
  skillDescription,
  skillMarkdown,
} from "./skills.ts";

export interface Config extends ReviewerConfig {
  skillRoots: string[];
  publisherRoots: string[];
  instructionFiles: string[];
  reviewProjectId: string;
}

export interface HookDecision {
  decision: "allow" | "deny";
  message: string;
}

const MATCH_WINDOW_MS = 30 * 60 * 1000;
const BULK_SKILLS = 5;

export class Skillwatch {
  readonly memory: MemoryStore;
  readonly slots = new Slots(3);
  skills: SkillDir[] = [];
  private roots = { skills: [] as string[], publisher: [] as string[], home: os.homedir() };

  readonly bb: BbPluginApi;
  readonly db: Db;
  readonly config: () => Promise<Config>;
  readonly changed: () => void;

  constructor(bb: BbPluginApi, db: Db, config: () => Promise<Config>, changed: () => void) {
    this.bb = bb;
    this.db = db;
    this.config = config;
    this.changed = changed;
    this.memory = MemoryStore.at(bb.server.experimental_dataDir);
  }

  async refreshRoots(): Promise<void> {
    const config = await this.config();
    this.skills = listSkills(config.skillRoots, config.publisherRoots);
    this.roots = { ...guardRoots(config.skillRoots, config.publisherRoots, this.skills), home: os.homedir() };
  }

  skillFor(file: string): SkillDir | undefined {
    return this.skills.find((s) => file === s.dir || file.startsWith(s.dir + "/"));
  }

  async hook(provider: Provider, threadId: string | null, payload: unknown): Promise<HookDecision> {
    if (this.skills.length === 0) await this.refreshRoots();
    const call = readToolCall(provider, payload, threadId);
    const write = classify(call, this.roots);
    if (!isWrite(write)) return { decision: "allow", message: "" };
    if (threadRole(this.db, threadId) === "reviewer")
      return deny("The skillwatch reviewer only reads: it cannot write memory or skills.");
    if (write.publisherPaths.length > 0)
      return deny(
        `${write.publisherPaths.join(", ")} belongs to a publisher skill: it is updated only by its installer (npx skills). Put a rule of your own in a separate skill or in memory and refer to the publisher skill by name.`,
      );
    const config = await this.config();
    const review = this.db
      .prepare(
        `INSERT INTO reviews (ts, mode, provider, tool, thread_id, input_json, memory_ids, skill_paths, status, version_id)
         VALUES (?, 'live', ?, ?, ?, ?, ?, ?, 'running', ?)`,
      )
      .run(
        Date.now(),
        provider,
        call.tool,
        threadId,
        cut(JSON.stringify(call.input), 200_000),
        JSON.stringify(memoryKeys(call, write)),
        JSON.stringify(write.skillPaths),
        versionId(this.db, config),
      );
    const reviewId = Number(review.lastInsertRowid);
    this.changed();
    try {
      const text = await this.describeLive(call, write);
      const verdict = await this.judge(reviewId, config, false, text, threadId);
      if (verdict.verdict === "pass") return { decision: "allow", message: "" };
      return deny(
        `The skillwatch reviewer rejected this write. ${verdict.agent_note || verdict.note}\nRule: ${verdict.rule}. Do not resend this write unchanged: fix it as the note says, or drop it.`,
      );
    } catch (error) {
      this.finishError(reviewId, error);
      return { decision: "allow", message: "" };
    }
  }

  private async judge(
    reviewId: number,
    config: Config,
    retro: boolean,
    write: string,
    threadId: string | null,
    signal?: AbortSignal,
  ) {
    const [session, catalog] = await Promise.all([this.session(threadId), this.catalog(threadId)]);
    const prompt = buildPrompt({ config, retro, write, session, catalog });
    const started = Date.now();
    const result = await this.slots.run(() =>
      runAgent(this.bb, this.db, {
        role: "reviewer",
        projectId: config.reviewProjectId,
        title: `skillwatch review #${reviewId}`,
        prompt,
        providerId: config.providerId,
        model: config.model,
        reasoningLevel: config.reasoningLevel,
        timeoutSec: config.timeoutSec,
        signal,
      }),
      signal,
    );
    const verdict = parseVerdict(result.output);
    this.db
      .prepare(
        `UPDATE reviews SET status = 'done', verdict = ?, what = ?, where_ = ?, note = ?, agent_note = ?, rule = ?,
         duration = ?, reviewer_thread_id = ? WHERE id = ?`,
      )
      .run(
        verdict.verdict,
        verdict.what,
        verdict.where,
        verdict.note,
        verdict.agent_note,
        verdict.rule,
        (Date.now() - started) / 1000,
        result.threadId,
        reviewId,
      );
    this.changed();
    return verdict;
  }

  private finishError(reviewId: number, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.db.prepare(`UPDATE reviews SET status = 'error', error = ? WHERE id = ?`).run(message, reviewId);
    this.bb.log.warn(`review #${reviewId} failed: ${message}`);
    this.changed();
  }

  private async describeLive(call: ToolCall, write: Write): Promise<string> {
    const parts = [
      `Provider: ${call.provider}. Tool: ${call.tool}.${call.cwd ? ` Working directory: ${call.cwd}.` : ""}`,
      call.command !== null
        ? `Command:\n\`\`\`sh\n${cut(call.command)}\n\`\`\``
        : `Tool input:\n\`\`\`json\n${cut(JSON.stringify(call.input, null, 1))}\n\`\`\``,
    ];
    for (const id of write.memory?.ids ?? []) {
      const current = this.memory.current(id);
      parts.push(
        current
          ? `## Memory ${id} now (version ${current.version}${current.deleted ? ", forgotten" : ""})\n${formatMemory(current)}`
          : `## Memory ${id}: not found`,
      );
    }
    if (write.skillCli)
      parts.push(
        `The command runs \`bb skill ${write.skillCli.action}\`. Read the skill and the file it passes with \`bb skill show\` and read tools.`,
      );
    for (const file of write.skillPaths) parts.push(await this.describeFile(file, call));
    return parts.join("\n\n");
  }

  private async describeFile(file: string, call: ToolCall): Promise<string> {
    const skill = this.skillFor(file);
    const rel = skill ? path.relative(skill.dir, file) : file;
    if (existsSync(file) && statSync(file).isDirectory())
      return `## Directory ${file}${skill ? ` (skill ${skill.name})` : ""}\nEntries: ${readdirSync(file).join(", ") || "(empty)"}`;
    const before = existsSync(file) ? readFileSync(file, "utf8") : null;
    const after = afterWrite(call, file, before);
    const parts = [
      skill
        ? `## Skill ${skill.name} (${skill.dir})\nDescription: ${skillDescription(skillMarkdown(skill.dir))}`
        : `## New skill directory ${file}`,
    ];
    if (after !== null) {
      parts.push(`### Diff of ${rel}\n\`\`\`diff\n${cut(unifiedDiff(before ?? "", after, rel)) || "(text unchanged)"}\n\`\`\``);
      if (after) parts.push(`### ${rel} in full after the write\n\`\`\`\`\n${cut(after)}\n\`\`\`\``);
    } else {
      parts.push(
        `### ${rel} before the write${before === null ? ": does not exist" : `\n\`\`\`\`\n${cut(before)}\n\`\`\`\``}`,
      );
    }
    if (skill && rel !== "SKILL.md") {
      const md = skillMarkdown(skill.dir);
      if (md) parts.push(`### SKILL.md of ${skill.name}\n\`\`\`\`\n${cut(md)}\n\`\`\`\``);
    }
    return parts.join("\n\n");
  }

  private async describeEvent(event: EventRow): Promise<string> {
    if (event.kind === "memory") {
      const row = JSON.parse(event.after ?? "{}") as { snapshot?: unknown };
      const prev = event.before ? (JSON.parse(event.before) as Parameters<typeof formatMemory>[0]) : null;
      const snap = row.snapshot as Parameters<typeof formatMemory>[0];
      return [
        `Memory ${event.action} of ${event.target}.`,
        prev ? `## Before (version ${prev.version})\n${formatMemory(prev)}` : "## Before: did not exist",
        event.action === "forget"
          ? "## After: forgotten"
          : `## After (version ${snap.version})\n${formatMemory(snap)}`,
        `Write reason given by the agent: ${snap.writeReason}`,
      ].join("\n\n");
    }
    const skill = this.skillFor(event.target);
    const rel = event.file ?? event.target;
    const parts = [
      `Skill file ${event.action}: ${event.title} › ${rel} (${event.target})`,
      skill ? `Description: ${skillDescription(skillMarkdown(skill.dir))}` : "",
      `### Diff\n\`\`\`diff\n${cut(unifiedDiff(event.before ?? "", event.after ?? "", rel)) || "(binary or unchanged)"}\n\`\`\``,
    ];
    if (event.after) parts.push(`### ${rel} in full after the write\n\`\`\`\`\n${cut(event.after)}\n\`\`\`\``);
    return parts.filter(Boolean).join("\n\n");
  }

  private async session(threadId: string | null): Promise<string> {
    if (threadId === null) return "(unknown thread)";
    try {
      const thread = (await this.bb.sdk.threads.get({ threadId })) as { title?: string | null; projectId?: string };
      const history = (await this.bb.sdk.threads.promptHistory({ threadId, limit: 8 } as never)) as unknown as {
        createdAt: number;
        input: { type: string; text?: string }[];
      }[];
      const messages = history
        .slice()
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((entry, i) => `${i + 1}. ${cut(entry.input.map((part) => part.text ?? "").join("\n").trim(), 2000)}`);
      return `Thread ${threadId}, project ${thread.projectId ?? "?"}, title: ${thread.title ?? "(none)"}\nThe user's latest messages, oldest first:\n${messages.join("\n") || "(none)"}\nRead more with \`bb thread log ${threadId}\` if needed.`;
    } catch (error) {
      return `Thread ${threadId} (details unavailable: ${error instanceof Error ? error.message : error})`;
    }
  }

  private async catalog(threadId: string | null): Promise<string> {
    let projectId: string | null = null;
    if (threadId) {
      try {
        projectId = ((await this.bb.sdk.threads.get({ threadId })) as { projectId?: string }).projectId ?? null;
      } catch {
        projectId = null;
      }
    }
    const memories = this.memory
      .live()
      .filter((m) => m.scope === "global" || m.projectId === projectId)
      .map((m) => `- ${m.id} [${m.scope}] ${m.name}: ${m.summary}`);
    const skills = this.skills.map(
      (s) => `- ${s.name}${s.publisher ? " [publisher]" : ""} (${s.dir}): ${skillDescription(skillMarkdown(s.dir)).slice(0, 200)}`,
    );
    return `Memory is injected into every thread: global entries everywhere, project entries in that project${projectId ? ` (this thread: ${projectId})` : ""}.\n## Memory\n${memories.join("\n")}\n\n## Skills\n${skills.join("\n")}`;
  }

  async pollMemory(cursorKey = "memoryCursor"): Promise<void> {
    let cursor = await this.bb.storage.kv.get<number>(cursorKey);
    const initial = cursor === null || cursor === undefined;
    for (;;) {
      const rows = this.memory.historyAfter(cursor ?? 0);
      if (rows.length === 0) break;
      for (const row of rows) this.recordMemory(row, initial);
      cursor = rows[rows.length - 1]!.id;
      await this.bb.storage.kv.set(cursorKey, cursor);
    }
    this.changed();
  }

  private recordMemory(row: HistoryRow, initial: boolean): void {
    const role = threadRole(this.db, row.threadId);
    const actor = isUserEdit(row.reason)
      ? "user"
      : row.reason.startsWith(REVERT_REASON_PREFIX)
        ? "skillwatch"
        : role === "curator"
          ? "curator"
          : "agent";
    const reviewable = actor === "agent" || actor === "curator";
    const id = insertEvent(this.db, {
      ts: row.createdAt,
      kind: "memory",
      target: row.memoryId,
      title: row.snapshot.name,
      file: null,
      action: row.action,
      actor,
      thread_id: row.threadId,
      before: row.previous ? JSON.stringify(row.previous) : null,
      after: JSON.stringify({ historyId: row.id, snapshot: row.snapshot }),
      source_ref: `memory:${row.id}`,
      status: initial ? "history" : reviewable ? "unreviewed" : "skipped",
    });
    if (id !== null && !initial && reviewable)
      this.link(id, row.createdAt, (review) =>
        (JSON.parse(review.memory_ids) as string[]).some(
          (key) => key === row.memoryId || key === `name:${row.snapshot.name}`,
        ),
      );
  }

  async pollSkills(): Promise<void> {
    await this.refreshRoots();
    const config = await this.config();
    const initial = !(await this.bb.storage.kv.get<boolean>("skillsSnapshotted"));
    const changes = diffSnapshot(this.db, scanFiles(this.skills, config.instructionFiles), this.skills);
    if (initial) {
      await this.bb.storage.kv.set("skillsSnapshotted", true);
      return;
    }
    if (changes.length === 0) return;
    const bulk = new Set(changes.map((c) => c.skill)).size > BULK_SKILLS;
    const dirty = await dirtyInGit(changes.filter((c) => c.action !== "delete").map((c) => c.path));
    const now = Date.now();
    for (const change of changes) {
      const skill = this.skillFor(change.path);
      const instructions = change.skill === INSTRUCTIONS;
      const live = this.findLive(now, (review) => (JSON.parse(review.skill_paths) as string[]).includes(change.path));
      const actor = instructions
        ? "agent"
        : skill?.publisher
          ? "publisher"
          : live
            ? threadRole(this.db, live.thread_id) === "curator"
              ? "curator"
              : "agent"
            : bulk
              ? "sync"
              : dirty !== null && change.action !== "delete" && !dirty.has(change.path)
                ? "git"
                : "unknown";
      const reviewable = !instructions && (actor === "agent" || actor === "curator" || actor === "unknown");
      const id = insertEvent(this.db, {
        ts: now,
        kind: instructions ? "instructions" : "skill",
        target: change.path,
        title: instructions ? path.basename(change.path) : change.skill,
        file: instructions ? change.path : change.file,
        action: change.action,
        actor,
        thread_id: live?.thread_id ?? null,
        before: change.before,
        after: change.after,
        source_ref: `skill:${change.path}:${change.hash}:${now}`,
        status: reviewable ? "unreviewed" : "skipped",
      });
      if (id !== null && live) this.attach(id, live);
    }
    this.changed();
  }

  private findLive(ts: number, matches: (review: ReviewRow) => boolean): ReviewRow | undefined {
    const candidates = this.db
      .prepare(
        `SELECT * FROM reviews WHERE mode = 'live' AND event_id IS NULL AND ts BETWEEN ? AND ?
         AND (verdict = 'pass' OR status IN ('error', 'running')) ORDER BY ts DESC`,
      )
      .all(ts - MATCH_WINDOW_MS, ts + 60_000) as ReviewRow[];
    return candidates.find(matches);
  }

  private link(eventId: number, ts: number, matches: (review: ReviewRow) => boolean): void {
    const review = this.findLive(ts, matches);
    if (review) this.attach(eventId, review);
  }

  private attach(eventId: number, review: ReviewRow): void {
    this.db.prepare(`UPDATE reviews SET event_id = ? WHERE id = ?`).run(eventId, review.id);
    const status = review.status === "done" ? "reviewed" : "unreviewed";
    this.db.prepare(`UPDATE events SET review_id = ?, status = ? WHERE id = ?`).run(review.id, status, eventId);
  }

  requeueInterrupted(): void {
    this.db.prepare(`UPDATE events SET status = 'unreviewed' WHERE status = 'reviewing'`).run();
    this.db.prepare(`UPDATE reviews SET status = 'error', error = 'interrupted' WHERE status = 'running'`).run();
  }

  async retroOne(signal?: AbortSignal): Promise<boolean> {
    const event = this.db
      .prepare(
        `SELECT * FROM events WHERE status = 'unreviewed' AND ts < ? ORDER BY id LIMIT 1`,
      )
      .get(Date.now() - 60_000) as EventRow | undefined;
    if (!event) return false;
    if (event.review_id !== null) {
      const review = this.db.prepare(`SELECT status FROM reviews WHERE id = ?`).get(event.review_id) as
        | { status: string }
        | undefined;
      if (review?.status === "running") return false;
    }
    this.db.prepare(`UPDATE events SET status = 'reviewing' WHERE id = ?`).run(event.id);
    const config = await this.config();
    const review = this.db
      .prepare(
        `INSERT INTO reviews (ts, mode, thread_id, input_json, status, version_id, event_id)
         VALUES (?, 'retro', ?, '{}', 'running', ?, ?)`,
      )
      .run(Date.now(), event.thread_id, versionId(this.db, config), event.id);
    const reviewId = Number(review.lastInsertRowid);
    this.db.prepare(`UPDATE events SET review_id = ? WHERE id = ?`).run(reviewId, event.id);
    try {
      const verdict = await this.judge(reviewId, config, true, await this.describeEvent(event), event.thread_id, signal);
      if (verdict.verdict === "pass") {
        this.setStatus(event.id, "reviewed", null);
        return true;
      }
      const done = await this.revert(event, `${verdict.rule}: ${verdict.note}`);
      this.setStatus(event.id, done ? "reverted" : "rejected", done);
      if (done && event.thread_id)
        await bbCli(
          ["thread", "tell", event.thread_id, "--message-file", "-"],
          {},
          `[skillwatch] Your write to ${event.kind === "memory" ? `memory ${event.title}` : `${event.title} › ${event.file}`} was reverted: ${done}.\n${verdict.agent_note || verdict.note}\nRule: ${verdict.rule}. Do not repeat it unchanged.`,
        ).catch((error) => this.bb.log.warn(`thread tell failed: ${error}`));
    } catch (error) {
      if (signal?.aborted) {
        this.db.prepare(`DELETE FROM reviews WHERE id = ?`).run(reviewId);
        this.db.prepare(`UPDATE events SET status = 'unreviewed', review_id = NULL WHERE id = ?`).run(event.id);
        return false;
      }
      this.finishError(reviewId, error);
      this.setStatus(event.id, "review-failed", error instanceof Error ? error.message : String(error));
    }
    return true;
  }

  private setStatus(eventId: number, status: string, note: string | null): void {
    this.db.prepare(`UPDATE events SET status = ?, status_note = ? WHERE id = ?`).run(status, note, eventId);
    this.changed();
  }

  private async revert(event: EventRow, reason: string): Promise<string | null> {
    if (event.kind === "memory") {
      const { historyId } = JSON.parse(event.after ?? "{}") as { historyId: number };
      const row = this.memory.historyAfter(historyId - 1, 1)[0];
      if (!row) return null;
      return revertMemory(this.memory, row, reason);
    }
    if (event.kind !== "skill" || event.thread_id === null) return null;
    const file = event.target;
    const now = existsSync(file) ? readFileSync(file, "utf8") : null;
    if (now !== event.after) return null;
    if (event.before === null) {
      if (event.action !== "create") return null;
      rmSync(file);
    } else writeFileSync(file, event.before);
    this.resnapshot(file);
    return event.action === "create" ? "deleted" : "restored";
  }

  private resnapshot(file: string): void {
    const skill = this.skillFor(file);
    const state = scanFiles(skill ? [skill] : [], []).find((f) => f.path === file);
    if (state)
      this.db
        .prepare(`INSERT OR REPLACE INTO skill_files (path, skill, hash, content) VALUES (?, ?, ?, ?)`)
        .run(state.path, state.skill, state.hash, state.content);
    else this.db.prepare(`DELETE FROM skill_files WHERE path = ?`).run(file);
  }

  async note(threadId: string | null, title: string, body: string): Promise<number | null> {
    const role = threadRole(this.db, threadId);
    const id = insertEvent(this.db, {
      ts: Date.now(),
      kind: "note",
      target: title,
      title,
      file: null,
      action: "note",
      actor: role === "curator" ? "curator" : "agent",
      thread_id: threadId,
      before: null,
      after: body,
      source_ref: `note:${Date.now()}:${Math.random().toString(36).slice(2)}`,
      status: "skipped",
    });
    this.changed();
    return id;
  }

  async calibrate(eventId: number, config: Config): Promise<void> {
    const event = this.db.prepare(`SELECT * FROM events WHERE id = ?`).get(eventId) as EventRow | undefined;
    if (!event) return;
    const review = this.db
      .prepare(
        `INSERT INTO reviews (ts, mode, thread_id, input_json, status, version_id, event_id)
         VALUES (?, 'calibration', ?, '{}', 'running', ?, ?)`,
      )
      .run(Date.now(), event.thread_id, versionId(this.db, config), event.id);
    const reviewId = Number(review.lastInsertRowid);
    try {
      await this.judge(reviewId, config, true, await this.describeEvent(event), event.thread_id);
    } catch (error) {
      this.finishError(reviewId, error);
    }
  }
}

const deny = (message: string): HookDecision => ({ decision: "deny", message });

function memoryKeys(call: ToolCall, write: Write): string[] {
  const keys = [...(write.memory?.ids ?? [])];
  for (const match of (call.command ?? "").matchAll(/--name[=\s]+(['"]?)([a-z0-9._-]+)\1/g))
    keys.push(`name:${match[2]}`);
  return keys;
}

function afterWrite(call: ToolCall, file: string, before: string | null): string | null {
  const input = call.input as Record<string, unknown>;
  if (call.provider === "claude") {
    if (call.tool === "Write" && typeof input.content === "string") return input.content;
    const edits =
      call.tool === "Edit"
        ? [input]
        : call.tool === "MultiEdit" && Array.isArray(input.edits)
          ? (input.edits as Record<string, unknown>[])
          : null;
    if (edits === null || before === null) return null;
    let text = before;
    for (const edit of edits) {
      const old = String(edit.old_string ?? "");
      const next = String(edit.new_string ?? "");
      if (!old || !text.includes(old)) return null;
      text = edit.replace_all ? text.split(old).join(next) : text.replace(old, () => next);
    }
    return text;
  }
  if (call.provider === "agy" && call.tool === "write_file" && typeof input.Content === "string" && input.Path === file)
    return input.Content;
  return null;
}
