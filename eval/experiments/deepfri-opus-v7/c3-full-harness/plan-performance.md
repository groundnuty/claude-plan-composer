# Plan

## Scalability Plan for DeepFRI Protein Function Prediction — Performance Focus

### Executive Summary

This plan transforms DeepFRI from a single-protein annotation tool into a metagenomics-scale pipeline capable of annotating 200K+ proteins from the UHGP catalog. It is grounded in the actual DeepFRI architecture (TensorFlow GCN with LSTM-LM features, GradCAM saliency, CNN fallback branch) and the proven mDeepFRI approach (hierarchical MMseqs2 homolog search, FoldComp-compressed structure databases, PyOpal alignment, Cython-optimized contact map transfer, ONNX inference). The plan specifically addresses performance-critical concerns: quadratic memory cost of dense NxN contact maps, GPU utilization balancing between GCN and CNN branches, MMseqs2 shrinking-query optimization, multiprocessing thread coordination, length-sorted batching for ONNX inference, disk I/O management for prediction matrices, and FoldComp decompression latency hiding.

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 Problem Analysis

The original DeepFRI requires a protein 3D structure (PDB format) to construct a C-alpha contact map (NxN binary matrix, thresholded at 6–10 Å) for GCN input. Most metagenomic proteins lack experimental structures. Computing structures de novo via AlphaFold2 for 200K proteins requires ~280–700 GPU-hours — prohibitively expensive.

### 1.2 Tiered Homolog-Based Structure Transfer

The core insight from Maranga et al. (2023, mSystems) is that the query protein's own structure is not needed — a structural homolog's contact map can be transferred via sequence alignment. This achieves 99% annotation coverage versus 12% for orthology-only methods (eggNOG-mapper).

**Tier 1: Experimental structures (PDB100)**
- Search queries against PDB100 clustered at 100% using MMseqs2 (sensitivity=5.7, e-value≤1e-3)
- Filter: sequence identity ≥50%, query and target coverage ≥90%
- Retain top-5 hits per query by bitscore; PyOpal selects best alignment
- Expected UHGP coverage: ~5%
- Rationale: Highest-evidence structures; searched first in hierarchy

**Tier 2: AlphaFold DB predicted structures (afdb_swissprot_v4)**
- Search remaining unaligned queries against AlphaFold SwissProt via FoldComp-compressed database
- Same MMseqs2 parameters as Tier 1
- Expected additional coverage: ~40–55%
- Rationale: High confidence (median pLDDT >80), well-curated

**Tier 3: ESMFold Atlas / high-quality clustered structures (highquality_clust30)**
- Search remaining queries against ESM Atlas clustered high-quality predictions
- Pre-filter using known error ID blocklist (`highquality_clust30_error_ids.pkl`)
- Expected additional coverage: ~20–35%
- Rationale: Greater taxonomic diversity for microbial proteins than AlphaFold

**Tier 4: CNN fallback (sequence-only)**
- Proteins without structural homologs above 50% identity / 90% coverage are annotated using DeepFRI's CNN branch
- CNN takes only the one-hot encoded sequence (Nx26 matrix) — no contact map needed
- Expected coverage for remaining: ~5–15%
- Biological justification: Gligorijevic et al. (2021) Fig. 2a shows LSTM-LM features carry the largest weight in predictions; CNN branch still provides useful annotations at lower specificity

### 1.3 Shrinking Query Mechanism

After searching each database, sequences with successful hits are removed from the query set for subsequent databases. PDB100 is exempted from shrinking because experimental structures have a ~10% contact map failure rate due to PDB formatting inconsistencies — proteins that fail PDB contact map extraction must fall through to predicted structure databases.

**Performance impact for 200K proteins:**
- If PDB100 covers 5% (10K proteins) and AlphaFold covers 55% (110K), the ESM/highquality search operates on only ~80K proteins (40% of dataset)
- MMseqs2 search time scales roughly linearly with query set size, yielding ~2.5x total speedup versus searching all 200K against every database

**Optimization of shrinking-query across the database chain:**
- After each MMseqs2 search round, extract the set of query IDs with at least one valid hit (identity ≥50%, coverage ≥90%)
- Rebuild the MMseqs2 query database from the reduced FASTA using `_createdb()` — this is faster than re-searching with a filter because MMseqs2's prefilter stage is O(n×m) where n=queries, m=targets
- Track per-protein provenance: which database provided the structural template, enabling quality assessment downstream
- For PDB100 specifically: do NOT remove from the shrinking pool after PDB search. Instead, mark PDB-matched proteins and attempt contact map extraction; only remove from pool if extraction succeeds. This handles the ~10% PDB failure rate without losing coverage

### 1.4 Contact Map Alignment from Homolog to Query

For each query with a structural homolog:
1. Extract C-alpha coordinates from the homolog structure (biotite for PDB/mmCIF, FoldComp decompression for predicted structures)
2. Compute contact map from C-alpha coordinates at 6 Å threshold using Cython-optimized `pairwise_sqeuclidean` with OpenMP `prange`
3. Sparsify contact map: `np.argwhere(cmap == 1)` — store only non-zero entries as (i, j) pairs
4. Align contact map from target to query using gapped alignment strings from PyOpal (Cython `align_contact_map` with `generated_contacts=2` gap-fill heuristic)
5. Result: query-length NxN binary contact map suitable for GCN input

### 1.5 Handling Known Failure Modes

- **PDB formatting inconsistencies (~10% failure rate)**: Catch `IndexError` during `align_contact_map`, log warning, fall through to predicted structure databases or CNN
- **FoldComp header inconsistencies**: ESM databases require `sed` header correction ("ESMFOLD V0 PREDICTION FOR [ID]" → "[ID]"); database names must NOT be renamed
- **Broken structures in highquality_clust30**: Pre-filter using `highquality_clust30_error_ids.pkl` blocklist
- **Non-standard amino acids**: Use 193-entry substitution table from OpenMM/pdbfixer (e.g., MSE→MET, HYP→PRO, CSO→CYS)
- **Selenoproteins**: Remove sequences containing selenocysteine (U) before PyOpal alignment, as U is not in PyOpal's alphabet
- **UniProt header parsing**: Detect pipe-delimited format (`sp|P12345|PROT_HUMAN`), use accession as sequence ID
- **Gzip vs bgzip**: pysam's FastaFile requires bgzip; silently re-encode standard gzip via `tabix_compress`

---

## 2. Strategies for Leveraging Protein Structures for Novel Microbial Targets

### 2.1 Hierarchical FoldComp Database Strategy

Instead of computing structures de novo, leverage existing predicted structure databases compressed with FoldComp (~20x compression):

| Database | Coverage | Quality | Size (compressed) |
|----------|----------|---------|-------------------|
| PDB100 (ColabFold) | ~200K experimental chains | Gold standard | ~2 GB |
| afdb_swissprot_v4 | ~540K AlphaFold structures | High (pLDDT>80) | ~3 GB |
| afdb_rep_v4 | AlphaFold representative set | High | ~15 GB |
| highquality_clust30 | Clustered high-quality subset | High | ~8 GB |
| esmatlas_v2023_02 | ~770M ESMFold structures | Variable | ~100+ GB |

**Recommended database chain for UHGP gut microbiome proteins:**
1. PDB100 (always first — highest evidence)
2. afdb_swissprot_v4 (well-curated, high confidence)
3. highquality_clust30 (good microbial diversity coverage, pre-filtered)

### 2.2 Identity Threshold Justification

The 50% sequence identity threshold represents the point where DeepFRI's GCN branch provides meaningful improvement over CNN-only. Below 50%, transferred contact maps may be misleading — alignment gaps accumulate and the `generated_contacts=2` heuristic injects noise. The 90% coverage threshold ensures the structural homolog covers nearly the full protein.

**Consideration for the "twilight zone" (30–50% identity):** Research benchmarks explored these bins and found that contact map transfer still correlates with predicted structures at lower identity. A future iteration could lower the threshold to 30% with an additional quality gate (e.g., requiring template pLDDT>70). However, for the initial 200K UHGP run, 50%/90% is the validated, conservative choice.

### 2.3 Database Selection for Novel Microbial Targets

For gut microbiome proteins from UHGP, many targets come from poorly characterized taxa:
1. PDB100 for proteins with close experimental homologs (well-studied organisms)
2. AlphaFold SwissProt for proteins from model organisms (Bacteroides, E. coli, etc.)
3. highquality_clust30 for truly novel proteins from uncultured organisms (broader taxonomic coverage than AlphaFold)
4. CNN fallback for the "dark matter" proteins — Maranga et al. showed 99% annotation coverage at score≥0.2 even with CNN fallback

### 2.4 Alternative: Foldseek for Unified Structure Search

Consider replacing the hierarchical database chain with Foldseek, which performs structure-level similarity search directly. This could:
- Reduce pipeline complexity (single search step vs. multi-database cascade)
- Find structural homologs missed by sequence-based MMseqs2 (remote homologs with structural but not sequence similarity)
- Trade-off: requires all databases in Foldseek format; may not achieve the same precision as MMseqs2 at high identity thresholds

**Recommendation:** Keep MMseqs2 hierarchical search as the primary path (validated by Maranga et al.); evaluate Foldseek as an optional alternative for a future version.

---

## 3. Inference Optimization for Processing 200K+ Proteins

### 3.1 TensorFlow to ONNX Conversion

Convert all DeepFRI models (GCN and CNN, for each of MF/BP/CC/EC — 8 models total) from TensorFlow to ONNX:

```bash
python -m tf2onnx.convert --saved-model ./model --output model.onnx --opset 13
```

**Measured speedup: 2–12x** over TensorFlow inference. ONNX Runtime provides:
- Automatic graph optimization (operator fusion, constant folding)
- Execution provider abstraction: `["CUDAExecutionProvider", "CPUExecutionProvider"]`
- Thread-level control: `intra_op_num_threads` and `inter_op_num_threads`

**Numerical fidelity verification:** After conversion, run inference on 100 reference proteins through both TF and ONNX pipelines. Verify predictions match within tolerance (max absolute difference <1e-5 for all GO term scores). Pay special attention to edge-case proteins near the score threshold of 0.1, where small numerical divergences could flip inclusion/exclusion decisions.

### 3.2 Addressing Quadratic Memory Cost of Dense NxN Contact Maps

**The problem:** A dense NxN contact map for a protein of length L requires L² × 4 bytes (float32). For large proteins:
- L=1000: 4 MB per contact map
- L=2000: 16 MB per contact map
- L=5000: 100 MB per contact map

Processing hundreds of these simultaneously in a batch would exhaust memory.

**Strategy: Sparse representation with lazy densification**

1. **Sparse storage throughout the pipeline:** Store contact maps as sparse coordinate lists `np.argwhere(cmap == 1)` — typically 5–15% of entries are non-zero (contacts), reducing storage by 10–20x
2. **Late densification for GCN input:** Convert to dense NxN format only at the point of ONNX `forward_pass()`, for one protein at a time
3. **Per-protein inference (not batch):** The current mDeepFRI architecture processes proteins individually via `forward_pass()` with `S.reshape(1, *S.shape)` — this is actually memory-optimal for contact maps because it never needs to hold multiple dense NxN matrices simultaneously
4. **Length-based chunking for very large proteins (>3000 residues):** Flag proteins exceeding 5000 residues for CNN-only processing, as the GCN contact map would require >100 MB and the structural alignment quality degrades at this scale
5. **Memory budget enforcement:** Before densifying a contact map, check `L² × 4 bytes` against available memory. If it would exceed 500 MB (configurable), fall back to CNN

### 3.3 GPU Utilization Balancing: GCN Branch vs CNN Branch

**The constraint:** ONNX Runtime requires ~2 GB VRAM per loaded model. The GCN branch requires both adjacency matrix (NxN) and sequence tensor (Nx26), while the CNN branch requires only the sequence tensor (Nx26).

**Strategy: Sequential mode processing with GPU memory recycling**

1. **Process all GCN proteins first, then all CNN proteins, per ontology mode:**
   - Load GCN model for mode X (e.g., MF) → process all structure-aligned proteins → `del gcn_session`
   - Load CNN model for mode X → process all unaligned proteins → `del cnn_session`
   - Repeat for BP, CC, EC
   - This ensures only one model (~2 GB) is in VRAM at any time

2. **For workstations with ≥16 GB VRAM (e.g., A100):**
   - Load GCN and CNN models for the same mode simultaneously (~4 GB)
   - Interleave GCN and CNN predictions to keep GPU utilization high
   - Use separate CUDA streams if ONNX Runtime supports it

3. **For CPU-only (laptop):**
   - Sequential processing is the only option; memory budget is more constrained
   - Set `intra_op_num_threads` to CPU core count for within-model parallelism
   - Set `inter_op_num_threads=1` to avoid oversubscription

4. **CUDA provider configuration:**
   ```python
   cuda_options = {
       "cudnn_conv_algo_search": "DEFAULT",  # avoid workspace-hungry algorithms
       "gpu_mem_limit": int(2 * 1024**3),     # 2 GB limit per session
       "arena_extend_strategy": "kSameAsRequested"  # predictable allocation
   }
   ```

### 3.4 Length-Sorted Batching to Minimize Padding Waste

**The problem:** ONNX inference pads all proteins in a batch to the maximum sequence length in that batch. If a 100-residue protein is batched with a 5000-residue protein, the short protein wastes 98% of its tensor allocation.

**Strategy: Sort-then-bucket**

1. **Sort all proteins by sequence length** (already implemented in mDeepFRI `pipeline.py` lines 528–532):
   ```python
   aligned_proteins.sort(key=lambda x: len(x.sequence))
   unaligned_proteins.sort(key=lambda x: len(x.sequence))
   ```

2. **Bucket into length-homogeneous groups:**
   - Bucket boundaries: [0–200], [200–500], [500–1000], [1000–2000], [2000–5000]
   - Within each bucket, padding waste is bounded (max 2.5x for the widest bucket)
   - Process buckets from shortest to longest — provides early progress feedback and catches errors on small proteins first

3. **Per-protein inference within buckets (current mDeepFRI approach):**
   - The current implementation processes one protein at a time via `forward_pass()` with batch dimension 1
   - This eliminates padding waste entirely but sacrifices GPU parallelism
   - For GPU: implement true mini-batching within length buckets (batch_size=8–32 for proteins <500 residues, batch_size=1–4 for proteins >1000)

4. **Adaptive batch sizing:**
   ```python
   def compute_batch_size(max_length: int, vram_budget_mb: int = 2000) -> int:
       # GCN input: adjacency (L×L×4 bytes) + sequence (L×26×4 bytes)
       per_protein_mb = (max_length**2 * 4 + max_length * 26 * 4) / (1024**2)
       return max(1, int(vram_budget_mb / per_protein_mb))
   ```
   - L=200: batch_size ≈ 32 (within 2 GB budget)
   - L=500: batch_size ≈ 4
   - L=1000: batch_size ≈ 1

### 3.5 Multiprocessing Coordination to Avoid Thread Oversubscription

**The problem:** The mDeepFRI pipeline uses multiple `multiprocessing.Pool` instances (PyOpal alignment, contact map alignment, PDB structure fetching) alongside OpenMP `prange` in Cython and ONNX Runtime's internal threading. Without coordination, these can oversubscribe the CPU, causing context-switching overhead and cache thrashing.

**Strategy: Centralized thread budget with phase-based allocation**

1. **Define a global thread budget** equal to the number of physical CPU cores (not hyperthreads):
   ```python
   import os
   TOTAL_THREADS = int(os.environ.get("MDEEPFRI_THREADS", os.cpu_count()))
   ```

2. **Phase-based allocation** — only one parallel subsystem active at a time:

   | Phase | Component | Thread allocation | Notes |
   |-------|-----------|-------------------|-------|
   | 1. Search | MMseqs2 `--threads` | TOTAL_THREADS | I/O + compute bound |
   | 2. Align | PyOpal `Pool(TOTAL_THREADS)` | TOTAL_THREADS | CPU bound, SIMD |
   | 3. Contact maps | `Pool(TOTAL_THREADS/2)` + OpenMP `prange(nthreads=2)` | TOTAL_THREADS | Nested parallelism: 2 OpenMP threads per Pool worker |
   | 4. Inference | ONNX `intra_op_num_threads=TOTAL_THREADS` | TOTAL_THREADS | Compute bound |

3. **OpenMP environment control:**
   ```python
   os.environ["OMP_NUM_THREADS"] = str(2)  # limit OpenMP threads per process
   os.environ["OMP_WAIT_POLICY"] = "PASSIVE"  # don't spin-wait
   ```

4. **Avoid concurrent Pool instances:** Ensure each `multiprocessing.Pool` is created, used, and closed within a `with` block before the next phase begins. Never have two active pools simultaneously.

5. **For Cython `prange` in `pairwise_sqeuclidean`:** The `num_threads` parameter is already exposed. Set it to `min(2, TOTAL_THREADS / pool_size)` when called from within a Pool worker, or `TOTAL_THREADS` when called from the main process.

### 3.6 Disk I/O Management for Prediction Matrices

**The problem:** Prediction matrices (protein × GO terms) can exceed 50 MB per ontology mode across four GO/EC categories, totaling 200+ MB for a single run. At 200K proteins, this creates significant disk I/O pressure.

**Strategy: Tiered output with streaming writes**

1. **Default: Skip prediction matrices** (`--skip-matrix` flag, which should be the default for large runs)
   - Use `io.StringIO` buffers instead of disk files for intermediate computations
   - Write only the filtered results (score ≥0.1) to `results.tsv`
   - For 200K proteins × ~10 significant GO terms per protein = ~2M rows ≈ 200 MB TSV (manageable)

2. **Streaming write for results.tsv:**
   - Open output file once at pipeline start
   - Write results incrementally after each protein/batch prediction
   - Flush every 1000 proteins to prevent data loss on interruption
   - Use buffered I/O with 64 KB buffer size

3. **Chunked processing for full matrix output (when requested):**
   - Process proteins in chunks of 10,000
   - Write each chunk's prediction matrix to a separate file: `prediction_matrix_mf_chunk001.tsv`
   - Provide a merge utility: `mdeepfri merge-matrices -i chunks/ -o combined_matrix.tsv`
   - This bounds peak disk usage to ~50 MB per chunk rather than accumulating

4. **Compressed output option:**
   - `--compress-output` flag writes gzipped TSV (`results.tsv.gz`)
   - Reduces output size by ~5x for large runs
   - Minimal CPU overhead with `gzip.open(level=1)` (fast compression)

5. **Temporary file management:**
   - MMseqs2 databases and search results: written to `--tmpdir` (default: system temp)
   - `--remove-intermediate` flag deletes search databases after prediction completes
   - Monitor disk usage: warn if available space drops below 5 GB during processing

### 3.7 Overlapping FoldComp Decompression with Contact Map Computation

**The problem:** FoldComp decompression and contact map computation are sequential per protein, but decompression is I/O-bound while contact map computation is CPU-bound. Serializing them wastes resources.

**Strategy: Producer-consumer pipeline with prefetching**

1. **Two-stage pipeline using `multiprocessing.Queue`:**
   ```
   [FoldComp decompression workers] → Queue(maxsize=100) → [Contact map computation workers]
   ```
   - Stage 1 (I/O-bound): N/4 workers decompress FoldComp entries, extract C-alpha coordinates, push to queue
   - Stage 2 (CPU-bound): 3N/4 workers consume coordinates, compute pairwise distances, generate contact maps

2. **Prefetch buffer:** Queue with `maxsize=100` proteins allows decompression to run ahead of contact map computation by up to 100 proteins, hiding decompression latency

3. **Implementation using `concurrent.futures.ProcessPoolExecutor`:**
   ```python
   with ProcessPoolExecutor(max_workers=io_workers) as decompress_pool:
       with ProcessPoolExecutor(max_workers=compute_workers) as cmap_pool:
           # Submit decompression tasks
           decompress_futures = {
               decompress_pool.submit(decompress_and_extract, protein): protein
               for protein in batch
           }
           # As decompression completes, submit contact map tasks
           for future in as_completed(decompress_futures):
               coords = future.result()
               cmap_pool.submit(compute_contact_map, coords)
   ```

4. **Fallback for simple cases:** When processing <1000 proteins, the overhead of the producer-consumer pipeline exceeds the benefit. Use the simpler sequential approach (decompress then compute) for small batches.

5. **Measured impact estimate:** FoldComp decompression takes ~1–5 ms per protein; contact map computation (pairwise_sqeuclidean) takes ~5–50 ms depending on protein length. For 200K proteins with overlapping, expected savings: ~15–25% wall time reduction for the contact map phase.

### 3.8 Performance Targets

| Configuration | Hardware | 200K proteins | Per-protein | Bottleneck |
|---------------|----------|---------------|-------------|------------|
| **Minimal** | Laptop, 4 cores, no GPU, 16 GB RAM | ~24–48 hours | ~0.4–0.9 sec | ONNX CPU inference |
| **Standard** | Workstation, 16 cores, no GPU, 64 GB RAM | ~6–12 hours | ~0.1–0.2 sec | MMseqs2 search + alignment |
| **Full** | HPC node, 32 cores, 1× A100, 128 GB RAM | ~2–4 hours | ~0.04–0.07 sec | MMseqs2 search (GPU inference is fast) |

**Bottleneck breakdown (200K proteins, standard hardware):**
- MMseqs2 search (3 databases): ~30% wall time
- PyOpal alignment + contact map alignment: ~25% wall time
- FoldComp decompression + coordinate extraction: ~15% wall time
- ONNX inference (GCN + CNN, 3 modes): ~20% wall time
- I/O (FASTA reading, result writing, intermediates): ~10% wall time

**Key performance indicators (KPIs):**
- Proteins processed per minute (target: >140/min on standard, >830/min on full)
- GPU utilization during inference phase (target: >70% on full hardware)
- Peak memory usage (target: <12 GB on standard, <32 GB on full)
- Disk I/O throughput (target: intermediates <10 GB peak)

---

## 4. CLI and Packaging Design for Biologist End-Users

### 4.1 Installation

Target: `pip install mdeepfri && mdeepfri predict-function -i proteins.fasta -o results/`

**Package structure:**
```
mdeepfri/
├── __init__.py
├── cli.py              # Click-based CLI entry point
├── pipeline.py          # Orchestration logic
├── alignment.py         # PyOpal alignment with multiprocessing.Pool
├── bio_utils.py         # Structure loading, coordinate extraction, AA substitution
├── contact_map.py       # ContactMap / DistanceMap classes
├── contact_map_utils.pyx # Cython: pairwise_sqeuclidean, align_contact_map
├── database.py          # FoldComp database management
├── mmseqs.py            # MMseqs2 bindings, QueryFile, MMseqsResult
├── predict.pyx          # Cython ONNX predictor: seq2onehot, forward_pass
├── pdb.py               # PDB100 handling with multiprocessing
├── go_propagation.py    # GO-term true-path propagation via obonet
├── utils.py             # Shell commands, FASTA I/O, bgzip handling
└── assets/
    └── highquality_clust30_error_ids.pkl
```

**Dependencies:**
- Python ≥3.11, <3.13
- Click ~=8.0 (CLI)
- numpy ~=2.3, biotite ≥1.3, pysam ≥0.18
- pyopal ~=0.7 (SIMD-accelerated Smith-Waterman)
- foldcomp (latest)
- onnxruntime (CPU) or onnxruntime-gpu (GPU, Linux x86_64 only)
- obonet ≥0.3, networkx ≥2.6 (GO ontology)
- tqdm (progress bars)
- Build: setuptools ≥80, cython ~=3.0, archspec ~=0.2.0

**External binaries:** MMseqs2 and FoldComp, bundled or auto-downloaded on first run.

### 4.2 CLI Design (Click-based)

```bash
# Complete workflow — single command
mdeepfri predict-function \
  -i proteins.fasta \
  -o results/ \
  -w /path/to/weights \
  -d /path/to/afdb_swissprot_v4 \
  -d /path/to/highquality_clust30 \
  -p mf -p bp -p cc \
  -t 8 \
  --skip-matrix

# Download models
mdeepfri get-models -o weights/ -v 1.1

# Modular steps for pipeline integration
mdeepfri search-databases -i proteins.fasta -o search_results/ -d /path/to/db -t 16
mdeepfri make-cmaps -i structures/ -o cmaps/ -a 6.0
mdeepfri generate-config -w weights/ -v 1.1
```

**Key parameters:**

| Parameter | Default | Purpose |
|-----------|---------|---------|
| `-s` / `--mmseqs-sensitivity` | 5.7 | MMseqs2 sensitivity (1.0–7.5) |
| `--mmseqs-min-identity` | 0.5 | Minimum sequence identity for structure transfer |
| `--mmseqs-min-coverage` | 0.9 | Minimum query/target coverage |
| `--mmseqs-max-evalue` | 0.001 | Maximum e-value |
| `--top-k` | 5 | Top hits to retain per query |
| `-t` / `--threads` | 1 | Thread count (controls all parallel components) |
| `--skip-pdb` | False | Skip PDB100 search |
| `--skip-matrix` | False | Omit full prediction matrices (saves disk) |
| `-a` / `--angstrom-contact-thresh` | 6.0 | Contact map distance threshold |
| `--generate-contacts` | 2 | Gap-fill contacts during alignment |
| `--propagate-go-terms` | False | Apply GO true-path propagation |
| `--debug` | False | Verbose logging |
| `--tmpdir` | system temp | Temporary file directory (use fast local storage on HPC) |
| `--remove-intermediate` | False | Clean up search databases after prediction |
| `--compress-output` | False | Gzip output files |
| `--max-protein-length` | 5000 | Maximum protein length for GCN (longer → CNN fallback) |

**User experience:**
- Full help text on usage errors
- tqdm progress bars for all long-running phases
- Logging: `[YYYY-MM-DD HH:MM:SS] module.function LEVEL: message`
- Version flag via `importlib.metadata`
- Checkpoint/resume: track processed protein IDs in `checkpoint.json`, skip on restart

### 4.3 Quick-Start for Biologists

```bash
# Install
pip install mdeepfri

# Download model weights (~500 MB)
mdeepfri get-models -o ~/mdeepfri_weights/ -v 1.1

# Minimal run (PDB100 + CNN fallback)
mdeepfri predict-function \
  -i my_proteins.fasta \
  -o my_results/ \
  -w ~/mdeepfri_weights/ \
  -p mf -p bp -p cc \
  -t 4

# Full run (with structure databases for higher coverage)
mdeepfri predict-function \
  -i my_proteins.fasta \
  -o my_results/ \
  -w ~/mdeepfri_weights/ \
  -d ~/databases/afdb_swissprot_v4 \
  -d ~/databases/highquality_clust30 \
  -p mf -p bp -p cc \
  -t 8 \
  --skip-matrix
```

---

## 5. Interpretability: Making GCN Predictions Biologically Meaningful

### 5.1 GradCAM Saliency Maps

DeepFRI includes Gradient-weighted Class Activation Mapping (GradCAM) adapted for GCNs:

1. Build a gradient model from inputs to the `GCNN_concatenate` layer output and final prediction
2. For each predicted GO term, compute gradients via `tf.GradientTape()`
3. Weight feature map channels by their mean gradients
4. Sum weighted feature maps → per-residue activation score
5. Normalize to [0, 1]; optional guided gradient filtering

**Biological meaning:** High-activation residues correspond to functional sites — binding pockets, catalytic residues, interaction interfaces (validated in Gligorijevic et al. 2021, Fig. 2c).

### 5.2 Two-Tier Interpretability at Scale

GradCAM requires gradient computation per GO term per protein — expensive at 200K scale.

**Tier 1 — Lightweight metadata (always computed, zero overhead):**
- Prediction score per GO term (threshold ≥0.1 for inclusion)
- Network type (GCN vs CNN) — indicates structural evidence availability
- Alignment metadata: template ID, database name, sequence identity, coverage
- Information Content (IC) of predicted GO terms from GO DAG
- Confidence tier: High (≥0.5), Standard (0.2–0.5), Low (0.1–0.2)

**Tier 2 — Deep interpretability (on-demand):**
- GradCAM saliency maps for selected proteins
- Requires TensorFlow model (not ONNX) — run as a post-hoc analysis step
- CLI flag: `--saliency --saliency-top-n 100` (compute for top-100 scoring proteins)
- Output: JSON with per-residue saliency vectors per GO term

### 5.3 Biological Verification Features

**a) Cross-reference with known annotations:**
- Compare predictions against eggNOG-mapper annotations when available
- Report concordance rate (target: ~70% at score≥0.2, ~73% at score≥0.5 per Maranga et al.)
- Flag predictions disagreeing with eggNOG for manual review

**b) Structural evidence reporting:**
- For GCN predictions: report structural template (PDB ID or AlphaFold accession)
- Report sequence identity to template
- Biologists can inspect template structure in PDB/AlphaFold DB

**c) GO term propagation:**
- True-path propagation via `obonet` and `networkx`
- Ensures parent-child consistency (if "protein kinase activity" predicted, "catalytic activity" implied)
- `--propagate-go-terms` flag; auto-downloads `go-basic.obo`

**d) Information Content reporting:**
- IC per GO term based on UniProt frequency
- Higher IC = more specific, more informative prediction
- Helps calibrate expectations (DeepFRI annotations tend to be less specific than eggNOG)

### 5.4 Validation of Interpretability Outputs

- For proteins with known catalytic residues (UniProt active site annotations), verify that GradCAM highlights the correct residues
- Compute precision@k: fraction of top-k saliency residues that overlap with known functional sites
- Use a curated set of ~100 well-characterized enzymes for interpretability validation

### 5.5 Visualization Output

- PyMOL script: alter B-factor column with saliency values, color by blue-white-red spectrum
- Seaborn heatmap image for per-residue saliency
- Window-averaged saliency (default window=3) for smoother visualization

---

## 6. Integration with Existing Bioinformatics Annotation Workflows

### 6.1 Output Format Compatibility

**Primary output: `results.tsv`**
```
protein  network_type  prediction_mode  go_term  score  go_name  aligned  target_id  db_name  query_identity  query_coverage  target_coverage
```

Directly parseable by standard tools; joinable with eggNOG-mapper output on protein ID.

**Secondary outputs:**
- `alignment_summary.tsv`: Per-protein alignment metadata
- `prediction_matrix_{mode}.tsv`: Full score matrix (optional, `--skip-matrix` to omit)
- `results_propagated.tsv`: GO-propagated results (optional)

**GAF format option:** `--output-format gaf` for GO Annotation File format, compatible with GO enrichment tools (GOATOOLS, topGO).

### 6.2 Workflow Integration

**Nextflow module:**
```nextflow
process deepfri_annotate {
    container 'quay.io/mdeepfri/mdeepfri:latest'
    cpus params.threads
    memory '16 GB'

    input:
    path proteins_fasta
    path weights_dir
    path db_swissprot

    output:
    path "results/results.tsv", emit: annotations

    script:
    """
    mdeepfri predict-function \
      -i ${proteins_fasta} -o results/ \
      -w ${weights_dir} -d ${db_swissprot} \
      -p mf -p bp -p cc -t ${task.cpus} --skip-matrix
    """
}
```

**Snakemake rule:**
```python
rule deepfri_annotate:
    input:
        fasta="proteins.fasta",
        weights="weights/",
        db="databases/afdb_swissprot_v4"
    output: "results/results.tsv"
    threads: 8
    shell:
        "mdeepfri predict-function -i {input.fasta} -o results/ "
        "-w {input.weights} -d {input.db} -p mf -p bp -p cc "
        "-t {threads} --skip-matrix"
```

### 6.3 Pipeline Positioning

mDeepFRI sits in the annotation phase of metagenomics pipelines, parallel to eggNOG-mapper:

```
Raw reads → QC (fastp) → Assembly (MegaHIT) → Gene prediction (Prodigal)
         → Clustering (CD-HIT 95%)
         → Annotation:
             ├── eggNOG-mapper (orthology-based, 12% GO coverage)
             ├── mDeepFRI (structure-based, 99% GO coverage)  ← THIS TOOL
             └── InterProScan (domain-based)
         → Downstream: GO enrichment, pathway analysis
```

### 6.4 Container Distribution

```dockerfile
FROM python:3.12-slim
RUN pip install mdeepfri
RUN mdeepfri get-models -o /models -v 1.1
ENTRYPOINT ["mdeepfri"]
```

Singularity-compatible (no root required on HPC). Bioconda recipe for conda-based workflows.

### 6.5 Programmatic API

```python
from mDeepFRI.pipeline import load_query_file, hierarchical_database_search, predict_protein_function

query_file = load_query_file("proteins.fasta", min_length=30, max_length=5000)
dbs = hierarchical_database_search(
    query_file, output_path="./search_results",
    databases=["afdb_swissprot_v4"], threads=8)
predict_protein_function(
    query_file, databases=dbs, weights="./weights",
    output_path="./results", deepfri_processing_modes=["mf", "bp", "cc"],
    skip_matrix=True, threads=8)
```

---

## 7. Modularity: Supporting Future Extension to PPI Features

### 7.1 Current Architecture Boundaries

```
Input (FASTA) → Search (MMseqs2) → Align (PyOpal) → Contact Map → Predict (ONNX) → Output (TSV)
```

Each stage communicates via well-defined data structures:
- `QueryFile`: sequences dict (protein_id → sequence string)
- `Database`: paths dataclass (foldcomp_db, mmseqs_db, fasta)
- `MMseqsResult`: structured numpy recarray (query, target, identity, coverage, bitscore, evalue)
- `AlignmentResult`: gapped sequences, alignment string, identity, coverage, coordinates
- `ContactMap`: NxN binary matrix (sparse internally, dense for GCN input)
- Prediction: 1D float array per protein per ontology mode

### 7.2 Extension Points for PPI Features

**a) Graph construction layer:**
- Currently: single-protein contact map (residue-residue adjacency)
- PPI extension: multi-protein graphs with intra-protein edges (contact map) + inter-protein edges (interaction interface)
- `MultiGraphConv` layer in DeepFRI already supports multiple adjacency matrices — natural extension point

**b) Database layer extension:**
- Add PPI database search (STRING, IntAct) parallel to structural search
- New `InteractionResult` dataclass alongside `AlignmentResult`

**c) Plugin architecture:**
```python
class FeatureProvider(ABC):
    def search(self, query_sequences: Dict[str, str]) -> Dict[str, Any]: ...
    def extract_features(self, search_results: Any) -> Dict[str, np.ndarray]: ...
```
- Current structural homolog search implements this interface
- Future PPI provider implements the same interface
- Pipeline orchestrator calls all registered providers and merges features

**d) Model integration strategy:**
1. **Immediate (no retraining):** Use PPI context to re-rank/filter DeepFRI predictions post-hoc
2. **Future (retraining):** Multi-graph GCN with separate branches for structure and PPI, merged at pooling layer

---

## 8. Storage Strategy

### 8.1 Storage Requirements

| Component | Minimal (laptop) | Full (HPC) |
|-----------|------------------|-------------|
| Model weights | ~500 MB | ~500 MB |
| PDB100 FASTA | ~2 GB | ~2 GB |
| afdb_swissprot_v4 | — | ~3 GB |
| highquality_clust30 | — | ~8 GB |
| MMseqs2 intermediates | ~1 GB | ~5–10 GB |
| Prediction output | ~200 MB | ~200 MB–10 GB (with matrices) |
| **Total** | **~3.5 GB** | **~25 GB peak, ~15 GB after cleanup** |

### 8.2 Storage Optimization

- FoldComp compression: ~20x reduction for structure databases
- `--skip-matrix`: avoids 50+ MB per ontology mode
- `--remove-intermediate`: deletes MMseqs2 databases after use
- `--compress-output`: gzip output files (~5x reduction)
- Checkpoint file: ~1 MB JSON tracking processed protein IDs

### 8.3 Disk I/O Optimization for HPC

- Use `--tmpdir` pointing to fast local NVMe scratch for MMseqs2 temporary files
- FoldComp databases on shared filesystem (read-only, sequential access patterns)
- Model weights: local disk or RAM disk for fastest loading
- Output: buffered writes with 64 KB buffer, flush every 1000 proteins

---

## 9. Testing and Validation Approach

### 9.1 Unit Tests

| Component | Test | Validation |
|-----------|------|------------|
| `seq2onehot` | Known sequence → encoding | Alphabet: `-DGULNTKHYWCPVSOIEFXQABZRM` (26 chars) |
| `ContactMap` | Symmetry, binary, diagonal | `np.allclose(cmap, cmap.T)`, values in {0,1} |
| `pairwise_sqeuclidean` | Known coords → distances | Compare against `scipy.spatial.distance` |
| `align_contact_map` | Known alignment → mapped contacts | Manual verification on small examples |
| Non-standard AA | MSE→MET, HYP→PRO, CSO→CYS | Substitution table correctness |
| Selenocysteine | Sequence with U → removed | Verify removal and logging |
| ONNX vs TF numerical parity | Same input → both models | Max absolute diff <1e-5 |

### 9.2 Integration Tests

| Test | Input | Expected |
|------|-------|----------|
| End-to-end small batch | 10 PDB proteins with known GO | Predictions match at score≥0.5 |
| CNN fallback | 10 proteins without structural homologs | CNN predictions produced |
| PDB failure handling | Known problematic PDB entry | Falls through to predicted DB or CNN |
| Multi-database hierarchy | 100 proteins, 3 databases | Shrinking query works; complete coverage |
| Checkpoint/resume | Interrupt at 50%, restart | Resumes from checkpoint, same final result |
| Very large protein | Protein with >3000 residues | Memory-safe processing or CNN fallback |

### 9.3 Accuracy Validation

**a) CAFA-style evaluation on held-out PDB proteins (≤30% identity to training set):**
- Protein-centric Fmax: target ≥0.5 for MF-GO
- Term-centric AUPR
- Stratified by sequence identity bins to training set

**b) UHGP subset validation (5,000 random proteins):**
- Concordance with eggNOG-mapper: target ≥70% at score≥0.2
- Coverage: target ≥95% with at least one GO term at score≥0.1

**c) Contact map quality (stratified by identity bins):**
- 0.9–1.0 identity: near-perfect contact map overlap (F1>0.95)
- 0.7–0.9: high overlap (F1>0.80)
- 0.5–0.7: moderate overlap (F1>0.60)
- Below 0.5: CNN fallback preferred

**d) Benchmark against established tools:**
- Compare mDeepFRI vs eggNOG-mapper vs InterProScan on the same protein set
- Report: coverage (% proteins annotated), specificity (mean IC of annotations), concordance

### 9.4 Performance Benchmarking

- Wall-clock time at 1K, 10K, 100K, 200K proteins
- Peak memory (RSS) at each scale
- GPU utilization during inference (nvidia-smi sampling)
- Scaling curve: threads vs speedup for each phase
- Disk I/O profile: intermediate file sizes, write throughput

---

## 10. Resource Requirements and Performance Targets

### 10.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|-------------|
| CPU | 4+ cores (Intel/AMD or Apple Silicon) |
| RAM | 16 GB minimum |
| Disk | 3.5 GB (weights + PDB100), up to 15 GB with databases |
| GPU | Not required |
| OS | Linux, macOS (including ARM) |
| Python | 3.11 or 3.12 |

**Performance:** 200K proteins in ~24–48 hours. Primary bottleneck: ONNX CPU inference.

**Recommended workflow:** Start with PDB100 only, use `--skip-matrix` and `--remove-intermediate`, run overnight.

### 10.2 Full Configuration (HPC)

| Resource | Requirement |
|----------|-------------|
| CPU | 16–64 cores |
| RAM | 64–128 GB |
| Disk | 50–100 GB (all databases + intermediates) |
| GPU | NVIDIA ≥8 GB VRAM (A100, V100, RTX 3090+) |
| OS | Linux x86_64 |

**Performance:** 200K proteins in ~2–4 hours. Bottleneck shifts to MMseqs2 search.

**HPC considerations:**
- `--tmpdir` → fast local NVMe scratch
- `--threads` matching allocated cores
- FoldComp databases on shared filesystem
- Model weights on local or RAM disk

### 10.3 Memory Budget by Phase (Standard: 64 GB RAM)

| Phase | Peak memory | Notes |
|-------|-------------|-------|
| MMseqs2 search | ~8–16 GB | Database index loaded in memory |
| PyOpal alignment | ~2–4 GB | Pool workers × alignment buffers |
| Contact map computation | ~4–8 GB | Dense NxN matrices, one at a time |
| ONNX inference (GCN) | ~4–6 GB (CPU) / ~2 GB VRAM (GPU) | Model + input tensors |
| ONNX inference (CNN) | ~2–3 GB (CPU) / ~2 GB VRAM (GPU) | Model + sequence tensor only |

---

## 11. Implementation Sequencing

### Phase 1: Core Pipeline (Weeks 1–3)

**Goal:** Working pipeline: FASTA → GO annotations
**Dependencies:** None
**De-risk first:** Validate ONNX conversion numerical parity with TF models

1. ONNX model conversion (8 models: GCN×4 + CNN×4 for MF/BP/CC/EC)
2. Cython modules: `contact_map_utils.pyx`, `predict.pyx`
3. MMseqs2 integration: `mmseqs.py` with QueryFile, search, filter, result parsing
4. FoldComp database management: `database.py`
5. PyOpal alignment: `alignment.py`
6. Pipeline orchestration: `pipeline.py` with hierarchical search and prediction

**Deliverable:** End-to-end pipeline processing FASTA → TSV via script

### Phase 2: CLI and Packaging (Weeks 3–4)

**Dependencies:** Phase 1

1. Click CLI with `predict-function`, `get-models`, `search-databases`, `make-cmaps`
2. PyPI packaging with Cython build, bundled binaries
3. Model weight auto-download
4. Error handling, help text, progress bars

**Deliverable:** `pip install mdeepfri` works end-to-end

### Phase 3: Interpretability and Quality (Weeks 4–6)

**Dependencies:** Phase 2

1. Confidence stratification in output
2. GO term propagation via obonet
3. GradCAM saliency (TF-based, on-demand post-hoc)
4. Alignment metadata in output
5. IC reporting per GO term

**Deliverable:** Interpretable output with confidence tiers and optional saliency

### Phase 4: Performance Optimization (Weeks 6–8)

**Dependencies:** Phases 1–3

1. Length-sorted batching with adaptive batch sizes
2. Producer-consumer FoldComp decompression pipeline
3. Centralized thread budget with phase-based allocation
4. Streaming output writes with checkpointing
5. Memory budget enforcement for large proteins
6. `--tmpdir`, `--remove-intermediate`, `--compress-output` flags

**Deliverable:** Pipeline meeting performance targets at 200K scale

### Phase 5: Workflow Integration (Weeks 8–10)

**Dependencies:** Phase 2

1. Docker/Singularity container
2. Nextflow/Snakemake modules
3. GAF output format option
4. Programmatic Python API documentation
5. Bioconda recipe

**Deliverable:** Drop-in annotation module for standard metagenomics pipelines

### Phase 6: Validation and Release (Weeks 10–12)

**Dependencies:** Phases 1–5

1. CAFA-style benchmarking (Fmax, AUPR)
2. UHGP 200K full annotation run
3. eggNOG concordance validation
4. Contact map quality stratified by identity
5. Performance benchmarking at all scales
6. Plugin architecture for future PPI extension

**Deliverable:** Validated, benchmarked release ready for publication

---

## 12. Risk Mitigation

| Risk | Probability | Impact | Mitigation |
|------|------------|--------|------------|
| ONNX numerical divergence from TF | Low | High | Validate on 100 reference proteins; set tolerance thresholds |
| Memory exhaustion on large proteins | Medium | Medium | Length-based CNN fallback; memory budget enforcement |
| FoldComp database format changes | Low | Medium | Abstract database access behind interface; version pin |
| MMseqs2 search failures | Low | Low | Fallback to CNN; per-protein error handling |
| PDB formatting failures (~10%) | High | Low | Already handled: fall through to predicted structures |
| GPU OOM during inference | Medium | Medium | Limit VRAM per session; adaptive batch sizing |
| Disk exhaustion on large runs | Medium | High | Monitor available space; warn at 5 GB; `--remove-intermediate` |
| Thread oversubscription performance degradation | High | Medium | Phase-based thread allocation; `OMP_NUM_THREADS` control |
| Checkpoint corruption on interruption | Low | Medium | Atomic writes; validate checkpoint on resume |
| ESM header format changes | Low | Medium | Abstract header correction; test against current format |

---

## 13. Monitoring and Observability

### 13.1 Progress Reporting

- tqdm progress bars for each phase (search, align, predict)
- Estimated time to completion based on current throughput
- Per-phase timing breakdown logged at completion
- Protein count summary: total, GCN-processed, CNN-processed, failed

### 13.2 Resource Monitoring

- Peak RSS memory logged per phase
- GPU utilization sampled during inference (if available)
- Disk usage warnings when approaching limits
- Thread utilization logging in debug mode

### 13.3 Quality Monitoring

- Distribution of prediction scores (histogram in log output)
- Fraction of proteins processed by GCN vs CNN
- Alignment identity distribution across databases
- Number of proteins failing each pipeline stage (with reasons)
