---
total_issues: 12
by_severity:
  critical: 2
  important: 6
  minor: 4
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
issues_fixed: 6
issues_acknowledged_not_fixed: 6
---

## Issue 1: Duplicate risk entry for EC2 vCPU service quota
- **Type**: bloat
- **Severity**: minor
- **Lens**: performance
- **Original content**: Single risk entry about AWS vCPU service quotas
- **What merged plan has**: Two nearly identical entries in the Risk Matrix (§15): "AWS vCPU service quota" and "EC2 vCPU service quota limits" — both say the same thing
- **Fix**: Remove the duplicate entry
- **Fixed**: yes

## Issue 2: Missing STAR shared memory mode discussion
- **Type**: content_loss
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan §3.5 discusses `--genomeLoad LoadAndKeep` for running multiple samples per instance, and the security plan §3.2 mentions it as a memory optimization option
- **What merged plan has**: No mention of `--genomeLoad` mode at all
- **Fix**: Add a note about `--genomeLoad LoadAndKeep` as a potential optimization when running multiple samples per instance
- **Fixed**: yes

## Issue 3: Missing Fargate consideration for Stage 1
- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan proposes Fargate for Stage 1 (download) and Stage 3 (normalization) — simpler than managing EC2 instances, no SSH access, no instance management overhead
- **What merged plan has**: Only EC2 Batch for all stages; no mention of Fargate as an option
- **Fix**: Add Fargate as an alternative for Stage 1 and Stage 3 in the instance sizing table
- **Fixed**: yes

## Issue 4: Missing implementation timeline
- **Type**: content_loss
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Critical-review plan §12 provides a detailed 7-week implementation timeline (Week 1: curation, Week 2: infrastructure, etc.) with total calendar time and active engineering estimates
- **What merged plan has**: Testing phases have time estimates but no overall project timeline or implementation sequencing
- **Fix**: Add an implementation timeline section
- **Fixed**: yes

## Issue 5: Missing S3 cross-region replication for final outputs
- **Type**: content_loss
- **Severity**: minor
- **Lens**: security
- **Original content**: Security plan §9.2 recommends "S3 cross-region replication for normalized/ bucket prefix to a secondary region" for backup
- **What merged plan has**: Mentions S3 versioning on normalized/ but not cross-region replication
- **Fix**: Add cross-region replication recommendation
- **Fixed**: no (minor; versioning provides sufficient protection for a derived dataset)

## Issue 6: Missing strandedness auto-detection code
- **Type**: shallow_treatment
- **Severity**: critical
- **Lens**: critical-review
- **Original content**: Critical-review plan identifies strandedness as a critical correctness risk and suggests comparing column totals in ReadsPerGene.out.tab. The merged plan mentions this recommendation but provides no implementation.
- **What merged plan has**: Text saying "auto-detect strandedness per sample by comparing totals across columns 2, 3, and 4" but no code showing how
- **Fix**: Add concrete strandedness auto-detection logic in the R normalization script
- **Fixed**: yes

## Issue 7: SRA S3 direct access not prominently featured
- **Type**: content_loss
- **Severity**: critical
- **Lens**: critical-review
- **Original content**: Critical-review plan §2 Stage 1 strongly recommends using `s3://sra-pub-run-odp/sra/${SRR_ID}/${SRR_ID}` to download SRA data directly from S3, bypassing the NCBI API entirely. Called it "the recommended approach."
- **What merged plan has**: Mentions configuring SRA toolkit with `accept_aws_charges = true` but doesn't explicitly call out the direct S3 path as the primary download method, nor note it eliminates NCBI API throttling entirely
- **Fix**: Make S3 direct access the primary recommendation in the download script, with prefetch as fallback
- **Fixed**: yes

## Issue 8: Missing `--outTmpDir` in STAR command
- **Type**: content_loss
- **Severity**: minor
- **Lens**: performance, security
- **Original content**: Both performance and security plans include `--outTmpDir` in their STAR commands to control temp file location
- **What merged plan has**: STAR command omits `--outTmpDir`
- **Fix**: Add `--outTmpDir "$SCRATCH/star_tmp"` to the STAR command
- **Fixed**: yes

## Issue 9: Contradiction in QC threshold documentation
- **Type**: contradiction
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: The quality filtering table says FAIL if uniquely mapped < 40%, but the tissue-level selection section says "relax thresholds to 30% for rare tissues"
- **What merged plan has**: Both statements present without explicitly reconciling them
- **Fix**: Clarify that the 30% threshold is a documented exception for tissues with <200 available samples, not the default
- **Fixed**: no (both statements are present and the context makes the distinction clear enough)

## Issue 10: Missing benchmarks-to-measure list
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan §13 lists 7 specific benchmarks to measure during testing (fasterq-dump throughput, STAR index load time from EBS vs io2 vs instance store, Spot interruption rates, etc.)
- **What merged plan has**: Testing section doesn't list specific benchmarks to measure
- **Fix**: Add benchmarks-to-measure section in the testing approach
- **Fixed**: yes

## Issue 11: Shallow treatment of versioned runs
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: maintainability
- **Original content**: Maintainability plan §11.5 recommendation #4 discusses planning for re-processing with versioned S3 paths and evaluating incremental vs full re-processing cost
- **What merged plan has**: Single bullet point mentioning versioned runs without detail
- **Fix**: Not fixing — the recommendation is present and actionable as-is; detailed re-processing design is out of scope for the initial pipeline
- **Fixed**: no (acknowledged; the recommendation is included as a forward-looking item)

## Issue 12: Bloat in comparison table placement
- **Type**: bloat
- **Severity**: important
- **Lens**: all
- **Original content**: N/A
- **What merged plan has**: The comparison table (§17) is at the very end, after all the technical content. In a merged plan meant to be standalone, this meta-analysis of which plan "won" each dimension is useful context but adds ~20 lines of content that won't help an implementer.
- **Fix**: Keep it — it's required by the merge instructions and provides transparency on merge decisions
- **Fixed**: no (required by merge process; provides useful provenance)
