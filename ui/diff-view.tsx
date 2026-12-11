import { Fragment, useEffect, useMemo, useState, type MouseEvent } from "react";
import { structuredPatch } from "diff";
import type { Draft, FileDiff } from "./data";

export type Row = { kind: " " | "+" | "-"; old: number | null; new: number | null; text: string } | { kind: "gap"; hidden: number };
export type Line = Extract<Row, { kind: " " | "+" | "-" }>;
export type Selection = { file: string; range: string; anchor: string; lines: string | null };
export type SubmitMode = "now" | "review";

function buildRows(before: string, after: string, full: boolean): Row[] {
  const patch = structuredPatch("a", "b", before, after, "", "", { context: full ? Number.MAX_SAFE_INTEGER : 3 });
  const rows: Row[] = [];
  let shownOld = 0;
  for (const hunk of patch.hunks) {
    if (hunk.oldStart - 1 > shownOld) rows.push({ kind: "gap", hidden: hunk.oldStart - 1 - shownOld });
    let o = hunk.oldStart;
    let n = hunk.newStart;
    for (const raw of hunk.lines) {
      const sign = raw[0];
      const text = raw.slice(1);
      if (sign === "\\") continue;
      if (sign === "+") rows.push({ kind: "+", old: null, new: n++, text });
      else if (sign === "-") rows.push({ kind: "-", old: o++, new: null, text });
      else rows.push({ kind: " ", old: o++, new: n++, text });
    }
    shownOld = o - 1;
  }
  const total = before === "" ? 0 : before.split("\n").length;
  if (rows.length > 0 && total > shownOld) rows.push({ kind: "gap", hidden: total - shownOld });
  return rows;
}

const anchorOf = (l: Line) => (l.new !== null ? `n${l.new}` : `o${l.old}`);
const diffText = (lines: Line[]) => lines.map((l) => `${l.kind}${l.text}`).join("\n");

function rangeLabel(lines: Line[]): string {
  const nums = lines.map((l) => l.new ?? l.old).filter((x): x is number => x !== null);
  const lo = Math.min(...nums);
  const hi = Math.max(...nums);
  return lo === hi ? `line ${lo}` : `lines ${lo}–${hi}`;
}

function CommentForm({ onSubmit, onCancel }: { onSubmit: (mode: SubmitMode, comment: string) => void; onCancel: () => void }) {
  const [comment, setComment] = useState("");
  return (
    <div className="cform">
      <textarea
        autoFocus
        rows={3}
        placeholder="Comment for the thread"
        value={comment}
        onChange={(ev) => setComment(ev.target.value)}
        onKeyDown={(ev) => {
          if (ev.key === "Escape") onCancel();
          if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey) && comment.trim()) onSubmit("review", comment);
        }}
      />
      <div className="cform-row">
        <button className="btn primary" disabled={!comment.trim()} onClick={() => onSubmit("review", comment)}>
          Add to review
        </button>
        <button className="btn" disabled={!comment.trim()} onClick={() => onSubmit("now", comment)}>
          Start thread
        </button>
        <button className="linkbtn" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function Pending({ draft, onRemove }: { draft: Draft; onRemove: (id: string) => void }) {
  return (
    <div className="pend">
      <div className="pend-hd">
        <span className="chip warnchip">Pending</span>
        <span>{draft.range}</span>
        <button className="linkbtn" onClick={() => onRemove(draft.id)}>
          Delete
        </button>
      </div>
      {draft.comment.trim() && <div className="pend-tx">{draft.comment}</div>}
    </div>
  );
}

export function DiffView({
  d,
  drafts,
  onSubmit,
  onRemove,
}: {
  d: FileDiff;
  drafts: Draft[];
  onSubmit: (mode: SubmitMode, sel: Selection, comment: string) => void;
  onRemove: (id: string) => void;
}) {
  const [full, setFull] = useState(false);
  const rows = useMemo(() => buildRows(d.before, d.after, full), [d.before, d.after, full]);
  const [anchor, setAnchor] = useState<number | null>(null);
  const [focus, setFocus] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [form, setForm] = useState<"lines" | "all" | null>(null);
  useEffect(() => {
    if (!dragging) return;
    const up = () => {
      setDragging(false);
      setForm("lines");
    };
    window.addEventListener("mouseup", up, { once: true });
    return () => window.removeEventListener("mouseup", up);
  }, [dragging]);
  useEffect(() => {
    setAnchor(null);
    setFocus(null);
    setForm(null);
  }, [full]);
  const lo = anchor === null ? -1 : Math.min(anchor, focus ?? anchor);
  const hi = anchor === null ? -1 : Math.max(anchor, focus ?? anchor);
  const selected = rows.slice(lo, hi + 1).filter((r): r is Line => r.kind !== "gap");
  const reset = () => {
    setAnchor(null);
    setFocus(null);
    setForm(null);
  };
  const down = (i: number) => (ev: MouseEvent) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    if (ev.shiftKey && anchor !== null) {
      setFocus(i);
      setForm("lines");
      return;
    }
    setAnchor(i);
    setFocus(i);
    setForm(null);
    setDragging(true);
  };
  const submit = (mode: SubmitMode, comment: string) => {
    const lines = form === "all" ? rows.filter((r): r is Line => r.kind === "+" || r.kind === "-") : selected;
    if (lines.length === 0 && form !== "all") return;
    onSubmit(
      mode,
      {
        file: d.file,
        range: form === "all" ? "whole change" : rangeLabel(lines),
        anchor: form === "all" ? "all" : anchorOf(lines[lines.length - 1]!),
        lines: lines.length > 0 ? diffText(lines) : null,
      },
      comment,
    );
    reset();
  };
  const at = (row: Row) => (row.kind === "gap" ? [] : drafts.filter((x) => x.anchor === anchorOf(row)));
  const whole = drafts.filter((x) => x.anchor === "all");
  return (
    <div className="df">
      <div className="fh">
        <span className="mono">{d.file}</span>
        {d.missing && <span className="warn">part of the content is unavailable</span>}
        <span className="fh-actions">
          {rows.some((r) => r.kind === "gap") || full ? (
            <button className="linkbtn" onClick={() => setFull(!full)}>
              {full ? "Changes only" : "Whole file"}
            </button>
          ) : null}
          <button
            className="linkbtn"
            onClick={() => {
              setAnchor(null);
              setFocus(null);
              setForm("all");
            }}
          >
            Comment on the whole change
          </button>
        </span>
      </div>
      {(form === "all" || whole.length > 0) && (
        <div className="whole">
          {whole.map((x) => (
            <Pending key={x.id} draft={x} onRemove={onRemove} />
          ))}
          {form === "all" && <CommentForm onSubmit={submit} onCancel={reset} />}
        </div>
      )}
      {rows.length === 0 ? (
        <div className="loading">No textual change.</div>
      ) : (
        <table className={`dv ${dragging ? "dragging" : ""}`}>
          <colgroup>
            <col className="c-ln" />
            <col className="c-ln" />
            <col className="c-sg" />
            <col />
          </colgroup>
          <tbody>
            {rows.map((r, i) =>
              r.kind === "gap" ? (
                <tr key={i} className="gap" onClick={() => setFull(true)}>
                  <td colSpan={4}>
                    ⋯ {r.hidden} unchanged {r.hidden === 1 ? "line" : "lines"}
                  </td>
                </tr>
              ) : (
                <Fragment key={i}>
                  <tr
                    className={`${r.kind === "+" ? "add" : r.kind === "-" ? "del" : ""} ${i >= lo && i <= hi ? "sel" : ""}`}
                    onMouseEnter={() => dragging && setFocus(i)}
                  >
                    <td className="ln" onMouseDown={down(i)}>
                      {r.old ?? ""}
                    </td>
                    <td className="ln" onMouseDown={down(i)}>
                      {r.new ?? ""}
                    </td>
                    <td className="sg" onMouseDown={down(i)}>
                      <span className="sgn">{r.kind === " " ? "" : r.kind}</span>
                      <span className="plus" title="Comment on this line; drag to select more">
                        +
                      </span>
                    </td>
                    <td className="tx">{r.text}</td>
                  </tr>
                  {at(r).length > 0 && (
                    <tr className="drafts">
                      <td colSpan={4}>
                        {at(r).map((x) => (
                          <Pending key={x.id} draft={x} onRemove={onRemove} />
                        ))}
                      </td>
                    </tr>
                  )}
                  {i === hi && form === "lines" && selected.length > 0 && (
                    <tr className="formrow">
                      <td colSpan={4}>
                        <div className="formlabel">Comment on {rangeLabel(selected)}</div>
                        <CommentForm onSubmit={submit} onCancel={reset} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ),
            )}
          </tbody>
        </table>
      )}
    </div>
  );
}
