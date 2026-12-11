import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { type Event, type FileDiff, useApi, useGo } from "./data";
import { DiffView, type Selection, type SubmitMode } from "./diff-view";
import { eventHeader, reviewPrompt, singlePrompt, useReview } from "./review";

const ICONS: Record<string, string> = {
  search: '<circle cx="7" cy="7" r="4.5"/><path d="m13.5 13.5-3.2-3.2"/>',
  feed: '<path d="M2 8h2.5l2-5 3 10 2-5H14"/>',
  mem: '<path d="M4 2.5h6.5L13 5v8.5H4z"/><path d="M6.5 7h4M6.5 9.5h4"/>',
  rules: '<path d="M8 1.8 13 4v4c0 3-2.2 5.2-5 6.2C5.2 13.2 3 11 3 8V4z"/><path d="m5.8 8 1.6 1.6L10.5 6.5"/>',
  chev: '<path d="m6 3.5 4.5 4.5L6 12.5"/>',
  bot: '<rect x="3" y="5" width="10" height="8" rx="2"/><path d="M8 2.5V5M6 9h.01M10 9h.01"/>',
  chat: '<path d="M3 3.5h10v7H7l-3 2.5v-2.5H3z"/>',
  user: '<circle cx="8" cy="5.5" r="2.5"/><path d="M3 13.5c.8-2.5 2.7-3.8 5-3.8s4.2 1.3 5 3.8"/>',
  lock: '<rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/>',
  file: '<path d="M4 1.8h5.5L12 4.3v9.9H4z"/><path d="M9.5 1.8v2.5H12"/>',
  check: '<path d="m3.5 8.5 3 3 6-7"/>',
  x: '<path d="m4 4 8 8M12 4l-8 8"/>',
  dash: '<path d="M4 8h8"/>',
  rev: '<circle cx="7" cy="7" r="4.5"/><path d="m13.5 13.5-3.2-3.2M5 7l1.5 1.5L9.2 5.6"/>',
  undo: '<path d="M5 4 2.5 6.5 5 9"/><path d="M2.5 6.5H10a3.5 3.5 0 0 1 0 7H7"/>',
};
export const Icon = ({ n, cls = "" }: { n: string; cls?: string }) => (
  <svg className={`i ${cls}`} viewBox="0 0 16 16" dangerouslySetInnerHTML={{ __html: ICONS[n] ?? "" }} />
);

export const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
export function rel(ts: number) {
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 60) return `${Math.max(m, 1)} min ago`;
  if (m < 1440) return `${Math.round(m / 60)} h ago`;
  const days = Math.round(m / 1440);
  return days < 7
    ? `${days} ${plural(days, "day", "days")} ago`
    : new Date(ts).toLocaleDateString(undefined, { day: "numeric", month: "long" });
}
export const time = (ts: number) => new Date(ts).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
export const abs = (ts: number) =>
  new Date(ts).toLocaleString(undefined, { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });

export function Link({ to, className, title, children }: { to: string; className?: string; title?: string; children: ReactNode }) {
  const go = useGo();
  return (
    <a
      className={className}
      title={title}
      href={go.href(to)}
      onClick={(ev: MouseEvent) => {
        ev.stopPropagation();
        if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button !== 0) return;
        ev.preventDefault();
        go.to(to);
      }}
    >
      {children}
    </a>
  );
}

export function Markdown({ text }: { text: string }) {
  const html = DOMPurify.sanitize(marked.parse(text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, ""), { async: false }) as string);
  return <div className="md" dangerouslySetInnerHTML={{ __html: html }} />;
}

function Diffs({ e }: { e: Event }) {
  const api = useApi();
  const go = useGo();
  const review = useReview();
  const [diffs, setDiffs] = useState<FileDiff[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    api.call("change", { key: e.key }).then(setDiffs, (x: unknown) => setErr(String(x)));
  }, [e.key]);
  if (err) return <div className="loading">Could not load the diff: {err}</div>;
  if (!diffs) return <div className="loading">Loading the diff…</div>;
  if (!diffs.length) return <div className="loading">No content was recorded for this write.</div>;
  const submit = (mode: SubmitMode, sel: Selection, comment: string) => {
    const draft = { key: e.key, title: e.what ?? e.files.join(", "), header: eventHeader(e), ...sel, comment };
    if (mode === "now") void api.call("startThread", { prompt: singlePrompt(draft) }).then(({ threadId }) => go.thread(threadId));
    else void review.add(draft);
  };
  return (
    <div className="diffs">
      {diffs.map((d, i) => (
        <DiffView
          key={i}
          d={d}
          drafts={review.drafts.filter((x) => x.key === e.key && x.file === d.file)}
          onSubmit={submit}
          onRemove={(id) => void review.remove(id)}
        />
      ))}
    </div>
  );
}

export function ReviewBar() {
  const api = useApi();
  const review = useReview();
  const go = useGo();
  const n = review.drafts.length;
  if (n === 0) return null;
  const writes = new Set(review.drafts.map((d) => d.key)).size;
  return (
    <div className="rbar">
      <div className="rbar-in">
        <span className="rbar-t">
          Review · {n} {plural(n, "comment", "comments")} on {writes} {plural(writes, "write", "writes")}
        </span>
        <button className="linkbtn" onClick={() => void review.clear()}>
          Discard
        </button>
        <button
          className="btn primary"
          onClick={() => {
            void api.call("startThread", { prompt: reviewPrompt(review.drafts) }).then(({ threadId }) => {
              void review.clear();
              go.thread(threadId);
            });
          }}
        >
          Start thread
        </button>
      </div>
    </div>
  );
}

const vcls = (e: Event) =>
  e.verdict === "pass" ? "ok" : e.verdict === "reject" ? "bad" : e.status === "running" ? "run" : "";

function Who({ e }: { e: Event }) {
  const go = useGo();
  const actor: [string, string] =
    e.actor === "curator" || e.kind === "note"
      ? ["bot", "Curator"]
      : e.actor === "agent"
        ? ["chat", "Agent in thread"]
        : ["file", "Written outside a thread"];
  return (
    <span className="w" title={e.threadTitle ? `Thread: ${e.threadTitle}` : undefined}>
      <Icon n={actor[0]} />
      {actor[1]}
      {e.threadId && e.actor !== "curator" && (
        <a
          className="sessn"
          href={`/threads/${e.threadId}`}
          onClick={(ev) => {
            ev.stopPropagation();
            ev.preventDefault();
            go.thread(e.threadId!);
          }}
        >
          · {e.threadTitle ?? e.threadId}
        </a>
      )}
    </span>
  );
}

function Verdict({ e }: { e: Event }) {
  if (e.kind === "instructions") return <span className="chip ghost">Not reviewed</span>;
  if (e.kind === "note") return <span className="chip ghost"><Icon n="bot" />Curator note</span>;
  if (e.outcome === "reverted") return <span className="chip bad"><Icon n="undo" />Rejected · rolled back</span>;
  if (e.outcome === "rejected") return <span className="chip bad"><Icon n="x" />Rejected · left in place</span>;
  if (e.verdict === "pass" && !e.applied) return <span className="chip ghost"><Icon n="check" />Passed · not written yet</span>;
  if (e.verdict === "pass") return <span className="chip ok"><Icon n="check" />Passed</span>;
  if (e.verdict === "reject") return <span className="chip bad"><Icon n="x" />Rejected · not applied</span>;
  if (e.status === "running") return <span className="chip">Reviewer is checking…</span>;
  if (e.status === "error" || e.outcome === "review-failed") return <span className="chip ghost">Review failed</span>;
  return <span className="chip ghost">Unreviewed</span>;
}

function What({ e }: { e: Event }) {
  if (e.what) return <div className="what">{e.what}</div>;
  if (e.status === "running") return <div className="what none">The reviewer is writing a summary…</div>;
  if (e.kind === "instructions") return <div className="what none">{e.files[0] ?? "Instruction file"} changed</div>;
  return <div className="what none">No summary yet — it appears after the review</div>;
}

type Feedback = NonNullable<NonNullable<Event["calib"]>["feedback"]>;

function CalibBox({ e }: { e: Event }) {
  const api = useApi();
  const c = e.calib!;
  const [fb, setFb] = useState<Feedback | null>(c.feedback);
  const [comment, setComment] = useState(c.feedback?.comment ?? "");
  const [msg, setMsg] = useState<{ t: string; err?: boolean } | null>(null);
  const save = (f: Feedback) => {
    setMsg({ t: "saving…" });
    api.call("feedback", { reviewId: c.review_id, verdict: f.verdict, comment: f.comment }).then(
      () => {
        setFb(f);
        setMsg({ t: "saved" });
      },
      (err: unknown) => setMsg({ t: `not saved: ${err}`, err: true }),
    );
  };
  const verdict = fb?.verdict ?? null;
  const pick = (v: "right" | "wrong") => save({ verdict: verdict === v ? null : v, comment: comment || null });
  const decision =
    c.status === "running" ? "is checking…" : c.status !== "done" ? "failed" : c.verdict === "pass" ? "would pass" : "would reject";
  return (
    <div className={`note ${c.status !== "done" ? "" : c.verdict === "pass" ? "ok" : "bad"}`}>
      <div className="who">
        <Icon n="rev" />
        Reviewer v{c.version} {decision}
        {c.rule ? ` · ${c.rule}` : ""}
        {msg && <span className={`sv ${msg.err ? "err" : ""}`}>{msg.t}</span>}
      </div>
      {c.note}
      {c.status === "done" && (
        <>
          <div className="lbrow" style={{ marginTop: 10 }}>
            <button className={`chip ${verdict === "right" ? "ok" : ""}`} onClick={() => pick("right")}>
              <Icon n="check" />
              Reviewer is right
            </button>
            <button className={`chip ${verdict === "wrong" ? "bad" : ""}`} onClick={() => pick("wrong")}>
              <Icon n="x" />
              Reviewer is wrong
            </button>
          </div>
          <textarea
            placeholder="What is wrong with the decision or the reasoning"
            value={comment}
            rows={2}
            onChange={(ev) => {
              setComment(ev.target.value);
              setMsg(null);
            }}
            onBlur={() => comment !== (fb?.comment ?? "") && save({ verdict, comment: comment || null })}
          />
        </>
      )}
    </div>
  );
}

export function ChangeCard({ e, showSkill = true, defaultOpen = false }: { e: Event; showSkill?: boolean; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const ref = useRef<HTMLDetailsElement>(null);
  const where = e.where || e.files.join(", ");
  const target =
    e.kind === "memory" && e.memory ? (
      <Link className="sklink" to={`memory/${encodeURIComponent(e.memory)}`}>
        Memory · {e.memoryLabel}
      </Link>
    ) : e.kind === "memory" ? (
      <span className="sklink">Memory</span>
    ) : showSkill && e.skill ? (
      <Link className="sklink" to={`skill/${encodeURIComponent(e.skill)}`}>
        {e.skill}
      </Link>
    ) : null;
  const hasNote = e.kind === "note" ? !!e.body : !!(e.note || e.verdict);
  return (
    <details
      ref={ref}
      open={defaultOpen}
      className={`fe ${e.verdict === "reject" ? "bad" : ""}`}
      onToggle={() => setOpen(!!ref.current?.open)}
    >
      <summary>
        <span className={`vd ${vcls(e)}`} />
        <div style={{ minWidth: 0 }}>
          <What e={e} />
          <div className="w3">
            <span className="w">
              <span className="lab">Where</span>
              {target}
              {target && where && <span className="sep">›</span>}
              {where}
            </span>
            <span className="w">
              <span className="lab">Who</span>
              <Who e={e} />
            </span>
          </div>
        </div>
        <div className="fe-r">
          <span className="t" title={abs(e.ts)}>
            {showSkill ? time(e.ts) : rel(e.ts)}
          </span>
          {(e.verdict === "reject" || e.outcome || e.kind === "note" || !showSkill) && <Verdict e={e} />}
          {e.calib?.status === "done" && (
            <span className={`chip ${e.calib.verdict === "pass" ? "ok" : "bad"}`}>
              <Icon n="rev" />v{e.calib.version}: {e.calib.verdict === "pass" ? "passed" : "rejected"}
            </span>
          )}
          {e.kind !== "note" && (
            <span className="stat">
              <span className="a">+{e.add}</span>
              <span className="d">−{e.rem}</span>
            </span>
          )}
        </div>
      </summary>
      {hasNote && e.kind === "note" && (
        <div className="note">
          <div className="who">
            <Icon n="bot" />
            Curator · belongs outside memory and skills
          </div>
          <pre className="src">{e.body}</pre>
        </div>
      )}
      {hasNote && e.kind !== "note" && (
        <div className={`note ${vcls(e)}`}>
          <div className="who">
            <Icon n="rev" />
            {e.status === "error" ? "Reviewer failed" : `Reviewer${e.rule ? ` · ${e.rule}` : ""}`}
          </div>
          {e.note}
        </div>
      )}
      {open && e.calib && <CalibBox e={e} />}
      {open && e.kind !== "note" && <Diffs e={e} />}
    </details>
  );
}

export function dayKey(ts: number) {
  const d = new Date(ts);
  const today = new Date(new Date().toDateString());
  const diff = Math.round((+today - +new Date(d.toDateString())) / 864e5);
  return diff === 0
    ? "Today"
    : diff === 1
      ? "Yesterday"
      : d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
}
