# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Purpose

**TypeScript SDK** reimplementation of `claude-plan-composer` — orchestrates parallel Claude Agent SDK sessions to generate diverse implementation plans, then merges the best elements. "Best-of-N with prompt variation" pattern. Library-first: every component is a pure async function. CLI (`cpc`) is a thin Commander wrapper.

## Pipeline

1. **Generate** → parallel `query()` sessions per variant → `PlanSet`
2. **Evaluate** → scores plans per-dimension, detects gaps (haiku) → `EvalResult`
3. **Merge** → dispatches to strategy, eval-informed → `MergeResult`
   - `simple` / `subagent-debate` / `agent-teams` converge N variants into ONE plan
   - **`preserve`** is the INVERSE — catalogs distinct ideas across variants WITHOUT
     collapsing them → `idea-catalog.md` + `.json` (`ideaCatalog: IdeaCatalog`). For
     brainstorming/multi-approach. `runPipeline` skips verify for preserve. See
     `docs/preserve-strategy.md`.
4. **Verify** → 4 quality gates: consistency, completeness, actionability, factual_accuracy
   (sonnet) → `VerifyResult`. Also `/cpc-verify` dynamic workflow (parallel gates +
   adversarial per-citation checks) as an additive interactive path.

## Architecture

```
src/
  types/       — Zod schemas, CpcError hierarchy, type definitions
  generate/    — prompt building, auto-lenses, parallel session runner
  evaluate/    — pre-merge evaluation (prompt builder, scorer, SDK session)
  merge/       — prompt building, MergeStrategy interface, 3 strategies
  verify/      — post-merge verification (3 gates, SDK session)
  pipeline/    — config resolution (YAML→Zod), I/O, NDJSON logger, orchestrator
  cli/         — Commander CLI (thin wrapper, excluded from coverage)
  index.ts     — public API barrel
```

Core principle: **evaluable components** — work with DATA, not files. File I/O isolated in `pipeline/io.ts`.

## Development

The **Makefile** (`dev.mk`) is the primary interface. It wraps devbox (Node.js 22 + npm) — do not install toolchain on host.

```bash
make -f dev.mk check      # full CI: build + lint + test
make -f dev.mk build       # tsc --noEmit
make -f dev.mk lint        # eslint src/
make -f dev.mk test        # unit tests (209 tests, no API calls)
make -f dev.mk test-e2e    # E2E (requires ANTHROPIC_API_KEY, ~$1)
make -f dev.mk clean       # rm -rf dist coverage
```

One-off commands: `devbox run -- npx vitest run test/generate/prompt-builder.test.ts`

## Key Conventions

- **ESM-only**: `.js` import extensions, `"type": "module"`
- **Zod v4** (`^4.0.0`): Agent SDK peer dep — not v3
- **Agent SDK** `^0.3.170` (on the 0.3 line)
- **Model ids centralized** in `src/types/models.ts` (default `claude-opus-4-8[1m]`). Do
  NOT hardcode model strings elsewhere. (New "Fable 5/Mythos 5" in changelog — unverified;
  do not adopt Mythos; verify Fable on Console first.)
- **SDK boundary typed** in `src/lib/sdk-helpers.ts` (SDKMessage guards, `getPlanUsage`);
  LLM-JSON extraction shared in `src/lib/llm-json.ts`
- **Immutability**: All interfaces use `readonly`
- **Config**: snake_case YAML → camelCase via `snakeToCamel()`, `.strict()`. Resolution:
  CLI > env (`CPC_*`) > `*.local.yaml` > `*.yaml`. Per-phase `effort`, `fallback_model`,
  `task_budget_tokens` supported.
- **Session isolation**: `settingSources: []` + `permissionMode: "bypassPermissions"`
- **Plan embedding**: XML tags + plaintext NOTE prefix (not HTML comments)
- **`import type`**: Enforced by `verbatimModuleSyntax` in tsconfig
- **Git hygiene**: stage files explicitly — `git add -A` sweeps in `.claude/worktrees/` +
  `eval/experiments/` noise. Docs commits separate from feature commits.

## Plugins

superpowers, commit-commands, feature-dev, context7, code-review, security-guidance, vtsls (TypeScript LSP).
- Do NOT enable everything-claude-code or holistic-linting (~42 skill visibility limit)
- vtsls requires global `@vtsls/language-server` (exception to devbox-only rule)

## Hooks

- **PostToolUse**: ESLint + tsc on `.ts` files after Edit/Write/MultiEdit
- **Stop**: `make -f dev.mk check` (tsc + eslint + vitest) — must pass to exit cleanly
- **SessionStart (compact)**: Re-injects critical project context after compaction
- **PreCompact**: Saves git state before context compaction

## Implementation Status

- **Phase B complete**: generate + merge (4 strategies: simple, subagent-debate, agent-teams, **preserve**)
- **Phase C complete**: evaluate + verify
- CLI: `cpc generate|evaluate|merge|verify|run|selection-ceiling|doctor` with signal
  handling (SIGINT/SIGTERM → AbortController). `cpc doctor` flags: `--live --diff
  --settings --usage`.
- **Uncommitted state (2026-06): 6 stacked feature branches off `main`, NONE pushed yet** —
  fix/inspection-findings → feat/sdk-non-breaking-adoptions → feat/sdk-0.3-breaking-migration
  → feat/cpc-verify-workflow → feat/preserve-merge-mode → feat/fallback-and-usage. All green
  (979 tests, `make -f dev.mk check`). Next: push + open PRs (review the breaking SDK-0.3 one
  separately). Full detail in the project memory `project_status_20260609.md`.
