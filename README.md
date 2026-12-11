# skillwatch

A [bb](https://getbb.app) plugin that watches what agents write to bb memory and to skills, has an agent reviewer check
every such write before it lands, and runs a daily curator that keeps memory and skills clean on its own.

Agents learn as they work: they keep adding memory entries and patching skills. Left alone, that turns into noise:
one-off details, incident stories, lessons filed in the wrong home, duplicates and contradictions. skillwatch gives you:

- **A feed**: the Skillwatch page in bb's sidebar lists every memory and skill write across all projects and providers:
  what changed, where, which thread wrote it, with a diff and the reviewer's note. The sidebar badge counts new events
  since your last visit.
- **Review like a merge request**: drag over line numbers in a diff (or Shift-click) or comment on the whole change,
  then start a thread on that comment right away or add it to a review and start one thread on all of them. The thread
  gets each write, the reviewer's verdict, the quoted lines and your comments.
- **A reviewer**: every write goes to a one-shot hidden bb thread that only reads and answers `pass` or `reject` by the
  rules in [`rules.md`](rules.md). A rejection reaches the writing agent as the tool error, with a quote, the rule and
  a minimal alternative.
- **A safety net**: writes that bypassed the hook are reviewed after the fact; a rejected one is rolled back and the
  writing thread is told why.
- **A curator**: once a day a hidden thread reads the user's corrections and the day's memory writes, fixes memory and
  skills itself through the same reviewer, and puts lessons that belong in a repository into the feed as notes.
- **Publisher protection**: skills installed with [`npx skills`](https://github.com/vercel-labs/skills) into
  `~/.agents/skills` cannot be edited by agents.
- **Calibration**: rerun the reviewer over a fixed set of real writes, rate its decisions, tune `rules.md`, compare
  versions and models.

The page writes nothing except your calibration ratings. You read; agents and the curator write.

## How it works

```
agent tool call ──► PreToolUse hook (guard.mjs) in Claude Code, Codex, Antigravity
                     ├─ not a memory or skill write          ──► allow
                     ├─ publisher skill                      ──► deny
                     ├─ the reviewer's own thread            ──► deny
                     └─ POST /api/v1/plugins/skillwatch/http/hook ──► hidden reviewer thread ──► pass / reject

memory_history (memory plugin) ─┐
skill directories (snapshots) ──┼─► feed ──► writes without a live review ──► retro review ──► reject: roll back, tell the thread
AGENTS.md and similar files ────┘
```

The plugin keeps its state in `~/.bb/plugins/skillwatch/data.db`. When the plugin is down, the hook lets writes
through and the feed reviews them after the fact.

## Install

```bash
bb plugin install git:https://github.com/hakastein/skillwatch.git
bb skillwatch hooks install
```

`hooks install` copies `guard.mjs` to `~/.bb/plugins/skillwatch/` and adds a `PreToolUse` entry to
`~/.claude/settings.json`, `~/.codex/hooks.json` and `~/.gemini/config/hooks.json`, keeping a `.skillwatch-backup` of
each file. Codex runs a new hook only after it is trusted, so the command also writes the trust entry to
`~/.codex/config.toml`. `bb skillwatch hooks uninstall` removes the entries.

## Settings

`bb plugin config skillwatch`, or Settings → Installed plugins:

| Setting | Default |
|---|---|
| `reviewerProvider`, `reviewerModel`, `reviewerReasoning` | `claude-code`, `claude-sonnet-5-5`, `high` |
| `reviewTimeoutSec` | `240` |
| `language` | `Russian`: summaries and notes in the feed; the writing agent gets its note in English |
| `rulesPath` | empty: the plugin's `rules.md` |
| `skillRoots` | `~/.bb/skills`, `~/work/macrocrm/skills` |
| `publisherRoots` | `~/.agents/skills` |
| `instructionFiles` | `~/.bb/AGENTS.md`, `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.gemini/GEMINI.md` |
| `project` | empty: Personal; the project of the reviewer and curator threads |
| `curatorEnabled`, `curatorModel`, `curatorReasoning` | `true`, `claude-opus-5-5`, `high`; daily at 07:00 server time |

A change to the rules, model, reasoning or language makes a new reviewer version for calibration.

## Commands

| Command | Does |
|---|---|
| `bb skillwatch status` | hook status and event counts |
| `bb skillwatch hooks status\|install\|uninstall` | manage the hooks |
| `bb skillwatch note --title T --body B` | add a lesson that belongs in a repository to the feed |
| `bb skillwatch curate [--backlog thr_a,thr_b]` | run the curator now; `--backlog` hands it older report threads to finish |
| `bb skillwatch calibrate queue [--size N]` | add N real writes to the calibration set |
| `bb skillwatch calibrate run [--model M --provider P --reasoning R]` | run a reviewer version over the set |

### Tuning the reviewer

1. `calibrate queue` builds a calibration set from your own history.
2. `calibrate run` runs the current rules and model over it.
3. On the Calibration page rate each decision "right" or "wrong" and say what is off.
4. Have an agent rewrite `rules.md` from your ratings, run `calibrate run` again and compare.

## Development

```bash
npm install
npx tsc
npm test
bb plugin install . && bb plugin dev
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
