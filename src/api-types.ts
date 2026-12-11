export type SkillKind = "shared" | "publisher" | "project" | "local";

export type Skill = {
  name: string;
  dir: string;
  description: string;
  kind: SkillKind;
  group: string;
  path: string;
  changes: number;
  rejected: number;
};

export type Feedback = { verdict: "right" | "wrong" | null; comment: string | null };

export type Calib = {
  review_id: number;
  version: number;
  status: string;
  verdict: "pass" | "reject" | null;
  what: string | null;
  note: string | null;
  rule: string | null;
  feedback: Feedback | null;
};

export type Event = {
  key: string;
  ts: number;
  kind: "skill" | "memory" | "instructions" | "note";
  skill: string | null;
  memory: string | null;
  memoryLabel: string | null;
  actor: string;
  threadId: string | null;
  threadTitle: string | null;
  project: string | null;
  applied: boolean;
  outcome: string | null;
  status: "running" | "done" | "error" | "unreviewed";
  verdict: "pass" | "reject" | null;
  what: string | null;
  where: string | null;
  note: string | null;
  rule: string | null;
  add: number;
  rem: number;
  files: string[];
  path: string | null;
  body: string | null;
  calib: Calib | null;
};

export type FileDiff = { file: string; before: string; after: string; missing?: boolean };

export type Tree = {
  skills: Skill[];
  memories: { key: string; label: string; count: number }[];
  feed_total: number;
  calib_todo: number;
};

export type Feed = { total: number; events: Event[]; summary: { pass: number; reject: number; unreviewed: number } };
export type SkillDetail = { name: string; skill: Skill | null; files: { path: string; text: string | null }[]; history: Event[] };
export type MemoryEntry = { id: string; name: string; summary: string; details: string; kind: string; pinned: boolean };
export type Memory = { key: string; label: string; entries: MemoryEntry[]; history: Event[] };
export type Rules = {
  text: string;
  path: string;
  review_on: boolean;
  stats: { pass: number; reject: number; by_rule: Record<string, number> };
};
export type Version = {
  version: number;
  ts: number;
  config: { providerId?: string; model?: string; reasoningLevel?: string };
  total: number;
  pass: number;
  reject: number;
  errors: number;
  median_s: number | null;
  p90_s: number | null;
  right: number;
  wrong: number;
};
export type Calibration = { events: Event[]; todo: number; versions: Version[] };

export type Draft = {
  id: string;
  key: string;
  title: string;
  header: string;
  file: string;
  range: string;
  anchor: string;
  lines: string | null;
  comment: string;
  ts: number;
};
export type NewDraft = Omit<Draft, "id" | "ts">;
