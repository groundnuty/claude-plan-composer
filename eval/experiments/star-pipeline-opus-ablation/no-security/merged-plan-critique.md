---
total_issues: 6
by_severity:
  critical: 1
  important: 3
  minor: 2
by_type:
  content_loss: 2
  contradiction: 1
  shallow_treatment: 2
  bloat: 1
by_lens:
  critical-review: 3
  maintainability: 1
  performance: 2
issues_fixed: 4
issues_acknowledged_not_fixed: 2
---

## Issue 1
- **Type**: contradiction
- **Severity**: critical
- **Lens**: performance
- **Original content**: The performance plan specifies multi-sample batching where each Batch job receives a *list* of samples to process sequentially on one instance. The batch_wrapper.sh iterates over a SAMPLE_LIST file.
- **What merged plan has**: The Step Functions orchestration diagram says "AWS Batch job per sample" in the Map state, which contradicts multi-sample batching. If each Map branch submits one Batch job per sample, then multi-sample batching (7 samples/instance) doesn't happen — each instance processes only 1 sample.
- **Fix**: Clarify that the Map state fans out per *batch of samples* (groups of 7-10), not per individual sample. Each Map branch submits a Batch job with a sample list. Alternatively, clarify that Batch's compute environment handles the batching by scheduling multiple jobs on the same instance, but this conflicts with the `--genomeLoad LoadAndKeep` shared memory approach which requires the batch_wrapper.sh pattern.
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Critical-review §7 includes a detailed risk about non-human contamination: "a mouse sample could map at 50-70% to the human genome due to sequence conservation" and suggests Kraken2 taxonomic classification as mitigation.
- **What merged plan has**: Brief mention in §16 about "mouse xenografts labeled human" but no discussion of mouse-human sequence conservation causing false-positive mapping rates above the 60% threshold.
- **Fix**: Add a note in §7.1 or §7.2 that mouse xenograft samples can pass the 60% mapping rate threshold due to sequence conservation, and that this is a known limitation.
- **Fixed**: yes

## Issue 3
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Critical-review §9 has a detailed discussion of `--limitGenomeGenerateRAM` noting the original SLURM script uses 168632691637 (~168 GB), and that the toplevel assembly requires ~160 GB RAM for index generation. The plan recommends r5.4xlarge (128 GB) which may be insufficient.
- **What merged plan has**: States "r5.4xlarge (16 vCPUs, 128 GB RAM)" for index build with "STAR genomeGenerate needs ~100–160 GB RAM" — the upper bound exceeds the instance's memory.
- **Fix**: Change Stage 0 instance to r5.8xlarge (256 GB) or r5.4xlarge only if using primary assembly (which needs less RAM). Since we recommend primary assembly, 128 GB should suffice, but note that if toplevel is used, r5.8xlarge is needed.
- **Fixed**: yes

## Issue 4
- **Type**: content_loss
- **Severity**: important
- **Lens**: maintainability
- **Original content**: Maintainability plan §10.5 discusses testability including "Mocking: S3 interactions can be tested with LocalStack. Batch jobs can be tested locally as Docker containers with environment variables simulating the Batch environment."
- **What merged plan has**: LocalStack mentioned only in the Appendix as "included" but not actually described anywhere in the testing section (§12).
- **Fix**: Add a note in §12 Phase 1 that container-level testing can be done locally with Docker + LocalStack for S3 mocking, without requiring AWS infrastructure.
- **Fixed**: yes

## Issue 5
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: performance
- **Original content**: Performance plan §4.2 includes detailed per-sample timing breakdown (prefetch 1-10 min, fasterq-dump 2-25 min, index load 5-8 min, STAR 5-60 min) with typical vs. large sample comparisons.
- **What merged plan has**: Only aggregate "~20 min average" in §2.3 without the detailed breakdown.
- **Fix**: Add a per-sub-step timing table in §2.3 showing typical vs. worst-case durations.
- **Fixed**: no — the aggregate estimate is sufficient for planning; the detailed breakdown is available during Phase 1 testing benchmarks.

## Issue 6
- **Type**: bloat
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: N/A
- **What merged plan has**: The Appendix "Comparison Notes" section lists included/excluded insights, which is useful for the merge process but adds ~30 lines that won't be needed by an implementer.
- **Fix**: Could be removed for a cleaner plan, but it serves as documentation of merge provenance.
- **Fixed**: no — retained as merge provenance documentation; low cost, some value for reviewers.
