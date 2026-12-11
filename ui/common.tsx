import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { PluginRpcClient } from "@get-bb/plugin-sdk/app";
import type { rpcContract, FeedItem } from "../server";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { absTime, ago } from "./format";

export type Rpc = PluginRpcClient<typeof rpcContract>;

export function useNav() {
  const nav = useBbNavigate();
  return {
    to: (subPath: string) => nav.toPluginPanel("skillwatch", { subPath }),
    thread: (id: string) => nav.toThread(id),
  };
}

export function useLoad<T>(load: (rpc: Rpc) => Promise<T>, key: string) {
  const rpc = useRpc<typeof rpcContract>() as Rpc;
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;
  const refetch = useCallback(() => {
    loadRef.current(rpc).then(
      (value) => {
        setData(value);
        setError(null);
      },
      (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
    );
  }, [rpc]);
  useEffect(() => {
    setData(null);
    refetch();
  }, [refetch, key]);
  useRealtime("changed", refetch);
  return { data, error, refetch, rpc };
}

export function Async({ data, error, children }: { data: unknown; error: string | null; children: ReactNode }) {
  if (error) return <div className="py-6 text-sm text-destructive">Could not load: {error}</div>;
  if (data === null) return <div className="py-6 text-sm text-muted-foreground">Loading…</div>;
  return <>{children}</>;
}

const TONES = {
  ok: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
  bad: "bg-destructive/15 text-destructive",
  warn: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
  muted: "bg-muted text-muted-foreground",
} as const;

export function Pill({ tone = "muted", children, title }: { tone?: keyof typeof TONES; children: ReactNode; title?: string }) {
  return (
    <span title={title} className={cn("inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-xs font-medium leading-none", TONES[tone])}>
      {children}
    </span>
  );
}

export function statusPill(item: FeedItem): { tone: keyof typeof TONES; text: string } {
  const verdict = item.review?.verdict;
  switch (item.status) {
    case "blocked":
      return { tone: "bad", text: "Blocked" };
    case "reverted":
      return { tone: "bad", text: "Reverted" };
    case "rejected":
      return { tone: "bad", text: "Rejected" };
    case "reviewed":
      return verdict === "reject" ? { tone: "bad", text: "Rejected" } : { tone: "ok", text: "Passed" };
    case "reviewing":
      return { tone: "warn", text: "Reviewing" };
    case "review-failed":
      return { tone: "warn", text: "Review failed" };
    case "unreviewed":
      return { tone: "muted", text: "Unreviewed" };
    case "skipped":
      return { tone: "muted", text: "Not reviewed" };
    default:
      return { tone: "muted", text: item.status };
  }
}

export const KIND_ICON: Record<string, string> = { memory: "Brain", skill: "Sparkles", instructions: "FileText", note: "StickyNote" };

export function KindIcon({ kind }: { kind: string }) {
  return <Icon name={KIND_ICON[kind] ?? "Circle"} className="size-4 shrink-0 text-muted-foreground" aria-label={kind} />;
}

export function ThreadLink({ id, label }: { id: string; label?: string }) {
  const nav = useNav();
  return (
    <button
      type="button"
      className={`${label ? "" : "font-mono "}max-w-[20rem] truncate text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline`}
      onClick={(e) => {
        e.stopPropagation();
        nav.thread(id);
      }}
      title={label ?? id}
    >
      {label ? (label.length > 48 ? `${label.slice(0, 48)}…` : label) : id}
    </button>
  );
}

export function Time({ ts }: { ts: number }) {
  return (
    <time title={absTime(ts)} className="shrink-0 text-xs text-muted-foreground">
      {ago(ts)}
    </time>
  );
}

export function FeedRow({ item }: { item: FeedItem }) {
  const nav = useNav();
  const pill = statusPill(item);
  const summary = item.review?.what || item.title;
  return (
    <li>
      <div
        role="link"
        tabIndex={0}
        onClick={() => nav.to(`item/${item.key}`)}
        onKeyDown={(e) => e.key === "Enter" && nav.to(`item/${item.key}`)}
        className="flex cursor-pointer flex-col gap-1 px-3 py-2.5 hover:bg-state-hover"
      >
        <div className="flex min-w-0 items-center gap-2 text-sm">
          <KindIcon kind={item.kind} />
          <span className="min-w-0 truncate font-medium">{item.title}</span>
          {item.file && <span className="min-w-0 truncate text-muted-foreground">› {item.file}</span>}
          <span className="shrink-0 text-xs text-muted-foreground">{item.action}</span>
          <span className="ml-auto flex shrink-0 items-center gap-2">
            <Pill tone={pill.tone} title={item.statusNote ?? undefined}>{pill.text}</Pill>
            <Time ts={item.ts} />
          </span>
        </div>
        <div className="flex min-w-0 items-center gap-2 pl-6 text-sm">
          <span className="min-w-0 flex-1 truncate text-muted-foreground">{summary}</span>
          <Pill>{item.actor}</Pill>
          {item.label && <Pill tone={item.label.verdict === "ok" ? "ok" : "bad"}>Labeled {item.label.verdict}</Pill>}
          {item.threadId && <ThreadLink id={item.threadId} label={item.threadTitle ?? undefined} />}
        </div>
      </div>
    </li>
  );
}

export function FeedList({ items }: { items: FeedItem[] }) {
  return <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">{items.map((item) => <FeedRow key={item.key} item={item} />)}</ul>;
}

export function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">{children}</div>;
}

export function Pre({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <pre className={cn("max-h-[28rem] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs", className)}>
      {children}
    </pre>
  );
}
