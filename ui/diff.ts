type Op = { t: " " | "-" | "+"; s: string };

const CONTEXT = 3;
const DP_LIMIT = 4_000_000;

function lineOps(a: string[], b: string[]): Op[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const head: Op[] = a.slice(0, start).map((s) => ({ t: " ", s }));
  const tail: Op[] = a.slice(endA).map((s) => ({ t: " ", s }));
  const x = a.slice(start, endA);
  const y = b.slice(start, endB);
  const n = x.length;
  const m = y.length;
  const mid: Op[] = [];
  if (n * m > DP_LIMIT) {
    // Huge changed region: a full LCS table would cost too much memory.
    for (const s of x) mid.push({ t: "-", s });
    for (const s of y) mid.push({ t: "+", s });
  } else {
    const w = m + 1;
    const lcs = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * w + j] =
          x[i] === y[j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (x[i] === y[j]) {
        mid.push({ t: " ", s: x[i]! });
        i++;
        j++;
      } else if (lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!) {
        mid.push({ t: "-", s: x[i++]! });
      } else {
        mid.push({ t: "+", s: y[j++]! });
      }
    }
    while (i < n) mid.push({ t: "-", s: x[i++]! });
    while (j < m) mid.push({ t: "+", s: y[j++]! });
  }
  return [...head, ...mid, ...tail];
}

const split = (text: string) => (text === "" ? [] : text.replace(/\n$/, "").split("\n"));

/** Unified patch for one file; empty string when the texts are equal. */
export function unifiedDiff(before: string, after: string, path: string): string {
  const ops = lineOps(split(before), split(after));
  if (!ops.some((op) => op.t !== " ")) return "";
  const keep = new Array<boolean>(ops.length).fill(false);
  ops.forEach((op, i) => {
    if (op.t === " ") return;
    for (let k = Math.max(0, i - CONTEXT); k <= Math.min(ops.length - 1, i + CONTEXT); k++) keep[k] = true;
  });
  const out = [`--- ${before === "" ? "/dev/null" : `a/${path}`}`, `+++ ${after === "" ? "/dev/null" : `b/${path}`}`];
  let oldLine = 1;
  let newLine = 1;
  let i = 0;
  while (i < ops.length) {
    if (!keep[i]) {
      if (ops[i]!.t !== "+") oldLine++;
      if (ops[i]!.t !== "-") newLine++;
      i++;
      continue;
    }
    const hunkOld = oldLine;
    const hunkNew = newLine;
    const body: string[] = [];
    let oldCount = 0;
    let newCount = 0;
    while (i < ops.length && keep[i]) {
      const op = ops[i]!;
      body.push(op.t + op.s);
      if (op.t !== "+") oldCount++;
      if (op.t !== "-") newCount++;
      i++;
    }
    oldLine += oldCount;
    newLine += newCount;
    out.push(`@@ -${oldCount === 0 ? hunkOld - 1 : hunkOld},${oldCount} +${newCount === 0 ? hunkNew - 1 : hunkNew},${newCount} @@`, ...body);
  }
  return out.join("\n") + "\n";
}
