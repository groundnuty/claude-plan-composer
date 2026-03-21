# Merged Plan Refinement Changelog

## Changes Made

1. **Section 4.1**: Added batched inference pseudocode (`create_length_buckets`, `batched_predict`) showing how to replace the sequential loop, plus `tf.data.Dataset` pipeline alternative. (Issue 1 — critical, content_loss from performance/critical-review)

2. **Section 4.4 (new)**: Added "Hardware Auto-Detection and Runtime Configuration" section with actual Python code for GPU/CPU detection, thread configuration, and `RuntimeConfig`. Added disk I/O throughput analysis (SSD vs HDD timing) and memory utilization profile. Renumbered subsequent subsections (4.5→4.6, 4.6→4.7, 4.7→4.8). (Issue 2 — critical, content_loss from performance)

3. **Section 2.3**: Added MMseqs2 search performance target: "<30 minutes on 8 CPU cores for 200K queries against 1.2M targets" and contact map transfer timing: "~0.05 sec/protein, ~21 minutes on 8 cores". (Issue 6 — important, content_loss from performance)

4. **Section 11.2**: Added `--db-readonly` flag for shared filesystem HPC deployments, `--no-cache` flag to prevent intermediate data persistence, HTTPS certificate validation for model downloads, and export control note. (Issue 4 — important, shallow_treatment from security)

5. **Section 8.1 Level 2**: Rewrote to clarify that domain-level attribution works in two modes: (a) ONNX-default mode reports Pfam domain presence and GO term correlation without GradCAM, (b) TF+saliency mode overlays GradCAM scores onto domains. Added "TF Required?" column to saliency performance table. (Issue 5 — important, contradiction between ONNX default and GradCAM requirement)

6. **Section 5.3 item 5**: Added "via HTTPS with certificate validation" to model download description. (Issue 4 supplement)

7. **Appendix B**: Updated "Unique Insights Incorporated" from performance and security to reflect newly added content. Added trRosetta to "Excluded Items" with rationale.

## Issues Acknowledged but Not Fixed

- **Issue 3** (maintainability reusability subsection): Added brief comments in package structure noting reusable components but did not add a full reusability section — would add length without improving executability.
- **Issue 7** (trRosetta coevolution): Added to excluded items list with rationale — ESM-2 covers the GPU case and CNN fallback handles CPU.
- **Issue 8** (source tags): Kept intentionally for merge traceability.
