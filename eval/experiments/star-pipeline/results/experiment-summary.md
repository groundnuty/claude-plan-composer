# STAR Pipeline Experiment Summary

**Date:** 2026-03-18
**Task:** AWS RNA-seq pipeline for human Transcriptomics Atlas (~7,250 samples)
**Model:** Claude Sonnet 4.6
**Ground truth:** Piotr Kica (task developer, 3 published papers)

---

## Generation Results

| Config | Variants | Merge | Cost |
|--------|----------|-------|------|
| C0 | 1/1 | N/A | $0.56 |
| C1 | 4/4 | Single-stage | $3.04 |
| C2 | 3/4 (security aborted) | N/A | $2.23 |
| C3 | 3/4 (performance aborted) | Single-stage | $3.15 |
| C4 | 4/4 (re-run) | Two-stage | $3.86 |
| C5 | 4/4 | Two-stage + typed | $4.93 |

## Judge Comparisons (position-randomized, sonnet, 10 dimensions, /50)

| # | Comparison | Left | Right | Delta | Winner |
|---|-----------|------|-------|-------|--------|
| 1 | C0 vs C5 | 42.0 | **48.5** | +6.5 | **C5** |
| 2 | C1 vs C3 | 48.0 | 48.0 | 0.0 | Tie (bias) |
| 3 | C3 vs C4 | 46.0 | 45.5 | -0.5 | Tie (bias) |
| 4 | C4 vs C5 | **49.5** | 45.0 | -4.5 | **C4** |

### Key Findings

1. **C5 beats C0 decisively** (+6.5/50) — full pipeline value confirmed on second task
2. **C1 vs C3 tied** — repetition merge and lens merge produce comparable quality on this domain-specific task
3. **C3 vs C4 tied** — two-stage separation doesn't produce detectable quality gain
4. **C4 beats C5** — typed resolution + self-reflection may have REDUCED quality. The typed templates may over-constrain the judgment session on a domain where natural synthesis works better.

## Disagreement Distribution

### C4 (two-stage, no typed resolution)
complementary=6, trade-off=9, arbitrary=0, uncontested=6 (21 total)
Ceiling: 57.1%

### C5 (two-stage + typed resolution)
complementary=9, trade-off=8, arbitrary=2, uncontested=3 (22 total)
Ceiling: 63.6%

### Cross-task Comparison

| | DayTrader C5 | STAR C5 | STAR C4 |
|---|---|---|---|
| Complementary | 50% | 41% | 29% |
| Trade-off | 45% | 36% | 43% |
| Arbitrary | 0% | 9% | 0% |
| Uncontested | 5% | 14% | 29% |
| **Ceiling** | **55%** | **64%** | **57%** |

## Paper Discovery

Agents universally discovered and cited Kica et al. papers (papers/ directory in work_dir). "Early stopping" technique adopted in all configs. See `paper-discovery.md` for details.

## Notable Qualitative Findings

1. **Security lens session limits** — consistently hit 40-50 turns on this codebase, aborted in C2/C3 original runs
2. **C1 blind spot replication** — all 4 repetition variants missed batch effect correction (same gap 4x)
3. **Critical-review caught STARsolo mode error** — scientifically critical finding from the reference scripts
4. **C4 > C5 surprise** — typed resolution templates may be too rigid for domain-specific synthesis where natural language reasoning works better
