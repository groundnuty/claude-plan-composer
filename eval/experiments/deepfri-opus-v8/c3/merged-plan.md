# Merged Plan

## Metagenomic-DeepFRI: Scalability Plan for 200K+ Protein Function Prediction

### Comprehensive Architecture for Metagenomics-Scale Annotation with Quality-Aware Structure Search, Performance Optimization, and Security Hardening

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Critical Analysis: Identity Thresholds and Structure Quality](#2-critical-analysis)
3. [Component Architecture and Boundaries](#3-component-architecture)
4. [Structure Acquisition Without De Novo Prediction](#4-structure-acquisition)
5. [Contact Map Alignment and Quality Control](#5-contact-map-alignment)
6. [Inference Optimization](#6-inference-optimization)
7. [Confidence Stratification and Output Quality](#7-confidence-stratification)
8. [Interpretability](#8-interpretability)
9. [Security, Integrity, and Trust](#9-security)
10. [CLI and Packaging](#10-cli-and-packaging)
11. [Workflow Integration](#11-workflow-integration)
12. [Testing and Validation](#12-testing-and-validation)
13. [Resource Requirements and Performance Targets](#13-resource-requirements)
14. [Implementation Phases](#14-implementation-phases)
15. [Risk Register](#15-risk-register)

---

## 1. Executive Summary

This plan describes a scalable pipeline for running DeepFRI protein function prediction on 200K+ proteins from the UHGP catalog. The pipeline replaces DeepFRI's single-protein workflow with a five-stage batch pipeline: (1) MMseqs2-based structural homolog search across a hierarchy of structure databases with shrinking-query optimization, (2) FoldComp structure retrieval with prefetch caching, (3) PyOpal-based contact map alignment with quality-aware transfer, (4) ONNX-optimized batch inference on GPU or CPU with length-sorted batching, and (5) confidence-stratified output with interpretability annotations.

The architecture is organized around five independently testable, versionable, and replaceable components communicating through typed, frozen dataclasses and Protocol-based interfaces. Every stage can be swapped without cascading changes. The system is packaged as `pip install mdeepfri` with a Click CLI targeting both biologists (laptop, no GPU) and bioinformaticians (HPC, GPU).

The plan critically examines the conventional 50% sequence identity threshold, proposes a tiered threshold system with explicit quality tracking, evaluates Foldseek as a supplementary search tool, introduces confidence stratification to distinguish high-quality GCN predictions from lower-confidence CNN fallback predictions, and addresses security and integrity concerns for untrusted biological data flowing through the pipeline.

**Scale targets:**
- 200,000 proteins from UHGP in <4 hours on a GPU workstation
- 200,000 proteins in <24–48 hours on a CPU-only laptop
- Peak RAM <16 GB on laptop, <64 GB on HPC; peak VRAM <2 GB

---

## 2. Critical Analysis: Identity Thresholds and Structure Quality

### 2.1 Tiered Identity Threshold System

[Source: critical-review]

The current 50% default identity threshold is conservative. Filip's benchmarks demonstrate median contact map F1 > 0.85 even at 30% sequence identity. However, the variance is the problem, not the median. At 30% identity, the interquartile range of contact map F1 expands from ~0.05 (at 50%) to ~0.25, and approximately 15–20% of transfers at 30% identity produce F1 < 0.7.

**The plan's approach — a tiered threshold with quality tracking:**

| Tier | Identity Range | Expected F1 | Action | Output Tag |
|------|---------------|-------------|--------|------------|
| A | ≥ 50% | > 0.90 median | Use GCN directly | `HIGH` |
| B | 30–50% | > 0.85 median, high variance | Use GCN with quality flag | `MEDIUM` |
| C | < 30% | Unreliable | CNN fallback | `LOW` |

**Quantifying the trade-off for UHGP (200K proteins):**
- At 50% threshold: ~180K GCN predictions, ~20K CNN fallback
- At 30% threshold: ~194K GCN predictions (but ~28K of those in the 30–50% range with higher variance), ~6K CNN fallback
- Net effect: 14K additional structure-informed predictions, of which ~2–3K may have degraded contact maps (F1 < 0.7)

**Default**: 50% remains the default because at-scale metagenomics users need predictable quality. The 30% tier is available via `--min-identity 0.3` but produces predictions tagged as `MEDIUM` confidence. This allows downstream analyses to filter or weight predictions by structural confidence.

### 2.2 Quality-Weighted Database Selection

[Source: critical-review]

**The assumption PDB > AlphaFold > ESMFold is a quality hierarchy heuristic, not a validated rule.** Consider: a query with a PDB hit at 55% identity vs. an AlphaFold hit at 90% identity (pLDDT > 90). The AlphaFold structure at 90% identity almost certainly produces a better contact map.

**Two-pass strategy (default behavior):**

- **Pass 1 (fast)**: Search PDB first with shrinking query. Captures easy cases quickly.
- **Pass 2 (quality)**: For PDB hits where identity is < 70%, also search AlphaFold/ESMFold and compare using a composite quality metric:
  ```
  Q = 0.4 * seq_identity + 0.2 * coverage + 0.2 * source_bonus + 0.2 * plddt_norm
  ```
  Where source_bonus: PDB=1.0, AlphaFold=0.8, ESMFold=0.6; plddt_norm: normalized pLDDT for predicted structures, 1.0 for PDB.
- **`--fast` mode**: Reverts to strict PDB-first with shrinking query only (no quality re-search), saving ~20% runtime.

The 70% threshold for triggering cross-database comparison is based on the empirical observation that above 70% identity from any source, contact maps are consistently high quality regardless of source.

### 2.3 Synthetic Contacts and Insertion-Rich Proteins

[Source: critical-review]

The `generated_contacts=2` (gc=2) parameter creates synthetic contacts for query residues that align to gaps in the template. For short insertions (1–3 residues), this is biologically reasonable. For long insertions (>10 residues), gc=2 creates a linear "backbone-only" contact pattern that is structurally meaningless and may cause the GCN to hallucinate features.

**Mitigation strategy:**

1. **Gap fraction tracking**: Compute `gap_fraction = alignment_gaps_in_template / query_length`. If `gap_fraction > 0.15`, flag as `high_insertion_risk`.
2. **Maximum contiguous gap length**: Gaps > 10 residues trigger a warning.
3. **Hybrid approach for long insertions**: For insertions > `max_gap_for_gc` (default 10), mask those regions in the contact map (set to zero) rather than generating synthetic contacts. The GCN treats these residues as sequence-only, which is more honest than fabricating contacts:
   ```python
   if contiguous_gap_length > max_gap_for_gc:
       for pos in gap_positions:
           contact_map[pos, :] = 0
           contact_map[:, pos] = 0
           contact_map[pos, pos] = 1  # Self-contact preserved
   ```
4. **Routing to CNN**: When `synthetic_contact_fraction > 0.50`, route the protein to CNN instead of GCN. [Source: maintainability]

### 2.4 Database Staleness Detection

[Source: critical-review, enhanced with security plan's integrity approach]

**Version fingerprinting mechanism:**

1. During `mDeepFRI setup-database`, record in `manifest.json`:
   - FoldComp database file hash (SHA-256 of first 1MB for speed)
   - FoldComp version string
   - Number of entries
   - Creation timestamp
   - Source FASTA SHA-256 (for MMseqs2 index validation) [Source: security]
   - Download URL and MMseqs2 binary version [Source: security]

2. **Startup validation**: Compare manifest against current database. If stale, warn but do not block (the `--strict` flag makes staleness fatal; `--overwrite` forces rebuild).

### 2.5 Foldseek as Supplementary Search

[Source: critical-review]

Foldseek uses a 3Di structural alphabet and finds 3.4x more cross-kingdom homologs than MMseqs2 sequence search. However, it requires a 3D structure for the *query* protein — our queries are metagenomic sequences without structures.

**The plan's recommendation**: Include Foldseek as an **optional supplementary search** for Tier C proteins (no hits above 30% identity from MMseqs2), gated behind `--use-foldseek`. Uses ProstT5-predicted 3Di sequences to bypass the structure requirement. Expected recovery rate: 30–50% of Tier C proteins, reducing CNN fallback from ~10% to ~5–7%.

**Caution**: ProstT5 adds ~8 GB VRAM requirement and introduces prediction uncertainty. All Foldseek-mediated predictions carry a `B*` tier designation (distinct from sequence-identity-based Tier B).

### 2.6 CNN Fallback Impact on Annotation Quality

[Source: critical-review]

For UHGP at 50% identity, ~10% (~20K proteins) fall to CNN-only. The CNN branch shows Fmax ~0.42 for MF vs. GCN Fmax ~0.56 for MF. The blended Fmax is ~0.546 — a ~2.5% degradation.

Degradation is not uniform across GO categories:
- **Molecular Function (MF)**: Most impacted — MF terms depend on active site geometry.
- **Biological Process (BP)**: Less affected — correlates with sequence motifs.
- **Cellular Component (CC)**: Least affected — inferable from signal peptides and transmembrane domains.

---

## 3. Component Architecture and Boundaries

### 3.1 Five-Stage Pipeline with Explicit Interfaces

[Source: maintainability — protocol-based design]

Each stage is an independent Python module with a single public entry point, typed input/output dataclasses, and no direct imports from other stages:

```
┌─────────────────┐     ┌─────────────────┐     ┌─────────────────┐
│  Stage 1:       │     │  Stage 2:       │     │  Stage 3:       │
│  HomologSearch  │────>│  StructureRetriev────>│  ContactMapAlign│
│  (MMseqs2)      │     │  (FoldComp)     │     │  (PyOpal+Cython)│
└─────────────────┘     └─────────────────┘     └─────────────────┘
                                                        │
                                ┌───────────────────────┘
                                v
                        ┌─────────────────┐     ┌─────────────────┐
                        │  Stage 4:       │     │  Stage 5:       │
                        │  Inference      │────>│  ResultAggregator│
                        │  (ONNX Runtime) │     │  (TSV/JSON/GFF3)│
                        └─────────────────┘     └─────────────────┘
```

### 3.2 Inter-Stage Data Contracts

[Source: maintainability — frozen dataclasses for immutability and debuggability]

```python
from enum import Enum

class DatabaseTier(Enum):
    PDB = "pdb"
    ALPHAFOLD = "alphafold"
    ESMFOLD = "esmfold"

@dataclass(frozen=True)
class HomologHit:
    query_id: str
    target_id: str
    sequence_identity: float
    coverage: float
    database_source: DatabaseTier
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
    gap_fraction: float
    max_contiguous_gap: int
    synthetic_contact_fraction: float

@dataclass(frozen=True)
class FunctionPrediction:
    query_id: str
    go_term: str
    go_name: str
    score: float
    model_type: str  # "GCN-PDB", "GCN-AF", "GCN-ESM", "CNN"
    ontology: str  # "MF", "BP", "CC", "EC"
    confidence_tier: str  # "HIGH", "MEDIUM", "LOW"
    saliency_residues: list[int] | None
```

### 3.3 Protocol-Based Extension Points

[Source: maintainability]

Each stage defines a `Protocol` (Python typing.Protocol) rather than an abstract base class, enabling structural subtyping. Future model backends (TransFun, ESM-based predictors) only need to implement the protocol methods without inheriting from any mdeepfri class.

```python
class HomologSearcher(Protocol):
    def search(self, queries: Path, db: Path, params: SearchParams) -> list[HomologHit]: ...

class ContactMapAligner(Protocol):
    def align_and_transfer(self, query_seq: str, template_seq: str,
                           template_coords: np.ndarray, contact_threshold: float,
                           generated_contacts: int) -> AlignedContactMap: ...

class Predictor(Protocol):
    def predict_batch(self, sequences: Sequence[str],
                      contact_maps: Sequence[AlignedContactMap | None],
                      ontology: str) -> list[list[FunctionPrediction]]: ...
    def supported_ontologies(self) -> list[str]: ...
    def cleanup(self) -> None: ...

class OutputFormatter(Protocol):
    def format(self, predictions: list[FunctionPrediction], fmt: str) -> str: ...
```

### 3.4 Module Structure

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
│
├── structure/                      # Stage 2: Structure Retrieval
│   ├── __init__.py
│   ├── protocol.py                 # StructureRetriever protocol
│   ├── foldcomp.py                 # FoldComp decompression + prefetch
│   ├── pdb_parser.py              # PDB parsing + residue normalization
│   ├── database_registry.py        # YAML-configured ordered database config
│   ├── suffix_resolver.py          # FoldComp suffix-sniffing abstraction
│   ├── header_normalizer.py        # Registry-pattern header normalization
│   ├── residue_table.py            # Non-standard residue substitution (193 entries, JSON)
│   └── tests/
│
├── alignment/                      # Stage 3: Contact Map Alignment
│   ├── __init__.py
│   ├── protocol.py                 # ContactMapAligner protocol
│   ├── pyopal_aligner.py          # PyOpal + VTML80 alignment
│   ├── contact_map_transfer.pyx    # Cython three-pass algorithm
│   ├── gap_contacts.py             # Synthetic contact generation (gc parameter)
│   └── tests/
│
├── inference/                      # Stage 4: Inference
│   ├── __init__.py
│   ├── protocol.py                 # Predictor protocol (GCN/CNN/future)
│   ├── onnx_predictor.py          # ONNX Runtime inference
│   ├── model_selector.py           # GCN-vs-CNN branch routing
│   ├── batch_manager.py            # Length-sorted batching with dynamic sizing
│   └── tests/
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
│   ├── downloader.py               # Resumable downloads with SHA-256 verification
│   ├── index_builder.py            # MMseqs2 index creation + staleness detection
│   ├── error_ids.py                # Known-broken entry management (JSON, not pickle)
│   ├── manifest.py                 # Model + database provenance tracking
│   └── tests/
│
├── validation/                     # Input validation & security
│   ├── __init__.py
│   ├── fasta_validator.py          # FASTA sanitization and validation
│   ├── path_sanitizer.py           # Path traversal prevention
│   └── tests/
│
├── utils/
│   ├── fasta.py                    # FASTA I/O
│   ├── gpu_detect.py               # ONNX Runtime provider selection
│   └── logging.py                  # Structured logging with tqdm integration
│
└── data/
    ├── nonstandard_residues.json   # 193-entry substitution table
    └── go_terms/                   # GO term annotations per ontology
```

### 3.5 Pipeline Orchestrator

[Source: maintainability]

The pipeline orchestrator wires stages together with explicit error handling and multiprocessing:

```python
class Pipeline:
    def __init__(self, config: PipelineConfig):
        self.config = config
        self.n_workers = config.n_workers or os.cpu_count()
        self.database_registry = DatabaseRegistry.from_yaml(config.database_config)

    def run(self, input_fasta: Path, output_dir: Path):
        # Stage 0: Input validation
        sanitized_fasta, report = validate_and_sanitize(input_fasta)

        # Stage 1: MMseqs2 search (inherently parallel via its own threading)
        hits = self.search.run(sanitized_fasta, n_threads=self.n_workers)

        # Filter known-broken entries before processing
        hits = self._filter_error_ids(hits)

        # Stage 2+3: Structure retrieval + alignment (embarrassingly parallel)
        with ProcessPoolExecutor(max_workers=self.n_workers) as pool:
            contact_maps = list(pool.map(
                self._retrieve_and_align,
                hits.values(),
                chunksize=100,
            ))

        # Stage 4: ONNX inference (GPU-bound, single process)
        predictions = self.inference.run(contact_maps)

        # Stage 5: Aggregation and output
        self.output.write(predictions, output_dir)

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

### 3.6 Database Registry Pattern

[Source: maintainability]

The ordered database search is defined as a configurable registry, not hard-coded:

```yaml
databases:
  - name: PDB100
    tier: PDB
    priority: 10
    foldcomp_path: ${DATA_DIR}/pdb100
    suffix_convention: null  # auto-detect
    header_normalizer: identity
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
    header_normalizer: esm_strip_prefix
    error_ids_path: ${DATA_DIR}/esm_error_ids.json
```

**Adding a new database** requires only adding an entry to this YAML — no code changes.

### 3.7 Header Normalizer Registry

[Source: maintainability]

Different databases use different FASTA header formats. The normalizer is a registry of simple functions:

```python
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
    prefix = "ESMFOLD V0 PREDICTION FOR "
    return header[len(prefix):] if header.startswith(prefix) else header
```

**Why a registry instead of inline sed**: The original pipeline uses `sed` to strip ESM prefixes. This is fragile — if ESM changes their prefix format, a sed command buried in a shell call silently produces wrong results. The registry pattern makes normalization explicit, testable, and visible. [Source: security] The sed pattern is hardcoded rather than constructed from database content, preventing injection.

### 3.8 Suffix Resolver

[Source: maintainability]

FoldComp databases use different naming conventions. This is abstracted behind a resolver that probes the database with a known entry to determine the convention, caching the result for the lifetime of the resolver instance.

---

## 4. Structure Acquisition Without De Novo Prediction

### 4.1 Database Hierarchy and Storage

| Database | Size (FoldComp) | Entries | Coverage of UHGP |
|----------|-----------------|---------|-------------------|
| PDB100 | ~3 GB | ~200K chains | ~30% at 50% id |
| AlphaFold SwissProt v4 | ~5 GB | ~500K | ~50% additional |
| ESMFold highquality_clust30 | ~15 GB | ~40M | ~10% additional |
| MMseqs2 indices | ~2 GB per database | | |
| ONNX models (4 ontologies) | ~8 GB total | | |
| **Total** | **~35–40 GB** | | **~90% at 50% id** |

### 4.2 Shrinking Query Optimization with Overlapped Execution

[Source: performance — overlapped PDB failure fallback; maintainability — clean abstraction]

The shrinking-query mechanism is the single largest performance lever for the search phase. After searching each database, successfully aligned sequences are removed from the query FASTA before the next search.

**Implementation with ShrinkingQueryManager:**

```python
class ShrinkingQueryManager:
    """Tracks which queries still need structural homologs."""

    def __init__(self, query_ids: set[str]):
        self._remaining = set(query_ids)
        self._hits: dict[str, HomologHit] = {}

    def record_hits(self, hits: list[HomologHit]) -> None:
        for hit in hits:
            if hit.query_id not in self._hits:
                self._hits[hit.query_id] = hit

    def get_remaining_queries(self) -> set[str]:
        return self._remaining - set(self._hits.keys())

    def finalize(self) -> tuple[dict[str, HomologHit], set[str]]:
        unmatched = self._remaining - set(self._hits.keys())
        return self._hits, unmatched
```

**Key design decision**: PDB hits are NOT removed from the query set before predicted-database searches because ~10% of PDB contact map extractions fail. Predicted structures serve as fallbacks.

**Overlapped execution strategy** [Source: performance]:

```
Timeline:
t0: MMseqs2 search PDB (all 200K)
t1: Begin PDB contact map alignment (parallel workers)
    |-- Simultaneously: collect PDB-unaligned queries
    |-- As PDB alignment failures accumulate in a thread-safe set:
t2: Build AlphaFold query set = (PDB-unaligned) UNION (PDB-align-failed so far)
    MMseqs2 search AlphaFold (runs while remaining PDB alignments finish)
t3: Late PDB failures added to ESMFold query set
t4: MMseqs2 search ESMFold → remaining to CNN fallback
```

The main thread monitors the alignment pool's completed fraction. Once >80% of PDB alignments are complete, it builds the AlphaFold query set with known failures and starts the AlphaFold search without waiting for the remaining 20%. This overlap saves ~15–30 minutes on a workstation for 200K proteins.

**Implementation mechanism** [Source: performance]: Use a `threading.Event` or `multiprocessing.Manager().dict()` to share failure status between the alignment pool and the main thread. The alignment pool writes failed query IDs to a shared `Manager().dict()`, and the main thread reads from it to construct the next database's query set. Since MMseqs2 search and contact map alignment use different resources (MMseqs2 is I/O+CPU-bound; alignment is compute-bound Cython), they overlap on multi-core systems without contention.

For 200K UHGP proteins (non-overlapped estimate):
- After PDB: ~60K hits, 140K remaining
- After AlphaFold: ~100K hits, 40K remaining
- After ESMFold: ~18K hits, 22K remaining (CNN fallback)
- Total MMseqs2 runtime: ~30 min on 16 threads (vs. ~90 min without shrinking)

### 4.3 Quality-Aware Re-Search (Pass 2)

[Source: critical-review]

For PDB hits with identity < 70%, also search AlphaFold/ESMFold and compare using the Q-score composite metric (Section 2.2). This adds ~20% runtime but rescues cases where predicted structures are genuinely better. Disabled with `--fast`.

### 4.4 Handling the PDB 10% Failure Rate

Roughly 10% of PDB structures fail contact map extraction due to missing residues, non-standard amino acids, or inconsistent chain labeling.

Mitigations:
1. **Non-standard residue substitution**: 193-entry table from OpenMM's pdbfixer, stored as JSON (not pickle — see Section 9.2). On PDB extraction, substitute modified amino acids (MSE→MET, etc.) before contact computation.
2. **Selenocysteine filtering**: Remove proteins containing U residues from query set at preprocessing (log count for user awareness).
3. **Fallback to predicted databases**: PDB failures automatically re-searched in AlphaFold/ESMFold via overlapped execution.
4. **Error logging**: Every failed extraction logged with protein ID and failure reason to `errors.log`.

### 4.5 Non-Standard Residue Substitution Table

[Source: maintainability — data-driven maintenance]

The 193-entry substitution table is stored as a JSON data file, not hard-coded in Python:

```python
_TABLE_PATH = files("mdeepfri.data") / "nonstandard_residues.json"

def get_substitution_table() -> dict[str, str]:
    """Load non-standard → standard amino acid mapping.
    Source: OpenMM pdbfixer, 193 entries.
    Format: {"MSE": "MET", "CSE": "CYS", ...}
    """
    global _SUBSTITUTION_TABLE
    if _SUBSTITUTION_TABLE is None:
        _SUBSTITUTION_TABLE = json.loads(_TABLE_PATH.read_text())
    return _SUBSTITUTION_TABLE
```

**Maintenance**: JSON file is versioned and can be updated independently of code. A CLI subcommand `mDeepFRI update-residue-table` fetches the latest from OpenMM's pdbfixer repository. Unknown residues encountered during processing are logged with a warning, creating an audit trail for table updates. The JSON includes a `_version` key tracking the source commit hash.

### 4.6 FoldComp Decompression: Caching and Pre-Fetching

[Source: performance]

FoldComp supports random access but each decompression call has ~1–5ms overhead. At 200K proteins, sequential decompression would take 200–1000 seconds.

**Scaling strategy:**

1. **Batch-based pre-fetching with bounded queue**: Divide proteins into batches of 1000. While the current batch undergoes contact map alignment (CPU-bound Cython), pre-fetch the next batch's structures in a background thread pool (2–4 threads). Queue maxsize=2 limits pre-fetched structures to ~100 MB.

2. **LRU cache for repeated access**: Cache decompressed structures (maxsize=5000, ~250 MB). Common for highly conserved proteins (e.g., ribosomal proteins) that are best hits for multiple queries:
   ```python
   @lru_cache(maxsize=5000)
   def get_structure(db, entry_id):
       return foldcomp.decompress(db, entry_id)
   ```

3. **Error ID pre-filtering**: Before dispatching any batch to decompression, filter target IDs against the error-ID set. This prevents wasting decompression threads on entries known to cause segfaults. The list is loaded once at startup into a `frozenset` for O(1) lookup. Stored as JSON, not pickle (see Section 9.2).

---

## 5. Contact Map Alignment and Quality Control

### 5.1 PyOpal Alignment

Use PyOpal with VTML80 scoring matrix for pairwise alignment between query sequence and target structure sequence:
- **Why VTML80 over BLOSUM62**: VTML80 is parameterized at ~80 PAM units of evolutionary distance, better suited for the 30–60% identity range that dominates our search results. BLOSUM62 is optimized for closer homologs.
- SIMD-accelerated: 10–50x faster than pure-Python alignment
- Returns M/I/D alignment strings for direct contact map transfer

### 5.2 Decomposed Alignment Logic

[Source: maintainability — decomposed into testable sub-functions]

The three-pass algorithm is decomposed into independently testable functions:

```python
def compute_pairwise_alignment(
    query_seq: str, template_seq: str,
    scoring_matrix: str = "VTML80",
    gap_open: int = 10, gap_extend: int = 1,
) -> AlignmentResult:
    """PyOpal pairwise alignment returning M/I/D string."""
    ...

def build_residue_mapping(
    alignment_string: str,
) -> tuple[dict[int, int], list[int]]:
    """Parse M/I/D into template→query index mapping.
    Returns: mapping (template_idx → query_idx, -1 for gaps), insertion_positions.
    """
    ...

def generate_insertion_contacts(
    insertion_positions: list[int], query_length: int, gc: int = 2,
    max_gap_for_gc: int = 10,
) -> list[tuple[int, int]]:
    """Generate synthetic contacts for inserted residues.
    For contiguous gaps > max_gap_for_gc, return empty (masking applied instead).
    """
    ...

def transfer_contact_map(
    template_contacts: scipy.sparse.csr_matrix,
    residue_mapping: dict[int, int],
    insertion_contacts: list[tuple[int, int]],
    query_length: int,
) -> scipy.sparse.csr_matrix:
    """Three-pass: map template contacts → add insertion contacts → symmetrize."""
    ...
```

### 5.3 Cython Contact Map Generation

The Cython implementation computes contact maps from 3D coordinates:
1. Extract Cα coordinates from the target structure
2. Compute pairwise distances (squared, to avoid sqrt: threshold = 36 Å²)
3. Generate binary contact matrix (1 if distance² < 36, else 0)
4. Apply alignment mapping: template contacts → query coordinates
5. Handle gaps with gc=2 for short insertions, masking for long insertions (>10 residues)

**Contact threshold**: 6 Angstroms between Cα atoms (original DeepFRI convention). Passed as a parameter, not hard-coded. Default constant: `DEEPFRI_DEFAULT_CONTACT_THRESHOLD = 6.0`.

### 5.4 Chunked Distance Computation for Large Proteins

[Source: performance]

For proteins >2000 residues, compute the NxN distance matrix in row-chunks of 500 to avoid allocating the full matrix:

```python
chunk_size = 500
contacts = lil_matrix((N, N), dtype=np.int8)
for i in range(0, N, chunk_size):
    i_end = min(i + chunk_size, N)
    coords_i = ca_coords[i:i_end]
    for j in range(i, N, chunk_size):
        j_end = min(j + chunk_size, N)
        coords_j = ca_coords[j:j_end]
        dists_sq = cdist(coords_i, coords_j, 'sqeuclidean')
        mask = dists_sq < 36.0
        contacts[i:i_end, j:j_end] = mask
        contacts[j:j_end, i:i_end] = mask.T
```

Peak memory: 500 × 500 × 4 bytes = 1 MB per chunk pair, regardless of protein length.

### 5.5 Quality Metrics Per Alignment

For every contact map transfer, compute and store:

```python
@dataclass
class AlignmentQuality:
    query_id: str
    target_id: str
    sequence_identity: float
    alignment_coverage: float
    gap_fraction: float          # Total gaps / query length
    max_contiguous_gap: int      # Longest uninterrupted gap
    synthetic_contact_fraction: float  # gc-generated contacts / total contacts
    source_database: str         # "pdb", "alphafold", "esmfold"
    source_plddt: float | None   # Mean pLDDT for predicted structures
    confidence_tier: str         # "HIGH", "MEDIUM", "LOW"
```

These metrics are propagated to the output, enabling users to filter predictions by structural confidence.

### 5.6 Parallelization of Contact Map Alignment

[Source: performance]

Contact map alignment is CPU-bound and embarrassingly parallel:

1. **Process pool**: `multiprocessing.Pool(processes=num_cores)` with `--threads` for configuration. Each worker receives coordinates and alignment data, returns contact map.
2. **Pre-filtering**: Filter error IDs and validate structure decompression BEFORE dispatching.
3. **Chunk-based dispatch**: Submit chunks of 100–500 proteins using `pool.map(align_batch, chunks, chunksize=100)` to amortize IPC overhead.
4. **Worker isolation**: Use `multiprocessing` (not `threading`) — a segfault kills only the worker. Set `maxtasksperchild=500` to prevent memory leaks. Wrap each alignment in a 30-second timeout.
5. **Memory management**: After each protein, deallocate the dense distance matrix. Workers maintain no persistent state beyond the substitution table and gc parameter.

**Scaling expectations:**

| Cores | 200K proteins | Wall-clock time |
|-------|---------------|-----------------|
| 4 (laptop) | ~50K/core | ~6–10 hours |
| 16 (workstation) | ~12.5K/core | ~1.5–2.5 hours |
| 32 (HPC) | ~6.25K/core | ~30–60 minutes |

---

## 6. Inference Optimization

### 6.1 ONNX Conversion

Convert DeepFRI's TensorFlow 1.x models to ONNX format:

```bash
python -m tf2onnx.convert \
    --saved-model trained_models/DeepFRI-MERGED_GraphConv_gcd_512-512-512_fcd_1024_ca_10.0_mf \
    --output models/deepfri_gcn_mf.onnx \
    --opset 13
```

Four ontology models (MF, BP, CC, EC) × two branches (GCN, CNN) = 8 ONNX files.

**Validation**: Compare predictions against TensorFlow originals on a 100-protein test set, requiring <0.01 max absolute difference per output logit. [Source: performance]

**Expected speedup**: 2–12x over TensorFlow, depending on model and input size. Smaller proteins see larger speedups because per-inference overhead reduction dominates.

### 6.2 Runtime Configuration with GPU Auto-Detection

```python
def get_execution_providers() -> list[str]:
    """Auto-detect best available execution provider."""
    available = ort.get_available_providers()
    if "CUDAExecutionProvider" in available:
        return ["CUDAExecutionProvider", "CPUExecutionProvider"]
    return ["CPUExecutionProvider"]

def create_session(model_path: str) -> ort.InferenceSession:
    opts = ort.SessionOptions()
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    opts.intra_op_num_threads = min(os.cpu_count(), 8)
    providers = get_execution_providers()
    if "CUDAExecutionProvider" in providers:
        providers[0] = ("CUDAExecutionProvider", {
            "device_id": 0,
            "arena_extend_strategy": "kSameAsRequested",
            "gpu_mem_limit": 2 * 1024 * 1024 * 1024,  # 2 GB
        })
    return ort.InferenceSession(model_path, opts, providers=providers)
```

### 6.3 Sequential Ontology Processing with Memory Cleanup

[Source: performance]

A single DeepFRI ONNX model requires ~2 GB VRAM. Running all four simultaneously would require ~8 GB, exceeding many consumer GPUs. Instead, load one model at a time:

```python
for ontology in ["mf", "bp", "cc", "ec"]:
    predictor = OnnxPredictor(model_path=f"gcn_{ontology}.onnx", providers=providers)
    results[ontology] = predictor.predict_batch(proteins, ontology)
    predictor.cleanup()  # Explicit VRAM release
    gc.collect()
```

Model loading takes ~2–5 seconds; for 200K proteins the inference time dominates, making reload cost negligible (<0.1% of total time).

### 6.4 Length-Sorted Batching with Dynamic Batch Size

[Source: performance]

Sort proteins by sequence length to minimize padding waste, then dynamically compute batch size based on available memory:

```python
def compute_batch_size(max_seq_len: int, device: str) -> int:
    if device == "gpu":
        max_batch = max(1, 1_500_000_000 // (max_seq_len * max_seq_len * 4 + max_seq_len * 1024 * 4))
        return min(64, max_batch)
    else:
        max_batch = max(1, 4_000_000 // (max_seq_len * max_seq_len))
        return min(16, max_batch)
```

**Concrete batch sizes by length range:**

| Protein length | GPU batch size | CPU batch size | Contact map memory per protein |
|---------------|---------------|---------------|-------------------------------|
| <500 | 64 | 16 | <1 MB |
| 500–1000 | 32 | 8 | 1–4 MB |
| 1000–2000 | 8 | 4 | 4–16 MB |
| >2000 | 1 | 1 | >16 MB |

**Proteins >2000 residues**: Process individually (batch_size=1). A 3000-residue protein's adjacency matrix is 36 MB in float32.

**Proteins >5000 residues**: Use CPU even if GPU available (contact map exceeds typical VRAM). Explicitly delete contact map tensors after inference.

**Proteins >10000 residues**: Rejected at input validation with error (outside DeepFRI's training range, memory safety).

### 6.5 GCN/CNN Model Selection

[Source: maintainability]

Branch selection is encapsulated in `ModelSelector`:

```python
class ModelSelector:
    def __init__(self, gcn_predictor: Predictor, cnn_predictor: Predictor):
        self._gcn = gcn_predictor
        self._cnn = cnn_predictor

    def route(self, proteins: list[ProteinInput]) -> tuple[list[ProteinInput], list[ProteinInput]]:
        gcn_batch = [p for p in proteins if p.contact_map is not None
                     and p.synthetic_contact_fraction <= 0.50]
        cnn_batch = [p for p in proteins if p.contact_map is None
                     or p.synthetic_contact_fraction > 0.50]
        return gcn_batch, cnn_batch
```

To add a new model (e.g., TransFun): implement the `Predictor` protocol, register in `model_selector.py` — no changes to pipeline, CLI, or other stages.

### 6.6 Memory Strategy for Large Proteins

[Source: performance]

| Protein Length (N) | Adjacency (float32) | Distance (float32) | Total per protein |
|--------------------|---------------------|---------------------|-------------------|
| 300 | 360 KB | 360 KB | ~720 KB |
| 1000 | 4 MB | 4 MB | ~8 MB |
| 2000 | 16 MB | 16 MB | ~32 MB |
| 3000 | 36 MB | 36 MB | ~72 MB |
| 5000 | 100 MB | 100 MB | ~200 MB |

**Sparse representation**: After computing the dense distance matrix and thresholding, immediately convert to `scipy.sparse.csr_matrix`. Densify only at the ONNX inference boundary. Contact maps are typically 5–15% dense.

**Garbage collection**: Explicitly `del` distance matrices and call `gc.collect()` between proteins >1000 residues.

---

## 7. Confidence Stratification

[Source: critical-review]

### 7.1 Three-Tier Confidence System

Every prediction is tagged with a confidence tier:

| Tier | Criteria | Expected Quality | Label |
|------|----------|-----------------|-------|
| **A** | GCN with hit ≥ 50% identity, gap_fraction < 0.15 | High (Fmax ~0.56 MF) | `HIGH` |
| **B** | GCN with hit 30–50% identity, OR gap_fraction ≥ 0.15 | Moderate (Fmax ~0.48 MF est.) | `MEDIUM` |
| **C** | CNN fallback (no structural hit) | Lower (Fmax ~0.42 MF) | `LOW` |

### 7.2 Per-Prediction Output

```
protein_id    GO_term       score    tier    identity    source_db    gap_fraction
UHGP_00001    GO:0004553    0.92     HIGH    0.73        pdb          0.04
UHGP_00002    GO:0016787    0.78     MEDIUM  0.38        alphafold    0.12
UHGP_00003    GO:0005524    0.65     LOW     -           -            -
```

### 7.3 Composite Confidence Score

[Source: performance]

Beyond tier labels, compute a composite score combining:
- **Model prediction score** (sigmoid output, 0–1)
- **Evidence source tier** (GCN-PDB=1.0, GCN-AF=0.9, GCN-ESM=0.8, CNN=0.6 weight)
- **Sequence identity** to template (normalized, higher = better contact map)
- **Contact map quality proxy**: pLDDT average for AlphaFold templates, resolution for PDB

Users can filter: "show only predictions where composite confidence >0.7 AND evidence source is GCN-PDB or GCN-AF."

### 7.4 Aggregated Quality Report

At the end of a run:

```
=== Metagenomic-DeepFRI Run Summary ===
Total proteins processed: 200,000
  Tier A (HIGH confidence):    160,000 (80.0%)
  Tier B (MEDIUM confidence):   20,000 (10.0%)
  Tier C (LOW confidence):      20,000 (10.0%)

Structural coverage: 90.0%
  PDB matches:         60,000 (30.0%)
  AlphaFold matches:  100,000 (50.0%)
  ESMFold matches:     20,000 (10.0%)

Quality warnings:
  High insertion risk (gap_fraction > 0.15):  3,200
  Very large proteins (> 2000 residues):         150
  Non-standard residue substitutions:          1,800
  Failed PDB extractions (fell through):       5,800
```

---

## 8. Interpretability

### 8.1 Grad-CAM Saliency Maps

DeepFRI's Grad-CAM computes per-residue importance scores for each predicted GO term. For the ONNX pipeline:

**Preferred approach**: Perturbation-based saliency — systematically mask residues (zero-out rows/columns in contact map and sequence features) and measure prediction change. Framework-independent, works with ONNX Runtime directly. Cost: O(N) forward passes per protein per GO term. For a 300-residue protein and top-3 GO terms: 900 forward passes (~1 second on GPU). [Source: performance]

**Alternative**: Lightweight PyTorch model copy for exact gradient computation. Load only when `--saliency` is requested. More accurate but adds a dependency. [Source: critical-review]

**Opt-in via `--saliency`**: Disabled by default for batch runs. `--saliency-top-k 3` computes saliency only for top 3 GO terms per protein. Estimated overhead: ~2x inference time when enabled, ~30% for top-k=3.

### 8.2 Biological Context for GO Term Predictions

[Source: performance]

Enrich each prediction with:
1. **GO term name and definition** from bundled OBO file (~15 MB).
2. **GO term hierarchy**: Parent/child terms showing ontology position.
3. **Information Content (IC) score**: Higher IC = fewer proteins carry this annotation = more informative. Distinguishes "high-confidence generic prediction" from "moderate-confidence specific prediction."
4. **Analogous known proteins**: 2–3 well-characterized SwissProt proteins with the same annotation.

### 8.3 Functional Site Annotation

[Source: critical-review]

Map saliency peaks to known functional annotations:
1. **Active site residues**: Cross-reference high-saliency residues with UniProt active site annotations for the structural template.
2. **Domain boundaries**: Map saliency to Pfam domain boundaries.
3. **Conservation scoring**: For Tier A/B, compute per-residue conservation between query and template.

### 8.4 Structured Annotation Report

[Source: performance]

Generate human-readable report (HTML or TSV) per protein:

```
Protein: UHGP_00042
Length: 347 residues
Structure source: AlphaFold SwissProt (template: P12345, 72% identity)
Evidence tier: GCN-AF

Top predictions:
  GO:0004672 protein kinase activity     score=0.92  IC=8.3
    Key residues: D166, N171, D184 (catalytic loop)
    Known examples: PKC-alpha (P17252), CDK2 (P24941)
  GO:0005524 ATP binding                 score=0.87  IC=5.1
    Key residues: G50-T55 (P-loop), K72
  GO:0006468 protein phosphorylation     score=0.84  IC=6.7

Confidence note: Structure transferred from AlphaFold prediction at 72%
identity. Contact map transfer reliability: HIGH (>50% identity threshold).
```

### 8.5 JSON Output Format for Interpretability

```json
{
  "protein_id": "UHGP_00001",
  "predictions": [
    {
      "go_term": "GO:0004553",
      "go_name": "hydrolase activity, hydrolyzing O-glycosyl compounds",
      "score": 0.92,
      "confidence_tier": "HIGH",
      "evidence": {
        "structural_template": "3WL2_A",
        "template_identity": 0.73,
        "top_saliency_residues": [148, 152, 205, 210, 315],
        "overlapping_active_sites": [148, 205],
        "pfam_domain": "PF00150 (Cellulase)",
        "interpretation": "Prediction driven by residues 148 and 205, which correspond to known catalytic glutamates in the GH5 cellulase family."
      }
    }
  ]
}
```

### 8.6 Biological Verification Workflow

[Source: critical-review]

For biologists verifying predictions:
1. **Quick check**: Look at confidence tier. Tier A predictions with score > 0.8 are generally reliable.
2. **Deeper check**: Examine saliency residues. Do they map to known functional motifs?
3. **Cross-reference**: Compare with EggNOG-mapper or InterProScan results. Concordance increases confidence.
4. **Structure inspection**: For Tier A/B, visualize the structural template with saliency residues highlighted. The pipeline outputs a PyMOL script for this.

---

## 9. Security, Integrity, and Trust

[Source: security]

### 9.1 FASTA Input Validation and Sanitization

Untrusted FASTA input is the primary attack surface. Validation layers applied at CLI boundary before any processing:

1. **Character-level validation**: Accept only IUPAC amino acid alphabet (`ACDEFGHIKLMNPQRSTVWY`) plus ambiguity codes (`BXZJOU*`). Reject sequences containing shell metacharacters, null bytes, or non-ASCII characters. Prevents injection into MMseqs2 command-line invocations.

2. **Selenocysteine (U) handling**: Remove from query set with logged warning. Cannot be represented in VTML80/BLOSUM62 scoring matrices.

3. **Non-standard amino acid codes**: `B`, `Z`, `J`, `X` accepted (MMseqs2 handles them), logged as warnings. `*` (stop codon) triggers sequence truncation at stop position.

4. **Sequence length bounds**: Reject <10 residues (too short for meaningful contact maps) and >10,000 residues (memory safety: 10K × 10K = 100M entries). Warn for >2000 residues.

5. **Header sanitization**: Strip characters that could cause path traversal (`../`, `\0`, `/`). Retain only alphanumeric, underscores, hyphens, periods, pipes.

6. **Duplicate detection**: Duplicate IDs deduplicated (first occurrence kept). Exact sequence duplicates collapsed for processing and expanded in output.

7. **File-level checks**: Valid UTF-8/ASCII, begins with `>`, at least one sequence. Configurable size limit (default 2GB).

All validation runs in a single pass, producing a sanitized FASTA and a validation report (JSON).

### 9.2 Database Integrity and Supply Chain

1. **SHA-256 checksum verification** for every database download. Checksums retrieved over HTTPS.
2. **TLS enforcement**: All downloads use HTTPS. HTTP URLs rejected.
3. **Resumable downloads** with full-file checksum verification after resumption.
4. **FoldComp validation**: Sample N=100 random entries after download, decompress and validate. If >5% fail, reject database.
5. **JSON for error-ID lists (not pickle)**: Pickle files can execute arbitrary code during deserialization (`__reduce__`). JSON is data-only and cannot contain executable payloads. The error-ID list is a simple set of strings — JSON is sufficient and safe.

### 9.3 Model Provenance and Version Tracking

[Source: security]

**Model manifest (`models/manifest.json`):**
```json
{
  "models": {
    "mf_gcn": {
      "file": "DeepFRI_GCN_MF_model.onnx",
      "sha256": "a1b2c3d4...",
      "ontology": "molecular_function",
      "architecture": "gcn",
      "input_spec": {"sequence": "int32[N,L]", "contact_map": "float32[N,L,L]"},
      "output_spec": {"predictions": "float32[N,num_go_terms]"},
      "go_term_list": "go_terms_mf.json",
      "go_term_list_sha256": "e5f6g7h8...",
      "training_date": "2021-03-15",
      "onnx_opset": 13
    }
  }
}
```

**Runtime checks:**
- Verify each ONNX model file matches its manifest SHA-256 before inference
- Verify GO-term annotation file matches its SHA-256 (prevents silent wrong-GO-term mapping)
- Verify `input_spec` dimensions match expected contact map encoding
- Verify output node count matches GO term list length
- Every output file includes provenance header: model hashes, database versions, pipeline version, parameters

### 9.4 Temporary File Security

1. **Isolated temporary directories**: `tempfile.mkdtemp()` with permissions 0o700 per run.
2. **Path traversal prevention**: Database-sourced identifiers sanitized. All paths resolved with `os.path.realpath()` and verified to remain within temp directory.
3. **Race condition mitigation**: `O_CREAT | O_EXCL` flags for atomic create-or-fail. PID-based temp dirs for concurrent runs.
4. **Cleanup**: `atexit` handler + `try/finally`. `--keep-temp` flag for debugging.

### 9.5 Multi-Tenant HPC Considerations

1. **Read-only databases** after setup (`chmod -R a-w`). Setup command outputs post-install reminder.
2. **Separate index directories** via `--index-dir` for users needing different MMseqs2 sensitivity.
3. **No shared writable state** during operation.
4. **World-writable warning**: Pipeline warns if database files are world-writable.
5. **Group-based access**: For lab groups sharing databases, the `setup-database` command accepts `--group <group_name>` to set appropriate Unix group ownership, avoiding world-readable permissions. [Source: security]

---

## 10. CLI and Packaging

### 10.1 Installation

```bash
pip install mdeepfri        # CPU (macOS, ARM, no GPU)
pip install mdeepfri[gpu]   # Linux x86_64 with CUDA
```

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
    "biopython>=1.80",
]

[project.scripts]
mDeepFRI = "mdeepfri.cli:cli"

[project.optional-dependencies]
gpu = ["onnxruntime-gpu>=1.16"]
cpu = ["onnxruntime>=1.16"]
foldseek = ["prostt5>=0.1"]
dev = ["pytest>=7.0", "pytest-cov", "mypy", "ruff", "hypothesis"]
```

MMseqs2 binaries bundled via platform-specific wheels for Linux x86_64, Linux aarch64, macOS arm64/x86_64. `--use-system-mmseqs` for custom installations.

### 10.2 CLI Commands

```bash
# Setup (one-time)
mDeepFRI setup-database --db pdb100 alphafold_swissprot_v4 esmatlas_v2023_02
mDeepFRI setup-database --db alphafold_swissprot_v4 --overwrite --verify-checksums
mDeepFRI setup-database --db pdb100 --group biolab  # Set Unix group ownership
mDeepFRI get-models

# Basic usage (biologist-friendly)
mDeepFRI predict-function -i proteins.fasta -o results/

# Advanced usage (bioinformatician)
mDeepFRI predict-function \
    -i proteins.fasta \
    -o results/ \
    -d /path/to/custom_db \
    --min-identity 0.3 \
    --coverage 0.9 \
    --sensitivity 5.7 \
    --threads 16 \
    --batch-size 128 \
    --saliency \
    --saliency-top-k 3 \
    --output-format tsv json gff3 \
    --confidence-filter HIGH MEDIUM \
    --device gpu \
    --fast  # Skip quality re-search for maximum speed

# Database management
mDeepFRI check-database   # Staleness detection + integrity
mDeepFRI list-databases   # Show available and installed databases
mDeepFRI update-residue-table  # Fetch latest from OpenMM pdbfixer

# Utility
mDeepFRI version
mDeepFRI validate-input -i proteins.fasta  # Check input before long runs
```

**Design principles:**
- Every scientifically relevant parameter exposed with a sensible default
- `-d` supports `multiple=True` for database hierarchy
- `--ontology` accepts one or more ontology codes; defaults to all four (mf, bp, cc, ec)
- Exit codes: 0=success, 1=partial failure (some proteins failed), 2=fatal error

### 10.3 Progress Reporting

```
[Stage 1/5] Searching PDB100...           ████████████████████ 200000/200000 [03:22]
[Stage 1/5] Searching AlphaFold SwissProt  ████████████████████ 140000/140000 [02:45]
[Stage 1/5] Searching ESMFold clusters     ████████████████████  40000/40000  [01:12]
[Stage 2/5] Retrieving structures...       ████████████████████ 180000/180000 [05:30]
[Stage 3/5] Generating contact maps...     ████████████████████ 180000/180000 [15:30]
[Stage 4/5] Running GCN inference (MF)...  ████████████████████ 180000/180000 [08:45]
[Stage 4/5] Running CNN inference (MF)...  ████████████████████  20000/20000  [01:05]
...
[Stage 5/5] Writing results...             ████████████████████ 200000/200000 [00:30]
```

### 10.4 Input Validation

```python
def validate_fasta(fasta_path: Path) -> ValidationResult:
    issues = []
    valid_count = 0
    for record in SeqIO.parse(fasta_path, "fasta"):
        seq = str(record.seq).upper()
        if 'U' in seq:
            issues.append(f"{record.id}: contains selenocysteine (U), will be excluded")
            continue
        non_standard = set(seq) - set("ACDEFGHIKLMNPQRSTVWY")
        if non_standard:
            issues.append(f"{record.id}: non-standard residues {non_standard}, will be substituted")
        if len(seq) > 10000:
            issues.append(f"{record.id}: exceeds 10000 residues ({len(seq)}), will be rejected")
        elif len(seq) > 2000:
            issues.append(f"{record.id}: very long ({len(seq)} residues), may be slow")
        if len(seq) < 10:
            issues.append(f"{record.id}: too short ({len(seq)} residues), will be rejected")
        elif len(seq) < 30:
            issues.append(f"{record.id}: short ({len(seq)} residues), predictions may be unreliable")
        valid_count += 1
    return ValidationResult(valid_count, issues)
```

### 10.5 Python API

```python
from mdeepfri import Pipeline, PipelineConfig

config = PipelineConfig(
    identity_threshold=0.5,
    coverage_threshold=0.9,
    databases=["pdb100", "/path/to/custom_db"],
    ontologies=["mf", "bp"],
    device="cuda",
    threads=16,
)
pipeline = Pipeline(config)
results = pipeline.predict("proteins.fasta")

for prediction in results:
    print(f"{prediction.query_id}: {prediction.go_term} ({prediction.score:.3f})")
```

### 10.6 Docker Images

```dockerfile
# CPU
FROM python:3.11-slim
RUN pip install mdeepfri[cpu]
RUN mDeepFRI get-models
ENTRYPOINT ["mDeepFRI"]

# GPU
FROM nvidia/cuda:11.8-runtime-ubuntu22.04
RUN pip install mdeepfri[gpu]
RUN mDeepFRI get-models
ENTRYPOINT ["mDeepFRI"]
```

### 10.7 Streaming Output for Large Inputs

[Source: maintainability]

For very large inputs (>1M proteins), support chunked processing:

```bash
mDeepFRI predict-function -i huge_catalog.fasta -o results/ --chunk-size 50000
```

Results written incrementally per chunk, keeping peak memory bounded. Also allows downstream tools to begin processing before the full run completes. [Source: security]

---

## 11. Workflow Integration

### 11.1 Standard Bioinformatics Pipeline Position

```
Raw reads → Assembly → Gene calling → Protein prediction
                                          │
                                          ▼
                              ┌──── Annotation ────┐
                              ├─ EggNOG-mapper      │
                              ├─ InterProScan       │
                              ├─ mDeepFRI  ◄────────┤  (drop-in)
                              ├─ HUMAnN             │
                              └─ KEGG/KOfam         │
                                          │
                                          ▼
                              Functional profiling
```

### 11.2 Output Formats

| Format | Use Case | Details |
|--------|----------|---------|
| **TSV** | General analysis, EggNOG-compatible | protein_id, go_term, go_name, score, evidence_source, ontology, template_id, identity, confidence_tier |
| **JSON** | Programmatic consumption | Full prediction details including saliency maps and provenance |
| **GFF3** | Genome browsers (JBrowse, IGV) | GO annotations as features on protein sequences |

**TSV example (EggNOG-compatible):**
```tsv
#query	seed_ortholog	GO_terms	confidence_tier	structural_template	template_identity
UHGP_00001	3WL2_A	GO:0004553,GO:0005975	HIGH	3WL2_A	0.73
UHGP_00002	AF-Q9Y2I1	GO:0016787	MEDIUM	AF-Q9Y2I1	0.38
UHGP_00003	-	GO:0005524	LOW	-	-
```

**GFF3 example:**
```gff3
##gff-version 3
UHGP_00001	mDeepFRI	protein_match	1	350	0.92	.	.	ID=UHGP_00001_MF_1;Name=GO:0004553;Ontology_term=GO:0004553;score=0.92;confidence=HIGH
```

### 11.3 Nextflow / Snakemake Integration

```nextflow
process MDEEPFRI {
    conda 'mdeepfri'
    container 'ghcr.io/bioinf-mcb/mdeepfri:latest'

    input:
    path proteins_fasta

    output:
    path "results/*.tsv", emit: annotations
    path "results/*.json", emit: detailed

    script:
    """
    mDeepFRI predict-function -i ${proteins_fasta} -o results/ \
        --output-format tsv json --threads ${task.cpus}
    """
}
```

```python
# snakemake rule
rule mdeepfri_annotate:
    input: "proteins/{sample}.fasta"
    output: "annotations/{sample}_deepfri.tsv"
    threads: 16
    shell: "mDeepFRI predict-function -i {input} -o annotations/ --threads {threads}"
```

### 11.4 Cross-Referencing with Existing Annotations

[Source: maintainability]

```python
def cross_reference_predictions(
    predictions: list[FunctionPrediction],
    eggnog_annotations: Path | None = None,
    interpro_annotations: Path | None = None,
) -> list[CrossReferencedPrediction]:
    """Merge DeepFRI predictions with existing annotation sources.
    Agreement strengthens confidence. Novel predictions flagged for manual review.
    """
    ...
```

### 11.5 Deduplication for Efficiency

[Source: security]

Exact sequence duplicates (same sequence, different IDs) are collapsed for processing and expanded in output. For metagenomic datasets with many identical proteins, this can significantly reduce computation.

---

## 12. Testing and Validation

### 12.1 Unit Tests

[Source: maintainability — decomposed functions; security — adversarial inputs]

| Component | Test Strategy | Key Cases |
|-----------|--------------|-----------|
| FASTA validation | Synthetic inputs | Selenocysteine, non-standard AA, empty sequences, very long proteins, shell injection in headers (`; rm -rf /`), path traversal in IDs (`../../etc/passwd`), null bytes, non-ASCII |
| Contact map generation | Known PDB structures | Compare computed contacts to published contact maps at 6Å threshold |
| Alignment quality metrics | Synthetic M/I/D strings | Gap fractions, contiguous gaps, edge cases |
| Residue mapping | Hand-crafted alignments | Perfect match (all M), insertions, deletions, mixed |
| Insertion contacts | Parameterized gc values | gc=0 to gc=5, long insertions triggering masking |
| Batching logic | Parameterized tests | Single protein, max batch, memory overflow guard, dynamic batch sizing |
| Staleness detection | Mock databases | Changed hash, changed count, missing manifest |
| Checksum verification | Correct/incorrect/missing checksums | Truncated downloads |
| Model manifest | Mismatched SHA-256, wrong dimensions | Version skew detection |
| Output formatting | Snapshot tests | TSV, JSON, GFF3 for known prediction sets |
| Residue substitution | All 193 entries | Full table coverage |
| Chunked distance matrix | Compare against dense | Proteins of 100, 500, 2000, 3000 residues |
| Error ID filtering | Known bad IDs excluded | Before worker dispatch |

**Concrete alignment unit tests** [Source: maintainability]:

```python
def test_perfect_match_preserves_contacts():
    """Identity alignment (all M) should copy contact map exactly."""
    alignment = "MMMMM"
    mapping, insertions = build_residue_mapping(alignment)
    assert mapping == {0: 0, 1: 1, 2: 2, 3: 3, 4: 4}
    assert insertions == []

def test_single_insertion_generates_local_contacts():
    """Query insertion at position 2 should create contacts to neighbors."""
    alignment = "MMIMM"
    mapping, insertions = build_residue_mapping(alignment)
    assert 2 in insertions
    contacts = generate_insertion_contacts(insertions, query_length=5, gc=2)
    assert (2, 1) in contacts
    assert (2, 3) in contacts

def test_deletion_skips_template_residue():
    """Template insertion (query gap) should skip template residue."""
    alignment = "MMDMM"
    mapping, insertions = build_residue_mapping(alignment)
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

### 12.2 Property-Based Tests

[Source: maintainability]

```python
from hypothesis import given, strategies as st

@given(query_len=st.integers(min_value=10, max_value=500),
       template_len=st.integers(min_value=10, max_value=500))
def test_contact_map_always_square_and_symmetric(query_len, template_len):
    """Any alignment should produce a square, symmetric contact map."""
    ...

@given(gc=st.integers(min_value=0, max_value=5))
def test_generated_contacts_parameter_respected(gc):
    """Insertion contacts extend exactly gc positions in each direction."""
    contacts = generate_insertion_contacts([50], query_length=100, gc=gc)
    for i, j in contacts:
        assert abs(i - j) <= gc
```

### 12.3 Security Tests

[Source: security]

1. **Fuzz testing**: Generate random FASTA files with random bytes. Verify pipeline either rejects gracefully or processes without crashes, hangs, or unexpected file writes.
2. **Concurrent execution**: 10 simultaneous instances on the same database — no interference, no corruption, no race conditions.
3. **Tampered database detection**: Modify a FoldComp database file (flip random bytes), verify checksum validation catches it.
4. **Temporary file security**: Adversarial filenames, concurrent access, cleanup on abnormal exit.

### 12.4 Integration Tests

1. **Reference genome test**: 14,895 proteins from 10 well-characterized bacteria. Compare GO predictions to UniProt annotations. Target: Fmax ≥ 0.50 for MF, ≥ 0.40 for BP.

2. **UHGP subsample test**: 10,000 randomly sampled UHGP proteins. Verify:
   - Structural coverage > 85% at 50% identity
   - No crashes or hangs
   - Runtime < 15 min on GPU, < 2 hours on CPU
   - All output formats parseable

3. **CNN-only test**: 1,000 proteins with artificially removed structural hits. Verify CNN fallback produces valid predictions with correct Tier C labeling.

4. **Cross-tool concordance**: Compare mDeepFRI GO predictions with EggNOG-mapper on 10,000 proteins. Expected: > 0.3 Jaccard for MF terms.

5. **Contact map transfer quality**: 500 proteins with known experimental structures. Transfer contact maps from homologs at 90%, 70%, 50%, 40%, 30% identity. Verify F1 > 0.9 at 50% identity. [Source: performance]

6. **Database version migration**: Test upgrading FoldComp databases and verify staleness detection catches mismatches. [Source: security]

### 12.5 Regression Tests

- Pin 100 diverse proteins with known predictions as regression test fixtures (including edge cases: very short 30 residues, very long >2000, no structural homolog, non-standard residues, insertion-rich >20% gaps)
- On every code change, verify predictions match within floating-point tolerance (rtol=1e-5)
- Track prediction stability across ONNX Runtime versions

### 12.6 Performance Benchmarks

Automated benchmarks tracked in CI:

```python
@pytest.mark.benchmark
def test_throughput_gpu():
    """Process 10K proteins on GPU in < 10 minutes."""
    result = run_pipeline("benchmark_10k.fasta", device="gpu")
    assert result.wall_time < 600

@pytest.mark.benchmark
def test_throughput_cpu():
    """Process 1K proteins on CPU in < 5 minutes."""
    result = run_pipeline("benchmark_1k.fasta", device="cpu")
    assert result.wall_time < 300
```

**Scaling curve**: 1K, 10K, 50K, 100K, 200K proteins to verify linear scaling and identify bottlenecks. [Source: performance]

Track wall-clock time per pipeline stage on reference set. Alert if any stage regresses by >20%.

---

## 13. Resource Requirements and Performance Targets

### 13.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|-------------|
| CPU | 4 cores (Intel i5 / Apple M1+) |
| RAM | 16 GB (8 GB minimum, some stages will be constrained) |
| Disk | 40 GB (databases + models) |
| GPU | None required |
| OS | macOS 12+, Ubuntu 20.04+, Windows 10+ (WSL2) |
| Python | 3.11–3.12 |

**Performance targets for 200K proteins:**
- Database search: ~8–12 hours (4 threads with shrinking query)
- Contact map alignment: ~6–10 hours (4 Cython workers)
- Inference: ~8–16 hours (CPU, sequential ontology models)
- **Total: ~24–48 hours**

**Recommendations for laptop users:**
- Run overnight or over a weekend
- Use `--ontology mf` for molecular function only (4x faster)
- Use `--min-identity 0.6` to reduce alignment volume
- Pre-filter already-annotated proteins

### 13.2 Full Configuration (HPC/Workstation)

| Resource | Requirement |
|----------|-------------|
| CPU | 16+ cores |
| RAM | 32–64 GB |
| Disk | 50 GB (databases + intermediate files) |
| GPU | NVIDIA with ≥ 4 GB VRAM (RTX 3060+, V100, A100) |
| CUDA | 11.8+ |

**Performance targets for 200K proteins:**
- Database search: ~30–60 min (16+ threads with shrinking query)
- Contact map alignment: ~30–60 min (16+ workers, prefetch overlap)
- Inference: ~15–60 min (GPU, length-sorted batching)
- **Total: ~1.5–4 hours**

### 13.3 Memory Budget

| Stage | Laptop (16 GB) | HPC (64 GB) | Notes |
|-------|----------------|-------------|-------|
| MMseqs2 search | 4–8 GB | 8–16 GB | Scales with database size |
| FoldComp decompression + cache | ~350 MB | ~350 MB | Bounded by prefetch queue + LRU cache |
| Contact map alignment (per worker) | ~50 MB | ~50 MB | Chunked for large proteins |
| ONNX inference (GPU) | N/A | ~2 GB VRAM | One model at a time |
| ONNX inference (CPU) | ~4 GB | ~4 GB | One model at a time |
| Output generation | ~1 GB | ~1 GB | 200K results in memory |
| **Peak total** | **~12 GB** | **~22 GB** | Well within hardware limits |

### 13.4 Success Criteria

1. **Coverage**: ≥85% of 200K UHGP proteins receive GCN-based (structure-informed) predictions
2. **Accuracy**: Fmax ≥ 0.50 for MF on the reference genome benchmark
3. **Performance**: 200K UHGP in <48 hours on laptop, <4 hours on GPU workstation
4. **Memory**: Peak RAM <16 GB on laptop, <64 GB on HPC; peak VRAM <2 GB
5. **Usability**: Fresh install to first prediction in <30 minutes (100 Mbps connection)
6. **Reproducibility**: Identical inputs produce identical outputs (deterministic pipeline)
7. **Interpretability**: Every prediction includes evidence source, confidence tier, and optional saliency

---

## 14. Implementation Phases

### Phase 1: Foundation and Core Pipeline (Weeks 1–4)

**Goal**: End-to-end pipeline processing FASTA → GO predictions

1. **Input validation module** with all sanitization rules (Week 1) [Source: security]
   - Character validation, header sanitization, length bounds, selenocysteine filtering
   - Unit tests with adversarial inputs

2. **Inter-stage dataclasses and protocols** in `types.py` (Week 1) [Source: maintainability]
   - All frozen dataclasses, Protocol definitions
   - Database registry with YAML configuration

3. **ONNX model conversion** from TensorFlow 1.x (Week 1–2)
   - Convert all 8 models (4 ontologies × 2 branches)
   - Validate output equivalence with original TF models (rtol=1e-5)
   - Model manifest with SHA-256 provenance [Source: security]

4. **MMseqs2 integration** with shrinking query (Week 2–3)
   - Database creation from FoldComp
   - ShrinkingQueryManager implementation
   - Configurable sensitivity and identity threshold

5. **Contact map alignment pipeline** (Week 3–4)
   - PyOpal alignment with VTML80
   - Cython three-pass algorithm with gc=2
   - Quality metrics computation
   - Long-insertion masking (gc override for gaps > 10)
   - Decomposed into testable sub-functions [Source: maintainability]

6. **Batch inference engine** (Week 4)
   - Length-sorted batching with dynamic batch size
   - GPU/CPU auto-detection
   - Sequential ontology model processing
   - GCN/CNN routing via ModelSelector

**Deliverable**: `mDeepFRI predict-function -i proteins.fasta -o results/` works end-to-end.

### Phase 2: Performance and Scale (Weeks 5–7)

7. **FoldComp prefetch caching** (Week 5) [Source: performance]
   - Batch pre-fetching with bounded queue
   - LRU cache for repeated access
   - Error-ID pre-filtering (JSON format)

8. **Parallelized contact map alignment** (Week 5–6) [Source: performance]
   - Multiprocessing pool with worker isolation
   - Chunk-based dispatch, 30-second timeout
   - Chunked distance computation for large proteins

9. **Overlapped PDB failure fallback** (Week 6) [Source: performance]
   - Thread-safe failure accumulation
   - Overlapped search and alignment

10. **Confidence stratification** (Week 6–7) [Source: critical-review]
    - Three-tier system with quality metrics propagation
    - Composite confidence score
    - Aggregated quality report

11. **Profile and optimize** on 10K UHGP subsample (Week 7)

**Deliverable**: 10K proteins processed in <1 hour on a workstation.

### Phase 3: Quality, Interpretability, and Output (Weeks 8–10)

12. **Quality-aware re-search (Pass 2)** (Week 8) [Source: critical-review]
    - Two-pass database search with Q-score
    - `--fast` mode to skip

13. **Grad-CAM saliency** (Week 8–9)
    - Perturbation-based saliency for ONNX
    - Top-k saliency per protein
    - Functional site cross-referencing

14. **Output formats and enrichment** (Week 9)
    - TSV (EggNOG-compatible), JSON (with saliency), GFF3
    - GO term names, definitions, IC scores
    - Structured annotation reports
    - Provenance headers in all outputs [Source: security]

15. **Database management and integrity** (Week 9–10) [Source: security]
    - Staleness detection with manifests
    - SHA-256 verification
    - Resumable downloads

**Deliverable**: Interpretable predictions with biological context and provenance.

### Phase 4: CLI, Packaging, and Hardening (Weeks 11–13)

16. **CLI polish** (Week 11)
    - Click-based CLI with all flags
    - Progress reporting with tqdm
    - Streaming output for large inputs

17. **Packaging and distribution** (Week 11–12)
    - pyproject.toml with conditional dependencies
    - Bundled MMseqs2 binaries
    - Docker images (CPU and GPU)
    - PyPI publication

18. **Security hardening** (Week 12) [Source: security]
    - Temporary file security
    - Multi-tenant HPC recommendations
    - File permission validation

19. **Workflow integration** (Week 12–13)
    - Nextflow module, Snakemake rule
    - Python API
    - Documentation and tutorials

**Deliverable**: `pip install mdeepfri` works. Production-ready.

### Phase 5: Validation and Release (Weeks 13–15)

20. **Full validation suite** (Weeks 13–14)
    - Reference genome benchmark (14,895 proteins)
    - Full 200K UHGP annotation
    - Cross-tool concordance with EggNOG-mapper
    - Fuzz testing and concurrent execution tests [Source: security]
    - Scaling curve benchmarks
    - Contact map transfer quality validation

21. **Performance benchmarking** (Week 14)
    - Laptop and HPC configurations
    - Per-stage profiling
    - Memory usage tracking

22. **Release** (Week 15)
    - Documentation, installation guide, interpretation guide
    - PyPI release

**Deliverable**: Validated, benchmarked release.

### Phase 6: Advanced Features (Weeks 16+, Optional)

23. Foldseek integration (experimental) [Source: critical-review]
24. PPI feature extension points
25. Adaptive identity threshold (auto-select based on database coverage)
26. TransFun model backend [Source: maintainability]

---

## 15. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| ONNX conversion produces different outputs than TF | Medium | High | Regression test suite with 100 proteins; validate rtol<1e-5; pin opset version |
| FoldComp database version change breaks indices | Medium | Medium | Staleness detection via manifest; suffix resolver + header normalizer abstractions; `--overwrite` rebuild |
| Large proteins (>5000 residues) cause OOM | Low | High | Chunked distance computation; batch_size=1; CPU fallback for very large proteins |
| MMseqs2 binary incompatibility on exotic platforms | Medium | Medium | Docker fallback; `--use-system-mmseqs`; bundled binaries for major platforms |
| PDB download failure during setup | High | Medium | Resumable downloads with SHA-256 verification; retry with exponential backoff |
| GCN hallucination on insertion-rich proteins | Medium | Medium | Gap fraction tracking; long-insertion masking; route to CNN when synthetic_contact_fraction > 0.50 |
| CNN fallback quality degradation for novel metagenomes | Medium | Medium | Confidence stratification; user guidance on Tier C interpretation |
| PyOpal/Cython segfault on malformed structures | Low | High | Error-ID pre-filtering (JSON); multiprocessing isolation; maxtasksperchild=500; 30s timeout per protein |
| ONNX Runtime GPU provider unavailable despite CUDA | Medium | Low | Graceful fallback to CPU with warning message |
| Predicted structure at high identity outperforms PDB at low identity but skipped | Medium | Medium | Two-pass quality-aware re-search with Q-score composite; `--fast` tradeoff documented |
| GO ontology version mismatch between model and user's DB | Low | Medium | Ship GO version used for training; SHA-256 manifest cross-check; warn on mismatch |
| Pickle deserialization attacks via error-ID list | Low | High | Use JSON for all serialized data structures, never pickle [Source: security] |
| Database tampering on multi-tenant HPC | Low | Medium | Read-only databases; world-writable warnings; SHA-256 integrity checks |
| Synthetic contacts (gc=2) degrading GCN | Medium | Medium | Track synthetic_contact_fraction; route to CNN when >50%; log warning when >30% |
| Deterministic reproducibility across runs | Medium | Low | Fix random seeds; document ONNX Runtime threading non-determinism |

---

## Appendix A: Key Parameters Reference

| Parameter | Default | Range | Effect |
|-----------|---------|-------|--------|
| `--min-identity` | 0.5 | 0.3–1.0 | Minimum sequence identity for contact map transfer |
| `--coverage` | 0.9 | 0.5–1.0 | Minimum alignment coverage |
| `--sensitivity` | 5.7 | 1.0–7.5 | MMseqs2 search sensitivity |
| `--batch-size` | 64 (GPU) / 16 (CPU) | 1–256 | Proteins per inference batch |
| `--threads` | auto (all cores) | 1–128 | CPU threads for search and alignment |
| `--generated-contacts` | 2 | 0–5 | Synthetic contacts per gap position |
| `--max-gap-for-gc` | 10 | 1–50 | Max contiguous gap length for synthetic contacts |
| `--saliency-top-k` | 0 (off) | 0–20 | GO terms per protein for saliency computation |
| `--device` | auto | cpu/gpu | Force execution device |
| `--contact-threshold` | 6.0 | 4.0–10.0 | Cα distance threshold in Angstroms |
| `--chunk-size` | 0 (no chunking) | 1000+ | Proteins per processing chunk for streaming |
| `--fast` | false | flag | Skip quality re-search, use strict PDB-first ordering |
| `--ontology` | mf bp cc ec | mf/bp/cc/ec | Which ontologies to predict |

## Appendix B: Foldseek Integration Design (Experimental)

[Source: critical-review]

For proteins in Tier C (no MMseqs2 hit above threshold), optional Foldseek-mediated rescue:

```
Tier C proteins → ProstT5 (predict 3Di, ~8 GB VRAM)
  → Foldseek search against structure databases
  → If hit found: extract contact map, tag as Tier B* (Foldseek-mediated)
  → If no hit: remain Tier C (CNN fallback)
```

Expected recovery: 30–50% of Tier C proteins, reducing CNN fallback from ~10% to ~5–7%.

**Caution**: ProstT5 3Di prediction accuracy varies by protein family. All Foldseek-mediated predictions carry `B*` designation reflecting additional uncertainty.

## Appendix C: Dimension Analysis Summary

### Winner per Dimension

| Dimension | Weight | Winner | Justification |
|-----------|--------|--------|---------------|
| Architecture & Scalability | 3 | Maintainability | Protocol-based interfaces provide the cleanest extensible skeleton |
| Usability & Biologist Experience | 3 | Critical-review | Best confidence stratification and biological verification workflow |
| ML Pipeline Optimization | 2 | Performance | Most detailed and actionable batching, caching, and memory strategies |
| Integration & Extensibility | 1 | Maintainability | YAML-configured database registry and plugin architecture |
| Testing & Validation | 1 | Maintainability + Security | Property-based tests complement fuzz testing and integrity checks |

### Key Disagreement Resolutions

| Topic | Classification | Resolution |
|-------|---------------|------------|
| Shrinking query implementation | COMPLEMENTARY | Maintainability's clean abstraction + Performance's overlapped execution |
| Two-pass search vs. strict ordering | GENUINE TRADE-OFF | Two-pass as default, `--fast` flag for speed-first |
| Pickle vs. JSON for error IDs | ARBITRARY DIVERGENCE | JSON chosen (Security's rationale: pickle can execute code) |
| Python version requirement | ARBITRARY DIVERGENCE | 3.11+ (maintainability) — narrower but modern |
| Perturbation vs. gradient saliency | GENUINE TRADE-OFF | Perturbation as default (ONNX-native); gradient as alternative |
| Input length limits | COMPLEMENTARY | Security's 10K max + Critical-review's 5K processing warning |

### Unique Insights Included

- **[Source: critical-review]**: Tiered identity thresholds with quantified UHGP trade-offs; quality-weighted Q-score composite; synthetic contact masking for long insertions; CNN fallback impact per GO category; Foldseek evaluation with honest limitations; biological verification workflow
- **[Source: maintainability]**: Frozen dataclasses for immutable data flow; Protocol over ABC justification; registry patterns for header normalization and databases; decomposed alignment functions; JSON residue table with CLI update command; property-based tests with Hypothesis; streaming FASTA chunking; pipeline orchestrator with error ID filtering
- **[Source: performance]**: Overlapped PDB failure fallback with threading.Event mechanism; FoldComp prefetch with bounded queue and LRU cache; chunked distance computation; dynamic batch size formula; concrete memory analysis table; worker isolation with maxtasksperchild; scaling expectations per core count; GO term IC scores and analogous proteins for interpretability; structured annotation report
- **[Source: security]**: FASTA sanitization as attack surface; JSON over pickle rationale; model provenance manifest with SHA-256 cross-checks; temporary file O_CREAT|O_EXCL; multi-tenant HPC recommendations with --group flag; fuzz testing and concurrent execution tests; TLS enforcement

### Unique Insights Excluded

- **Performance**: Torch cuda.empty_cache() call — unnecessary with ONNX Runtime (no torch dependency in main path)
- **Maintainability**: `pydantic>=2.0` for config — included in dependencies but not elaborated since YAML config suffices
- **Critical-review**: Web API for small-scale queries (Phase 4 optional) — too speculative for implementation plan
