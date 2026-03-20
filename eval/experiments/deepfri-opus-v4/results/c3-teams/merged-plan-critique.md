---
total_issues: 12
by_severity:
  critical: 2
  important: 5
  minor: 5
by_type:
  content_loss: 5
  contradiction: 2
  shallow_treatment: 3
  bloat: 2
by_lens:
  compatibility: 3
  critical-review: 4
  performance: 2
  usability: 3
issues_fixed: 6
issues_acknowledged_not_fixed: 6
---

## Self-Critique of Merged Plan

### Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: critical-review
- **Original content**: The critical-review plan has a detailed section (10.1) "Critical Assessment of the Plan Overall" with five specific failure modes that could kill the project outright: (1) ONNX conversion impossible, (2) AFDB covers <30%, (3) batch inference changes numerical results, (4) binary distribution fails, (5) biologists don't adopt because 7 hours is too slow. Each has a concrete fallback.
- **What merged plan has**: Risk register R1-R10 covers some of these but the "what could make this plan fail outright" framing with numbered failure scenarios and specific fallback for each is lost. The merged plan risk register is more bureaucratic/tabular and less actionable.
- **Fix**: Add a "Critical Failure Modes" subsection to Section 14 with the 5 specific kill-the-project scenarios and their concrete fallbacks.
- **Fixed**: yes

### Issue 2
- **Type**: content_loss
- **Severity**: critical
- **Lens**: critical-review
- **Original content**: The critical-review plan Section 9.4 explicitly states "7 hours on a laptop is actually quite long... EggNOG-mapper can annotate 200K proteins in ~1-2 hours" and proposes a "fast mode" CNN-only path. The performance plan Section 3.3 notes "The throughput estimates assume contact map retrieval is not the bottleneck. MMseqs2 search of 200K queries against AlphaFold DB could take 10-30 minutes even with fast hardware. The actual bottleneck may be I/O, not inference."
- **What merged plan has**: The merged plan mentions --fast mode briefly in Section 5.6 but doesn't prominently address the competitive comparison with EggNOG-mapper or the fact that structure resolution (not inference) may be the real bottleneck. The "Key insight" box mentions this but doesn't quantify the MMseqs2 search time.
- **Fix**: Add MMseqs2 search time estimate (10-30 min for 200K queries) to bottleneck analysis. Make the EggNOG-mapper speed comparison explicit in Section 11 operational guidance.
- **Fixed**: yes

### Issue 3
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: performance
- **Original content**: The performance plan Section 3.3 details a "Missing benchmarks to collect during development" list: (1) ESM-2 attention map extraction speed per protein length, (2) MMseqs2 search time against full AFDB index, (3) Memory high-water mark during batch inference with largest bucket, (4) Contact map cache hit rate on real UHGP data after Tier 1. These are concrete unknowns that must be measured.
- **What merged plan has**: These specific missing benchmarks are not listed. The plan states performance targets but doesn't flag what's estimated vs. what needs empirical measurement.
- **Fix**: Add "Missing benchmarks to collect" subsection in Section 5.6 or 10.4 listing these 4 specific unknowns.
- **Fixed**: yes

### Issue 4
- **Type**: content_loss
- **Severity**: important
- **Lens**: usability
- **Original content**: The usability plan Section 8.1 has detailed "Correctness Validation" with regression tests against original DeepFRI on 100 well-characterized proteins with epsilon=0.01 tolerance for batching effects. Section 8.2 includes CAFA benchmark proteins and wet-lab validation candidates (top-10 novel predictions).
- **What merged plan has**: CAFA benchmarks are not mentioned. Wet-lab validation candidates are not mentioned. The regression test epsilon is set at 1e-5 (from compatibility plan) rather than the more practical 0.01 (from usability plan acknowledging batching effects).
- **Fix**: Add CAFA benchmark to Test Set 1. Add wet-lab validation candidate identification to Section 10.3. Keep the strict 1e-5 for ONNX-vs-TF validation but add a separate batching tolerance.
- **Fixed**: yes

### Issue 5
- **Type**: contradiction
- **Severity**: important
- **Lens**: compatibility, performance
- **Original content**: The compatibility plan estimates ~10 proteins/min on laptop (~14 days for 200K). The performance plan estimates 5 proteins/sec on laptop (~11 hours). The critical-review plan estimates ~8 proteins/sec (~7 hours). These wildly differ.
- **What merged plan has**: Section 5.6 lists "~10-30 prot/min" for laptop which is a reasonable middle ground, but Section 11 says "~10 prot/min (~14 days CNN-only)" which contradicts. The 14-day estimate is for the full tiered pipeline, while 10 prot/min with CNN-only should be ~14 days for 200K — but CNN-only should be much faster than tiered.
- **Fix**: Clarify that laptop estimates differ by mode: CNN-only ~30 prot/min (~5 days), tiered with ESM-2-8M ~10 prot/min (~14 days). The 14-day figure is for full tiered on CPU, not CNN-only.
- **Fixed**: yes

### Issue 6
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: usability
- **Original content**: The usability plan Section 7.1 has a detailed plugin architecture diagram showing composable layers (CLI -> Pipeline Orchestrator -> Structure Resolver / Sequence Encoder / Inference Engine / Interpretability Engine -> Data Layer) with specific swappable backends listed for each (e.g., ESM2Encoder, ProtTransEncoder, PyTorchEngine).
- **What merged plan has**: Section 9.1 has a simpler plugin architecture focused on FeatureExtension and ContactMapProvider but misses the Sequence Encoder swappability (LSTM -> ESM-2) and Inference Engine swappability (TF -> ONNX -> PyTorch).
- **Fix**: Add the sequence encoder and inference engine as explicit swap points in Section 9.2 extension points table (already partially there with "ESM-2 encoder" row). Acknowledge these are v2 goals.
- **Fixed**: no (already partially covered; adding more detail would bloat the section)

### Issue 7
- **Type**: bloat
- **Severity**: minor
- **Lens**: compatibility
- **Original content**: N/A
- **What merged plan has**: Section 3.1 Tier 1 has both MMseqs2 and Foldseek sequence-mode search described, which creates some confusion about whether these are truly separate sub-tiers or redundant. The decision logic (3.2) shows Tier 1a (MMseqs2) then Tier 1b (Foldseek sequence mode), which is clear in code but the prose could be tighter.
- **Fix**: Minor prose tightening only — not actionable enough to warrant changes.
- **Fixed**: no (minor, prose is clear enough via code)

### Issue 8
- **Type**: content_loss
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Section 3.3 notes "The 30% identity threshold for Tier 1 is somewhat arbitrary. Below ~30% identity, homology models can have significant structural errors, especially in loop regions. Contact maps derived from erroneous structures could mislead the GCN." Also notes the DeepFRI authors state "the sequence branch has the largest weight" suggesting even imperfect contact maps have minor effect.
- **What merged plan has**: The merged plan uses 90% identity for MMseqs2 (Tier 1) and 30% for Foldseek (Tier 1b), but doesn't discuss the biological rationale for these thresholds or the key insight that the sequence branch dominates predictions anyway.
- **Fix**: Add a brief note about threshold rationale and the "sequence branch has largest weight" insight to Section 3.1.
- **Fixed**: yes

### Issue 9
- **Type**: contradiction
- **Severity**: minor
- **Lens**: performance, compatibility
- **Original content**: Performance plan says standard DB is ~50GB for ESM Atlas gut subset + AFDB. Compatibility plan says total ~5GB.
- **What merged plan has**: Section 4.2 correctly differentiates: minimal ~5 GB, standard ~50 GB. No contradiction in merged plan.
- **Fix**: None needed.
- **Fixed**: no (not actually an issue in merged plan)

### Issue 10
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: usability
- **Original content**: Usability plan Section 9.4 has detailed cloud cost estimates for AWS, GCP with specific instance types. Also mentions Galaxy platform integration as a future extension.
- **What merged plan has**: Cloud cost estimates are included in Section 11. Galaxy is not mentioned.
- **Fix**: Galaxy is a v2 concern and appropriately omitted.
- **Fixed**: no (intentionally omitted as scope creep)

### Issue 11
- **Type**: bloat
- **Severity**: minor
- **Lens**: N/A
- **Original content**: N/A
- **What merged plan has**: Some [Source: X] attributions appear multiple times in the same paragraph, making the text slightly harder to read.
- **Fix**: Reduce redundant source attributions where the entire subsection is already attributed.
- **Fixed**: no (minor readability issue; attributions are per the task requirements)

### Issue 12
- **Type**: content_loss
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: The critical-review plan uniquely proposes stdin/stdout pipe support ("cat proteins.fasta | deepfri-scale predict --output-format tsv > annotations.tsv") for Unix pipeline composition.
- **What merged plan has**: This is included in Section 8.3 under "Standard streams." Covered.
- **Fix**: None needed.
- **Fixed**: no (already covered)
