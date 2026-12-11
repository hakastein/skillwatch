import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { runCurator } from "./src/curator.ts";
import { openDb } from "./src/db.ts";
import type { Calibration, Draft, Feed, FileDiff, Memory, Rules, SkillDetail, Tree } from "./src/api-types.ts";
import { Views } from "./src/views.ts";
import { install, installGuardScript, status as hookStatus } from "./src/hooks.ts";
import { versionId } from "./src/reviewer.ts";
import { type Config, Skillwatch } from "./src/service.ts";
import { expandHome } from "./src/skills.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.basename(here) === "dist" ? path.dirname(here) : here;

const out = <T,>() => z.custom<T>();

export const rpcContract = defineRpcContract({
  tree: { input: z.null(), output: out<Tree>() },
  feed: { input: z.object({ limit: z.number().int().min(1).max(2000) }), output: out<Feed>() },
  change: { input: z.object({ key: z.string() }), output: out<FileDiff[]>() },
  skill: { input: z.object({ name: z.string() }), output: out<SkillDetail>() },
  memory: { input: z.object({ key: z.string() }), output: out<Memory>() },
  rules: { input: z.null(), output: out<Rules>() },
  calibration: { input: z.object({ show: z.string() }), output: out<Calibration>() },
  feedback: {
    input: z.object({ reviewId: z.number(), verdict: z.enum(["right", "wrong"]).nullable(), comment: z.string().max(4000).nullable() }),
    output: z.object({ ok: z.literal(true) }),
  },
  drafts: { input: z.null(), output: out<Draft[]>() },
  startThread: { input: z.object({ prompt: z.string().min(1).max(500_000) }), output: z.object({ threadId: z.string() }) },
  draftAdd: {
    input: z.object({
      key: z.string(),
      title: z.string().max(1000),
      header: z.string().max(20_000),
      file: z.string().max(2000),
      range: z.string().max(200),
      anchor: z.string().max(200),
      lines: z.string().max(100_000).nullable(),
      comment: z.string().max(20_000),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  draftRemove: { input: z.object({ id: z.string() }), output: z.object({ ok: z.literal(true) }) },
  draftClear: { input: z.null(), output: z.object({ ok: z.literal(true) }) },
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

  const views = new Views(sw, rulesPath, async () => versionId(db, await config()));
  bb.rpc.register(rpcContract, {
    tree: () => views.tree(),
    feed: ({ limit }) => views.feed(limit),
    change: ({ key }) => views.change(key),
    skill: ({ name }) => views.skill(name),
    memory: ({ key }) => views.memory(key),
    rules: () => views.rules(),
    calibration: ({ show }) => views.calibration(show),
    feedback: ({ reviewId, verdict, comment }) => {
      if (verdict === null && !comment) db.prepare(`DELETE FROM review_feedback WHERE review_id = ?`).run(reviewId);
      else
        db.prepare(`INSERT OR REPLACE INTO review_feedback (review_id, verdict, comment, ts) VALUES (?, ?, ?, ?)`).run(
          reviewId,
          verdict ?? "",
          comment ?? "",
          Date.now(),
        );
      changed();
      return { ok: true as const };
    },
    drafts: async () => (await bb.storage.kv.get<Draft[]>("drafts")) ?? [],
    startThread: async ({ prompt }) => {
      const thread = await bb.sdk.threads.spawn({
        projectId: await projectId(),
        environment: { type: "project-default" },
        prompt,
      });
      return { threadId: thread.id };
    },
    draftAdd: async (draft) => {
      const drafts = (await bb.storage.kv.get<Draft[]>("drafts")) ?? [];
      drafts.push({ ...draft, id: randomUUID(), ts: Date.now() });
      await bb.storage.kv.set("drafts", drafts);
      bb.realtime.publish("drafts", {});
      return { ok: true as const };
    },
    draftRemove: async ({ id }) => {
      const drafts = (await bb.storage.kv.get<Draft[]>("drafts")) ?? [];
      await bb.storage.kv.set("drafts", drafts.filter((d) => d.id !== id));
      bb.realtime.publish("drafts", {});
      return { ok: true as const };
    },
    draftClear: async () => {
      await bb.storage.kv.set("drafts", []);
      bb.realtime.publish("drafts", {});
      return { ok: true as const };
    },
    badge: async () => {
      const seen = (await bb.storage.kv.get<number>("lastSeenTs")) ?? 0;
      const events = db
        .prepare(
          `SELECT COUNT(*) AS n FROM events WHERE ts > ? AND status != 'history' AND (actor IN ('agent', 'curator', 'unknown') OR kind IN ('instructions', 'note'))`,
        )
        .get(seen) as { n: number };
      const orphans = db
        .prepare(`SELECT COUNT(*) AS n FROM reviews WHERE mode = 'live' AND event_id IS NULL AND ts > ?`)
        .get(seen) as { n: number };
      return { count: events.n + orphans.n };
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
  sw.requeueInterrupted();
  loop("retro-review", 30_000, (signal) => sw.retroOne(signal));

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
