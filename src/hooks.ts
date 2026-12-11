import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const GUARD_MARK = "skillwatch-guard";
const TIMEOUT_SEC = 300;

interface Target {
  provider: "claude" | "codex" | "agy";
  file: string;
}

const home = os.homedir();
const codexHome = process.env.CODEX_HOME ?? path.join(home, ".codex");
export const TARGETS: Target[] = [
  { provider: "claude", file: path.join(home, ".claude", "settings.json") },
  { provider: "codex", file: path.join(codexHome, "hooks.json") },
  { provider: "agy", file: path.join(home, ".gemini", "config", "hooks.json") },
];

const command = (guard: string, provider: string) =>
  `"${process.execPath}" "${guard}" ${provider} # ${GUARD_MARK}`;

export function installGuardScript(pluginDir: string, dataDir: string): string {
  mkdirSync(dataDir, { recursive: true });
  const target = path.join(dataDir, "guard.mjs");
  copyFileSync(path.join(pluginDir, "hook", "guard.mjs"), target);
  return target;
}

function readJson(file: string): Record<string, unknown> {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>) : {};
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  if (existsSync(file)) copyFileSync(file, `${file}.skillwatch-backup`);
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

type Group = { matcher?: string; hooks?: { command?: string }[] };
const ours = (group: Group) => (group.hooks ?? []).some((h) => h.command?.includes(GUARD_MARK));

function withGroup(groups: unknown, group: Group | null): Group[] {
  const kept = (Array.isArray(groups) ? (groups as Group[]) : []).filter((g) => !ours(g));
  return group ? [group, ...kept] : kept;
}

export function status(): { provider: string; file: string; installed: boolean }[] {
  return TARGETS.map(({ provider, file }) => {
    const json = readJson(file);
    const events = provider === "agy" ? (json.skillwatch as Record<string, unknown> | undefined) : (json.hooks as Record<string, unknown> | undefined);
    const groups = (events?.PreToolUse ?? []) as Group[];
    return { provider, file, installed: Array.isArray(groups) && groups.some(ours) };
  });
}

export async function install(guard: string | null): Promise<string[]> {
  const out: string[] = [];
  for (const { provider, file } of TARGETS) {
    const json = readJson(file);
    if (provider === "agy") {
      if (guard) json.skillwatch = { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: command(guard, provider), timeout: TIMEOUT_SEC }] }] };
      else delete json.skillwatch;
    } else {
      const hooks = (json.hooks ?? {}) as Record<string, unknown>;
      const group = guard
        ? {
            matcher: provider === "claude" ? "Bash|Write|Edit|MultiEdit|NotebookEdit" : "*",
            hooks: [{ type: "command", command: command(guard, provider), timeout: TIMEOUT_SEC }],
          }
        : null;
      hooks.PreToolUse = withGroup(hooks.PreToolUse, group);
      if ((hooks.PreToolUse as Group[]).length === 0) delete hooks.PreToolUse;
      json.hooks = hooks;
    }
    writeJson(file, json);
    out.push(`${guard ? "installed" : "removed"}: ${provider} ${file}`);
    if (provider === "codex" && guard) out.push(await trustCodexHook(file));
  }
  return out;
}

async function trustCodexHook(hooksFile: string): Promise<string> {
  const list = await codexHooks();
  const hook = list.find((h) => h.sourcePath === hooksFile && h.command.includes(GUARD_MARK));
  if (!hook) return "codex: hook not listed by `codex app-server`; trust it with `codex` /hooks";
  const config = path.join(codexHome, "config.toml");
  const text = existsSync(config) ? readFileSync(config, "utf8") : "";
  const header = `[hooks.state."${hook.key}"]`;
  const entry = `${header}\ntrusted_hash = "${hook.currentHash}"\n`;
  const start = text.indexOf(header);
  let next: string;
  if (start >= 0) {
    const rest = text.slice(start + header.length);
    const end = rest.search(/^\[/m);
    next = text.slice(0, start) + entry + (end >= 0 ? rest.slice(end) : "");
  } else next = `${text.replace(/\n*$/, "\n")}\n${entry}`;
  copyFileSync(config, `${config}.skillwatch-backup`);
  writeFileSync(config, next);
  return `codex: trusted ${hook.key}`;
}

interface CodexHook {
  key: string;
  command: string;
  sourcePath: string;
  currentHash: string;
}

function codexHooks(): Promise<CodexHook[]> {
  return new Promise((resolve, reject) => {
    const child = spawn("codex", ["app-server"], { stdio: ["pipe", "pipe", "ignore"] });
    let buffer = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("codex app-server did not answer hooks/list"));
    }, 20_000);
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      for (const line of buffer.split("\n").slice(0, -1)) {
        const message = JSON.parse(line) as { id?: number; result?: { data?: { hooks: CodexHook[] }[] } };
        if (message.id === 2) {
          clearTimeout(timer);
          child.kill();
          resolve((message.result?.data ?? []).flatMap((d) => d.hooks));
        }
      }
      buffer = buffer.slice(buffer.lastIndexOf("\n") + 1);
    });
    child.on("error", reject);
    const send = (value: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "skillwatch", version: "0" } } });
    send({ method: "initialized" });
    send({ id: 2, method: "hooks/list", params: {} });
  });
}
