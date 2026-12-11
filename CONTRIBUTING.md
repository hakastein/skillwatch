# Contributing

Issues and pull requests are welcome on GitHub.

## Scope

skillwatch observes and reviews what agents in bb write to memory and skills, and curates them. The page is for
reading; features that turn it into a skill editor or installer are out of scope.

## Checks

```bash
npm install
npx tsc
npm test
bb plugin build
```

All must pass before a PR. Tests check behaviour at a real boundary (the hook payloads of each provider, the verdict
format); a test that would still pass with the feature broken is not worth adding.

## Rules

- `hook/guard.mjs` stays dependency-free and lets tool calls through on any failure.
- The reviewer judges text; code does not. Change the rules in `rules.md`, and back a change with a `calibrate run`
  compared against the previous version.
- If you change what the reviewer receives, bump `CONTEXT_REV` in `src/reviewer.ts`.
- Keep commits focused and describe the user-visible change in the PR.

## Releases

The maintainer tags releases. Every tag gets a section in [CHANGELOG.md](CHANGELOG.md).
