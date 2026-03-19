# Interactive Merge Implementation Plan

> **For agentic workers:** REQUIRED: Use superpowers:subagent-driven-development (if subagents available) or superpowers:executing-plans to implement this plan. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `--interactive` flag to `cpc merge` that launches Claude Code interactively with Agent Teams.

**Architecture:** Extract `buildTeamLeadPrompt` from `agent-teams.ts` to shared `prompt-builder.ts`. New `interactive.ts` module writes prompt to disk and `spawnSync`s into `claude` CLI. CLI gets `--interactive` flag that short-circuits before headless merge path.

**Tech Stack:** TypeScript, Node.js `child_process.spawnSync`, existing merge prompt builder.

---

## File Structure

| File | Action | Responsibility |
|------|--------|---------------|
| `src/merge/prompt-builder.ts` | Modify | Add exported `buildTeamLeadPrompt` (moved from agent-teams.ts) |
| `src/merge/strategies/agent-teams.ts` | Modify | Import `buildTeamLeadPrompt` from prompt-builder instead of local |
| `src/merge/interactive.ts` | Create | `launchInteractiveMerge()` — write prompt, spawnSync claude |
| `src/cli/index.ts` | Modify | Add `--interactive` flag, short-circuit to interactive path |
| `src/index.ts` | Modify | Export `launchInteractiveMerge` from barrel |
| `test/merge/interactive.test.ts` | Create | Tests for prompt building, args construction, error handling |

---

## Chunk 1: Extract buildTeamLeadPrompt to shared module

### Task 1: Move buildTeamLeadPrompt to prompt-builder.ts

**Files:**
- Modify: `src/merge/prompt-builder.ts` (add function at end)
- Modify: `src/merge/strategies/agent-teams.ts` (import instead of local)
- Test: `test/merge/merge-prompt-builder.test.ts` (add tests)

- [ ] **Step 1: Write the failing test**

Add to `test/merge/merge-prompt-builder.test.ts`:

```typescript
import {
  // ... existing imports ...
  buildTeamLeadPrompt,
} from "../../src/merge/prompt-builder.js";

// At end of file:
describe("buildTeamLeadPrompt", () => {
  const plans = makePlanSet([
    makePlan({ variant: { name: "security", guidance: "" }, content: "Security plan content" }),
    makePlan({ variant: { name: "performance", guidance: "" }, content: "Performance plan content" }),
  ]);
  const config = makeDefaultMergeConfig();
  const mergePlanPath = "/tmp/test/merged-plan.md";

  it("includes advocate definitions for each plan", () => {
    const prompt = buildTeamLeadPrompt(plans, config, mergePlanPath);
    expect(prompt).toContain("Advocate 1 (security)");
    expect(prompt).toContain("Advocate 2 (performance)");
    expect(prompt).toContain("plan-security.md");
    expect(prompt).toContain("plan-performance.md");
  });

  it("includes dimensions from config", () => {
    const prompt = buildTeamLeadPrompt(plans, config, mergePlanPath);
    for (const d of config.dimensions) {
      const name = typeof d === "string" ? d : d.name;
      expect(prompt).toContain(name);
    }
  });

  it("includes constitution rules", () => {
    const prompt = buildTeamLeadPrompt(plans, config, mergePlanPath);
    for (const rule of config.constitution) {
      expect(prompt).toContain(rule);
    }
  });

  it("includes output path", () => {
    const prompt = buildTeamLeadPrompt(plans, config, mergePlanPath);
    expect(prompt).toContain(mergePlanPath);
  });

  it("includes eval summary when provided", () => {
    const evalResult = makeBinaryEvalResult();
    const prompt = buildTeamLeadPrompt(plans, config, mergePlanPath, evalResult);
    expect(prompt).toContain("Pre-merge evaluation summary");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `devbox run -- npx vitest run test/merge/merge-prompt-builder.test.ts`
Expected: FAIL — `buildTeamLeadPrompt` not exported from prompt-builder.

- [ ] **Step 3: Move the function**

Copy `buildTeamLeadPrompt` from `src/merge/strategies/agent-teams.ts` (lines 15-83) to the end of `src/merge/prompt-builder.ts`. Export it. Add the `formatEvalSummary` import if not already there (it is — line 4).

The function signature:
```typescript
/** Build team lead prompt for agent-teams merge (shared by headless and interactive) */
export function buildTeamLeadPrompt(
  plans: PlanSet,
  config: MergeConfig,
  mergePlanPath: string,
  evalResult?: EvalResult,
): string {
  // ... exact same body as agent-teams.ts lines 21-82 ...
}
```

- [ ] **Step 4: Update agent-teams.ts to import from prompt-builder**

In `src/merge/strategies/agent-teams.ts`:
- Remove the local `buildTeamLeadPrompt` function (lines 14-83)
- Add import: `import { buildTeamLeadPrompt } from "../prompt-builder.js";`
- Remove the now-unused `formatEvalSummary` import from line 12 (it's used by buildTeamLeadPrompt which is now in prompt-builder)

- [ ] **Step 5: Run tests to verify everything passes**

Run: `devbox run -- npx vitest run test/merge/`
Expected: ALL PASS (existing tests + new buildTeamLeadPrompt tests)

- [ ] **Step 6: Run full check**

Run: `make -f dev.mk check`
Expected: PASS (646+ tests, lint clean, types clean)

- [ ] **Step 7: Commit**

```bash
git add src/merge/prompt-builder.ts src/merge/strategies/agent-teams.ts test/merge/merge-prompt-builder.test.ts
git commit -m "refactor: extract buildTeamLeadPrompt to shared prompt-builder"
```

---

## Chunk 2: Create interactive.ts module

### Task 2: Create src/merge/interactive.ts with tests

**Files:**
- Create: `src/merge/interactive.ts`
- Create: `test/merge/interactive.test.ts`

- [ ] **Step 1: Write the failing tests**

Create `test/merge/interactive.test.ts`:

```typescript
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as childProcess from "node:child_process";
import { buildInteractiveArgs, writeInteractivePrompt } from "../../src/merge/interactive.js";
import { makePlan, makePlanSet, makeDefaultMergeConfig } from "../helpers/factories.js";

describe("writeInteractivePrompt", () => {
  const plans = makePlanSet([
    makePlan({ variant: { name: "security", guidance: "" }, content: "Security content" }),
    makePlan({ variant: { name: "performance", guidance: "" }, content: "Perf content" }),
  ]);
  const config = makeDefaultMergeConfig();
  const tmpDir = `${process.env.TMPDIR || "/tmp"}/cpc-interactive-test-${Date.now()}`;

  beforeEach(() => {
    fs.mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("writes merge-prompt.md to the plans directory", () => {
    const promptPath = writeInteractivePrompt(plans, config, tmpDir);
    expect(promptPath).toBe(`${tmpDir}/merge-prompt.md`);
    expect(fs.existsSync(promptPath)).toBe(true);
  });

  it("prompt contains advocate definitions", () => {
    const promptPath = writeInteractivePrompt(plans, config, tmpDir);
    const content = fs.readFileSync(promptPath, "utf-8");
    expect(content).toContain("Advocate 1 (security)");
    expect(content).toContain("Advocate 2 (performance)");
  });

  it("prompt contains output path instruction", () => {
    const promptPath = writeInteractivePrompt(plans, config, tmpDir);
    const content = fs.readFileSync(promptPath, "utf-8");
    expect(content).toContain("merged-plan.md");
  });
});

describe("buildInteractiveArgs", () => {
  const config = makeDefaultMergeConfig();

  it("includes --model flag", () => {
    const args = buildInteractiveArgs(config, "/tmp/prompt.md", "/tmp/plans");
    expect(args).toContain("--model");
    expect(args).toContain(config.model);
  });

  it("includes initial message referencing prompt path", () => {
    const args = buildInteractiveArgs(config, "/tmp/prompt.md", "/tmp/plans");
    const lastArg = args[args.length - 1];
    expect(lastArg).toContain("/tmp/prompt.md");
  });

  it("does not include -p flag (interactive, not headless)", () => {
    const args = buildInteractiveArgs(config, "/tmp/prompt.md", "/tmp/plans");
    expect(args).not.toContain("-p");
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `devbox run -- npx vitest run test/merge/interactive.test.ts`
Expected: FAIL — module does not exist.

- [ ] **Step 3: Create src/merge/interactive.ts**

```typescript
/**
 * Interactive merge — launches Claude Code CLI with Agent Teams.
 *
 * Writes the merge prompt to disk, then spawns `claude` interactively
 * so the user can participate in the advocate debate.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import type { PlanSet } from "../types/plan.js";
import type { MergeConfig } from "../types/config.js";
import { buildTeamLeadPrompt } from "./prompt-builder.js";

/** Write the merge prompt to <plansDir>/merge-prompt.md and return the path */
export function writeInteractivePrompt(
  plans: PlanSet,
  config: MergeConfig,
  plansDir: string,
): string {
  const mergePlanPath = path.resolve(plansDir, "merged-plan.md");
  const prompt = buildTeamLeadPrompt(plans, config, mergePlanPath);
  const promptPath = path.resolve(plansDir, "merge-prompt.md");
  fs.writeFileSync(promptPath, prompt, "utf-8");
  return promptPath;
}

/** Build the CLI args array for the interactive claude session */
export function buildInteractiveArgs(
  config: MergeConfig,
  promptPath: string,
  plansDir: string,
): string[] {
  const args: string[] = [
    "--model", config.model,
  ];

  // Initial message — tells Claude to read the prompt file
  args.push(
    `Read the merge prompt at ${promptPath} and follow its instructions. The plan files are in ${plansDir}/.`,
  );

  return args;
}

/** Build the environment variables for the interactive session */
export function buildInteractiveEnv(): Record<string, string> {
  return {
    ...process.env as Record<string, string>,
    CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1",
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: "128000",
  };
}

/**
 * Launch an interactive Claude Code merge session.
 *
 * Writes the merge prompt to disk, prints UX guidance, then spawns
 * `claude` with Agent Teams enabled. The user participates in the
 * merge debate interactively.
 *
 * This function does not return — it calls process.exit() after
 * the child process completes.
 */
export function launchInteractiveMerge(
  plans: PlanSet,
  config: MergeConfig,
  plansDir: string,
): never {
  const resolvedDir = path.resolve(plansDir);
  const promptPath = writeInteractivePrompt(plans, config, resolvedDir);
  const mergePlanPath = path.resolve(resolvedDir, "merged-plan.md");
  const args = buildInteractiveArgs(config, promptPath, resolvedDir);
  const env = buildInteractiveEnv();

  console.error(`Merge prompt written to: ${promptPath}`);
  console.error(`Output will be at: ${mergePlanPath}`);
  console.error("");
  console.error("Launching interactive Claude with Agent Teams...");
  console.error("");

  const result = spawnSync("claude", args, {
    stdio: "inherit",
    cwd: resolvedDir,
    env,
  });

  if (result.error) {
    const err = result.error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      console.error(
        "Error: claude CLI not found on PATH. " +
        "Install Claude Code to use --interactive mode.",
      );
      process.exit(127);
    }
    console.error(`Error launching claude: ${err.message}`);
    process.exit(1);
  }

  process.exit(result.status ?? 1);
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `devbox run -- npx vitest run test/merge/interactive.test.ts`
Expected: ALL PASS

- [ ] **Step 5: Run full check**

Run: `make -f dev.mk check`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/merge/interactive.ts test/merge/interactive.test.ts
git commit -m "feat: add interactive merge module (spawnSync claude with agent-teams)"
```

---

## Chunk 3: Wire up CLI and barrel export

### Task 3: Add --interactive flag to CLI and export from barrel

**Files:**
- Modify: `src/cli/index.ts` (merge command + run command guard)
- Modify: `src/index.ts` (barrel export)

- [ ] **Step 1: Add --interactive flag and handler to merge command**

In `src/cli/index.ts`, modify the merge command:

After line 212 (`.option("--dry-run", ...)`), add:
```typescript
  .option("--interactive", "Launch interactive merge with Agent Teams")
```

In the action handler, after config resolution (line 224) and before the dry-run check (line 226), add the interactive path:

```typescript
      if (opts.interactive) {
        if (opts.strategy && opts.strategy !== "agent-teams") {
          console.error(
            "Warning: --interactive implies agent-teams strategy, ignoring --strategy",
          );
        }

        const plans = await readPlanSet(plansDir);

        if (opts.dryRun) {
          console.log(JSON.stringify({
            mode: "interactive",
            strategy: "agent-teams",
            model: config.model,
            plansDir,
            plans: plans.plans.map(p => `plan-${p.variant.name}.md`),
            promptPath: `${plansDir}/merge-prompt.md`,
            outputPath: `${plansDir}/merged-plan.md`,
          }, null, 2));
          return;
        }

        const { launchInteractiveMerge } = await import(
          "../merge/interactive.js"
        );
        launchInteractiveMerge(plans, config, plansDir);
      }
```

This goes right after `const config = ...` and before the existing `if (opts.dryRun)` block.

- [ ] **Step 2: Add import for readPlanSet (already imported at line 14)**

Verify `readPlanSet` is already imported — it is (line 14). No change needed.

- [ ] **Step 3: Run type check**

Run: `devbox run -- npx tsc --noEmit`
Expected: PASS

- [ ] **Step 4: Add barrel export to src/index.ts**

After the existing merge exports (around line 128), add:

```typescript
// Interactive merge
export { launchInteractiveMerge, writeInteractivePrompt, buildInteractiveArgs, buildInteractiveEnv } from "./merge/interactive.js";
```

- [ ] **Step 5: Run full check**

Run: `make -f dev.mk check`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/cli/index.ts src/index.ts
git commit -m "feat: wire --interactive flag to merge command + barrel export"
```

---

## Chunk 4: Final verification

### Task 4: Dry-run test and manual verification

- [ ] **Step 1: Build the CLI**

Run: `devbox run -- npx tsc`

- [ ] **Step 2: Test dry-run mode**

Run:
```bash
devbox run -- node dist/cli/index.js merge eval/experiments/daytrader/results/c3 \
  --interactive --dry-run --config eval/experiments/daytrader/c3-merge-config.yaml
```

Expected: JSON output showing mode, plans, paths (no claude launch).

- [ ] **Step 3: Test --interactive with --strategy simple warning**

Run:
```bash
devbox run -- node dist/cli/index.js merge eval/experiments/daytrader/results/c3 \
  --interactive --strategy simple --dry-run --config eval/experiments/daytrader/c3-merge-config.yaml
```

Expected: Warning on stderr about ignoring --strategy, then JSON output.

- [ ] **Step 4: Run full check one more time**

Run: `make -f dev.mk check`
Expected: PASS

- [ ] **Step 5: Commit any remaining changes**

```bash
git add -A
git commit -m "chore: final verification for interactive merge"
```
