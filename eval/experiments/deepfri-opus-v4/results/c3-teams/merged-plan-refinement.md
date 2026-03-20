# Merged Plan Refinement Changelog

## Changes Applied (from self-critique)

1. **Section 14: Added Critical Failure Modes subsection** (Issue 1, critical) — Restored 5 project-killing scenarios from critical-review plan with concrete fallbacks, including ONNX conversion failure, low AFDB coverage, batch numerical divergence, binary distribution failure, and adoption risk due to slow laptop performance.

2. **Section 5.6: Added structure resolution bottleneck note and competitive context** (Issue 2, critical) — Added explicit note that MMseqs2 search takes 10-30 min and that structure resolution (not inference) is the dominant cost. Added EggNOG-mapper speed comparison (~1-2 hours for 200K) as competitive benchmark for --fast mode.

3. **Section 5.6.1: Added Missing Benchmarks to Collect** (Issue 3, important) — Added 4 specific unvalidated performance estimates that must be measured empirically during development: ESM-2 extraction speed, MMseqs2 search time, memory high-water mark, and cache hit rate.

4. **Section 10.3 + 10.1: Added CAFA benchmark and wet-lab validation** (Issue 4, important) — Added CAFA benchmark proteins for published comparability, wet-lab validation candidate identification (top-10 novel predictions), and noted 1e-3 tolerance for batch-vs-single comparison (vs 1e-5 for ONNX-vs-TF backend equivalence).

5. **Section 11: Fixed contradictory laptop throughput estimates** (Issue 5, important) — Clarified that laptop throughput is ~10 prot/min for tiered mode (~14 days) vs ~30 prot/min for CNN-only --fast mode (~5 days). Added EggNOG-mapper speed comparison to operational guidance.

6. **Section 3.1: Added threshold rationale** (Issue 8, important) — Added explanation for 90% (MMseqs2) and 30% (Foldseek) identity thresholds, including the critical insight from the DeepFRI paper that "the sequence branch has the largest weight," making the model robust to structural noise.

## Issues Acknowledged but Not Fixed

- Issue 6 (important): Sequence encoder swappability already partially covered in extension points table; adding more would bloat the section
- Issue 7 (minor): Tier 1a/1b prose slightly verbose but clear via code examples
- Issue 9 (minor): Not actually an issue in merged plan — storage sizes correctly differentiated
- Issue 10 (minor): Galaxy platform intentionally omitted as scope creep
- Issue 11 (minor): Source attributions kept per task requirements despite slight readability cost
- Issue 12 (minor): stdin/stdout pipe support already included in Section 8.3
