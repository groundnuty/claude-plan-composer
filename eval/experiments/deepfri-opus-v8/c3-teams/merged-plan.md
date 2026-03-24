# Merged Plan

## Metagenomic-DeepFRI: Scalability Plan for 200K+ Protein Function Prediction

### Executive Summary

This plan transforms DeepFRI from a single-protein TensorFlow tool into a modular, metagenomics-scale pipeline capable of annotating 200K+ proteins from the UHGP catalog. The architecture is organized around five independently testable, versionable, and replaceable components communicating through typed frozen dataclasses: (1) MMseqs2 homolog search with shrinking-query optimization, (2) FoldComp structure retrieval with integrity verification and prefetch caching, (3) PyOpal-based contact map alignment with quality-aware gap handling, (4) ONNX Runtime inference with length-sorted batching and sequential ontology processing, and (5) confidence-stratified output with interpretability annotations. The system supports both a biologist's laptop (CPU-only, ~24–48h for 200K proteins) and HPC nodes with GPUs (~1–3h), packaged as `pip install mdeepfri` with a Click CLI.

**Scale target**: 200,000 proteins from UHGP, completable in <4 hours on a GPU workstation or <48 hours on a CPU-only laptop.

---

## Dimension Comparison Table

| Dimension | Weight | Winner | Justification |
|-----------|--------|--------|---------------|
| Architecture & Scalability | 3 | **Maintainability** + Performance | Maintainability's Protocol-based 5-stage architecture provides the cleanest extensibility; Performance's overlapped PDB fallback and shrinking-query detail provide the best throughput |
| Usability & Biologist Experience | 3 | **Critical-Review** + Maintainability | Critical-review's confidence stratification (HIGH/MEDIUM/LOW) gives biologists actionable quality signals; Maintainability's CLI structure is cleanest |
| ML Pipeline Optimization | 2 | **Performance** + Critical-Review | Performance's chunked distance computation, dynamic batch sizing, and FoldComp prefetch are most detailed; Critical-review's insertion masking improves prediction quality |
| Integration & Extensibility | 1 | **Maintainability** | DatabaseRegistry with YAML config, Protocol-based extension points, and frozen dataclass contracts are the most extensible |
| Testing & Validation | 1 | **Critical-Review** + Maintainability + Security | Critical-review's contact map validation benchmarks, Maintainability's property-based tests, and Security's fuzz testing combine for the most thorough validation |

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 Homology-Based Contact Map Transfer

The core strategy avoids de novo structure prediction by transferring contact maps from structurally characterized homologs found via sequence search. This exploits the biophysical principle that proteins sharing >50% identity adopt conserved folds with reliable residue-residue contact patterns (global F1 >0.9 for contact map reconstruction at this threshold).

**Pipeline flow:**
```
Input FASTA (200K proteins)
  → Input validation & sanitization (Section 8)
  → MMseqs2 search against PDB100 (experimental structures)
  → MMseqs2 search against AlphaFold SwissProt (shrunk query set)
  → MMseqs2 search against ESMFold highquality_clust30 (further shrunk)
  → (Optional) Quality-aware re-search for low-identity PDB hits
  → Remaining unmatched → CNN fallback (sequence-only)
  → ONNX inference (GCN or CNN per protein)
  → Confidence-stratified output with evidence provenance tags
```

**Key parameters (with justification):**
- **Sequence identity threshold**: 50% default. Contact map transfer F1 > 0.9 above this threshold per benchmarks; variance increases sharply below, making quality unpredictable without ground truth. Configurable via `--identity` (range: 0.3–1.0). [Source: critical-review]
- **Coverage threshold**: 90%. Prevents partial-domain matches that would leave large regions of the contact map empty or synthetically filled. A 300-residue query matched to a 100-residue domain at 95% identity would produce a mostly-zero contact map, degrading GCN prediction quality. Configurable via `--coverage` (range: 0.5–1.0).
- **MMseqs2 sensitivity**: 5.7 (1.0–7.5 scale). Balances runtime (hours vs. days) against homolog recovery. Sensitivity 7.5 approaches BLAST recall but at 5–10x runtime cost; lower values miss remote homologs above our identity threshold. Configurable via `--sensitivity`.
- **Generated contacts (gc)**: 2. For alignment gaps (query insertions), synthetic contacts to 2 nearest sequential neighbors. Benchmarked to provide optimal F1 with narrow confidence intervals; gc=3 is marginally better at very low identities but with higher variance.
- **Contact threshold**: 6 Angstrom C-alpha distance (original DeepFRI convention). Implementation compares squared distances (36 Å²) to avoid sqrt computation — meaningful for N>1000 proteins with N² distance matrices.

### 1.2 Tiered Confidence System [Source: critical-review]

Every prediction is tagged with a confidence tier based on how the contact map was obtained:

| Tier | Criteria | Expected Quality | Output Label |
|------|----------|-----------------|--------------|
| **A** | GCN with structural hit ≥50% identity, gap_fraction <0.15 | High (Fmax ~0.56 MF) | `HIGH` |
| **B** | GCN with structural hit 30–50% identity, OR gap_fraction ≥0.15 | Moderate (Fmax ~0.48 MF est.) | `MEDIUM` |
| **C** | CNN fallback (no structural hit) | Lower (Fmax ~0.42 MF) | `LOW` |

**Justification for not defaulting to 30%**: The 50% threshold remains the default because at-scale metagenomics users need predictable quality. The 30% tier is available via `--identity 0.3` but produces predictions tagged as `MEDIUM` confidence. This allows downstream analyses to filter or weight predictions by structural confidence.

**Evidence source tags** propagated through entire pipeline:
- `GCN-PDB`: Contact map from experimental structure (highest confidence)
- `GCN-AF`: Contact map from AlphaFold prediction
- `GCN-ESM`: Contact map from ESMFold prediction
- `CNN`: Sequence-only (no structural homolog found)

### 1.3 Shrinking-Query Optimization [Source: performance]

The shrinking-query mechanism is the single largest performance lever for the search phase. After searching each database, successfully aligned sequences are removed from the query FASTA before the next search.

**Concrete implementation:**

1. **Initial batch**: Write all 200K protein sequences to a single MMseqs2 query database using `mmseqs createdb`. This is a one-time O(N) operation producing a binary database (~200MB for 200K proteins of average length 300).

2. **Search PDB100**: Run `mmseqs search` with `--threads <all_cores> -s 5.7 --min-seq-id 0.5 -c 0.9`. Parse results to identify successfully aligned query IDs.

3. **Shrink for AlphaFold**: Extract the set of unaligned query IDs. **Critically, PDB hits are NOT removed** — they are retained because ~10% of PDB contact map extractions fail (missing residues, non-standard amino acids, inconsistent chain labeling). These proteins need a predicted-structure fallback. Use `mmseqs createsubdb` with the filtered ID list for O(k) extraction.

4. **Search AlphaFold SwissProt**: Search the shrunk query database.

5. **Search ESMFold clust30**: Shrink again. If PDB captured 30% and AlphaFold captured 50%, only ~20% of queries (40K proteins) are searched against ESMFold.

**Total search time reduction**: 3–5x compared to searching all 200K against every database.

For 200K UHGP proteins:
- After PDB: ~60K hits removed, 140K remaining
- After AlphaFold: ~100K hits removed, 40K remaining
- After ESMFold: ~18K hits removed, 22K remaining (CNN fallback)
- Total MMseqs2 runtime: ~30 min on 16 threads (vs. ~90 min without shrinking)

### 1.4 Tiered Database Quality Hierarchy

| Priority | Database | Source | Rationale |
|----------|----------|--------|-----------|
| 1 | PDB100 | Experimental (X-ray, cryo-EM, NMR) | Validated coordinates, highest confidence |
| 2 | AlphaFold SwissProt | AF2 predictions | High quality (median GDT >90 for confident regions) |
| 3 | ESMFold clust30 | ESM predictions | Broadest coverage, lower average accuracy |

A PDB match at 60% identity generally yields a more reliable contact map than an ESMFold match at 80% identity because experimental ground truth compensates for lower sequence similarity.

### 1.5 Quality-Aware Re-Search (Optional) [Source: critical-review]

For PDB hits with identity <70%, also search AlphaFold/ESMFold using a composite quality metric:

```
Q = w_id * seq_identity + w_cov * coverage + w_src * source_bonus + w_plddt * plddt_norm
```
Where:
- `w_id = 0.4` (sequence identity, strongest predictor of contact map quality)
- `w_cov = 0.2` (alignment coverage)
- `w_src = 0.2` (source bonus: PDB=1.0, AlphaFold=0.8, ESMFold=0.6)
- `w_plddt = 0.2` (normalized pLDDT for predicted structures; 1.0 for PDB)

**Enabled via `--quality-recheck`** (opt-in, adds ~20% runtime). Default behavior uses strict PDB-first with shrinking query for maximum speed. The 70% threshold for triggering cross-database comparison is based on the empirical observation that above 70% identity from any source, contact maps are consistently high quality regardless of source. [Source: critical-review]

**Trade-off**: ~20% additional runtime for potentially better structural matches on ~15% of queries. Recommended for high-stakes annotation projects, not for routine screening.

**Illustrative scenario** [Source: critical-review]: A query protein has a PDB hit at 55% identity (experimental, 2.5 Å resolution) and an AlphaFold hit at 90% identity (pLDDT >90). The AlphaFold structure at 90% identity almost certainly produces a better contact map — at 90% identity the backbone fold is nearly identical, and high-pLDDT predictions match experimental structures within 1 Å RMSD. The PDB structure at 55% identity requires alignment across more divergent sequences with more insertions/deletions, introducing alignment artifacts.

**Quantified UHGP coverage trade-off** [Source: critical-review]:
- At 50% threshold: ~180K GCN predictions, ~20K CNN fallback
- At 30% threshold: ~194K GCN predictions (but ~28K in the 30–50% range with higher variance), ~6K CNN fallback
- Net effect: 14K additional structure-informed predictions, of which ~2–3K may have degraded contact maps (F1 <0.7)
- Users processing well-characterized gut microbiome proteins benefit less (coverage already high); users with novel environmental metagenomes benefit more but face higher variance risk

### 1.6 Overlapped PDB Failure Fallback [Source: performance]

The ~10% PDB alignment failure rate creates a performance trap if handled sequentially. The pipeline uses overlapped execution:

```
Timeline:
t0: MMseqs2 search PDB (all 200K)
t1: Begin PDB contact map alignment (parallel workers)
    |-- Simultaneously: collect PDB-unaligned queries
    |-- As PDB alignment failures accumulate in a thread-safe set:
t2: Build AlphaFold query set = (PDB-unaligned) UNION (PDB-align-failed so far)
    MMseqs2 search AlphaFold (runs while remaining PDB alignments finish)
t3: Late PDB failures added to ESMFold query set
    Process AlphaFold alignments
t4: MMseqs2 search ESMFold
    Process ESMFold alignments
t5: CNN fallback for remaining proteins
```

The main thread monitors the alignment pool's completed fraction. Once >80% of PDB alignments are complete, it builds the AlphaFold query set with known failures and starts the AlphaFold search without waiting for the remaining 20%. Late PDB failures are appended to the ESMFold query set. This overlap saves ~15–30 minutes on a workstation.

**Implementation detail**: Use `threading.Event` or `multiprocessing.Manager().dict()` to share failure status between the alignment pool and the main thread. [Source: performance]

**Implementation within the Protocol architecture** [Source: maintainability]: The overlapped execution is encapsulated in a `PipelineOrchestrator` class that coordinates the stage Protocols. The individual stage implementations (HomologSearcher, ContactMapAligner) remain clean and sequential — the orchestrator manages the async coordination.

### 1.7 Contact Map Alignment Algorithm

When query and template differ in length, contact maps cannot be directly copied. The algorithm uses PyOpal with the VTML80 scoring matrix for pairwise alignment refinement.

**Why VTML80 over BLOSUM62:** VTML80 is parameterized at ~80 PAM units of evolutionary distance, better suited for the 30–60% identity range that dominates search results. BLOSUM62 is optimized for closer homologs.

**Three-pass contact map transfer (Cython):**
1. Build residue index mapping from template to query using the alignment string (M/I/D notation from PyOpal). Template insertions (query gaps) map to -1 (skip).
2. For query insertions (no template residue): generate synthetic contacts to the nearest gc=2 sequential neighbors. **For insertions >10 residues**: mask those regions in the contact map (set to zero) instead of generating synthetic contacts, as gc=2 produces structurally meaningless linear contact patterns for long insertions. [Source: critical-review]
3. Translate all template contacts to query coordinates, set diagonal to 1, symmetrize.

**Long insertion masking** [Source: critical-review]:
```python
# In contact map alignment, for gaps longer than max_gap_for_gc:
if contiguous_gap_length > max_gap_for_gc:  # default: 10
    for pos in gap_positions:
        contact_map[pos, :] = 0
        contact_map[:, pos] = 0
        contact_map[pos, pos] = 1  # Self-contact preserved
```

**max_gap_for_gc = 10** (configurable via `--max-gap-for-synthetic-contacts`): Insertions of 1–10 residues typically form loops connecting conserved secondary structure, where gc=2 is biologically reasonable. Above 10 residues, insertions likely form secondary structure with non-local contacts that gc=2 cannot capture. The GCN sees linear patterns and may hallucinate features.

### 1.8 Non-Standard Residue and Error Handling

- **Substitution table**: 193 entries from OpenMM's pdbfixer, stored as a JSON data file (not hardcoded) for independent versioning and updates. Loaded once at startup into a dictionary for O(1) lookup. [Source: maintainability]
- **Selenocysteine (U residue)**: Removed from query set with a logged warning — cannot be represented in standard alignment scoring matrices (VTML80, BLOSUM62). [Source: security]
- **Known broken FoldComp entries**: A JSON error-ID list for `highquality_clust30` is loaded at startup into a `frozenset` for O(1) lookup. JSON format used instead of pickle to prevent arbitrary code execution during deserialization. [Source: security]
- **PDB parsing failures**: Log warning, mark protein for re-search against predicted databases. Roughly 10% of PDB structures have issues.

### 1.9 CNN Fallback for Unmatched Proteins

For proteins with no structural homolog above the identity threshold (~10% for UHGP, higher for divergent metagenomes), DeepFRI's CNN branch provides sequence-only predictions. The CNN captures local sequential patterns but misses long-range spatial relationships captured by the GCN.

**Impact on overall annotation quality** [Source: critical-review]:
- CNN Fmax ~0.42 for MF vs. GCN Fmax ~0.56 for MF (from original DeepFRI paper)
- If 90% of predictions are GCN and 10% are CNN, blended Fmax is ~0.546 — ~2.5% degradation
- Degradation is not uniform: CNN fallback most impacts Molecular Function (MF) terms that depend on active site geometry; least impacts Cellular Component (CC) terms inferable from signal peptides

---

## 2. Component Architecture and Boundaries [Source: maintainability]

### 2.1 Five-Stage Pipeline with Explicit Interfaces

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

**Pre-stage: Input Validation** (Section 8) runs before Stage 1 as a mandatory pre-processing step. [Source: security]

### 2.2 Inter-Stage Data Contracts (Frozen Dataclasses)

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
    gap_fraction: float  # Total gaps / query length [Source: critical-review]
    max_contiguous_gap: int  # Longest uninterrupted gap [Source: critical-review]
    synthetic_contact_fraction: float  # Fraction of contacts from gap-filling
    confidence_tier: ConfidenceTier  # Enum: HIGH, MEDIUM, LOW [Source: critical-review]

class ConfidenceTier(Enum):
    HIGH = "HIGH"      # ≥50% identity, gap_fraction <0.15
    MEDIUM = "MEDIUM"  # 30-50% identity OR gap_fraction ≥0.15
    LOW = "LOW"        # CNN fallback

@dataclass(frozen=True)
class FunctionPrediction:
    query_id: str
    go_term: str
    go_name: str
    score: float
    model_type: str  # "GCN-PDB", "GCN-AF", "GCN-ESM", "CNN"
    ontology: str  # "MF", "BP", "CC", "EC"
    confidence_tier: ConfidenceTier
    saliency_residues: list[int] | None

@dataclass(frozen=True)
class SaliencyResult:
    query_id: str
    go_term: str
    residue_scores: np.ndarray  # Per-residue importance (0-1)
    top_residues: list[int]  # Indices of most contributing residues
```

**Design rationale:** Frozen dataclasses enforce immutability between stages, making data flow predictable and debuggable. Each stage can be tested in isolation by constructing its input dataclass directly. The `DatabaseTier` enum and `model_type` string propagate provenance through the entire pipeline.

### 2.3 Protocol-Based Extension Points

Each stage defines a `Protocol` (Python typing.Protocol) rather than an abstract base class, enabling structural subtyping:

```python
class HomologSearcher(Protocol):
    def search(self, queries: Path, db: Path, params: SearchParams) -> list[HomologHit]: ...

class ContactMapAligner(Protocol):
    def align_and_transfer(
        self, query_sequence: str, template_sequence: str,
        template_coordinates: np.ndarray, contact_threshold_angstrom: float,
        generated_contacts: int,
    ) -> AlignedContactMap: ...

class Predictor(Protocol):
    def predict_batch(
        self, sequences: Sequence[str],
        contact_maps: Sequence[AlignedContactMap | None], ontology: str,
    ) -> list[list[FunctionPrediction]]: ...
    def supported_ontologies(self) -> list[str]: ...
    def cleanup(self) -> None: ...

class OutputFormatter(Protocol):
    def format(self, predictions: list[FunctionPrediction], fmt: str) -> str: ...
```

**Why Protocol over ABC:** Protocols allow duck-typing compatibility — a future TransFun model wrapper only needs to implement the interface without inheriting from any mdeepfri class. This is critical for future extensibility because alternative model backends may come from external packages with their own class hierarchies.

### 2.4 Module Structure

```
mdeepfri/
├── __init__.py
├── cli.py                          # Click CLI entry points
├── pipeline.py                     # PipelineOrchestrator (wires stages, manages overlapped execution)
├── config.py                       # Pydantic settings with YAML/env support
├── types.py                        # All inter-stage dataclasses
│
├── validation/                     # Pre-stage: Input Validation [Source: security]
│   ├── __init__.py
│   ├── fasta_validator.py          # 7-layer FASTA validation
│   └── tests/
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
│   ├── foldcomp.py                 # FoldComp decompression with prefetch [Source: performance]
│   ├── pdb_parser.py              # PDB file parsing + residue normalization
│   ├── database_registry.py        # YAML-configured ordered database config
│   ├── suffix_resolver.py          # FoldComp suffix-sniffing abstraction
│   ├── header_normalizer.py        # Registry pattern for header normalization
│   ├── residue_table.py            # Non-standard residue substitution (193 entries, JSON)
│   └── tests/
│
├── alignment/                      # Stage 3: Contact Map Alignment
│   ├── __init__.py
│   ├── protocol.py                 # ContactMapAligner protocol
│   ├── pyopal_aligner.py          # PyOpal + VTML80 alignment
│   ├── contact_map_transfer.pyx    # Cython three-pass algorithm with insertion masking
│   ├── gap_contacts.py             # Synthetic contact generation (gc parameter)
│   └── tests/
│
├── inference/                      # Stage 4: Inference
│   ├── __init__.py
│   ├── protocol.py                 # Predictor protocol
│   ├── onnx_predictor.py          # ONNX Runtime inference
│   ├── model_selector.py           # GCN-vs-CNN branch routing
│   ├── model_manifest.py           # SHA-256 model provenance [Source: security]
│   ├── batch_manager.py            # Length-sorted batching with dynamic sizing
│   └── tests/
│
├── output/                         # Stage 5: Result Aggregation
│   ├── __init__.py
│   ├── aggregator.py               # Merge predictions across ontologies
│   ├── formatters.py               # TSV, JSON, GFF3 output formats
│   ├── interpretability.py         # Saliency/GradCAM post-processing
│   ├── quality_report.py           # Aggregated run summary [Source: critical-review]
│   └── tests/
│
├── databases/                      # Database management
│   ├── __init__.py
│   ├── downloader.py               # Resumable downloads with integrity checks [Source: security]
│   ├── index_builder.py            # MMseqs2 index creation + staleness detection
│   ├── error_ids.py                # Known-broken entry management (JSON)
│   └── tests/
│
└── utils/
    ├── fasta.py                    # FASTA I/O
    ├── gpu_detect.py               # ONNX Runtime provider selection
    └── logging.py                  # Structured logging with tqdm integration
```

### 2.5 Database Registry Pattern [Source: maintainability]

The ordered database search (PDB → AlphaFold → ESMFold) is defined as a configurable YAML registry, not hard-coded:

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

### 2.6 Header Normalizer Registry [Source: maintainability]

Different databases use different FASTA header formats. The normalizer uses a registry pattern instead of inline sed commands:

```python
@register("esm_strip_prefix")
def esm_strip_prefix(header: str) -> str:
    """Strip 'ESMFOLD V0 PREDICTION FOR' prefix from ESM database headers."""
    prefix = "ESMFOLD V0 PREDICTION FOR "
    return header[len(prefix):] if header.startswith(prefix) else header
```

**Why a registry instead of sed?** The original pipeline uses `sed` to strip ESM prefixes. This is fragile and poses a security risk — if ESM changes their prefix format, a sed command buried in a shell call silently produces wrong results. The registry pattern makes normalization explicit, testable, and visible. [Source: security] The sed pattern is hardcoded (not constructed from user input or database content), preventing injection attacks. The suffix-sniffing function probes a fixed number of known test entries rather than trusting database metadata. [Source: security]

---

## 3. Inference Optimization for 200K+ Proteins

### 3.1 TensorFlow to ONNX Conversion

The original DeepFRI uses TensorFlow 1.x — effectively unmaintainable due to CUDA version conflicts and large memory footprint. Converting to ONNX format provides:
- **2–12x inference speedup** from graph optimizations (operator fusion, memory planning, constant folding) and optimized CPU kernels (MKL-DNN on Intel, Accelerate on Apple Silicon).
- **Automatic GPU detection**: ONNX Runtime uses CUDAExecutionProvider when CUDA is available, CPUExecutionProvider otherwise. A single DeepFRI model requires ~2GB VRAM.
- **Conditional packaging**: `onnxruntime-gpu` on Linux x86, `onnxruntime` (CPU-only) on macOS/ARM.

**Conversion validation**: Compare predictions against TensorFlow originals on a 100-protein test set, requiring <0.01 max absolute difference per output logit.

### 3.2 Hardware-Adaptive Execution

```python
def get_execution_providers() -> list[str]:
    available = ort.get_available_providers()
    if "CUDAExecutionProvider" in available:
        return ["CUDAExecutionProvider", "CPUExecutionProvider"]
    return ["CPUExecutionProvider"]
```

**VRAM management — sequential ontology model execution:**
A single DeepFRI ONNX model requires ~2 GB VRAM. Running all four ontology models simultaneously would require ~8 GB, exceeding many consumer GPUs. Instead:
1. Load MF model, process ALL protein batches, collect results, explicitly delete session (`del session; gc.collect()`).
2. Load BP model, process all batches, delete.
3. Repeat for CC and EC.
4. Peak VRAM: ~2 GB (one model at a time), not 8 GB.

Model loading takes ~2–5 seconds per model; for 200K proteins, inference time dominates, making reload cost negligible (<0.1% of total time). [Source: performance]

### 3.3 Length-Sorted Batching with Dynamic Batch Size [Source: performance]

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

Proteins are sorted by sequence length before batching to minimize padding waste. A batch of proteins with lengths [295, 298, 300, 302, 305] pads to 305, wasting <4% compute. A naive batch mixing [50, 300, 2000] would pad to 2000, wasting ~85% compute.

### 3.4 Memory Strategy for Large Protein Contact Maps [Source: performance]

The NxN adjacency matrix grows quadratically — the primary memory bottleneck:

| Protein length (N) | Adjacency matrix (float32) | Total per protein |
|--------------------|---------------------------|-------------------|
| 300 | 360 KB | ~720 KB |
| 1000 | 4 MB | ~8 MB |
| 2000 | 16 MB | ~32 MB |
| 5000 | 100 MB | ~200 MB |

**Strategy:**
1. **Squared-distance shortcut**: Compare squared Euclidean distances (threshold: 36 Å²) instead of computing sqrt. Saves ~4 million sqrt calls per protein at N=2000.
2. **Sparse representation**: After thresholding, immediately convert to `scipy.sparse.csr_matrix`. Contact maps are typically 5–15% dense. Convert to dense only at the ONNX inference boundary.
3. **Chunk-based distance computation for proteins >2000 residues**: Compute in row-chunks of 500 residues to avoid allocating the full NxN matrix simultaneously. Peak memory: 500 × 500 × 4 bytes = 1 MB per chunk pair, regardless of protein length.
4. **Explicit garbage collection** between proteins >1000 residues.
5. **Length-based routing**: Proteins >5000 residues are rejected with a warning (outside DeepFRI's training range; contact map = 100 MB). Proteins 2000–5000 get chunk-based computation with batch_size=1.

### 3.5 FoldComp Decompression: Prefetch Caching [Source: performance]

FoldComp supports random access but each decompression has ~1–5ms overhead. At 200K proteins, sequential decompression takes 200–1000 seconds.

**Strategy:**
1. **Batch-based pre-fetching with bounded queue**: Divide proteins into batches of 1000. While the current batch undergoes contact map alignment (CPU-bound Cython), pre-fetch the next batch's structures in a background thread pool (maxsize=2 batches prefetched).
2. **Thread pool size**: 2–4 decompression threads. FoldComp is I/O-bound; more threads provide diminishing returns.
3. **LRU cache for repeated access**: Cache decompressed structures (maxsize=5000, ~250 MB at 50KB per structure) for highly conserved proteins (e.g., ribosomal proteins) that are best hits for multiple queries.
4. **Bounded memory**: Prefetch queue (~100 MB) + LRU cache (~250 MB) = ~350 MB total.
5. **Error ID pre-filtering**: Filter target IDs against JSON error-ID list before dispatching to decompression threads.

### 3.6 Parallelization Strategy for Contact Map Alignment [Source: performance]

Contact map alignment is CPU-bound and embarrassingly parallel:

1. **Process pool**: `multiprocessing.Pool(processes=num_cores)` with configurable `--threads`.
2. **Pre-filtering**: Filter error-IDs and validate structures BEFORE dispatching to the pool.
3. **Chunk-based dispatch**: Submit chunks of 100–500 proteins using `pool.map(align_batch, chunks, chunksize=100)` to amortize IPC overhead.
4. **Worker isolation for segfault resilience**: Use `multiprocessing` (not threading) — segfault kills only the worker. Set `maxtasksperchild=500` to periodically recycle workers. Wrap each alignment in a 30-second timeout; exceeded timeouts fall back to CNN.
5. **Memory management**: Workers maintain no persistent state beyond substitution table and gc parameter.

**Scaling expectations:**

| Cores | 200K proteins | Wall-clock time |
|-------|--------------|-----------------|
| 4 (laptop) | ~50K/core | ~6–10 hours |
| 16 (workstation) | ~12.5K/core | ~1.5–2.5 hours |
| 32 (HPC) | ~6.25K/core | ~30–60 minutes |

### 3.7 Performance Targets

| Configuration | Hardware | 200K Proteins | Per-stage breakdown |
|--------------|----------|---------------|---------------------|
| Minimal | Laptop, 4–8 cores, no GPU, 16 GB RAM | ~24–48 hours | Search: 8–12h, Align: 6–10h, Infer: 8–16h |
| Standard | Workstation, 16 cores, 1 GPU (8 GB), 64 GB RAM | ~4–8 hours | Search: 1–2h, Align: 1.5–2.5h, Infer: 0.5–1h |
| Full | HPC node, 32+ cores, 1+ GPU (16+ GB), 128 GB RAM | ~1–3 hours | Search: 0.5–1h, Align: 0.5–1h, Infer: 15–30min |

The dominant cost shifts: **Laptop** = MMseqs2 search + CPU inference; **HPC** = contact map alignment (CPU-bound Cython). [Source: performance]

---

## 4. CLI and Packaging Design

### 4.1 Installation

```bash
pip install mdeepfri
```

No conda, no Docker required (though Docker image provided for restrictive HPC systems). MMseqs2 binaries are bundled in platform-specific wheels to eliminate the most common installation failure mode.

### 4.2 CLI Interface (Click Framework)

```bash
# Minimal invocation (biologist)
mdeepfri predict-function -i proteins.fasta -o results/

# Full control (bioinformatician)
mdeepfri predict-function \
  -i proteins.fasta \
  -o results/ \
  -d /path/to/custom_db \
  --identity 0.5 \
  --coverage 0.9 \
  --sensitivity 5.7 \
  --contact-threshold 6.0 \
  --threads 16 \
  --batch-size 64 \
  --ontology mf bp cc ec \
  --output-format tsv json gff3 \
  --confidence-filter HIGH MEDIUM \
  --compute-saliency \
  --saliency-top-k 3

# Database management
mdeepfri setup-databases --install-dir /data/mdeepfri/ --verify-checksums
mdeepfri setup-databases --install-dir /data/mdeepfri/ --overwrite
mdeepfri check-database   # Staleness detection [Source: critical-review]
mdeepfri validate-input -i proteins.fasta  # Pre-check before long runs [Source: critical-review]
```

**CLI naming**: Lowercase `mdeepfri` for shell compatibility. `predict-function` is the primary command (descriptive, matches the scientific operation). [Source: maintainability]

### 4.3 Configuration [Source: maintainability]

Pydantic settings with YAML/environment variable support. Override order: CLI arguments > environment variables > YAML config > defaults.

```python
# config.py
class PipelineConfig(BaseSettings):
    identity_threshold: float = 0.5
    coverage_threshold: float = 0.9
    sensitivity: float = 5.7
    batch_size: int = 64
    threads: int | None = None  # None = auto-detect
    # ...
```

### 4.4 Python API

```python
from mdeepfri import Pipeline, PipelineConfig

config = PipelineConfig(
    databases=["/data/pdb100", "/data/afdb"],
    ontologies=["mf", "bp"],
    identity_threshold=0.5,
)
pipeline = Pipeline(config)

# Collected results (for Jupyter notebooks)
results = pipeline.predict("proteins.fasta")

# Streaming results (for large inputs)
for batch_result in pipeline.predict_stream("proteins.fasta"):
    process(batch_result)
```

### 4.5 Database Management

```bash
mdeepfri setup-databases --install-dir /data/mdeepfri/ --verify-checksums
```

- One-time build: FASTA extraction from FoldComp + MMseqs2 index creation, cached.
- `--overwrite` flag for recovery from interrupted builds.
- Resumable downloads with progress reporting for large databases.
- SHA-256 checksum verification after download. [Source: security]

### 4.6 Storage Requirements

| Component | Size |
|-----------|------|
| PDB100 (FoldComp) | ~3 GB |
| AlphaFold SwissProt (FoldComp) | ~5 GB |
| ESMFold clust30 (FoldComp) | ~15 GB |
| MMseqs2 indices | ~2 GB per database |
| ONNX models (4 ontologies) | ~8 GB total |
| **Total** | **~35–40 GB** |

---

## 5. Interpretability

### 5.1 Grad-CAM Saliency Maps

DeepFRI's GCN supports Gradient-weighted Class Activation Mapping (Grad-CAM), highlighting residues that most strongly contribute to each GO term prediction.

**Implementation for ONNX pipeline:**
- **Primary approach**: Perturbation-based saliency — systematically mask residues and measure prediction change. Framework-independent, works with ONNX Runtime directly. [Source: performance]
- **Alternative**: Keep a lightweight PyTorch model copy for exact gradient computation when `--compute-saliency` is requested.
- **Cost**: O(N) forward passes per protein per GO term. For a 300-residue protein with top-3 GO terms: ~900 forward passes (~1 second on GPU).
- **Opt-in via `--compute-saliency`**: Not computed by default for large runs. Default saliency-top-k=3. Estimated overhead: ~2x inference time when enabled.

### 5.2 Evidence Source Stratification

Each prediction includes:
- **GO term** with human-readable name and namespace (MF/BP/CC)
- **Confidence score** (model output probability, 0–1)
- **Confidence tier** (HIGH/MEDIUM/LOW) [Source: critical-review]
- **Evidence source tag** (GCN-PDB / GCN-AF / GCN-ESM / CNN)
- **Template protein ID** and sequence identity percentage
- **Saliency residues**: top contributing positions with importance scores (when computed)
- **Alignment quality**: gap_fraction, synthetic_contact_fraction [Source: critical-review]
- **Composite confidence score** [Source: performance]: Continuous score combining model prediction score (sigmoid, 0–1), evidence source tier weight (GCN-PDB=1.0, GCN-AF=0.9, GCN-ESM=0.8, CNN=0.6), normalized sequence identity to template, and contact map quality proxy (pLDDT for AlphaFold, resolution for PDB). Users can filter: "show only predictions where composite confidence >0.7 AND evidence source is GCN-PDB or GCN-AF."

### 5.3 Biological Context for GO Terms [Source: performance]

Raw GO term IDs are meaningless to most biologists. Enrich each prediction with:
1. **GO term name and definition** from the Gene Ontology OBO file (bundled, ~15 MB)
2. **Information Content (IC) score**: Higher IC = fewer proteins carry this annotation = more informative prediction
3. **Analogous known proteins**: For each predicted GO term, list 2–3 well-characterized SwissProt proteins as reference points

### 5.4 Cross-Validation Against Existing Annotations [Source: security]

For proteins with existing UniProt/InterPro annotations, automatically compare predictions against known annotations and report agreement/disagreement. This gives biologists immediate validation signals without manual lookup.

### 5.5 Aggregated Quality Report [Source: critical-review]

At the end of a run, generate a summary:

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

### 5.6 Structured Output Formats

- **TSV**: Default for spreadsheet/downstream pipeline consumption. Includes provenance comment headers. [Source: security]
- **JSON**: Full metadata including saliency maps, template details, and alignment quality.
- **GFF3**: For genome browser integration (JBrowse, IGV). Uses GFF3 `##` pragma lines for provenance.
- **EggNOG-compatible TSV**: Matching column format for drop-in replacement in EggNOG workflows.

---

## 6. Workflow Integration

### 6.1 Standard Bioinformatics Pipeline Compatibility

The tool accepts standard FASTA input and produces standard annotation formats, making it a drop-in replacement or supplement alongside:
- **EggNOG-mapper**: complementary orthology-based annotation
- **InterProScan**: domain-based annotation
- **HUMAnN**: metabolic pathway profiling
- **Prokka/Bakta**: genome annotation pipelines

### 6.2 Nextflow/Snakemake Integration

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
    mdeepfri predict-function -i ${proteins_fasta} -o results/ \
        --threads ${task.cpus} --output-format tsv json
    """
}
```

File-based I/O, structured exit codes (0=success, 1=partial failure, 2=fatal error), and deterministic output make the tool compatible with any workflow manager.

### 6.3 Streaming Output [Source: performance]

For large runs, results are written incrementally (per-batch) rather than buffered in memory. This allows downstream tools to begin processing before the full run completes. The aggregated quality report is written after all batches complete.

For very large inputs (>1M proteins), support chunked processing via `--chunk-size 50000`.

### 6.4 Docker Images [Source: critical-review]

```dockerfile
# CPU
FROM python:3.11-slim
RUN pip install mdeepfri[cpu]
RUN mdeepfri setup-databases --db pdb100
ENTRYPOINT ["mdeepfri"]

# GPU
FROM nvidia/cuda:11.8-runtime-ubuntu22.04
RUN pip install mdeepfri[gpu]
```

---

## 7. Modularity and Future Extension

### 7.1 Extension Points

**Adding new structure databases:**
1. Add entry to YAML database registry with priority, paths, and normalizer
2. No code changes required
3. Shrinking-query cascade automatically includes it

**Adding new prediction models (TransFun, ESM-based):**
1. Implement the `Predictor` protocol in a new module
2. Register in `model_selector.py` with a routing condition
3. No changes to pipeline.py, CLI, or any other stage

**Adding new search backends (Foldseek, Diamond):**
1. Implement the `HomologSearcher` protocol
2. Register in search backend configuration
3. Downstream stages unchanged

### 7.2 Foldseek as Future Extension [Source: critical-review]

Foldseek uses a 3Di structural alphabet to encode structures as sequences, finding 3.4x more cross-kingdom homologs than MMseqs2.

**Why not primary search tool:**
1. Requires a 3D structure for the *query* — our queries are sequences without structures
2. ProstT5 workaround (predicting 3Di from sequence) adds ~8GB VRAM dependency and prediction uncertainty
3. Even with Foldseek match, still need PyOpal + Cython for contact map extraction

**Recommendation**: Include as **optional supplementary search** for Tier C proteins (CNN fallback) via `--use-foldseek`. Expected recovery: 30–50% of Tier C proteins, reducing CNN fallback from ~10% to ~5–7%. Gated behind appropriate warnings about computational cost.

### 7.3 Protein-Protein Interaction Features

The GCN architecture naturally accommodates PPI by constructing joint graphs. Extension points:
- `PPIContactMap` dataclass for inter-chain contacts
- `FeatureAugmenter` protocol for adding PPI context
- No changes to core pipeline required

---

## 8. Security, Integrity, and Trust [Source: security]

### 8.1 FASTA Input Validation and Sanitization

Untrusted FASTA input is the primary attack surface. Seven validation layers applied at CLI boundary before any processing:

1. **Character-level validation**: Accept only IUPAC amino acid alphabet (`ACDEFGHIKLMNPQRSTVWY`) plus ambiguity codes (`BXZJOU*`). Reject shell metacharacters, null bytes, non-ASCII characters.
2. **Selenocysteine (U) handling**: Remove from query set with logged warning — cannot be represented in standard alignment scoring matrices.
3. **Non-standard amino acid codes**: `B`, `Z`, `J`, `X` accepted (MMseqs2 handles them), logged as warnings. `*` (stop codon) triggers sequence truncation.
4. **Sequence length bounds**: Reject <10 residues (too short for meaningful contact maps) with error. Warn at <30 residues (predictions unreliable). Reject >5000 residues (outside DeepFRI's training range). Warn at >2000 (contact map alignment quality undertested).
5. **Header sanitization**: Remove path traversal characters (`../`, `\0`, `/`). Retain only alphanumeric, underscores, hyphens, periods, pipes.
6. **Duplicate detection**: Deduplicate sequence IDs (keep first). Collapse exact sequence duplicates for processing, expand in output.
7. **File-level checks**: Verify valid UTF-8/ASCII, begins with `>`, at least one sequence. Reject empty files and files exceeding configurable size limit (default 2GB).

**Implementation**: All validation runs in a single pass, producing a sanitized FASTA and a validation report (JSON). Only the sanitized FASTA is passed downstream.

### 8.2 Database Integrity and Supply Chain Security

1. **SHA-256 checksum verification** for every database download. Checksum files retrieved over HTTPS from the same origin.
2. **TLS enforcement**: All downloads use HTTPS. HTTP URLs rejected.
3. **Resumable downloads**: HTTP Range requests with full-file checksum after resumption.
4. **FoldComp database validation**: Sample N=100 randomly selected entries, decompress, validate format. Reject if >5% fail.
5. **Known broken-structure filtering**: JSON error-ID list (not pickle — pickle can execute arbitrary code during deserialization). Checked into version control, updated per FoldComp version.
6. **Database version tracking**: `manifest.json` per database recording name, version, download URL, timestamp, SHA-256, entry count.

### 8.3 MMseqs2 Index Staleness Detection

**Tiered detection mechanism** (consensus from debate):
1. **Fast check**: Compare first-1MB hash of source FASTA + entry count against manifest. Runs in <1 second.
2. **Full verification** (on staleness warning or `--verify-checksums`): Full SHA-256 comparison.
3. **Behavior**: Warn but do not block execution. `--strict` makes staleness fatal. `--overwrite` forces rebuild.
4. **MMseqs2 binary version**: Also recorded; major version changes trigger rebuild warning.

### 8.4 Model Provenance and Version Tracking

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
      "onnx_opset": 13
    }
  }
}
```

**Runtime checks:**
- Verify each ONNX model file matches manifest SHA-256 before inference
- Verify GO-term annotation file SHA-256 (wrong mapping = silent correctness failure)
- Check `input_spec` dimensions match pipeline configuration (hard error on mismatch — truncated results are worse than no results)
- Verify ONNX Runtime supports the required opset version at startup
- Verify output node count matches GO term list length

**Provenance in output**: Every output file includes pipeline version, model hashes, database versions, and runtime parameters. TSV uses comment header lines (`#`); GFF3 uses `##` pragma lines.

### 8.5 Temporary File Security

1. **Isolated temporary directories**: `tempfile.mkdtemp()` with permissions 0o700. All scratch files within.
2. **Path traversal prevention**: Sanitize database-sourced IDs; resolve with `os.path.realpath()`; verify within temp directory.
3. **Race condition mitigation**: `os.open()` with `O_CREAT | O_EXCL` flags (atomic create-or-fail).
4. **Cleanup**: `atexit` handler + `try/finally`. `--keep-temp` flag for debugging.
5. **Concurrent run isolation**: PID + random suffix in temp directory names. No shared mutable state between runs.

### 8.6 Multi-Tenant HPC Recommendations

1. **Read-only database installation**: Post-setup reminder with exact `chmod -R a-w` command.
2. **Separate index directories**: `--index-dir` for user-writable indices separate from read-only databases.
3. **File permission validation**: Warn at startup if database files are world-writable.
4. **Group-based access**: `--group` flag for lab group permissions.

---

## 9. Testing and Validation

### 9.1 Unit Tests

| Component | Test Strategy | Key Cases |
|-----------|--------------|-----------|
| FASTA validation | Crafted inputs | Selenocysteine, shell injection in headers, path traversal in IDs, non-ASCII, empty/very long sequences, length boundaries (10, 30, 5000) |
| Contact map alignment | Decomposed into 4 testable functions with synthetic M/I/D strings | Perfect match, single insertion, deletion, insertion >10 (masking), high synthetic contact fraction |
| Residue substitution | All 193 entries | Every mapping produces valid standard amino acid |
| Header normalization | Per database format | ESM prefix stripping, identity, edge cases |
| Suffix resolver | Mocked FoldComp databases | Auto-detection with/without .pdb suffix |
| Batching logic | Parameterized tests | Single protein, max batch, memory overflow guard, length-sorted grouping |
| Staleness detection | Mock manifests | Changed hash, changed count, missing manifest, version mismatch |
| Checksum verification | Correct/incorrect/missing checksums | Truncated downloads |
| Model manifest | Mismatched SHA-256, wrong dimensions, missing GO term files |
| Temporary file security | Adversarial filenames, concurrent access | Path traversal prevention, cleanup on abnormal exit |

### 9.2 Property-Based Tests [Source: maintainability]

```python
from hypothesis import given, strategies as st

@given(
    query_len=st.integers(min_value=10, max_value=500),
    template_len=st.integers(min_value=10, max_value=500),
)
def test_contact_map_always_square_and_symmetric(query_len, template_len):
    """Any alignment should produce a square, symmetric contact map."""
    ...

@given(gc=st.integers(min_value=0, max_value=5))
def test_generated_contacts_parameter_respected(gc):
    """Insertion contacts should extend exactly gc positions in each direction."""
    contacts = generate_insertion_contacts([50], query_length=100, gc=gc)
    for i, j in contacts:
        assert abs(i - j) <= gc
```

### 9.3 Contact Map Alignment Unit Tests [Source: maintainability]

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

def test_transfer_symmetry():
    """Transferred contact map must be symmetric."""
    template = scipy.sparse.eye(5, format='csr')
    template[0, 4] = 1; template[4, 0] = 1
    mapping = {i: i for i in range(5)}
    result = transfer_contact_map(template, mapping, [], 5)
    assert (result - result.T).nnz == 0
```

### 9.4 Integration Tests

1. **Reference genome benchmark**: 14,895 proteins from 10 well-characterized bacteria. Compare GO term predictions against UniProt annotations. Target: Fmax ≥0.50 for MF, ≥0.40 for BP.
2. **UHGP subsample**: 10K proteins for scale testing. Verify throughput targets, memory usage, structural coverage >85%.
3. **CNN-only test**: 1,000 proteins with artificially removed structural hits. Verify CNN fallback produces valid Tier C predictions.
4. **Contact map transfer validation** [Source: critical-review]: 500 proteins with known structures. Test at 90%, 70%, 50%, 40%, 30% identity. Verify F1 >0.9 at 50% identity.
5. **Cross-tool concordance** [Source: critical-review]: Compare against EggNOG-mapper on 10K proteins. Expected Jaccard >0.3 for MF terms.
6. **Database version migration**: Test upgrading FoldComp databases and verifying staleness detection.

### 9.5 Security Tests [Source: security]

1. **Fuzz testing**: Generate random FASTA files (random bytes) and verify graceful rejection or crash-free processing. Lightweight fuzzing in CI; extended fuzzing as optional security suite.
2. **Concurrent execution**: 10 simultaneous pipeline instances on the same database — verify no interference, no corrupt output.
3. **Tampered database detection**: Modify FoldComp database bytes and verify checksum validation catches it.

### 9.6 Performance Benchmarks [Source: performance]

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

- **Scaling curve**: 1K, 10K, 50K, 100K, 200K proteins to verify linear scaling and identify bottlenecks.
- **Worker isolation**: Test with problematic proteins to verify timeout behavior.
- Run on every release (not every PR — too expensive).

### 9.7 Regression Tests

- Pin 100 diverse proteins with known predictions as fixtures [Source: critical-review]
- Include edge cases: very short (30 residues), very long (>2000), CNN-only, insertion-rich (>20% gaps), non-standard residues
- Verify predictions match within tolerance (rtol=1e-5)
- Track prediction stability across ONNX Runtime versions

---

## 10. Resource Requirements

### 10.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|-------------|
| CPU | 4+ cores (Intel i5 / Apple M1+) |
| RAM | 16 GB (peak usage ~8–12 GB) |
| Disk | 50 GB free (40GB databases + 10GB working space) |
| GPU | Not required (ONNX CPU provider) |
| OS | macOS 12+, Ubuntu 20.04+, Windows 10+ via WSL2 |
| Python | 3.9+ |

**Expected performance**: 200K proteins in ~24–48 hours. Suitable for overnight/weekend runs.

**Recommendations for laptop users** [Source: performance]:
- Run overnight or over a weekend
- Use `--ontology mf` to predict only molecular function (4x faster)
- Pre-filter to remove already-annotated proteins
- Use `--identity 0.6` to reduce alignment volume

### 10.2 Full Configuration (HPC/Workstation)

| Resource | Requirement |
|----------|-------------|
| CPU | 16–32+ cores |
| RAM | 32–64+ GB |
| Disk | 100 GB free (databases + large intermediate files) |
| GPU | NVIDIA with 4+ GB VRAM and CUDA 11+ (RTX 3060 or better) |
| Python | 3.9+ |

**Expected performance**: 200K proteins in ~1–3 hours (HPC) or ~4–8 hours (workstation).

### 10.3 Memory Budget

| Stage | Laptop (16 GB) | HPC (128 GB) |
|-------|----------------|---------------|
| MMseqs2 search | 4–8 GB | 8–16 GB |
| FoldComp decompression + cache | ~350 MB | ~350 MB |
| Contact map alignment (per worker) | ~50 MB | ~50 MB |
| ONNX inference (CPU) | ~4 GB | N/A |
| ONNX inference (GPU) | N/A | ~2 GB VRAM |
| **Peak total** | **~12 GB** | **~22 GB** |

### 10.4 Memory Safety for Large Proteins

- Sequences <10 residues: rejected at validation with error
- Sequences <30 residues: accepted with warning (predictions unreliable)
- Sequences >2000 residues: processed individually (batch_size=1) with chunk-based distance computation
- Sequences >5000 residues: rejected with error (outside training range)
  (Note: The security plan proposed 10,000 as the upper limit based on memory safety alone. The merged plan uses 5,000 because DeepFRI was not trained on proteins >5000 residues, making predictions unreliable regardless of memory capacity.)

---

## 11. Implementation Sequencing

### Phase 1: Foundation (Weeks 1–3)

**Dependencies: None**

1. Define all inter-stage dataclasses in `types.py` (frozen, with ConfidenceTier enum)
2. Input validation module with all 7 sanitization rules (Section 8.1)
3. ONNX model conversion from TensorFlow 1.x with validation (rtol<1e-5)
4. Model manifest system with SHA-256 verification (Section 8.4)
5. Non-standard residue substitution table (JSON data file, 193 entries)
6. Basic CLI skeleton with Click
7. Unit test suite for validation, model loading, data contracts

**Milestone**: Validated models + sanitized input ready for pipeline.

### Phase 2: Core Pipeline (Weeks 4–7)

**Dependencies: Phase 1**

8. MMseqs2 integration with shrinking-query optimization
9. FoldComp integration with integrity verification (Section 8.2)
10. Suffix resolver and header normalizer abstractions
11. Database registry with YAML configuration
12. PyOpal alignment wrapper with VTML80 matrix
13. Cython contact map transfer: three-pass algorithm with gc=2 and insertion masking
14. Contact map alignment with quality metrics (gap_fraction, synthetic_contact_fraction)
15. Database setup command with checksum verification
16. Integration tests on reference genomes

**Milestone**: End-to-end `mdeepfri predict-function -i proteins.fasta -o results/` works.

### Phase 3: Scale and Performance (Weeks 8–9)

**Dependencies: Phase 2**

17. Length-sorted batching with dynamic batch size computation
18. Multiprocessing pool for contact map alignment with worker isolation
19. FoldComp prefetch queue with LRU cache
20. Error-ID JSON filtering before worker dispatch
21. Chunked distance computation for proteins >2000 residues
22. Overlapped PDB failure fallback with AlphaFold search
23. CNN fallback path for unmatched proteins
24. Sequential ontology model processing with explicit VRAM management
25. Profile and optimize on 10K UHGP subsample

**Milestone**: 10K proteins processed in <1 hour on a workstation.

### Phase 4: Interpretability and Output (Weeks 10–11)

**Dependencies: Phase 3**

26. Confidence stratification (HIGH/MEDIUM/LOW tier system)
27. Perturbation-based saliency computation (opt-in via `--compute-saliency`)
28. GO term enrichment (names, definitions, IC scores)
29. Aggregated quality report generation
30. Output format writers: TSV, JSON, GFF3, EggNOG-compatible
31. Provenance headers in all output formats
32. Streaming output for large runs

**Milestone**: Interpretable, confidence-stratified predictions.

### Phase 5: Packaging and Usability (Week 12)

**Dependencies: Phase 4**

33. Bundle MMseqs2 binaries (Linux x86_64, macOS arm64/x86_64)
34. Automatic database download with progress bars, resumable downloads
35. Pydantic config with YAML/env support
36. Python API (Pipeline class with predict/predict_stream)
37. Docker images (CPU and GPU)
38. PyPI package build and test
39. Temporary file security hardening

**Milestone**: `pip install mdeepfri && mdeepfri predict-function -i proteins.fasta -o results/` works.

### Phase 6: Validation and Release (Weeks 13–14)

**Dependencies: Phase 5**

40. Full 200K UHGP benchmark
41. Reference genome benchmark (14,895 proteins)
42. Contact map transfer validation (500 proteins, multiple identity thresholds)
43. Cross-tool concordance with EggNOG-mapper
44. Fuzz testing and concurrent execution testing
45. Performance benchmarking on laptop and HPC
46. Regression test suite (100 proteins)
47. Property-based tests with Hypothesis
48. Documentation, tutorials, Nextflow/Snakemake examples
49. HPC multi-tenant guidelines

**Milestone**: Validated production release.

### Phase 7: Advanced Features (Optional)

50. Foldseek integration (experimental, `--use-foldseek`)
51. Quality-aware re-search (`--quality-recheck`)
52. PPI feature extension points
53. Adaptive identity threshold
54. Additional model backends (TransFun)

### Dependencies
- Phase 2 depends on Phase 1 (validation must be in place before processing untrusted data) [Source: security]
- Phase 3 depends on Phase 2 (performance requires working pipeline)
- Phase 4 depends on Phase 3 (interpretability requires scale)
- Phase 5 depends on Phase 4 (packaging requires feature completeness)
- Phase 6 depends on Phase 5 (validation requires installable package)
- Within phases, items are listed in recommended order but many can be parallelized

---

## 12. Risk Register [Source: critical-review]

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| ONNX conversion produces different outputs than TF | Medium | High | Regression test suite; validate rtol<1e-5 on 100 proteins |
| FoldComp database version change breaks indices | Medium | Medium | Staleness detection (Section 8.3); `--overwrite` rebuild; SuffixResolver abstraction |
| Large proteins (>5000 residues) cause OOM | Low | High | Reject at validation; chunk-based computation for 2000–5000 range |
| MMseqs2 binary incompatibility on exotic platforms | Medium | Medium | Docker fallback; `--use-system-mmseqs`; bundled binaries |
| PDB download failure during setup | High | Medium | Resumable downloads; exponential backoff; checksum verification |
| GCN hallucination on insertion-rich proteins | Medium | Medium | Gap fraction tracking; long-insertion masking; confidence tier downgrade |
| CNN fallback quality degradation for novel metagenomes | Medium | Medium | Confidence stratification; user guidance on Tier C interpretation |
| Cython segfault on malformed structures | Low | High | Error ID filtering; multiprocessing isolation; maxtasksperchild=500; 30s timeout |
| ONNX Runtime GPU provider unavailable despite CUDA | Medium | Low | Graceful fallback to CPU with warning |
| Predicted structure outperforms PDB at low identity but skipped | Medium | Medium | Optional quality-aware re-search (Section 1.5) |
| GO ontology version mismatch | Low | Medium | Ship GO version used for training; warn on mismatch; SHA-256 cross-check |
| Model/annotation version skew | Low | High | SHA-256 manifest verification; dimension checks at startup |
| Malformed FASTA injection | Low | High | 7-layer input validation with sanitization |
| Database tampering on shared HPC | Low | Medium | Read-only databases; permission warnings; group-based access |
| Pickle deserialization attacks | Low | High | Use JSON for all serialized data (no pickle in distribution) |
| Temporary file race conditions | Low | Medium | Isolated temp dirs; O_CREAT|O_EXCL; PID-based naming |

---

## 13. Success Criteria

1. **Coverage**: ≥85% of 200K UHGP proteins receive GCN-based (structure-informed) predictions. ≤15% fall to CNN.
2. **Accuracy**: Fmax ≥0.50 for molecular function on the reference genome benchmark.
3. **Performance**: 200K UHGP in <48 hours on laptop, <3 hours on HPC.
4. **Memory**: Peak RAM <16 GB on laptop, <64 GB on HPC. Peak VRAM <2 GB.
5. **Usability**: Fresh install to first prediction in <30 minutes (100 Mbps connection).
6. **Reproducibility**: Deterministic pipeline — identical inputs produce identical outputs (documented ONNX Runtime threading non-determinism).
7. **Interpretability**: Every prediction includes evidence source, confidence tier, and optional residue-level saliency with biological context.
8. **Security**: All untrusted inputs validated before processing; all downloaded data integrity-verified; no pickle deserialization in distribution.

---

## Appendix A: Key Parameters Reference

| Parameter | Default | Range | Effect |
|-----------|---------|-------|--------|
| `--identity` | 0.5 | 0.3–1.0 | Minimum sequence identity for contact map transfer |
| `--coverage` | 0.9 | 0.5–1.0 | Minimum alignment coverage |
| `--sensitivity` | 5.7 | 1.0–7.5 | MMseqs2 search sensitivity |
| `--batch-size` | 64 | 1–256 | Max proteins per inference batch (auto-reduced for large proteins) |
| `--threads` | auto | 1–128 | CPU threads for search and alignment |
| `--generated-contacts` | 2 | 0–5 | Synthetic contacts per gap position |
| `--max-gap-for-synthetic-contacts` | 10 | 1–50 | Max contiguous gap length for gc (longer = mask) |
| `--saliency-top-k` | 0 (off) | 0–20 | GO terms per protein for saliency computation |
| `--device` | auto | cpu/gpu | Force execution device |
| `--contact-threshold` | 6.0 | 4.0–10.0 | Cα distance threshold in Angstroms |
| `--output-format` | tsv | tsv/json/gff3 | Output format(s) |
| `--confidence-filter` | all | HIGH/MEDIUM/LOW | Filter output by confidence tier |
| `--ontology` | mf bp cc ec | mf/bp/cc/ec | GO ontologies to predict |
| `--quality-recheck` | off | flag | Enable quality-aware re-search for low-identity PDB hits |
| `--verify-checksums` | off | flag | Full SHA-256 database verification |
| `--strict` | off | flag | Make staleness/validation warnings fatal |
| `--keep-temp` | off | flag | Preserve temporary files for debugging |
