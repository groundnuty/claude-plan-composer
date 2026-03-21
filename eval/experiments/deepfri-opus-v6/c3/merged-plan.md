# Merged Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

### Executive Summary

This plan transforms DeepFRI from a single-protein prediction tool into a metagenomics-scale annotation pipeline capable of processing 200K+ proteins from the UHGP catalog. The architecture follows the proven mDeepFRI approach — MMseqs2 homolog search, FoldComp-compressed structure databases, contact map transfer via PyOpal alignment, and ONNX-based dual GCN/CNN inference — restructured into clearly bounded modules with explicit interfaces, comprehensive testing seams, production-grade security, and performance engineering for both laptop and HPC targets.

**Key design principles:**
1. **Maintainability-first module decomposition** with typed interfaces and no shared mutable state
2. **Performance-aware batch processing** with length-binning, dynamic batch sizing, and optional quantization
3. **Security by default** with input sanitization, model integrity verification, and offline operation capability
4. **Biologist-friendly defaults** with auto-configuration, resource estimation, and one-command database setup

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 The Core Problem

The DeepFRI GCN model (`DeepFRI.py`, lines 70-104) takes two inputs: `input_cmap` (NxN adjacency matrix) and `input_seq` (Nx26 one-hot encoded sequence). The `Predictor._load_cmap()` method (`Predictor.py`, lines 72-97) only accepts `.pdb`, `.pdb.gz`, or `.npz` files. For 200K UHGP proteins — mostly novel microbial proteins from uncultured organisms — the vast majority lack experimental structures.

### 1.2 Solution: Hierarchical Structural Homolog Search + Contact Map Transfer

Transfer contact maps from structurally characterized homologs rather than computing structures de novo. This is the strategy validated by Maranga et al. (2023, mSystems), achieving 99% annotation coverage on 1.9M gut microbiome genes.

**Pipeline stages:**

```
Input FASTA (200K proteins)
    |
    v
[1] Load & Filter (SequenceLoader)
    - Parse via pysam.FastxFile
    - Sanitize FASTA headers (reject non-conforming: ^>[A-Za-z0-9_|.\- ]+$)
    - Remove selenoproteins (U residues; PyOpal alphabet incompatibility)
    - Filter by length (default: 30-5000 aa); reject oversized with clear error
    - Sort by sequence length
    |
    v
[2] Hierarchical MMseqs2 Search (HomologSearcher)
    For each database in priority order:
      PDB100 (experimental) -> afdb_swissprot_v4 -> afdb_rep_v4 -> esmatlas_v2023_02
    - MMseqs2 search: sensitivity=5.7, e-value<1e-3
    - Filter: identity >= 0.5 (50%), coverage >= 0.9 (90%), both query and target
    - Select top-k=5 hits per query by bitscore
    - SHRINKING QUERY: remove matched sequences before next DB search
      (except PDB100 hits — 10% contact map failure rate requires re-search)
    - Returns a NEW QueryFile (original not mutated)
    |
    v
[3] Pairwise Alignment (AlignmentEngine)
    - VTML80 scoring matrix (better for distant homologs than BLOSUM62)
    - Needleman-Wunsch global alignment
    - Two-pass: score mode first (all k candidates), full alignment on best hit
    - Gap open=10, gap extend=1
    |
    v
[4] Structure Extraction (StructureProvider)
    - PDB100 hits: fetch from RCSB (mmCIF), extract C-alpha coords via biotite
    - FoldComp DB hits: decompress from FoldComp, extract C-alpha coords
    - Handle 193 non-standard amino acid codes (OpenMM/pdbfixer mapping table)
    - Validate C-alpha coordinate sanity (non-NaN, plausible bond lengths 3.4-4.2 Å)
    |
    v
[5] Contact Map Alignment (ContactMapBuilder) — Cython-optimized
    - Compute contact map from target C-alpha coords (threshold: 6 Angstrom, squared Euclidean)
    - Transfer contact map from target to query via gapped alignment
    - Gap-fill: generated_contacts=2 synthetic contacts for insertions
    - Bounds-checking on mapped indices (critical fix from mDeepFRI v1.1.9, issue #99)
    |
    v
[6] Dual-Branch Prediction (FunctionPredictor)
    - Proteins WITH contact maps -> GCN branch (structure-aware)
    - Proteins WITHOUT homologs -> CNN branch (sequence-only)
    - ONNX Runtime inference (auto-selects CUDA if available)
    - Length-sorted batching to minimize padding waste
    |
    v
[7] Output Assembly (ResultAssembler)
    - results.tsv with GO terms, scores, alignment metadata
    - alignment_summary.tsv
    - run_metadata.json (model versions, checksums, provenance)
    - Optional: prediction_matrix_*.tsv (skip with --skip-matrix to save ~200MB)
    - Optional: GO-term propagation via true-path rule (obonet)
```

### 1.3 Database Selection Strategy for UHGP

| Priority | Database | Expected Coverage | Rationale |
|----------|----------|-------------------|-----------|
| 1 | PDB100 | ~5% | Highest evidence (experimental structures) |
| 2 | afdb_swissprot_v4 | ~15% | AlphaFold predictions for curated UniProt entries |
| 3 | afdb_rep_v4 | ~40% | AlphaFold representative set, broader coverage |
| 4 | esmatlas_v2023_02 | ~20% | ESMFold predictions, catches remaining distant homologs |
| Fallback | CNN (sequence-only) | ~20% | Remaining proteins without structural homologs |

**Expected total GCN coverage: ~80%. Expected total annotation coverage: ~99%** (based on Maranga et al. 2023 results on similar gut microbiome data).

**Important caveat [Source: critical-review]:** These coverage estimates are optimistic for UHGP specifically. Maranga et al. achieved 99% annotation coverage including CNN fallback. The actual GCN coverage depends on representation of UHGP organisms in structure databases. UHGP contains many proteins from uncultured organisms not represented in AFDB or SwissProt. **Recommendation: run the MMseqs2 search on a 10K UHGP subset first to empirically measure hit rates before committing to full database downloads.**

### 1.4 Identity Threshold Justification

The 50% identity threshold comes from Gligorijevic et al. (2021, Fig. 2a): the GCN outperforms CNN even at low TM-scores (0.4-0.6), but the alignment must be reliable enough for contact map transfer. Below 50% identity, PyOpal alignment quality degrades and transferred contact maps introduce more noise than signal. The 90% coverage threshold ensures near-complete structural coverage, preventing partial contact maps that mislead the GCN.

**Risk assessment [Source: critical-review]:** The 50% identity threshold is empirically convenient but scientifically fragile. Contact map transfer quality degrades non-linearly with sequence divergence. At 50% identity, secondary structures are generally conserved but loop conformations and domain orientations can radically alter contact map topology. The paper's Fig. 2b shows GCN outperforming CNN at TM-score 0.4-0.6, but those were computationally predicted structures from Rosetta — not transferred contact maps with alignment artifacts. **These are different error distributions.** Transferred contact maps can have entire contiguous blocks of incorrect contacts if the alignment is wrong in a structurally critical region. Mitigation: empirically measure prediction accuracy as a function of template identity on proteins with known structures. If the curve shows a sharp drop below 70%, raise the threshold and accept more CNN fallback. Publish the calibration curve.

### 1.5 Handling Edge Cases

| Edge Case | Handling Strategy |
|-----------|-------------------|
| Selenoproteins (U residues) | Remove entirely; log IDs. PyOpal alphabet does not support U. |
| Non-standard amino acids in PDB | Substitute via 193-entry mapping table (e.g., MSE→MET, HYP→PRO, CSO→CYS). |
| PDB formatting failures (~10%) | Catch IndexError during contact map alignment; fall through to next DB or CNN. |
| FoldComp broken structures (highquality_clust30) | Pre-filter using JSON error ID list (not pickle — see Security §10). |
| ESM database header inconsistency | Correct headers via sed (e.g., `>ESMFOLD V0 PREDICTION FOR proteinid`). |
| FoldComp .pdb suffix variation | Probe database with `foldcomp_sniff_suffix` to detect format. |
| UniProt pipe-delimited headers | Parse `sp\|P12345\|PROT_HUMAN` format, use accession as sequence ID. |
| Gzip vs bgzip compression | Auto-detect and re-encode with `tabix_compress` for pysam compatibility. |
| Adversarially long sequences (>5000 aa) | Reject with clear error; enforce `--max-length` strictly to prevent OOM. |
| Malicious FASTA headers | Validate against `^>[A-Za-z0-9_\|.\- ]+$` regex; reject non-conforming. |

### 1.6 Why Not De Novo Structure Prediction?

Running AlphaFold2/ColabFold on 200K proteins requires ~2000 GPU-hours (at ~35 seconds/protein on A100). ESMFold is faster (~3 seconds/protein) but still requires 600 GPU-hours. Neither is practical for routine metagenomics annotation where the pipeline may be run repeatedly on new samples. The homolog search approach leverages ~200M+ pre-computed structures in public databases at a fraction of the cost.

**Alternative considered [Source: performance]:** ESM-2 predicted contact maps as a Tier 2 fallback between homolog search and CNN-only. ESM-2 (esm2_t33_650M_UR50D, 650M parameters) can generate attention-derived contact maps from sequence alone. **Decision: excluded from the core pipeline.** Rationale: (1) ESM-2 adds a ~2.5 GB model dependency; (2) the quality of attention-derived contact maps vs. homolog-transferred contact maps is not well-characterized for this use case; (3) the CNN fallback already provides reasonable coverage. However, the modular architecture (Section 7) supports adding this as an optional provider without core changes. This should be benchmarked empirically: measure GCN accuracy using ESM-2 predicted contact maps vs. AlphaFold contact maps on 1000 proteins with known annotations before committing to integration.

---

## 2. Database Storage and Management Strategy

### 2.1 Storage Requirements

| Database | Raw Size | FoldComp Compressed | Disk Required |
|----------|----------|---------------------|---------------|
| PDB100 | ~80 GB | ~4 GB (FASTA only) | ~5 GB |
| afdb_swissprot_v4 | ~50 GB | ~3 GB | ~4 GB |
| afdb_rep_v4 | ~500 GB | ~30 GB | ~40 GB |
| esmatlas_v2023_02 | ~1 TB | ~60 GB | ~80 GB |

FoldComp achieves ~20x compression (0.08Å reconstruction error), making local storage feasible.

### 2.2 Deployment Tiers

- **Minimal setup**: PDB100 + afdb_swissprot_v4 (~9 GB). Covers ~20% with GCN, rest with CNN.
- **Standard setup**: Add afdb_rep_v4 (~49 GB). Covers ~60% with GCN.
- **Full setup**: Add esmatlas_v2023_02 (~129 GB). Covers ~80% with GCN.

**Laptop reality check [Source: critical-review]:** The 129 GB full setup is a dealbreaker for the "biologist's laptop" persona. Most biologist laptops have 256-512 GB SSDs. The minimal setup at 9 GB is realistic but provides only ~20% GCN coverage. **Mitigation:** (1) the `mdeepfri download-database` command (Section 4) makes setup trivial; (2) document the quality-storage tradeoff clearly; (3) consider a cloud-hosted structure search service for future versions.

**Marginal coverage concern [Source: critical-review]:** The hierarchical search order assumes databases are independent, but they overlap substantially. A protein found in afdb_swissprot_v4 is likely also in afdb_rep_v4. The shrinking query mechanism avoids redundant searches, but the user still downloads and indexes both databases. The marginal coverage gain from each additional database decreases rapidly. For UHGP specifically, empirically test whether afdb_rep_v4 adds enough over afdb_swissprot_v4 to justify the extra 36 GB of disk.

### 2.3 Database Integrity [Source: security]

| Concern | Mitigation |
|---------|------------|
| Download corruption | Enforce TLS certificate validation; verify checksums against published values |
| Tampering on shared HPC storage | Document recommended permissions (`chmod 555`); optional integrity check at startup; warn if group/world-writable |
| PDB100 auto-download from ColabFold | Pin download URL; verify archive checksums; allow `--pdb-dir` override |
| Stale/changed upstream databases | Document expected checksums; `--verify-db` CLI flag for re-verification |

### 2.4 Pre-Built Database Indexes

For recurring use, pre-build MMseqs2 indexes:
```bash
mdeepfri search-databases -i dummy.fasta -o /tmp/init -d /path/to/afdb_rep_v4 -t 8
```
First-run overhead is significant (hours for large databases), but subsequent runs reuse indexes. The `build_database` function handles extraction, MMseqs2 DB creation, and indexing with idempotent checks to avoid re-processing.

---

## 3. Inference Optimization for Processing 200K+ Proteins

### 3.1 TensorFlow to ONNX Conversion

The original DeepFRI uses TensorFlow 2.x with custom layers: `MultiGraphConv`, `GraphConv`, `FuncPredictor`, `SumPooling`. The `MultiGraphConv` layer (lines 140-203) performs 3-way normalized adjacency multiplication — this is non-trivial to convert.

**Conversion steps:**
1. Load TensorFlow model with custom objects: `tf.keras.models.load_model(path, custom_objects={...})`
2. Convert via `tf2onnx.convert.from_keras(model)`.
3. Validate outputs match within 1e-5 tolerance on test proteins including edge cases: very short (10 residues), very long (5000 residues), proteins with disconnected contact map components, and all-zero contact maps (CNN mode).
4. Optimize with ONNX Runtime graph optimizations (constant folding, operator fusion).

**Expected speedup: 2-12x** over TensorFlow inference.

**Recommendation [Source: critical-review]:** The mDeepFRI team has already performed this conversion and validated it. Use their pre-converted ONNX models rather than reconverting from scratch. Verify output parity against original TF models on a diverse test set.

**ONNX Runtime configuration:**
```python
session_options = ort.SessionOptions()
session_options.intra_op_num_threads = threads
session_options.inter_op_num_threads = threads
providers = ['CUDAExecutionProvider', 'CPUExecutionProvider']  # Auto-fallback
session = ort.InferenceSession(model_path, session_options, providers=providers)
```

GPU requires 2GB VRAM per model instance. CUDAExecutionProvider with `cudnn_conv_algo_search: "DEFAULT"`.

**Model integrity [Source: security]:** Ship model files with SHA-256 checksums. Verify model integrity at load time: `hashlib.sha256(open(model_path, 'rb').read()).hexdigest()` against expected values stored in the package. Log loaded model hash in output metadata.

### 3.2 Batch Processing Optimizations

**3.2.1 Length-Sorted Batching**

Sort proteins by sequence length before prediction. Group into bins (0-200, 200-500, 500-1000, 1000+ residues). Within each bin, pad to maximum length in batch. This avoids wasting 99% of compute padding a 100-residue protein to match a 1000-residue protein.

**3.2.2 Dynamic Batch Sizing [Source: performance]**

Optimal batch sizes by hardware:

| Hardware | Batch Size | Proteins/sec (GCN) | Proteins/sec (CNN) |
|----------|-----------|-------------------|-------------------|
| GPU (RTX 3090, 24GB) | 64 | ~120 | ~300 |
| GPU (T4, 16GB) | 32 | ~60 | ~150 |
| CPU (16 cores, AVX2) | 8 | ~8 | ~25 |
| CPU (4 cores, laptop) | 4 | ~3 | ~10 |

**Note [Source: critical-review]:** The current mDeepFRI architecture processes proteins one at a time through the ONNX model (`forward_pass` in predict.pyx). For GPU utilization, batching multiple proteins of similar length into a single inference call would dramatically improve throughput. Per-protein inference means GPU occupancy is near-zero most of the time. Implementing dynamic batching grouped by sequence length is the standard approach for variable-length graph neural network inference and is critical for GPU performance.

**3.2.3 Shrinking Query Mechanism**

After each database search, remove matched sequences from the query set for subsequent searches. For 200K proteins: if PDB100 covers 5% (10K) and afdb_swissprot covers 15% (28.5K), the afdb_rep_v4 search operates on 171.5K proteins instead of 200K. PDB100 is exempted because its structures have ~10% contact map failure rate.

**Design rule [Source: maintainability]:** `HomologSearcher.search()` returns a **new** `QueryFile` alongside results, making data flow explicit. The original `QueryFile` is never mutated. This prevents the hidden side effect where the search stage mutates shared state that the orchestrator depends on.

**3.2.4 Model Memory Management**

Load one model at a time, delete after use to prevent OOM on laptops when processing 4 ontology modes (MF, BP, CC, EC) sequentially:
```python
gcn = Predictor(gcn_path, threads=threads)
# ... run predictions ...
del gcn  # Explicitly free memory
```

**3.2.5 Prediction Matrix Optimization**

For 200K proteins with ~500 GO terms per mode, prediction matrices are ~400MB per mode. Use `--skip-matrix` flag with in-memory StringIO buffers.

### 3.3 Optional Quantization [Source: performance]

- **FP16 quantization** for GPU execution: halves memory, ~1.5x speedup with <1% accuracy loss on classification tasks.
- **INT8 quantization** for CPU-only mode: requires calibration dataset of ~1000 proteins.
- **Prerequisite:** Measure Fmax degradation from quantization. If >2% Fmax drop, keep FP32. This benchmark must be collected before enabling quantization by default.

### 3.4 Parallelism Strategy

| Component | Parallelism Mechanism | Scaling |
|-----------|----------------------|---------|
| MMseqs2 search | `--threads` parameter (native) | Near-linear to 16 cores |
| PyOpal alignment | `multiprocessing.Pool` | Linear to core count |
| Contact map alignment | `multiprocessing.Pool` (workers set `OMP_NUM_THREADS=1`) | Linear to core count |
| PDB structure fetching | `multiprocessing.Pool` (network I/O bound) | Limited by RCSB rate limits |
| ONNX inference | `intra_op_num_threads` + `inter_op_num_threads` | Diminishing returns above 4-8 threads |
| Cython distance computation | `prange` with OpenMP (single-process mode only) | Linear to core count |

**Thread contention warning [Source: critical-review, performance]:** Cython OpenMP `prange` and `multiprocessing.Pool` can conflict. If Cython code uses OpenMP with N threads inside a multiprocessing pool of M workers, the system spawns N*M threads. On a 4-core laptop, this causes thrashing. **Resolution:** Each component uses EITHER multiprocessing OR OpenMP, never both simultaneously. Contact map alignment uses `multiprocessing.Pool` with each worker setting `OMP_NUM_THREADS=1` to prevent nested parallelism. Cython distance computation uses OpenMP `prange` only when called from a single-process context. Set `OMP_NUM_THREADS` explicitly per worker to prevent oversubscription. For a 16-core system: MMseqs2 gets 12 threads, ONNX gets 4 threads. On GPU systems, ONNX uses GPU exclusively, MMseqs2 gets all CPU threads.

### 3.5 Pipeline Parallelism [Source: performance]

```
┌──────────────────────────────────────────────┐
│              Orchestrator                     │
│  (manages queues, monitors progress)          │
├──────────┬──────────┬────────────────────────┤
│ Worker 1 │ Worker 2 │ ... Worker N            │
│ (CPU)    │ (CPU)    │ (GPU if available)       │
│ MMseqs2  │ PyOpal   │ ONNX Inference           │
│ search   │ align    │ (batch GCN/CNN)          │
└──────────┴──────────┴────────────────────────┘
```

Use pipeline parallelism: while batch N infers, batch N+1 prepares contact maps. Use `concurrent.futures.ProcessPoolExecutor` with configurable worker count. Single GPU worker for inference (GPU context switching is expensive).

### 3.6 Checkpointing and Fault Tolerance

At 200K proteins, a crash at 90% completion wastes hours:

- Write progress checkpoint every 5000 proteins to `{output_dir}/.checkpoint.json`
- Checkpoint contains: last processed protein index, completed database searches, partial results file offsets
- On restart, `--resume` flag reads checkpoint and skips completed work
- Intermediate results written as append-only TSV (crash-safe with `fsync`)

**Checkpoint granularity:** Checkpointing operates at database-search granularity for the search stage. If a crash occurs during an MMseqs2 search of a specific database (e.g., afdb_rep_v4), that entire database search must be restarted on resume — MMseqs2 does not support mid-search checkpointing. However, completed database search results are preserved. For the inference stage, checkpointing operates at protein-batch granularity (every 5000 proteins).

**Failure modes and handling:**

| Failure | Detection | Recovery |
|---------|-----------|----------|
| OOM during inference | Process exit code 137 | Halve batch size, retry |
| Corrupt PDB from FoldComp | Exception in contact map extraction | Log warning, fall back to CNN mode |
| Non-standard amino acids | Unknown residue in one-hot encoding | Map to 'X' (unknown), zero vector |
| MMseqs2 timeout | Wall-clock limit per query batch | Skip to next batch, mark as unmatched |
| Disk space exhaustion | Pre-check before starting | Warn user with estimated space requirements |

### 3.7 Performance Targets

| Configuration | Hardware | 200K Proteins Target | Bottleneck |
|--------------|----------|---------------------|------------|
| Minimal (CPU, 4 cores) | Laptop, 16GB RAM, no GPU | ~22-24 hours | ONNX inference |
| Standard (CPU, 16 cores) | Workstation, 64GB RAM | 6-8 hours | Contact map alignment |
| Full (GPU, 16 cores) | HPC node, A100 GPU, 128GB RAM | 1.5-4 hours | I/O + MMseqs2 search |

**Per-stage breakdown (Full HPC, 200K proteins) [Source: performance]:**

| Step | Time Estimate |
|------|--------------|
| MMseqs2 search (full DB stack) | 30-60 min |
| PyOpal alignment refinement | 20-40 min |
| Contact map extraction + alignment | 20-40 min |
| ONNX inference (GPU, 4 ontologies) | 10-30 min |
| Output assembly | 5-10 min |

**Important: GPU is NOT the bottleneck [Source: critical-review].** The GPU provides only marginal speedup over a CPU-only 16-core workstation (GPU saves 10-30 minutes out of a multi-hour pipeline). Users should not over-invest in GPU hardware for this workload. The bottleneck is MMseqs2 search + contact map alignment, both CPU-bound. Communicate this clearly so users allocate resources appropriately.

**Scaling behavior [Source: performance]:**

| Scale | Wall Time (Full HPC) | Bottleneck |
|-------|---------------------|------------|
| 10K proteins | 20-30 min | MMseqs2 search |
| 50K proteins | 45-90 min | MMseqs2 search + alignment |
| 200K proteins | 1.5-4 hours | MMseqs2 search + contact map alignment |
| 1M proteins | 10-20 hours | All stages scale linearly |
| 2M proteins | 20-40 hours | Consider splitting into chunks |

**Scaling ceilings [Source: performance]:**

| Component | Ceiling | Bottleneck | Mitigation |
|-----------|---------|-----------|------------|
| MMseqs2 search | ~10M queries | Memory for index | Chunk queries, search sequentially |
| Contact map memory | ~5000 residue proteins | L² matrix size | Enforce `--max-length 5000`; sparse representation is a future optimization |
| ONNX inference | GPU VRAM | Batch size × L² | Dynamic batch sizing based on L |
| Output files | ~50M predictions | Single-file I/O | Sharded output, one file per chunk |

**Missing benchmarks that must be collected before production [Source: performance]:**
1. ONNX vs. TensorFlow accuracy parity across all 4 ontology models
2. FP16/INT8 quantization accuracy impact (Fmax degradation)
3. Actual throughput on 10K UHGP proteins to validate timing estimates
4. Memory profiling under batch inference for GC-induced latency spikes
5. Cold start time: target <5 minutes from install to first prediction (excluding database download)

---

## 4. CLI and Packaging Design

### 4.1 Installation

**Target: `pip install mdeepfri && mdeepfri predict-function`**

### 4.2 Package Structure (Maintainability-Oriented) [Source: maintainability]

```
mdeepfri/
  __init__.py
  cli.py                      # Click-based CLI — thin dispatch layer only
  pipeline.py                 # Orchestration: wires components, no business logic
  config.py                   # Hardware detection, auto-configuration
  #
  # --- Domain modules (each independently testable) ---
  #
  search/
    __init__.py
    homolog_searcher.py       # MMseqs2 search orchestration
    mmseqs_bindings.py        # Low-level MMseqs2 subprocess calls (mockable)
    query_file.py             # FASTA loading, selenoprotein removal, header sanitization
  alignment/
    __init__.py
    engine.py                 # PyOpal alignment orchestration
    result.py                 # AlignmentResult dataclass
  structure/
    __init__.py
    provider.py               # Unified interface: PDB fetch vs FoldComp extract
    pdb_fetcher.py            # RCSB structure download (isolated for mocking)
    foldcomp_extractor.py     # FoldComp decompression + header correction
    amino_acid_mapping.py     # 193-entry non-standard AA substitution table
  contact_map/
    __init__.py
    builder.py                # Contact map computation and alignment transfer
    types.py                  # CAlphaCoordinates, DistanceMap, ContactMap classes
    _cython_utils.pyx         # Cython: pairwise_sqeuclidean, align_contact_map
    _python_utils.py          # Pure-Python fallback (slower but functional)
  prediction/
    __init__.py
    predictor.py              # ONNX inference with dual GCN/CNN branch
    _cython_onehot.pyx        # Cython: seq2onehot with char_map[256]
    _python_onehot.py         # Pure-Python fallback
  output/
    __init__.py
    assembler.py              # results.tsv, alignment_summary.tsv, run_metadata.json
    go_propagation.py         # GO-term true-path rule via obonet
    scoring.py                # Raw scores -> confidence tiers (configurable, testable)
  database/
    __init__.py
    manager.py                # Database creation, indexing, download, integrity checks
    types.py                  # Database dataclass, DatabaseProfile enum
  interpretability/
    __init__.py
    gradcam.py                # GradCAM saliency computation (lazy PyTorch import)
    explanation.py            # Verification package assembly
  utils/
    __init__.py
    shell.py                  # Subprocess execution (list-form only, never shell=True)
    fasta_io.py               # FASTA reading/writing utilities
    model_download.py         # Model weight download with checksum verification
  assets/
    highquality_clust30_error_ids.json  # JSON, not pickle (security)
    model_checksums.json
pyproject.toml
```

### 4.3 Maintainability Rationale for Package Structure [Source: maintainability]

**Why this decomposition matters:** The existing mDeepFRI codebase has tight couplings that create maintainability risks:

1. **`pipeline.py` (713 lines) is a God Module.** It imports from every other module, orchestrates all stages, and contains business logic for edge cases (e.g., PDB100 exemption from shrinking query, highquality_clust30 error filtering). Any change to any stage risks breaking the orchestrator. **Fix:** `pipeline.py` becomes a thin wiring layer that delegates to domain modules with single responsibilities.

2. **`mmseqs.py` (790 lines) conflates three concerns:** subprocess execution, result parsing, and query file management. **Fix:** split into `mmseqs_bindings.py` (subprocess calls — isolated, mockable), `query_file.py` (FASTA I/O), and `homolog_searcher.py` (orchestration).

3. **`predict.pyx` Cython file mixes encoding and inference.** Changes to encoding (e.g., adding PLM embeddings) force recompilation of the predictor. **Fix:** separate into `_cython_onehot.pyx` and `predictor.py` (pure Python wrapping ONNX).

4. **Edge case handling is scattered.** Selenoprotein removal in `mmseqs.py`, non-standard AA mapping in `bio_utils.py`, header correction in `mmseqs.py`, gzip/bgzip detection in `utils.py`. A developer investigating a data quality bug must search multiple files. **Fix:** `query_file.py` owns all input sanitization; `amino_acid_mapping.py` owns all residue mapping; header correction is in `foldcomp_extractor.py` where it's used.

5. **Logging is configured per-module with duplicate boilerplate.** Every module creates its own `logger`, `handler`, `formatter` with identical settings. **Fix:** configure logging once in `cli.py`; modules use `logging.getLogger(__name__)` only.

### 4.4 Interface Contracts Between Modules [Source: maintainability]

Each module boundary has an explicit, typed interface. This is the single most important maintainability decision — it determines whether a change to one module can silently break another.

```python
# search/types.py — SearchResult definition
@dataclass(frozen=True)
class SearchHit:
    """A single homolog hit from MMseqs2 search."""
    query_id: str
    target_id: str
    database: DatabaseSpec
    identity: float        # 0.0–1.0
    query_coverage: float  # 0.0–1.0
    target_coverage: float # 0.0–1.0
    e_value: float
    bitscore: float

@dataclass(frozen=True)
class SearchResult:
    """Result of hierarchical homolog search across multiple databases."""
    hits: dict[str, list[SearchHit]]  # protein_id -> top-k hits (sorted by bitscore)
    remaining_query: QueryFile         # Shrunk query file for subsequent searches
    databases_searched: list[str]      # Database names in search order
    hit_count_by_db: dict[str, int]    # Per-database hit counts for logging

    @property
    def matched_protein_ids(self) -> set[str]:
        """Protein IDs that have at least one hit."""
        return set(self.hits.keys())

# search/homolog_searcher.py
class HomologSearcher:
    """Finds structural homologs for query proteins using MMseqs2."""

    def search(
        self,
        query: QueryFile,
        databases: list[DatabaseSpec],
        *,
        sensitivity: float = 5.7,
        e_value: float = 1e-3,
        min_identity: float = 0.5,
        min_coverage: float = 0.9,
        top_k: int = 5,
        threads: int = 1,
    ) -> SearchResult:
        """
        Returns SearchResult containing per-database hit lists and the
        shrunk QueryFile (for subsequent stages).
        Invariant: query is NOT mutated. A new QueryFile is returned.
        """
        ...

# alignment/engine.py
class AlignmentEngine:
    """Produces gapped alignments for query-target pairs."""

    def align(
        self,
        search_result: SearchResult,
        sequence_db: FastaIndex,
        *,
        scoring_matrix: str = "VTML80",
        gap_open: int = 10,
        gap_extend: int = 1,
        threads: int = 1,
    ) -> dict[str, AlignmentResult]:
        """
        Returns mapping from protein_id -> best AlignmentResult.
        Invariant: all returned alignments satisfy min_identity and min_coverage
            from the search stage. No additional filtering needed downstream.
        """
        ...

# structure/provider.py
class StructureProvider:
    """Extracts C-alpha coordinates from structure databases."""

    def get_coordinates(
        self,
        target_id: str,
        database: DatabaseSpec,
    ) -> CAlphaCoordinates | None:
        """
        Returns None on failure (e.g., PDB formatting error).
        Caller must handle the fallback path.
        """
        ...

# contact_map/builder.py
class ContactMapBuilder:
    """Builds aligned contact maps from structural homologs."""

    def build(
        self,
        alignment: AlignmentResult,
        target_coords: CAlphaCoordinates,
        *,
        contact_threshold: float = 6.0,
        generated_contacts: int = 2,
    ) -> np.ndarray | None:
        """Returns NxN binary contact map aligned to query, or None on failure."""
        ...

# prediction/predictor.py
class FunctionPredictor:
    """Runs ONNX inference for GO-term prediction."""

    def predict(
        self,
        sequence: str,
        contact_map: np.ndarray | None = None,
    ) -> list[Prediction]:
        """Uses GCN if contact_map provided, CNN otherwise."""
        ...

    def predict_batch(
        self,
        sequences: list[str],
        contact_maps: list[np.ndarray | None],
    ) -> list[list[Prediction]]:
        """Batch inference with length-sorted grouping."""
        ...
```

**Critical design rule:** Modules communicate via dataclasses and typed returns, never via shared mutable state. The current mDeepFRI code has a problematic pattern where `QueryFile` is mutated in place during shrinking query (`query_file.remove_sequences(all_hits)`). This means the search stage has a hidden side effect that the orchestrator depends on. **Fix:** `HomologSearcher.search()` returns a new `QueryFile` alongside results, making the data flow explicit.

### 4.5 Auto-Configuration [Source: performance]

```python
# config.py — Hardware detection and auto-configuration
def auto_configure() -> PipelineConfig:
    """Detect hardware and set optimal defaults."""
    gpu_available = 'CUDAExecutionProvider' in ort.get_available_providers()
    ram_gb = psutil.virtual_memory().total / (1024**3)
    cpu_cores = os.cpu_count()

    batch_size = 64 if gpu_available else (8 if ram_gb >= 16 else 4)
    db_scope = "full" if ram_gb >= 32 else "swissprot"
    threads = min(cpu_cores, 16)

    return PipelineConfig(
        batch_size=batch_size,
        threads=threads,
        db_scope=db_scope,
        gpu=gpu_available,
    )
```

All auto-detected settings are overridable via CLI flags.

### 4.6 CLI Design (Click-based)

```bash
# One-command model setup
mdeepfri get-models -o ./weights -v 1.1

# One-command database download [Source: critical-review]
mdeepfri download-database --name afdb_swissprot_v4 --output ./databases
mdeepfri download-database --preset minimal --output ./databases  # PDB100 + swissprot

# Resource estimation before committing [Source: critical-review]
mdeepfri estimate -i proteins.fasta -d /path/to/db -t 4
# Output: "200K proteins, 4 cores, swissprot DB: ~24 hours, ~4 GB peak RAM, ~2 GB disk for results"

# Simple prediction (biologist workflow)
mdeepfri predict-function \
    -i proteins.fasta \
    -o ./results \
    -w ./weights \
    -d /path/to/afdb_swissprot_v4 \
    -t 4

# Full prediction (bioinformatician workflow)
mdeepfri predict-function \
    -i proteins.fasta \
    -o ./results \
    -w ./weights \
    -d /path/to/afdb_swissprot_v4 \
    -d /path/to/afdb_rep_v4 \
    -d /path/to/esmatlas_v2023_02 \
    -p mf -p bp -p cc \
    -t 16 \
    --skip-matrix \
    --propagate-go-terms \
    --scoring-matrix VTML80 \
    --resume

# Verify database integrity [Source: security]
mdeepfri verify-databases -d /path/to/afdb_swissprot_v4 --check-checksums

# Quick validation [Source: performance]
mdeepfri test  # Runs built-in test on 10 example proteins
```

**Key CLI design decisions:**
- Multiple `-d` flags for hierarchical database search (`multiple=True`)
- Multiple `-p` flags for selecting prediction modes (mf, bp, cc, ec)
- `--skip-pdb` flag to bypass PDB100 (useful when PDB causes issues)
- `--skip-matrix` saves ~200MB disk per run
- `--overwrite` for regenerating corrupted databases
- `--propagate-go-terms` for GO DAG propagation (requires `go-basic.obo`; auto-downloads on first use if not in `--offline` mode; in `--offline` mode, requires `--obo-path` pointing to a pre-downloaded OBO file)
- `--obo-path` for specifying a pre-downloaded `go-basic.obo` file (required when using `--propagate-go-terms` with `--offline`; the OBO file is cached alongside databases after first download)
- `--tmpdir` for large searches that exceed /tmp capacity (uses restrictive permissions: `mode=0o700`)
- `--offline` flag to prevent any network calls during prediction [Source: security]
- `--resume` flag for checkpoint recovery
- `--debug/--no-debug` for verbose logging (sanitized: no sequence content in production mode)
- CLI is a thin layer: parses arguments, constructs domain objects, calls `pipeline.run()`. Zero business logic in `cli.py`

**`mdeepfri test` specification:** The built-in test uses 10 bundled short proteins (<200 aa each, included in package assets) covering diverse functional categories. It verifies: (1) model loading and checksum validation, (2) ONNX inference execution for both GCN and CNN branches, (3) output format correctness (valid TSV with expected columns), and (4) score range validity (0.0–1.0). Requires models to be pre-downloaded via `get-models`. Exits with code 0 on success, code 1 on failure with diagnostic output.

### 4.7 Output Format

**results.tsv** (tab-separated):
```
protein	network_type	prediction_mode	go_term	score	go_name	aligned	target_id	db_name	query_identity	query_coverage	target_coverage
UHGP_001	gcn	Molecular Function	GO:0005524	0.8234	ATP binding	True	3al6_D	pdb100	0.72	0.95	0.98
UHGP_002	cnn	Molecular Function	GO:0003824	0.3412	catalytic activity	False	nan	nan	nan	nan	nan
```

**alignment_summary.tsv**: per-protein alignment status and metadata.

**run_metadata.json** [Source: security] (for reproducibility and auditability):
```json
{
  "mdeepfri_version": "1.2.0",
  "model_versions": {"mf_gcn": "v1.1", "mf_cnn": "v1.1"},
  "model_checksums": {"mf_gcn": "sha256:abc123...", "mf_cnn": "sha256:def456..."},
  "databases_used": [
    {"name": "afdb_swissprot_v4", "path": "/data/dbs/afdb_swissprot_v4", "checksum": "sha256:..."}
  ],
  "onnxruntime_version": "1.17.0",
  "command": "mdeepfri predict-function -i proteins.fasta ...",
  "start_time": "2026-03-21T20:11:06Z",
  "end_time": "2026-03-21T22:15:33Z",
  "input_protein_count": 200000,
  "output_prediction_count": 198500
}
```

**Optional GFF3 output** [Source: performance]: `--format tsv gff3` enables protein annotations as features for genome browser visualization.

### 4.8 pyproject.toml Dependencies

```toml
[project]
name = "mdeepfri"
requires-python = ">=3.11,<3.13"
dependencies = [
    "click~=8.0",
    "numpy~=2.3",
    "biotite>=1.3",
    "pysam>=0.18",
    "pyopal~=0.7",
    "foldcomp",
    "tqdm",
    "obonet>=0.3",
    "networkx>=2.6",
    "psutil>=5.9",
    "onnxruntime>=1.17",
]

[project.optional-dependencies]
gpu = ["onnxruntime-gpu>=1.17"]
saliency = ["torch>=2.0"]
dev = ["pytest>=7", "pytest-cov", "pytest-mock", "mypy", "ruff", "bandit", "pip-audit"]

[project.scripts]
mdeepfri = "mdeepfri.cli:main"

[build-system]
requires = ["setuptools>=80", "cython~=3.0", "archspec~=0.2.0"]
```

**Note on GPU support:** The base package includes `onnxruntime` (CPU). For GPU acceleration, install with `pip install mdeepfri[gpu]` which replaces `onnxruntime` with `onnxruntime-gpu`. Both packages provide the same Python API; the GPU variant adds CUDA provider support.

**External binaries (bundled):**
- MMseqs2 >= 14.7e284: installed at `{package_root}/../mmseqs/bin/mmseqs`
- FoldComp >= 0.0.6: installed at `{package_root}/../foldcomp_bin`
- Checksums verified at first invocation [Source: security]
- Version compatibility validated at startup; warn if version mismatch detected

**Distribution strategy:** Primary distribution via PyPI with pre-compiled wheels for common platforms (linux-x86_64, macos-arm64) via `cibuildwheel`. Secondary distribution via Bioconda to handle binary dependencies natively. Docker/Singularity for HPC. Users can also supply their own MMseqs2/FoldComp via `--external-mmseqs` and `--external-foldcomp` flags.

**Python version note [Source: critical-review]:** The `>=3.11,<3.13` constraint should be tested against Python 3.13+ and widened if dependencies support it. If specific dependencies (e.g., onnxruntime) don't support newer Python versions, document this clearly.

**Cython build concern [Source: critical-review]:** Cython compilation at install time requires a C compiler. Many biologists do not have build tools installed. **Mitigations:** (1) pre-compiled wheels for common platforms via `cibuildwheel`; (2) pure-Python fallbacks for all Cython modules with runtime warning about reduced performance; (3) on macOS, OpenMP requires `brew install libomp` — document this.

---

## 5. Interpretability

### 5.1 GradCAM Saliency Maps

The original DeepFRI includes a GradCAM implementation (`Predictor.py`, lines 15-46) that computes per-residue importance scores for each predicted GO term.

**How it works:**
1. A `GradCAM` object wraps the model, extracting intermediate outputs from the `GCNN_concatenate` layer.
2. For each predicted GO term, compute gradients of the prediction w.r.t. the GCN concatenation layer output.
3. Weight the feature maps by mean gradient values (channel-wise).
4. Sum weighted feature maps to produce a per-residue heatmap.
5. Normalize to [0, 1] range.

**Implementation for ONNX models:**

ONNX Runtime does not natively support gradient computation. Recommended approach:
- **Primary**: Keep a lightweight PyTorch model instance solely for GradCAM computation. Load only when `--saliency` flag is set. This adds PyTorch as an optional dependency (`[saliency]` extra).
- **Lazy loading**: The `interpretability/gradcam.py` module imports `torch` only when called. Users who never request saliency never need PyTorch installed.
- **Why PyTorch over TensorFlow [Source: maintainability]**: PyTorch's `torch.autograd` is simpler for GradCAM than TF's `GradientTape`, and avoids pulling in the full TensorFlow dependency.

**Performance impact [Source: performance]:**
- ~50ms per protein per GO term on GPU; ~200ms on CPU
- For 200K proteins × 4 ontologies × avg 5 predictions = 4M GradCAM computations → ~55 hours GPU (prohibitive)
- **Mitigation**: Only compute for high-confidence predictions (score ≥ 0.5), reducing to ~20% → ~11 hours GPU
- Make `--saliency` opt-in, not default
- Separate CLI command: `mdeepfri compute-saliency --results results.tsv --min-score 0.5 --top-n 1000`

**Maintainability note [Source: maintainability]:** GradCAM is isolated in `interpretability/` and has zero coupling to the main prediction path. The predictor module produces scores; the interpretability module consumes models and inputs independently. This means GradCAM can be upgraded (e.g., to Integrated Gradients, SHAP) without touching prediction code.

### 5.2 Multi-Layer Interpretability Framework [Source: performance]

GradCAM alone is insufficient — research shows DeepFRI's GradCAM often highlights structurally stabilizing residues rather than functionally deterministic ones, and predictions can survive mutation of >60% of "important" residues. Combine multiple signals:

**Layer 1: Enhanced GradCAM with calibration**
- Compute GradCAM saliency maps for each predicted GO term
- Apply sparsity filter: only report residues with score > 2σ above mean
- Cross-reference with known functional domains (Pfam/InterPro) to flag when GradCAM highlights non-functional regions

**Layer 2: Domain-level evidence**
- Map predicted GO terms to expected Pfam domains via InterPro GO-to-domain mappings
- Check if query protein contains expected domains (via HMMER hmmscan or InterProScan)
- Report concordance: "Predicted GO:0004252 (serine-type endopeptidase), supported by Pfam match to Trypsin domain (PF00089, E-value 1e-45)"
- Flag discordance: "Predicted GO:0004252 but no known protease domain detected — prediction may require experimental validation"

**Layer 3: Homolog-based evidence**
- Report the structural homolog used for contact map transfer
- Include: homolog ID, sequence identity, organism, known GO annotations
- If homolog has same GO annotation: "Prediction supported by homolog annotation"
- If homolog lacks annotation: "Novel prediction — no homolog evidence"

**Layer 4: Composite confidence stratification**

| Tier | Criteria | Recommendation |
|------|----------|----------------|
| **High confidence** | Score ≥ 0.5 AND (domain match OR homolog evidence) | Use for hypothesis generation |
| **Medium confidence** | Score ≥ 0.3 AND (domain match OR homolog evidence) | Use for broad functional profiling |
| **Low confidence** | Score ≥ 0.1, no supporting evidence | Use with caution |
| **Flag for review** | Score ≥ 0.5 but contradictory evidence | Requires manual inspection |

**Score threshold provenance [Source: critical-review]:** The thresholds (0.5, 0.3, 0.1) were derived from one dataset (DIABIMMUNE infant metagenomes) and one comparison method (eggNOG). These thresholds may not generalize to other environments (soil, ocean, adult gut) or comparison methods. Document provenance clearly and encourage users to validate on their specific dataset.

### 5.3 Biological Verification Output

```json
{
  "protein_id": "UHGP_001",
  "go_term": "GO:0005524",
  "go_name": "ATP binding",
  "score": 0.8234,
  "confidence_tier": "HIGH",
  "network_type": "gcn",
  "evidence": {
    "structural_homolog": "3al6_D",
    "database": "pdb100",
    "sequence_identity": 0.72,
    "coverage": 0.95,
    "homolog_known_functions": ["GO:0005524", "GO:0004674"],
    "domain_evidence": "PF00069 (Protein kinase domain, E-value 1.2e-40)"
  },
  "saliency": {
    "top_residues": [
      {"position": 145, "residue": "K", "importance": 0.92},
      {"position": 147, "residue": "G", "importance": 0.88},
      {"position": 148, "residue": "K", "importance": 0.85}
    ]
  }
}
```

**Note on motif matching [Source: critical-review]:** Matching GradCAM peaks to known functional motifs is extremely difficult to implement correctly. It requires comprehensive motif databases, gap-aware matching algorithms, and handling that most peaks will NOT correspond to known motifs. If the system reports "no motif match" for 90% of predictions, it undermines rather than builds trust. **Decision:** Frame motif matching as best-effort only. Report Pfam domain overlap instead, which is more reliable and easier to implement. Do not present absence of a match as evidence against the prediction.

### 5.4 Cross-Validation Against Known Annotations

For proteins with existing eggNOG/InterPro annotations, automatically report concordance:
```
UHGP_001: DeepFRI predicts GO:0005524 (ATP binding, score=0.82)
          eggNOG assigns: GO:0005524 (CONCORDANT)
          Pfam domain:   PF00069 (Protein kinase domain) - CONSISTENT
```

**Validation caveat [Source: critical-review]:** Validating DeepFRI by comparing to eggNOG only measures agreement between two imperfect methods. 70% concordance could mean both methods are 70% correct or both are 85% correct with partially overlapping errors. Use experimentally validated GO annotations (GOA database) for the subset of proteins that have them. Be transparent about the absence of ground truth for most metagenomic proteins.

### 5.5 Saliency Visualization

```bash
mdeepfri visualize-saliency \
    --saliency-json results_MF_saliency_maps.json \
    --protein UHGP_001 \
    --output saliency_plot.html
```

Generate interactive HTML plots (plotly) showing per-residue importance scores mapped onto the sequence, with known functional domain boundary highlighting. **Security note [Source: security]:** Sanitize all user-derived strings (protein IDs, GO names) before embedding in HTML to prevent XSS.

**Limitations documentation [Source: critical-review]:** Include in all saliency outputs:
- GradCAM shows *which residues influenced the prediction*, not necessarily *which residues are functionally important*
- A residue might score high because it's a hub in the contact graph (high degree), not because it's part of a binding site
- The DeepFRI paper shows compelling examples (Fig. 4) but does not report false positive rates for saliency maps
- Encourage cross-validation with conservation analysis (ConSurf) and experimental structures

---

## 6. Integration with Existing Bioinformatics Annotation Workflows

### 6.1 Standard Metagenomics Workflow Integration

```
Raw reads -> Assembly (MegaHIT) -> Gene prediction (Prodigal/Pyrodigal)
    -> Clustering (CD-HIT/MMseqs2 linclust at 95% identity)
    -> Annotation:
        |- eggNOG-mapper (orthology-based)
        |- HUMAnN (pathway-level)
        |- mDeepFRI (structure-based, THIS TOOL)
        |- InterProScan (domain-based)
    -> Integration & downstream analysis
```

### 6.2 Input/Output Compatibility

**Input**: Standard FASTA format (gzip supported). Compatible with output from Prodigal (`-p meta` mode) and CD-HIT.

**Output formats:**
- **TSV**: Compatible with Unix tools, pandas, R. Columns match eggNOG-mapper conventions where possible.
- **GFF3** [Source: performance]: Protein annotations as features for genome browser visualization. Enabled via `--format tsv gff3`.
- **JSON**: Machine-readable structured output with full prediction metadata.
- **stdout streaming** [Source: performance]: `--stream` flag outputs results line-by-line for pipe integration.

### 6.3 Annotation Merge Utility [Source: performance]

```bash
mdeepfri merge \
    --deepfri results/deepfri/predictions.tsv \
    --eggnog results/eggnog/annotations.tsv \
    --interpro results/interpro/results.gff3 \
    -o results/merged_annotations.tsv
```

Produces a unified annotation table showing agreement/disagreement between methods, boosting confidence in concordant predictions.

### 6.4 Workflow Language Integration

**Nextflow module:**
```groovy
process mdeepfri_predict {
    container 'ghcr.io/bioinformatics-centre/mdeepfri@sha256:abc123...'  // Pin by digest
    cpus 8
    memory '32 GB'

    input:
    path fasta
    path weights
    path databases

    output:
    path "results/results.tsv", emit: predictions
    path "results/alignment_summary.tsv", emit: alignments
    path "results/run_metadata.json", emit: metadata

    script:
    """
    mdeepfri predict-function \
        -i ${fasta} \
        -o results \
        -w ${weights} \
        -d ${databases}/*.lookup \
        -t ${task.cpus} \
        --skip-matrix \
        -p mf -p bp -p cc
    """
}
```

**Snakemake rule:**
```python
rule mdeepfri_predict:
    input:
        fasta="results/gene_catalog.faa",
        weights="resources/mdeepfri_weights/",
        db="resources/afdb_swissprot_v4"
    output:
        predictions="results/mdeepfri/results.tsv",
        alignments="results/mdeepfri/alignment_summary.tsv"
    threads: 8
    shell:
        "mdeepfri predict-function -i {input.fasta} -o results/mdeepfri "
        "-w {input.weights} -d {input.db} -t {threads} --skip-matrix"
```

**WDL task** [Source: security] (compatible with Maranga et al. 2023 workflow):
```wdl
task mdeepfri_predict {
    input {
        File protein_fasta
        File model_weights
        Array[File] structure_databases
        Int threads = 8
    }
    command {
        mdeepfri predict-function \
            -i ~{protein_fasta} \
            -o output \
            -w ~{model_weights} \
            ~{sep=" " prefix("-d ", structure_databases)} \
            -t ~{threads} --skip-matrix
    }
    output {
        File predictions = "output/results.tsv"
        File alignments = "output/alignment_summary.tsv"
    }
}
```

**Integration caveats [Source: critical-review]:** These templates show how to call the CLI, but do not address hard integration problems: (a) multi-hundred-GB databases must be pre-staged on shared storage, not passed as process inputs; (b) database versioning for reproducibility; (c) resume/retry behavior. Document shared storage requirements and volume mounting patterns prominently.

### 6.5 Container Support

```dockerfile
FROM python:3.12-slim AS builder
RUN pip install --no-cache-dir mdeepfri[cpu]
RUN mdeepfri get-models -o /models -v 1.1

FROM python:3.12-slim
COPY --from=builder /usr/local/lib/python3.12 /usr/local/lib/python3.12
COPY --from=builder /usr/local/bin/mdeepfri /usr/local/bin/mdeepfri
COPY --from=builder /models /models
USER 1000
ENTRYPOINT ["mdeepfri"]
```

**Note:** This Dockerfile is a simplified template showing the multi-stage pattern. Production Dockerfiles should use a virtual environment in the builder stage for cleaner layer copies, include the Python interpreter explicitly, and be tested on the target platform. See the project's `docker/` directory for production-ready examples.

GPU variant uses `nvidia/cuda:12.1-runtime-ubuntu22.04` base. **Security [Source: security]:** Run as non-root user (`USER 1000`), use multi-stage builds, scan with Trivy in CI, pin base image digests.

**Database mounting:** Databases must be mounted as volumes: `docker run -v /data/dbs:/dbs:ro mdeepfri predict-function -d /dbs/afdb_swissprot_v4`. Use `:ro` (read-only) mounts for databases and models. Provide a `docker-compose.yml` showing correct volume mounting patterns [Source: critical-review].

### 6.6 Programmatic API

```python
# High-level API (recommended)
from mdeepfri.pipeline import Pipeline

pipeline = Pipeline(
    weights_dir="./weights",
    databases=["/path/to/afdb_swissprot_v4"],
    threads=8,
)
results = pipeline.run("proteins.fasta", output_dir="./results")
```

**Maintainability note [Source: maintainability]:** The programmatic API is a thin wrapper over the same component graph that the CLI uses. There is exactly one code path for execution, reducing divergence risk. The high-level API hides the shrinking query mechanism — one call, no state management. The pipeline orchestrator reads like a recipe:

```python
def run(self, input_fasta, output_dir):
    query = self.sequence_loader.load(input_fasta)
    search_results, remaining = self.searcher.search(query, self.databases)
    alignments = self.aligner.align(search_results)
    contact_maps = self.cmap_builder.build_all(alignments)
    predictions = self.predictor.predict_batch(query, contact_maps)
    self.assembler.write(predictions, output_dir)
```

---

## 7. Modularity: Architecture for Future Extension

### 7.1 Module Dependency Graph [Source: maintainability]

```
cli.py
  └── pipeline.py (orchestrator)
        ├── search/     (depends on: database/, utils/)
        ├── alignment/  (depends on: search/ types, utils/)
        ├── structure/  (depends on: database/ types)
        ├── contact_map/ (depends on: alignment/ types, structure/ types)
        ├── prediction/ (depends on: contact_map/ types)
        ├── output/     (depends on: prediction/ types, alignment/ types)
        └── interpretability/ (depends on: prediction/ types — OPTIONAL)
```

**Key property:** No circular dependencies. Each module depends only on types (dataclasses) from upstream modules, never on their implementations. Any module can be replaced with an alternative implementation that satisfies the same type contract.

### 7.2 Generic Protein Features Interface

```python
@dataclass
class ProteinFeatures:
    sequence: str
    contact_map: np.ndarray | None = None      # Intra-protein
    ppi_contact_map: np.ndarray | None = None   # Inter-protein (future)
    partner_sequence: str | None = None          # Future: PPI
    embeddings: np.ndarray | None = None         # Future: PLM embeddings
```

Adding a new feature type requires: (1) add a field to `ProteinFeatures`, (2) add a provider module, (3) wire it in `pipeline.py`. No existing modules need modification.

### 7.3 Extension Points

1. **New structure databases**: Add FoldComp database path to search chain
2. **Alternative contact map predictors**: Implement `StructureProvider` interface (e.g., ESM-2 predicted contact maps)
3. **Custom GO subsets**: Filter predictions to domain-specific GO slim sets
4. **PPI features**: Extend `ProteinFeatures` with inter-protein contact maps
5. **PLM embeddings**: Add ESM-2/ProtTrans embeddings as optional features (requires model retraining)
6. **Sequence-only mode**: `--mode sequence-only` skips search/align/structure steps entirely

**PPI caveat [Source: critical-review]:** PPI extension is speculative. No trained model accepts PPI contact maps, no inter-protein contact map database exists at metagenomics scale, and identifying interacting pairs is an unsolved problem. Keep the `ProteinFeatures` dataclass but do not build PPI-specific code. The clean layer separation already provides extensibility. Document the extension point, don't implement it.

### 7.4 Backend Swappability [Source: critical-review]

True modularity means being able to skip the structure pipeline entirely. If the prediction backend is replaced with an ESM-2-based model that only needs sequences, steps 2-5 become unnecessary. The orchestration layer supports two modes:
- **Structure-aware mode** (current pipeline): search → align → extract → build contact map → GCN
- **Sequence-only mode**: skip structure steps, go directly to CNN or PLM-based prediction

**Newer methods consideration [Source: critical-review]:** DeepGOMeta (2024) and DPFunc (2024) use protein language model embeddings rather than GCN+contact maps. ESM C (2025) achieves dramatic function prediction improvements without structures. If a user can `pip install deepgometa` and get comparable results without structure databases, the multi-hundred-GB database requirement becomes a liability. Design the architecture to support swappable prediction backends. The contact map transfer pipeline is the current best approach, but the system should not be tightly coupled to it.

### 7.5 Model Registry [Source: performance]

Support multiple model versions and custom fine-tuned models:
```bash
mdeepfri get-models --model v1.0      # Original publication weights
mdeepfri get-models --model v1.1      # AlphaFold fine-tuned weights
mdeepfri predict-function --model v1.1 # Select version at runtime
```

### 7.6 Tightly Coupled Components (Maintenance Risks) [Source: maintainability]

| Coupling | Risk | Mitigation |
|----------|------|------------|
| Pipeline orchestrator depends on all modules | Changes to any module signature break pipeline.py | Use typed interfaces; pipeline depends on types, not implementations |
| Contact map alignment depends on alignment string format | If PyOpal changes output format, Cython code breaks silently | `AlignmentResult` validates format invariants on construction |
| Database names are semantically meaningful | FoldComp header correction depends on database name containing "esm" | Encode behaviors in `DatabaseProfile` enum rather than string matching |
| ONNX model input names are hardcoded | If model retrained with different names, inference fails | Store input names in model metadata JSON (`_model_params.json`) |
| 26-character alphabet ordering | Must match training encoding exactly | Freeze as constant in `_cython_onehot.pyx`; validate at model load time |

### 7.7 Embedding Layer Extension

The current one-hot encoding (26-dim) could be augmented with protein language model embeddings (ESM-2: 1280-dim, ProtTrans: 1024-dim). The original DeepFRI's mixing layer already supports this: `H_input = ReLU(H_LM * W_LM + X * W_X + b)`. Adding a new embedding source requires only a new weight matrix, but **would require model retraining** — a separate 3-6 month project outside the scope of this plan.

**Maintainability consideration [Source: maintainability]:** Embedding computation is expensive and has its own dependency tree (transformers, GPU memory). It must remain an optional module imported lazily, never required by the core pipeline.

### 7.8 Unclear Boundaries to Resolve Early [Source: maintainability]

1. **Where does "search result" end and "alignment" begin?** MMseqs2 produces alignments, but PyOpal re-aligns for contact map transfer quality. **Decision:** MMseqs2 results are treated as candidate lists only (identity/coverage for filtering), never used for contact map transfer. PyOpal alignment is the definitive alignment.

2. **Who owns the shrinking query logic?** It could be in `HomologSearcher` or `pipeline.py`. **Decision:** `pipeline.py` owns shrinking query because it's a workflow optimization that crosses module boundaries. `HomologSearcher` takes a `QueryFile` and returns results without mutating it.

3. **Where do confidence tiers live?** Not in prediction (raw scores), not in output (formatting). **Decision:** Create `output/scoring.py` that maps raw scores to confidence tiers. Configurable and testable independently.

---

## 8. Testing and Validation Approach

### 8.1 Testing Architecture [Source: maintainability]

The modular decomposition exists primarily to enable testing. Each module boundary is a testing seam.

```
                    ┌─────────────┐
                    │  E2E tests  │   ← 2-3 tests: full pipeline on 10-100 proteins
                   ┌┴─────────────┴┐
                   │ Integration   │  ← Per-stage: search->align, align->cmap, cmap->predict
                  ┌┴───────────────┴┐
                  │   Unit tests     │ ← Per-function: seq2onehot, ContactMap, AlignmentResult
                  └──────────────────┘
```

### 8.2 Unit Tests

| Component | Test Strategy | Key Assertions |
|-----------|--------------|----------------|
| `seq2onehot` | Test known sequences | Correct 26-dim encoding, gap handling, non-standard chars |
| `ContactMap` | Test symmetry, value range | Symmetric matrix, values in {0, 1} |
| `DistanceMap` | Test positive values, zero diagonal | Non-negative, symmetric, zero diagonal |
| `align_contact_map` | Test known alignments | Correct index mapping, bounds checking |
| `StructureProvider` | Test with sample PDB | Correct C-alpha distances |
| `remove_selenocysteine` | Test sequences with/without U | Correct removal and logging |
| Non-standard AA mapping | Test all 193 entries | Correct substitution |
| FoldComp suffix sniffing | Test both suffix types | Correct detection |
| `QueryFile` immutability | After search, original query unchanged | No mutation side effects |
| FASTA header sanitization | Test injection vectors | Correct rejection/sanitization [Source: security] |
| Model checksum verification | Test with correct/tampered models | Correct pass/fail [Source: security] |

### 8.3 Integration Tests

| Test | Input | Expected Output |
|------|-------|-----------------|
| Single protein GCN | 1 PDB file | GO terms with scores > 0.1 |
| Single protein CNN | 1 FASTA sequence | GO terms with scores > 0.1 |
| Small batch (100 proteins) | FASTA with mixed sizes | results.tsv with all proteins |
| PDB failure recovery | Protein with broken PDB homolog | Falls through to CNN or next DB |
| Empty search results | Sequence with no homologs | CNN predictions for all |
| Selenoprotein handling | FASTA with U residues | Removed with info log |
| Shrinking query correctness | 50 proteins, 2 databases | Second DB searches fewer proteins |
| Resume from checkpoint | Partially completed run | Resumes from last stage |
| Malicious FASTA headers | Headers with shell metacharacters | Rejected, no execution [Source: security] |
| Oversized sequences | Sequence with 10K+ residues | Rejected with clear error [Source: security] |

### 8.4 Negative Controls [Source: critical-review]

The test plan must include negative controls to verify the model is learning meaningful patterns:
- Shuffle the amino acid order of 100 test proteins, run predictions, verify that scores are uniformly low (< 0.2)
- Submit random contact maps with valid sequences; verify low scores
- If the model produces high-confidence predictions for shuffled proteins, the model is not learning sequence-function relationships
- Test with known non-functional proteins if available

### 8.5 Testability-Enabling Design Decisions [Source: maintainability]

1. **External binaries are wrapped behind interfaces.** `mmseqs_bindings.py` wraps all MMseqs2 subprocess calls. In tests, mock this module — never spawn MMseqs2 in unit tests. Integration tests use real MMseqs2 with a tiny test database.
2. **Network calls are isolated.** `pdb_fetcher.py` wraps RCSB API calls. In tests, provide fixture PDB files. This prevents flaky tests from network outages.
3. **Cython modules have pure-Python fallbacks for testing.** `_python_utils.py` with identical signatures allows running the full test suite without a C compiler.
4. **No global state.** Logging configured once in `cli.py`; modules use `logging.getLogger(__name__)` with no handler setup.
5. **Deterministic outputs.** Same input + databases + model version = identical results. Tests assert this against golden output files.

### 8.6 Validation Against Known Benchmarks

**8.6.1 CAFA Benchmark**
Test against CAFA benchmark proteins with known GO terms. Measure:
- F-max (protein-centric maximum F-score)
- S-min (semantic distance minimum)
- Per-ontology AUPR (area under precision-recall curve)

**Expected baselines (from DeepFRI paper):** Fmax = 0.545 (MF), 0.417 (BP), 0.614 (CC) on PDB test set [Source: performance].

**8.6.2 Cross-Method Concordance**
For the UHGP 200K target, compare against:
- eggNOG-mapper GO annotations (expected ~70% concordance at standard quality, per Maranga et al.)
- InterProScan domain-based annotations
- KEGG ortholog assignments

**8.6.3 Score Calibration**
Verify confidence tiers hold on UHGP. Use the Swiss-Prot subset of UHGP proteins (those with experimental GO annotations) as a true validation set [Source: critical-review]. Report precision, recall, and F-max on this subset. The eggNOG concordance is descriptive, not validating — both methods could make the same systematic errors (e.g., both biased toward common GO terms).

### 8.7 Regression Tests

- **Golden test set [Source: performance]**: 50 proteins with expected outputs stored in version control. CI runs predictions for every code change. Alert if any prediction score changes by > 0.01 (catches model loading bugs, preprocessing changes).
- **ONNX vs TensorFlow parity**: outputs match within 1e-5 tolerance on diverse proteins including very short (10 residues), very long (5000 residues), disconnected contact maps, and highly uneven degree distributions [Source: critical-review].
- **Performance regression [Source: critical-review]**: CI benchmark processes 1K proteins on standardized machine; assert wall time < threshold. Track performance metrics over releases.

### 8.8 Security Testing [Source: security]

| Test Category | Scope | Tools/Approach |
|---------------|-------|----------------|
| Dependency vulnerability scan | All pip dependencies | `pip-audit`, run in CI on every PR and weekly scheduled |
| Container vulnerability scan | Docker images | Trivy or Grype, fail CI if critical/high CVEs |
| SAST | Python source | Bandit for security anti-patterns (shell=True, pickle, hardcoded secrets) |
| Input fuzzing | FASTA parser, CLI args | Malformed FASTA (truncated, binary, null bytes); verify graceful handling |
| Subprocess injection testing | All `subprocess.run()` calls | Verify all use list-form arguments, never `shell=True` with user content |
| File permission testing | Output files, temp dirs | Verify `umask 077` enforced on multi-user systems |
| Model integrity testing | ONNX model loading | Load with 1-byte modified model; verify detection and refusal |

### 8.9 Performance Benchmarking

- **Small**: 1K proteins, laptop config (4 cores, no GPU). Target: < 1 hour.
- **Medium**: 10K proteins, workstation config (16 cores, no GPU). Target: < 2 hours.
- **Large**: 200K proteins, HPC config (16 cores + A100 GPU). Target: < 4 hours.

Track: wall time, peak memory, disk I/O, per-stage timing breakdown.

---

## 9. Resource Requirements and Performance Targets

### 9.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|-------------|
| CPU | 4+ cores (x86_64 or ARM64) |
| RAM | 16 GB recommended (8 GB minimum with `--low-memory` mode) |
| Disk | 10 GB (models + PDB100 + afdb_swissprot_v4) |
| GPU | Not required (CPU ONNX Runtime) |
| Python | 3.11 or 3.12 |
| OS | Linux, macOS (ARM via onnxruntime, not onnxruntime-gpu) |

**Expected performance on 200K proteins:**

| Phase | Time | Memory Peak |
|-------|------|------------|
| Setup (download models + DB) | 15 min | 2 GB |
| MMseqs2 search (SwissProt only) | 20 min | 4 GB |
| Contact map extraction | 1 hr | 2 GB |
| Inference (4 ontologies, batch=4) | 20 hr | 3 GB |
| **Total** | **~22 hr** | **4 GB peak** |

**RAM caveat [Source: critical-review]:** The "8 GB minimum" claim must be validated empirically. During MMseqs2 search, the index alone may consume 4-8 GB depending on the database. Test actual peak memory on an 8 GB machine. If it exceeds 6 GB (leaving 2 GB for OS), raise the documented minimum to 16 GB. The `--low-memory` mode should process smaller batches and use disk-backed data structures for the contact map working set.

**macOS ARM64 [Source: critical-review]:** `onnxruntime-gpu` is Linux x86_64 only. Cython OpenMP (`prange`) requires an OpenMP-capable compiler not included with Apple Clang. Require `brew install libomp` on macOS and document this. If OpenMP fails, fall back to single-threaded Cython execution. Test the entire pipeline on macOS ARM64 as a first-class target.

**Scalability ceiling on laptop [Source: performance]:** Beyond 500K proteins, the 20+ hour inference time becomes impractical. MMseqs2 memory limits preclude using large databases (AFDB Rep). No saliency computation feasible at scale.

### 9.2 Full Configuration (HPC/Workstation)

| Resource | Requirement |
|----------|-------------|
| CPU | 16+ cores (x86_64) |
| RAM | 64 GB recommended |
| Disk | 130 GB (all databases); **SSD strongly recommended** |
| GPU | NVIDIA A100/V100/RTX 3090+, 8GB+ VRAM |
| Python | 3.11 or 3.12 |
| OS | Linux (GPU support requires Linux) |

**Expected performance on 200K proteins:** 1.5-4 hours with full database hierarchy.

**Per-stage breakdown:**

| Step | Time Estimate |
|------|--------------|
| Database building (first run only) | 1-2 hours |
| MMseqs2 search (full DB stack) | 30-60 min |
| PyOpal alignment refinement | 20-40 min |
| Contact map extraction + alignment | 20-40 min |
| ONNX inference (GPU, 4 ontologies) | 10-30 min |
| Output assembly | 5-10 min |

**HDD warning [Source: critical-review]:** Performance targets assume SSD storage. MMseqs2 index loading, FoldComp decompression, and ONNX model loading are I/O-intensive. On HDD, these operations are 5-10x slower. The "1.5-4 hours on HPC" target could become "10-20 hours on HPC with HDD." For HPC, recommend copying databases to local scratch (SSD) before running.

### 9.3 HPC Configuration (Cluster) [Source: performance]

Multiple GPU nodes with shared filesystem and SLURM job scheduler.

| Phase | Time | Notes |
|-------|------|-------|
| MMseqs2 search | 15 min | 64 cores, 256 GB RAM |
| Inference | 10 min | 4 GPUs, data-parallel |
| **Total** | **~30 min** | Array job across nodes |

### 9.4 Network Requirements [Source: critical-review]

First-run setup requires downloading: model weights (~100 MB), PDB100 FASTA (~4 GB), structure databases (3-80 GB per database), and go-basic.obo (~30 MB). On a slow or metered connection, initial setup could take hours and cost real money. **Mitigations:**
- Pipeline is fully offline-capable after initial setup
- Cache all RCSB-fetched structures locally
- Provide checksums for all downloads to detect corruption
- Support download resume for interrupted transfers
- `--offline` flag fails hard if any network call is attempted during prediction

---

## 10. Security Architecture [Source: security]

### 10.1 Threat Model

The pipeline operates in environments ranging from personal laptops to shared HPC clusters processing clinical metagenomics data. Primary threat categories:

1. **Supply chain compromise**: Malicious dependencies, binaries, or model files introduced during build, distribution, or download
2. **Input-driven attacks**: Crafted FASTA files causing injection, denial of service, or data exfiltration
3. **Data confidentiality**: Patient-derived sequences leaking via telemetry, temp files, logs, or network calls
4. **Scientific integrity**: Tampered models/databases producing subtly wrong predictions that mislead biological research
5. **Multi-tenant isolation**: Shared HPC environments where other users can read temp files, GPU memory, or output data

### 10.2 Security Controls (Priority-Ordered)

| Control | Protects Against | Priority |
|---------|-----------------|----------|
| SHA-256 model checksums verified at load time | Model tampering | **P0 — Critical** |
| `subprocess.run()` with list args only (never `shell=True`) | Shell injection | **P0 — Critical** |
| Input length limits (`--max-length 5000` enforced strictly) | DoS via OOM | **P0 — Critical** |
| FASTA header sanitization (regex validation) | Command injection | **P0 — Critical** |
| Replace pickle with JSON for error ID lists | Arbitrary code execution | **P0 — Critical** |
| Dependency hash pinning (`pip-compile --generate-hashes`) | Supply chain attack | **P1 — High** |
| `--offline` mode (fail on any socket call during prediction) | Data exfiltration | **P1 — High** |
| Restrictive temp dir permissions (`os.makedirs(tmpdir, mode=0o700)`) | Multi-tenant data leak | **P1 — High** |
| Container non-root user (`USER 1000`) | Container escape | **P1 — High** |
| Database checksum verification (`--verify-db`) | Database tampering | **P2 — Medium** |
| Bundled binary checksum verification at first invocation | Binary supply chain | **P2 — Medium** |
| `run_metadata.json` in every output | Accountability/reproducibility | **P2 — Medium** |
| Sigstore package signing (trusted publishers) | PyPI compromise | **P2 — Medium** |
| Container image signing with cosign + digest pinning | Registry compromise | **P3 — Low** |
| GPU memory clearing after inference sessions | Side-channel leakage | **P3 — Low** |

### 10.3 Compliance Considerations

| Regulation | Relevance | Key Requirement |
|-----------|-----------|-----------------|
| **HIPAA** | Clinical metagenomics from patient samples | Sequences are PHI. No data leaves local environment. Audit logging via `run_metadata.json`. Encrypted storage for output. |
| **GDPR** | European clinical cohorts | Right to erasure. No telemetry. Document data retention policy. |
| **FDA 21 CFR Part 11** | If predictions inform clinical decisions | Electronic records must be attributable and reproducible. `run_metadata.json` with model versions and checksums provides this. |
| **Institutional biosafety** | Novel pathogen sequences | Some sequences may be export-controlled. `--offline` mode addresses this. |

### 10.4 Confidentiality of Query Sequences

Clinical metagenomics data may contain sequences subject to data governance. The pipeline operates entirely offline after database setup — no query sequences are sent to external services. Document this clearly. The `--offline` mode validates this by failing hard on any network call. Never log protein sequence content in production mode. Sanitize file paths in logs to show only basenames when `--debug` is not set. Never log environment variables.

### 10.5 Incident Response

If a security vulnerability is discovered:
1. Publish security advisory via GitHub Security Advisories (GHSA)
2. Release patched version within 72 hours for critical vulnerabilities
3. Notify users via PyPI release notes
4. `run_metadata.json` allows users to determine if they used an affected version

---

## 11. Implementation Sequencing

### Phase 1: Core Types and Foundations (Weeks 1-2)

**Dependencies: None**

1. **Define all interface types** (Week 1)
   - `ProteinFeatures`, `AlignmentResult`, `CAlphaCoordinates`, `DistanceMap`, `ContactMap`, `DatabaseSpec`, `SearchResult`, `SearchHit`, `Prediction` dataclasses
   - Pure Python, zero dependencies, exhaustively tested
   - This is the module contract — get it right before writing implementations

2. **ONNX model conversion and validation** (Week 1)
   - Use pre-converted ONNX models from mDeepFRI if available
   - If converting: handle MultiGraphConv, GraphConv, FuncPredictor, SumPooling custom layers
   - Validate output parity (tolerance 1e-5) for all 4 modes (MF, BP, CC, EC) and both branches (GCN, CNN)
   - Test edge cases: very short, very long, disconnected contact maps
   - **Security**: Generate and hardcode SHA-256 checksums for all model files

3. **Cython acceleration modules** (Week 2)
   - `_cython_onehot.pyx`: seq2onehot with char_map[256] lookup table
   - `_cython_utils.pyx`: pairwise_sqeuclidean and align_contact_map with bounds checking
   - Pure-Python fallbacks for both (`_python_onehot.py`, `_python_utils.py`)
   - Build system with setuptools + Cython + archspec

4. **Contact map types and structure loading** (Week 2)
   - `CAlphaCoordinates`, `DistanceMap`, `ContactMap` classes with validation
   - Structure loading via biotite (not BioPython)
   - Non-standard amino acid substitution table (193 entries)
   - C-alpha coordinate sanity validation

5. **Security baseline** (Week 2)
   - Add Bandit to CI
   - Replace pickle with JSON for error IDs
   - FASTA header sanitization implementation
   - Model checksum verification at load time

### Phase 2: Search & Alignment Modules (Weeks 3-5)

**Dependencies: Phase 1 types**

6. **MMseqs2 integration** (Week 3-4)
   - `query_file.py`: FASTA loading, selenoprotein removal, length filtering, header sanitization
   - `mmseqs_bindings.py`: createdb, createindex, search, convertalis (list-form subprocess only)
   - `homolog_searcher.py`: orchestration with result filtering, returns new QueryFile (no mutation)
   - Mock-based unit tests for all subprocess calls

7. **FoldComp database management** (Week 4)
   - `database/manager.py` with idempotent checks
   - `database/types.py` with DatabaseSpec and DatabaseProfile enum
   - ESM header correction, suffix sniffing, PDB100 auto-download
   - Download checksum verification; `--verify-db` flag; permission warnings for group/world-writable databases

8. **PyOpal alignment** (Week 4-5)
   - `alignment/engine.py`: VTML80 scoring, two-pass alignment, parallel processing
   - `alignment/result.py`: AlignmentResult with format validation on construction
   - Thread-safe parallel alignment via multiprocessing.Pool

9. **Integration test suite** (Week 5)
   - End-to-end: FASTA → search → align → contact map → predict
   - Test with 100 UHGP proteins
   - All failure recovery paths
   - Input fuzzing tests for FASTA parser

### Phase 3: Pipeline Orchestration & CLI (Weeks 5-7)

**Dependencies: Phase 1 + Phase 2**

10. **Pipeline orchestrator** (Week 5-6)
    - Thin wiring layer connecting all modules
    - Shrinking query logic (pipeline owns this, not search module)
    - Length-sorted batching with dynamic batch sizing
    - Model memory management (load/delete per mode)
    - Checkpoint/resume capability
    - Auto-configuration via `config.py`
    - High-level API: `Pipeline.run()` one-call interface

11. **CLI implementation** (Week 6-7)
    - Click-based: `predict-function`, `get-models`, `search-databases`, `download-database`, `estimate`, `verify-databases`, `test`
    - All parameter defaults, validation, and auto-configuration
    - Progress bars (tqdm) with ETA
    - `--resume`, `--offline`, `--debug` flags
    - Path traversal validation on `-o` and `--tmpdir`
    - Logging configuration (sanitized: no sequence content in production)

12. **Packaging** (Week 7)
    - pyproject.toml with all dependencies
    - Platform-specific extras (gpu/saliency/dev)
    - Pre-compiled wheels via cibuildwheel (linux-x86_64, macos-arm64)
    - Docker/Singularity containers (non-root, multi-stage, Trivy-scanned)
    - `pip-compile --generate-hashes` for lockfile
    - Bioconda recipe as alternative distribution channel
    - Bundled binary checksum verification

### Phase 4: Interpretability & Workflow Integration (Weeks 7-9)

**Dependencies: Phase 3**

13. **GradCAM saliency** (Week 7-8)
    - Lazy PyTorch import for gradient computation
    - Per-residue importance scores; JSON output
    - Separate CLI command: `mdeepfri compute-saliency`
    - Only compute for high-confidence predictions (score ≥ 0.5)
    - Sanitize user strings in HTML visualization output

14. **Multi-layer interpretability** (Week 8)
    - Domain evidence layer (Pfam/InterPro cross-reference)
    - Homolog evidence reporting
    - Composite confidence stratification (HIGH/MEDIUM/LOW/REVIEW)
    - GO-term propagation via obonet (true-path rule, auto-download go-basic.obo with checksum)

15. **Workflow integration** (Week 8-9)
    - Nextflow module with database staging documentation
    - Snakemake rule template
    - WDL task definition
    - Annotation merge utility
    - Programmatic Python API (`Pipeline.run()`)
    - Container image digest pinning in workflow examples

16. **Validation suite** (Week 9)
    - CAFA benchmark evaluation
    - Cross-method concordance on Swiss-Prot annotated subset
    - Score calibration verification
    - Negative controls (shuffled sequences, random contact maps)
    - Performance benchmarking on all hardware tiers

### Phase 5: Production Hardening (Weeks 9-10)

**Dependencies: Phase 4**

17. **Error handling hardening**
    - All edge cases from Section 1.5
    - Disk space pre-checks
    - Network timeout handling for RCSB fetches
    - Offline mode verification
    - `--low-memory` mode implementation

18. **Security hardening**
    - Full `pip-audit` pass with zero known vulnerabilities
    - Bandit scan with zero high-severity findings
    - Container scan with zero critical CVEs
    - Input fuzzing suite passing
    - SECURITY.md with vulnerability disclosure policy

19. **Documentation**
    - User guide for biologists (quick start, common use cases, resource estimation)
    - Developer guide for bioinformaticians (API reference, extension points)
    - Troubleshooting guide (common PDB failures, FoldComp issues, memory errors)
    - Database management guide (download, update, version tracking)
    - Security guide for clinical deployments (HIPAA/GDPR considerations)

20. **Final validation on UHGP 200K**
    - Full run on target dataset
    - Performance measurement vs. targets
    - Quality assessment vs. published Maranga et al. results
    - Resource usage profiling (peak memory, disk I/O, per-stage timing)
    - Verify `run_metadata.json` captures complete provenance

---

## 12. Critical Risks and Mitigations

| # | Risk | Severity | Likelihood | Mitigation |
|---|------|----------|-----------|------------|
| 1 | Contact map transfer quality degrades below 70% identity | High | Medium | Empirical calibration curve; adjustable threshold |
| 2 | UHGP GCN coverage lower than 80% estimate | Medium | High | Pilot search on 10K subset; CNN fallback always available |
| 3 | FoldComp backward compatibility break | High | Low | Version pinning; StructureProvider abstraction |
| 4 | ONNX conversion silently produces incorrect results | Critical | Low | Exhaustive parity testing including edge cases |
| 5 | 8 GB RAM insufficient for pipeline | Medium | High | Memory profiling; --low-memory mode; raise documented minimum to 16 GB |
| 6 | Cython compilation fails on user systems | Medium | Medium | Pre-compiled wheels; pure-Python fallback |
| 7 | PLM-based methods make GCN+contact map approach obsolete | High | Medium-Long | Modular prediction backend; support sequence-only mode |
| 8 | GradCAM saliency maps not biologically meaningful | Medium | Medium | Frame as exploratory; validate against known sites; document limitations |
| 9 | Biologists unable to manage database downloads | High | High | `download-database` command; `--preset minimal` |
| 10 | Performance targets not met on real hardware | Medium | Medium | CI benchmarks; checkpoint/resume for long runs |
| 11 | Supply chain compromise of dependencies or binaries | High | Low-Medium | Hash pinning; Sigstore signing; `pip-audit` in CI |
| 12 | Thread oversubscription from mixed multiprocessing+OpenMP | Medium | High | Mutually exclusive parallelism; explicit OMP_NUM_THREADS |
| 13 | Patient sequence confidentiality on shared HPC | High | Medium | `--offline` mode; restrictive permissions; no telemetry |
| 14 | No gold standard for metagenomics function prediction validation | High | Certain | Swiss-Prot subset validation; transparent about limitations |
| 15 | Training data bias (eukaryotic-centric model on microbial proteins) | Medium | High | Document limitation; recommend DeepGOMeta as complementary tool |

---

## 13. Scope Limitations

This plan explicitly does NOT address:

1. **Model retraining**: Uses existing pre-trained weights only. Retraining with ESM-2 embeddings, new GO term vocabularies, or additional training data is a separate 3-6 month project.
2. **De novo structure prediction**: AlphaFold/ESMFold at scale is out of scope. The plan relies on existing structure databases.
3. **Real-time prediction**: Batch-oriented pipeline. Web service or API for single-protein prediction is not included.
4. **Multi-organism comparison**: Annotates a single protein catalog. Comparative functional genomics across catalogs requires additional tooling.
5. **Probability calibration**: Score thresholds are inherited from prior work. Proper calibration (Platt scaling, isotonic regression) is desirable but not included.
6. **Training data bias [Source: critical-review]**: DeepFRI was trained primarily on eukaryotic proteins from PDB and SWISS-MODEL. Its predictions on novel microbial proteins may systematically underperform. DeepGOMeta (2024) specifically addresses this by training on microbial data, and should be considered as a complementary tool.

---

## Appendix A: Dimensional Analysis and Source Attribution

### Dimension Winners

| Dimension | Weight | Winner | Justification |
|-----------|--------|--------|---------------|
| Architecture & Scalability | 3 | maintainability + performance | Maintainability's module decomposition + performance's batch optimization |
| Usability & Biologist Experience | 3 | performance + critical-review | Auto-config + download-database + estimate commands |
| ML Pipeline Optimization | 2 | performance | Quantization, dynamic batching, empirical throughput, pipeline parallelism |
| Integration & Extensibility | 1 | maintainability + performance | Clean API + GFF3/merge/plugin |
| Testing & Validation | 1 | maintainability + security + critical-review | Test pyramid + security testing + negative controls |

### Disagreement Classifications

| Topic | Plans | Classification | Resolution |
|-------|-------|---------------|------------|
| Identity threshold (50% vs 30%) | critical-review vs performance | GENUINE TRADE-OFF | Used 50% with critical-review's justification; 30% lacks evidence for contact map transfer |
| ESM-2 as Tier 2 | performance vs others | GENUINE TRADE-OFF | Excluded from core; documented as extension point with benchmarking prerequisite |
| Package structure depth | maintainability vs others | COMPLEMENTARY | Used maintainability's deep decomposition with performance's config.py |
| Security controls | security vs others | COMPLEMENTARY | Integrated security throughout |
| Pickle vs JSON for error IDs | security vs others | ARBITRARY DIVERGENCE | JSON (security's approach) — strictly better |
| Container USER directive | security vs critical-review | ARBITRARY DIVERGENCE | USER 1000 (security's approach) — strictly better |

### Unique Insights by Source

**From critical-review (included):**
- Devil's advocate critiques as risk assessments throughout
- GPU-not-being-bottleneck insight (Section 3.7)
- Motif matching difficulty (Section 5.3)
- Training data bias (Section 13)
- Negative controls (Section 8.4)
- Performance regression testing (Section 8.7)
- Database overlap concern (Section 2.2)
- Newer PLM methods rendering approach obsolete (Section 7.4)

**From maintainability (included):**
- Module decomposition rationale (Section 4.3)
- Interface contracts with immutability invariants (Section 4.4)
- Testing pyramid and testability-enabling design (Sections 8.1, 8.5)
- Tightly coupled components analysis (Section 7.6)
- Unclear boundaries resolution (Section 7.8)
- Pipeline as thin orchestrator (Section 6.6)

**From performance (included):**
- Auto-configuration (Section 4.5)
- Dynamic batch sizing with empirical throughput (Section 3.2.2)
- Pipeline parallelism architecture (Section 3.5)
- FP16/INT8 quantization (Section 3.3)
- GFF3 output and annotation merge utility (Sections 6.2, 6.3)
- Model registry (Section 7.5)
- Missing benchmarks checklist (Section 3.7)
- Golden test set with score-change alerting (Section 8.7)
- HPC cluster configuration (Section 9.3)

**From security (included):**
- Complete threat model (Section 10.1)
- Priority-ordered security controls (Section 10.2)
- HIPAA/GDPR/FDA compliance (Section 10.3)
- `--offline` mode and query confidentiality (Section 10.4)
- Incident response procedure (Section 10.5)
- Security testing suite (Section 8.8)
- `run_metadata.json` for auditability (Section 4.7)
- Container security (non-root, digest pinning, Trivy)
- Pickle-to-JSON migration

**Excluded insights with rationale:**
- Performance's 30% identity threshold: lacks evidence for contact map transfer quality at that divergence
- Critical-review's cloud-hosted search service: out of scope (infrastructure project)
- Critical-review's probability calibration: acknowledged but out of scope (Section 13)
