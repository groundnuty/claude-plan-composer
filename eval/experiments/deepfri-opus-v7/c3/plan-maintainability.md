# Plan

## Scalability Plan for DeepFRI Protein Function Prediction — Maintainability Focus

### Executive Summary

This plan transforms DeepFRI from a single-protein annotation tool into a metagenomics-scale pipeline (200K+ proteins from UHGP) while prioritizing **maintainability**: clean stage separation, swappable components, extensible database abstractions, and independently testable modules. The architecture follows the proven mDeepFRI approach — hierarchical MMseqs2 search, FoldComp-compressed structure databases, PyOpal alignment, contact map transfer, and ONNX inference — but restructures the pipeline around explicit interfaces between stages so that each can be upgraded, tested, or replaced without cascading changes.

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 Problem Analysis

The original DeepFRI requires a protein 3D structure (PDB format) to construct a C-alpha contact map (NxN binary matrix, thresholded at 6 Å) for GCN input. Most metagenomic proteins lack experimental structures. Computing structures de novo via AlphaFold2 or ESMFold for 200K proteins is prohibitively expensive (~280–700 GPU-hours for AlphaFold2).

### 1.2 Tiered Strategy: Homolog-Based Structure Transfer

The core insight from mDeepFRI (Maranga et al. 2023) is that **the query protein's own structure is not needed** — a structural homolog's contact map can be transferred via sequence alignment. This achieves 99% annotation coverage versus 12% for orthology-only methods.

**Tier 1: Experimental structures (PDB100)**
- Search query sequences against PDB100 using MMseqs2 (sensitivity=5.7, e-value ≤ 1e-3)
- Filter hits: sequence identity ≥ 50%, query and target coverage ≥ 90%
- Keep top-5 hits per query by bitscore; PyOpal selects the best alignment
- Expected coverage: ~5% of UHGP proteins
- Rationale: Experimental structures are highest evidence; PDB100 is always searched first

**Tier 2: AlphaFold DB predicted structures (afdb_swissprot_v4)**
- Search remaining unaligned queries against AlphaFold SwissProt (FoldComp-compressed)
- Same MMseqs2 parameters as Tier 1
- Expected additional coverage: ~40–55% of UHGP proteins
- Rationale: AlphaFold SwissProt predictions are high-confidence (median pLDDT > 80)

**Tier 3: ESMFold Atlas / clustered high-quality structures (highquality_clust30)**
- Search remaining unaligned queries against high-quality clustered predictions
- Expected additional coverage: ~20–35% of UHGP proteins
- Rationale: ESMFold covers more taxonomic diversity for microbial proteins

**Tier 4: CNN fallback (sequence-only)**
- Proteins without structural homologs above 50% identity / 90% coverage are annotated using DeepFRI's CNN branch
- CNN takes only the one-hot encoded sequence (Nx26 matrix) — no contact map required
- Biological justification: Gligorijević et al. 2021 Fig. 2a shows LSTM-LM features carry the largest weight; CNN still provides useful annotations though less specific

### 1.3 Shrinking Query Mechanism

Adopt the mDeepFRI "shrinking query" optimization (pipeline.py lines 258–265): after searching each database, sequences that found hits are removed from the query set for subsequent databases. PDB100 is **exempted** because its structures have a ~10% contact map failure rate due to PDB formatting inconsistencies, so those proteins must fall through to predicted structure databases.

**Maintainability concern — correctness as databases are added:** The shrinking query mechanism operates on a `QueryFile` object whose `remove_sequences` method mutates internal state. When new databases are added to the hierarchy, the correctness invariant is: *a protein removed after database N must never be searched against database N+1*. This invariant is currently enforced by a name check (`if 'pdb100' not in db.name`). See Section 3.3 for the abstraction that makes this extensible.

### 1.4 Contact Map Alignment from Homolog to Query

For each query with a structural homolog:
1. Extract C-alpha coordinates from the homolog structure (biotite for PDB/mmCIF, FoldComp decompression for predicted structures)
2. Compute contact map from C-alpha coordinates at 6 Å threshold (Cython-optimized `pairwise_sqeuclidean` in contact_map_utils.pyx)
3. Sparsify contact map via `np.argwhere(cmap == 1)`
4. Align contact map from target to query using gapped alignment strings from PyOpal (Cython `align_contact_map` with `generated_contacts=2` gap-fill heuristic)
5. Result: query-length NxN binary contact map suitable for GCN input

### 1.5 Handling Known Hard Problems

Based on mDeepFRI's documented failure modes:

- **PDB formatting inconsistencies (~10% failure rate)**: Catch `IndexError` during `align_contact_map`, log warning, fall through to predicted structure databases or CNN
- **FoldComp header inconsistencies**: ESM databases require `sed` header correction (mmseqs.py lines 772–776); database names must NOT be renamed
- **Broken structures in highquality_clust30**: Pre-filter using known error ID list (`highquality_clust30_error_ids.pkl`)
- **Non-standard amino acids**: Use 193-entry substitution table from OpenMM/pdbfixer (bio_utils.py lines 48–193), e.g., MSE→MET, HYP→PRO
- **Selenoproteins**: Remove sequences containing selenocysteine (U) before alignment, as U is not in PyOpal's alphabet
- **UniProt header parsing**: Detect pipe-delimited format (`sp|P12345|PROT_HUMAN`), use accession as sequence ID
- **Gzip vs bgzip**: pysam's FastaFile requires bgzip; silently re-encode standard gzip via `tabix_compress`

---

## 2. Strategies for Leveraging Protein Structures for Novel Microbial Targets

### 2.1 Hierarchical FoldComp Database Strategy

Instead of computing structures de novo, leverage existing predicted structure databases compressed with FoldComp (~20x compression):

| Database | Coverage | Quality | Size (compressed) |
|----------|----------|---------|-------------------|
| PDB100 (ColabFold) | ~200K experimental chains | Gold standard | ~2 GB |
| afdb_swissprot_v4 | ~540K AlphaFold structures | High (pLDDT > 80 median) | ~3 GB |
| highquality_clust30 | Clustered high-quality subset | High | ~8 GB |
| esmatlas_v2023_02 | ~770M ESMFold structures | Variable | ~100+ GB |

**Recommended database order for UHGP gut microbiome proteins:** PDB100 → afdb_swissprot_v4 → highquality_clust30. This ordering maximizes quality-per-search-cost.

### 2.2 Identity Threshold Justification

The 50% identity threshold is the point where DeepFRI's GCN branch provides meaningful improvement over CNN-only. Below this threshold, alignment quality degrades and transferred contact maps may be misleading. The 90% coverage threshold ensures the structural homolog covers nearly the full protein, preventing partial contact maps.

The research team's benchmarks explored "near-twilight" identity bins (0.3–0.5), finding that even at lower identity, contact map transfer correlates with predicted structures. A future iteration could lower the identity threshold to 0.3 with an additional quality check (e.g., pLDDT > 70 for the template structure).

### 2.3 Database Selection for Novel Microbial Targets

For gut microbiome proteins from UHGP, many targets will be from poorly characterized taxa:
1. PDB100 for proteins with close experimental homologs
2. AlphaFold SwissProt for proteins from well-studied organisms (Bacteroides, E. coli, etc.)
3. highquality_clust30 for truly novel proteins from uncultured organisms
4. CNN fallback for proteins with no detectable structural homologs — the "dark matter" proteins that DeepFRI can still annotate (Maranga et al. showed 99% coverage at score ≥ 0.2)

---

## 3. Maintainability Architecture: Stage Separation and Extensibility

This section addresses the core maintainability questions: how cleanly stages are separated, how components can be swapped, and how the architecture handles coupling between database conventions and pipeline logic.

### 3.1 Pipeline Stage Interfaces

The pipeline is decomposed into five stages, each communicating through explicit, typed data contracts:

```
Stage 1: Search      → produces SearchResult
Stage 2: Align       → produces AlignmentResult
Stage 3: ContactMap  → produces ContactMapResult
Stage 4: Predict     → produces PredictionResult
Stage 5: Output      → produces results.tsv, alignment_summary.tsv
```

**Formal data contracts (Python dataclasses/protocols):**

```python
@dataclass(frozen=True)
class SearchHit:
    query_id: str
    target_id: str
    identity: float
    query_coverage: float
    target_coverage: float
    evalue: float
    bitscore: float
    database_name: str

@dataclass
class SearchResult:
    hits: Dict[str, List[SearchHit]]  # query_id -> top-k hits
    unmatched_queries: Set[str]

@dataclass
class AlignmentResult:
    query_name: str
    query_sequence: str  # ungapped
    target_name: str
    target_sequence: str  # ungapped
    gapped_query: str
    gapped_target: str
    query_identity: float
    query_coverage: float
    target_coverage: float
    db_name: str
    coords: Optional[np.ndarray] = None  # C-alpha coordinates

@dataclass(frozen=True)
class ContactMapResult:
    alignment: AlignmentResult
    contact_map: Optional[np.ndarray]  # NxN binary, None if alignment failed

@dataclass
class PredictionResult:
    protein_id: str
    network_type: str  # "gcn" or "cnn"
    mode: str  # "mf", "bp", "cc"
    go_terms: List[Tuple[str, str, float]]  # (GO ID, name, score)
    alignment_info: Optional[AlignmentResult]
```

**Key maintainability property:** Each stage depends ONLY on the output dataclass of the previous stage, never on the implementation details. This means:
- MMseqs2 can be replaced with Foldseek without changing alignment or prediction code
- PyOpal can be replaced with any aligner that produces `AlignmentResult`
- The contact map alignment strategy can be swapped without touching the predictor
- The predictor can be tested with synthetic `ContactMapResult` objects

### 3.2 Swappable Contact Map Alignment Strategy

The current contact map alignment uses Cython `align_contact_map` with `generated_contacts=2` heuristic. To enable swapping this without cascading changes:

**Define a `ContactMapAligner` protocol:**

```python
from typing import Protocol

class ContactMapAligner(Protocol):
    def align(self, alignment: AlignmentResult,
              threshold: float,
              generated_contacts: int) -> ContactMapResult:
        """Produce a query-sized contact map from a structural homolog alignment."""
        ...
```

**Current implementation — `CythonContactMapAligner`:**
```python
class CythonContactMapAligner:
    def align(self, alignment: AlignmentResult,
              threshold: float = 6.0,
              generated_contacts: int = 2) -> ContactMapResult:
        coords = CAlphaCoordinates(alignment.target_name, alignment.coords)
        cmap = coords.calculate_contact_map(threshold=threshold)
        sparse_cmap = cmap.sparsify()
        try:
            aligned_cmap = align_contact_map(
                alignment.gapped_query,
                alignment.gapped_target,
                sparse_cmap,
                generated_contacts=generated_contacts)
            return ContactMapResult(alignment=alignment, contact_map=aligned_cmap)
        except IndexError:
            logger.warning("Contact map alignment failed for %s", alignment.query_name)
            return ContactMapResult(alignment=alignment, contact_map=None)
```

**Alternative implementations could include:**
- `FoldseeekContactMapAligner` — using Foldseek's structural alignment directly
- `ESMFoldContactMapAligner` — computing contact maps from ESMFold embeddings
- `PrecomputedContactMapAligner` — loading pre-computed contact maps from disk

The predictor never interacts with the aligner — it only sees `ContactMapResult.contact_map`.

### 3.3 Extensible Structure Database Abstraction

**Problem:** The current codebase has tight coupling between FoldComp database naming conventions and header-correction logic. ESM databases require `sed` header correction (mmseqs.py line 772–776). The `highquality_clust30` database has a hardcoded error ID blocklist (pipeline.py line 431–443). Database names must not be renamed. Adding a new database (e.g., AlphaFold v5, ColabFold v2) requires modifying search internals.

**Solution — `StructureDatabase` abstraction:**

```python
from abc import ABC, abstractmethod
from dataclasses import dataclass
from pathlib import Path
from typing import Optional, Set

@dataclass
class DatabaseConfig:
    """Per-database configuration that encapsulates all database-specific quirks."""
    name: str
    foldcomp_path: Path
    header_correction: Optional[str] = None  # sed command, or None
    error_ids_path: Optional[Path] = None    # blocklist pickle, or None
    suffix_sniff_required: bool = False
    allows_shrinking_query: bool = True       # False for PDB100
    evidence_tier: int = 1                    # 1=experimental, 2=predicted high, 3=predicted variable

class StructureDatabaseRegistry:
    """Registry of known database configurations.

    Adding a new database requires ONLY adding an entry here — no changes
    to search, alignment, or prediction code.
    """

    _KNOWN_DATABASES = {
        "pdb100": DatabaseConfig(
            name="pdb100",
            foldcomp_path=Path("pdb100"),
            allows_shrinking_query=False,  # PDB has 10% failure rate
            evidence_tier=1,
        ),
        "afdb_swissprot_v4": DatabaseConfig(
            name="afdb_swissprot_v4",
            foldcomp_path=Path("afdb_swissprot_v4"),
            evidence_tier=2,
        ),
        "highquality_clust30": DatabaseConfig(
            name="highquality_clust30",
            foldcomp_path=Path("highquality_clust30"),
            error_ids_path=Path("assets/highquality_clust30_error_ids.pkl"),
            evidence_tier=2,
        ),
        "esmatlas_v2023_02": DatabaseConfig(
            name="esmatlas_v2023_02",
            foldcomp_path=Path("esmatlas_v2023_02"),
            header_correction=r"sed -i 's/^>\(ESMFOLD V0 PREDICTION FOR \)\(.*\)/>\2/'",
            evidence_tier=3,
        ),
    }

    @classmethod
    def get_config(cls, db_name: str) -> DatabaseConfig:
        """Look up database config by name. Unknown databases get default config."""
        if db_name in cls._KNOWN_DATABASES:
            return cls._KNOWN_DATABASES[db_name]
        # Extensibility: unknown databases get safe defaults
        return DatabaseConfig(
            name=db_name,
            foldcomp_path=Path(db_name),
            evidence_tier=3,
        )

    @classmethod
    def register(cls, config: DatabaseConfig):
        """Register a new database configuration at runtime."""
        cls._KNOWN_DATABASES[config.name] = config
```

**How this addresses the maintainability questions:**

1. **FoldComp naming conventions vs ESM header-correction:** The `header_correction` field in `DatabaseConfig` encapsulates the per-database sed command. When a new database is added (e.g., future AlphaFold v5 with a different header format), only a new `DatabaseConfig` entry is needed — no modification to `extract_fasta_foldcomp` internals.

2. **Error ID blocklists:** The `error_ids_path` field encapsulates the per-database blocklist. Adding a new database with known broken structures requires only a new pickle file and a config entry.

3. **Shrinking query correctness:** The `allows_shrinking_query` boolean replaces the fragile `if 'pdb100' not in db.name` string check. When a new database is added, the developer explicitly declares whether it supports query shrinking. The pipeline code becomes:

```python
for db in databases:
    hits = search(query_file, db)
    config = StructureDatabaseRegistry.get_config(db.name)
    if config.allows_shrinking_query:
        query_file.remove_sequences(hits)
```

This is verifiable by inspection: the invariant "does this database support shrinking?" is a declarative property, not a runtime string match.

### 3.4 Independently Testable GCN/CNN Predictor

The dual-branch predictor (predict.pyx) selects GCN or CNN based on whether a contact map exists. To make this testable in isolation from the alignment pipeline:

**Predictor interface:**

```python
class DeepFRIPredictor:
    """ONNX-based predictor that handles both GCN and CNN branches."""

    def __init__(self, weights_path: str, mode: str, threads: int = 1):
        self._load_gcn_model(weights_path, mode)
        self._load_cnn_model(weights_path, mode)

    def predict_with_structure(self, sequence: str, contact_map: np.ndarray) -> np.ndarray:
        """GCN branch: sequence + contact map → prediction vector."""
        S = seq2onehot(sequence).reshape(1, -1, 26).astype(np.float32)
        A = contact_map.reshape(1, contact_map.shape[0], contact_map.shape[1]).astype(np.float32)
        return self.gcn_session.run(None, {
            self.gcn_input_names[0]: A,
            self.gcn_input_names[1]: S
        })[0][:, :, 0].reshape(-1)

    def predict_sequence_only(self, sequence: str) -> np.ndarray:
        """CNN branch: sequence only → prediction vector."""
        S = seq2onehot(sequence).reshape(1, -1, 26).astype(np.float32)
        return self.cnn_session.run(None, {
            self.cnn_input_names[0]: S
        })[0][:, :, 0].reshape(-1)
```

**Testing in isolation:**
```python
def test_gcn_predictor_known_protein():
    predictor = DeepFRIPredictor("weights/", mode="mf")
    # Synthetic 100-residue contact map (identity matrix + nearest neighbors)
    cmap = np.eye(100, dtype=np.float32)
    for i in range(99):
        cmap[i, i+1] = cmap[i+1, i] = 1
    sequence = "M" + "A" * 98 + "K"
    result = predictor.predict_with_structure(sequence, cmap)
    assert result.shape == (predictor.num_go_terms,)
    assert np.all(result >= 0) and np.all(result <= 1)

def test_cnn_predictor_known_protein():
    predictor = DeepFRIPredictor("weights/", mode="mf")
    sequence = "MSKGEELFTGVVPILVELDGDVNGHKFSVSGEGEGDATYG"
    result = predictor.predict_sequence_only(sequence)
    assert result.shape == (predictor.num_go_terms,)
```

No alignment pipeline, no database search, no FoldComp — the predictor is tested purely on its own inputs.

### 3.5 Scoring Matrix and GO Ontology Upgrade Strategy

**Scoring matrix (currently VTML80):**
The scoring matrix is used by PyOpal for pairwise alignment (alignment.py). It is passed as a parameter (`scoring_matrix: str = "VTML80"`) through the CLI → pipeline → alignment chain.

**Upgrade strategy:**
1. The scoring matrix name is a CLI parameter (`--scoring-matrix`), not hardcoded
2. PyOpal accepts any `ScoringMatrix` from the `scoring_matrices` package
3. To upgrade from VTML80 to e.g. VTML200: change the CLI default
4. **Validation scope:** Only the alignment stage needs revalidation. The contact map alignment stage is unaffected (it operates on gapped alignment strings, not scores). The predictor is unaffected (it receives contact maps, not alignments).

**Concrete revalidation protocol for scoring matrix change:**
```bash
# 1. Run alignment with old and new matrix on 1000 test proteins
mdeepfri search-databases -i test_1000.fasta -o old/ --scoring-matrix VTML80
mdeepfri search-databases -i test_1000.fasta -o new/ --scoring-matrix VTML200

# 2. Compare alignment identity distributions
python compare_alignments.py old/alignment_summary.tsv new/alignment_summary.tsv

# 3. End-to-end prediction comparison (should be done but is NOT a blocker)
mdeepfri predict-function -i test_1000.fasta -o old_pred/ --scoring-matrix VTML80
mdeepfri predict-function -i test_1000.fasta -o new_pred/ --scoring-matrix VTML200
python compare_predictions.py old_pred/results.tsv new_pred/results.tsv
```

**GO ontology upgrade (obonet/true-path propagation):**
The GO ontology is loaded from `go-basic.obo` via `obonet` and `networkx` in `go_propagation.py`. The ontology version is determined by the download date.

**Upgrade strategy:**
1. GO propagation is an **optional post-processing step** (`--propagate-go-terms` flag)
2. The core predictions are independent of the ontology version — they output raw GO term IDs and scores
3. GO propagation operates only on the results TSV, adding parent terms
4. **Validation scope:** Only the propagation module needs revalidation. Compare propagated term sets before and after ontology update.

**Concrete revalidation protocol for GO ontology update:**
```bash
# 1. Download new and old OBO files
wget -O go-basic-old.obo "https://release.geneontology.org/2024-01-17/ontology/go-basic.obo"
wget -O go-basic-new.obo "https://release.geneontology.org/2025-01-15/ontology/go-basic.obo"

# 2. Run propagation with both versions on existing results
python go_propagation.py --obo go-basic-old.obo --input results.tsv --output propagated_old.tsv
python go_propagation.py --obo go-basic-new.obo --input results.tsv --output propagated_new.tsv

# 3. Diff: report added/removed GO terms, changed is_a/part_of relationships
python compare_go_propagation.py propagated_old.tsv propagated_new.tsv
```

Key insight: Because GO propagation is a separate, optional step that operates on finalized predictions, upgrading the ontology never requires rerunning the computationally expensive search/alignment/inference pipeline.

---

## 4. Inference Optimization for Processing 200K+ Proteins

### 4.1 TensorFlow to ONNX Conversion

The original DeepFRI uses TensorFlow for both training and inference. Convert to ONNX:

1. Export trained TF models (GCN and CNN, for MF/BP/CC/EC) to SavedModel format
2. Convert via `tf2onnx`: `python -m tf2onnx.convert --saved-model ./model --output model.onnx --opset 13`
3. Inference via `onnxruntime` (CPU) or `onnxruntime-gpu` (CUDA)
4. Automatic CUDA detection: provider order `["CUDAExecutionProvider", "CPUExecutionProvider"]`

**Measured speedup: 2–12x** over TensorFlow inference.

**ONNX numerical fidelity validation:** Before deploying converted models, validate that ONNX outputs match TF outputs within tolerance:
```python
def validate_onnx_fidelity(tf_model, onnx_session, test_proteins, atol=1e-5):
    for seq, cmap in test_proteins:
        tf_pred = tf_model([cmap, seq], training=False).numpy()
        onnx_pred = onnx_session.run(None, {"cmap": cmap, "seq": seq})[0]
        assert np.allclose(tf_pred, onnx_pred, atol=atol), \
            f"ONNX divergence: max diff = {np.abs(tf_pred - onnx_pred).max()}"
```

Special attention to edge-case proteins near the score threshold of 0.1, where numerical divergence could change inclusion/exclusion decisions.

### 4.2 Batch Processing Optimizations

**Sort by sequence length before prediction** (pipeline.py lines 528–532):
- Both aligned (GCN) and unaligned (CNN) protein sets are sorted by sequence length
- This ensures proteins of similar size are processed consecutively, improving ONNX inference efficiency

**Per-protein inference with model reuse:**
- The Predictor processes proteins one at a time via `forward_pass()` but reuses the loaded ONNX session
- Models are loaded per-mode (MF, BP, CC) and deleted after use (`del gcn`, `del cnn`) to free memory
- Thread control: both `intra_op_num_threads` and `inter_op_num_threads` set to user-specified count

**Chunk-based processing for memory management:**
- For 200K proteins, process in chunks of 10,000–50,000
- Write intermediate results to disk between chunks
- Use `--skip-matrix` flag to avoid writing full prediction matrices (can exceed 50MB per ontology mode)

### 4.3 Parallelism Strategy

| Component | Parallelism | Implementation |
|-----------|-------------|----------------|
| MMseqs2 search | `--threads` parameter | Built-in MMseqs2 parallelism |
| PyOpal alignment | `multiprocessing.Pool` | alignment.py line 314 |
| Contact map alignment | `multiprocessing.Pool` | pipeline.py line 479 |
| Cython pairwise distance | `prange` (OpenMP) | contact_map_utils.pyx |
| PDB structure fetching | `multiprocessing.Pool` | pdb.py line 144 |
| ONNX inference | `intra_op_num_threads` | predict.pyx lines 63–65 |

**Thread coordination to avoid oversubscription:** When `multiprocessing.Pool(threads)` spawns workers and each worker calls Cython code with OpenMP `prange`, the total thread count can exceed available cores. Mitigation: set `OMP_NUM_THREADS=1` when using multiprocessing pools, so parallelism is at the process level only. The CLI should set this environment variable before spawning pools.

### 4.4 GPU Memory Management

- Single DeepFRI ONNX instance requires ~2 GB VRAM
- CUDA provider options: `{"cudnn_conv_algo_search": "DEFAULT"}` (predict.pyx lines 67–70)
- Models processed sequentially per ontology mode; memory freed between modes

### 4.5 Performance Targets

| Configuration | Hardware | 200K proteins | Per-protein |
|---------------|----------|---------------|-------------|
| **Minimal** | Laptop, 4 cores, no GPU, 16 GB RAM | ~24–48 hours | ~0.4–0.9 sec |
| **Standard** | Workstation, 16 cores, no GPU, 64 GB RAM | ~6–12 hours | ~0.1–0.2 sec |
| **Full** | HPC node, 32 cores, 1 GPU (A100), 128 GB RAM | ~2–4 hours | ~0.04–0.07 sec |

Bottleneck breakdown (approximate for 200K proteins on standard hardware):
- MMseqs2 search: ~30% of wall time
- PyOpal alignment + contact map alignment: ~25%
- Structure extraction from FoldComp: ~15%
- ONNX inference: ~20%
- I/O and formatting: ~10%

---

## 5. CLI and Packaging Design for Biologist End-Users

### 5.1 Installation

Target: `pip install mdeepfri && mdeepfri predict-function -i proteins.fasta -o results/`

**Package structure:**
```
mdeepfri/
├── __init__.py
├── cli.py              # Click-based CLI (main entry point)
├── pipeline.py          # Orchestration logic
├── alignment.py         # PyOpal alignment
├── bio_utils.py         # Structure loading, coordinate extraction
├── contact_map.py       # Contact map classes
├── contact_map_utils.pyx # Cython-optimized contact map operations
├── database.py          # FoldComp database management + registry
├── mmseqs.py            # MMseqs2 bindings
├── predict.pyx          # Cython ONNX predictor
├── pdb.py               # PDB100 handling
├── go_propagation.py    # GO-term true-path propagation
├── utils.py             # Shell commands, FASTA I/O
└── assets/
    └── highquality_clust30_error_ids.pkl
```

**Dependencies:**
- Python >= 3.11, < 3.13
- Click ~= 8.0, numpy ~= 2.3, biotite >= 1.3, pysam >= 0.18
- pyopal ~= 0.7, foldcomp (latest), onnxruntime (CPU) or onnxruntime-gpu (GPU, Linux x86_64)
- obonet >= 0.3, networkx >= 2.6, tqdm
- Build: setuptools >= 80, cython ~= 3.0, archspec ~= 0.2.0

**External binaries:** MMseqs2 and FoldComp, auto-installed at `{package_root}/../mmseqs/bin/mmseqs` and `{package_root}/../foldcomp_bin`.

### 5.2 CLI Design (Click-based)

```bash
# Complete workflow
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

# Search databases only (for pipeline integration)
mdeepfri search-databases \
  -i proteins.fasta \
  -o search_results/ \
  -d /path/to/afdb_swissprot_v4 \
  -t 16

# Compute contact maps from structures
mdeepfri make-cmaps -i structures/ -o cmaps/ -t 6.0
```

**Key CLI parameters and defaults:**

| Parameter | Default | Purpose |
|-----------|---------|---------|
| `-s` / `--mmseqs-sensitivity` | 5.7 | MMseqs2 search sensitivity (range 1.0–7.5) |
| `--mmseqs-min-identity` | 0.5 | Minimum sequence identity |
| `--mmseqs-min-coverage` | 0.9 | Minimum query/target coverage |
| `--mmseqs-max-evalue` | 0.001 | Maximum e-value |
| `--top-k` | 5 | Top hits to retain per query |
| `-t` / `--threads` | 1 | Thread count |
| `--skip-pdb` | False | Skip PDB100 search |
| `--skip-matrix` | False | Save disk space |
| `--scoring-matrix` | VTML80 | PyOpal scoring matrix |
| `--propagate-go-terms` | False | GO true-path propagation |
| `-a` / `--angstrom-contact-thresh` | 6.0 | Contact map distance threshold |
| `--generate-contacts` | 2 | Gap-fill contacts during alignment |

**User experience:** Full help on error, tqdm progress bars, timestamped logging, `--debug` flag, version via `importlib.metadata`.

### 5.3 Quick-Start for Biologists

```bash
pip install mdeepfri
mdeepfri get-models -o ~/mdeepfri_weights/ -v 1.1

# Minimal (PDB100 only + CNN fallback)
mdeepfri predict-function \
  -i my_proteins.fasta -o my_results/ \
  -w ~/mdeepfri_weights/ -p mf -p bp -p cc -t 4

# Full (with AlphaFold databases for higher coverage)
mdeepfri predict-function \
  -i my_proteins.fasta -o my_results/ \
  -w ~/mdeepfri_weights/ \
  -d ~/databases/afdb_swissprot_v4 \
  -d ~/databases/highquality_clust30 \
  -p mf -p bp -p cc -t 8 --skip-matrix
```

---

## 6. Interpretability: Making GCN Predictions Biologically Meaningful

### 6.1 GradCAM Saliency Maps

DeepFRI includes GradCAM adapted for GCNs (Predictor.py `GradCAM` class):
1. Build gradient model from inputs to GCNN_concatenate layer output
2. For each predicted GO term, compute gradients of prediction with respect to feature map
3. Weight feature map channels by mean gradients (global average pooling)
4. Sum weighted feature maps for per-residue activation score
5. Normalize to [0, 1]

**Output:** Per-residue saliency vector indicating which residues drive each GO term prediction. High-activation residues correspond to functional sites — binding pockets, catalytic residues, interaction interfaces.

### 6.2 Two-Tier Interpretability at Scale

GradCAM requires gradient computation per GO term per protein — expensive at 200K scale.

**Tier 1 — Lightweight (always computed):**
- Prediction score per GO term (threshold ≥ 0.1 for inclusion, ≥ 0.5 for significant)
- Network type used (GCN vs CNN)
- Alignment metadata: target ID, database name, sequence identity, coverage
- Information content (IC) of predicted GO terms

**Tier 2 — Deep interpretability (on-demand):**
- GradCAM saliency maps for high-scoring predictions (score ≥ 0.5) or user-selected proteins
- Configurable via `--saliency --saliency-top-n 100`
- Requires TF model (not ONNX) — saliency is a post-hoc analysis step

### 6.3 Verification Features for Biologists

**a) Cross-reference with known annotations:** Compare against eggNOG-mapper; report concordance rate (~70% at score ≥ 0.2, ~73% at score ≥ 0.5 per Maranga et al.)

**b) Confidence stratification:**
- Score ≥ 0.5: "High confidence"
- Score 0.2–0.5: "Standard quality"
- Score 0.1–0.2: "Low confidence"

**c) Structural evidence reporting:** For GCN predictions, report structural template (PDB ID / AlphaFold accession), sequence identity, and database source

**d) GO term propagation:** True-path rule via obonet/networkx (`--propagate-go-terms`)

**e) IC reporting:** Information content per GO term based on UniProt frequency

### 6.4 Visualization

- PyMOL script (viz_gradCAM.py pattern: alter B-factor column with saliency values)
- Heatmap images (seaborn)
- Window-averaged saliency (default window=3)

---

## 7. Integration with Existing Bioinformatics Annotation Workflows

### 7.1 Output Format

**Primary output: `results.tsv`** (tab-delimited)
```
protein  network_type  prediction_mode  go_term  score  go_name  aligned  target_id  db_name  query_identity  query_coverage  target_coverage
```

Directly parseable by standard bioinformatics tools; joinable with eggNOG-mapper output on protein ID.

**Secondary outputs:** `alignment_summary.tsv`, `prediction_matrix_{mode}.tsv` (optional), `results_propagated.tsv` (optional).

### 7.2 Nextflow/Snakemake Integration

```nextflow
process deepfri_annotate {
    container 'quay.io/mdeepfri/mdeepfri:latest'
    input: path proteins_fasta; path weights_dir; path db_swissprot
    output: path "results/results.tsv", emit: annotations
    script:
    """
    mdeepfri predict-function \
      -i ${proteins_fasta} -o results/ -w ${weights_dir} \
      -d ${db_swissprot} -p mf -p bp -p cc \
      -t ${task.cpus} --skip-matrix
    """
}
```

### 7.3 Workflow Positioning

```
Raw reads → QC → Assembly → Gene prediction → Clustering →
  Annotation:
    ├── eggNOG-mapper (orthology-based, 12% GO coverage)
    ├── mDeepFRI (structure-based, 99% GO coverage)  ← THIS TOOL
    └── InterProScan (domain-based)
  → Downstream analysis
```

### 7.4 Docker/Singularity Container

```dockerfile
FROM python:3.12-slim
RUN pip install mdeepfri
RUN mdeepfri get-models -o /models -v 1.1
ENTRYPOINT ["mdeepfri"]
```

### 7.5 Programmatic API

```python
from mDeepFRI.pipeline import load_query_file, hierarchical_database_search, predict_protein_function

query_file = load_query_file("proteins.fasta", min_length=30, max_length=5000)
dbs = hierarchical_database_search(query_file, output_path="./search", databases=["afdb_swissprot_v4"], threads=8)
predict_protein_function(query_file, databases=dbs, weights="./weights", output_path="./results",
                         deepfri_processing_modes=["mf", "bp", "cc"], skip_matrix=True, threads=8)
```

---

## 8. Modularity: Supporting Future Extension to PPI Features

### 8.1 Current Architecture Boundaries

```
Input (FASTA) → Search (MMseqs2) → Align (PyOpal) → Contact Map → Predict (ONNX) → Output (TSV)
```

Each stage communicates via typed dataclasses (Section 3.1).

### 8.2 Extension Points for PPI Features

**a) Graph construction layer:** The GCN input graph is currently a single-protein contact map. For PPI, extend to multi-protein graphs with intra-protein edges (contact map) and inter-protein edges (interactions). The `MultiGraphConv` layer in DeepFRI (layers.py) already supports multiple adjacency matrices.

**b) Database layer extension:** Add PPI database search (STRING, IntAct) parallel to structural search. Return interaction partners as additional context.

**c) Plugin architecture:**
```python
class FeatureProvider(ABC):
    @abstractmethod
    def search(self, query_sequences: Dict[str, str]) -> Dict[str, Any]: ...
    @abstractmethod
    def extract_features(self, search_results: Any) -> Dict[str, np.ndarray]: ...
```

Current structural homolog search implements this interface. Future PPI feature provider implements the same interface. Pipeline orchestrator calls all registered providers and merges features.

**d) Post-hoc PPI integration (immediate, no retraining):** Use PPI context to re-rank or filter DeepFRI predictions. Start with this approach; plan for multi-graph GCN training in a future version.

---

## 9. Storage Strategy

### 9.1 FoldComp Compression

| Database | Uncompressed | FoldComp compressed | Required? |
|----------|-------------|-------------------|-----------|
| PDB100 FASTA | ~2 GB | N/A (FASTA only) | Yes (auto-downloaded) |
| afdb_swissprot_v4 | ~60 GB | ~3 GB | Recommended |
| highquality_clust30 | ~160 GB | ~8 GB | Optional |
| esmatlas_v2023_02 | ~2 TB | ~100 GB | Optional (large) |

### 9.2 Intermediate File Management

- `--remove-intermediate` deletes search databases after prediction
- `--skip-matrix` uses `io.StringIO` buffers instead of disk files
- Default: keep intermediates for debugging

### 9.3 Minimal Storage: ~2.5 GB (weights + PDB100)

### 9.4 Full Storage: ~15 GB after cleanup, ~25 GB peak

---

## 10. Testing and Validation Approach

### 10.1 Unit Tests — Per-Stage Isolation

| Stage | Component | Test | Validation |
|-------|-----------|------|------------|
| Search | `QueryFile.search` | Known query against known DB | Correct hit count, identity values |
| Search | `QueryFile.remove_sequences` | Remove known IDs | Remaining sequences correct |
| Search | `QueryFile.remove_selenocysteine` | Sequence with U | Removed and logged |
| Align | `insert_gaps` | Known alignment string | CIGAR-like M/I/D correct |
| Align | `_pyopal_align` | Known sequence pair | Identity matches expected |
| Align | `AlignmentResult` | Constructed from known data | All fields accessible |
| CMap | `seq2onehot` | Known sequence | Correct encoding (26-char alphabet: `-DGULNTKHYWCPVSOIEFXQABZRM`) |
| CMap | `ContactMap` | Synthetic matrix | Symmetry, binary values, diagonal |
| CMap | `DistanceMap` | Known coordinates | Non-negative, zero diagonal, symmetric |
| CMap | `align_contact_map` | Known alignment + contacts | Manual verification on small example |
| CMap | `pairwise_sqeuclidean` | Known coordinates | Match scipy.spatial.distance |
| CMap | Non-standard AA substitution | MSE, HYP, CSO | Correct standard residue |
| Predict | `forward_pass` (GCN) | Synthetic cmap + sequence | Valid output shape, range [0,1] |
| Predict | `forward_pass` (CNN) | Sequence only | Valid output shape, range [0,1] |
| DB | `StructureDatabaseRegistry.get_config` | Known + unknown DB names | Correct config returned |
| DB | `DatabaseConfig.allows_shrinking_query` | PDB100 vs others | False for PDB100, True for others |

### 10.2 Interface Contract Tests

These tests verify that the data contracts between stages are respected:

```python
def test_search_result_feeds_alignment():
    """SearchResult output is valid input for alignment stage."""
    search_result = SearchResult(
        hits={"query1": [SearchHit("query1", "target1", 0.7, 0.95, 0.92, 1e-10, 200.0, "pdb100")]},
        unmatched_queries=set()
    )
    # Alignment stage should accept this without errors
    alignment = align_from_search_result(search_result, sequence_db, threads=1)
    assert isinstance(alignment[0], AlignmentResult)

def test_alignment_result_feeds_contact_map():
    """AlignmentResult output is valid input for contact map stage."""
    aln = AlignmentResult(
        query_name="q1", query_sequence="MAKA", target_name="t1",
        target_sequence="MAKV", gapped_query="MAKA", gapped_target="MAKV",
        query_identity=0.75, query_coverage=1.0, target_coverage=1.0,
        db_name="pdb100", coords=np.random.randn(4, 3).astype(np.float32)
    )
    aligner = CythonContactMapAligner()
    result = aligner.align(aln)
    assert isinstance(result, ContactMapResult)

def test_contact_map_result_feeds_predictor():
    """ContactMapResult output is valid input for predictor."""
    cmap = np.eye(50, dtype=np.float32)
    predictor = DeepFRIPredictor("weights/", mode="mf")
    result = predictor.predict_with_structure("M" * 50, cmap)
    assert result.shape[0] == predictor.num_go_terms
```

### 10.3 Component Swappability Tests

These tests verify that swapping a component does not break downstream stages:

```python
def test_alternative_contact_map_aligner():
    """A different ContactMapAligner implementation produces valid ContactMapResult."""
    class MockAligner:
        def align(self, alignment, threshold=6.0, generated_contacts=2):
            # Return identity contact map
            n = len(alignment.query_sequence)
            return ContactMapResult(alignment=alignment, contact_map=np.eye(n, dtype=np.float32))

    aligner = MockAligner()
    aln = make_test_alignment(length=50)
    result = aligner.align(aln)
    # Feed to predictor
    predictor = DeepFRIPredictor("weights/", mode="mf")
    pred = predictor.predict_with_structure(aln.query_sequence, result.contact_map)
    assert pred.shape[0] == predictor.num_go_terms

def test_shrinking_query_with_new_database():
    """Adding a new database to the hierarchy preserves shrinking query correctness."""
    # Register a new test database
    StructureDatabaseRegistry.register(DatabaseConfig(
        name="test_new_db",
        foldcomp_path=Path("test_new_db"),
        allows_shrinking_query=True,
        evidence_tier=2,
    ))
    config = StructureDatabaseRegistry.get_config("test_new_db")
    assert config.allows_shrinking_query is True
    assert config.evidence_tier == 2
```

### 10.4 Integration Tests

| Test | Input | Expected Output |
|------|-------|-----------------|
| End-to-end small batch | 10 known PDB proteins | Predictions match known GO terms |
| CNN fallback | 10 proteins with no homologs | CNN predictions produced |
| PDB failure handling | Protein matching problematic PDB | Falls through to predicted DB or CNN |
| Multi-database hierarchy | 100 proteins, 3 databases | Shrinking query reduces search time |
| Database addition | Add unknown DB to hierarchy | Default config used, no errors |

### 10.5 Validation Against Benchmarks

**a) Reference bacterial genomes:** OligoMM community genomes for comparison against original DeepFRI and eggNOG-mapper

**b) UHGP subset:** 5,000 random proteins, concordance with eggNOG (target: ≥ 70% at score ≥ 0.2)

**c) CAFA-style evaluation:** Held-out PDB proteins (≤ 30% identity to training), Fmax ≥ 0.5 for MF-GO

**d) ONNX fidelity:** Numerical comparison between TF and ONNX predictions on 1000 test proteins, max absolute deviation < 1e-5

---

## 11. Resource Requirements

### 11.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|------------|
| CPU | 4+ cores |
| RAM | 16 GB minimum |
| Disk | 2.5 GB (weights + PDB100), up to 15 GB with databases |
| GPU | Not required |
| OS | Linux, macOS (including Apple Silicon) |
| Python | 3.11 or 3.12 |

**Performance:** 200K proteins in ~24–48 hours. Bottleneck: ONNX CPU inference.

### 11.2 Full Configuration (HPC)

| Resource | Requirement |
|----------|------------|
| CPU | 16–64 cores |
| RAM | 64–128 GB |
| Disk | 50–100 GB (all databases + intermediates) |
| GPU | NVIDIA ≥ 8 GB VRAM |
| OS | Linux x86_64 |

**Performance:** 200K proteins in ~2–4 hours. Bottleneck: MMseqs2 search.

**HPC tips:** Use `--tmpdir` for fast NVMe scratch; FoldComp databases on shared filesystem.

---

## 12. Implementation Sequencing

### Phase 1: Core Pipeline + Stage Interfaces (Weeks 1–3)

**Dependencies: None**

1. Define data contract dataclasses (`SearchHit`, `SearchResult`, `AlignmentResult`, `ContactMapResult`, `PredictionResult`)
2. ONNX model conversion from TF
3. Cython modules: `contact_map_utils.pyx`, `predict.pyx`
4. `StructureDatabaseRegistry` with known database configs
5. MMseqs2 integration (`mmseqs.py`) producing `SearchResult`
6. PyOpal alignment (`alignment.py`) producing `AlignmentResult`
7. `ContactMapAligner` protocol + `CythonContactMapAligner` implementation
8. Pipeline orchestration with explicit stage boundaries

**Deliverable:** Working pipeline with clean stage separation, testable per-stage

### Phase 2: CLI and Packaging (Weeks 3–4)

**Dependencies: Phase 1**

1. Click CLI with all commands
2. PyPI packaging with all dependencies
3. Model weight distribution via `get-models`
4. Error handling, help text, logging

**Deliverable:** `pip install mdeepfri` works end-to-end

### Phase 3: Interpretability (Weeks 4–6)

**Dependencies: Phase 2**

1. Confidence stratification in output
2. GO term propagation (obonet)
3. GradCAM saliency (on-demand, TF model)
4. Alignment metadata in output

### Phase 4: Workflow Integration (Weeks 6–8)

**Dependencies: Phase 2**

1. Docker/Singularity container
2. Nextflow/Snakemake modules
3. Documentation and tutorials
4. eggNOG concordance reporting

### Phase 5: Optimization and Validation (Weeks 8–10)

**Dependencies: Phases 1–4**

1. Performance profiling at 200K scale
2. Batch optimization, length sorting
3. UHGP full validation run
4. CAFA benchmarking
5. ONNX fidelity validation
6. Interface contract test suite
7. Component swappability tests

### Phase 6: Extensibility (Weeks 10–12)

**Dependencies: Phase 5**

1. `FeatureProvider` plugin architecture
2. Prototype PPI edge integration
3. API stabilization and documentation
