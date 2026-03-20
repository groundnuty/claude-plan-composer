---
total_issues: 5
by_severity:
  critical: 1
  important: 2
  minor: 2
by_type:
  content_loss: 2
  contradiction: 1
  shallow_treatment: 1
  bloat: 1
by_lens:
  critical-review: 2
  security: 1
  performance: 1
  maintainability: 1
issues_fixed: 3
issues_acknowledged_not_fixed: 2
---

## Issue 1
- **Type**: contradiction
- **Severity**: critical
- **Lens**: critical-review
- **Original content**: Critical-review plan states: "**Critical decision: `--quantMode GeneCounts` eliminates the need for BAM output.** ... we can use `--outSAMtype None` (no BAM output)" and notes "128 GB provides safe headroom" explanation references "BAM sorting buffers" which are irrelevant when using `--outSAMtype None`.
- **What merged plan has**: Section 3.1 says "with BAM sorting buffers and working memory, total usage can reach 50–60 GB for large samples" to justify 128 GB. But Section 5.3 uses `--outSAMtype None`, meaning no BAM sorting occurs.
- **Fix**: Update the 128 GB justification to remove BAM sorting reference. With `--outSAMtype None`, STAR memory is ~32 GB index + ~5–10 GB working buffers = ~40–45 GB. 128 GB still provides good headroom but the rationale should be accurate.
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Critical-review's EBS Fast Snapshot Restore discussion: "EBS Fast Snapshot Restore enabled in the target AZs. This costs $0.75/AZ/hour for the snapshot but ensures instant full-performance access. For a 48-hour pipeline run across 2 AZs, the FSR cost is ~$72." Also notes that EBS snapshots have lazy-loading behavior: "EBS snapshot restore can be slow for cold reads (data is lazily loaded from S3). First access to index pages may be slow unless you use `fio` to warm the volume."
- **What merged plan has**: Recommends EBS snapshot but doesn't mention the lazy-loading cold-read risk or EBS Fast Snapshot Restore option.
- **Fix**: Add a note about EBS snapshot lazy loading and the FSR option in Section 3.3.
- **Fixed**: yes

## Issue 3
- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan mentions Fargate as a higher-isolation option: "For higher isolation, use Fargate launch type (each task runs in its own micro-VM)." Also mentions container escape risk mitigation.
- **What merged plan has**: No mention of Fargate as an isolation option or container escape considerations.
- **Fix**: Add a brief note in the security section about Fargate as an option for higher compute isolation.
- **Fixed**: yes

## Issue 4
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: performance
- **Original content**: Performance plan includes AWS Open Data S3 bucket reference `s3://sra-pub-run-odp/` as a specific alternative to avoid NCBI API throttling. Also mentions that using this path "avoids NCBI API throttling entirely" and "may reduce download time by 30–50%".
- **What merged plan has**: Mentions the S3 mirror in Section 9.2 networking but doesn't update the Stage 1 script to show how to use it, or provide the specific bucket path in the download script itself.
- **Fix**: Minor — the bucket path is mentioned in Section 9.2. Adding it to the script would be nice but isn't critical since prefetch handles the routing. Acknowledged but not fixed.
- **Fixed**: no

## Issue 5
- **Type**: bloat
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: N/A
- **What merged plan has**: The maintainability "analyzability" and "testability" subsections from the maintainability plan were partially incorporated but the detailed "easy to debug" / "hard to debug" breakdown was dropped. This is acceptable — the merged plan already covers testability in Section 12 and debugging via monitoring in Section 13. The omission reduces bloat.
- **Fix**: No fix needed — this was a conscious choice to avoid redundancy.
- **Fixed**: no
