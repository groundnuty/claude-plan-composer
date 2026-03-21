---
total_issues: 6
by_severity:
  critical: 1
  important: 3
  minor: 2
by_type:
  content_loss: 3
  contradiction: 1
  shallow_treatment: 1
  bloat: 1
by_lens:
  performance: 3
  critical-review: 1
  security: 1
  maintainability: 1
issues_fixed: 4
issues_acknowledged_not_fixed: 2
---

## Issue 1: Missing per-sample timing breakdown table
- **Type**: content_loss
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan §2.4 has a detailed per-sample timing table showing typical (5-12 min), large (28-50 min), and very large (45-85 min) samples with sub-step breakdowns (prefetch, fasterq-dump, STAR). Also has aggregate throughput projections at different concurrency levels (50/80/100/150 instances).
- **What merged plan has**: Only states "1-4 hrs (batch of 8)" per-job runtime in instance selection table, and "2.5 hrs/batch of 8" in cost estimation. No per-sample breakdown.
- **Fix**: Add a per-sample timing table and throughput projection table to Section 5 or a new subsection.
- **Fixed**: yes

## Issue 2: Batch job definition parameters missing
- **Type**: content_loss
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan §5.2 specifies exact Batch job definition parameters: vCPUs=14, memory=120GB, sharedMemorySize=33000 MiB, timeout=6 hours, retry strategy=2 attempts. These are crucial for preventing Batch from co-scheduling multiple jobs on one instance.
- **What merged plan has**: Only mentions sharedMemorySize in §5.2. Missing vCPUs, memory reservation, timeout, and the rationale for setting vCPUs=14 to prevent co-scheduling.
- **Fix**: Add a Batch job definition parameters subsection with the specific values and rationale.
- **Fixed**: yes

## Issue 3: NVMe RAID-0 setup should be in launch template, not container
- **Type**: contradiction
- **Severity**: critical
- **Lens**: performance
- **Original content**: Performance plan §5.2 notes "Launch template: NVMe RAID-0 setup in user data — Runs before container starts." The merged plan's bash script does `mdadm --create` inside the container, which requires root/privileged access that Batch containers typically don't have.
- **What merged plan has**: RAID-0 setup inside the container script (line 516-518 of merged plan).
- **Fix**: Move RAID-0 setup to the Batch launch template user data section and note this in the script. The container script should just mount or use the already-configured RAID.
- **Fixed**: yes

## Issue 4: Manifest format specification missing
- **Type**: content_loss
- **Severity**: important
- **Lens**: maintainability
- **Original content**: Maintainability plan §12 specifies exact manifest CSV format with columns: srr_id, tissue, estimated_size_gb, source_study. This is needed for the fused batch script to parse and for size-based routing of large samples.
- **What merged plan has**: References manifests but never specifies the format. The batch script expects JSON `{srr_id, tissue}` via env var, but doesn't show how manifests are converted to batch assignments.
- **Fix**: Add manifest format specification and note the Lambda that partitions manifest rows into batch assignments.
- **Fixed**: yes

## Issue 5: Idempotency design not explicitly stated
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: security
- **Original content**: Security plan §2.3 explicitly states: "Every job checks DynamoDB status before starting; if already SUCCESS, it exits immediately. This makes the entire pipeline safe to restart." The maintainability plan also emphasizes this.
- **What merged plan has**: Mentions "surgical re-runs" and DynamoDB tracking but doesn't explicitly state the idempotency check at container startup.
- **Fix**: Add a note about idempotency checking in the container startup pattern.
- **Fixed**: no (minor — the bash script would need a DynamoDB check at the start of each sample loop iteration, but it's implicit in the status tracking)

## Issue 6: Analysis sections at bottom add length without value for implementer
- **Type**: bloat
- **Severity**: minor
- **Lens**: all
- **Original content**: N/A
- **What merged plan has**: Sections "Phase 1 Analysis — Disagreement Classifications" and "Phase 3 — Constitutional Review" at the bottom are merge-process metadata, not implementation guidance.
- **Fix**: These are required by the task format and should be kept but could be more concise.
- **Fixed**: no (required by task format)
