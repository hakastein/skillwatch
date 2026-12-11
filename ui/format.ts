import type { FeedItem } from "../server";

export type MemorySnapshot = {
  name?: string;
  scope?: string;
  projectId?: string | null;
  kind?: string;
  importance?: number;
  pinned?: boolean;
  tags?: string[];
  summary?: string;
  details?: string;
  writeReason?: string;
  version?: number;
};

export function formatMemory(m: MemorySnapshot): string {
  const head = [m.scope, m.projectId, m.kind, m.importance !== undefined ? `importance ${m.importance}` : null, m.pinned ? "pinned" : null]
    .filter(Boolean)
    .join(", ");
  return [`name: ${m.name ?? ""}`, `scope: ${head}`, `tags: ${m.tags?.join(", ") || "-"}`, `summary: ${m.summary ?? ""}`, "", m.details ?? ""]
    .join("\n")
    .trimEnd()
    .concat("\n");
}

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Memory events carry JSON snapshots; skill files carry plain text. */
export function sideText(item: FeedItem, side: "before" | "after", raw: string | null): string {
  if (raw === null) return "";
  if (item.kind !== "memory") return raw;
  const parsed = parse(raw) as (MemorySnapshot & { snapshot?: MemorySnapshot }) | null;
  if (!parsed) return raw;
  return formatMemory(side === "after" && parsed.snapshot ? parsed.snapshot : parsed);
}

export function prettyJson(raw: string): string {
  const parsed = parse(raw);
  return parsed === null ? raw : JSON.stringify(parsed, null, 2);
}

export function ago(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d ago`;
  return new Date(ts).toLocaleDateString();
}

export const absTime = (ts: number) => new Date(ts).toLocaleString();

export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function historyPath(item: FeedItem): { path: string; label: string } | null {
  if (item.kind === "memory") return { path: `memory/${item.target}`, label: "Memory history" };
  if (item.kind === "skill" || item.kind === "instructions") return { path: `skill/${item.title}`, label: "Skill history" };
  return null;
}
