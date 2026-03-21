# Merged Plan Refinement Changelog

## Changes Applied

1. **Section 14, item 3 (protein fragments)** — Expanded from one sentence to a full paragraph with specific mitigation path: truncation evaluation, minimum length flagging, CNN fallback for fragments, future fragment-aware model variant. [Severity: critical, Type: content_loss, Source: critical-review]

2. **New Section 4.9.1 (Per-Stage Timing Breakdown)** — Added disk I/O throughput requirements (SSD vs HDD), per-stage timing table (MMseqs2 search, contact map transfer, GCN/CNN inference, output writing), and GPU utilization analysis showing GPU is compute-bound not memory-bound on GConv operations. [Severity: critical, Type: content_loss, Source: performance]

3. **New Section 9.2.1 (Maintainability Assessment)** — Added reusability analysis (batch_predictor, contact_db, mmseqs wrapper as generic utilities), analyzability (Pydantic config, structured logging), and testability (protocol-based mocking, pure functions for contact map transfer). [Severity: important, Type: content_loss, Source: maintainability]

4. **New Section 12.1 (Summary of Key Technical Decisions)** — Added consolidated 12-row decision table covering inference runtime, structure resolution, CLI framework, config management, build system, test framework, contact DB format, checkpoint format, distribution channels, and saliency method. [Severity: important, Type: content_loss, Source: maintainability]

5. **Phase 2, new item 6 (empirical AFDB hit rate measurement)** — Added explicit early-stage measurement of actual UHGP hit rates against AFDB/PDB to validate Tier distribution assumptions before committing to architecture. [Severity: important, Type: shallow_treatment, Source: critical-review]

6. **Issue 6 (per-stage timing)** — Addressed by Fix 2 above; no separate change needed.

## Issues Acknowledged But Not Fixed

7. **LMDB storage alternative** (minor, security) — LMDB mentioned as preferred for high-throughput random reads in security plan. Not added because scipy sparse and custom indexed binary are adequate alternatives, and LMDB would add another dependency.

8. **Organism-specific database subsets** (minor, performance) — Performance plan suggests per-phylum structure libraries (Bacteroidota, Firmicutes, etc.). Not added because UHGP-specific tier serves similar purpose with less maintenance burden.

9. **Security section detail level** (minor, bloat) — GDPR/export control entries may seem legalistic but serve institutional adoption needs. Kept as-is.

10. **Test file organization** (minor, maintainability) — Specific pytest fixture layout omitted. Categories are sufficient for architectural plan.

11. **Performance targets redundancy** (minor, bloat) — Sections 4.9 and 11 overlap. Acceptable because they serve different audiences (engineers vs. users).

12. **Identity threshold disagreement** (minor, contradiction) — Critical-review uses 50%, others use 30%. Already addressed in Section 3.5 (Identity Threshold Calibration) which recommends empirical validation.
