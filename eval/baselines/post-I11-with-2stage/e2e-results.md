# I11 E2E Test Results

**Date:** 2026-03-18
**Branch:** fix/I11-test-coverage
**Commit:** b2a720b

## Single-Stage Merge (mergeStages: 1)

- **Merged plan size:** 46,271 bytes
- **Cost:** $0.1354
- **Duration:** 139s (merge only, excludes generation)
- **Turns:** 5 (1 tool call)
- **Model:** haiku

## Two-Stage Merge (mergeStages: 2)

- **Merged plan size:** 35,110 bytes
- **Total cost:** $0.2636 (analysis: $0.0950, judgment: $0.1686)
- **Duration:** 297s (both sessions, excludes generation)
- **Session 1 (analysis):** 5 turns, 1 tool call
- **Session 2 (judgment):** 8 turns, 2 tool calls
- **Model:** haiku

## Artifacts Produced (Two-Stage)

- `comparison-tables.json` — structured per-dimension analysis (valid JSON, Zod-validated)
- `comparison-tables.log` — NDJSON session log for analysis
- `merged-plan.md` — final merged plan
- `merged-plan.log` — NDJSON session log for judgment
- `stageMetadata` — per-session metadata tuple on MergeResult

## Observations

- Two-stage produces shorter merged plan (35KB vs 46KB) — judgment stage is more focused, less verbose
- Two-stage costs ~2x more ($0.26 vs $0.14) — expected, two API calls
- Two-stage takes ~2x longer (297s vs 139s) — expected, sequential sessions
- Both produce valid merged plans > 500 bytes
- `comparison-tables.json` successfully written and validated by Zod schema

## Generation Phase (shared by both)

- 2 variants (concise + detailed), model=haiku
- concise: 2,095 bytes, $0.09
- detailed: 27,908 bytes, $0.22
- Total generation cost: $0.31
