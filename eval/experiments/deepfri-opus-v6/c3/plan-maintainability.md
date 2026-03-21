# Plan

## Scalability Plan for DeepFRI: Maintainability-Focused Architecture

### Executive Summary

This plan restructures the DeepFRI protein function prediction tool for metagenomics-scale operation (200K+ proteins from UHGP) with an explicit focus on maintainability, modularity, and long-term evolvability. The architecture uses the proven mDeepFRI approach — MMseqs2 homolog search, FoldComp-compressed structure databases, contact map transfer via PyOpal alignment, and ONNX inference — but reorganizes it into clearly bounded modules with explicit interfaces, comprehensive testing seams, and a dependency structure that isolates change. Every architectural decision below is evaluated for its impact on analyzability (can a developer understand it?), modifiability (can it be changed without cascading effects?), and testability (can each part be verified in isolation?).

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 The Core Problem

The DeepFRI GCN requires a protein contact map (NxN binary adjacency matrix) alongside a one-hot encoded sequence (Nx26). The original `Predictor._load_cmap()` accepts only PDB or NPZ files for individual proteins. At metagenomics scale, >95% of gut microbiome proteins lack experimental structures.

### 1.2 Solution: Hierarchical Structural Homolog Search + Contact Map Transfer

Transfer contact maps from structurally characterized homologs rather than computing structures de novo. This is the strategy validated by Maranga et al. (2023, mSystems), achieving 99% annotation coverage on 1.9M gut microbiome genes.

**Pipeline stages:**

```
Input FASTA (200K proteins)
    |
    v
[1] Load & Filter (SequenceLoader)
    - Parse via pysam.FastxFile
    - Remove selenoproteins (U residues; PyOpal alphabet incompatibility)
    - Filter by length (default: 30-5000 aa)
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

### 1.4 Identity Threshold Justification

The 50% identity threshold comes from Gligorijevic et al. (2021, Fig. 2a): the GCN outperforms CNN even at low TM-scores (0.4-0.6), but the alignment must be reliable enough for contact map transfer. Below 50% identity, PyOpal alignment quality degrades and transferred contact maps introduce more noise than signal. The 90% coverage threshold ensures near-complete structural coverage, preventing partial contact maps that mislead the GCN.

### 1.5 Handling Edge Cases

| Edge Case | Handling Strategy |
|-----------|-------------------|
| Selenoproteins (U residues) | Remove entirely; log IDs. PyOpal alphabet does not support U. |
| Non-standard amino acids in PDB | Substitute via 193-entry mapping table (e.g., MSE->MET, HYP->PRO, CSO->CYS). |
| PDB formatting failures (~10%) | Catch IndexError during contact map alignment; fall through to next DB or CNN. |
| FoldComp broken structures (highquality_clust30) | Pre-filter using pickled error ID list. |
| ESM database header inconsistency | Correct headers via sed (e.g., `>ESMFOLD V0 PREDICTION FOR proteinid`). |
| FoldComp .pdb suffix variation | Probe database with `foldcomp_sniff_suffix` to detect format. |
| UniProt pipe-delimited headers | Parse `sp|P12345|PROT_HUMAN` format, use accession as sequence ID. |
| Gzip vs bgzip compression | Auto-detect and re-encode with `tabix_compress` for pysam compatibility. |

---

## 2. Strategies for Leveraging Protein Structures for Novel Microbial Targets

### 2.1 Why Not De Novo Structure Prediction?

Running AlphaFold2/ColabFold on 200K proteins requires ~2000 GPU-hours (at ~35 seconds/protein on A100). ESMFold is faster (~3 seconds/protein) but still requires 600 GPU-hours. Neither is practical for routine metagenomics annotation.

### 2.2 The Homolog Search Approach

Leverage the ~200M+ pre-computed structures in public databases:

1. **AlphaFold DB (afdb_rep_v4)**: ~53M representative structures covering most protein families.
2. **ESM Metagenomic Atlas (esmatlas_v2023_02)**: ~617M predicted structures, specifically enriched for metagenomic proteins.
3. **PDB100**: ~200K experimental structures, highest confidence.

At 50% identity and 90% coverage thresholds, these databases cover the vast majority of gut microbiome proteins. From Maranga et al.: "DeepFRI annotated 99% of the 1.9M gene clusters with GO MF terms... compared to 12% for eggNOG."

### 2.3 Database Storage Strategy

| Database | Raw Size | FoldComp Compressed | Disk Required |
|----------|----------|---------------------|---------------|
| PDB100 | ~80 GB | ~4 GB (FASTA only) | ~5 GB |
| afdb_swissprot_v4 | ~50 GB | ~3 GB | ~4 GB |
| afdb_rep_v4 | ~500 GB | ~30 GB | ~40 GB |
| esmatlas_v2023_02 | ~1 TB | ~60 GB | ~80 GB |

**Recommendations:**
- **Minimal setup**: PDB100 + afdb_swissprot_v4 (~9 GB). Covers ~20% with GCN, rest with CNN.
- **Standard setup**: Add afdb_rep_v4 (~49 GB). Covers ~60% with GCN.
- **Full setup**: Add esmatlas_v2023_02 (~129 GB). Covers ~80% with GCN.

FoldComp achieves ~20x compression. The `build_database` function handles extraction, MMseqs2 DB creation, and indexing with idempotent checks to avoid re-processing.

---

## 3. Inference Optimization for Processing 200K+ Proteins

### 3.1 TensorFlow to ONNX Conversion

The original DeepFRI uses TensorFlow 2.3 with HDF5 model files and custom layers (MultiGraphConv, GraphConv, FuncPredictor, SumPooling). Converting to ONNX:

**Steps:**
1. Load TensorFlow model with custom objects: `tf.keras.models.load_model(path, custom_objects={...})`
2. Convert via `tf2onnx.convert.from_keras(model)`.
3. Validate outputs match within 1e-5 tolerance on test proteins.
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

### 3.2 Batch Processing Optimizations

**3.2.1 Length-Sorted Batching**

Sort proteins by sequence length before prediction. For a GCN model, the contact map is NxN and sequence is Nx26; padding a 100-residue protein to 1000 wastes 99% of compute.

**3.2.2 Shrinking Query Mechanism**

After each database search, remove matched sequences from the query set for subsequent searches. For 200K proteins: if PDB100 covers 5% (10K) and afdb_swissprot covers 15% (28.5K), the afdb_rep_v4 search operates on 171.5K proteins instead of 200K. PDB100 is exempted because its structures have ~10% contact map failure rate.

**3.2.3 Model Memory Management**

Load one model at a time, delete after use to prevent OOM on laptops when processing 4 ontology modes (MF, BP, CC, EC) sequentially.

**3.2.4 Prediction Matrix Optimization**

For 200K proteins with ~500 GO terms per mode, prediction matrices are ~400MB per mode. Use `--skip-matrix` flag with in-memory StringIO buffers.

### 3.3 Parallelism Strategy

| Component | Parallelism Mechanism | Scaling |
|-----------|----------------------|---------|
| MMseqs2 search | `--threads` parameter (native) | Near-linear to 16 cores |
| PyOpal alignment | `multiprocessing.Pool` | Linear to core count |
| Contact map alignment | `multiprocessing.Pool` + Cython `prange` (OpenMP) | Linear to core count |
| PDB structure fetching | `multiprocessing.Pool` (network I/O bound) | Limited by RCSB rate limits |
| ONNX inference | `intra_op_num_threads` + `inter_op_num_threads` | Diminishing returns above 4-8 threads |

### 3.4 Performance Targets

| Configuration | Hardware | 200K Proteins Target | Bottleneck |
|--------------|----------|---------------------|------------|
| Minimal (CPU, 4 cores) | Laptop, 16GB RAM, no GPU | 24-48 hours | MMseqs2 search + ONNX inference |
| Standard (CPU, 16 cores) | Workstation, 64GB RAM | 6-12 hours | Contact map alignment |
| Full (GPU, 16 cores) | HPC node, A100 GPU, 128GB RAM | 2-4 hours | I/O + MMseqs2 search |

**Memory requirements:**
- Minimal: 8GB RAM (single model loaded, streaming processing)
- Standard: 16GB RAM (parallel alignment + model)
- Full: 32GB RAM + 2GB VRAM per model instance

---

## 4. CLI and Packaging Design

### 4.1 Installation

**Target: `pip install mdeepfri && mdeepfri predict-function`**

Package structure (maintainability-oriented):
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
    mmseqs_bindings.py        # Low-level MMseqs2 subprocess calls
    query_file.py             # FASTA loading, selenoprotein removal, filtering
  alignment/
    __init__.py
    engine.py                 # PyOpal alignment orchestration
    result.py                 # AlignmentResult dataclass
  structure/
    __init__.py
    provider.py               # Unified interface: PDB fetch vs FoldComp extract
    pdb_fetcher.py            # RCSB structure download
    foldcomp_extractor.py     # FoldComp decompression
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
  output/
    __init__.py
    assembler.py              # results.tsv, alignment_summary.tsv construction
    go_propagation.py         # GO-term true-path rule via obonet
  database/
    __init__.py
    manager.py                # Database creation, indexing, idempotent checks
    types.py                  # Database dataclass
  interpretability/
    __init__.py
    gradcam.py                # GradCAM saliency computation
    explanation.py            # Verification package assembly
  utils/
    __init__.py
    shell.py                  # Subprocess execution with error handling
    fasta_io.py               # FASTA reading/writing utilities
    model_download.py         # Model weight download
  assets/
    highquality_clust30_error_ids.pkl
pyproject.toml
```

### 4.2 Maintainability Rationale for Package Structure

**Why this decomposition matters:** The existing mDeepFRI codebase (which this plan follows) has several tight couplings that create maintainability risks:

1. **`pipeline.py` (713 lines) is a God Module.** It imports from every other module, orchestrates all stages, and contains business logic for edge cases (e.g., PDB100 exemption from shrinking query, highquality_clust30 error filtering). Any change to any stage risks breaking the orchestrator. The fix: `pipeline.py` becomes a thin wiring layer that delegates to domain modules, each with a single responsibility.

2. **`mmseqs.py` (790 lines) conflates three concerns:** subprocess execution, result parsing, and query file management. The fix: split into `mmseqs_bindings.py` (subprocess calls — isolated, mockable), `query_file.py` (FASTA I/O), and `homolog_searcher.py` (orchestration).

3. **Logging is configured per-module with duplicate boilerplate.** Every module creates its own `logger`, `handler`, `formatter` with identical settings. The fix: configure logging once in `__init__.py` or `cli.py`; modules use `logging.getLogger(__name__)` only.

4. **The `predict.pyx` Cython file mixes two unrelated functions:** `seq2onehot` (encoding) and `Predictor` (inference). Changes to encoding (e.g., adding PLM embeddings) force recompilation of the predictor. The fix: separate into `_cython_onehot.pyx` and `predictor.py` (pure Python wrapping ONNX).

5. **Edge case handling is scattered.** Selenoprotein removal is in `mmseqs.py`, non-standard AA mapping is in `bio_utils.py`, header correction is in `mmseqs.py`, gzip/bgzip detection is in `utils.py`. A developer investigating a data quality bug must search multiple files. The fix: `query_file.py` owns all input sanitization; `amino_acid_mapping.py` owns all residue mapping; header correction is in `foldcomp_extractor.py` where it's used.

### 4.3 Interface Contracts Between Modules

Each module boundary must have an explicit, documented interface. This is the single most important maintainability decision — it determines whether a change to one module can silently break another.

```python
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
        Returns:
            SearchResult containing per-database hit lists and the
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
        Returns:
            Mapping from protein_id -> best AlignmentResult.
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
        """
        Returns:
            NxN binary contact map aligned to query, or None on failure.
        """
        ...

# prediction/predictor.py
class FunctionPredictor:
    """Runs ONNX inference for GO-term prediction."""

    def predict(
        self,
        sequence: str,
        contact_map: np.ndarray | None = None,
    ) -> list[Prediction]:
        """
        Uses GCN branch if contact_map is provided, CNN branch otherwise.
        Returns list of (go_term, go_name, score) above threshold.
        """
        ...
```

**Critical design rule:** Modules communicate via dataclasses and typed returns, never via shared mutable state. The current mDeepFRI code has a problematic pattern where `QueryFile` is mutated in place during shrinking query (`query_file.remove_sequences(all_hits)`). This means the search stage has a hidden side effect that the orchestrator depends on. The fix: `HomologSearcher.search()` returns a new `QueryFile` alongside results, making the data flow explicit.

### 4.4 CLI Design (Click-based)

```bash
# One-command setup
mdeepfri get-models -o ./weights -v 1.1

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
```

**Key CLI design decisions:**
- Multiple `-d` flags for hierarchical database search (`multiple=True`).
- Multiple `-p` flags for selecting prediction modes (mf, bp, cc, ec).
- `--skip-pdb` flag to bypass PDB100 (useful when PDB causes formatting issues).
- `--skip-matrix` saves ~200MB disk per run.
- `--overwrite` for regenerating corrupted databases.
- `--propagate-go-terms` for GO DAG propagation (downloads go-basic.obo automatically).
- `--debug/--no-debug` for verbose logging.
- CLI is a thin layer: it parses arguments, constructs domain objects, and calls `pipeline.run()`. Zero business logic in `cli.py`.

### 4.5 Output Format

**results.tsv** (tab-separated):
```
protein	network_type	prediction_mode	go_term	score	go_name	aligned	target_id	db_name	query_identity	query_coverage	target_coverage
UHGP_001	gcn	Molecular Function	GO:0005524	0.8234	ATP binding	True	3al6_D	pdb100	0.72	0.95	0.98
UHGP_002	cnn	Molecular Function	GO:0003824	0.3412	catalytic activity	False	nan	nan	nan	nan	nan
```

### 4.6 pyproject.toml Dependencies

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
dev = ["pytest>=7", "pytest-cov", "pytest-mock", "mypy", "ruff"]

[project.scripts]
mdeepfri = "mdeepfri.cli:main"

[build-system]
requires = ["setuptools>=80", "cython~=3.0", "archspec~=0.2.0"]
```

---

## 5. Interpretability

### 5.1 GradCAM Saliency Maps

The original DeepFRI includes a GradCAM implementation (`Predictor.py` lines 15-46) that computes per-residue importance scores for each predicted GO term.

**How it works:**
1. A `GradCAM` object wraps the model, extracting intermediate outputs from the `GCNN_concatenate` layer.
2. For each predicted GO term, compute gradients of the prediction with respect to the GCN concatenation layer output.
3. Weight the feature maps by mean gradient values (channel-wise).
4. Sum weighted feature maps to produce a per-residue heatmap.
5. Normalize to [0, 1] range.

**Implementation for ONNX models:**

ONNX Runtime does not natively support gradient computation. The recommended approach:

- **Primary**: Keep a lightweight PyTorch model instance solely for GradCAM. Load only when `--saliency` flag is set. This adds ~200MB memory but avoids ONNX gradient hacks.
- **Why PyTorch over TensorFlow**: PyTorch's `torch.autograd` is simpler for GradCAM than TF's `GradientTape`, and avoids pulling in the full TensorFlow dependency.
- **Lazy loading**: The `interpretability/gradcam.py` module imports `torch` only when called. Users who never request saliency never need PyTorch installed.

**Maintainability note:** GradCAM is isolated in `interpretability/` and has zero coupling to the main prediction path. The predictor module produces scores; the interpretability module consumes models and inputs independently. This means GradCAM can be upgraded (e.g., to Integrated Gradients, SHAP) without touching prediction code.

### 5.2 Biological Verification Outputs

For each prediction, output a verification package:

```json
{
  "protein_id": "UHGP_001",
  "go_term": "GO:0005524",
  "go_name": "ATP binding",
  "score": 0.8234,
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
      {"position": 147, "residue": "G", "importance": 0.88}
    ],
    "motif_match": "GxxGxK (P-loop NTPase motif)"
  }
}
```

### 5.3 Confidence Tiers

Based on Maranga et al. (2023) validation:

| Tier | Score Threshold | Coverage (estimated) | Concordance with eggNOG |
|------|----------------|---------------------|------------------------|
| High confidence | >= 0.5 | ~44% | ~73% |
| Standard quality | >= 0.2 | ~99% | ~70% |
| Low confidence | >= 0.1 | ~99.5% | < 70% |

### 5.4 Cross-Validation Against Known Annotations

For proteins with existing eggNOG/InterPro annotations, automatically report concordance:
```
UHGP_001: DeepFRI predicts GO:0005524 (ATP binding, score=0.82)
          eggNOG assigns: GO:0005524 (CONCORDANT)
          Pfam domain:   PF00069 (Protein kinase domain) - CONSISTENT
```

### 5.5 Saliency Map Visualization

```bash
mdeepfri visualize-saliency \
    --saliency-json results_MF_saliency_maps.json \
    --protein UHGP_001 \
    --output saliency_plot.html
```

Generate interactive HTML plots (plotly) showing per-residue importance scores mapped onto the sequence, with known functional motif/domain highlighting.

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

**Output**: TSV format compatible with R/pandas, GO enrichment tools (topGO, clusterProfiler), pathway analysis via GO-to-KEGG mapping.

### 6.3 Workflow Language Integration

**Nextflow module:**
```groovy
process mdeepfri_predict {
    container 'ghcr.io/bioinformatics-centre/mdeepfri:latest'
    cpus 8
    memory '32 GB'

    input:
    path fasta
    path weights
    path databases

    output:
    path "results/results.tsv", emit: predictions
    path "results/alignment_summary.tsv", emit: alignments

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
    shell:
        "mdeepfri predict-function -i {input.fasta} -o results/mdeepfri "
        "-w {input.weights} -d {input.db} -t {threads} --skip-matrix"
```

### 6.4 Container Support

```dockerfile
FROM python:3.12-slim
RUN pip install mdeepfri[cpu]
RUN mdeepfri get-models -o /models -v 1.1
ENTRYPOINT ["mdeepfri"]
```

GPU variant:
```dockerfile
FROM nvidia/cuda:12.1-runtime-ubuntu22.04
RUN pip install mdeepfri[gpu]
ENTRYPOINT ["mdeepfri"]
```

### 6.5 Programmatic API

```python
from mdeepfri.pipeline import Pipeline

pipeline = Pipeline(
    weights_dir="./weights",
    databases=["/path/to/afdb_swissprot_v4"],
    threads=8,
)
results = pipeline.run("proteins.fasta", output_dir="./results")
```

**Maintainability note:** The programmatic API is a thin wrapper over the same component graph that the CLI uses. There is exactly one code path for execution, reducing divergence risk between CLI and API usage.

---

## 7. Modularity: Architecture for Future PPI Extension

### 7.1 Module Dependency Graph

The architecture is organized as an acyclic dependency graph:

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

**Key property:** No circular dependencies. Each module depends only on types (dataclasses) from upstream modules, never on their implementations. This means any module can be replaced with an alternative implementation that satisfies the same type contract.

### 7.2 Extension Points for PPI Features

To add protein-protein interaction features, extend the input to the prediction layer:

**Current GCN input:**
- `A` (NxN): intra-protein contact map
- `S` (Nx26): one-hot encoded sequence

**Extended GCN input for PPI:**
- `A_intra` (NxN): intra-protein contact map (as before)
- `A_inter` (NxM): inter-protein contact map
- `S_query` (Nx26): query sequence one-hot
- `S_partner` (Mx26): partner sequence one-hot

**Implementation approach:**
1. Create a `PPIContactMap` type in `contact_map/types.py`.
2. Add a `PPIPredictor` class in `prediction/` that extends `FunctionPredictor` to accept dual-protein inputs.
3. The `pipeline.py` orchestrator adds an optional PPI step after single-protein annotation.

**Generic feature carrier pattern:**
```python
@dataclass
class ProteinFeatures:
    sequence: str
    contact_map: np.ndarray | None = None
    ppi_contact_map: np.ndarray | None = None
    partner_sequence: str | None = None
    embeddings: np.ndarray | None = None  # Future: PLM embeddings
```

This dataclass is the central extension mechanism. Adding a new feature type (e.g., PLM embeddings) requires: (1) add a field to `ProteinFeatures`, (2) add a provider module, (3) wire it in `pipeline.py`. No existing modules need modification.

### 7.3 Embedding Layer Extension

The current one-hot encoding (26-dim) could be augmented with PLM embeddings (ESM-2: 1280-dim, ProtTrans: 1024-dim). The original DeepFRI's mixing layer already supports this: `H_input = ReLU(H_LM * W_LM + X * W_X + b)`. Adding a new embedding source requires only a new weight matrix, but would require model retraining.

**Maintainability consideration:** Embedding computation is computationally expensive and has its own dependency tree (transformers, GPU memory). It must remain an optional module (`prediction/embeddings.py`) that is imported lazily and never required by the core pipeline.

---

## 8. Testing and Validation Approach

### 8.1 Testing Architecture

The modular decomposition in Section 4.2 exists primarily to enable testing. Each module boundary is a testing seam.

**Testing pyramid:**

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

### 8.4 Testability-Enabling Design Decisions

1. **External binaries are wrapped behind interfaces.** `mmseqs_bindings.py` wraps all MMseqs2 subprocess calls. In tests, mock this module — never spawn MMseqs2 in unit tests. Integration tests use real MMseqs2 with a tiny test database.

2. **Network calls are isolated.** `pdb_fetcher.py` wraps RCSB API calls. In tests, provide fixture PDB files. This prevents tests from being flaky due to network outages.

3. **Cython modules have pure-Python fallbacks for testing.** While `_cython_utils.pyx` is used in production, a `_python_utils.py` with identical signatures (but much slower) is used when Cython compilation is unavailable. This allows running the full test suite without a C compiler.

4. **No global state.** The current mDeepFRI codebase configures logging at module level with side effects on import. The fix: logging is configured once in `cli.py` and passed as configuration. Modules use `logging.getLogger(__name__)` with no handler setup.

5. **Deterministic outputs.** Given the same input, databases, and model version, the pipeline must produce identical results. Tests assert this by comparing against golden output files.

### 8.5 Validation Against Known Benchmarks

**8.5.1 CAFA Benchmark**
Test against CAFA benchmark proteins with known GO terms. Measure F-max, S-min, and per-ontology AUPR.

**8.5.2 Cross-Method Concordance**
For the UHGP 200K target, compare against eggNOG-mapper (expected ~70% concordance at standard quality), InterProScan domain-based annotations, and KEGG ortholog assignments.

**8.5.3 Score Calibration**
Verify that confidence tiers hold:
- High confidence (>= 0.5): ~73% concordance with eggNOG
- Standard quality (>= 0.2): ~70% concordance

### 8.6 Regression Tests

- Output reproducibility: same input must produce identical results.
- ONNX vs TensorFlow parity: outputs must match within 1e-5 tolerance.
- Version pinning: test against specific database versions to detect drift.

### 8.7 Performance Benchmarking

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
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 10 GB (models + PDB100 + afdb_swissprot_v4) |
| GPU | Not required (CPU ONNX Runtime) |
| Python | 3.11 or 3.12 |
| OS | Linux, macOS (ARM via onnxruntime, not onnxruntime-gpu) |

**Expected performance on 200K proteins:**
- With PDB100 + afdb_swissprot_v4: 24-48 hours
- CNN only (no databases): 6-12 hours (fastest but lowest quality)

### 9.2 Full Configuration (HPC/Workstation)

| Resource | Requirement |
|----------|-------------|
| CPU | 16+ cores (x86_64) |
| RAM | 64 GB recommended |
| Disk | 130 GB (all databases) |
| GPU | NVIDIA A100/V100/RTX 3090+, 8GB+ VRAM |

**Expected performance on 200K proteins:** 2-4 hours with full database hierarchy.

---

## 10. Maintainability Assessment

### 10.1 Tightly Coupled Components (Risks)

| Coupling | Risk | Mitigation |
|----------|------|------------|
| Pipeline orchestrator depends on all modules | Changes to any module signature break pipeline.py | Use typed interfaces (Section 4.3); pipeline depends on types, not implementations |
| Contact map alignment depends on alignment string format | If PyOpal changes its output format, Cython code breaks silently | `AlignmentResult` dataclass validates format invariants on construction |
| Database names are semantically meaningful | FoldComp header correction depends on database name containing "esm" | Encode database-specific behaviors in a `DatabaseProfile` enum rather than string matching |
| ONNX model input names are hardcoded | If model is retrained with different layer names, inference fails | Store input names in model metadata JSON (already done: `_model_params.json`) |
| 26-character alphabet ordering | Must exactly match training encoding; any change breaks all models | Freeze as a constant in `_cython_onehot.pyx`; validate at model load time by comparing against `_model_params.json` |

### 10.2 Decisions That Make Future Changes Expensive

1. **Cython for hot loops.** Cython provides 10-100x speedup for `pairwise_sqeuclidean` and `align_contact_map`, but creates build complexity (C compiler requirement, platform-specific wheels, debugging difficulty). **Mitigation:** Provide pure-Python fallbacks for correctness testing; use Cython only for the two identified hot loops; pre-build wheels for common platforms via CI.

2. **ONNX as the sole inference format.** Switching to a different runtime (e.g., TensorRT, PyTorch) would require changing `prediction/predictor.py` and potentially losing GradCAM compatibility. **Mitigation:** The `FunctionPredictor` interface hides the runtime choice; adding a PyTorch backend requires implementing one class, not refactoring the pipeline.

3. **MMseqs2 as external binary.** Bundling a compiled binary creates distribution challenges (platform detection, path resolution, version management). **Mitigation:** Wrap in `mmseqs_bindings.py` with explicit version checking and clear error messages when binary is missing.

### 10.3 Unclear Boundaries to Resolve Early

1. **Where does "search result" end and "alignment" begin?** MMseqs2 produces alignments, but PyOpal re-aligns for contact map transfer quality. The boundary: MMseqs2 results are treated as candidate lists only (identity/coverage for filtering), never used for contact map transfer. PyOpal alignment is the definitive alignment.

2. **Who owns the shrinking query logic?** It could be in `HomologSearcher` (knows about multi-database search) or in `pipeline.py` (knows about the overall workflow). **Decision:** `pipeline.py` owns shrinking query because it's a workflow optimization that crosses module boundaries. `HomologSearcher` takes a `QueryFile` and returns results without mutating it.

3. **Where do confidence tiers live?** Not in prediction (which produces raw scores), not in output (which formats results). **Decision:** Create an `output/scoring.py` module that maps raw scores to confidence tiers. This keeps the mapping configurable and testable independently.

### 10.4 Analyzability Improvements

1. **Every module has a single-paragraph docstring** explaining what it does, what it depends on, and what guarantees it provides.

2. **Data flow is explicit.** `pipeline.py` reads like a recipe:
```python
def run(self, input_fasta, output_dir):
    query = self.sequence_loader.load(input_fasta)
    search_results, remaining = self.searcher.search(query, self.databases)
    alignments = self.aligner.align(search_results)
    contact_maps = self.cmap_builder.build_all(alignments)
    predictions = self.predictor.predict_batch(query, contact_maps)
    self.assembler.write(predictions, output_dir)
```

3. **Error paths are documented.** Each method's docstring specifies what happens on failure (returns None, raises specific exception, logs and continues).

---

## 11. Implementation Sequencing

### Phase 1: Core Types and Foundations (Weeks 1-2)

**Dependencies: None**

1. **Define all interface types** (Week 1)
   - `ProteinFeatures`, `AlignmentResult`, `CAlphaCoordinates`, `DistanceMap`, `ContactMap`, `DatabaseSpec`, `SearchResult`, `Prediction` dataclasses
   - Pure Python, zero dependencies, exhaustively tested
   - This is the module contract — get it right before writing implementations

2. **ONNX model conversion** (Week 1)
   - Convert TensorFlow HDF5 models to ONNX format
   - Validate output parity (tolerance 1e-5) for all 4 modes (MF, BP, CC, EC) and both branches (GCN, CNN)

3. **Cython acceleration modules** (Week 2)
   - `_cython_onehot.pyx`: seq2onehot with char_map[256] lookup table
   - `_cython_utils.pyx`: pairwise_sqeuclidean and align_contact_map with bounds checking
   - Pure-Python fallbacks for both
   - Build system setup with setuptools + Cython

4. **Contact map types** (Week 2)
   - `CAlphaCoordinates`, `DistanceMap`, `ContactMap` classes with validation
   - Structure loading via biotite
   - Non-standard amino acid substitution table (193 entries)

### Phase 2: Search & Alignment Modules (Weeks 3-5)

**Dependencies: Phase 1 types**

5. **MMseqs2 integration** (Week 3-4)
   - `query_file.py`: FASTA loading, selenoprotein removal, length filtering
   - `mmseqs_bindings.py`: createdb, createindex, search, convertalis
   - `homolog_searcher.py`: orchestration with result filtering
   - Mock-based unit tests for all subprocess calls

6. **FoldComp database management** (Week 4)
   - `database/manager.py` with idempotent checks
   - `database/types.py` with DatabaseSpec
   - ESM header correction, suffix sniffing, PDB100 auto-download

7. **PyOpal alignment** (Week 4-5)
   - `alignment/engine.py`: VTML80 scoring, two-pass alignment, parallel processing
   - `alignment/result.py`: AlignmentResult with format validation

8. **Integration test suite** (Week 5)
   - End-to-end: FASTA -> search -> align -> contact map -> predict
   - Test with 100 UHGP proteins
   - Test all failure recovery paths

### Phase 3: Pipeline Orchestration & CLI (Weeks 5-7)

**Dependencies: Phase 1 + Phase 2**

9. **Pipeline orchestrator** (Week 5-6)
   - Thin wiring layer connecting all modules
   - Shrinking query logic (pipeline owns this)
   - Length-sorted batching
   - Model memory management

10. **CLI implementation** (Week 6-7)
    - Click-based, thin dispatch to pipeline
    - All parameter defaults and validation
    - Progress bars, logging, error handling

11. **Packaging** (Week 7)
    - pyproject.toml, platform-specific extras
    - Bundled binaries, Docker/Singularity containers

### Phase 4: Interpretability & Workflow Integration (Weeks 7-9)

**Dependencies: Phase 3**

12. **GradCAM saliency** (Week 7-8)
    - Lazy PyTorch import for gradient computation
    - JSON output, top-residue extraction, motif matching

13. **GO-term propagation** (Week 8)
    - True-path rule via obonet, auto-download go-basic.obo

14. **Workflow integration** (Week 8-9)
    - Nextflow, Snakemake, WDL templates
    - Programmatic Python API

15. **Validation suite** (Week 9)
    - CAFA benchmark, cross-method concordance, score calibration

### Phase 5: Production Hardening (Weeks 9-10)

**Dependencies: Phase 4**

16. **Error handling hardening**
    - All edge cases from Section 1.5
    - Resume capability for interrupted runs
    - Disk space pre-checks

17. **Documentation**
    - User guide, developer guide, API reference
    - Troubleshooting guide (PDB failures, FoldComp issues)

18. **Final validation on UHGP 200K**
    - Full run, performance measurement, quality assessment
    - Comparison with published results (Maranga et al.)
