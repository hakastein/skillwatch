import { Fragment, useMemo, useState, type MouseEvent } from "react";
import { structuredPatch } from "diff";
import type { FileDiff } from "./data";

export type Row = { kind: " " | "+" | "-"; old: number | null; new: number | null; text: string } | { kind: "gap"; hidden: number };
export type Line = Extract<Row, { kind: " " | "+" | "-" }>;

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

export function wholeChange(d: FileDiff): Line[] {
  return buildRows(d.before, d.after, false).filter((r): r is Line => r.kind !== "gap");
}

export function rangeLabel(lines: Line[]): string {
  const nums = lines.map((l) => l.new ?? l.old).filter((x): x is number => x !== null);
  if (nums.length === 0) return "";
  const lo = Math.min(...nums);
  const hi = Math.max(...nums);
  return lo === hi ? `line ${lo}` : `lines ${lo}–${hi}`;
}

export function DiffView({ d, onStart }: { d: FileDiff; onStart: (file: string, lines: Line[] | null) => void }) {
  const [full, setFull] = useState(false);
  const rows = useMemo(() => buildRows(d.before, d.after, full), [d.before, d.after, full]);
  const [anchor, setAnchor] = useState<number | null>(null);
  const [focus, setFocus] = useState<number | null>(null);
  const lo = anchor === null ? -1 : Math.min(anchor, focus ?? anchor);
  const hi = anchor === null ? -1 : Math.max(anchor, focus ?? anchor);
  const selected = rows.slice(lo, hi + 1).filter((r): r is Line => r.kind !== "gap");
  const pick = (i: number) => (ev: MouseEvent) => {
    ev.preventDefault();
    if (ev.shiftKey && anchor !== null) setFocus(i);
    else if (anchor === i && focus === null) setAnchor(null);
    else {
      setAnchor(i);
      setFocus(null);
    }
  };
  const clear = () => {
    setAnchor(null);
    setFocus(null);
  };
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
          <button className="chip" onClick={() => onStart(d.file, null)}>
            Start thread
          </button>
        </span>
      </div>
      {rows.length === 0 ? (
        <div className="loading">No textual change.</div>
      ) : (
        <table className="dv">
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
                  <tr className={`${r.kind === "+" ? "add" : r.kind === "-" ? "del" : ""} ${i >= lo && i <= hi ? "sel" : ""}`}>
                    <td className="ln" onMouseDown={pick(i)} title="Select; Shift-click to extend">
                      {r.old ?? ""}
                    </td>
                    <td className="ln" onMouseDown={pick(i)} title="Select; Shift-click to extend">
                      {r.new ?? ""}
                    </td>
                    <td className="sg">{r.kind === " " ? "" : r.kind}</td>
                    <td className="tx">{r.text}</td>
                  </tr>
                  {i === hi && selected.length > 0 && (
                    <tr className="selbar">
                      <td colSpan={4}>
                        <button className="chip act" onClick={() => onStart(d.file, selected)}>
                          Start thread on {rangeLabel(selected)}
                        </button>
                        <button className="linkbtn" onClick={clear}>
                          Clear
                        </button>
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

