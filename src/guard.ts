import path from "node:path";

export type Provider = "claude" | "codex" | "agy";

export interface ToolCall {
  provider: Provider;
  tool: string;
  command: string | null;
  paths: string[];
  input: unknown;
  sessionId: string | null;
  cwd: string | null;
  threadId: string | null;
}

export interface Roots {
  skills: string[];
  /** Writes here are blocked without review. */
  publisher: string[];
  home: string;
}

export interface Write {
  memory: { actions: string[]; ids: string[] } | null;
  skillPaths: string[];
  skillCli: { action: string; ids: string[] } | null;
  publisherPaths: string[];
}

const str = (value: unknown): string | null =>
  typeof value === "string" ? value : null;
const obj = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export function readToolCall(
  provider: Provider,
  payload: unknown,
  threadId: string | null,
): ToolCall {
  const p = obj(payload);
  if (provider === "agy") {
    const call = obj(p.toolCall);
    const args = obj(call.args);
    const tool = str(call.name) ?? "";
    const command = tool === "run_command" ? str(args.CommandLine) : null;
    const cwd = str(p.cwd);
    return {
      provider,
      tool,
      command,
      paths: command === null ? stringValues(args).filter(isAbsolutePath) : [],
      input: args,
      sessionId: str(p.conversationId),
      cwd,
      threadId,
    };
  }
  const tool = str(p.tool_name) ?? "";
  const input = obj(p.tool_input);
  const cwd = str(p.cwd);
  let command: string | null = null;
  let paths: string[] = [];
  if (tool === "Bash") command = str(input.command);
  else if (tool === "apply_patch") paths = patchPaths(str(input.command) ?? "", cwd);
  else {
    const file = str(input.file_path) ?? str(input.notebook_path);
    if (file !== null) paths = [resolve(file, cwd)];
  }
  return {
    provider,
    tool,
    command,
    paths,
    input,
    sessionId: str(p.session_id),
    cwd,
    threadId,
  };
}

function stringValues(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringValues);
  if (value !== null && typeof value === "object")
    return Object.values(value).flatMap(stringValues);
  return [];
}

const isAbsolutePath = (value: string) =>
  value.startsWith("/") && !value.includes("\n") && value.length < 4096;

function resolve(file: string, cwd: string | null): string {
  return path.isAbsolute(file) ? path.normalize(file) : path.resolve(cwd ?? "/", file);
}

export function patchPaths(patch: string, cwd: string | null): string[] {
  const out: string[] = [];
  for (const match of patch.matchAll(
    /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm,
  ))
    out.push(resolve(match[1]!.trim(), cwd));
  return out;
}

const MEMORY_WRITE = /\bbb\s+memory\s+(add|update|forget)\b/g;
const SKILL_WRITE = /\bbb\s+skill\s+(update|delete|remove|install)\b/g;
const REDIRECT = /(?:^|[^<>&0-9])>>?\s*(?!&)([^\s;|&<>()'"`]+)/g;
const SHELL_WRITE =
  /(\btee\b|\bsed\s+(-[a-zA-Z]*\s+)*-[a-zA-Z]*i|\bperl\s+-[a-zA-Z]*i|\b(cp|mv|rm|ln|install|rsync|unzip|tar|truncate|touch|mkdir|rmdir)\b|\bgit\s+(checkout|restore|apply|am|reset|stash|clean|pull|merge|rebase)\b|\b(python3?|node|ruby|perl)\b)/;

export function classify(call: ToolCall, roots: Roots): Write {
  const write: Write = {
    memory: null,
    skillPaths: [],
    skillCli: null,
    publisherPaths: [],
  };
  const under = (file: string, dirs: string[]) =>
    dirs.some((dir) => file === dir || file.startsWith(dir + "/"));
  let candidates = call.paths;
  if (call.command !== null) {
    const command = call.command;
    const memoryActions = [...command.matchAll(MEMORY_WRITE)].map((m) => m[1]!);
    if (memoryActions.length > 0)
      write.memory = {
        actions: [...new Set(memoryActions)],
        ids: [...new Set(command.match(/\bmem_[A-Za-z0-9_-]+/g) ?? [])],
      };
    const skillActions = [...command.matchAll(SKILL_WRITE)].map((m) => m[1]!);
    if (skillActions.length > 0)
      write.skillCli = {
        action: skillActions[0]!,
        ids: [...command.matchAll(/\bbb\s+skill\s+\w+\s+([^\s-][^\s]*)/g)].map(
          (m) => m[1]!,
        ),
      };
    const expanded = expandHome(command, roots.home);
    candidates = [
      ...[...expanded.matchAll(REDIRECT)].map((m) => resolve(m[1]!, call.cwd)),
      ...(SHELL_WRITE.test(command) ? commandPaths(command, call.cwd, roots.home) : []),
    ];
  }
  for (const file of candidates) {
    if (under(file, roots.publisher)) write.publisherPaths.push(file);
    else if (under(file, roots.skills)) write.skillPaths.push(file);
  }
  write.skillPaths = [...new Set(write.skillPaths)];
  write.publisherPaths = [...new Set(write.publisherPaths)];
  return write;
}

export const isWrite = (write: Write) =>
  write.memory !== null ||
  write.skillCli !== null ||
  write.skillPaths.length > 0 ||
  write.publisherPaths.length > 0;

export function commandPaths(
  command: string,
  cwd: string | null,
  home: string,
): string[] {
  const expanded = expandHome(command, home);
  const out: string[] = [];
  for (const match of expanded.matchAll(/(?:^|[\s'"=:(<>])(\/[^\s'"`;|&()<>]+)/g))
    out.push(path.normalize(match[1]!));
  if (cwd !== null)
    for (const match of expanded.matchAll(
      /(?:^|[\s'"=:(<>])(\.{0,2}\/?[\w.-]+\/[^\s'"`;|&()<>]*)/g,
    )) {
      const rel = match[1]!;
      if (!rel.startsWith("/")) out.push(path.resolve(cwd, rel));
    }
  return out;
}

function expandHome(command: string, home: string): string {
  return command.replace(/\$\{HOME\}|\$HOME/g, home).replace(/(^|[\s'"=:(>])~(?=\/)/g, `$1${home}`);
}
