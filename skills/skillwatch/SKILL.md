---
name: skillwatch
description: Use when a memory or skill write fails with "The skillwatch reviewer rejected this write", when a skillwatch message says a write was reverted, or when a lesson belongs in a repository rather than in memory or a skill.
---

- Every `bb memory add|update|forget`, `bb skill update|delete` and file write under the skill directories goes through the skillwatch reviewer. A rejection arrives as the tool error with a quote, the violated rule and an alternative: rewrite the write as the note says, move it to the home it names, or drop it. Sending the same write again unchanged is rejected again.
- A `[skillwatch]` message saying a write was reverted means the write bypassed the hook and was rejected after the fact. Do not restore it unchanged; follow the note.
- A lesson whose home is a repository's `AGENTS.md`, `~/.bb/skill-sources/agent-tools` or code goes to the feed instead of memory: `bb skillwatch note --title "<repository or skill: lesson>" --body "<file and the ready text of the change>"`.
- Skills in `~/.agents/skills` belong to their publisher; writes there are blocked.
