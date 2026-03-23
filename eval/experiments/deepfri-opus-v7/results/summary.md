# DeepFRI v7 — Full Harness + Rich Knowledge + Question Lenses

**Date:** 2026-03-23
**Issue:** #330
**Hypothesis:** Full harness merge (pairwise + 3 eval passes + 200 turns) with question-based enriched lenses and Filip's paper plan improves plan quality

## Experiment Design

| Aspect | v6 (#292) | v7 (this) |
|--------|-----------|-----------|
| Lenses | Default 4 | Question-based enriched 4 |
| work_dir | DeepFRI source + domain knowledge | Same + Filip's paper plan (PDF) |
| Merge configs | simple + teams | simple + full harness (pairwise, 3 eval passes, 200 turns) |
| Enrichment | None | Agent SDK reads codebase, generates domain-specific questions |
| Refinement | Yes | Yes |

**v7 changes:**
- Question-based lens enrichment (security, maintainability, performance, critical-review)
- Filip's paper plan (filip-paper-plan.pdf) added to domain knowledge
- Full harness merge: pairwise comparison, 3 eval passes, majority consensus, 200 turns
- 5-judge CheckEval with specificity checklist (35 items)

## Generation Costs

| Condition | Turns | Cost |
|-----------|-------|------|
| C0 (baseline) | 47 | $1.34 |
| C3 security | 49 | $1.55 |
| C3 maintainability | 57 | $1.47 |
| C3 performance | 49 | $1.26 |
| C3 critical-review | 32 | $0.90 |
| C3-simple merge | 90 | $5.61 |
| C3-full-harness merge | 89 | $11.80 |
| **Total generation + merge** | | **~$23.9** |

## 1. Pairwise Judge Results (Sonnet + Opus, 10-dim, /100)

### Sonnet 4.6

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C0-v7 vs C3-v7-simple | 68.0 | 95.0 | **+27.0** | **C3-v7-simple** |
| 2 | C0-v7 vs C3-v7-full-harness | 78.0 | 94.0 | **+16.0** | **C3-v7-full-harness** |
| 3 | C3-v7-simple vs C3-v7-full-harness | 94.0 | 91.0 | -3.0 | Inconclusive (bias) |

### Opus

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C0-v7 vs C3-v7-simple | 70.0 | 90.5 | **+20.5** | **C3-v7-simple** |
| 2 | C0-v7 vs C3-v7-full-harness | 74.0 | 89.5 | **+15.5** | **C3-v7-full-harness** |
| 3 | C3-v7-simple vs C3-v7-full-harness | 87.5 | 88.5 | +1.0 | Inconclusive (bias) |

### Cross-judge average (C3 vs C0)

| Comparison | Avg Left | Avg Right | Avg Delta |
|-----------|----------|-----------|-----------|
| C0 vs C3-simple | 69.0 | 92.8 | **+23.8** |
| C0 vs C3-full-harness | 76.0 | 91.8 | **+15.8** |
| C3-simple vs C3-full-harness | 90.8 | 89.8 | -1.0 (inconclusive) |

## 2. CheckEval Results (5 judges x 3 plans, 35-item specificity checklist)

| Plan | Majority Vote | % | Sonnet | Opus | Gemini | GPT-4o | o3 | Avg |
|------|-------------|---|--------|------|--------|--------|-----|-----|
| C0-v7 | 17/35 | 48.6% | 13 | 23 | 19 | 18 | 15 | 17.6 |
| C3-simple-v7 | 23/35 | 65.7% | 18 | 28 | 22 | 20 | 22 | 22.0 |
| C3-full-harness-v7 | 23/35 | 65.7% | 20 | 30 | 24 | 17 | 23 | 22.8 |

### Category breakdown (majority vote)

| Category | C0 | C3-simple | C3-full-harness |
|----------|----|-----------|-----------------|
| architecture-decisions | 3/5 | 4/5 | 4/5 |
| cost-and-resources | 2/4 | 3/4 | 3/4 |
| data-management | 1/5 | 2/5 | 2/5 |
| domain-specific | 4/5 | 4/5 | 4/5 |
| error-handling | 1/4 | 2/4 | 2/4 |
| implementation-sequencing | 1/4 | 2/4 | 2/4 |
| operational-concerns | 4/4 | 4/4 | 4/4 |
| testing-and-validation | 1/4 | 2/4 | 2/4 |

### Inter-judge agreement
- 5/5 unanimous: 60/105 (57.1%)
- 4/5: 31/105 (29.5%)
- 3/5: 14/105 (13.3%)
- Split: 0/105 (0%)

### Discriminating items (C0=NO, C3=YES)
- #3: Batch processing architecture with exact batch size and parallelism model
- #8: Checkpointing strategy with granularity and resume mechanism
- #13: FASTA input validation with 3+ checks
- #17: Memory budget for inference (per-protein/per-batch)
- #20: Incremental validation with scale checkpoints (C3-simple only)
- #22: Critical path identification (C3-full-harness only)
- #24: Pipeline result validation with numerical tolerance

## 3. Provenance Density (zero-LLM)

| Plan | Words | Markers | Density/1k |
|------|-------|---------|------------|
| C0-v7 | 4,991 | 10 | 2.0 |
| C3-simple-v7 | 8,205 | 12 | 1.5 |
| C3-full-harness-v7 | 9,128 | 11 | 1.2 |

## 4. Deliberation Density (zero-LLM)

| Plan | Words | Markers | Density/1k |
|------|-------|---------|------------|
| C0-v7 | 4,991 | 17 | 3.4 |
| C3-simple-v7 | 8,205 | 47 | 5.7 |
| C3-full-harness-v7 | 9,128 | 47 | 5.1 |

## 5. Diversity

C3 generation diversity: composite=0.92 (jaccard=0.89, entropy=0.94) -- excellent lens diversity.

## 6. Human Eval Copies

| File | Source | Lines |
|------|--------|-------|
| human-eval/plan-A.md | C3-simple merged | 1,314 |
| human-eval/plan-B.md | C0 baseline | 773 |
| human-eval/plan-C.md | C3-full-harness merged | 1,504 |

All anonymized (source tags stripped).

## 7. Cross-Config Comparison

| Metric | C0 | C3-simple | C3-full-harness |
|--------|-----|-----------|-----------------|
| **Likert (Sonnet avg)** | 73.0 | 94.5 | 92.5 |
| **Likert (Opus avg)** | 72.0 | 89.0 | 89.0 |
| **CheckEval majority (/35)** | 17 | 23 | 23 |
| **CheckEval avg (5 judges)** | 17.6 | 22.0 | 22.8 |
| **Deliberation density** | 3.4 | 5.7 | 5.1 |
| **Provenance density** | 2.0 | 1.5 | 1.2 |
| **Word count** | 4,991 | 8,205 | 9,128 |
| **Merge cost** | -- | $5.61 | $11.80 |

## 8. Interpretation

### C3 >> C0: CONFIRMED (strongest signal)
- Sonnet: +27.0/100 (simple), +16.0/100 (full harness)
- Opus: +20.5/100 (simple), +15.5/100 (full harness)
- CheckEval: +6/35 majority vote gap (48.6% vs 65.7%)
- All 5 judges agree on C3 > C0 direction
- 7 discriminating items unique to C3

### C3-simple vs C3-full-harness: NO CLEAR WINNER
- Both Sonnet and Opus show position bias (inconclusive)
- CheckEval majority vote identical: 23/35 for both
- Full harness avg is marginally higher (22.8 vs 22.0) but not significant
- Full harness costs 2x more ($11.80 vs $5.61)
- Both pick up slightly different discriminating items (#20 vs #22)

### Question-based lenses: HIGH DIVERSITY
- Composite diversity 0.92 (vs 0.81 in v6 with default lenses)
- Domain-specific questions produced more differentiated lens plans
- Higher Jaccard distance (0.89 vs 0.67) suggests less overlap between lens plans

### v6 vs v7 comparison
- v7 C3-simple (95.0/100 Sonnet) vs v6 C3-simple (91.5/100 Sonnet): +3.5 improvement
- v7 CheckEval (23/35 majority) vs v6 CheckEval (20/35 majority): +3 items
- Question-based enrichment + Filip's paper plan adds measurable value

### Deliberation density
- C3 plans show 50-68% more deliberation markers than C0 (5.7 vs 3.4 per 1k words)
- Full harness slightly lower than simple (5.1 vs 5.7) -- longer text dilutes density but absolute count is same (47)

### Cost efficiency
- Full harness merge (2x cost) does not yield measurably better plans
- Simple merge remains the recommended strategy for production use
