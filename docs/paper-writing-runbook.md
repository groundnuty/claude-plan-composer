# Paper Writing Runbook

End-to-end reference for using CPC to plan a research paper. Distilled from
the PPAM 2026 paper run (2026-04-28). Covers nine commands plus rationale,
cost expectations, and failure modes.

## Setup variables

Set these once at the top of your terminal session and reuse them:

```bash
PAPER_DIR=/path/to/your/paper-repo
CONFIG_DIR=$PAPER_DIR/cpc-config-<paper-id>      # holds config.yaml + prompts/
WORK_DIR=$PAPER_DIR/cpc-outputs                   # where generated-plans/ lands
mkdir -p "$WORK_DIR"
cd "$WORK_DIR"
```

The config dir layout (mirror the ASE-RT or PPAM-2026 example):

```
cpc-config-<paper-id>/
├── config.yaml             # generation: model, lenses, work_dir, MCP tools
├── merge-config.yaml       # merge: strategy, dimensions, constitution
├── system-prompt.md        # cross-cutting methodology rules
└── prompts/
    ├── 00-common-context.md
    ├── 01-<lens-1>.md
    ├── 02-<lens-2>.md
    └── ...
```

## The nine commands

### 1. Confirm the active Claude account

```bash
claude auth status
```

CPC inherits whatever account `claude` is logged into. With multiple accounts
on one machine, run this first or you may bill the wrong subscription.

Switch accounts: `claude auth logout && claude auth login`.

### 2. Build the binary

```bash
cd /path/to/claude-plan-composer-ts
make -f dev.mk build
```

Regenerates `src/generated/version.ts` from git state and emits `dist/`.
`cpc --version` will then show e.g. `0.2.0+abc1234` so logs are traceable
to the exact code that produced them.

If you've previously run `npm link`, no further install step is needed —
the link points at `dist/`.

### 3. Validate config statically

```bash
cd "$WORK_DIR"
cpc doctor \
  --config "$CONFIG_DIR/config.yaml" \
  --merge-config "$CONFIG_DIR/merge-config.yaml"
```

Walks every path field (work_dir, additional_dirs, prompt, system_prompt,
each variant's promptFile) and reports `(exists)` / `(MISSING)`.
Catches typos and missing files before any token is spent.

### 4. Validate live (MCP tools)

```bash
cpc doctor --config "$CONFIG_DIR/config.yaml" --live --diff
```

Spawns a one-turn haiku session (~$0.001) and verifies the MCP tools listed
in your config (Scholar Gateway, context7, etc.) actually load from the
project's `.claude/settings.json`. Without `--live`, missing MCP servers
fail silently mid-generation, costing real tokens.

### 5. Generate lens plans

```bash
cpc generate --config "$CONFIG_DIR/config.yaml"
```

Spawns one Opus session per variant in parallel (or sequentially per config).
Output lands under `generated-plans/<group>/<timestamp>/`:

- `plan-<lens>.md` — the plan from each lens
- `plan-<lens>.log` — NDJSON session transcript
- `diversity.json` — composite diversity score (Jaccard + n-gram entropy)
- `<timestamp>/` subdir — canonical PlanSet with `.meta.json` per plan
- `latest` symlink → that subdir

Cost: ~$15-30 for 6 lenses with Opus 4.7 + 1M context.

While it runs, optionally watch in another terminal:

```bash
cpc monitor             # auto-discovers running cpc, refreshes every 3s
```

### 6. Sanity-check generated plans

```bash
RUN_DIR=$(find generated-plans -mindepth 2 -maxdepth 2 -type d -name '20*' | sort | tail -1)
RUN_DIR="$PWD/$RUN_DIR"
echo "Latest run: $RUN_DIR"

ls -lh "$RUN_DIR"/plan-*.md
wc -c "$RUN_DIR"/plan-*.md           # all should be > 5KB
cat "$RUN_DIR"/diversity.json        # composite > 0.7 = lenses meaningfully diverged
head -1 "$RUN_DIR"/plan-*.log | jq . # tool_meta header — captures CPC version
```

If a lens produced too-short output (<5KB), regenerate just that one or
proceed and note the gap. If diversity is below 0.5, the lenses converged
too much — review their prompts.

### 7. Backup before merge

```bash
cp -r "$RUN_DIR" /tmp/<paper-id>-backup-$(date +%Y%m%d-%H%M)
```

The merge phase is expensive ($20-40) and occasionally produces a worse plan
than the source lenses. Keep the originals before letting the merge mutate
adjacent state. Cheap insurance.

### 8. Interactive merge

```bash
cpc merge "$RUN_DIR" \
  --config "$CONFIG_DIR/merge-config.yaml" \
  --interactive --skip-permissions
```

Launches a Claude Code REPL with:
- Your full agent-teams config (dimensions, constitution, advocate
  instructions)
- Refinement enabled (post-merge self-critique loop)
- Permission prompts disabled (otherwise the agent stalls every few turns
  asking to write a file)

Must run from a regular terminal, NOT inside another Claude Code session.

You watch the team-lead spawn 6 advocate subagents, debate dimension by
dimension, write the synthesis, then refine against its own critique.
Outputs:

- `merged-plan-pre-refine.md` — initial synthesis
- `merged-plan-critique.md` — YAML self-critique
- `merged-plan.md` — final refined plan
- `merged-plan-refinement.md` — changelog of what was fixed

Note: `cpc monitor` does NOT show progress during interactive merge — that
session is owned by the spawned `claude` process. Watch the REPL itself.

Cost: ~$20-40 with Opus 4.7 + agent-teams + refinement on 6 lenses.

If you hit a rate limit mid-merge: kill it, wait for reset, re-run the same
command. CPC detects existing artifacts where possible.

### 9. Verify and pre-mortem

```bash
cpc verify "$RUN_DIR" --config "$CONFIG_DIR/merge-config.yaml" --pre-mortem
```

Two checks in one command:

**Verify**: reads `merged-plan.md` + each `plan-*.md` and asks "did the
merge silently drop content each lens considered important?" Reports gates
(BibTeX entries dropped, table specs missing, draft sentences lost) with
`pass`/`fail` per gate.

**Pre-mortem**: runs a separate failure-mode analysis — "if you tried to
write the paper from this plan, what would go wrong?" Catches
overconfidence, unsupported claims, missing edge cases.

Output:
- `verify-result.json` — gate-level pass/fail with findings
- `pre-mortem-result.json` — failure-mode list

Cost: ~$5-10.

If verify finds gaps, today (issue #375 not yet implemented) you have to
fix manually:

```bash
# Save the current attempt
mv "$RUN_DIR"/merged-plan.md "$RUN_DIR"/merged-plan-iter-1.md

# Read the gaps
cat "$RUN_DIR"/verify-result.json | jq '.gates[] | select(.pass == false)'

# Re-merge with awareness — append findings to your merge prompt manually,
# or just re-run and hope refinement picks them up
cpc merge "$RUN_DIR" --config "$CONFIG_DIR/merge-config.yaml" --interactive --skip-permissions

# Verify again
cpc verify "$RUN_DIR" --config "$CONFIG_DIR/merge-config.yaml"
```

## TL;DR — minimum viable command list

```bash
# Setup
PAPER_DIR=/path/to/paper
CONFIG_DIR=$PAPER_DIR/cpc-config-<id>
WORK_DIR=$PAPER_DIR/cpc-outputs
mkdir -p "$WORK_DIR" && cd "$WORK_DIR"

# 1-4: pre-flight
claude auth status
make -f dev.mk build -C /path/to/claude-plan-composer-ts
cpc doctor --config "$CONFIG_DIR/config.yaml" --merge-config "$CONFIG_DIR/merge-config.yaml"
cpc doctor --config "$CONFIG_DIR/config.yaml" --live --diff

# 5: generate
cpc generate --config "$CONFIG_DIR/config.yaml"

# 6: locate the latest run
RUN_DIR=$(find generated-plans -mindepth 2 -maxdepth 2 -type d -name '20*' | sort | tail -1)
RUN_DIR="$PWD/$RUN_DIR"

# 7: backup
cp -r "$RUN_DIR" /tmp/<id>-backup-$(date +%Y%m%d-%H%M)

# 8: merge
cpc merge "$RUN_DIR" --config "$CONFIG_DIR/merge-config.yaml" --interactive --skip-permissions

# 9: verify
cpc verify "$RUN_DIR" --config "$CONFIG_DIR/merge-config.yaml" --pre-mortem
```

## Total cost expectation

For a 6-lens paper plan with Opus 4.7 + agent-teams + refinement + verify:

| Phase | Cost |
|---|---|
| Doctor pre-flight | ~$0.001 |
| Generate (6 lenses) | $15-30 |
| Merge (agent-teams + refinement) | $20-40 |
| Verify + pre-mortem | $5-10 |
| **Total** | **$40-80** |

Subscription users: same workflow, no per-token billing — the
subscription absorbs all of this.

## Failure modes and recovery

| Symptom | Cause | Fix |
|---|---|---|
| `cpc generate` produces <5KB plan for one lens | Lens prompt too narrow or model hit a wall | Re-run that variant only, or accept and note in the merged plan |
| Diversity < 0.5 | Lenses overlap too much in their prompts | Edit prompt files to enforce contrast (different aspects, different constraints) |
| Merge "did not produce a success result" with `terminal_reason=max_turns` | Agent-teams hit turn limit (esp. with 6+ lenses) | Bump `max_turns` in merge-config.yaml from 120 → 200 |
| Merge writes a placeholder instead of full plan in `merged-plan-pre-refine.md` | Refinement model overwrote pre-refine | Restore from `/tmp/<id>-backup-*` |
| Rate limit mid-run | Subscription quota exhausted | Wait for the 5-hour window to reset, re-run the same command — CPC detects existing artifacts |
| `cpc monitor` shows nothing during interactive merge | By design — interactive bypasses monitor (issue #376) | Watch the REPL directly; tail the claude session JSONL in `~/.claude/projects/` |
| Cryptic ENOENT scandir error | `$RUN_DIR` shell variable resolved to "" | `echo "$RUN_DIR"` first; should be a real path |
| Verify reports gaps but no auto-fix loop | Issue #375 not yet implemented | Manually re-merge with findings; see step 9 |

## Related references

- ASE 2026 RT example config: `/Users/orzech/Dropbox/home/repos/papers/claude-plan-composer-paper/cpc-config-ase-rt/`
- PPAM 2026 example config: `/Users/orzech/Dropbox/home/repos/papers/ppam-2026/cpc-config-ppam-2026/`
- Schema reference: `src/types/config.ts`
- Open polish issues: #374 (CLI errors), #375 (auto-fix loop), #376 (interactive monitor)
