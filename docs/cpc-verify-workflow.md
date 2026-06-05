# `/cpc-verify` — the verification workflow

cpc has **two** ways to run the post-merge quality gates. They are parallel
entry points, not a config toggle, because they live at different layers.

| | `cpc verify` (CLI) / `verify()` (library) | `/cpc-verify` (workflow) |
|---|---|---|
| Layer | Agent SDK, in-process | Claude Code dynamic workflow |
| Invoked from | A shell, or imported as a function | Inside a Claude Code session |
| Gates run | All 4 in **one** session (shared context, 16k output cap) | Each gate in **its own** parallel agent |
| Citation checking | Single best-effort pass inside the factual gate | One adversarial skeptic **per claim**, refuting via WebSearch |
| Returns | Typed `VerifyResult` consumed by `runPipeline` | `verify-workflow.json` + `.md` written to the plans dir |
| NDJSON / `cpc monitor` | Yes | No (uses the `/workflows` view instead) |
| Gate 5 (content retention) | Yes, when two-stage merge produced comparison tables | No |
| Resumable | No | Yes, within the same Claude Code session |

## When to use which

**Use `cpc verify` / `verify()`** for the normal pipeline. It is the
programmatic citizen: it returns the typed `VerifyResult` that `runPipeline`
and the CLI chain into pre-mortem and persistence, it feeds the NDJSON logs the
monitor reads, and it runs the content-retention gate for two-stage merges.
This is what runs as part of `cpc run --verify`.

**Use `/cpc-verify <plans-dir>`** for ad-hoc, deeper re-verification of an
existing `merged-plan.md` — for example when you want to scrutinise the
citations in a plan before you act on it. It does two things the single-session
path cannot:

1. **Per-gate context isolation.** Each of the four gates (CONSISTENCY,
   COMPLETENESS, ACTIONABILITY, FACTUAL_ACCURACY) runs in its own agent with a
   full context window, so the factual gate's WebSearch no longer competes for
   attention and output budget with the other three.

2. **Adversarial citation checking.** The factual gate first *extracts* every
   citation and checkable claim, then dispatches one skeptic agent per claim.
   Each skeptic defaults to `verified = false` and must find clear WebSearch
   confirmation to flip it — a real paper with the wrong authors does not pass.
   The gate passes only if every claim survives. (As with the SDK path, a plan
   with no citations auto-passes the factual gate.)

## Usage

From inside a Claude Code session, with a cpc run directory that contains
`merged-plan.md` and the `plan-*.md` source plans:

```
/cpc-verify generated-plans/plan/20260605-120000
```

The run fans out in the background; watch it with `/workflows`. When it
finishes it writes `verify-workflow.json` (machine-readable, same gate shape as
`VerifyResult`) and `verify-workflow.md` (a per-gate summary) into the plans
directory, and returns the overall pass/fail verdict.

## Why only verify became a workflow

An adversarial analysis of every orchestration site in cpc (generate, evaluate,
the three merge strategies, the pairwise tournament, refinement, pre-mortem, the
pipeline orchestrator) found that verification is the **only** place a dynamic
workflow adds a capability cpc lacks. Everywhere else, cpc's existing Agent SDK
orchestration already provides the parallelism, and a workflow would only trade
away cpc's typed library returns, NDJSON/monitor interop, and library/CLI
duality for no net gain. The cross-family evaluation modules (Gemini/GPT judges,
CheckEval, expert-form) cannot be workflows at all, because workflow agents are
Claude-only.

The workflow script is self-contained in
[`.claude/workflows/cpc-verify.js`](../.claude/workflows/cpc-verify.js); its
control flow is guarded in CI by `test/workflows/cpc-verify.test.ts`.
