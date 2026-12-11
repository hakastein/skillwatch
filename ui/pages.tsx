import { useEffect, useState } from "react";
import { experimental_Diff as Diff } from "@get-bb/plugin-sdk/app";
import type { FeedFilter, FeedItem, Review } from "../server";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { Async, Empty, FeedList, Pill, Pre, Section, ThreadLink, Time, statusPill, useLoad, useNav } from "./common";
import type { Rpc } from "./common";
import { unifiedDiff } from "./diff";
import { absTime, historyPath, plural, prettyJson, sideText } from "./format";

const FILTERS: [FeedFilter, string][] = [
  ["all", "All"],
  ["reviewed", "Reviewed"],
  ["rejected", "Rejected"],
  ["memory", "Memory"],
  ["skill", "Skills"],
  ["notes", "Notes"],
];

export function FeedPage() {
  const [filter, setFilter] = useState<FeedFilter>("all");
  const [extra, setExtra] = useState<FeedItem[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const [more, setMore] = useState(false);
  const { data, error, rpc } = useLoad((r) => r.call("feed", { filter, limit: 50 }), filter);

  useEffect(() => {
    rpc.call("seen", null).catch(() => {});
  }, [rpc]);
  useEffect(() => {
    setExtra([]);
    setCursor(null);
  }, [filter]);

  const items = data ? [...data.items, ...extra.filter((e) => !data.items.some((i) => i.key === e.key))] : [];
  const next = extra.length > 0 ? cursor : (data?.nextBeforeTs ?? null);
  const counts = {
    rejected: items.filter((i) => ["blocked", "reverted", "rejected"].includes(i.status)).length,
    unreviewed: items.filter((i) => ["unreviewed", "reviewing"].includes(i.status)).length,
  };

  const showMore = async () => {
    if (next === null) return;
    setMore(true);
    try {
      const page = await rpc.call("feed", { filter, limit: 50, beforeTs: next });
      setExtra((prev) => [...prev, ...page.items]);
      setCursor(page.nextBeforeTs);
    } finally {
      setMore(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-1.5">
        {FILTERS.map(([id, label]) => (
          <Button key={id} size="sm" variant={filter === id ? "secondary" : "ghost"} className="h-7" onClick={() => setFilter(id)}>
            {label}
          </Button>
        ))}
        {data && (
          <span className="ml-auto text-xs text-muted-foreground">
            {plural(items.length, "write", "writes")}
            {counts.rejected > 0 && ` · ${counts.rejected} rejected`}
            {counts.unreviewed > 0 && ` · ${counts.unreviewed} awaiting review`}
          </span>
        )}
      </div>
      <Async data={data} error={error}>
        {items.length === 0 ? <Empty>No writes yet.</Empty> : <FeedList items={items} />}
        {next !== null && (
          <div className="flex justify-center">
            <Button variant="outline" size="sm" disabled={more} onClick={showMore}>
              {more ? "Loading…" : "Show more"}
            </Button>
          </div>
        )}
      </Async>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[6rem_1fr] gap-2 py-1 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 whitespace-pre-wrap break-words">{children}</dd>
    </div>
  );
}

function ReviewBlock({ review, rpc, onChange }: { review: Review; rpc: Rpc; onChange: () => void }) {
  const [comment, setComment] = useState(review.feedback?.comment ?? "");
  const [busy, setBusy] = useState(false);
  const verdictTone = review.verdict === "pass" ? "ok" : review.verdict === "reject" ? "bad" : "muted";
  const send = async (verdict: "right" | "wrong" | null) => {
    setBusy(true);
    try {
      await rpc.call("feedback", { reviewId: review.id, verdict, comment });
      onChange();
    } finally {
      setBusy(false);
    }
  };
  const current = review.feedback?.verdict;
  return (
    <div className="rounded-lg border border-border p-3">
      <dl>
        <Field label="Verdict">
          <span className="inline-flex items-center gap-2">
            <Pill tone={verdictTone}>{review.verdict ?? review.status}</Pill>
            {review.mode !== "live" && <Pill>{review.mode}</Pill>}
            {review.duration !== null && <span className="text-xs text-muted-foreground">{review.duration.toFixed(1)} s</span>}
          </span>
        </Field>
        {review.what && <Field label="What">{review.what}</Field>}
        {review.where && <Field label="Where">{review.where}</Field>}
        {review.note && <Field label="Note">{review.note}</Field>}
        {review.agentNote && <Field label="Agent note">{review.agentNote}</Field>}
        {review.rule && <Field label="Rule">{review.rule}</Field>}
        {review.error && <Field label="Error"><span className="text-destructive">{review.error}</span></Field>}
        {review.reviewerThreadId && <Field label="Reviewer"><ThreadLink id={review.reviewerThreadId} label="Open reviewer thread" /></Field>}
      </dl>
      {review.verdict && (
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border pt-3">
          <span className="text-sm text-muted-foreground">Was the reviewer</span>
          <Button size="sm" variant={current === "right" ? "secondary" : "outline"} disabled={busy} onClick={() => send(current === "right" ? null : "right")}>
            Right
          </Button>
          <Button size="sm" variant={current === "wrong" ? "secondary" : "outline"} disabled={busy} onClick={() => send(current === "wrong" ? null : "wrong")}>
            Wrong
          </Button>
          <Input className="h-8 min-w-48 flex-1" placeholder="Comment" value={comment} onChange={(e) => setComment(e.target.value)} />
          {current && comment !== review.feedback?.comment && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => send(current as "right" | "wrong")}>
              Save comment
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function LabelBlock({ item, rpc, onChange }: { item: FeedItem; rpc: Rpc; onChange: () => void }) {
  const [comment, setComment] = useState(item.label?.comment ?? "");
  const [busy, setBusy] = useState(false);
  const eventId = item.key.startsWith("e:") ? item.id : null;
  if (eventId === null) return null;
  const current = item.label?.verdict;
  const send = async (verdict: "ok" | "bad" | null) => {
    setBusy(true);
    try {
      await rpc.call("label", { eventId, verdict, comment });
      onChange();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-sm text-muted-foreground">This write is</span>
      <Button size="sm" variant={current === "ok" ? "secondary" : "outline"} disabled={busy} onClick={() => send(current === "ok" ? null : "ok")}>
        OK
      </Button>
      <Button size="sm" variant={current === "bad" ? "secondary" : "outline"} disabled={busy} onClick={() => send(current === "bad" ? null : "bad")}>
        Bad
      </Button>
      <Input className="h-8 min-w-48 flex-1" placeholder="Comment" value={comment} onChange={(e) => setComment(e.target.value)} />
      {current && comment !== item.label?.comment && (
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => send(current as "ok" | "bad")}>
          Save comment
        </Button>
      )}
    </div>
  );
}

export function ItemPage({ itemKey }: { itemKey: string }) {
  const nav = useNav();
  const { data, error, rpc, refetch } = useLoad((r) => r.call("item", { key: itemKey }), itemKey);
  return (
    <Async data={data} error={error}>
      {data && (() => {
        const { item } = data;
        const pill = statusPill(item);
        const hist = historyPath(item);
        const before = sideText(item, "before", data.before);
        const after = sideText(item, "after", data.after);
        const path = item.file ?? (item.kind === "memory" ? `${item.title}.txt` : item.title);
        const patch = item.kind === "note" ? "" : unifiedDiff(before, after, path);
        return (
          <div className="space-y-5">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-lg font-semibold">{item.title}</h1>
                {item.file && <span className="text-muted-foreground">› {item.file}</span>}
                <Pill tone={pill.tone} title={item.statusNote ?? undefined}>{pill.text}</Pill>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span title={absTime(item.ts)}>{absTime(item.ts)}</span>
                <span>{item.kind} {item.action}</span>
                <Pill>{item.actor}</Pill>
                {item.threadId && <ThreadLink id={item.threadId} label={item.threadTitle ?? undefined} />}
                {hist && (
                  <button type="button" className="underline-offset-2 hover:text-foreground hover:underline" onClick={() => nav.to(hist.path)}>
                    {hist.label}
                  </button>
                )}
              </div>
              {item.statusNote && <p className="text-sm text-muted-foreground">{item.statusNote}</p>}
            </div>

            {item.review && <Section title="Review"><ReviewBlock review={item.review} rpc={rpc} onChange={refetch} /></Section>}

            <Section title={item.kind === "note" ? "Note" : "Change"}>
              {item.kind === "note" ? (
                <Pre>{data.after ?? ""}</Pre>
              ) : patch ? (
                <Diff patch={patch} path={path} />
              ) : item.status === "blocked" && data.input ? (
                <Pre>{attempted(data.input)}</Pre>
              ) : (
                <Empty>{data.before === null && data.after === null ? "No content recorded (binary or unavailable)." : "No textual change."}</Empty>
              )}
            </Section>

            {data.input && item.status !== "blocked" && (
              <details className="rounded-lg border border-border">
                <summary className="cursor-pointer px-3 py-2 text-sm text-muted-foreground">Raw tool input</summary>
                <Pre className="rounded-none border-0 border-t">{prettyJson(data.input)}</Pre>
              </details>
            )}

            <LabelBlock item={item} rpc={rpc} onChange={refetch} />
          </div>
        );
      })()}
    </Async>
  );
}

export function HistoryPage({ kind, target }: { kind: "memory" | "skill"; target: string }) {
  const { data, error } = useLoad((r) => r.call("history", { kind, target }), `${kind}:${target}`);
  const [file, setFile] = useState(0);
  useEffect(() => setFile(0), [target]);
  const current = data?.current[Math.min(file, Math.max(0, data.current.length - 1))];
  return (
    <div className="space-y-5">
      <div>
        <div className="text-xs text-muted-foreground">{kind === "memory" ? "Memory" : "Skill"}</div>
        <h1 className="text-lg font-semibold">{target}</h1>
      </div>
      <Async data={data} error={error}>
        {data && (
          <>
            <Section title="History">{data.items.length === 0 ? <Empty>No recorded writes.</Empty> : <FeedList items={data.items} />}</Section>
            <Section title="Current state">
              {data.current.length === 0 ? (
                <Empty>Nothing on disk.</Empty>
              ) : (
                <>
                  {data.current.length > 1 && (
                    <div className="flex flex-wrap gap-1.5">
                      {data.current.map((f, i) => (
                        <Button key={f.file} size="sm" variant={i === file ? "secondary" : "ghost"} className="h-7 font-mono text-xs" onClick={() => setFile(i)}>
                          {f.file}
                        </Button>
                      ))}
                    </div>
                  )}
                  {current && (
                    <>
                      {data.current.length === 1 && <div className="font-mono text-xs text-muted-foreground">{current.file}</div>}
                      <Pre>{current.content === null ? "Binary file." : current.content}</Pre>
                    </>
                  )}
                </>
              )}
            </Section>
          </>
        )}
      </Async>
    </div>
  );
}

export function LibraryPage() {
  const nav = useNav();
  const { data, error } = useLoad((r) => r.call("tree", null), "tree");
  const row = (key: string, name: string, meta: string, events: number, path: string) => (
    <li key={key}>
      <button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-state-hover" onClick={() => nav.to(path)}>
        <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{meta}</span>
        <span className="w-16 shrink-0 text-right text-xs text-muted-foreground">{plural(events, "write", "writes")}</span>
      </button>
    </li>
  );
  const list = (children: React.ReactNode[]) =>
    children.length === 0 ? <Empty>Nothing here.</Empty> : <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">{children}</ul>;
  return (
    <Async data={data} error={error}>
      {data && (
        <div className="space-y-6">
          <Section title={`Skills · ${data.skills.length}`}>
            {list(data.skills.map((s) => row(s.dir, s.name, s.publisher ? "publisher" : "", s.events, `skill/${s.name}`)))}
          </Section>
          <Section title={`Memory · ${data.memories.length}`}>
            {list(data.memories.map((m) => row(m.id, m.name, m.scope, m.events, `memory/${m.id}`)))}
          </Section>
        </div>
      )}
    </Async>
  );
}

export function RulesPage() {
  const { data, error } = useLoad((r) => r.call("rules", null), "rules");
  return (
    <Async data={data} error={error}>
      {data && (
        <div className="space-y-2">
          <div className="font-mono text-xs text-muted-foreground">{data.path}</div>
          <Pre className="max-h-none text-sm">{data.text}</Pre>
        </div>
      )}
    </Async>
  );
}

function shortConfig(config: string): string {
  try {
    const c = JSON.parse(config) as Record<string, unknown>;
    const parts = ["provider", "model", "reasoning"].map((k) => c[k]).filter((v) => typeof v === "string" && v);
    if (parts.length > 0) return parts.join(" ");
  } catch {}
  return config.length > 48 ? `${config.slice(0, 48)}…` : config;
}

export function CalibrationPage() {
  const nav = useNav();
  const { data, error, rpc, refetch } = useLoad((r) => r.call("calibration", null), "calibration");
  const rate = async (item: FeedItem, verdict: "right" | "wrong") => {
    if (!item.review) return;
    const same = item.review.feedback?.verdict === verdict;
    await rpc.call("feedback", { reviewId: item.review.id, verdict: same ? null : verdict, comment: item.review.feedback?.comment ?? "" });
    refetch();
  };
  return (
    <Async data={data} error={error}>
      {data && (
        <div className="space-y-6">
          <div className="text-sm text-muted-foreground">
            {plural(data.queue, "write", "writes")} in the calibration queue. Fill it with <code className="font-mono text-foreground">bb skillwatch calibrate queue</code>, run the reviewer over it with{" "}
            <code className="font-mono text-foreground">bb skillwatch calibrate run</code>.
          </div>
          <Section title="Versions">
            {data.versions.length === 0 ? (
              <Empty>No runs yet.</Empty>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-border">
                <table className="w-full text-left text-sm">
                  <thead className="text-xs text-muted-foreground">
                    <tr className="border-b border-border">
                      {["Version", "Config", "Decisions", "Pass", "Reject", "Errors", "Median", "Right", "Wrong"].map((h) => (
                        <th key={h} className="px-3 py-2 font-medium">{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.versions.map((v) => (
                      <tr key={v.id} title={absTime(v.ts)} className={cn("border-b border-border last:border-0", v.current && "bg-state-hover")}>
                        <td className="px-3 py-2">v{v.id} {v.current && <Pill tone="ok">current</Pill>}</td>
                        <td className="max-w-64 truncate px-3 py-2 font-mono text-xs" title={v.config}>{shortConfig(v.config)}</td>
                        <td className="px-3 py-2">{v.decisions}</td>
                        <td className="px-3 py-2">{v.pass}</td>
                        <td className="px-3 py-2">{v.reject}</td>
                        <td className={cn("px-3 py-2", v.errors > 0 && "text-destructive")}>{v.errors}</td>
                        <td className="px-3 py-2">{v.medianSec === null ? "—" : `${v.medianSec.toFixed(1)} s`}</td>
                        <td className="px-3 py-2">{v.right}</td>
                        <td className={cn("px-3 py-2", v.wrong > 0 && "text-destructive")}>{v.wrong}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>
          <Section title="Current version decisions">
            {data.decisions.length === 0 ? (
              <Empty>No decisions.</Empty>
            ) : (
              <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
                {data.decisions.map((item) => {
                  const fb = item.review?.feedback?.verdict;
                  return (
                    <li key={item.key} className="flex items-center gap-2 px-3 py-2 text-sm">
                      <button type="button" className="min-w-0 flex-1 text-left" onClick={() => nav.to(`item/${item.key}`)}>
                        <div className="flex items-center gap-2">
                          <Pill tone={item.review?.verdict === "pass" ? "ok" : item.review?.verdict === "reject" ? "bad" : "muted"}>{item.review?.verdict ?? item.status}</Pill>
                          <span className="truncate font-medium">{item.title}</span>
                          {item.file && <span className="truncate text-muted-foreground">› {item.file}</span>}
                        </div>
                        <div className="truncate text-muted-foreground">{item.review?.what ?? item.title}</div>
                      </button>
                      <Time ts={item.ts} />
                      <Button size="sm" variant={fb === "right" ? "secondary" : "outline"} className="h-7" onClick={() => rate(item, "right")}>Right</Button>
                      <Button size="sm" variant={fb === "wrong" ? "secondary" : "outline"} className="h-7" onClick={() => rate(item, "wrong")}>Wrong</Button>
                    </li>
                  );
                })}
              </ul>
            )}
          </Section>
        </div>
      )}
    </Async>
  );
}

function attempted(input: string): string {
  try {
    const value = JSON.parse(input) as Record<string, unknown>;
    const command = value.command ?? value.CommandLine;
    if (typeof command === "string") return command;
    return JSON.stringify(value, null, 2);
  } catch {
    return input;
  }
}
