import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { diffLines } from "diff";
import type {
  Calib,
  Calibration,
  Event,
  Feed,
  FileDiff,
  Label,
  Memory,
  Rules,
  Skill,
  SkillDetail,
  SkillKind,
  Tree,
  Version,
} from "./api-types.ts";
import type { Db, EventRow, ReviewRow } from "./db.ts";
import { status as hookStatus } from "./hooks.ts";
import { type Memory as MemoryRecord, formatMemory } from "./memory.ts";
import type { Skillwatch } from "./service.ts";
import { type SkillDir, skillDescription, skillMarkdown } from "./skills.ts";

const SHOWN_ACTORS = `actor IN ('agent', 'curator', 'unknown') OR kind IN ('instructions', 'note')`;
const FEED_EVENTS = `status != 'history' AND (${SHOWN_ACTORS})`;
const ORPHAN_REVIEWS = `mode = 'live' AND event_id IS NULL`;

function lineStats(before: string, after: string): { add: number; rem: number } {
  let add = 0;
  let rem = 0;
  for (const part of diffLines(before, after)) {
    if (part.added) add += part.count ?? 0;
    else if (part.removed) rem += part.count ?? 0;
  }
  return { add, rem };
}

const memoryText = (json: string | null): string => {
  if (!json) return "";
  const value = JSON.parse(json) as { snapshot?: MemoryRecord } & MemoryRecord;
  return formatMemory(value.snapshot ?? value);
};

export class Views {
  private readonly titles = new Map<string, string | null>();
  private readonly projects = new Map<string, string>();
  private readonly bb: BbPluginApi;
  private readonly db: Db;
  private readonly sw: Skillwatch;
  private readonly rulesPath: () => Promise<string>;
  private readonly currentVersion: () => Promise<number>;

  constructor(sw: Skillwatch, rulesPath: () => Promise<string>, currentVersion: () => Promise<number>) {
    this.sw = sw;
    this.bb = sw.bb;
    this.db = sw.db;
    this.rulesPath = rulesPath;
    this.currentVersion = currentVersion;
  }

  private async threadTitle(threadId: string | null): Promise<string | null> {
    if (threadId === null) return null;
    if (!this.titles.has(threadId)) {
      try {
        this.titles.set(threadId, ((await this.bb.sdk.threads.get({ threadId })) as { title?: string | null }).title ?? null);
      } catch {
        this.titles.set(threadId, null);
      }
    }
    return this.titles.get(threadId) ?? null;
  }

  private async projectName(projectId: string | null): Promise<string | null> {
    if (projectId === null) return null;
    if (!this.projects.has(projectId)) {
      try {
        this.projects.set(projectId, ((await this.bb.sdk.projects.get({ projectId })) as { name?: string }).name ?? projectId);
      } catch {
        this.projects.set(projectId, projectId);
      }
    }
    return this.projects.get(projectId)!;
  }

  private async memoryLabel(key: string): Promise<string> {
    return key === "global" ? "Global" : ((await this.projectName(key)) ?? key);
  }

  skillKind(skill: SkillDir): { kind: SkillKind; group: string } {
    const home = os.homedir();
    if (skill.publisher) return { kind: "publisher", group: "npx skills" };
    if (skill.dir.startsWith(path.join(home, ".bb", "skill-sources") + "/")) {
      const plugin = skill.dir.match(new RegExp("/plugins/([^/]+)/"))?.[1];
      return { kind: "shared", group: plugin ?? path.basename(path.dirname(skill.dir)) };
    }
    if (skill.dir.startsWith(path.join(home, ".bb", "skills") + "/")) return { kind: "local", group: "bb" };
    let owner = skill.dir.match(/^(.*)\/skills\/[^/]+$/)?.[1] ?? path.dirname(skill.dir);
    while (path.basename(owner).startsWith(".")) owner = path.dirname(owner);
    return { kind: "project", group: path.basename(owner) };
  }

  private reviewOf(id: number | null): ReviewRow | undefined {
    return id === null ? undefined : (this.db.prepare(`SELECT * FROM reviews WHERE id = ?`).get(id) as ReviewRow | undefined);
  }

  private labelOf(eventId: number): Label | null {
    const row = this.db.prepare(`SELECT verdict, comment FROM labels WHERE event_id = ?`).get(eventId) as
      | { verdict: "ok" | "bad"; comment: string }
      | undefined;
    return row ? { verdict: row.verdict, comment: row.comment || null } : null;
  }

  private calibOf(review: ReviewRow): Calib {
    const fb = this.db.prepare(`SELECT verdict, comment FROM review_feedback WHERE review_id = ?`).get(review.id) as
      | { verdict: "right" | "wrong"; comment: string }
      | undefined;
    return {
      review_id: review.id,
      version: review.version_id ?? 0,
      status: review.status,
      verdict: review.verdict,
      what: review.what,
      note: review.note,
      rule: review.rule,
      feedback: fb ? { verdict: fb.verdict, comment: fb.comment || null } : null,
    };
  }

  private reviewFields(review: ReviewRow | undefined) {
    if (!review) return { status: "unreviewed" as const, verdict: null, what: null, where: null, note: null, rule: null };
    return {
      status: (review.status === "blocked" ? "done" : review.status) as Event["status"],
      verdict: review.verdict,
      what: review.what,
      where: review.where_,
      note: review.status === "error" ? review.error : review.note,
      rule: review.rule,
    };
  }

  private async fromEvent(event: EventRow, calib?: ReviewRow): Promise<Event> {
    const review = this.reviewOf(event.review_id);
    const memory = event.kind === "memory";
    const snapshot = memory && event.after ? (JSON.parse(event.after) as { snapshot: MemoryRecord }).snapshot : null;
    const memoryKey = snapshot ? (snapshot.scope === "global" ? "global" : snapshot.projectId) : null;
    const stats =
      event.kind === "note"
        ? { add: 0, rem: 0 }
        : memory
          ? lineStats(memoryText(event.before), event.action === "forget" ? "" : memoryText(event.after))
          : lineStats(event.before ?? "", event.after ?? "");
    const fields = this.reviewFields(review);
    return {
      key: `e:${event.id}`,
      ts: event.ts,
      kind: event.kind,
      skill: memory || event.kind === "note" ? null : event.title,
      memory: memoryKey,
      memoryLabel: memoryKey ? await this.memoryLabel(memoryKey) : null,
      actor: event.actor,
      threadId: event.thread_id,
      threadTitle: await this.threadTitle(event.thread_id),
      project: null,
      applied: true,
      outcome: event.status === "reverted" || event.status === "rejected" || event.status === "review-failed" ? event.status : null,
      ...fields,
      status: event.status === "reviewing" ? "running" : fields.status,
      where: fields.where ?? (memory ? `memory › ${snapshot?.scope ?? ""} › ${event.title}` : (event.file ?? null)),
      what: fields.what ?? (event.kind === "note" ? event.title : null),
      ...stats,
      files: memory ? [event.title] : event.file ? [event.file] : [],
      body: event.kind === "note" ? event.after : null,
      label: this.labelOf(event.id),
      calib: calib ? this.calibOf(calib) : null,
    };
  }

  private async fromReview(review: ReviewRow): Promise<Event> {
    const paths = JSON.parse(review.skill_paths) as string[];
    const memoryKeys = JSON.parse(review.memory_ids) as string[];
    const skill = paths[0] ? this.sw.skillFor(paths[0]) : undefined;
    const memoryName = memoryKeys.find((k) => k.startsWith("name:"))?.slice(5) ?? memoryKeys[0] ?? null;
    const fields = this.reviewFields(review);
    const input = this.attempt(review);
    return {
      key: `r:${review.id}`,
      ts: review.ts,
      kind: paths.length > 0 ? "skill" : "memory",
      skill: skill?.name ?? null,
      memory: null,
      memoryLabel: null,
      actor: this.sw.db.prepare(`SELECT role FROM agent_threads WHERE thread_id = ?`).get(review.thread_id ?? "") ? "curator" : "agent",
      threadId: review.thread_id,
      threadTitle: await this.threadTitle(review.thread_id),
      project: null,
      applied: false,
      outcome: null,
      ...fields,
      where: fields.where ?? (skill && paths[0] ? path.relative(skill.dir, paths[0]) : memoryName),
      add: input.split("\n").length,
      rem: 0,
      files: paths.map((p) => (skill ? path.relative(skill.dir, p) : p)),
      body: null,
      label: null,
      calib: null,
    };
  }

  private attempt(review: ReviewRow): string {
    try {
      const input = JSON.parse(review.input_json) as Record<string, unknown>;
      const command = input.command ?? input.CommandLine;
      if (typeof command === "string") return command;
      if (typeof input.content === "string") return input.content;
      if (typeof input.new_string === "string") return input.new_string;
      return JSON.stringify(input, null, 2);
    } catch {
      return review.input_json;
    }
  }

  private mergedEvents(eventWhere: string, reviewWhere: string | null, limit: number, args: unknown[] = []): Promise<Event[]> {
    const events = this.db
      .prepare(`SELECT * FROM events WHERE ${eventWhere} ORDER BY ts DESC, id DESC LIMIT ?`)
      .all(...args, limit) as EventRow[];
    const reviews = reviewWhere
      ? (this.db.prepare(`SELECT * FROM reviews WHERE ${reviewWhere} ORDER BY ts DESC LIMIT ?`).all(limit) as ReviewRow[])
      : [];
    const rows = [
      ...events.map((e) => ({ ts: e.ts, make: () => this.fromEvent(e) })),
      ...reviews.map((r) => ({ ts: r.ts, make: () => this.fromReview(r) })),
    ]
      .sort((a, b) => b.ts - a.ts)
      .slice(0, limit);
    return Promise.all(rows.map((r) => r.make()));
  }

  async feed(limit: number): Promise<Feed> {
    const count = (sql: string) => (this.db.prepare(sql).get() as { n: number }).n;
    const total = count(`SELECT COUNT(*) AS n FROM events WHERE ${FEED_EVENTS}`) + count(`SELECT COUNT(*) AS n FROM reviews WHERE ${ORPHAN_REVIEWS}`);
    const pass =
      count(`SELECT COUNT(*) AS n FROM (SELECT review_id FROM events WHERE ${FEED_EVENTS}) e JOIN reviews r ON r.id = e.review_id WHERE r.verdict = 'pass'`) +
      count(`SELECT COUNT(*) AS n FROM reviews WHERE ${ORPHAN_REVIEWS} AND verdict = 'pass'`);
    const reject =
      count(`SELECT COUNT(*) AS n FROM (SELECT review_id FROM events WHERE ${FEED_EVENTS}) e JOIN reviews r ON r.id = e.review_id WHERE r.verdict = 'reject'`) +
      count(`SELECT COUNT(*) AS n FROM reviews WHERE ${ORPHAN_REVIEWS} AND verdict = 'reject'`);
    const unreviewed = count(
      `SELECT COUNT(*) AS n FROM events WHERE ${FEED_EVENTS} AND kind IN ('memory', 'skill') AND status IN ('unreviewed', 'review-failed')`,
    );
    return { total, events: await this.mergedEvents(FEED_EVENTS, ORPHAN_REVIEWS, limit), summary: { pass, reject, unreviewed } };
  }

  async change(key: string): Promise<FileDiff[]> {
    const [type, raw] = key.split(":");
    const id = Number(raw);
    if (type === "r") {
      const review = this.reviewOf(id);
      if (!review) return [];
      const input = JSON.parse(review.input_json) as Record<string, unknown>;
      const paths = JSON.parse(review.skill_paths) as string[];
      if (paths.length === 1 && typeof input.file_path === "string") {
        const before = existsSync(paths[0]!) ? readFileSync(paths[0]!, "utf8") : "";
        const skill = this.sw.skillFor(paths[0]!);
        const file = skill ? path.relative(skill.dir, paths[0]!) : paths[0]!;
        if (typeof input.content === "string") return [{ file, before, after: input.content }];
        if (typeof input.old_string === "string" && typeof input.new_string === "string" && before.includes(input.old_string))
          return [{ file, before, after: before.replace(input.old_string, () => input.new_string as string) }];
      }
      return [{ file: review.tool ?? "command", before: "", after: this.attempt(review) }];
    }
    const event = this.db.prepare(`SELECT * FROM events WHERE id = ?`).get(id) as EventRow | undefined;
    if (!event || event.kind === "note") return [];
    if (event.kind === "memory")
      return [{ file: event.title, before: memoryText(event.before), after: event.action === "forget" ? "" : memoryText(event.after) }];
    return [
      {
        file: event.file ?? event.title,
        before: event.before ?? "",
        after: event.after ?? "",
        missing: (event.before === null && event.action !== "create") || (event.after === null && event.action !== "delete"),
      },
    ];
  }

  async skillList(): Promise<Skill[]> {
    await this.sw.refreshRoots();
    const counts = new Map(
      (
        this.db
          .prepare(
            `SELECT e.title, COUNT(*) AS n, SUM(CASE WHEN r.verdict = 'reject' THEN 1 ELSE 0 END) AS bad
             FROM events e LEFT JOIN reviews r ON r.id = e.review_id WHERE e.kind = 'skill' AND (${SHOWN_ACTORS}) GROUP BY e.title`,
          )
          .all() as { title: string; n: number; bad: number }[]
      ).map((r) => [r.title, r]),
    );
    return this.sw.skills
      .map((skill) => {
        const md = skillMarkdown(skill.dir);
        const c = counts.get(skill.name);
        return {
          name: skill.name,
          dir: path.basename(skill.dir),
          description: skillDescription(md),
          ...this.skillKind(skill),
          path: skill.dir,
          changes: c?.n ?? 0,
          rejected: c?.bad ?? 0,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async tree(): Promise<Tree> {
    const memories = new Map<string, number>();
    for (const m of this.sw.memory.live()) {
      const key = m.scope === "global" ? "global" : m.projectId!;
      memories.set(key, (memories.get(key) ?? 0) + 1);
    }
    const feed = await this.feed(1);
    const current = await this.currentVersion();
    const todo = (
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM reviews r WHERE r.mode = 'calibration' AND r.version_id = ? AND r.status = 'done'
           AND NOT EXISTS (SELECT 1 FROM review_feedback f WHERE f.review_id = r.id)`,
        )
        .get(current) as { n: number }
    ).n;
    return {
      skills: await this.skillList(),
      memories: await Promise.all(
        [...memories.entries()]
          .sort(([a], [b]) => (a === "global" ? -1 : b === "global" ? 1 : a.localeCompare(b)))
          .map(async ([key, count]) => ({ key, label: await this.memoryLabel(key), count })),
      ),
      feed_total: feed.total,
      calib_todo: todo,
    };
  }

  async skill(name: string): Promise<SkillDetail> {
    const skill = (await this.skillList()).find((s) => s.name === name) ?? null;
    const files = skill
      ? (this.db.prepare(`SELECT path, content FROM skill_files WHERE path LIKE ? ORDER BY path`).all(`${skill.path}/%`) as {
          path: string;
          content: string | null;
        }[])
      : [];
    const relFiles = files
      .map((f) => ({ path: path.relative(skill!.path, f.path), text: f.content }))
      .sort((a, b) => (a.path === "SKILL.md" ? -1 : b.path === "SKILL.md" ? 1 : a.path.localeCompare(b.path)));
    return {
      name,
      skill,
      files: relFiles,
      history: await this.mergedEvents(`kind = 'skill' AND title = ? AND (${SHOWN_ACTORS})`, null, 500, [name]),
    };
  }

  async memory(key: string): Promise<Memory> {
    const entries = this.sw.memory
      .live()
      .filter((m) => (key === "global" ? m.scope === "global" : m.projectId === key))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.importance - a.importance || a.name.localeCompare(b.name))
      .map((m) => ({ id: m.id, name: m.name, summary: m.summary, details: m.details, kind: m.kind, pinned: m.pinned }));
    const scope = key === "global" ? `json_extract(after, '$.snapshot.scope') = 'global'` : `json_extract(after, '$.snapshot.projectId') = ?`;
    return {
      key,
      label: await this.memoryLabel(key),
      entries,
      history: await this.mergedEvents(
        `kind = 'memory' AND status != 'history' AND (${SHOWN_ACTORS}) AND ${scope}`,
        null,
        500,
        key === "global" ? [] : [key],
      ),
    };
  }

  async rules(): Promise<Rules> {
    const file = await this.rulesPath();
    const rows = this.db.prepare(`SELECT verdict, rule FROM reviews WHERE mode IN ('live', 'retro') AND status = 'done'`).all() as {
      verdict: string;
      rule: string | null;
    }[];
    const byRule: Record<string, number> = {};
    for (const r of rows) if (r.verdict === "reject" && r.rule) byRule[r.rule] = (byRule[r.rule] ?? 0) + 1;
    return {
      text: existsSync(file) ? readFileSync(file, "utf8") : "",
      path: file,
      review_on: hookStatus().some((h) => h.installed),
      stats: {
        pass: rows.filter((r) => r.verdict === "pass").length,
        reject: rows.filter((r) => r.verdict === "reject").length,
        by_rule: byRule,
      },
    };
  }

  async calibration(show: string): Promise<Calibration> {
    const current = await this.currentVersion();
    const versions = (this.db.prepare(`SELECT id, ts, config_json FROM versions ORDER BY id DESC`).all() as {
      id: number;
      ts: number;
      config_json: string;
    }[])
      .map((v): Version => {
        const rows = this.db
          .prepare(
            `SELECT r.status, r.verdict, r.duration, f.verdict AS fb FROM reviews r LEFT JOIN review_feedback f ON f.review_id = r.id
             WHERE r.version_id = ? AND r.mode = 'calibration'`,
          )
          .all(v.id) as { status: string; verdict: string | null; duration: number | null; fb: string | null }[];
        const d = rows.map((r) => r.duration).filter((x): x is number => x !== null).sort((a, b) => a - b);
        const at = (q: number) => (d.length ? Math.round(d[Math.min(d.length - 1, Math.floor(d.length * q))]!) : null);
        return {
          version: v.id,
          ts: v.ts,
          config: JSON.parse(v.config_json),
          total: rows.length,
          pass: rows.filter((r) => r.verdict === "pass").length,
          reject: rows.filter((r) => r.verdict === "reject").length,
          errors: rows.filter((r) => r.status === "error").length,
          median_s: at(0.5),
          p90_s: at(0.9),
          right: rows.filter((r) => r.fb === "right").length,
          wrong: rows.filter((r) => r.fb === "wrong").length,
        };
      })
      .filter((v) => v.total > 0 || v.version === current);
    const filter =
      show === "rated"
        ? `AND EXISTS (SELECT 1 FROM review_feedback f WHERE f.review_id = r.id AND f.verdict IS NOT NULL)`
        : show === "wrong"
          ? `AND EXISTS (SELECT 1 FROM review_feedback f WHERE f.review_id = r.id AND f.verdict = 'wrong')`
          : `AND r.status = 'done' AND NOT EXISTS (SELECT 1 FROM review_feedback f WHERE f.review_id = r.id)`;
    const reviews = this.db
      .prepare(`SELECT r.* FROM reviews r WHERE r.mode = 'calibration' AND r.version_id = ? ${filter} ORDER BY r.id DESC LIMIT 200`)
      .all(current) as ReviewRow[];
    const events: Event[] = [];
    for (const review of reviews) {
      const event = this.db.prepare(`SELECT * FROM events WHERE id = ?`).get(review.event_id) as EventRow | undefined;
      if (event) events.push(await this.fromEvent(event, review));
    }
    const todo = (
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM reviews r WHERE r.mode = 'calibration' AND r.version_id = ? AND r.status = 'done'
           AND NOT EXISTS (SELECT 1 FROM review_feedback f WHERE f.review_id = r.id)`,
        )
        .get(current) as { n: number }
    ).n;
    return { events, todo, versions: versions.sort((a, b) => (a.version === current ? -1 : b.version === current ? 1 : b.version - a.version)) };
  }
}
