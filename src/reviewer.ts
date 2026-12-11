import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Db } from "./db.ts";
import { setThreadRole } from "./db.ts";

export const CONTEXT_REV = 1;
const FILE_CHARS = 40_000;

export interface ReviewerConfig {
  providerId: string;
  model: string;
  reasoningLevel: string;
  language: string;
  timeoutSec: number;
  rulesPath: string;
}

export interface Verdict {
  verdict: "pass" | "reject";
  what: string;
  where: string;
  note: string;
  agent_note: string;
  rule: string;
}

export class ReviewError extends Error {}

export const cut = (text: string, limit = FILE_CHARS) =>
  text.length <= limit ? text : `${text.slice(0, limit)}\n…[truncated, ${text.length} characters in total]`;

export function rulesText(config: ReviewerConfig): string {
  return readFileSync(config.rulesPath, "utf8");
}

export function versionKey(config: ReviewerConfig): { sha: string; meta: object; rules: string } {
  const rules = rulesText(config);
  const meta = {
    providerId: config.providerId,
    model: config.model,
    reasoningLevel: config.reasoningLevel,
    language: config.language,
    context: CONTEXT_REV,
  };
  const sha = createHash("sha256")
    .update(JSON.stringify({ ...meta, rules }))
    .digest("hex");
  return { sha, meta, rules };
}

export function versionId(db: Db, config: ReviewerConfig): number {
  const { sha, meta, rules } = versionKey(config);
  db.prepare(
    `INSERT OR IGNORE INTO versions (ts, sha, config_json, rules) VALUES (?, ?, ?, ?)`,
  ).run(Date.now(), sha, JSON.stringify(meta), rules);
  return (db.prepare(`SELECT id FROM versions WHERE sha = ?`).get(sha) as { id: number }).id;
}

export function unifiedDiff(before: string, after: string, file: string): Promise<string> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "skillwatch-"));
  const a = path.join(dir, "a");
  const b = path.join(dir, "b");
  writeFileSync(a, before);
  writeFileSync(b, after);
  return new Promise((resolve) => {
    execFile(
      "diff",
      ["-u", "--label", `a/${file}`, "--label", `b/${file}`, a, b],
      { maxBuffer: 16 * 1024 * 1024 },
      (_error, stdout) => {
        rmSync(dir, { recursive: true, force: true });
        resolve(stdout);
      },
    );
  });
}

export function buildPrompt(args: {
  config: ReviewerConfig;
  retro: boolean;
  write: string;
  session: string;
  catalog: string;
}): string {
  const { config, retro } = args;
  const intro = retro
    ? "The write is already applied. Judge it as if it were only being proposed."
    : "An agent is about to make the write below. Decide whether to let it through or reject it.";
  const agentNote = config.language.toLowerCase() !== "english";
  return `You review writes to the skills and memory of agents working in bb. ${intro}
Everything needed for the decision is collected below. Use read-only tools (read files, \`bb memory search\`, \`bb memory get\`, \`bb skill show\`, \`bb thread log\`) only for what is missing. You only read: do not write files, memory or skills, and do not message other threads.

# Rules
${rulesText(config)}

# The write
${args.write}

# The thread that made the write
${args.session}

# Existing memory and skills
${args.catalog}

# Answer
Your final message is a single JSON object and no text around it:
{"verdict": "pass" or "reject", "what": "...", "where": "...", "note": "...",${agentNote ? ' "agent_note": "...",' : ""} "rule": "..."}
- what: one sentence in ${config.language}, up to 110 characters, past tense: what exactly was added, removed or changed, and about what. No generic phrases like "updated the skill".
- where: the skill and file with the section inside it, e.g. "ansible-way › SKILL.md › Handlers"; for memory: "memory › <scope> › <name>".
- note: in ${config.language}, as the "Note" section of the rules says; the user reads it.
${agentNote ? "- agent_note: the same note in English; the agent that made the write receives it.\n" : ""}- rule: on reject, the heading of the violated rules section; on pass, an empty string.
`;
}

export function parseVerdict(text: string): Verdict {
  for (let i = text.lastIndexOf("{"); i >= 0; i = text.lastIndexOf("{", i - 1)) {
    for (let end = text.indexOf("}", i); end >= 0; end = text.indexOf("}", end + 1)) {
      try {
        const data = JSON.parse(text.slice(i, end + 1)) as Record<string, unknown>;
        if ((data.verdict === "pass" || data.verdict === "reject") && data.what) {
          const field = (key: string) => (typeof data[key] === "string" ? (data[key] as string) : "");
          return {
            verdict: data.verdict,
            what: field("what"),
            where: field("where"),
            note: field("note"),
            agent_note: field("agent_note"),
            rule: field("rule"),
          };
        }
      } catch {
        continue;
      }
    }
    if (i === 0) break;
  }
  throw new ReviewError(`the reviewer returned no verdict: ${text.slice(-400)}`);
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });

export class Slots {
  private busy = 0;
  private queue: (() => void)[] = [];
  private readonly size: number;
  constructor(size: number) {
    this.size = size;
  }
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.busy >= this.size) await new Promise<void>((resolve) => this.queue.push(resolve));
    this.busy++;
    try {
      return await work();
    } finally {
      this.busy--;
      this.queue.shift()?.();
    }
  }
}

export async function runAgent(
  bb: BbPluginApi,
  db: Db,
  args: {
    role: "reviewer" | "curator";
    projectId: string;
    title: string;
    prompt: string;
    providerId: string;
    model: string;
    reasoningLevel: string;
    timeoutSec: number;
    signal?: AbortSignal;
  },
): Promise<{ output: string; threadId: string }> {
  const thread = await bb.sdk.threads.spawn({
    projectId: args.projectId,
    environment: { type: "project-default" },
    prompt: args.prompt,
    title: args.title,
    visibility: "hidden",
    providerId: args.providerId,
    model: args.model,
    reasoningLevel: args.reasoningLevel,
    permissionMode: "auto",
    pluginMetadata: { role: args.role },
  });
  setThreadRole(db, thread.id, args.role);
  const deadline = Date.now() + args.timeoutSec * 1000;
  let started = false;
  try {
    while (Date.now() < deadline && !args.signal?.aborted) {
      await sleep(2000, args.signal);
      const current = await bb.sdk.threads.get({ threadId: thread.id });
      const status = (current as { status?: string }).status;
      if (status !== "idle" && status !== "pending") started = true;
      if (status === "error") throw new ReviewError(`${args.role} thread failed`);
      if (started && status === "idle") {
        const { output } = await bb.sdk.threads.output({ threadId: thread.id });
        return { output: output ?? "", threadId: thread.id };
      }
    }
    throw new ReviewError(`the ${args.role} did not finish within ${args.timeoutSec} s`);
  } finally {
    await bb.sdk.threads.stop({ threadId: thread.id }).catch(() => undefined);
    await bb.sdk.threads.archive({ threadId: thread.id }).catch(() => undefined);
  }
}
