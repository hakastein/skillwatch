# Working on skillwatch

- Start with `README.md`. skillwatch is a bb plugin: `server.ts` wires `src/`, `app.tsx` and `ui/` are the page,
  `hook/guard.mjs` is the PreToolUse hook the providers run.
- The page keeps the UX of the original skillwatch window (feed of inline change cards, day timeline, skill sidebar);
  change it only when the owner asks.
- The page writes nothing except the user's calibration ratings; Start thread only opens bb's composer. Memory, skills and `rules.md` change through agents and the curator.
- Publisher skills (`~/.agents/skills`) are never edited; they are updated with their installer when the user asks.
- `hook/guard.mjs` has no dependencies and lets the tool call through on any failure; the feed then reviews the write
  after the fact.
- Only the reviewer agent judges the text of a write, by `rules.md`; code only decides which tool calls are writes
  (`src/guard.ts`, covered by `tests/guard.test.ts`).
- Changing what the reviewer receives means bumping `CONTEXT_REV` in `src/reviewer.ts`: it is a new version for
  calibration.
- Source files import each other with the `.ts` extension, and classes declare fields explicitly: `npm test` runs them
  through Node's type stripping.
- Every tag gets a section in `CHANGELOG.md`.
