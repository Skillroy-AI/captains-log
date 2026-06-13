# Captain's Log

A PoC CLI that reads your local Claude Code history (`~/.claude/projects/*.jsonl`) and produces a
narrative summary of the work you accomplished over a timeframe — with a section dedicated to the
**human ↔ AI collaboration moments**: course-corrections, dead ends, error→fix arcs, and the steers
that changed an outcome. Optionally drafts a LinkedIn post about one of those stories.

Transcript-format parsing informed by [matt1398/claude-devtools](https://github.com/matt1398/claude-devtools).

## Quickstart

```sh
npm install

# See what sessions are in range (no LLM call)
npm run list -- --days 30

# Generate the summary for the last 7 days
npm run summarize -- --days 7

# A specific range, with a LinkedIn draft, written to a chosen file
npm run summarize -- --since 2026-05-01 --until 2026-06-10 --linkedin --out out/may.md
```

> Generated reports quote verbatim from your transcripts (which can contain secrets, IDs, and
> personal context), so they're git-ignored by default — run the tool to produce your own. See
> **Privacy notes** below before sharing any output.

## How it works

1. **Scan** — finds main-session transcripts under `~/.claude/projects/` (subagent transcripts are
   counted per session, not double-parsed).
2. **Parse** — streams each `.jsonl`, separating real human prompts from synthetic entries (tool
   results, `<command-name>` invocations, command output, system reminders), summing tool usage,
   files edited, errors, interruptions (Esc), tokens, and active time (gaps > 30 min don't count).
3. **Dedupe** — resumed/forked conversations are full copies of their history; threads sharing a
   first-message UUID are collapsed to the latest one (the fork count is kept as a signal — retries
   are part of the story). Headless `claude -p` runs (including this tool's own) are excluded.
4. **Digest** — per session, extracts the excerpts most likely to show collaboration: the opening
   request, mid-session **corrections** (the human steering), tool **errors**, **resolution**
   explanations ("the root cause was…"), and the final outcome. Capped to a char budget.
5. **Narrate** — feeds the digest to Claude with instructions to write the summary, the
   challenges/collaboration vignettes (grounded, quotes verbatim, no invention), and optionally the
   LinkedIn draft. A stats appendix is computed locally and attached.

### Engines

| Engine | How | Needs |
| --- | --- | --- |
| `cli` (default) | shells out to `claude -p` | Claude Code installed + logged in. No API key. |
| `api` | `@anthropic-ai/sdk`, streaming, `claude-opus-4-8` default | `ANTHROPIC_API_KEY` |

The `cli` engine is why this works unchanged on another machine/account (e.g. a work laptop):
whoever is logged into Claude Code there is who generates the summary.

## Options (`summarize`)

| Flag | Meaning |
| --- | --- |
| `--days <n>` | look back N days (default 7; ignored if `--since` given) |
| `--since/--until <YYYY-MM-DD>` | explicit range |
| `--claude-dir <path>` | Claude data dir (default `$CLAUDE_CONFIG_DIR` or `~/.claude`) |
| `-P, --project <name>` | only projects matching substring (repeatable) |
| `-o, --out <file>` | output path (default `out/captains-log-<range>.md`) |
| `-m, --model <model>` | summary model (default: your `claude` CLI default) |
| `--engine cli\|api` | see above |
| `--linkedin` | include a LinkedIn post draft |
| `--audience internal\|public` | `public` instructs redaction of names/codenames/paths |
| `--no-llm` | emit the raw digest markdown only (free, instant) |
| `--dump-digest` | also write the exact LLM prompt next to the output |
| `--include-trivial` | include prompt-less / headless sessions |
| `--max-digest-chars <n>` | digest budget fed to the model (default 60000) |

`list` accepts the same range/filter flags.

## Privacy notes — read before posting anywhere

- Transcripts can contain **secrets, tokens, IDs, and personal context** that you typed or that
  tools printed. The digest quotes from them.
- With the default `cli` engine, the digest is only sent through your own Claude account; with
  `api`, through your API org.
- `--audience public` tells the model to strip employers, codenames, client names, and paths — but
  it's an instruction, not a guarantee. **Always review output before sharing**, especially from a
  work account.

## Known limitations (it's a PoC)

- Heuristics, not ground truth: "corrections" are regex-detected, active time is gap-based, token
  counts are approximate.
- Fork dedup keeps the thread with the latest end; work unique to an abandoned branch is only
  reflected in the fork count.
- Tested against the Claude Code ~2.1.x transcript format on macOS.

## Ideas for later

- `--format html` / a small web viewer; per-week trend charts
- A scheduled weekly run (cron / `/schedule`) that drops the summary in your inbox
- Merging history from multiple machines (personal + work) into one log
- Deterministic redaction pass (regex secrets scrub) before the LLM ever sees the digest
