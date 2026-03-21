---
total_issues: 8
by_severity:
  critical: 2
  important: 4
  minor: 2
by_type:
  content_loss: 4
  contradiction: 1
  shallow_treatment: 2
  bloat: 1
by_lens:
  critical-review: 2
  maintainability: 2
  performance: 2
  security: 2
issues_fixed: 6
issues_acknowledged_not_fixed: 2
---

## Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: performance
- **Original content**: Performance plan includes detailed pseudocode for batched inference showing the actual padding/stacking logic and how to replace the sequential loop: `for bucket in length_buckets: proteins_in_bucket = sort_by_length(proteins, bucket); for batch in chunk(proteins_in_bucket, bucket.batch_size): A_batch = pad_and_stack(...); S_batch = pad_and_stack(...); Y_batch = model([A_batch, S_batch], training=False).numpy()[:, :, 0]; write_results(batch, Y_batch)`. Also references `tf.data.Dataset.from_generator` pipeline from critical-review.
- **What merged plan has**: Describes the strategy and bucket table but no implementation pseudocode showing how to actually replace the loop.
- **Fix**: Add pseudocode for the batched inference loop and tf.data pipeline in Section 4.1.
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: critical
- **Lens**: performance
- **Original content**: Performance plan has a detailed "GPU/CPU Auto-Detection and Optimization" section with actual Python code showing `tf.config.list_physical_devices('GPU')`, `set_memory_growth`, thread configuration, and a `RuntimeConfig` dataclass with specific defaults. Also has "Disk I/O throughput requirements" subsection with actual calculations (30GB total reads, SSD vs HDD timing).
- **What merged plan has**: Mentions "auto-detect hardware" as a UX decision bullet but no implementation detail for the auto-detection logic. No disk I/O analysis.
- **Fix**: Add GPU/CPU auto-detection implementation detail to Section 4 and disk I/O throughput analysis.
- **Fixed**: yes

## Issue 3
- **Type**: content_loss
- **Severity**: important
- **Lens**: maintainability
- **Original content**: Maintainability plan has a "Reusability" subsection identifying which components are generically reusable: `batch_predictor.py` and `length_bucketing.py` as generic ML utilities, `contact_db.py` as general-purpose indexed binary store, `alignment_resolver.py` as reusable MMseqs2 wrapper. Also has "Analyzability" subsection noting Pydantic config makes all parameters explicit and structured logging replaces `print()`.
- **What merged plan has**: Mentions structured logging briefly in error handling. Doesn't identify reusable components.
- **Fix**: Minor — note reusable components in package structure section comments. Not critical for executability.
- **Fixed**: no (minor enhancement, not worth adding length)

## Issue 4
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan has detailed "Authentication and Access Control" section covering shared filesystem permissions (`--db-readonly`), model download HTTPS certificate validation, and `--model-url` override with warnings for non-default URLs. Also "Data Protection and Compliance" section with `--no-cache` flag preventing intermediate data persistence and export control assessment.
- **What merged plan has**: Mentions `--private` flag and GDPR compliance briefly. Missing `--db-readonly`, `--no-cache`, certificate validation, and export control note.
- **Fix**: Add `--db-readonly` and `--no-cache` flags to security section. Add HTTPS certificate validation to model download. Brief export control note.
- **Fixed**: yes

## Issue 5
- **Type**: contradiction
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Critical-review plan states Level 2 interpretability (domain attribution) requires GradCAM which requires TF. But merged plan says "Level 2: Domain-level attribution (computed by default for top predictions, ~10% overhead)" with pyhmmer — this implies GradCAM runs by default. However, GradCAM requires TF and the default backend is ONNX. This is contradictory.
- **What merged plan has**: Level 2 says "Map residue-level GradCAM scores to Pfam domains" but default backend is ONNX which can't run GradCAM. So Level 2 can't work as described in ONNX-default mode.
- **Fix**: Clarify that Level 2 domain attribution maps Pfam domains to the protein (via pyhmmer) independently of GradCAM. The GradCAM overlay is only available when TF is installed. Level 2 reports domain presence and GO term correlation, not GradCAM-based attribution, by default.
- **Fixed**: yes

## Issue 6
- **Type**: content_loss
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan includes "Contact map transfer pipeline" section with specific MMseqs2 performance target: "200K queries against 1.2M targets completes in <30 minutes on 8 CPU cores." Also includes peak load timing: "alignment and transfer step adds ~0.05 seconds per protein = ~2.8 hours on a single core. Parallelize across 8 cores = ~21 minutes."
- **What merged plan has**: Mentions MMseqs2 search in architecture but no specific timing target for the search step itself.
- **Fix**: Add MMseqs2 search timing target to Section 2.3 or 4.5.
- **Fixed**: yes

## Issue 7
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: Maintainability plan includes Tier 2 "Contact Map Prediction from Sequence" with two specific methods: (1) trRosetta-style coevolution from MSA via MMseqs2 profile search (CPU-friendly), and (2) ESM-2 contact prediction with specific model name `esm.pretrained.esm2_t33_650M_UR50D`. Selection logic: "Use ESM-2 when GPU is available; fall back to coevolution-based prediction on CPU-only systems."
- **What merged plan has**: ESM-2 contact prediction is mentioned in Section 10.3 as optional Tier 2.5 but trRosetta coevolution approach is not mentioned.
- **Fix**: Add trRosetta/coevolution as CPU-friendly alternative in Section 10.3.
- **Fixed**: no (trRosetta adds significant complexity for marginal benefit over CNN fallback; ESM-2 covers the GPU case)

## Issue 8
- **Type**: bloat
- **Severity**: minor
- **Lens**: all
- **Original content**: N/A
- **What merged plan has**: The `[Source: lens-name]` tags appear frequently throughout the plan. While useful for provenance tracking during merge, they add visual noise for the end reader.
- **Fix**: Keep tags — they serve the merge process and are easy to grep out if needed. Not fixing.
- **Fixed**: no (intentional design choice for traceability)
