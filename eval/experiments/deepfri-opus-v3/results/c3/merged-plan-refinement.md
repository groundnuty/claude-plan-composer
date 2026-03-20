# Merged Plan Refinement Changelog

## Changes Applied

1. **Section 3.4 — Added parallelism mechanism details** (Issue 6, minor, performance lens)
   - Added: `multiprocessing.Pool` for CPU-bound structure resolution, `concurrent.futures.ThreadPoolExecutor` for I/O-bound lookups
   - Why: Pipeline diagram said "(parallel CPU)" without specifying the mechanism

2. **Section 3.8 — Added per-protein latency targets and GPU VRAM capacity proof** (Issue 1, critical, performance lens)
   - Added per-protein latency table: CPU CNN 100-200ms, GCN 300-1000ms; GPU CNN 10-20ms, GCN 25-50ms
   - Added GPU memory capacity analysis proving the approach fits within any modern GPU (~1.5 GB peak)
   - Why: Aggregate throughput alone doesn't prove feasibility

3. **Section 4.4 — Added input format handling details** (Issue 3, important, compatibility lens)
   - Added handling for: multi-line FASTA, non-standard amino acids → X mapping, stop codon stripping, PDB+mmCIF support, multi-model PDB files, compressed inputs
   - Why: Edge-case handling is critical for diverse metagenomic data

4. **Section 7.1 — Added recommended package structure** (Issue 2, important, compatibility lens)
   - Added concrete module layout: `deepfri_scale/` with `cli.py`, `pipeline.py`, `predict/`, `structure/`, `io/` subdirectories
   - Why: An autonomous implementer needs concrete module organization

## Issues Acknowledged but Not Fixed

- **Contact map quality score as formal interface**: Already present as pLDDT > 70 threshold; different framing adds no substance
- **Sparse→dense conversion strategy**: Usability plan had a calculation error (32 GB vs correct 32 MB); no special strategy needed
- **Tier selection pseudocode redundancy**: Minor structural issue; actually fine since Section 1.3 shows logic, Section 3.4 shows execution flow
