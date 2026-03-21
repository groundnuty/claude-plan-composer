# Merged Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

### Executive Summary

This plan transforms the DeepFRI protein function prediction tool into a production-grade metagenomics annotation system capable of processing 200K+ proteins from the UHGP catalog. The architecture follows the proven Metagenomic-DeepFRI (mDeepFRI) approach — hierarchical homolog search via MMseqs2, FoldComp-compressed structure databases, contact map transfer via PyOpal alignment, and ONNX-optimized inference — while adding critical improvements in performance engineering, security hardening, interpretability, maintainability, and workflow integration.

The design targets two primary personas: (1) biologists on laptops who need simple, reliable annotation of metagenomic protein sets; and (2) bioinformaticians on HPC clusters processing large-scale catalogs. Every architectural decision considers both deployment targets, with quantified performance targets for each.

**Key design principles:**
- Every architecture decision considers both laptop (no GPU) and HPC (multi-GPU) targets
- Structure prediction alternatives address the metagenomics scale constraint (200K+ proteins)
- CLI design is simple enough for biologists without ML expertise
- Interpretability provides biological explanations, not just scores
- Performance targets are quantified (time, memory, throughput)
- Every recommendation includes rationale
- The plan is executable by an autonomous agent with no ambiguity

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 The Core Problem

The DeepFRI GCN model (`DeepFRI.py`, lines 70-104) takes two inputs: `input_cmap` (NxN adjacency matrix where A[i,j]=1 if Cα-Cα distance < 6Å) and `input_seq` (Nx26 one-hot encoded sequence). The original `Predictor._load_cmap()` only accepts `.pdb`, `.pdb.gz`, or `.npz` files for individual proteins. For 200K UHGP proteins — mostly novel microbial proteins from uncultured organisms — the vast majority (>95%) lack experimental structures.

### 1.2 Solution: Hierarchical Structural Homolog Search + Contact Map Transfer

Instead of computing structures de novo, transfer contact maps from structurally characterized homologs. This is the strategy validated by Maranga et al. (2023, mSystems), achieving 99% annotation coverage on 1.9M gut microbiome genes.

**Pipeline stages:**

```
Input FASTA (200K proteins)
    |
    v
[1] Load & Filter (SequenceLoader)
    - Parse via pysam.FastxFile
    - Validate FASTA headers (reject non-conforming: ^>[A-Za-z0-9_|.\- ]+$)
    - Remove selenoproteins (U residues; PyOpal alphabet incompatibility)
    - Filter by length (default: 30-5000 aa; reject >5000 with clear error)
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
    |
    v
[5] Contact Map Alignment (ContactMapBuilder)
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
    |
    v
[7] Output Assembly (ResultAssembler)
    - results.tsv with GO terms, scores, alignment metadata
    - alignment_summary.tsv
    - run_metadata.json (model versions, checksums, timing, provenance)
    - Optional: prediction_matrix_*.tsv (skip with --skip-matrix to save ~200MB)
    - Optional: GO-term propagation via true-path rule (obonet)
```

**Rationale for homolog search over de novo structure prediction:** Running AlphaFold2/ColabFold on 200K proteins requires ~2000 GPU-hours (~35 sec/protein on A100). ESMFold is faster (~3 sec/protein) but still requires 600 GPU-hours. Neither is practical for routine metagenomics annotation where the pipeline may run repeatedly on new samples. The homolog search approach leverages ~200M+ pre-computed structures in public databases, requiring only sequence search (minutes to hours) rather than structure prediction.

### 1.3 Database Selection Strategy for UHGP

| Priority | Database | Expected Coverage | Rationale |
|----------|----------|-------------------|-----------|
| 1 | PDB100 | ~5% | Highest evidence (experimental structures) |
| 2 | afdb_swissprot_v4 | ~15% | AlphaFold predictions for curated UniProt entries |
| 3 | afdb_rep_v4 | ~40% | AlphaFold representative set, broader coverage |
| 4 | esmatlas_v2023_02 | ~20% | ESMFold predictions, catches remaining distant homologs |
| Fallback | CNN (sequence-only) | ~20% | Remaining proteins without structural homologs |

**Expected total GCN coverage: ~80%. Expected total annotation coverage: ~99%** (based on Maranga et al. 2023 results on similar gut microbiome data).

**Important caveat [Source: critical-review]:** These coverage estimates are optimistic for UHGP specifically. Maranga et al. achieved 99% annotation coverage on 1.9M genes, but this includes CNN fallback. The actual GCN coverage depends on UHGP organism representation in structure databases. UHGP contains many proteins from uncultured organisms not in AFDB or SwissProt. **Mitigation:** Run the MMseqs2 search on a 10K UHGP subset first to empirically measure hit rates before committing to full database downloads. This pilot takes <30 minutes and validates the coverage assumptions.

### 1.4 Identity Threshold Justification

The 50% identity threshold comes from Gligorijevic et al. (2021, Fig. 2a): the GCN outperforms CNN even at low TM-scores (0.4-0.6), but the alignment must be reliable enough for contact map transfer. Below 50% identity, PyOpal alignment quality degrades and transferred contact maps introduce more noise than signal. The 90% coverage threshold ensures near-complete structural coverage, preventing partial contact maps that mislead the GCN.

**Critical caveat [Source: critical-review]:** The 50% identity threshold is empirically convenient but scientifically fragile. Contact map transfer quality degrades non-linearly with sequence divergence. The paper's validation used computationally predicted structures (Rosetta), not transferred contact maps with alignment artifacts — these are different error distributions. **Mitigation:** Empirically measure prediction accuracy as a function of template identity on a set of proteins with known structures. If the curve shows a sharp drop below 70%, raise the threshold and accept more CNN fallback. Publish the calibration curve as part of validation.

### 1.5 Handling Edge Cases

| Edge Case | Handling Strategy |
|-----------|-------------------|
| Selenoproteins (U residues) | Remove entirely; log IDs. PyOpal alphabet does not support U. |
| Non-standard amino acids in PDB | Substitute via 193-entry mapping table (e.g., MSE→MET, HYP→PRO, CSO→CYS). |
| PDB formatting failures (~10%) | Catch IndexError during contact map alignment; fall through to next DB or CNN. |
| FoldComp broken structures (highquality_clust30) | Pre-filter using JSON error ID list (not pickle — see §10 security). |
| ESM database header inconsistency | Correct headers via sed (e.g., `>ESMFOLD V0 PREDICTION FOR proteinid`). |
| FoldComp .pdb suffix variation | Probe database with `foldcomp_sniff_suffix` to detect format. |
| UniProt pipe-delimited headers | Parse `sp\|P12345\|PROT_HUMAN` format, use accession as sequence ID. |
| Gzip vs bgzip compression | Auto-detect and re-encode with `tabix_compress` for pysam compatibility. |
| Malicious FASTA headers [Source: security] | Validate against regex; reject shell metacharacters before subprocess calls. |
| Oversized sequences (>5000 residues) [Source: security] | Reject with clear error message rather than silently truncating. |

### 1.6 Future Considerations: PLM-Based Alternatives

**Important context [Source: critical-review]:** Newer PLM-based methods (DeepGOMeta 2024, DPFunc 2024, ESM C 2025) use protein language model embeddings rather than GCN+contact maps. If comparable or better results become available without structure databases, the multi-hundred-GB database download becomes a liability. **Mitigation:** Design the architecture to support swappable prediction backends (see §7). The CLI should support `--mode structure` (current pipeline) vs `--mode sequence-only` (skip search/align/structure steps entirely). This future-proofs the system without adding current complexity. **Tradeoff of deferring ESM-2 Tier 2:** Without the ESM-2 predicted contact map tier (see §1.7), approximately 20% of proteins fall directly to CNN mode, which provides 5-15% lower AUPR than GCN mode depending on ontology. This is an accepted accuracy tradeoff until Tier 2 is empirically validated.

### 1.7 Deferred: ESM-2 Predicted Contact Maps (Tier 2) [Source: performance]

For the ~20% of proteins that fall between homolog search coverage and CNN fallback, ESM-2 (esm2_t33_650M_UR50D, 650M parameters) can generate attention-derived contact maps from sequence alone, extracted via logistic regression (built into the ESM library). This creates a middle tier:

- **Tier 1**: Homolog-based contact map transfer (~80% of proteins) — implemented in Phase 1
- **Tier 2**: ESM-2 predicted contact maps (~15-20%) — deferred, requires validation
- **Tier 3**: Sequence-only CNN mode (remaining ~10-20%) — implemented in Phase 1

**Quality gate for Tier 2 adoption:** Only use ESM-2 contact maps where predicted lDDT > 0.7. Before implementation, benchmark ESM-2 contact map quality on 1000 proteins with known structures to measure GCN accuracy with ESM-2 maps vs. transferred homolog maps vs. CNN baseline.

**Resource cost:** ESM-2 inference adds ~5 seconds/protein on GPU, ~30 seconds on CPU. For 30K-40K Tier 2 proteins: ~50 GPU-hours or impractical on laptops. **Decision: defer to Phase 6**, gated on empirical quality benchmarks. Without Tier 2, these proteins use weaker CNN predictions — a known accuracy tradeoff documented in the missing benchmarks checklist (§8.6).

**Implementation when ready:** Add `prediction/esm2_contact_maps.py` as a lazy-imported optional module (requires `transformers` and `torch`). Fits cleanly into the modular architecture as a new `ContactMapProvider` alongside the homolog-based approach.

---

## 2. Database Storage and Management

### 2.1 Database Storage Strategy

| Database | Raw Size | FoldComp Compressed | Disk Required |
|----------|----------|---------------------|---------------|
| PDB100 | ~80 GB | ~4 GB (FASTA only) | ~5 GB |
| afdb_swissprot_v4 | ~50 GB | ~3 GB | ~4 GB |
| afdb_rep_v4 | ~500 GB | ~30 GB | ~40 GB |
| esmatlas_v2023_02 | ~1 TB | ~60 GB | ~80 GB |

**Deployment tiers:**
- **Minimal setup**: PDB100 + afdb_swissprot_v4 (~9 GB). Covers ~20% with GCN, rest with CNN. Suitable for biologist laptops.
- **Standard setup**: Add afdb_rep_v4 (~49 GB). Covers ~60% with GCN. Suitable for workstations.
- **Full setup**: Add esmatlas_v2023_02 (~129 GB). Covers ~80% with GCN. Suitable for HPC.

FoldComp achieves ~20x compression (0.08Å reconstruction error), making local storage feasible. The `build_database` function handles extraction, MMseqs2 DB creation, and indexing with idempotent checks.

### 2.2 Automated Database Download

**[Source: critical-review]** The biologist workflow requires automated database management:

```bash
mdeepfri download-database --name afdb_swissprot_v4 --output ./databases
mdeepfri download-database --name full --output ./databases  # Downloads all
```

This handles download, extraction, indexing, and checksum verification automatically with progress bars and estimated download times. Include a `--minimal` preset for the smallest useful configuration.

### 2.3 Database Integrity [Source: security]

| Concern | Mitigation |
|---------|------------|
| Download corruption | Enforce TLS; verify SHA-256 checksums against published values |
| Tampering on shared storage | Document `chmod 555` for database files; warn if group/world-writable |
| PDB100 auto-download trust | Pin ColabFold download URL; verify archive checksums; allow `--pdb-dir` override |
| Confidentiality of query sequences | Pipeline operates entirely offline after setup; `--offline` mode fails hard on any network call |

### 2.4 Pre-Built Database Indexes

For recurring use, pre-build MMseqs2 indexes:
```bash
mdeepfri search-databases -i dummy.fasta -o /tmp/init -d /path/to/afdb_rep_v4 -t 8
```
First-run overhead is significant (hours for large databases), but subsequent runs reuse indexes.

**Marginal coverage consideration [Source: critical-review]:** The hierarchical search order assumes databases provide non-overlapping coverage, but they overlap substantially. A protein found in afdb_swissprot_v4 is likely also in afdb_rep_v4. The shrinking query mechanism avoids redundant searches, but the user still downloads both. For UHGP specifically, empirically test whether afdb_rep_v4 adds enough over afdb_swissprot_v4 to justify the extra 36 GB of disk.

---

## 3. Inference Optimization for Processing 200K+ Proteins

### 3.1 TensorFlow to ONNX Conversion

The original DeepFRI uses TensorFlow 2.x with custom layers: `MultiGraphConv`, `GraphConv`, `FuncPredictor`, `SumPooling`. The `MultiGraphConv` layer performs 3-way normalized adjacency multiplication — non-trivial to convert.

**Recommended approach [Source: critical-review]:** Use pre-converted ONNX models from mDeepFRI rather than reconverting from scratch. The mDeepFRI team has already validated the conversion. If conversion is needed:

1. Load TensorFlow model with custom objects: `tf.keras.models.load_model(path, custom_objects={...})`
2. Convert via `tf2onnx.convert.from_keras(model)`.
3. Validate outputs match within 1e-5 tolerance on diverse test proteins (very short: 10 residues, very long: 5000 residues, disconnected contact maps, all-zero contact maps).
4. Optimize with ONNX Runtime graph optimizations (constant folding, operator fusion).

**Expected speedup: 2-12x** over TensorFlow inference.

**ONNX Runtime configuration:**
```python
session_options = ort.SessionOptions()
session_options.intra_op_num_threads = threads
session_options.inter_op_num_threads = threads
providers = ['CUDAExecutionProvider', 'CPUExecutionProvider']  # Auto-fallback
session = ort.InferenceSession(model_path, session_options, providers=providers)
```

GPU requires 2GB VRAM per model instance. CUDAExecutionProvider with `cudnn_conv_algo_search: "DEFAULT"`.

**Model integrity [Source: security]:** Verify ONNX model files with SHA-256 checksums at load time against hardcoded expected values. Log model hash in output metadata. Sign model releases with Sigstore cosign.

### 3.2 Batch Processing Optimizations

**3.2.1 Length-Sorted Batching [Source: performance]**

Sort proteins by sequence length and group into bins before prediction:
- Bins: 0-200, 200-500, 500-1000, 1000+ residues
- Within each bin, pad to maximum length in batch
- This avoids wasting compute on padding short sequences to match long ones

**Optimal batch sizes [Source: performance]:**

| Hardware | Batch Size | Proteins/sec (GCN) | Proteins/sec (CNN) |
|----------|-----------|-------------------|-------------------|
| GPU (RTX 3090, 24GB) | 64 | ~120 | ~300 |
| GPU (T4, 16GB) | 32 | ~60 | ~150 |
| CPU (16 cores, AVX2) | 8 | ~8 | ~25 |
| CPU (4 cores, laptop) | 4 | ~3 | ~10 |

**Rationale:** The current mDeepFRI processes proteins one at a time through ONNX. For GPU utilization, batching multiple proteins of similar length dramatically improves throughput. Per-protein inference means GPU occupancy is near-zero most of the time.

**3.2.2 Shrinking Query Mechanism**

After each database search, remove matched sequences from the query set:
```python
if 'pdb100' not in db.name:
    remaining_query = query_file.without(all_hits)  # Returns NEW QueryFile
```

**Critical design rule [Source: maintainability]:** The shrinking query mechanism must return a NEW QueryFile, never mutate the original. The current mDeepFRI code mutates `QueryFile` in place, which is a bug source — calling `predict_protein_function` after `hierarchical_database_search` with the same query gives wrong results because sequences have been removed.

For 200K proteins: if PDB100 covers 5% (10K) and afdb_swissprot covers 15% (28.5K), the afdb_rep_v4 search operates on 171.5K proteins instead of 200K. PDB100 is exempted because its structures have ~10% contact map failure rate.

**3.2.3 Model Memory Management**

Load one model at a time, delete after use:
```python
gcn = FunctionPredictor(gcn_path, threads=threads)
# ... run predictions ...
del gcn  # Explicitly free memory
```
This prevents OOM on laptops when processing 4 ontology modes (MF, BP, CC, EC) sequentially.

**3.2.4 Prediction Matrix Optimization**

For 200K proteins with ~500 GO terms per mode, prediction matrices are ~400MB per mode. Use `--skip-matrix` flag with in-memory StringIO buffers.

### 3.2.5 Memory Budget Analysis [Source: performance]

**Per-component memory breakdown for 200K proteins:**

| Component | Memory | Notes |
|-----------|--------|-------|
| Contact map matrices | 4 MB per 1000-residue protein | Batch of 64 = 256 MB |
| ONNX model | ~200 MB per ontology model | 4 models × 200 MB = 800 MB total, load one at a time |
| MMseqs2 index | 4-50 GB depending on database | Largest memory consumer |
| Output accumulation | ~40M score entries | Stream to disk every 1000 proteins |

**Memory-constrained strategy for laptops (8-16 GB RAM):**
- Process one ontology at a time (200 MB model footprint)
- Use memory-mapped contact maps (`numpy.memmap`) for intermediate storage
- Limit MMseqs2 to SwissProt database only (4 GB index)
- Stream results to disk every 1000 proteins to avoid output accumulation
- If OOM detected (exit code 137): automatically halve batch size and retry

### 3.3 Auto-Configuration [Source: performance]

```python
# config.py auto-detection logic
def auto_configure():
    gpu = onnxruntime.get_available_providers()  # Detect GPU
    ram = psutil.virtual_memory().total           # Detect RAM
    cores = os.cpu_count()                        # Detect CPU cores

    batch_size = 64 if 'CUDAExecutionProvider' in gpu else (8 if ram >= 16e9 else 4)
    db_scope = 'full' if ram >= 32e9 else 'swissprot'
    threads = min(cores, 16)

    # All auto-detected settings overridable via CLI flags
    return Config(batch_size=batch_size, db_scope=db_scope, threads=threads)
```

**Rationale:** Biologists should not need to understand batch sizes or thread counts. The system auto-detects hardware and configures optimally, with all settings overridable.

### 3.4 Parallelism Strategy

| Component | Parallelism Mechanism | Scaling |
|-----------|----------------------|---------|
| MMseqs2 search | `--threads` parameter (native) | Near-linear to 16 cores |
| PyOpal alignment | `multiprocessing.Pool` | Linear to core count |
| Contact map alignment | `multiprocessing.Pool` + Cython `prange` (OpenMP) | Linear to core count |
| PDB structure fetching | `multiprocessing.Pool` (network I/O bound) | Limited by RCSB rate limits |
| ONNX inference | `intra_op_num_threads` + `inter_op_num_threads` | Diminishing returns above 4-8 threads |

**Thread contention warning [Source: critical-review + performance]:** MMseqs2 and ONNX Runtime both use OpenMP. Mixing `multiprocessing.Pool` with OpenMP `prange` can cause N*M thread oversubscription (M workers × N threads each). **Mitigation:** Set `OMP_NUM_THREADS` explicitly per worker. For 16-core system: MMseqs2 gets 12 threads, ONNX gets 4. Either use multiprocessing OR OpenMP per component, not both simultaneously.

**Pipeline parallelism [Source: performance]:** While batch N runs inference, batch N+1 prepares contact maps. Use Python `multiprocessing` for CPU workers and a single GPU worker for inference (GPU context switching is expensive).

### 3.5 Quantization (Optional, Phase 5) [Source: performance]

- **FP16 for GPU**: Halves memory, ~1.5x speedup with <1% accuracy loss on classification tasks
- **INT8 for CPU**: Requires calibration dataset of ~1000 proteins; measure Fmax degradation first
- **Gate:** If >2% Fmax drop from quantization, keep FP32

**Note [Source: critical-review]:** Pre-converted ONNX models are compatible with post-training quantization (applied to the ONNX graph). This does not require re-conversion from TensorFlow.

### 3.6 Checkpointing and Fault Tolerance

At 200K proteins, a crash at 90% completion wastes hours:

- Write progress checkpoint every 5000 proteins to `{output_dir}/.checkpoint.json`
- Checkpoint contains: last processed protein index, completed database searches, partial results file offsets
- On restart, `--resume` flag reads checkpoint and skips completed work
- Intermediate results written as append-only TSV (crash-safe with `fsync`)

**Failure modes and handling:**

| Failure | Detection | Recovery |
|---------|-----------|----------|
| OOM during inference | Process exit code 137 | Halve batch size, retry |
| Corrupt PDB from FoldComp | Exception in contact map extraction | Log warning, fall back to CNN mode |
| Non-standard amino acids | Unknown residue in one-hot encoding | Map to 'X' (unknown), zero vector |
| MMseqs2 timeout | Wall-clock limit per query batch | Skip to next batch, mark as unmatched |

---

## 4. CLI and Packaging Design

### 4.1 Package Structure [Source: maintainability]

The architecture uses a modular decomposition with explicit interface contracts between modules. Each module boundary is a testing seam.

```
mdeepfri/
  __init__.py
  cli.py                      # Click-based CLI — thin dispatch layer only
  pipeline.py                 # Orchestration: wires components, no business logic
  #
  # --- Domain modules (each independently testable) ---
  #
  search/
    __init__.py
    homolog_searcher.py       # MMseqs2 search orchestration
    mmseqs_bindings.py        # Low-level MMseqs2 subprocess calls (list-form args, never shell=True)
    query_file.py             # FASTA loading, selenoprotein removal, header sanitization, filtering
  alignment/
    __init__.py
    engine.py                 # PyOpal alignment orchestration
    result.py                 # AlignmentResult dataclass
  structure/
    __init__.py
    provider.py               # Unified interface: PDB fetch vs FoldComp extract
    pdb_fetcher.py            # RCSB structure download (cached locally)
    foldcomp_extractor.py     # FoldComp decompression + header correction
    amino_acid_mapping.py     # 193-entry non-standard AA substitution table
  contact_map/
    __init__.py
    builder.py                # Contact map computation and alignment transfer
    types.py                  # CAlphaCoordinates, DistanceMap, ContactMap classes
    _cython_utils.pyx         # Cython: pairwise_sqeuclidean, align_contact_map
  prediction/
    __init__.py
    predictor.py              # ONNX inference with dual GCN/CNN branch
    _cython_onehot.pyx        # Cython: seq2onehot with char_map[256]
    batch_config.py           # Length-binned batch sizing, auto-configuration
  output/
    __init__.py
    assembler.py              # results.tsv, alignment_summary.tsv, run_metadata.json
    go_propagation.py         # GO-term true-path rule via obonet
    scoring.py                # Confidence tier mapping (raw scores -> HIGH/MEDIUM/LOW)
  database/
    __init__.py
    manager.py                # Database creation, indexing, download, checksum verification
    types.py                  # DatabaseSpec dataclass
  interpretability/
    __init__.py
    gradcam.py                # GradCAM saliency computation (lazy PyTorch import)
    domain_evidence.py        # Pfam/InterPro cross-referencing
    explanation.py            # Verification package assembly
  utils/
    __init__.py
    shell.py                  # Subprocess execution (list-form args only)
    fasta_io.py               # FASTA reading/writing utilities
    model_download.py         # Model weight download + checksum verification
  assets/
    error_ids.json            # JSON (not pickle) for security
    model_checksums.json      # SHA-256 hashes for all model files
pyproject.toml
```

### 4.2 Maintainability Rationale [Source: maintainability]

This decomposition addresses specific coupling risks in the existing mDeepFRI codebase:

1. **`pipeline.py` becomes a thin wiring layer** that delegates to domain modules, each with a single responsibility. The current 713-line God Module is split.
2. **`mmseqs.py` is split** into `mmseqs_bindings.py` (subprocess calls — isolated, mockable), `query_file.py` (FASTA I/O), and `homolog_searcher.py` (orchestration).
3. **Logging is configured once** in `cli.py`; modules use `logging.getLogger(__name__)` only.
4. **Cython is separated from business logic:** `_cython_onehot.pyx` (encoding) is separate from `predictor.py` (inference).
5. **Edge case handling is co-located:** `query_file.py` owns all input sanitization; `amino_acid_mapping.py` owns all residue mapping.

### 4.3 Module Dependency Graph [Source: maintainability]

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

**Key property:** No circular dependencies. Each module depends only on types (dataclasses) from upstream modules, never on their implementations.

### 4.3.1 Residual Coupling Risks [Source: maintainability]

Despite the modular decomposition, these coupling risks remain and must be actively managed:

| Coupling | Risk | Mitigation |
|----------|------|------------|
| Pipeline orchestrator depends on all module signatures | Any interface change breaks pipeline.py | Use typed interfaces (§4.4); pipeline depends on types, not implementations |
| Contact map alignment depends on alignment string format | If PyOpal changes output format, Cython code breaks silently | `AlignmentResult` validates format invariants on construction |
| Database names are semantically meaningful | FoldComp header correction depends on database name containing "esm" | Encode database-specific behaviors in a `DatabaseProfile` enum rather than string matching |
| ONNX model input names are hardcoded | If model retrained with different layer names, inference fails | Store input names in model metadata JSON (`_model_params.json`) |
| 26-character alphabet ordering | Must exactly match training encoding; any change breaks all models | Freeze as a constant in `_cython_onehot.pyx`; validate at model load time |

### 4.4 Interface Contracts [Source: maintainability]

Modules communicate via dataclasses and typed returns, never via shared mutable state:

```python
# search/homolog_searcher.py
class HomologSearcher:
    def search(self, query: QueryFile, databases: list[DatabaseSpec], *,
               sensitivity: float = 5.7, min_identity: float = 0.5,
               min_coverage: float = 0.9, top_k: int = 5, threads: int = 1,
    ) -> SearchResult:
        """Returns SearchResult + new QueryFile. Original query is NOT mutated."""

# contact_map/builder.py
class ContactMapBuilder:
    def build(self, alignment: AlignmentResult, target_coords: CAlphaCoordinates, *,
              contact_threshold: float = 6.0, generated_contacts: int = 2,
    ) -> np.ndarray | None:
        """Returns NxN binary contact map aligned to query, or None on failure."""

# prediction/predictor.py
class FunctionPredictor:
    def predict(self, sequence: str, contact_map: np.ndarray | None = None,
    ) -> list[Prediction]:
        """Uses GCN branch if contact_map provided, CNN branch otherwise."""
```

**Why immutable QueryFile matters — a concrete bug [Source: critical-review]:** The current mDeepFRI programmatic API example demonstrates this exact problem: it calls `load_query_file` twice — once before `hierarchical_database_search` and once before `predict_protein_function` — because the search step mutates the QueryFile in place by removing matched sequences. If a user calls the search and predict functions with the same QueryFile object, predictions silently skip all matched proteins. The immutable design eliminates this class of bugs entirely.

### 4.5 CLI Design

```bash
# One-command setup
mdeepfri get-models -o ./weights -v 1.1

# Download databases automatically
mdeepfri download-database --name afdb_swissprot_v4 --output ./databases
mdeepfri download-database --name full --output ./databases

# Resource estimation before committing [Source: critical-review]
mdeepfri estimate -i proteins.fasta -d /path/to/db -t 4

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
    --scoring-matrix VTML80

# Verify database integrity [Source: security]
mdeepfri verify-databases -d /path/to/afdb_swissprot_v4 --check-checksums

# Compute saliency maps separately [Source: critical-review]
mdeepfri compute-saliency --results results.tsv --min-score 0.5 --top-n 1000

# Clinical data mode [Source: security]
mdeepfri predict-function -i patient_proteins.fasta -o ./results \
    --offline  # Fail hard if any network call attempted
```

**Key CLI design decisions:**
- Multiple `-d` flags for hierarchical database search (`multiple=True`)
- Multiple `-p` flags for selecting prediction modes (mf, bp, cc, ec)
- `--skip-pdb` flag to bypass PDB100 (useful when PDB causes issues)
- `--skip-matrix` flag saves ~200MB disk per run
- `--resume` flag for checkpoint recovery
- `--offline` flag prevents any network calls (for clinical data isolation)
- `--debug/--no-debug` flag for verbose logging (sanitized: no sequence content in production)
- `estimate` command shows expected time, disk space, and RAM requirements before committing
- CLI is a thin layer: parses arguments, constructs domain objects, calls `pipeline.run()`. Zero business logic in `cli.py`
- `--model v1.1` flag for selecting model version at runtime (supports versioned model management)

### 4.6 Programmatic API

Two levels of API to serve different users:

```python
# High-level one-liner [Source: critical-review]
import mdeepfri
results = mdeepfri.annotate("proteins.fasta", databases=["/path/to/db"],
                             weights="./weights", threads=8)

# Typed Pipeline API [Source: maintainability]
from mdeepfri.pipeline import Pipeline
pipeline = Pipeline(weights_dir="./weights",
                   databases=["/path/to/afdb_swissprot_v4"], threads=8)
results = pipeline.run("proteins.fasta", output_dir="./results")
```

Both APIs use the same code path as the CLI, preventing divergence.

### 4.7 Installation and Dependencies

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
]

[project.optional-dependencies]
gpu = ["onnxruntime-gpu"]
cpu = ["onnxruntime"]
saliency = ["torch>=2.0"]
dev = ["pytest>=7", "pytest-cov", "pytest-mock", "mypy", "ruff", "bandit"]

[project.scripts]
mdeepfri = "mdeepfri.cli:main"

[build-system]
requires = ["setuptools>=80", "cython~=3.0", "archspec~=0.2.0"]
```

**External binaries:** MMseqs2 and FoldComp. Not pip-installable.
- Check for system-installed versions first (conda-forge, bioconda)
- Fall back to bundled binaries with SHA-256 checksum verification [Source: security]
- Provide `--external-mmseqs` and `--external-foldcomp` flags for user-supplied binaries
- Docker image with everything pre-installed as primary distribution for simplicity

**Cython modules [Source: maintainability]:** Provide pure-Python fallbacks for all Cython modules. This allows running the full test suite without a C compiler and supports platforms where Cython compilation fails. Pre-compiled wheels via `cibuildwheel` for common platforms (linux-x86_64, macos-arm64).

**macOS ARM64 notes [Source: critical-review]:** `onnxruntime-gpu` is Linux x86_64 only — macOS users are CPU-only. Cython OpenMP parallelism (`prange`) requires an OpenMP-capable compiler, which is not the default Apple Clang; users need `brew install libomp` and appropriate `LDFLAGS`/`CPPFLAGS`. If OpenMP fails, fall back to single-threaded Cython. Document this requirement in the installation guide. Pre-compiled wheels should cover macos-arm64 to avoid build issues.

### 4.8 Output Format

**results.tsv** (tab-separated):
```
protein	network_type	prediction_mode	go_term	score	confidence_tier	go_name	aligned	target_id	db_name	query_identity	query_coverage	target_coverage
UHGP_001	gcn	Molecular Function	GO:0005524	0.8234	HIGH	ATP binding	True	3al6_D	pdb100	0.72	0.95	0.98
UHGP_002	cnn	Molecular Function	GO:0003824	0.3412	MEDIUM	catalytic activity	False	nan	nan	nan	nan	nan
```

**run_metadata.json [Source: security]** (every run, for reproducibility and auditability):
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

**alignment_summary.tsv**: per-protein alignment status and metadata.

---

## 5. Interpretability

### 5.1 Multi-Layer Interpretability Framework [Source: performance + critical-review]

GradCAM alone is insufficient — research shows DeepFRI's GradCAM often highlights structurally stabilizing residues rather than functionally deterministic ones, and predictions can survive mutation of >60% of "important" residues. The interpretability system combines multiple signals:

**Layer 1: Enhanced GradCAM with calibration**
- Compute GradCAM saliency maps for each predicted GO term
- Normalize per-residue scores to [0,1] range
- Apply sparsity filter: only report residues with score > 2σ above mean
- Cross-reference with known functional domains (Pfam/InterPro) to flag when GradCAM highlights non-functional regions
- **Implementation:** Lazy PyTorch import for gradient computation [Source: maintainability]. Users who never request saliency never need PyTorch installed. GradCAM is isolated in `interpretability/` with zero coupling to the main prediction path.

**Layer 2: Domain-level evidence [Source: performance]**
- Map predicted GO terms to expected Pfam domains via InterPro GO-to-domain mappings
- Check if query protein contains expected domains (via HMMER hmmscan or InterProScan)
- Report concordance: "Predicted GO:0004252 (serine-type endopeptidase), supported by Pfam match to Trypsin domain (PF00089, E-value 1e-45)"
- Flag discordance: "Predicted GO:0004252 but no known protease domain detected — prediction may require experimental validation"

**Layer 3: Homolog-based evidence [Source: performance]**
- Report the structural homolog used for contact map transfer
- Include: homolog ID, sequence identity, organism, known GO annotations of homolog
- If homolog has same GO annotation: "Prediction supported by homolog evidence"
- If homolog lacks annotation: "Novel prediction — no homolog evidence"

**Layer 4: Confidence stratification**

Combine model score, domain evidence, and homolog evidence into composite confidence tiers:

| Tier | Criteria | Recommended use |
|------|----------|----------------|
| **HIGH** | Score ≥0.5 AND (domain match OR homolog evidence) | Hypothesis generation, experimental follow-up |
| **MEDIUM** | Score ≥0.3 AND at least one supporting evidence source | Broad functional profiling |
| **LOW** | Score ≥0.1, no supporting evidence | Exploratory analysis only |
| **FLAG** | Score ≥0.5 but contradictory evidence (e.g., wrong domain) | Requires manual review |

**Provenance of thresholds [Source: critical-review]:** The score thresholds (0.5, 0.3, 0.1) are derived from Maranga et al. (2023) validation on DIABIMMUNE infant metagenomes against eggNOG. These may not generalize to other environments (soil, ocean, adult gut) or comparison methods. Users should validate on their specific dataset.

### 5.2 Biological Verification Output

For each high-confidence prediction, output a verification package:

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
    "homolog_known_functions": ["GO:0005524", "GO:0004674"]
  },
  "saliency": {
    "top_residues": [
      {"position": 145, "residue": "K", "importance": 0.92},
      {"position": 147, "residue": "G", "importance": 0.88},
      {"position": 148, "residue": "K", "importance": 0.85}
    ],
    "domain_overlap": "PF00069 (Protein kinase domain, E-value 1.2e-40)"
  }
}
```

**Note on motif matching [Source: critical-review]:** Motif matching (PROSITE patterns against GradCAM peaks) is best-effort. If the system reports "no motif match" for 90% of predictions, it undermines trust. Frame as optional; report Pfam domain overlap instead, which is more reliable.

### 5.3 Saliency Map Visualization [Source: security + maintainability]

```bash
mdeepfri visualize-saliency \
    --saliency-json results_MF_saliency_maps.json \
    --protein UHGP_001 \
    --output saliency_plot.html
```

Generate interactive HTML plots (plotly) showing per-residue importance scores mapped onto the sequence, with Pfam domain boundary highlighting. **Security [Source: security]:** Sanitize all protein IDs and GO names before embedding in HTML to prevent XSS.

### 5.4 Performance Impact of Interpretability

GradCAM adds significant overhead:
- ~50ms per protein per GO term on GPU, ~200ms on CPU
- For 200K proteins × avg 5 predictions = 1M computations → ~14 hours GPU

**Mitigation:**
- `--saliency` is opt-in, not default
- Only compute for high-confidence predictions (score ≥0.5): reduces to ~20% of predictions
- Provide separate command: `mdeepfri compute-saliency --min-score 0.5 --top-n 1000`
- Domain evidence (Layer 2) and homolog evidence (Layer 3) are cheap — always computed

### 5.5 Cross-Validation Against Known Annotations

For proteins with existing eggNOG/InterPro annotations, automatically report concordance:
```
UHGP_001: DeepFRI predicts GO:0005524 (ATP binding, score=0.82)
          eggNOG assigns: GO:0005524 (CONCORDANT)
          Pfam domain:   PF00069 (Protein kinase domain) - CONSISTENT
```

**Validation caveat [Source: critical-review]:** Concordance with eggNOG is descriptive, not validating. Both methods could make the same systematic errors. Use experimentally validated GO annotations (GOA database) for the subset of proteins that have them for true validation.

---

## 6. Integration with Existing Bioinformatics Annotation Workflows

### 6.1 Standard Metagenomics Workflow Integration

```
Raw reads → Assembly (MegaHIT) → Gene prediction (Prodigal/Pyrodigal)
    → Clustering (CD-HIT/MMseqs2 linclust at 95% identity)
    → Annotation:
        ├─ eggNOG-mapper (orthology-based)
        ├─ HUMAnN (pathway-level)
        ├─ mDeepFRI (structure-based, THIS TOOL)
        ├─ InterProScan (domain-based)
    → Integration & downstream analysis
```

### 6.2 Input/Output Compatibility

**Input**: Standard FASTA format (gzip supported). Compatible with output from Prodigal (`-p meta` mode) and CD-HIT.

**Output**: TSV format compatible with:
- R/pandas for downstream statistical analysis
- GO enrichment tools (topGO, clusterProfiler) via GO term columns
- Pathway analysis via GO-to-KEGG mapping
- Krona for visualization
- GFF3 format for genome browser visualization [Source: performance]
- stdout streaming: `--stream` flag for pipe integration [Source: performance]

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
        -i ${fasta} -o results -w ${weights} \
        -d ${databases}/*.lookup -t ${task.cpus} \
        --skip-matrix -p mf -p bp -p cc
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
    conda: "envs/mdeepfri.yaml"
    shell:
        "mdeepfri predict-function -i {input.fasta} -o results/mdeepfri "
        "-w {input.weights} -d {input.db} -t {threads} --skip-matrix"
```

**WDL task [Source: security]:**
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
            -i ~{protein_fasta} -o output \
            -w ~{model_weights} \
            ~{sep=" " prefix("-d ", structure_databases)} \
            -t ~{threads} --skip-matrix
    }
    output {
        File predictions = "output/results.tsv"
        File metadata = "output/run_metadata.json"
    }
}
```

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

**Security [Source: security]:** Multi-stage build excludes build tools. Non-root `USER 1000`. Pin base image digests. Scan with Trivy in CI. Databases must be mounted as read-only volumes: `-v /data/dbs:/dbs:ro`.

GPU variant uses `nvidia/cuda:12.1-runtime-ubuntu22.04` base with `mdeepfri[gpu]`.

### 6.6 Workflow Integration Caveats [Source: critical-review]

The workflow templates show how to call the CLI, but do not address hard integration problems:
1. **Database staging:** Multi-hundred-GB databases cannot be passed as Nextflow input files. They must be pre-staged on shared storage. Document this prominently.
2. **Resume/retry:** If the container crashes, does the workflow manager detect intermediate files? Document `--resume` behavior with checkpointed state.
3. **Database versioning:** Track database versions for reproducibility via `run_metadata.json`.

---

## 7. Modularity: Architecture for Future Extension

### 7.1 Extension Points

The architecture supports future additions without core changes:

1. **New structure databases**: Add FoldComp database path to search chain
2. **Alternative contact map sources**: Implement `ContactMapProvider` interface
3. **Custom GO subsets**: Filter predictions to domain-specific GO slim sets
4. **New model architectures**: ONNX format is framework-agnostic
5. **Sequence-only mode [Source: critical-review]**: `--mode sequence-only` skips search/align/structure steps entirely, using only CNN. This future-proofs against PLM-based methods.

### 7.2 PPI Extension Points

To add protein-protein interaction features, extend the input to the prediction layer:

**Current GCN input:**
- `A` (NxN): intra-protein contact map
- `S` (Nx26): one-hot encoded sequence

**Extended GCN input for PPI:**
- `A_intra` (NxN): intra-protein contact map (as before)
- `A_inter` (NxM): inter-protein contact map
- `S_query` (Nx26): query sequence one-hot
- `S_partner` (Mx26): partner sequence one-hot

**Generic feature carrier pattern [Source: maintainability]:**
```python
@dataclass
class ProteinFeatures:
    sequence: str
    contact_map: np.ndarray | None = None
    ppi_contact_map: np.ndarray | None = None
    partner_sequence: str | None = None
    embeddings: np.ndarray | None = None  # Future: PLM embeddings
```

**Note [Source: critical-review]:** PPI extension is speculative — no trained model, no inter-protein contact map database, and no method for identifying interacting pairs at metagenomics scale currently exist. Keep the `ProteinFeatures` dataclass but do not build PPI-specific code. The clean module separation already provides extensibility. Document the extension point, don't implement it.

### 7.3 Embedding Layer Extension

The current one-hot encoding (26-dim) could be augmented with PLM embeddings (ESM-2: 1280-dim, ESM C: 300M parameters). The original DeepFRI mixing layer supports this: `H_input = ReLU(H_LM * W_LM + X * W_X + b)`. However, this requires model retraining, which is out of scope for the scalability plan.

**Maintainability [Source: maintainability]:** Embedding computation is expensive and has its own dependency tree. It must remain an optional module imported lazily, never required by the core pipeline.

---

## 8. Testing and Validation

### 8.1 Testing Architecture [Source: maintainability]

```
                    ┌──────────────┐
                    │  E2E tests   │  ← 2-3 tests: full pipeline on 10-100 proteins
                   ┌┴──────────────┴┐
                   │ Integration    │ ← Per-stage: search→align, align→cmap, cmap→predict
                  ┌┴────────────────┴┐
                  │   Unit tests      │ ← Per-function: seq2onehot, ContactMap, AlignmentResult
                  └───────────────────┘
                  ┌───────────────────┐
                  │ Security tests    │ ← Fuzzing, SAST, injection testing [Source: security]
                  └───────────────────┘
                  ┌───────────────────┐
                  │ Negative controls │ ← Shuffled sequences, random maps [Source: critical-review]
                  └───────────────────┘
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
| `QueryFile` immutability [Source: maintainability] | After search, original query unchanged | No mutation side effects |
| FASTA header sanitization [Source: security] | Headers with shell metacharacters | Rejected or sanitized |
| Model checksum verification [Source: security] | Correct/tampered models | Correct pass/fail |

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
| Malicious FASTA headers [Source: security] | Headers with shell metacharacters | No code execution |
| Oversized sequences [Source: security] | Sequence with 10K+ residues | Rejected with clear error |
| Resume from checkpoint | Partially completed run | Resumes from last stage |

### 8.4 Negative Controls [Source: critical-review]

These detect if the model produces high-confidence predictions for garbage input:

1. **Shuffled sequences:** Shuffle amino acid order of 100 test proteins, run predictions, verify scores < 0.2. If the model predicts confidently for shuffled proteins, it's not learning sequence-function relationships.
2. **Random contact maps:** Generate random binary matrices as contact maps, verify GCN predictions are low-confidence.
3. **All-zero contact maps:** Verify CNN fallback produces reasonable (lower) scores.

### 8.5 Validation Against Known Benchmarks

**8.5.1 CAFA Benchmark**
Test against CAFA benchmark proteins with known GO terms. Measure:
- F-max (protein-centric maximum F-score)
- S-min (semantic distance minimum)
- Per-ontology AUPR

**8.5.2 Cross-Method Concordance**
For the UHGP 200K target, compare against:
- eggNOG-mapper GO annotations (expected ~70% concordance at standard quality, per Maranga et al.)
- InterProScan domain-based annotations
- KEGG ortholog assignments

**Validation caveat [Source: critical-review]:** Concordance between two imperfect methods does not validate either one. Use experimentally validated GO annotations (GOA database, Swiss-Prot subset) as the true validation set where available.

**8.5.3 Score Calibration**
Verify confidence tiers on the UHGP dataset:
- High confidence (≥0.5): should show ~73% concordance with eggNOG
- Standard quality (≥0.2): should show ~70% concordance
- Track information content of predictions (DeepFRI tends to predict less specific terms)

### 8.6 Missing Benchmarks Checklist [Source: performance]

Before production deployment, these must be empirically measured:

1. **ONNX vs TensorFlow accuracy parity**: Verify prediction scores match within tolerance after conversion for all 4 ontology models
2. **Quantization accuracy impact**: Measure Fmax degradation from FP16/INT8. If >2% drop, keep FP32
3. **Actual throughput on UHGP**: Validate timing estimates with a real 10K protein pilot run
4. **Memory profiling under batch inference**: Identify whether Python GC causes latency spikes
5. **Cold start time**: Time from `pip install` to first prediction. Target: <5 minutes excluding database download
6. **Identity threshold calibration**: Measure prediction accuracy as a function of template identity to validate or adjust the 50% threshold

### 8.7 Regression Tests

- Output reproducibility: same input must produce identical results (given same databases and model versions)
- ONNX vs TensorFlow parity: outputs must match within 1e-5 tolerance on diverse proteins
- Version pinning: test against specific database versions to detect drift
- Golden test set of 50 proteins with expected outputs in version control [Source: performance]
- CI pipeline runs predictions on golden set; alert if any score changes by >0.01

### 8.8 Performance Benchmarking

- **Small**: 1K proteins, laptop config (4 cores, no GPU). Target: < 1 hour
- **Medium**: 10K proteins, workstation config (16 cores, no GPU). Target: < 2 hours
- **Large**: 200K proteins, HPC config (16 cores + A100 GPU). Target: < 4 hours

Track: wall time, peak memory, disk I/O, per-stage timing breakdown.

### 8.9 Security Testing [Source: security]

| Test Category | Scope | Tools/Approach |
|---------------|-------|----------------|
| Dependency vulnerability scan | All pip dependencies | `pip-audit`, `safety check`, run weekly in CI |
| Container vulnerability scan | Docker images | Trivy or Grype, fail CI on critical/high CVEs |
| SAST | Python source | Bandit for security anti-patterns (subprocess shell=True, pickle, hardcoded secrets) |
| Input fuzzing | FASTA parser, CLI args | Malformed FASTA (truncated, binary, null bytes), verify graceful handling |
| Subprocess injection | All `subprocess.run()` calls | Verify all use list-form arguments |
| File permission testing | Output files, temp dirs | Verify `umask 077` enforced on multi-user systems |
| Model integrity | ONNX model loading | Modified model file → detection and refusal |

### 8.10 Testability-Enabling Design Decisions [Source: maintainability]

1. **External binaries are wrapped behind interfaces.** `mmseqs_bindings.py` wraps all subprocess calls. Mock in unit tests.
2. **Network calls are isolated.** `pdb_fetcher.py` wraps RCSB API calls. Provide fixture PDB files in tests.
3. **Cython modules have pure-Python fallbacks.** Run full test suite without a C compiler.
4. **No global state.** Logging configured once in `cli.py`. Modules use `logging.getLogger(__name__)`.
5. **Deterministic outputs.** Given same input + databases + model version → identical results.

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
| OS | Linux, macOS (ARM via onnxruntime) |

**Performance on 200K proteins:**

| Phase | Time | Memory Peak |
|-------|------|------------|
| Setup (download models + DB) | 15 min | 2 GB |
| MMseqs2 search (SwissProt only) | 20 min | 4 GB |
| Contact map extraction | 1 hr | 2 GB |
| Inference (4 ontologies, batch=4) | 20 hr | 3 GB |
| **Total** | **~22 hr** | **4 GB peak** |

**8 GB RAM caveat [Source: critical-review]:** During MMseqs2 search, the afdb_swissprot_v4 index consumes ~4 GB. Add ONNX model (2 GB), Python overhead (1 GB), and you're at 7-8 GB before OS. On 8 GB machines, this causes swapping. Mitigation: test actual peak memory; offer `--low-memory` mode that processes smaller batches and uses disk-backed structures.

**Scalability ceiling on laptop:** Beyond 500K proteins, the 20+ hour inference time becomes impractical. MMseqs2 memory limits preclude AFDB Rep database. No saliency computation feasible at scale.

### 9.2 Recommended Configuration (Bioinformatics Workstation)

| Resource | Requirement |
|----------|-------------|
| CPU | 16+ cores (AMD Ryzen 9 / Intel Xeon) |
| RAM | 64 GB |
| Disk | 200 GB SSD (full database stack) |
| GPU | NVIDIA RTX 3090 / A100 (24-80 GB VRAM) |

**Performance on 200K proteins:**

| Phase | Time | Memory Peak |
|-------|------|------------|
| MMseqs2 search (full DB stack) | 50 min | 50 GB |
| Contact map extraction | 15 min | 4 GB |
| Inference (4 ontologies, batch=64, GPU) | 30 min | 6 GB VRAM |
| Saliency (high-conf only, GPU) | 2 hr | 6 GB VRAM |
| **Total (without saliency)** | **~1.5 hr** | **50 GB peak** |
| **Total (with saliency)** | **~3.5 hr** | **50 GB peak** |

**GPU bottleneck reality [Source: critical-review]:** The GPU provides only marginal speedup because it's not the bottleneck — MMseqs2 search (50 min) and contact map alignment (15 min) dominate. The GPU saves 10-20 minutes out of a 1.5-hour pipeline. Users should not over-invest in GPU hardware for this workload.

### 9.3 HPC Configuration (Cluster)

| Phase | Time | Notes |
|-------|------|-------|
| MMseqs2 search | 15 min | 64 cores, 256 GB RAM |
| Inference | 10 min | 4 GPUs, data-parallel |
| **Total** | **~30 min** | Array job across nodes |

### 9.3.1 Expected vs. Peak Load Profile (UHGP 200K) [Source: performance]

**Expected load characteristics:**
- Average protein length: ~300 residues
- Contact map size per protein: 300×300 = 360 KB
- Total contact map working set: ~72 GB (must stream, not hold all in memory)
- Prediction output: ~400 MB TSV

**Peak load scenarios:**

| Scenario | Impact | Handling |
|----------|--------|---------|
| Proteins >2000 residues (<0.1% of UHGP) | Contact map 2000×2000 = 16 MB; batch of 64 = 1 GB | Reduce batch size dynamically for long proteins |
| All proteins hit CNN fallback (no structural matches) | 3x faster inference but lower quality | Warn user, suggest larger database |
| Concurrent users on shared HPC | Database I/O contention | Read-only database access, no locking needed |
| Memory pressure during MMseqs2 | OOM kill | Pre-check available RAM, warn before starting |

### 9.4 Scaling Behavior [Source: performance]

| Component | Ceiling | Bottleneck | Mitigation |
|-----------|---------|-----------|------------|
| MMseqs2 search | ~10M queries | Memory for index | Chunk queries, search sequentially |
| Contact map memory | ~5000 residue proteins | L² matrix size | Sparse matrix for L>2000 |
| ONNX inference | GPU VRAM | Batch size × L² | Dynamic batch sizing based on L |
| Output files | ~50M predictions | Single-file I/O | Sharded output, one file per chunk |
| GradCAM | 4M computations | Per-prediction overhead | Threshold-gated, opt-in only |

**Performance targets assume SSD [Source: critical-review]:** On HDD, I/O-intensive operations (MMseqs2 index, FoldComp decompression, ONNX loading) are 5-10x slower. Document the SSD requirement. For HPC, copy databases to local scratch before running.

### 9.5 Network Requirements [Source: critical-review]

First-run setup requires downloading: model weights (~100 MB), PDB100 FASTA (~4 GB), structure databases (3-80 GB per database), go-basic.obo (~30 MB). On slow or metered connections, initial setup could take hours. **Mitigations:** Make pipeline fully offline-capable after initial setup. Cache all RCSB-fetched structures locally. Provide checksums for all downloads to detect corruption. Support download resume for interrupted transfers.

---

## 10. Security Architecture [Source: security]

### 10.1 Threat Model

The pipeline operates in environments ranging from personal laptops to shared HPC clusters processing clinical metagenomics data. Primary threat categories:

1. **Supply chain compromise**: Malicious dependencies, binaries, or model files
2. **Input-driven attacks**: Crafted FASTA files causing command injection or DoS
3. **Data confidentiality**: Patient-derived sequences leaking via telemetry, shared temp files, or logs
4. **Scientific integrity**: Tampered models/databases producing subtly wrong predictions
5. **Multi-tenant isolation**: Other users reading temp files, GPU memory, or output data

### 10.2 Security Controls (Prioritized)

| Control | Priority | Implementation |
|---------|----------|----------------|
| SHA-256 model checksums | **P0** | Verify at load time against hardcoded hashes |
| `subprocess.run()` with list args | **P0** | Code review + Bandit SAST; never `shell=True` |
| Input length limits | **P0** | `--max-length 5000` enforced at parser |
| FASTA header sanitization | **P0** | Regex validation at input parsing |
| Replace pickle with JSON | **P0** | `error_ids.json` instead of `.pkl` |
| Dependency hash pinning | **P1** | `pip-compile --generate-hashes` |
| `--offline` mode | **P1** | Fail on any socket call during prediction |
| Restrictive temp dir permissions | **P1** | `os.makedirs(tmpdir, mode=0o700)` |
| Container non-root user | **P1** | `USER 1000` in Dockerfile |
| Database checksum verification | **P2** | Optional `--verify-db` flag |
| `run_metadata.json` logging | **P2** | Every output for accountability/reproducibility |
| Sigstore package signing | **P2** | Trusted publishers + cosign |
| Container image signing | **P3** | cosign + digest pinning |

### 10.3 Compliance Considerations

| Regulation | Relevance | Key Requirement |
|-----------|-----------|-----------------|
| HIPAA | Clinical metagenomics from patient samples | Sequences are PHI. No data leaves local environment. Audit logging via `run_metadata.json`. |
| GDPR | European clinical cohorts | Right to erasure. Document data retention policy. No telemetry. |
| FDA 21 CFR Part 11 | If predictions inform clinical decisions | Electronic records must be attributable/reproducible. `run_metadata.json` provides this. |

### 10.4 Incident Response

1. **Disclosure**: GitHub Security Advisories (GHSA)
2. **Patching**: Release within 72 hours for critical vulnerabilities
3. **Forensics**: `run_metadata.json` allows users to determine if they used an affected version

---

## 11. Implementation Sequencing

### Phase 1: Core Types and Foundations (Weeks 1-2)

**Dependencies: None**

1. **Define all interface types** (Week 1)
   - `ProteinFeatures`, `AlignmentResult`, `CAlphaCoordinates`, `DistanceMap`, `ContactMap`, `DatabaseSpec`, `SearchResult`, `Prediction` dataclasses
   - Pure Python, zero dependencies, exhaustively tested
   - This is the module contract — get it right before implementations

2. **ONNX model setup** (Week 1)
   - Use pre-converted ONNX models from mDeepFRI
   - Validate output parity (tolerance 1e-5) for all 4 modes (MF, BP, CC, EC) and both branches (GCN, CNN)
   - Test edge cases: very short (10 residues), very long (5000 residues), disconnected contact maps
   - Generate and hardcode SHA-256 checksums for all model files

3. **Cython acceleration modules** (Week 2)
   - `_cython_onehot.pyx`: seq2onehot with char_map[256] lookup table
   - `_cython_utils.pyx`: pairwise_sqeuclidean and align_contact_map with bounds checking
   - Pure-Python fallbacks for both
   - Build system with setuptools + Cython

4. **Contact map types and structure loading** (Week 2)
   - `CAlphaCoordinates`, `DistanceMap`, `ContactMap` classes with validation
   - Structure loading via biotite (not BioPython)
   - Non-standard amino acid substitution table (193 entries)
   - C-alpha coordinate sanity validation (non-NaN, plausible bond lengths 3.4-4.2Å)

### Phase 2: Search & Alignment (Weeks 3-5)

**Dependencies: Phase 1 types**

5. **MMseqs2 integration** (Week 3-4)
   - `query_file.py`: FASTA loading, selenoprotein removal, header sanitization, length filtering
   - `mmseqs_bindings.py`: createdb, createindex, search, convertalis (list-form subprocess only)
   - `homolog_searcher.py`: orchestration with result filtering, immutable QueryFile
   - Mock-based unit tests for subprocess calls

6. **FoldComp database management** (Week 4)
   - `database/manager.py` with idempotent checks
   - `download-database` command with checksum verification
   - ESM header correction, suffix sniffing, PDB100 auto-download
   - `--verify-db` flag for integrity checking

7. **PyOpal alignment** (Week 4-5)
   - VTML80 scoring matrix, two-pass alignment, parallel processing
   - `AlignmentResult` dataclass with format validation

8. **Integration test suite** (Week 5)
   - End-to-end: FASTA → search → align → contact map → predict
   - Test with 100 UHGP proteins
   - All failure recovery paths
   - Input fuzzing for FASTA parser

### Phase 3: Pipeline Orchestration & CLI (Weeks 5-7)

**Dependencies: Phase 1 + Phase 2**

9. **Pipeline orchestrator** (Week 5-6)
   - Thin wiring layer connecting all modules
   - Shrinking query logic (pipeline owns this, returns new QueryFile)
   - Length-sorted batching with configurable bin sizes
   - Model memory management (load/delete per mode)
   - Checkpoint/resume capability
   - Auto-configuration (detect hardware, set optimal parameters)
   - High-level `mdeepfri.annotate()` API

10. **CLI implementation** (Week 6-7)
    - Click-based: `predict-function`, `get-models`, `search-databases`, `download-database`, `estimate`, `verify-databases`, `compute-saliency`
    - All parameter defaults and validation
    - Progress bars (tqdm), logging, error handling
    - `--resume`, `--offline`, `--debug` flags
    - Path traversal validation on `-o` and `--tmpdir`

11. **Packaging** (Week 7)
    - pyproject.toml with all dependencies
    - Platform-specific extras (gpu/cpu/saliency/dev)
    - Pre-compiled wheels via cibuildwheel
    - Docker/Singularity containers (non-root, multi-stage)
    - `pip-compile --generate-hashes` for lockfile
    - Bioconda recipe as alternative distribution

### Phase 4: Interpretability & Workflow Integration (Weeks 7-9)

**Dependencies: Phase 3**

12. **Interpretability** (Week 7-8)
    - GradCAM via lazy PyTorch import
    - Domain evidence layer (Pfam/InterPro cross-reference)
    - Homolog evidence layer
    - Composite confidence tiers (HIGH/MEDIUM/LOW/FLAG)
    - Separate `compute-saliency` command
    - HTML visualization with sanitized inputs

13. **GO-term propagation** (Week 8)
    - True-path rule via obonet
    - Auto-download go-basic.obo with caching

14. **Workflow integration** (Week 8-9)
    - Nextflow module (with database staging documentation)
    - Snakemake rule template
    - WDL task definition
    - Annotation merge utility
    - Container image digest pinning in examples

15. **Validation suite** (Week 9)
    - CAFA benchmark evaluation
    - Cross-method concordance (eggNOG, InterPro, KEGG)
    - Score calibration verification
    - Negative control tests (shuffled sequences, random contact maps)
    - Identity threshold calibration curve
    - Performance benchmarking on all hardware tiers

### Phase 5: Production Hardening (Weeks 9-10)

**Dependencies: Phase 4**

16. **Error handling hardening**
    - All edge cases from §1.5
    - Disk space pre-checks
    - Offline mode verification
    - macOS ARM64 testing as first-class target

17. **Security hardening**
    - `pip-audit` pass with zero known vulnerabilities
    - Bandit scan with zero high-severity findings
    - Container scan with zero critical CVEs
    - Input fuzzing suite passing
    - SECURITY.md with vulnerability disclosure policy

18. **Documentation**
    - User guide for biologists
    - Developer guide for bioinformaticians
    - API reference
    - Troubleshooting guide (PDB failures, FoldComp issues)
    - Security guide for clinical deployments

19. **Final validation on UHGP 200K**
    - Full run on target dataset
    - Performance measurement and comparison with published results
    - Verify `run_metadata.json` captures complete provenance
    - Missing benchmarks checklist completion

### Phase 6: Extensions (Post-launch)

**Dependencies: Phase 5 complete**

1. FP16/INT8 quantization (after calibration benchmarks)
2. Multi-GPU data-parallel inference
3. GFF3 output format
4. `--mode sequence-only` for PLM-based prediction
5. CAFA5 benchmark evaluation
6. Web API for small-scale remote access

---

## 12. Comparison Table: Debate Results by Dimension

| Dimension | Weight | Winner | Justification |
|-----------|--------|--------|---------------|
| **Architecture & Scalability** | 3 | COMPLEMENTARY: critical-review + performance | Critical-review provides reality checks (coverage estimates, threshold fragility); performance provides quantified throughput. ESM-2 Tier 2 deferred (unvalidated, impractical on laptops). |
| **Usability & Biologist Experience** | 3 | COMPLEMENTARY: maintainability + critical-review | Maintainability's typed Pipeline API + critical-review's `estimate` and `download-database` commands. Both solve shrinking query bug via immutable QueryFile. |
| **ML Pipeline Optimization** | 2 | performance | Length-binned batching, auto-configuration, and pipeline parallelism are unique and quantified. Quantization deferred to Phase 6 pending benchmarks. |
| **Integration & Extensibility** | 1 | COMPLEMENTARY: security + performance | Security's `run_metadata.json` and `--offline` for clinical use; performance's annotation merge utility; critical-review's `--mode sequence-only` for future-proofing. |
| **Testing & Validation** | 1 | COMPLEMENTARY: all four plans | Maintainability's testing pyramid + critical-review's negative controls + security's fuzzing/SAST + performance's missing benchmarks checklist. |

---

## 13. Risk Assessment

| Risk | Probability | Impact | Mitigation |
|------|------------|--------|------------|
| ONNX conversion fails for custom layers | Medium | High | Use pre-converted mDeepFRI models; fallback to TF-Lite |
| MMseqs2 installation friction | High | Medium | Docker as primary; conda as secondary; clear error messages |
| Coverage estimates overly optimistic for UHGP | Medium | Medium | 10K pilot run before full commitment |
| Identity threshold too aggressive | Medium | Medium | Calibration curve; adjustable threshold |
| PLM methods render architecture obsolete | Low (2yr) | High | `--mode sequence-only`; swappable prediction backend |
| FoldComp format/reliability issues | Medium | Medium | Abstract behind `StructureProvider`; pin version |
| 8 GB RAM insufficient | High | Medium | Test actual peak; `--low-memory` mode |
| Supply chain compromise | Low | Critical | Checksums, Sigstore, dependency pinning |
| GPU memory fragmentation in long runs | Low | Medium | Periodic ONNX session restart every 50K proteins |
| Performance targets miss by >2x | Medium | Medium | Mandatory 10K pilot; checkpoint/resume for tolerance |
