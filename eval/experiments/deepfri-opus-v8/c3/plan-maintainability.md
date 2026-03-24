# Plan

## Metagenomic-DeepFRI: Scalability Plan with Maintainability Focus

### Executive Summary

This plan transforms DeepFRI from a single-protein TensorFlow tool into a modular, metagenomics-scale pipeline capable of annotating 200K+ proteins from the UHGP catalog. The architecture is organized around five independently testable, versionable, and replaceable components: (1) MMseqs2 homolog search, (2) FoldComp structure retrieval, (3) PyOpal-based contact map alignment, (4) ONNX inference, and (5) result aggregation. Each component communicates through well-defined interfaces using typed dataclasses, enabling any stage to be swapped without cascading changes. The GCN-vs-CNN model selection is encapsulated behind a `Predictor` protocol that supports future model backends (e.g., TransFun). The system is packaged as `pip install mdeepfri` with a Click CLI targeting both biologists (laptop, no GPU) and bioinformaticians (HPC, GPU).

---

## 1. Component Architecture and Boundaries

### 1.1 Five-Stage Pipeline with Explicit Interfaces

Each stage is a Python module with a single public entry point, typed input/output dataclasses, and no direct imports from other stages:

```
┌─────────────────┐     ┌─────────────────┐     ┌─────────────────┐
│  Stage 1:       │     │  Stage 2:       │     │  Stage 3:       │
│  HomologSearch  │────>│  StructureRetrieval────>│  ContactMapAlign│
│  (MMseqs2)      │     │  (FoldComp)     │     │  (PyOpal+Cython)│
└─────────────────┘     └─────────────────┘     └─────────────────┘
                                                        │
                                ┌───────────────────────┘
                                v
                        ┌─────────────────┐     ┌─────────────────┐
                        │  Stage 4:       │     │  Stage 5:       │
                        │  Inference      │────>│  ResultAggregator│
                        │  (ONNX Runtime) │     │  (TSV/JSON)     │
                        └─────────────────┘     └─────────────────┘
```

**Inter-stage data contracts (dataclasses):**

```python
@dataclass(frozen=True)
class HomologHit:
    query_id: str
    target_id: str
    sequence_identity: float
    coverage: float
    database_source: DatabaseTier  # Enum: PDB, ALPHAFOLD, ESMFOLD
    alignment_string: str  # M/I/D notation

@dataclass(frozen=True)
class StructureRecord:
    target_id: str
    coordinates: np.ndarray  # (N, 3) C-alpha positions
    sequence: str
    source: DatabaseTier
    quality_score: float | None  # pLDDT for predicted, resolution for PDB

@dataclass(frozen=True)
class AlignedContactMap:
    query_id: str
    contact_map: scipy.sparse.csr_matrix  # NxN sparse binary
    query_length: int
    template_id: str
    source: DatabaseTier
    alignment_identity: float
    synthetic_contact_fraction: float  # Fraction of contacts from gap-filling

@dataclass(frozen=True)
class FunctionPrediction:
    query_id: str
    go_term: str
    go_name: str
    score: float
    model_type: str  # "GCN-PDB", "GCN-AF", "GCN-ESM", "CNN"
    ontology: str  # "MF", "BP", "CC", "EC"
    saliency_residues: list[int] | None
```

**Design rationale:** Frozen dataclasses enforce immutability between stages, making data flow predictable and debuggable. Each stage can be tested in isolation by constructing its input dataclass directly. The `DatabaseTier` enum and `model_type` string propagate provenance through the entire pipeline, so every output prediction carries its full evidence chain.

### 1.2 Module Structure

```
mdeepfri/
├── __init__.py
├── cli.py                          # Click CLI entry points
├── pipeline.py                     # Orchestrator (wires stages together)
├── config.py                       # Pydantic settings with YAML/env support
├── types.py                        # All inter-stage dataclasses
│
├── search/                         # Stage 1: Homolog Search
│   ├── __init__.py
│   ├── protocol.py                 # HomologSearcher protocol
│   ├── mmseqs2.py                  # MMseqs2 implementation
│   ├── shrinking_query.py          # Query set reduction logic
│   └── tests/
│       ├── test_mmseqs2.py
│       └── test_shrinking_query.py
│
├── structure/                      # Stage 2: Structure Retrieval
│   ├── __init__.py
│   ├── protocol.py                 # StructureRetriever protocol
│   ├── foldcomp.py                 # FoldComp decompression
│   ├── pdb_parser.py              # PDB file parsing + residue normalization
│   ├── database_registry.py        # Ordered database config
│   ├── suffix_resolver.py          # FoldComp suffix-sniffing abstraction
│   ├── header_normalizer.py        # Database-specific header normalization
│   ├── residue_table.py            # Non-standard residue substitution (193 entries)
│   └── tests/
│       ├── test_foldcomp.py
│       ├── test_pdb_parser.py
│       ├── test_suffix_resolver.py
│       ├── test_header_normalizer.py
│       └── test_residue_table.py
│
├── alignment/                      # Stage 3: Contact Map Alignment
│   ├── __init__.py
│   ├── protocol.py                 # ContactMapAligner protocol
│   ├── pyopal_aligner.py          # PyOpal + VTML80 alignment
│   ├── contact_map_transfer.pyx    # Cython three-pass algorithm
│   ├── gap_contacts.py             # Synthetic contact generation (gc parameter)
│   └── tests/
│       ├── test_pyopal_aligner.py
│       ├── test_contact_map_transfer.py
│       └── test_gap_contacts.py
│
├── inference/                      # Stage 4: Inference
│   ├── __init__.py
│   ├── protocol.py                 # Predictor protocol (GCN/CNN/future)
│   ├── onnx_predictor.py          # ONNX Runtime inference
│   ├── model_selector.py           # GCN-vs-CNN branch routing
│   ├── batch_manager.py            # Length-sorted batching
│   └── tests/
│       ├── test_onnx_predictor.py
│       ├── test_model_selector.py
│       └── test_batch_manager.py
│
├── output/                         # Stage 5: Result Aggregation
│   ├── __init__.py
│   ├── aggregator.py               # Merge predictions across ontologies
│   ├── formatters.py               # TSV, JSON, GFF3 output formats
│   ├── interpretability.py         # Saliency/GradCAM post-processing
│   └── tests/
│
├── databases/                      # Database management
│   ├── __init__.py
│   ├── downloader.py               # Resumable downloads with integrity checks
│   ├── index_builder.py            # MMseqs2 index creation + caching
│   ├── error_ids.py                # Known-broken entry management
│   └── tests/
│
└── utils/
    ├── fasta.py                    # FASTA I/O with validation
    ├── gpu_detect.py               # ONNX Runtime provider selection
    └── logging.py                  # Structured logging
```

### 1.3 Protocol-Based Extension Points

Each stage defines a `Protocol` (Python typing.Protocol) rather than an abstract base class, enabling structural subtyping:

```python
# inference/protocol.py
from typing import Protocol, Sequence
from mdeepfri.types import AlignedContactMap, FunctionPrediction

class Predictor(Protocol):
    """Any model that can predict function from sequence ± structure."""

    def predict_batch(
        self,
        sequences: Sequence[str],
        contact_maps: Sequence[AlignedContactMap | None],
        ontology: str,
    ) -> list[list[FunctionPrediction]]:
        ...

    def supported_ontologies(self) -> list[str]:
        ...

    def cleanup(self) -> None:
        """Release GPU memory or other resources."""
        ...
```

**Why Protocol over ABC:** Protocols allow duck-typing compatibility — a future TransFun model wrapper only needs to implement `predict_batch`, `supported_ontologies`, and `cleanup` without inheriting from any mdeepfri class. This is critical for future extensibility because alternative model backends (TransFun, ProtTrans-based models, ESM-based function predictors) may come from external packages with their own class hierarchies.

**GCN-vs-CNN branch selection** is encapsulated in `model_selector.py`:

```python
class ModelSelector:
    """Routes proteins to GCN or CNN based on contact map availability."""

    def __init__(self, gcn_predictor: Predictor, cnn_predictor: Predictor):
        self._gcn = gcn_predictor
        self._cnn = cnn_predictor

    def route(
        self,
        proteins: list[ProteinInput],
    ) -> tuple[list[ProteinInput], list[ProteinInput]]:
        """Split into structure-available (GCN) and sequence-only (CNN) sets."""
        gcn_batch = [p for p in proteins if p.contact_map is not None]
        cnn_batch = [p for p in proteins if p.contact_map is None]
        return gcn_batch, cnn_batch
```

To add a new model like TransFun:
1. Implement the `Predictor` protocol in a new module
2. Register it in `model_selector.py` with a routing condition
3. No changes to pipeline.py, CLI, or any other stage

---

## 2. Database Search Hierarchy: Configurability and Extensibility

### 2.1 Database Registry Pattern

The ordered database search (PDB → AlphaFold → ESMFold) is defined as a configurable registry, not hard-coded:

```python
# structure/database_registry.py
@dataclass
class DatabaseConfig:
    name: str
    tier: DatabaseTier
    foldcomp_path: Path
    mmseqs_db_path: Path
    suffix_convention: str | None  # None = auto-detect
    header_normalizer: str  # Registry key for normalizer function
    error_ids_path: Path | None  # Path to pickled error ID list
    priority: int  # Lower = searched first

class DatabaseRegistry:
    """Ordered collection of structure databases."""

    def __init__(self, configs: list[DatabaseConfig]):
        self._databases = sorted(configs, key=lambda c: c.priority)

    def iter_databases(self) -> Iterator[DatabaseConfig]:
        yield from self._databases

    def add_database(self, config: DatabaseConfig) -> None:
        """Add a user-specified database at a given priority."""
        self._databases.append(config)
        self._databases.sort(key=lambda c: c.priority)
```

**Default configuration (YAML):**

```yaml
databases:
  - name: PDB100
    tier: PDB
    priority: 10
    foldcomp_path: ${DATA_DIR}/pdb100
    suffix_convention: null  # auto-detect
    header_normalizer: identity  # no transformation needed
    error_ids_path: null

  - name: AlphaFold-SwissProt
    tier: ALPHAFOLD
    priority: 20
    foldcomp_path: ${DATA_DIR}/afdb_swissprot_v4
    suffix_convention: null
    header_normalizer: identity
    error_ids_path: null

  - name: ESMFold-clust30
    tier: ESMFOLD
    priority: 30
    foldcomp_path: ${DATA_DIR}/highquality_clust30
    suffix_convention: null
    header_normalizer: esm_strip_prefix  # strips "ESMFOLD V0 PREDICTION FOR"
    error_ids_path: ${DATA_DIR}/esm_error_ids.pkl
```

**Adding a new database** (e.g., ESMFold Atlas v2, Foldseek-indexed custom structures) requires only adding an entry to this YAML — no code changes.

### 2.2 Shrinking Query Optimization

The shrinking query logic is isolated in `search/shrinking_query.py`:

```python
class ShrinkingQueryManager:
    """Tracks which queries still need structural homologs."""

    def __init__(self, query_ids: set[str]):
        self._remaining = set(query_ids)
        self._hits: dict[str, HomologHit] = {}
        self._pdb_hits: set[str] = set()  # Track PDB hits separately

    def record_hits(self, hits: list[HomologHit], tier: DatabaseTier) -> None:
        for hit in hits:
            if hit.query_id not in self._hits:  # Keep best (first) hit
                self._hits[hit.query_id] = hit
            if tier == DatabaseTier.PDB:
                self._pdb_hits.add(hit.query_id)

    def get_remaining_queries(self, next_tier: DatabaseTier) -> set[str]:
        """Return queries that still need searching.

        PDB hits are NOT removed before searching predicted databases,
        because ~10% of PDB contact map extractions fail. Predicted
        structures serve as fallbacks for those failures.
        """
        hit_ids = {qid for qid, hit in self._hits.items()
                   if hit.database_source != DatabaseTier.PDB}
        return self._remaining - hit_ids

    def finalize(self) -> tuple[dict[str, HomologHit], set[str]]:
        """Return all hits and the set of unmatched query IDs."""
        unmatched = self._remaining - set(self._hits.keys())
        return self._hits, unmatched
```

**Key design decision:** PDB hits are retained in the query set for predicted-database searches. This is configurable via a `retain_pdb_hits: bool` flag in the pipeline config, defaulting to `True`. The rationale (from design-rationale.md): ~10% of PDB alignments fail due to formatting issues, so predicted structures serve as fallbacks.

### 2.3 FoldComp Abstraction Layer

#### Suffix Resolver

FoldComp databases use different naming conventions — some entries require ".pdb" appended to their ID, some do not. This is abstracted behind a resolver:

```python
# structure/suffix_resolver.py
class SuffixResolver:
    """Determines the entry naming convention for a FoldComp database."""

    def __init__(self, db_path: Path):
        self._db_path = db_path
        self._suffix = self._detect_suffix()

    def _detect_suffix(self) -> str:
        """Probe the database with a known entry to determine convention.

        Tries entry_id, then entry_id.pdb, then entry_id.cif.
        Caches result for the lifetime of this resolver instance.
        """
        # Implementation: attempt foldcomp lookup with each convention
        ...

    def resolve(self, entry_id: str) -> str:
        """Return the full key to use for FoldComp lookup."""
        return f"{entry_id}{self._suffix}"
```

**Why abstract this?** FoldComp's format has changed between versions (noted in design-rationale.md). If a future version changes conventions, only this 30-line module needs updating — the rest of the pipeline is unaffected.

#### Header Normalizer

Different databases use different FASTA header formats. The normalizer is a registry of simple functions:

```python
# structure/header_normalizer.py
HeaderNormalizerFn = Callable[[str], str]

_REGISTRY: dict[str, HeaderNormalizerFn] = {}

def register(name: str):
    def decorator(fn: HeaderNormalizerFn) -> HeaderNormalizerFn:
        _REGISTRY[name] = fn
        return fn
    return decorator

@register("identity")
def identity_normalizer(header: str) -> str:
    return header

@register("esm_strip_prefix")
def esm_strip_prefix(header: str) -> str:
    """Strip 'ESMFOLD V0 PREDICTION FOR' prefix from ESM database headers."""
    prefix = "ESMFOLD V0 PREDICTION FOR "
    return header[len(prefix):] if header.startswith(prefix) else header

def get_normalizer(name: str) -> HeaderNormalizerFn:
    if name not in _REGISTRY:
        raise ValueError(f"Unknown header normalizer: {name}. "
                         f"Available: {list(_REGISTRY.keys())}")
    return _REGISTRY[name]
```

**Why a registry instead of inline sed?** The original pipeline uses `sed` to strip ESM prefixes. This is fragile — if ESM changes their prefix format, a sed command buried in a shell call silently produces wrong results. The registry pattern makes the normalization explicit, testable, and visible. Adding a new normalizer for a new database format is a 3-line function with a `@register` decorator.

---

## 3. Contact Map Alignment: Isolated and Testable

### 3.1 Interface Design

The contact map alignment logic is the most algorithmically complex part of the pipeline. It must be isolated behind a clean interface:

```python
# alignment/protocol.py
class ContactMapAligner(Protocol):
    def align_and_transfer(
        self,
        query_sequence: str,
        template_sequence: str,
        template_coordinates: np.ndarray,  # (N, 3) C-alpha
        contact_threshold_angstrom: float,
        generated_contacts: int,
    ) -> AlignedContactMap:
        ...
```

### 3.2 Alignment Logic Decomposition

The three-pass algorithm from the Cython implementation is decomposed into testable sub-functions:

```python
# alignment/pyopal_aligner.py

def compute_pairwise_alignment(
    query_seq: str,
    template_seq: str,
    scoring_matrix: str = "VTML80",
    gap_open: int = 10,
    gap_extend: int = 1,
) -> AlignmentResult:
    """PyOpal pairwise alignment returning M/I/D string."""
    ...

def build_residue_mapping(
    alignment_string: str,
) -> tuple[dict[int, int], list[int]]:
    """Parse M/I/D alignment string into template→query index mapping.

    Returns:
        mapping: template_idx → query_idx (-1 for gaps)
        insertion_positions: query indices with no template correspondence
    """
    ...

def generate_insertion_contacts(
    insertion_positions: list[int],
    query_length: int,
    gc: int = 2,
) -> list[tuple[int, int]]:
    """Generate synthetic contacts for inserted residues.

    For each inserted position, create contacts to the gc nearest
    sequential neighbors. Biologically: insertions typically form loops
    connecting conserved secondary structure elements.
    """
    ...

def transfer_contact_map(
    template_contacts: scipy.sparse.csr_matrix,
    residue_mapping: dict[int, int],
    insertion_contacts: list[tuple[int, int]],
    query_length: int,
) -> scipy.sparse.csr_matrix:
    """Three-pass contact map transfer:
    1. Map template contacts to query coordinates
    2. Add insertion contacts
    3. Set diagonal, symmetrize
    """
    ...
```

### 3.3 Unit Testing with Synthetic Alignment Strings

The decomposed functions can be tested with hand-crafted inputs:

```python
# alignment/tests/test_contact_map_transfer.py

def test_perfect_match_preserves_contacts():
    """Identity alignment (all M) should copy contact map exactly."""
    alignment = "MMMMM"
    mapping, insertions = build_residue_mapping(alignment)
    assert mapping == {0: 0, 1: 1, 2: 2, 3: 3, 4: 4}
    assert insertions == []

def test_single_insertion_generates_local_contacts():
    """Query insertion at position 2 should create contacts to neighbors."""
    alignment = "MMIMM"  # Query has extra residue at position 2
    mapping, insertions = build_residue_mapping(alignment)
    assert 2 in insertions
    contacts = generate_insertion_contacts(insertions, query_length=5, gc=2)
    # Position 2 should contact positions 0, 1, 3, 4 (within gc=2)
    assert (2, 1) in contacts
    assert (2, 3) in contacts

def test_deletion_skips_template_residue():
    """Template insertion (query gap) should skip template residue."""
    alignment = "MMDMM"
    mapping, insertions = build_residue_mapping(alignment)
    # Template residue 2 maps to nothing (query has gap)
    assert mapping[2] == -1

def test_transfer_symmetry():
    """Transferred contact map must be symmetric."""
    template = scipy.sparse.eye(5, format='csr')
    template[0, 4] = 1; template[4, 0] = 1
    mapping = {i: i for i in range(5)}
    result = transfer_contact_map(template, mapping, [], 5)
    assert (result - result.T).nnz == 0

def test_high_insertion_ratio_flags_synthetic():
    """Contact maps with >50% synthetic contacts should be flagged."""
    # Alignment with many insertions
    alignment = "MIIMIIMIIM"
    mapping, insertions = build_residue_mapping(alignment)
    contacts = generate_insertion_contacts(insertions, query_length=10, gc=2)
    # The AlignedContactMap should report synthetic_contact_fraction > 0.5

def test_vtml80_scoring_matrix_loaded():
    """Verify VTML80 matrix is correctly loaded for PyOpal."""
    result = compute_pairwise_alignment("ACDEF", "ACDGF", scoring_matrix="VTML80")
    assert result.alignment_string is not None
    assert len(result.alignment_string) >= 5
```

### 3.4 Contact Threshold Configuration

The 6 Å C-alpha distance threshold (36 Å² for squared comparison) is passed as a parameter, not hard-coded:

```python
DEEPFRI_DEFAULT_CONTACT_THRESHOLD = 6.0  # Angstroms

# In Cython: compare squared distances to avoid sqrt
cdef float threshold_sq = threshold * threshold  # 36.0 for default
```

This allows future experimentation with different thresholds without modifying the alignment code.

---

## 4. Non-Standard Residue Substitution Table

### 4.1 Data-Driven Maintenance

The 193-entry substitution table is stored as a JSON data file, not hard-coded in Python:

```python
# structure/residue_table.py
import json
from importlib.resources import files

_TABLE_PATH = files("mdeepfri.data") / "nonstandard_residues.json"
_SUBSTITUTION_TABLE: dict[str, str] | None = None

def get_substitution_table() -> dict[str, str]:
    """Load non-standard → standard amino acid mapping.

    Source: OpenMM pdbfixer, 193 entries.
    Format: {"MSE": "MET", "CSE": "CYS", ...}
    """
    global _SUBSTITUTION_TABLE
    if _SUBSTITUTION_TABLE is None:
        _SUBSTITUTION_TABLE = json.loads(_TABLE_PATH.read_text())
    return _SUBSTITUTION_TABLE

def normalize_residue(three_letter: str) -> str | None:
    """Map non-standard residue to standard, or None if unknown."""
    table = get_substitution_table()
    if three_letter in table:
        return table[three_letter]
    if three_letter in STANDARD_RESIDUES:
        return three_letter
    return None  # Caller decides how to handle unknown residues
```

**Maintenance strategy for new modified amino acids:**
1. The JSON file is versioned in the package and can be updated independently of code
2. A CLI subcommand `mDeepFRI update-residue-table` fetches the latest from OpenMM's pdbfixer GitHub repository
3. Unknown residues encountered during processing are logged with a warning (not silently dropped), creating an audit trail for table updates
4. The table includes a `_version` key tracking the OpenMM pdbfixer commit hash it was extracted from

### 4.2 Selenocysteine Handling

Selenocysteine (U residue, encoded as SEC in PDB) is a special case — it cannot be represented in standard alignment alphabets used by MMseqs2 and PyOpal:

```python
# utils/fasta.py
SELENOCYSTEINE_PATTERN = re.compile(r'U')

def validate_and_filter_fasta(
    input_path: Path,
    output_path: Path,
) -> tuple[int, int, list[str]]:
    """Filter FASTA, removing selenocysteine-containing sequences.

    Returns: (kept_count, removed_count, removed_ids)
    """
    kept, removed, removed_ids = 0, 0, []
    for record in parse_fasta(input_path):
        if SELENOCYSTEINE_PATTERN.search(record.sequence):
            removed += 1
            removed_ids.append(record.id)
            logger.warning(f"Removed {record.id}: contains selenocysteine (U)")
        else:
            write_record(output_path, record)
            kept += 1
    return kept, removed, removed_ids
```

---

## 5. Inference Optimization for 200K+ Proteins

### 5.1 ONNX Runtime Conversion and Execution

**Model conversion (one-time):** Convert TensorFlow 1.x SavedModel → ONNX using `tf2onnx`:

```bash
python -m tf2onnx.convert \
    --saved-model deepfri_model/ \
    --output deepfri_gcn_mf.onnx \
    --opset 13
```

Four models (MF, BP, CC, EC) × two branches (GCN, CNN) = 8 ONNX files, ~1 GB each.

**Runtime provider selection:**

```python
# utils/gpu_detect.py
import onnxruntime as ort

def get_execution_providers() -> list[str]:
    """Auto-detect best available execution provider."""
    available = ort.get_available_providers()
    if "CUDAExecutionProvider" in available:
        return ["CUDAExecutionProvider", "CPUExecutionProvider"]
    return ["CPUExecutionProvider"]
```

**Conditional dependency in pyproject.toml:**

```toml
[project.optional-dependencies]
gpu = ["onnxruntime-gpu>=1.16"]

[project]
dependencies = [
    "onnxruntime>=1.16; platform_machine != 'x86_64' or sys_platform == 'darwin'",
    "onnxruntime-gpu>=1.16; platform_machine == 'x86_64' and sys_platform == 'linux'",
]
```

### 5.2 Length-Sorted Batching

```python
# inference/batch_manager.py
class BatchManager:
    """Groups proteins by sequence length to minimize padding waste."""

    def __init__(self, max_batch_size: int = 64, length_bin_width: int = 50):
        self.max_batch_size = max_batch_size
        self.length_bin_width = length_bin_width

    def create_batches(
        self, proteins: list[ProteinInput]
    ) -> Iterator[list[ProteinInput]]:
        """Sort by length, bin into groups, yield batches."""
        sorted_proteins = sorted(proteins, key=lambda p: len(p.sequence))
        current_batch = []
        current_bin = 0

        for protein in sorted_proteins:
            length_bin = len(protein.sequence) // self.length_bin_width
            if (len(current_batch) >= self.max_batch_size or
                (current_batch and length_bin != current_bin)):
                yield current_batch
                current_batch = []
            current_batch.append(protein)
            current_bin = length_bin

        if current_batch:
            yield current_batch
```

### 5.3 Sequential Ontology Processing with Memory Cleanup

Each ONNX model (~2 GB VRAM) is loaded, used for all proteins, then explicitly released before loading the next:

```python
for ontology in ["mf", "bp", "cc", "ec"]:
    predictor = OnnxPredictor(model_path=f"gcn_{ontology}.onnx", providers=providers)
    results[ontology] = predictor.predict_batch(proteins, ontology)
    predictor.cleanup()  # Explicit VRAM release
    gc.collect()
```

### 5.4 Performance Targets

| Configuration | Hardware | 200K Proteins | Per-Protein |
|--------------|----------|---------------|-------------|
| **Minimal** | Laptop, 16 GB RAM, no GPU | ~48-72 hours | ~1.3-1.8s |
| **Standard** | Workstation, 32 GB RAM, RTX 3080 | ~6-12 hours | ~0.1-0.2s |
| **Full** | HPC node, 64 GB RAM, A100 GPU | ~2-4 hours | ~0.04-0.07s |

**Bottleneck breakdown (estimated for 200K proteins, full config):**
- MMseqs2 search: ~30 min (with shrinking query)
- FoldComp retrieval + contact map alignment: ~60 min
- ONNX inference (4 ontologies): ~60-120 min
- I/O and aggregation: ~10 min

### 5.5 Multiprocessing Strategy

```python
# pipeline.py
class Pipeline:
    def __init__(self, config: PipelineConfig):
        self.n_workers = config.n_workers or os.cpu_count()

    def run(self, input_fasta: Path, output_dir: Path):
        # Stage 1: MMseqs2 (inherently parallel via its own threading)
        hits = self.search.run(input_fasta, n_threads=self.n_workers)

        # Stage 2+3: Structure retrieval + alignment (embarrassingly parallel)
        with ProcessPoolExecutor(max_workers=self.n_workers) as pool:
            contact_maps = list(pool.map(
                self._retrieve_and_align,
                hits.values(),
                chunksize=100,
            ))

        # Stage 4: ONNX inference (GPU-bound, single process)
        predictions = self.inference.run(contact_maps)

        # Stage 5: Aggregation
        self.output.write(predictions, output_dir)
```

**Error ID filtering** for known-broken FoldComp entries is applied before the parallel structure retrieval step:

```python
def _filter_error_ids(self, hits: dict[str, HomologHit]) -> dict[str, HomologHit]:
    """Remove hits targeting known-broken entries before processing."""
    error_ids = self.database_registry.get_error_ids()
    filtered = {qid: hit for qid, hit in hits.items()
                if hit.target_id not in error_ids}
    n_removed = len(hits) - len(filtered)
    if n_removed:
        logger.warning(f"Filtered {n_removed} hits targeting known-broken entries")
    return filtered
```

---

## 6. CLI and Packaging Design

### 6.1 Click CLI

```python
# cli.py
import click

@click.group()
@click.version_option()
def cli():
    """Metagenomic-DeepFRI: protein function prediction at scale."""
    pass

@cli.command()
@click.option("-i", "--input", "input_fasta", required=True, type=click.Path(exists=True),
              help="Input FASTA file with protein sequences")
@click.option("-o", "--output", "output_dir", required=True, type=click.Path(),
              help="Output directory for results")
@click.option("-d", "--database", "databases", multiple=True, type=click.Path(exists=True),
              help="Additional FoldComp database paths (searched after PDB100)")
@click.option("--identity", default=0.5, type=float, show_default=True,
              help="Minimum sequence identity for contact map transfer")
@click.option("--coverage", default=0.9, type=float, show_default=True,
              help="Minimum alignment coverage")
@click.option("--sensitivity", default=5.7, type=float, show_default=True,
              help="MMseqs2 sensitivity (1.0-7.5)")
@click.option("--threads", default=None, type=int,
              help="Number of CPU threads (default: all available)")
@click.option("--batch-size", default=64, type=int, show_default=True,
              help="Inference batch size")
@click.option("--ontology", default=["mf", "bp", "cc", "ec"], multiple=True,
              help="GO ontologies to predict")
@click.option("--skip-cnn/--include-cnn", default=False,
              help="Skip CNN fallback for unmatched proteins")
@click.option("--output-format", type=click.Choice(["tsv", "json", "gff3"]),
              default="tsv", help="Output format")
def predict_function(input_fasta, output_dir, databases, identity, coverage,
                     sensitivity, threads, batch_size, ontology, skip_cnn, output_format):
    """Predict protein function from FASTA sequences."""
    ...

@cli.command()
@click.option("--data-dir", type=click.Path(), default="~/.mdeepfri",
              help="Directory for database storage")
@click.option("--databases", multiple=True, default=["pdb100"],
              help="Databases to download: pdb100, afdb_swissprot, esm_clust30")
@click.option("--overwrite", is_flag=True, help="Force rebuild of existing databases")
def setup_databases(data_dir, databases, overwrite):
    """Download and index structure databases."""
    ...

@cli.command()
def update_residue_table():
    """Fetch latest non-standard residue table from OpenMM pdbfixer."""
    ...
```

**Usage examples:**

```bash
# Simplest case — biologist on laptop
pip install mdeepfri
mDeepFRI setup-databases
mDeepFRI predict-function -i proteins.fasta -o results/

# Bioinformatician with custom databases and GPU
mDeepFRI predict-function \
    -i uhgp_200k.fasta \
    -o results/ \
    -d /data/afdb_swissprot_v4 \
    -d /data/highquality_clust30 \
    --identity 0.5 \
    --threads 32 \
    --batch-size 128
```

### 6.2 Packaging

**pyproject.toml (key sections):**

```toml
[build-system]
requires = ["setuptools>=68", "Cython>=3.0"]
build-backend = "setuptools.build_meta"

[project]
name = "mdeepfri"
requires-python = ">=3.11,<3.13"
dependencies = [
    "click>=8.0",
    "numpy>=1.24",
    "scipy>=1.10",
    "biotite>=0.38",
    "pyopal>=0.5",
    "pydantic>=2.0",
    "tqdm>=4.65",
]

[project.scripts]
mDeepFRI = "mdeepfri.cli:cli"

[project.optional-dependencies]
gpu = ["onnxruntime-gpu>=1.16"]
dev = ["pytest>=7.0", "pytest-cov", "mypy", "ruff"]
```

**Bundled MMseqs2 binaries:** Ship platform-specific binaries in the wheel to avoid requiring system installation. Include binaries for Linux x86_64, Linux aarch64, and macOS (arm64/x86_64).

### 6.3 Python API (Programmatic Access)

```python
from mdeepfri import Pipeline, PipelineConfig

config = PipelineConfig(
    identity_threshold=0.5,
    coverage_threshold=0.9,
    databases=["pdb100", "/path/to/custom_db"],
)
pipeline = Pipeline(config)
results = pipeline.predict("proteins.fasta")

# Or protein-by-protein:
for prediction in results:
    print(f"{prediction.query_id}: {prediction.go_term} ({prediction.score:.3f})")
```

---

## 7. Interpretability

### 7.1 GradCAM Saliency Maps

DeepFRI's original GradCAM implementation identifies which residues contribute most to each GO term prediction. This is preserved and enhanced:

```python
# output/interpretability.py
@dataclass
class InterpretablePrediction:
    prediction: FunctionPrediction
    saliency_scores: np.ndarray  # Per-residue importance (0-1)
    top_residues: list[int]  # Indices of most contributing residues
    evidence_source: str  # "GCN-PDB", "GCN-AF", etc.
    template_id: str | None
    alignment_identity: float | None
    synthetic_contact_fraction: float | None

def compute_saliency(
    predictor: OnnxPredictor,
    protein: ProteinInput,
    go_term: str,
) -> np.ndarray:
    """Compute per-residue saliency via gradient-weighted class activation."""
    ...

def format_saliency_report(
    prediction: InterpretablePrediction,
    sequence: str,
) -> str:
    """Generate human-readable interpretation.

    Example output:
    GO:0004252 (serine-type endopeptidase activity) — score: 0.92
    Evidence: GCN-PDB (template: 1ABC_A, identity: 72.3%)
    Key residues: H57 (0.95), D102 (0.89), S195 (0.87) — catalytic triad
    Synthetic contacts: 3.2% (low — high structural confidence)
    """
    ...
```

### 7.2 Confidence Stratification

Every prediction carries a multi-level confidence signal:

1. **Model confidence**: The GO term prediction score (0-1) from the neural network
2. **Structure confidence**: Evidence tier (GCN-PDB > GCN-AF > GCN-ESM > CNN)
3. **Alignment quality**: Sequence identity and coverage of the structural template
4. **Contact map quality**: Synthetic contact fraction — high values (>30%) indicate the GCN may be operating on partially hallucinated structure

**Output TSV columns:**

```
query_id  go_term  go_name  score  model_type  ontology  template_id  identity  coverage  synthetic_contacts  top_residues
```

### 7.3 Cross-Referencing with Existing Annotations

For biologist verification, provide cross-references:

```python
def cross_reference_predictions(
    predictions: list[FunctionPrediction],
    eggnog_annotations: Path | None = None,
    interpro_annotations: Path | None = None,
) -> list[CrossReferencedPrediction]:
    """Merge DeepFRI predictions with existing annotation sources.

    Agreement between DeepFRI and InterProScan/eggNOG strengthens confidence.
    Novel predictions (DeepFRI-only) are flagged for manual review.
    """
    ...
```

---

## 8. Workflow Integration

### 8.1 Standard Bioinformatics Formats

**Output formats:**
- **TSV**: Default, compatible with pandas/R/Excel
- **JSON**: Structured output with full metadata including saliency
- **GFF3**: Gene Ontology annotations in standard genome annotation format, compatible with genome browsers and downstream tools

### 8.2 Nextflow/Snakemake Integration

```nextflow
// nextflow module
process MDEEPFRI {
    conda 'mdeepfri'

    input:
    path fasta

    output:
    path "results/*.tsv", emit: predictions

    script:
    """
    mDeepFRI predict-function -i ${fasta} -o results/ --output-format tsv
    """
}
```

```python
# snakemake rule
rule mdeepfri_annotate:
    input: "proteins/{sample}.fasta"
    output: "annotations/{sample}_deepfri.tsv"
    shell: "mDeepFRI predict-function -i {input} -o annotations/ --output-format tsv"
```

### 8.3 Streaming FASTA Support for Large Inputs

For very large inputs (>1M proteins), support chunked processing:

```bash
# Automatic chunking with --chunk-size
mDeepFRI predict-function -i huge_catalog.fasta -o results/ --chunk-size 50000
```

This processes 50K proteins at a time, writing incremental results, keeping peak memory bounded.

---

## 9. Modularity for Future Extension

### 9.1 Protein-Protein Interaction Features

The `Predictor` protocol and `AlignedContactMap` dataclass are designed to extend naturally to PPI:

```python
# Future extension point
@dataclass(frozen=True)
class PPIContactMap:
    protein_a_id: str
    protein_b_id: str
    inter_chain_contacts: scipy.sparse.csr_matrix
    intra_chain_contacts_a: AlignedContactMap
    intra_chain_contacts_b: AlignedContactMap

class PPIPredictor(Predictor):
    """Future: predict function considering protein complex context."""
    def predict_batch(self, sequences, contact_maps, ontology):
        # PPI-aware prediction using inter-chain contacts
        ...
```

### 9.2 Foldseek Integration Path

Foldseek performs structure-aware searching that could bypass sequence identity limitations entirely. The `HomologSearcher` protocol supports this:

```python
# search/foldseek.py (future)
class FoldseekSearcher:
    """Structure-aware homolog search using Foldseek."""

    def search(self, query_structures: list[Path], database: Path) -> list[HomologHit]:
        # Foldseek returns structural alignment scores instead of sequence identity
        ...
```

The pipeline orchestrator selects the searcher based on configuration — no changes to downstream stages.

### 9.3 Alternative Model Backends

Adding TransFun or ESM-based function predictors:

```python
# inference/transfun_predictor.py (future)
class TransFunPredictor:
    """Implements Predictor protocol using TransFun model."""

    def predict_batch(self, sequences, contact_maps, ontology):
        ...

    def supported_ontologies(self):
        return ["mf", "bp", "cc"]

    def cleanup(self):
        ...
```

Registration in config:

```yaml
models:
  primary: onnx_deepfri  # Current default
  fallback: transfun     # Use TransFun when DeepFRI confidence < threshold
```

---

## 10. Testing and Validation

### 10.1 Testing Pyramid

**Unit tests (fast, no external dependencies):**
- Contact map alignment with synthetic M/I/D strings (see §3.3)
- Residue substitution table lookups
- Header normalization for each database format
- Suffix resolver with mocked FoldComp databases
- Batch manager grouping logic
- Shrinking query set operations
- FASTA validation and selenocysteine filtering

**Integration tests (require MMseqs2 binary, small test databases):**
- End-to-end pipeline on 10 proteins with known GO annotations
- Database search with shrinking query on 100 proteins
- FoldComp retrieval and contact map extraction
- ONNX inference on single protein (CPU only)
- GCN-vs-CNN routing with mixed input

**Validation benchmarks (require full databases):**
- **Reference genome benchmark**: 14,895 proteins from 10 well-characterized bacteria (from design-rationale.md). Compare against UniProt experimental annotations.
- **UHGP subset**: 26,577 proteins from 10 metagenome-assembled genomes. Compare against EggNOG-mapper and InterProScan annotations.
- **Contact map transfer quality**: For proteins with known experimental structures, compare transferred contact maps against ground truth at varying identity thresholds (30%, 40%, 50%, 60%).

### 10.2 Regression Tests

```python
# tests/regression/test_known_predictions.py
KNOWN_PREDICTIONS = [
    ("P12345", "GO:0004252", 0.85, 0.05),  # (protein, go_term, expected_score, tolerance)
    ("Q67890", "GO:0005524", 0.72, 0.05),
]

@pytest.mark.parametrize("protein_id,go_term,expected,tolerance", KNOWN_PREDICTIONS)
def test_prediction_stability(protein_id, go_term, expected, tolerance):
    """Ensure model predictions do not drift across code changes."""
    result = predict_single(protein_id)
    prediction = next(p for p in result if p.go_term == go_term)
    assert abs(prediction.score - expected) < tolerance
```

### 10.3 Property-Based Tests for Contact Map Alignment

```python
from hypothesis import given, strategies as st

@given(
    query_len=st.integers(min_value=10, max_value=500),
    template_len=st.integers(min_value=10, max_value=500),
)
def test_contact_map_always_square_and_symmetric(query_len, template_len):
    """Any alignment should produce a square, symmetric contact map."""
    # Generate random alignment string
    # Run transfer
    # Assert shape is (query_len, query_len) and matrix is symmetric
    ...

@given(gc=st.integers(min_value=0, max_value=5))
def test_generated_contacts_parameter_respected(gc):
    """Insertion contacts should extend exactly gc positions in each direction."""
    contacts = generate_insertion_contacts([50], query_length=100, gc=gc)
    for i, j in contacts:
        assert abs(i - j) <= gc
```

### 10.4 Database Staleness Detection

```python
# databases/index_builder.py
def check_database_consistency(
    foldcomp_db: Path,
    mmseqs_db: Path,
) -> bool:
    """Verify MMseqs2 index matches the current FoldComp database.

    Compares modification timestamps and entry counts.
    If stale, warn the user and suggest --overwrite.
    """
    foldcomp_mtime = foldcomp_db.stat().st_mtime
    mmseqs_mtime = mmseqs_db.stat().st_mtime
    if mmseqs_mtime < foldcomp_mtime:
        logger.warning(
            f"MMseqs2 index for {foldcomp_db.name} appears stale "
            f"(built {mmseqs_mtime}, database modified {foldcomp_mtime}). "
            f"Run 'mDeepFRI setup-databases --overwrite' to rebuild."
        )
        return False
    return True
```

---

## 11. Resource Requirements

### 11.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|-------------|
| CPU | 4+ cores (any modern laptop) |
| RAM | 16 GB minimum |
| Disk | ~40 GB (databases + models) |
| GPU | Not required (CPU inference via ONNX) |
| OS | macOS (ARM/Intel), Linux |
| Python | 3.11-3.12 |

**Expected performance**: 200K proteins in ~48-72 hours. Suitable for overnight/weekend runs.

**Memory management**: Peak memory ~8 GB during ONNX inference. Contact map computation for large proteins (>2000 residues) uses sparse matrices to avoid quadratic memory blow-up. Proteins >3000 residues are processed individually rather than batched.

### 11.2 Full Configuration (HPC/Workstation)

| Resource | Requirement |
|----------|-------------|
| CPU | 16-32 cores |
| RAM | 32-64 GB |
| Disk | ~40 GB (databases + models) + working space |
| GPU | NVIDIA with ≥8 GB VRAM (RTX 3070+, A100, etc.) |
| CUDA | 11.8+ |

**Expected performance**: 200K proteins in ~2-6 hours.

### 11.3 Memory Budget for Large Proteins

| Protein Length | Dense Contact Map | Sparse Contact Map | Strategy |
|---------------|-------------------|---------------------|----------|
| 500 residues | 1 MB | ~50 KB | Batch normally |
| 1000 residues | 4 MB | ~200 KB | Batch normally |
| 2000 residues | 16 MB | ~800 KB | Smaller batch size |
| 5000 residues | 100 MB | ~5 MB | Process individually |

The pipeline uses sparse matrices (scipy.sparse.csr_matrix) throughout, converting to dense only at the ONNX inference boundary where the model requires dense input.

---

## 12. Implementation Sequencing

### Phase 1: Core Pipeline (Weeks 1-3)
**Dependencies: None**
1. Define all inter-stage dataclasses in `types.py`
2. Implement `structure/residue_table.py` with JSON data file
3. Implement `structure/header_normalizer.py` with registry pattern
4. Implement `structure/suffix_resolver.py`
5. Implement `alignment/pyopal_aligner.py` and `alignment/contact_map_transfer.pyx`
6. Write unit tests for all of the above with synthetic inputs

### Phase 2: Search and Retrieval (Weeks 3-5)
**Dependencies: Phase 1 dataclasses**
1. Implement `search/mmseqs2.py` wrapper
2. Implement `search/shrinking_query.py`
3. Implement `structure/foldcomp.py` with suffix resolver and header normalizer
4. Implement `structure/database_registry.py`
5. Integration tests with small test databases

### Phase 3: Inference (Weeks 5-7)
**Dependencies: Phase 1 dataclasses**
1. Convert TF models to ONNX (8 models: 4 ontologies × 2 branches)
2. Implement `inference/onnx_predictor.py`
3. Implement `inference/model_selector.py` (GCN/CNN routing)
4. Implement `inference/batch_manager.py`
5. Benchmark CPU vs GPU inference speed

### Phase 4: Pipeline Integration (Weeks 7-9)
**Dependencies: Phases 1-3**
1. Implement `pipeline.py` orchestrator
2. Implement `output/aggregator.py` and `output/formatters.py`
3. Implement `output/interpretability.py` (GradCAM saliency)
4. End-to-end integration tests on reference genomes

### Phase 5: CLI and Packaging (Weeks 9-11)
**Dependencies: Phase 4**
1. Implement Click CLI with all subcommands
2. Implement `databases/downloader.py` with resumable downloads
3. Build wheels with bundled MMseqs2 binaries
4. User acceptance testing on laptop (no GPU) and workstation (GPU)

### Phase 6: Validation and Release (Weeks 11-13)
**Dependencies: Phase 5**
1. Run full UHGP 200K benchmark
2. Compare against EggNOG-mapper and InterProScan annotations
3. Performance profiling and optimization
4. Documentation and Nextflow/Snakemake examples
5. PyPI release

---

## 13. Known Risks and Mitigations

| Risk | Impact | Mitigation |
|------|--------|------------|
| TF→ONNX conversion fails for GCN custom ops | Blocks Phase 3 | Pre-test conversion early; if needed, reimplement GCN forward pass in PyTorch then export |
| FoldComp API changes between versions | Breaks structure retrieval | Suffix resolver + header normalizer abstraction layers; pin FoldComp version |
| ONNX Runtime GPU memory exhaustion | Inference crashes | Batch manager respects VRAM limits; fallback to CPU provider |
| MMseqs2 binary incompatibility on rare architectures | Installation failure | Provide Docker image as fallback; document build-from-source |
| Contact map alignment segfaults on malformed inputs | Worker crashes | Error ID filtering before processing; try/except with fallback to CNN |
| PDB download network failures | Database setup incomplete | Resumable downloads with integrity checksums; retry logic with exponential backoff |
| Synthetic contact fraction too high for gap-rich alignments | GCN hallucinated features | Log synthetic_contact_fraction; route to CNN when fraction >50% |

---

## 14. Summary of Maintainability Design Decisions

| Concern | Solution | Benefit |
|---------|----------|---------|
| Component independence | Protocol-based interfaces between all 5 stages | Any stage replaceable without cascading changes |
| GCN/CNN branch selection | `ModelSelector` class with `Predictor` protocol | Adding TransFun = implement protocol + register |
| Contact map alignment testability | Decomposed into 4 pure functions with synthetic test inputs | Each sub-algorithm unit-testable in isolation |
| Database hierarchy extensibility | YAML-configured `DatabaseRegistry` with priority ordering | New databases = YAML entry, zero code changes |
| FoldComp format changes | `SuffixResolver` and `HeaderNormalizer` abstractions | Format changes contained to single-responsibility modules |
| Non-standard residue maintenance | JSON data file + CLI update command + unknown-residue logging | New amino acids: update JSON, no code change |
| Database staleness | Timestamp comparison with user-facing warning | Prevents silent stale-index bugs |
| Error ID management | Pickled blocklist loaded per-database from config | Broken entries filtered before they cause segfaults |
