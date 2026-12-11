# Changelog

## 0.2.0

skillwatch is a bb plugin now; Hermes support is gone.

- Feed page in bb's sidebar: every bb memory and skill write across projects and providers, with diffs, reviewer notes,
  thread links, skill and memory history, and a badge for new events.
- Comment on selected diff lines or a whole change and start a thread right away, or collect comments into a review
  and start one thread on all of them; the feed no longer asks for fine/junk ratings.
- Reviewer runs as a hidden one-shot bb thread; PreToolUse hooks for Claude Code, Codex and Antigravity send it every
  memory and skill write, and `bb skillwatch hooks install` sets them up.
- Writes that bypassed the hook are reviewed after the fact; rejected ones are rolled back and the writing thread is
  told why.
- Daily curator thread fixes memory and skills on its own and notes lessons that belong in repositories.
- `rules.md` rewritten for bb memory, skills, shared company skills and repositories.

## 0.1.0

First public version.

- Window with a live change feed across all Hermes profiles (Windows, Linux, WSL), skill pages with history and
  current files, memory pages, reviewer rules.
- Reviewer: a one-shot Hermes run per `skill_manage` / `memory` write, verdict `pass` / `reject` with a summary and a
  note; configurable provider, model, reasoning and output language.
- Hook blocking edits of publisher skills in `~/.agents/skills` and any write from the reviewer's own session.
- Calibration: a set of real edits, versioned reviewer runs, rating of decisions in the window.
