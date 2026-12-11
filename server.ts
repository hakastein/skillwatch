import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { runCurator } from "./src/curator.ts";
import { type EventRow, type ReviewRow, openDb } from "./src/db.ts";
import { install, installGuardScript, status as hookStatus } from "./src/hooks.ts";
import { versionId } from "./src/reviewer.ts";
import { type Config, Skillwatch } from "./src/service.ts";
import { expandHome } from "./src/skills.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.basename(here) === "dist" ? path.dirname(here) : here;

const reviewSchema = z.object({
  id: z.number(),
  mode: z.string(),
  status: z.string(),
  verdict: z.string().nullable(),
  what: z.string().nullable(),
  where: z.string().nullable(),
  note: z.string().nullable(),
  agentNote: z.string().nullable(),
  rule: z.string().nullable(),
  error: z.string().nullable(),
  duration: z.number().nullable(),
  versionId: z.number().nullable(),
  reviewerThreadId: z.string().nullable(),
  feedback: z.object({ verdict: z.string(), comment: z.string() }).nullable(),
});

const itemSchema = z.object({
  key: z.string(),
  id: z.number(),
  ts: z.number(),
  kind: z.string(),
  action: z.string(),
  actor: z.string(),
  title: z.string(),
  file: z.string().nullable(),
  target: z.string(),
  threadId: z.string().nullable(),
  threadTitle: z.string().nullable(),
  status: z.string(),
  statusNote: z.string().nullable(),
  review: reviewSchema.nullable(),
  label: z.object({ verdict: z.string(), comment: z.string() }).nullable(),
});
export type FeedItem = z.infer<typeof itemSchema>;
export type Review = z.infer<typeof reviewSchema>;

const filterSchema = z.enum(["all", "reviewed", "rejected", "memory", "skill", "notes"]);
export type FeedFilter = z.infer<typeof filterSchema>;

export const rpcContract = defineRpcContract({
  feed: {
    input: z.object({ beforeTs: z.number().optional(), limit: z.number().int().min(1).max(200).optional(), filter: filterSchema.optional() }),
    output: z.object({ items: z.array(itemSchema), nextBeforeTs: z.number().nullable() }),
  },
  item: {
    input: z.object({ key: z.string() }),
    output: z.object({
      item: itemSchema,
      before: z.string().nullable(),
      after: z.string().nullable(),
      input: z.string().nullable(),
      language: z.string(),
    }),
  },
  history: {
    input: z.object({ kind: z.enum(["memory", "skill"]), target: z.string() }),
    output: z.object({ items: z.array(itemSchema), current: z.array(z.object({ file: z.string(), content: z.string().nullable() })) }),
  },
  tree: {
    input: z.null(),
    output: z.object({
      skills: z.array(z.object({ name: z.string(), dir: z.string(), publisher: z.boolean(), events: z.number() })),
      memories: z.array(z.object({ id: z.string(), name: z.string(), scope: z.string(), events: z.number() })),
    }),
  },
  rules: {
    input: z.null(),
    output: z.object({ path: z.string(), text: z.string() }),
  },
  calibration: {
    input: z.null(),
    output: z.object({
      queue: z.number(),
      versions: z.array(
        z.object({
          id: z.number(),
          ts: z.number(),
          config: z.string(),
          current: z.boolean(),
          decisions: z.number(),
          pass: z.number(),
          reject: z.number(),
          errors: z.number(),
          medianSec: z.number().nullable(),
          right: z.number(),
          wrong: z.number(),
        }),
      ),
      decisions: z.array(itemSchema),
    }),
  },
  label: {
    input: z.object({ eventId: z.number(), verdict: z.enum(["ok", "bad"]).nullable(), comment: z.string().max(2000) }),
    output: z.object({ ok: z.literal(true) }),
  },
  feedback: {
    input: z.object({ reviewId: z.number(), verdict: z.enum(["right", "wrong"]).nullable(), comment: z.string().max(2000) }),
    output: z.object({ ok: z.literal(true) }),
  },
  badge: { input: z.null(), output: z.object({ count: z.number() }) },
  seen: { input: z.null(), output: z.object({ ok: z.literal(true) }) },
});

const lines = (value: string) =>
  value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    reviewerProvider: { type: "string", label: "Reviewer provider", default: "claude-code" },
    reviewerModel: { type: "string", label: "Reviewer model", default: "claude-sonnet-5-5" },
    reviewerReasoning: { type: "string", label: "Reviewer reasoning level", default: "high" },
    reviewTimeoutSec: {
      type: "number",
      label: "Review timeout, seconds",
      experimental_schema: z.number().int().min(30).max(280),
      default: 240,
    },
    language: { type: "string", label: "Language of notes in the feed", default: "Russian" },
    rulesPath: { type: "string", label: "Rules file (empty: the plugin's rules.md)", default: "" },
    skillRoots: {
      type: "string",
      label: "Skill directories, one per line",
      experimental_multiline: true,
      default: "~/.bb/skills\n~/work/macrocrm/skills",
    },
    publisherRoots: {
      type: "string",
      label: "Publisher skill directories, one per line",
      experimental_multiline: true,
      default: "~/.agents/skills",
    },
    instructionFiles: {
      type: "string",
      label: "Instruction files shown in the feed, one per line",
      experimental_multiline: true,
      default: "~/.bb/AGENTS.md\n~/.claude/CLAUDE.md\n~/.codex/AGENTS.md\n~/.gemini/GEMINI.md",
    },
    project: { type: "project", label: "Project for reviewer and curator threads (empty: Personal)" },
    curatorEnabled: { type: "boolean", label: "Run the daily curator", default: true },
    curatorModel: { type: "string", label: "Curator model", default: "claude-opus-5-5" },
    curatorReasoning: { type: "string", label: "Curator reasoning level", default: "high" },
  });

  const db = openDb(bb);
  let personalProject: string | null = null;
  const projectId = async () => {
    const chosen = (await settings.get()).project;
    if (typeof chosen === "string" && chosen) return chosen;
    if (personalProject === null) {
      const projects = (await bb.sdk.projects.list({ includePersonal: true })) as { id: string; kind?: string }[];
      personalProject = (projects.find((p) => p.kind === "personal") ?? projects.find((p) => p.id === "proj_personal"))?.id ?? "proj_personal";
    }
    return personalProject;
  };
  const rulesPath = async () => {
    const custom = (await settings.get()).rulesPath.trim();
    return custom ? expandHome(custom) : path.join(PLUGIN_DIR, "rules.md");
  };
  const config = async (): Promise<Config> => {
    const s = await settings.get();
    return {
      providerId: s.reviewerProvider,
      model: s.reviewerModel,
      reasoningLevel: s.reviewerReasoning,
      language: s.language,
      timeoutSec: s.reviewTimeoutSec,
      rulesPath: await rulesPath(),
      skillRoots: lines(s.skillRoots),
      publisherRoots: lines(s.publisherRoots),
      instructionFiles: lines(s.instructionFiles).map(expandHome),
      reviewProjectId: await projectId(),
    };
  };

  let pending: ReturnType<typeof setTimeout> | null = null;
  const changed = () => {
    if (pending) return;
    pending = setTimeout(() => {
      pending = null;
      bb.realtime.publish("changed", {});
    }, 500);
  };
  bb.onDispose(() => {
    if (pending) clearTimeout(pending);
  });

  const sw = new Skillwatch(bb, db, config, changed);
  bb.onDispose(() => sw.memory.close());
  const pluginData = path.join(bb.server.experimental_dataDir, "plugins", bb.pluginId);
  const guardPath = installGuardScript(PLUGIN_DIR, pluginData);

  bb.http.route("POST", "/hook", async (c) => {
    const body = (await c.req.json()) as { provider?: string; threadId?: string | null; payload?: unknown };
    if (body.provider !== "claude" && body.provider !== "codex" && body.provider !== "agy")
      return c.json({ decision: "allow", message: "" });
    return c.json(await sw.hook(body.provider, body.threadId ?? null, body.payload));
  });

  const feedbackOf = (reviewId: number) =>
    (db.prepare(`SELECT verdict, comment FROM review_feedback WHERE review_id = ?`).get(reviewId) as
      | { verdict: string; comment: string }
      | undefined) ?? null;
  const toReview = (row: ReviewRow | undefined) =>
    row
      ? {
          id: row.id,
          mode: row.mode,
          status: row.status,
          verdict: row.verdict,
          what: row.what,
          where: row.where_,
          note: row.note,
          agentNote: row.agent_note,
          rule: row.rule,
          error: row.error,
          duration: row.duration,
          versionId: row.version_id,
          reviewerThreadId: row.reviewer_thread_id,
          feedback: feedbackOf(row.id),
        }
      : null;
  const reviewById = (id: number | null) =>
    id === null ? undefined : (db.prepare(`SELECT * FROM reviews WHERE id = ?`).get(id) as ReviewRow | undefined);
  const eventItem = (event: EventRow, review?: ReviewRow): FeedItem => ({
    key: `e:${event.id}`,
    id: event.id,
    ts: event.ts,
    kind: event.kind,
    action: event.action,
    actor: event.actor,
    title: event.title,
    file: event.file,
    target: event.target,
    threadId: event.thread_id,
    threadTitle: null,
    status: event.status,
    statusNote: event.status_note,
    review: toReview(review ?? reviewById(event.review_id)),
    label:
      (db.prepare(`SELECT verdict, comment FROM labels WHERE event_id = ?`).get(event.id) as
        | { verdict: string; comment: string }
        | undefined) ?? null,
  });
  const blockedItem = (review: ReviewRow): FeedItem => {
    const paths = JSON.parse(review.skill_paths) as string[];
    const memory = (JSON.parse(review.memory_ids) as string[])[0];
    return {
      key: `r:${review.id}`,
      id: review.id,
      ts: review.ts,
      kind: paths.length > 0 ? "skill" : "memory",
      action: "blocked",
      actor: review.thread_id && sw.db.prepare(`SELECT role FROM agent_threads WHERE thread_id = ?`).get(review.thread_id) ? "curator" : "agent",
      title: paths.length > 0 ? (sw.skillFor(paths[0]!)?.name ?? path.basename(path.dirname(paths[0]!))) : (memory?.replace(/^name:/, "") ?? "memory"),
      file: paths.length > 0 ? path.basename(paths[0]!) : null,
      target: paths[0] ?? memory ?? "",
      threadId: review.thread_id,
      threadTitle: null,
      status: "blocked",
      statusNote: null,
      review: toReview(review),
      label: null,
    };
  };

  const titles = new Map<string, string | null>();
  const withTitles = async (items: FeedItem[]) => {
    await Promise.all(
      [...new Set(items.map((i) => i.threadId).filter((id): id is string => id !== null && !titles.has(id)))].map(async (threadId) => {
        try {
          titles.set(threadId, ((await bb.sdk.threads.get({ threadId })) as { title?: string | null }).title ?? null);
        } catch {
          titles.set(threadId, null);
        }
      }),
    );
    return items.map((item) => ({ ...item, threadTitle: item.threadId ? (titles.get(item.threadId) ?? null) : null }));
  };

  const FILTERS: Record<FeedFilter, string> = {
    all: `status != 'history'`,
    reviewed: `review_id IS NOT NULL AND status != 'history'`,
    rejected: `status IN ('reverted', 'rejected')`,
    memory: `kind = 'memory' AND status != 'history'`,
    skill: `kind IN ('skill', 'instructions')`,
    notes: `kind = 'note'`,
  };

  bb.rpc.register(rpcContract, {
    feed: async ({ beforeTs, limit = 50, filter = "all" }) => {
      const before = beforeTs ?? Number.MAX_SAFE_INTEGER;
      const events = db
        .prepare(`SELECT * FROM events WHERE ts < ? AND ${FILTERS[filter]} ORDER BY ts DESC, id DESC LIMIT ?`)
        .all(before, limit) as EventRow[];
      const blocked =
        filter === "all" || filter === "rejected" || filter === "memory" || filter === "skill" || filter === "reviewed"
          ? (db
              .prepare(
                `SELECT * FROM reviews WHERE mode = 'live' AND verdict = 'reject' AND ts < ? ORDER BY ts DESC LIMIT ?`,
              )
              .all(before, limit) as ReviewRow[])
          : [];
      const items = [...events.map((e) => eventItem(e)), ...blocked.map(blockedItem)]
        .filter((item) => filter !== "memory" || item.kind === "memory")
        .filter((item) => filter !== "skill" || item.kind !== "memory")
        .sort((a, b) => b.ts - a.ts)
        .slice(0, limit);
      return { items: await withTitles(items), nextBeforeTs: items.length === limit ? items[items.length - 1]!.ts : null };
    },
    item: async ({ key }) => {
      const [type, raw] = key.split(":");
      const id = Number(raw);
      const language = (await settings.get()).language;
      if (type === "r") {
        const review = reviewById(id);
        if (!review) throw new Error(`no review ${key}`);
        return { item: (await withTitles([blockedItem(review)]))[0]!, before: null, after: null, input: review.input_json, language };
      }
      const event = db.prepare(`SELECT * FROM events WHERE id = ?`).get(id) as EventRow | undefined;
      if (!event) throw new Error(`no event ${key}`);
      const review = reviewById(event.review_id);
      return {
        item: (await withTitles([eventItem(event, review)]))[0]!,
        before: event.before,
        after: event.after,
        input: review?.mode === "live" ? review.input_json : null,
        language,
      };
    },
    history: async ({ kind, target }) => {
      if (kind === "memory") {
        const events = db
          .prepare(`SELECT * FROM events WHERE kind = 'memory' AND target = ? ORDER BY ts DESC`)
          .all(target) as EventRow[];
        const current = sw.memory.current(target);
        return {
          items: await withTitles(events.map((e) => eventItem(e))),
          current: current ? [{ file: current.name, content: JSON.stringify(current, null, 2) }] : [],
        };
      }
      const events = db
        .prepare(`SELECT * FROM events WHERE kind IN ('skill', 'instructions') AND title = ? ORDER BY ts DESC`)
        .all(target) as EventRow[];
      const files = db
        .prepare(`SELECT path, content FROM skill_files WHERE skill = ? ORDER BY path`)
        .all(target) as { path: string; content: string | null }[];
      const skill = files[0] ? sw.skillFor(files[0].path) : undefined;
      return {
        items: await withTitles(events.map((e) => eventItem(e))),
        current: files.map((f) => ({ file: skill ? path.relative(skill.dir, f.path) : f.path, content: f.content })),
      };
    },
    tree: async () => {
      await sw.refreshRoots();
      const skillCounts = new Map(
        (db.prepare(`SELECT title, COUNT(*) AS n FROM events WHERE kind = 'skill' GROUP BY title`).all() as { title: string; n: number }[]).map((r) => [r.title, r.n]),
      );
      const memoryCounts = new Map(
        (db.prepare(`SELECT target, COUNT(*) AS n FROM events WHERE kind = 'memory' GROUP BY target`).all() as { target: string; n: number }[]).map((r) => [r.target, r.n]),
      );
      const s = await config();
      const { listSkills } = await import("./src/skills.js");
      return {
        skills: listSkills(s.skillRoots, s.publisherRoots)
          .map((skill) => ({ name: skill.name, dir: skill.dir, publisher: skill.publisher, events: skillCounts.get(skill.name) ?? 0 }))
          .sort((a, b) => a.name.localeCompare(b.name)),
        memories: sw.memory.live().map((m) => ({ id: m.id, name: m.name, scope: m.scope, events: memoryCounts.get(m.id) ?? 0 })),
      };
    },
    rules: async () => {
      const file = await rulesPath();
      return { path: file, text: existsSync(file) ? readFileSync(file, "utf8") : "" };
    },
    calibration: async () => {
      const current = versionId(db, await config());
      const versions = db.prepare(`SELECT * FROM versions ORDER BY id DESC`).all() as {
        id: number;
        ts: number;
        config_json: string;
      }[];
      const stats = versions
        .map((v) => {
          const rows = db
            .prepare(
              `SELECT r.status, r.verdict, r.duration, f.verdict AS fb FROM reviews r
               LEFT JOIN review_feedback f ON f.review_id = r.id
               WHERE r.version_id = ? AND r.mode = 'calibration'`,
            )
            .all(v.id) as { status: string; verdict: string | null; duration: number | null; fb: string | null }[];
          const durations = rows.map((r) => r.duration).filter((d): d is number => d !== null).sort((a, b) => a - b);
          return {
            id: v.id,
            ts: v.ts,
            config: v.config_json,
            current: v.id === current,
            decisions: rows.length,
            pass: rows.filter((r) => r.verdict === "pass").length,
            reject: rows.filter((r) => r.verdict === "reject").length,
            errors: rows.filter((r) => r.status === "error").length,
            medianSec: durations.length > 0 ? durations[Math.floor(durations.length / 2)]! : null,
            right: rows.filter((r) => r.fb === "right").length,
            wrong: rows.filter((r) => r.fb === "wrong").length,
          };
        })
        .filter((v) => v.decisions > 0 || v.current);
      const decisions = (
        db
          .prepare(
            `SELECT r.* FROM reviews r WHERE r.mode = 'calibration' AND r.version_id = ? ORDER BY r.id DESC LIMIT 200`,
          )
          .all(current) as ReviewRow[]
      )
        .map((review) => {
          const event = db.prepare(`SELECT * FROM events WHERE id = ?`).get(review.event_id) as EventRow | undefined;
          return event ? eventItem(event, review) : null;
        })
        .filter((item): item is FeedItem => item !== null);
      const queue = (db.prepare(`SELECT COUNT(*) AS n FROM calibration_queue`).get() as { n: number }).n;
      return { queue, versions: stats, decisions: await withTitles(decisions) };
    },
    label: ({ eventId, verdict, comment }) => {
      if (verdict === null) db.prepare(`DELETE FROM labels WHERE event_id = ?`).run(eventId);
      else
        db.prepare(`INSERT OR REPLACE INTO labels (event_id, verdict, comment, ts) VALUES (?, ?, ?, ?)`).run(
          eventId,
          verdict,
          comment,
          Date.now(),
        );
      changed();
      return { ok: true as const };
    },
    feedback: ({ reviewId, verdict, comment }) => {
      if (verdict === null) db.prepare(`DELETE FROM review_feedback WHERE review_id = ?`).run(reviewId);
      else
        db.prepare(
          `INSERT OR REPLACE INTO review_feedback (review_id, verdict, comment, ts) VALUES (?, ?, ?, ?)`,
        ).run(reviewId, verdict, comment, Date.now());
      changed();
      return { ok: true as const };
    },
    badge: async () => {
      const seen = (await bb.storage.kv.get<number>("lastSeenTs")) ?? 0;
      const events = db
        .prepare(`SELECT COUNT(*) AS n FROM events WHERE ts > ? AND status NOT IN ('history', 'skipped')`)
        .get(seen) as { n: number };
      const blocked = db
        .prepare(`SELECT COUNT(*) AS n FROM reviews WHERE mode = 'live' AND verdict = 'reject' AND ts > ?`)
        .get(seen) as { n: number };
      return { count: events.n + blocked.n };
    },
    seen: async () => {
      await bb.storage.kv.set("lastSeenTs", Date.now());
      changed();
      return { ok: true as const };
    },
  });

  const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
  const loop = (name: string, everyMs: number, work: (signal: AbortSignal) => Promise<boolean | void>) =>
    bb.background.service(name, {
      async start(signal) {
        while (!signal.aborted) {
          let busy: boolean | void = false;
          try {
            busy = await work(signal);
          } catch (error) {
            bb.log.warn(`${name}: ${error instanceof Error ? error.message : error}`);
          }
          if (!busy) await sleep(everyMs, signal);
        }
      },
    });
  loop("memory-poll", 15_000, () => sw.pollMemory());
  loop("skill-poll", 60_000, () => sw.pollSkills());
  loop("retro-review", 30_000, () => sw.retroOne());

  let curatorRunning = false;
  const curate = async (backlog?: string[]) => {
    if (curatorRunning) return "the curator is already running";
    curatorRunning = true;
    try {
      const s = await settings.get();
      return await runCurator(
        sw,
        {
          projectId: await projectId(),
          providerId: "claude-code",
          model: s.curatorModel,
          reasoningLevel: s.curatorReasoning,
          timeoutSec: 3 * 3600,
        },
        { backlog, rulesPath: await rulesPath() },
      );
    } finally {
      curatorRunning = false;
    }
  };
  bb.background.schedule("curator", "0 7 * * *", async () => {
    if ((await settings.get()).curatorEnabled) await curate();
  });

  let calibrating = false;
  const calibrate = async (override: Partial<Config>) => {
    if (calibrating) return;
    calibrating = true;
    try {
      const base = { ...(await config()), ...override };
      const vid = versionId(db, base);
      const ids = (
        db
          .prepare(
            `SELECT q.event_id FROM calibration_queue q WHERE NOT EXISTS (
               SELECT 1 FROM reviews r WHERE r.event_id = q.event_id AND r.mode = 'calibration' AND r.version_id = ? AND r.status = 'done')`,
          )
          .all(vid) as { event_id: number }[]
      ).map((r) => r.event_id);
      await Promise.all(ids.map((id) => sw.calibrate(id, base)));
    } finally {
      calibrating = false;
    }
  };

  const USAGE = [
    "Usage:",
    "  bb skillwatch status",
    "  bb skillwatch hooks status|install|uninstall",
    '  bb skillwatch note --title "<repo or skill: lesson>" --body "<file and ready text>"',
    "  bb skillwatch curate [--backlog <thread-id,...>]",
    "  bb skillwatch calibrate queue [--size <n>]",
    "  bb skillwatch calibrate run [--model <id>] [--provider <id>] [--reasoning <level>]",
  ].join("\n");
  const option = (argv: string[], name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  bb.cli.register({
    name: "skillwatch",
    summary: "Skill and memory review: hooks, curator notes, calibration",
    commands: [
      { name: "status", summary: "Feed and hook status", usage: "bb skillwatch status" },
      { name: "hooks", summary: "Install or remove the review hooks in Claude Code, Codex and Antigravity", usage: "bb skillwatch hooks status|install|uninstall" },
      {
        name: "note",
        summary: "Add a lesson that belongs in a repository or a shared skill to the feed",
        usage: 'bb skillwatch note --title "<repo or skill: lesson>" --body "<file and ready text>"',
      },
      { name: "curate", summary: "Run the curator now, in the background", usage: "bb skillwatch curate [--backlog <thread-id,...>]" },
      { name: "calibrate", summary: "Queue real writes and rerun the reviewer over them", usage: "bb skillwatch calibrate queue [--size <n>] | run [--model <id>]" },
    ],
    async run(argv, ctx) {
      const [command, sub] = argv;
      switch (command) {
        case "status": {
          const counts = db.prepare(`SELECT status, COUNT(*) AS n FROM events GROUP BY status`).all() as { status: string; n: number }[];
          const hooks = hookStatus().map((h) => `${h.provider}: ${h.installed ? "installed" : "not installed"} (${h.file})`);
          return { exitCode: 0, stdout: [...hooks, ...counts.map((c) => `${c.status}: ${c.n}`)].join("\n") };
        }
        case "hooks": {
          if (sub === "status" || sub === undefined)
            return { exitCode: 0, stdout: hookStatus().map((h) => `${h.provider}: ${h.installed ? "installed" : "not installed"} (${h.file})`).join("\n") };
          if (sub === "install" || sub === "uninstall")
            return { exitCode: 0, stdout: (await install(sub === "install" ? guardPath : null)).join("\n") };
          break;
        }
        case "note": {
          const title = option(argv, "title");
          const body = option(argv, "body");
          if (!title || !body) break;
          const id = await sw.note(ctx.threadId ?? null, title, body);
          return { exitCode: 0, stdout: `note ${id} added to the skillwatch feed` };
        }
        case "curate": {
          const backlog = option(argv, "backlog")?.split(",").map((s) => s.trim()).filter(Boolean);
          void curate(backlog).catch((error) => bb.log.error(`curator: ${error}`));
          return { exitCode: 0, stdout: "curator started; its result appears in the skillwatch feed" };
        }
        case "calibrate": {
          if (sub === "queue") {
            const size = Number(option(argv, "size") ?? 40);
            const rows = db
              .prepare(
                `SELECT id FROM events WHERE kind IN ('memory', 'skill') AND actor IN ('agent', 'curator', 'unknown')
                 AND id NOT IN (SELECT event_id FROM calibration_queue) ORDER BY abs(random()) LIMIT ?`,
              )
              .all(size) as { id: number }[];
            const add = db.prepare(`INSERT OR IGNORE INTO calibration_queue (event_id, added) VALUES (?, ?)`);
            for (const row of rows) add.run(row.id, Date.now());
            return { exitCode: 0, stdout: `queued ${rows.length} writes` };
          }
          if (sub === "run") {
            const override: Partial<Config> = {};
            const model = option(argv, "model");
            const provider = option(argv, "provider");
            const reasoning = option(argv, "reasoning");
            if (model) override.model = model;
            if (provider) override.providerId = provider;
            if (reasoning) override.reasoningLevel = reasoning;
            void calibrate(override).catch((error) => bb.log.error(`calibrate: ${error}`));
            return { exitCode: 0, stdout: "calibration started; results appear on the Calibration page" };
          }
          break;
        }
        case undefined:
        case "help":
        case "--help":
          return { exitCode: 0, stdout: USAGE };
      }
      return { exitCode: 1, stderr: USAGE };
    },
  });
}
