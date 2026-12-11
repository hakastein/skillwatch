import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Db } from "./db.ts";

const MAX_CONTENT = 512 * 1024;
const SKIP_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv", "dist"]);
export const INSTRUCTIONS = "@instructions";

export interface SkillDir {
  name: string;
  dir: string;
  publisher: boolean;
}

export interface FileState {
  path: string;
  skill: string;
  hash: string;
  content: string | null;
}

export interface Change {
  path: string;
  skill: string;
  file: string;
  action: "create" | "update" | "delete";
  before: string | null;
  after: string | null;
  hash: string;
}

export const expandHome = (value: string) =>
  value.replace(/^~(?=\/|$)/, os.homedir());

function real(value: string): string | null {
  try {
    return realpathSync(value);
  } catch {
    return null;
  }
}

export function listSkills(roots: string[], publisherRoots: string[]): SkillDir[] {
  const out = new Map<string, SkillDir>();
  const scan = (root: string, publisher: boolean) => {
    const dir = real(expandHome(root));
    if (dir === null) return;
    for (const entry of readdirSync(dir)) {
      if (entry.startsWith(".")) continue;
      const skillDir = real(path.join(dir, entry));
      if (skillDir === null || !statSync(skillDir).isDirectory()) continue;
      if (!out.has(skillDir)) out.set(skillDir, { name: entry, dir: skillDir, publisher });
    }
  };
  for (const root of publisherRoots) scan(root, true);
  for (const root of roots) scan(root, false);
  return [...out.values()];
}

export function guardRoots(
  roots: string[],
  publisherRoots: string[],
  skills: SkillDir[],
): { skills: string[]; publisher: string[] } {
  const resolve = (list: string[]) =>
    list.flatMap((root) => {
      const expanded = path.resolve(expandHome(root));
      const r = real(expanded);
      return r === null || r === expanded ? [expanded] : [expanded, r];
    });
  const publisher = [
    ...resolve(publisherRoots),
    ...skills.filter((s) => s.publisher).map((s) => s.dir),
  ];
  return {
    skills: [...resolve(roots), ...skills.filter((s) => !s.publisher).map((s) => s.dir)],
    publisher,
  };
}

function readState(file: string, skill: string): FileState | null {
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  const buffer = readFileSync(file);
  const hash = createHash("sha256").update(buffer).digest("hex");
  const text =
    buffer.length <= MAX_CONTENT && !buffer.includes(0) ? buffer.toString("utf8") : null;
  return { path: file, skill, hash, content: text };
}

function walk(dir: string, skill: string, out: FileState[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, skill, out);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      const state = readState(full, skill);
      if (state) out.push(state);
    }
  }
}

export function scanFiles(skills: SkillDir[], instructionFiles: string[]): FileState[] {
  const out: FileState[] = [];
  for (const skill of skills) walk(skill.dir, skill.name, out);
  for (const file of instructionFiles) {
    const state = existsSync(file) ? readState(file, INSTRUCTIONS) : null;
    if (state) out.push(state);
  }
  return out;
}

export function relativeFile(skills: SkillDir[], file: string): string {
  const skill = skills.find((s) => file.startsWith(s.dir + "/"));
  return skill ? path.relative(skill.dir, file) : path.basename(file);
}

export function diffSnapshot(db: Db, files: FileState[], skills: SkillDir[]): Change[] {
  const stored = new Map(
    (db.prepare(`SELECT path, skill, hash, content FROM skill_files`).all() as FileState[]).map(
      (row) => [row.path, row],
    ),
  );
  const changes: Change[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    seen.add(file.path);
    const old = stored.get(file.path);
    if (old?.hash === file.hash) continue;
    changes.push({
      path: file.path,
      skill: file.skill,
      file: relativeFile(skills, file.path),
      action: old ? "update" : "create",
      before: old?.content ?? null,
      after: file.content,
      hash: file.hash,
    });
  }
  for (const old of stored.values())
    if (!seen.has(old.path))
      changes.push({
        path: old.path,
        skill: old.skill,
        file: relativeFile(skills, old.path),
        action: "delete",
        before: old.content,
        after: null,
        hash: "deleted",
      });
  const upsert = db.prepare(
    `INSERT OR REPLACE INTO skill_files (path, skill, hash, content) VALUES (?, ?, ?, ?)`,
  );
  const remove = db.prepare(`DELETE FROM skill_files WHERE path = ?`);
  db.transaction(() => {
    for (const change of changes) {
      if (change.action === "delete") remove.run(change.path);
      else upsert.run(change.path, change.skill, change.hash, change.after);
    }
  })();
  return changes;
}

export function dirtyInGit(files: string[]): Promise<Set<string> | null> {
  if (files.length === 0) return Promise.resolve(new Set());
  const dir = path.dirname(files[0]!);
  return new Promise((resolve) => {
    execFile("git", ["-C", dir, "rev-parse", "--show-toplevel"], (error, stdout) => {
      if (error) return resolve(null);
      const top = stdout.trim();
      execFile(
        "git",
        ["-C", top, "status", "--porcelain", "-z", "--untracked-files=all", "--", ...files],
        { maxBuffer: 16 * 1024 * 1024 },
        (statusError, out) => {
          if (statusError) return resolve(null);
          const dirty = new Set<string>();
          for (const entry of out.split("\0"))
            if (entry.length > 3) dirty.add(path.join(top, entry.slice(3)));
          resolve(dirty);
        },
      );
    });
  });
}

export function skillMarkdown(dir: string): string | null {
  const file = path.join(dir, "SKILL.md");
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

export function skillDescription(markdown: string | null): string {
  const match = markdown?.match(/^---\n([\s\S]*?)\n---/);
  const description = match?.[1]?.match(/^description:\s*(.*)$/m)?.[1] ?? "";
  return description.replace(/^["']|["']$/g, "").trim();
}
