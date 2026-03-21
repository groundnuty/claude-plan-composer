---
total_issues: 12
by_severity:
  critical: 2
  important: 5
  minor: 5
by_type:
  content_loss: 6
  contradiction: 1
  shallow_treatment: 3
  bloat: 2
by_lens:
  critical-review: 4
  maintainability: 3
  performance: 3
  security: 2
issues_fixed: 7
issues_acknowledged_not_fixed: 5
---

## Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: critical-review
- **Original content**: The critical-review plan has an extensive "What This Plan Does NOT Address (Honest Gaps)" section that includes specific discussion of protein fragments: "Metagenomic proteins are often incomplete (truncated by assembly errors). The GCN model has never been evaluated on fragments. Prediction accuracy on fragments is unknown and could be poor." It also addresses taxonomic context, real-time updates, and confidence calibration limitations in detail.
- **What merged plan has**: Section 14 covers these gaps but the treatment of protein fragments is brief (one sentence) and lacks the critical-review plan's suggested mitigation: evaluating fragment performance empirically and potentially training a fragment-aware variant.
- **Fix**: Expand Section 14 item 3 to include specific mitigation steps for fragments
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: critical
- **Lens**: performance
- **Original content**: The performance plan has a detailed "Capacity Planning and Resource Utilization" section (3.7) with specific disk I/O throughput requirements: "Loading 200K `.npz` files (average 150KB each) = ~30GB total reads. On SSD (500MB/s read): ~60 seconds for sequential reads. On HDD (100MB/s read): ~5 minutes." It also provides detailed GPU memory utilization analysis showing the GPU is actually memory-underutilized but compute-bound on GConv operations.
- **What merged plan has**: The merged plan mentions performance targets and scalability ceilings but omits the specific disk I/O analysis and the important finding that GPU is compute-bound (not memory-bound) on GConv operations.
- **Fix**: Add disk I/O throughput requirements and GPU utilization analysis to Section 4
- **Fixed**: yes

## Issue 3
- **Type**: content_loss
- **Severity**: important
- **Lens**: maintainability
- **Original content**: The maintainability plan has a full "Maintainability Assessment" section (11) analyzing modularity strengths, reusability of components (batch_predictor.py, length_bucketing.py as generic ML utilities), analyzability (Pydantic config, structured logging), and testability (protocol-based mocking). It also identifies that the only hard-to-test component is GradCAM.
- **What merged plan has**: The merged plan includes coupling analysis (Section 9.2) but lacks the explicit maintainability assessment that discusses reusability, analyzability, and testability qualities.
- **Fix**: Add maintainability assessment subsection to Section 9
- **Fixed**: yes

## Issue 4
- **Type**: content_loss
- **Severity**: important
- **Lens**: maintainability
- **Original content**: The maintainability plan provides a detailed "Key Technical Decisions" summary table (Section 12) listing all major architectural choices with rationale: default inference runtime (ONNX), structure resolution primary (MMseqs2), contact prediction fallback, CLI framework, config management, build system, test framework, contact DB format, checkpoint format, workflow integration.
- **What merged plan has**: Technical decisions are scattered throughout the plan but there is no consolidated summary table.
- **Fix**: Add consolidated technical decisions table
- **Fixed**: yes

## Issue 5
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: critical-review
- **Original content**: The critical-review plan discusses the AFDB coverage concern in detail: "AFDB v4 covers UniProt Reference Proteomes, but UHGP contains many proteins from uncultured organisms not in UniProt. The actual Tier 1 hit rate could be 15% rather than 30-40%." It recommends running the actual MMseqs2 search early to measure empirical hit rates.
- **What merged plan has**: The merged plan mentions AFDB coverage as a risk in the risk register but doesn't include the specific recommendation to run MMseqs2 search early in the project as a risk-reduction activity.
- **Fix**: Add explicit early-stage empirical measurement of AFDB hit rates to Phase 2
- **Fixed**: yes

## Issue 6
- **Type**: content_loss
- **Severity**: important
- **Lens**: performance
- **Original content**: The performance plan includes detailed per-tier timing estimates: "Contact map transfer: ~4 hours (single-threaded, ~0.07 sec/protein)" and "MMseqs2 search (200K queries): ~2 hours on 4 cores". It also breaks down bottleneck by tier: "If all 200K proteins fall into Tier 2, the alignment and transfer step adds ~0.05 sec/protein = ~2.8 hours single-core. Parallelize across 8 cores = ~21 min."
- **What merged plan has**: Overall wall time estimates but no per-stage timing breakdown showing which stage is the bottleneck on which hardware.
- **Fix**: Add per-stage timing breakdown to performance targets section
- **Fixed**: yes

## Issue 7
- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: The security plan has a dedicated section on LMDB as the preferred storage format for high-throughput random reads: "LMDB is preferred for high-throughput random reads; estimated total size for 200M contact maps: ~200-400 GB (compressed sparse representation)." It also discusses the SHA256 hash-based directory organization for contact maps.
- **What merged plan has**: Mentions scipy.sparse.save_npz and custom indexed binary with zstd but doesn't discuss LMDB or the hash-indexed directory structure.
- **Fix**: Add LMDB as an alternative storage option in the database section
- **Fixed**: no (minor detail; both scipy sparse and custom indexed binary are adequate alternatives, and adding LMDB would introduce another dependency without clear benefit over the existing options)

## Issue 8
- **Type**: contradiction
- **Severity**: minor
- **Lens**: critical-review, performance
- **Original content**: The critical-review plan uses a 50% identity threshold for Tier 2/3 boundary, while the performance plan and maintainability plan use 30% identity. The merged plan uses 30%.
- **What merged plan has**: Uses 30% consistently but doesn't acknowledge this was a point of disagreement or justify the choice.
- **Fix**: Add a note acknowledging this is a configurable threshold with the critical-review plan's recommendation to validate empirically
- **Fixed**: yes (already addressed in Section 3.5 Identity Threshold Calibration)

## Issue 9
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: performance
- **Original content**: The performance plan has specific pre-computed structure libraries for common microbial lineages: "Build curated structure libraries for Bacteroidota, Bacillota (Firmicutes), Proteobacteria, Actinobacteriota, Verrucomicrobiota" with per-phylum download packages of ~5-10GB each.
- **What merged plan has**: Mentions UHGP-specific database tier but not organism-specific subsets.
- **Fix**: Minor — acknowledge organism-specific database subsets as an option
- **Fixed**: no (the UHGP-specific tier serves a similar purpose; organism-specific subsets add maintenance burden)

## Issue 10
- **Type**: bloat
- **Severity**: minor
- **Lens**: security
- **Original content**: N/A
- **What merged plan has**: The security section (8) includes GDPR and export control entries that may be overly detailed for an open-source bioinformatics tool. These are valid concerns but the treatment is somewhat legalistic.
- **Fix**: No change needed — these are valuable for institutional adoption
- **Fixed**: no (keep as-is; security advocates correctly identified that clinical deployment contexts exist)

## Issue 11
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: The maintainability plan has a detailed test infrastructure section with specific pytest markers, fixture files, and conftest.py layout.
- **What merged plan has**: Testing section covers categories well but lacks the specific test file organization and fixture structure.
- **Fix**: Minor improvement — the categories are sufficient for an implementation plan
- **Fixed**: no (test organization is implementation detail, not architectural decision)

## Issue 12
- **Type**: bloat
- **Severity**: minor
- **Lens**: security, performance
- **Original content**: N/A
- **What merged plan has**: Some redundancy between Section 4.9 (Performance Targets), Section 11 (Resource Requirements Summary), and Section 4.10 (Scalability Ceiling). The performance targets appear in two places.
- **Fix**: Minor — the repetition serves different purposes (engineering targets vs. user-facing requirements)
- **Fixed**: no (acceptable redundancy; Section 4.9 is for engineers, Section 11 is for users planning hardware)
