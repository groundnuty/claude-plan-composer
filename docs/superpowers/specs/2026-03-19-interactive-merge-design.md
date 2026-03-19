# Interactive Merge Design

## Goal

Add `--interactive` flag to `cpc merge` that launches Claude Code interactively with Agent Teams enabled, allowing the user to participate in the merge debate.

## Architecture

When `--interactive` is passed:
1. Resolve merge config (same path as headless)
2. Read plan files from `<plans-dir>`, apply validation (skip < 1000 bytes, require >= 2 valid plans)
3. Build the agent-teams merge prompt
4. Write prompt to `<plans-dir>/merge-prompt.md`
5. Launch `claude` CLI interactively via `spawnSync` with `stdio: 'inherit'`
6. Forward the exit code from claude to the cpc process

`--interactive` implies `strategy: agent-teams`. Any explicit `--strategy` value is ignored with a warning.

## New Module: `src/merge/interactive.ts`

Single exported function:

```typescript
export function launchInteractiveMerge(
  plans: PlanSet,
  config: MergeConfig,
  plansDir: string,
): never {
  // 1. Build agent-teams prompt (shared with headless agent-teams)
  // 2. Write prompt to <plansDir>/merge-prompt.md
  // 3. spawnSync("claude", args, { stdio: "inherit", cwd, env })
  // 4. process.exit(child.status ?? 1)
}
```

Return type `never` — the function exits after the child process completes.

### Prompt Building

Extract `buildTeamLeadPrompt` from `src/merge/strategies/agent-teams.ts` into `src/merge/prompt-builder.ts` (where other shared prompt functions already live). Export it so both `AgentTeamsStrategy.merge()` and `launchInteractiveMerge()` can use it.

For interactive mode, the prompt is written to `<plansDir>/merge-prompt.md`. The claude session reads it from disk (matching the bash approach). The output path instruction tells Claude to write the merged plan to `<plansDir>/merged-plan.md` via the Write tool — same as headless.

### Process Launch

Node.js has no true POSIX `exec`. Use `spawnSync` with `stdio: 'inherit'`:

```typescript
import { spawnSync } from "node:child_process";

const result = spawnSync("claude", args, {
  stdio: "inherit",
  cwd: plansDir,  // plans directory so Claude can read plan files
  env: {
    ...process.env,
    CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1",
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: "128000",
  },
});

process.exit(result.status ?? 1);
```

Passing `"claude"` to `spawnSync` lets PATH resolution happen naturally — no need for `which` or manual binary lookup. If `claude` is not on PATH, `spawnSync` returns `ENOENT` error which we catch and report: "claude CLI not found on PATH. Install Claude Code to use --interactive mode."

### Working Directory

Set cwd to `plansDir` (not `config.workDir`). The plans are in `plansDir` and the prompt references them by relative filename (`plan-security.md` etc.). If `config.workDir` is set, include it as an `--additional-directories` flag so Claude can also access the project source code.

### No System Prompt Override

The headless `AgentTeamsStrategy` does not set a system prompt. Interactive mode should match — do not add a system prompt that diverges from headless behavior. The TeamCreate instruction is already in the merge prompt itself.

## CLI Changes: `src/cli/index.ts`

Add `--interactive` option to the merge command:

```typescript
.option("--interactive", "Launch interactive merge with Agent Teams")
```

When `opts.interactive` is true:
1. Resolve config (same as headless)
2. Read plan set with validation (skip small plans, require >= 2)
3. If `--strategy` was explicitly set and is not `agent-teams`, warn to stderr
4. If `--dry-run`, show the prompt that would be written and the exec args, then exit
5. Call `launchInteractiveMerge(plans, config, plansDir)` — does not return

Short-circuit **before** status server setup, `writeMergeResult`, and summary printing.

### `cpc run` Command

`--interactive` is NOT supported on `cpc run`. If passed, print error: "--interactive is only supported on 'cpc merge', not 'cpc run'" and exit 1. The `run` command chains generate -> merge -> evaluate -> verify — interactive mode breaks this pipeline.

## Tool Access: Interactive vs Headless

Interactive mode launches a full `claude` CLI session with **all tools** available (Read, Write, Glob, Grep, Bash, Agent, TeamCreate, SendMessage, WebFetch, WebSearch, etc.). No tool restrictions are applied — the user is present to supervise.

Headless `AgentTeamsStrategy` restricts to 8 tools: `Read, Write, Glob, Grep, Agent, TeamCreate, SendMessage, TeamDelete`. This is intentional — headless runs are unsupervised and should not have unrestricted tool access.

Interactive mode is a **superset** of headless tool access. This matches the bash CPC behavior where `exec claude` gave full tool access.

## What This Does NOT Change

- No changes to existing merge strategies (simple, subagent-debate, agent-teams)
- No changes to `query()` usage in headless mode
- No changes to merge config schema
- No new dependencies

## Testing

- Unit test: verify prompt file content is correct (dimensions, constitution, plan references)
- Unit test: verify spawnSync args are constructed correctly (mock `spawnSync`)
- Unit test: verify `--interactive --strategy simple` produces warning
- Unit test: verify plan validation (< 1000 bytes filtered, < 2 plans errors)
- Unit test: verify `ENOENT` from spawnSync produces helpful error message
- No E2E test (would require interactive Claude session)

## User Experience

```
$ cpc merge eval/experiments/daytrader/results/c3 --interactive --config merge.yaml

Found 4 plans in eval/experiments/daytrader/results/c3/:
  - plan-critical-review.md (609 lines)
  - plan-maintainability.md (620 lines)
  - plan-performance.md (1105 lines)
  - plan-security.md (631 lines)

Merge prompt written to: eval/experiments/daytrader/results/c3/merge-prompt.md
Output will be at: eval/experiments/daytrader/results/c3/merged-plan.md

Launching interactive Claude with Agent Teams...

[Claude Code interactive session starts]
```

### Dry Run

```
$ cpc merge eval/experiments/daytrader/results/c3 --interactive --dry-run

{
  "mode": "interactive",
  "strategy": "agent-teams",
  "model": "opus",
  "plansDir": "eval/experiments/daytrader/results/c3",
  "plans": ["plan-critical-review.md", "plan-maintainability.md", "plan-performance.md", "plan-security.md"],
  "promptPath": "eval/experiments/daytrader/results/c3/merge-prompt.md",
  "outputPath": "eval/experiments/daytrader/results/c3/merged-plan.md",
  "cwd": "eval/experiments/daytrader/results/c3",
  "env": {
    "CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS": "1",
    "CLAUDE_CODE_MAX_OUTPUT_TOKENS": "128000"
  }
}
```
