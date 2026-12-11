import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { useRealtime } from "@get-bb/plugin-sdk/app";
import { type Draft, type Event, type NewDraft, useApi } from "./data";

function useDraftState() {
  const api = useApi();
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [tick, setTick] = useState(0);
  useRealtime("drafts", () => setTick((t) => t + 1));
  useEffect(() => {
    api.call("drafts", null).then(setDrafts, () => undefined);
  }, [tick]);
  return {
    drafts,
    add: (draft: NewDraft) => api.call("draftAdd", draft).then(() => setTick((t) => t + 1)),
    remove: (id: string) => api.call("draftRemove", { id }).then(() => setTick((t) => t + 1)),
    clear: () => api.call("draftClear", null).then(() => setTick((t) => t + 1)),
  };
}

export function eventHeader(e: Event): string {
  const target = e.kind === "memory" ? `memory › ${e.memoryLabel ?? ""} › ${e.files[0] ?? ""}` : `${e.skill ?? ""} › ${e.files.join(", ")}`;
  const who = e.actor === "curator" ? "the curator" : e.threadId ? `@thread:${e.threadId}` : "outside a thread";
  const review = e.verdict
    ? `Reviewer: ${e.verdict}${e.rule ? ` · ${e.rule}` : ""}${e.outcome ? ` (${e.outcome})` : ""}. ${e.note ?? ""}`
    : "Reviewer: no verdict.";
  return [`Where: ${target}${e.path ? ` (${e.path})` : ""}`, `Written by: ${who}`, review].join("\n");
}

const INTRO =
  "The user commented on writes to bb memory and skills in the skillwatch feed. Each comment below the quoted lines is the user's request about them.";

function section(d: Pick<Draft, "range" | "lines" | "comment" | "file">): string {
  return [
    `${d.file}, ${d.range}:`,
    ...(d.lines !== null ? ["```diff", d.lines, "```"] : []),
    d.comment.trim(),
  ]
    .filter((x) => x !== "")
    .join("\n");
}

export function singlePrompt(draft: NewDraft): string {
  return [INTRO, "", `Skillwatch write: ${draft.title}`, draft.header, "", section(draft), ""].join("\n");
}

export function reviewPrompt(drafts: Draft[]): string {
  const byKey = new Map<string, Draft[]>();
  for (const d of [...drafts].sort((a, b) => a.ts - b.ts)) byKey.set(d.key, [...(byKey.get(d.key) ?? []), d]);
  const parts = [INTRO, "", `Skillwatch review: ${drafts.length} ${drafts.length === 1 ? "comment" : "comments"} on ${byKey.size} ${byKey.size === 1 ? "write" : "writes"}.`];
  let i = 0;
  for (const group of byKey.values()) {
    parts.push("", `## ${++i}. ${group[0]!.title}`, group[0]!.header);
    for (const d of group) parts.push("", section(d));
  }
  parts.push("", "");
  return parts.join("\n");
}

type Review = ReturnType<typeof useDraftState>;
const ReviewContext = createContext<Review | null>(null);

export function ReviewProvider({ children }: { children: ReactNode }) {
  return <ReviewContext.Provider value={useDraftState()}>{children}</ReviewContext.Provider>;
}

export function useReview(): Review {
  const review = useContext(ReviewContext);
  if (!review) throw new Error("useReview outside ReviewProvider");
  return review;
}
