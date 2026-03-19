# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

### 1. Executive Summary

This plan transforms DeepFRI from a single-protein analysis tool into a metagenomics-scale annotation engine capable of processing 200K+ proteins from the UHGP catalog. The design builds on lessons from the existing Metagenomic-DeepFRI project while addressing its remaining gaps in interpretability, modularity, and end-user experience. The architecture is organized as a pipeline of loosely coupled modules — structure resolution, inference, interpretation, and output — each independently testable and replaceable.

---

### 2. Architecture Overview

```
┌─────────────────────────────────────────────────────────────┐
│                     CLI / Entry Point                        │
│  (Click-based CLI + Python API, pip-installable)             │
├─────────────────────────────────────────────────────────────┤
│                                                              │
│  ┌──────────┐  ┌──────────────┐  ┌───────────┐  ┌────────┐ │
│  │ Structure │→│  Contact Map  │→│ Inference  │→│ Output  │ │
│  │ Resolver  │  │  Generator   │  │  Engine    │  │ Writer │ │
│  └──────────┘  └──────────────┘  └───────────┘  └────────┘ │
│       ↑              ↑                ↑              ↑      │
│  ┌──────────┐  ┌──────────────┐  ┌───────────┐  ┌────────┐ │
│  │ FoldComp │  │  Alignment   │  │   ONNX    │  │Interpre│ │
│  │ DB Index │  │  (PyOpal)    │  │  Runtime  │  │tability│ │
│  └──────────┘  └──────────────┘  └───────────┘  └────────┘ │
│                                                              │
├─────────────────────────────────────────────────────────────┤
│              Batch Orchestrator / Progress Tracker            │
└─────────────────────────────────────────────────────────────┘
```

**Key design principle**: Each box is a Python module with a defined interface (protocol/abstract class). No module imports another module's internals. Data flows between modules as typed dataclasses, not raw dicts or tuples.

---

### 3. Structure Resolution: Handling Proteins Without Known 3D Structures

#### 3.1 The Problem

The original DeepFRI GCN requires a protein contact map derived from 3D structure. The UHGP catalog contains ~200K proteins, most from uncultured gut microbes with no experimental structures. Computing de novo structures (AlphaFold2) for all proteins is prohibitively expensive (~2–10 min/protein on GPU).

#### 3.2 Tiered Resolution Strategy

The structure resolver implements a priority cascade, halting at the first successful match:

| Tier | Source | Method | Expected Coverage |
|------|--------|--------|-------------------|
| 1 | AlphaFold DB (via FoldComp) | Direct lookup by UniProt ID | ~30% of UHGP-50 |
| 2 | ESMAtlas (via FoldComp) | Direct lookup by MGnify ID | ~15% additional |
| 3 | Homology search | MMseqs2 → PyOpal alignment → transfer contact map from best hit | ~40% additional |
| 4 | Sequence-only fallback | CNN branch of DeepFRI (no structure needed) | 100% remainder |

**FoldComp integration**: Pre-built compressed databases (AlphaFold Swiss-Prot at 2.9 GB, ESMAtlas HQ at 114 GB) provide structure lookup with ~0.006 s decompression per protein and ~13× compression over PDB format.

#### 3.3 Homology-Based Contact Map Transfer

For proteins without direct database hits (Tier 3):

1. **MMseqs2 search** against FoldComp structure databases (~60× faster than BLAST)
2. **PyOpal re-alignment** to select the best hit above 30% sequence identity threshold
3. **Contact map alignment**: Map the template's residue-residue contacts onto the query sequence using the pairwise alignment. Residues in gaps receive no contacts; aligned positions inherit the template's contact matrix entries.

**Sequence identity thresholds** (configurable):
- ≥50% identity → high-confidence GCN prediction
- 30–50% identity → GCN prediction with lower confidence flag
- <30% identity → fall back to CNN (sequence-only)

#### 3.4 Module Interface

```python
@dataclass
class StructureResult:
    protein_id: str
    contact_map: Optional[np.ndarray]  # None if sequence-only
    sequence: str
    resolution_tier: int  # 1-4
    source_db: str
    template_id: Optional[str]
    sequence_identity: Optional[float]
    alignment_coverage: Optional[float]

class StructureResolver(Protocol):
    def resolve(self, protein_id: str, sequence: str) -> StructureResult: ...
    def resolve_batch(self, proteins: List[Tuple[str, str]]) -> Iterator[StructureResult]: ...
```

#### 3.5 Maintainability Assessment

**Strengths**: The tier system is a strategy pattern — adding a new structure database (e.g., a future ESM3-predicted set) requires implementing one class and inserting it in the tier list. The `StructureResult` dataclass decouples resolution from downstream prediction.

**Risks**: The MMseqs2/PyOpal dependency is an external binary, making it a tight coupling point. Mitigate by wrapping all external tool invocations behind a `StructureSearchBackend` protocol, allowing substitution (e.g., DIAMOND as alternative).

---

### 4. Storage Strategy

#### 4.1 FoldComp as Primary Storage Format

- AlphaFold Swiss-Prot: **2.9 GB** compressed (vs. ~35 GB PDB)
- ESMAtlas HQ: **114 GB** compressed (vs. ~1.5 TB PDB)
- Per-protein decompression: **~6 ms**, negligible vs. inference time

#### 4.2 Local Contact Map Cache

For the 200K UHGP target, pre-computed contact maps are cached as memory-mapped NumPy arrays:

- Contact map per protein: ~L² bits where L = sequence length (average ~300 residues for gut microbe proteins)
- At 300×300 = 90K entries per protein (stored as sparse uint8): ~20–40 KB per protein
- Total for 200K proteins: **~4–8 GB** — fits comfortably in memory on a workstation, manageable on a laptop with streaming

#### 4.3 Lazy Loading Architecture

```python
class ContactMapStore:
    """Memory-mapped contact map store with LRU eviction."""
    def __init__(self, cache_dir: Path, max_memory_gb: float = 2.0): ...
    def get(self, protein_id: str) -> Optional[np.ndarray]: ...
    def put(self, protein_id: str, cmap: np.ndarray) -> None: ...
```

Contact maps are computed once during structure resolution and persisted to disk. Subsequent runs skip resolution entirely. This makes the most expensive step (structure search) a one-time cost.

---

### 5. Inference Optimization

#### 5.1 Current Bottleneck Analysis

The original DeepFRI processes proteins sequentially via TensorFlow eager execution:
- Model loading: ~5–10 s per ontology (4 models total for MF, BP, CC, EC)
- Per-protein prediction: ~50–200 ms (varies with sequence length)
- At 200 ms × 200K proteins × 4 ontologies = **~44 hours** sequential on CPU

#### 5.2 ONNX Runtime Conversion

Convert TensorFlow/Keras models to ONNX format using `tf2onnx`:

- **CPU speedup**: 2–5× over TensorFlow eager mode via graph optimizations, kernel fusion, and quantization
- **GPU acceleration**: ONNX Runtime with CUDA execution provider, ~10× over CPU
- **Quantization**: INT8 dynamic quantization for CPU-only execution with <1% accuracy loss

```python
class InferenceEngine(Protocol):
    def predict_batch(
        self,
        contact_maps: List[np.ndarray],
        sequences: List[str],
        ontology: str,
    ) -> np.ndarray: ...  # shape: (batch_size, num_go_terms)
```

#### 5.3 Batch Processing Strategy

**Dynamic batching by sequence length**:
1. Sort proteins by sequence length
2. Group into batches where max_length within batch is within 20% of min_length (minimizes padding waste)
3. Pad contact maps and sequences to batch max length
4. Process batch as single ONNX inference call

**Batch sizes** (tuned per hardware):
- CPU (laptop): batch_size=8, ~4 proteins/sec → 200K in ~14 hours
- CPU (workstation, 16 cores): batch_size=32 with 4 parallel workers → 200K in ~3.5 hours
- GPU (single, 8 GB VRAM): batch_size=64, ~50 proteins/sec → 200K in ~1.1 hours
- GPU (A100, 40 GB VRAM): batch_size=256, ~200 proteins/sec → 200K in ~17 minutes

#### 5.4 Memory Management

Variable-length proteins cause memory issues with naive batching. Strategy:
- Cap maximum sequence length at 1500 residues (covers >99% of UHGP proteins)
- Proteins exceeding cap: process individually with sequence truncation or sliding window
- Use memory-mapped contact map store to avoid loading all maps simultaneously

#### 5.5 Checkpoint and Resume

The batch orchestrator writes progress to a JSON checkpoint file after each batch:
```json
{"completed": 45000, "total": 200000, "last_batch_id": 562, "elapsed_sec": 12400}
```
On restart, already-predicted proteins are skipped. This is critical for laptop users who may need to pause and resume.

#### 5.6 Maintainability Assessment

**Strengths**: The `InferenceEngine` protocol abstracts away the runtime. Swapping ONNX for TensorRT, OpenVINO, or a future JAX-based model requires no changes to the pipeline. Dynamic batching is isolated in the orchestrator, not baked into the engine.

**Risks**: The ONNX conversion of DeepFRI's custom GConv layers needs validation — custom Keras layers may not convert cleanly. Mitigation: maintain a TensorFlow fallback engine that uses `tf.function` tracing for batched execution. Both engines implement the same protocol.

**Tight coupling concern**: The current DeepFRI model hardcodes adjacency matrix normalization inside the prediction loop. This must be extracted into the contact map preprocessing step so the inference engine receives pre-normalized inputs.

---

### 6. CLI and Packaging Design

#### 6.1 Design Philosophy

Target user mental model: "I have a FASTA file. I want GO annotations. One command."

```bash
# Minimal usage (sequence-only, no structure DB needed)
deepfri-scale annotate proteins.fasta -o results/

# With structure database for better accuracy
deepfri-scale annotate proteins.fasta \
    --structure-db ~/databases/afdb_swissprot.fcz \
    --threads 8 \
    -o results/

# Just download models and databases
deepfri-scale setup --install-models --install-db afdb_swissprot
```

#### 6.2 Package Structure

```
deepfri-scale/
├── pyproject.toml          # PEP 621, build via hatchling
├── src/
│   └── deepfri_scale/
│       ├── __init__.py
│       ├── cli.py              # Click-based CLI
│       ├── config.py           # Runtime configuration dataclass
│       ├── resolve/            # Structure resolution module
│       │   ├── __init__.py
│       │   ├── protocols.py    # StructureResolver protocol
│       │   ├── foldcomp.py     # FoldComp DB lookup
│       │   ├── homology.py     # MMseqs2 + PyOpal search
│       │   └── cache.py        # Contact map cache
│       ├── inference/          # Prediction engine module
│       │   ├── __init__.py
│       │   ├── protocols.py    # InferenceEngine protocol
│       │   ├── onnx_engine.py  # ONNX Runtime backend
│       │   ├── tf_engine.py    # TensorFlow fallback
│       │   └── batch.py        # Dynamic batching logic
│       ├── interpret/          # Interpretability module
│       │   ├── __init__.py
│       │   ├── gradcam.py      # GradCAM saliency
│       │   ├── consensus.py    # Multi-method consensus
│       │   └── report.py       # Human-readable reports
│       ├── output/             # Output formatting module
│       │   ├── __init__.py
│       │   ├── writers.py      # TSV, JSON, GFF3 writers
│       │   └── integration.py  # EggNOG merge, pipeline hooks
│       ├── orchestrator.py     # Batch pipeline coordinator
│       └── models/             # Model management
│           ├── __init__.py
│           └── registry.py     # Model download & versioning
├── tests/
│   ├── unit/
│   ├── integration/
│   └── benchmarks/
└── configs/
    └── default.yaml
```

#### 6.3 Installation

```bash
# Basic install (CPU, sequence-only capable)
pip install deepfri-scale

# With GPU support
pip install deepfri-scale[gpu]

# With full structure resolution
pip install deepfri-scale[structures]

# Everything
pip install deepfri-scale[all]
```

Optional extras isolate heavy dependencies:
- **Base**: onnxruntime, biopython, numpy, click, tqdm
- **[gpu]**: onnxruntime-gpu (replaces onnxruntime)
- **[structures]**: mmseqs2 (binary), foldcomp (Python bindings)
- **[interpret]**: matplotlib (for saliency visualization)

#### 6.4 First-Run Experience

```bash
$ deepfri-scale annotate my_proteins.fasta -o results/
[INFO] No models found. Downloading DeepFRI ONNX models (v1.1, 450 MB)...
[INFO] Download complete. Models cached at ~/.deepfri-scale/models/
[INFO] No structure database configured. Using sequence-only mode (CNN).
[INFO] Tip: Install a structure DB for higher accuracy: deepfri-scale setup --install-db afdb_swissprot
[INFO] Processing 200,000 proteins across 4 ontologies...
[████████████████████░░░░░░░░░░] 67% | 134K/200K | ETA: 4h 12m | batch 1675/2500
```

#### 6.5 Maintainability Assessment

**Strengths**: Click-based CLI is declarative and self-documenting. Optional extras prevent dependency bloat. The package structure mirrors the architecture diagram — a developer can find code by following the data flow.

**Risks**: Model versioning is a maintenance burden. Mitigate with a `model_registry.json` that maps version strings to download URLs and expected checksums. Never embed model weights in the package.

**Design decision with long-term cost**: Supporting both ONNX and TensorFlow backends doubles the testing surface. Recommendation: ship ONNX as primary, keep TensorFlow backend as "legacy" with minimal testing, deprecate after 6 months.

---

### 7. Interpretability

#### 7.1 The Problem

DeepFRI's GradCAM-based saliency maps identify "important" residues, but recent analysis (Aamir et al., 2024, arXiv:2512.00642) shows that:
- GradCAM has low sparsity — it highlights broad regions rather than specific functional sites
- Mutating top-ranked residues often does not change predictions, suggesting low functional specificity
- The model may prioritize structural conservation over functional determinants

#### 7.2 Multi-Layer Interpretability Strategy

**Layer 1: Prediction Confidence Metadata** (always included, zero cost)
- Raw prediction score per GO term
- Resolution tier (structure-based vs. sequence-only)
- Template identity and coverage (for homology-derived structures)
- Model type used (GCN vs. CNN)

This metadata alone tells a biologist: "This prediction was made using structure from a 65% identical template" vs. "This is a sequence-only prediction" — immediately calibrating trust.

**Layer 2: GO Term Context** (always included, negligible cost)
- Parent GO terms in the ontology hierarchy
- Information content (IC) of the predicted term — a GO term predicted at IC > 8 is much more informative than IC < 3
- Concordance flag: whether EggNOG/InterProScan predicts the same or parent/child term

**Layer 3: Residue-Level Saliency** (optional, computed on request)

Implement a consensus approach using multiple explainability methods:

```python
class InterpretabilityResult:
    protein_id: str
    go_term: str
    gradcam_scores: np.ndarray        # per-residue, shape (L,)
    consensus_residues: List[int]      # high-confidence functional residues
    known_domain_overlaps: List[str]   # Pfam/InterPro domains overlapping salient regions
    confidence_tier: str               # "high" / "medium" / "low"
```

For the UHGP-scale run, Layer 3 is not computed for all 200K proteins — it is available on demand for proteins of interest:

```bash
# Bulk annotation (Layers 1-2 only)
deepfri-scale annotate proteins.fasta -o results/

# Detailed interpretation for specific proteins
deepfri-scale interpret results/ --proteins protein_42,protein_107 --saliency
```

**Layer 4: Cross-Reference Validation** (post-processing)
- Map salient residues to known Pfam domains and InterPro annotations
- If salient residues overlap with a known catalytic site or binding domain, flag as "structurally corroborated"
- If salient residues fall outside any known domain, flag as "novel — requires experimental validation"

#### 7.3 Output Format for Interpretability

```tsv
# results/predictions.tsv
protein_id  go_term      score  go_name                    resolution  template_id  seq_identity  model_type  ic_score
UHGP_00042  GO:0004553   0.87   hydrolase activity         tier1       AF-Q9Y3D8    direct        GCN         7.2
UHGP_00042  GO:0016798   0.72   hydrolase, acting on...    tier1       AF-Q9Y3D8    direct        GCN         9.1
UHGP_00107  GO:0003824   0.45   catalytic activity         tier4       —            —             CNN         2.1
```

The biologist immediately sees that UHGP_00042 has a high-confidence, specific prediction (IC 9.1) backed by direct AlphaFold structure, while UHGP_00107 has a low-specificity, sequence-only prediction.

#### 7.4 Maintainability Assessment

**Strengths**: Interpretability is layered and opt-in. The bulk pipeline never computes expensive saliency maps. The domain cross-reference is a pure post-processing step with no model dependency.

**Risks**: GradCAM computation requires access to intermediate layer activations, which ONNX Runtime does not natively support in the same way as TensorFlow. Options: (a) run saliency through TensorFlow backend only, (b) register intermediate outputs as ONNX model outputs. Recommendation: option (a) for now — saliency is rare-path, not bulk-path, so TensorFlow overhead is acceptable.

**Tight coupling**: The `consensus_residues` computation depends on knowing the GCN layer structure. If the model architecture changes, this breaks. Mitigate by storing layer names in model metadata and loading them dynamically.

---

### 8. Workflow Integration

#### 8.1 Standard Output Formats

| Format | Use Case | Tool Compatibility |
|--------|----------|-------------------|
| TSV | Human inspection, pandas loading | Universal |
| GFF3 | Genome browser integration, prokka-style annotation | Artemis, IGV, Roary |
| JSON | Programmatic access, web services | Custom pipelines |
| EggNOG-compatible TSV | Direct merge with EggNOG-mapper output | EggNOG downstream tools |

#### 8.2 Pipeline Integration Points

**As a Nextflow/Snakemake module**:
```nextflow
process deepfri_annotate {
    input: path(proteins_fasta)
    output: path("deepfri_results/")
    script:
    """
    deepfri-scale annotate ${proteins_fasta} -o deepfri_results/ --threads ${task.cpus}
    """
}
```

**As a Python library** (for programmatic embedding):
```python
from deepfri_scale import annotate_fasta
results = annotate_fasta("proteins.fasta", ontologies=["mf", "bp"], threads=8)
for prediction in results:
    print(prediction.protein_id, prediction.go_terms)
```

**stdin/stdout streaming** for Unix pipe composition:
```bash
prodigal -i contigs.fasta -a - | deepfri-scale annotate --stdin --format tsv > annotations.tsv
```

#### 8.3 EggNOG-mapper Concordance Report

Many users already run EggNOG-mapper. Provide a merge command:
```bash
deepfri-scale merge --deepfri results/predictions.tsv --eggnog eggnog_output.emapper.annotations -o merged.tsv
```

This produces a unified annotation table with concordance flags:
- `agree`: both tools predict the same GO term or parent/child relationship
- `deepfri_only`: predicted by DeepFRI but not EggNOG (potential novel annotation)
- `eggnog_only`: predicted by EggNOG but not DeepFRI
- `conflict`: contradictory predictions (different branches of GO)

#### 8.4 Maintainability Assessment

**Strengths**: Output writers are implementations of a `ResultWriter` protocol. Adding a new format (e.g., EMBL, GenBank) requires one class, no pipeline changes. The merge logic operates on the output files, not the internal data model — it's a standalone post-processing tool.

**Risks**: GFF3 format has ambiguities in how functional annotations are represented. Pin to a specific GFF3 convention (e.g., Prokka-style) and document it. Do not try to support all GFF3 variants.

---

### 9. Modularity: Supporting Future Extensions

#### 9.1 Protein-Protein Interaction (PPI) Extension Point

The architecture supports PPI features through the contact map abstraction:

```python
class ContactMapSource(Protocol):
    """Any source of residue-residue or protein-protein contact information."""
    def get_contact_map(self, protein_id: str) -> ContactMap: ...

@dataclass
class ContactMap:
    matrix: np.ndarray          # shape (L, L) for single protein
    map_type: str               # "intra" or "inter"
    metadata: Dict[str, Any]    # source, confidence, etc.
```

For PPI, the `ContactMap` would represent inter-protein contacts with `map_type="inter"` and the matrix shape would be (L1, L2). The GCN architecture naturally extends to multi-protein graphs by adding edges between interacting residues.

**Implementation path** (not in scope for v1, but architecture supports it):
1. Extend `StructureResolver` to accept protein pairs
2. Add `InterProteinContactMap` variant to the contact map store
3. Modify the GCN input layer to accept variable-size graphs (already supported by the sum pooling architecture)

#### 9.2 Plugin System for Structure Prediction Backends

```python
# Entry point in pyproject.toml
[project.entry-points."deepfri_scale.structure_backends"]
foldcomp = "deepfri_scale.resolve.foldcomp:FoldCompResolver"
local_pdb = "deepfri_scale.resolve.local:LocalPDBResolver"
# Third-party plugin:
# colabfold = "colabfold_plugin:ColabFoldResolver"
```

This allows users or third-party packages to register new structure backends without modifying core code.

#### 9.3 Maintainability Assessment

**Strengths**: Protocol-based interfaces mean any component can be replaced. The plugin system uses standard Python entry points — no custom discovery mechanism.

**Risks**: Over-abstraction. The PPI extension point is speculative. Do not build the inter-protein graph support now — just ensure the `ContactMap` dataclass does not hardcode assumptions about single-protein inputs (e.g., don't assert `matrix.shape[0] == matrix.shape[1]` everywhere).

---

### 10. Testing and Validation Approach

#### 10.1 Test Pyramid

| Level | Scope | Count (target) | Runtime |
|-------|-------|----------------|---------|
| Unit | Individual functions (seq encoding, contact map normalization, batching logic) | 150+ | <30 sec |
| Integration | Module interactions (resolver → cache → engine) | 30+ | <5 min |
| End-to-end | Full pipeline on small FASTA (100 proteins) | 5+ | <10 min |
| Benchmark | Performance regression on 10K proteins | 3 | <2 hours |
| Validation | Accuracy against known annotations (see below) | 2 | <4 hours |

#### 10.2 Accuracy Validation

**Validation Set 1: Swiss-Prot benchmark**
- 1,000 proteins with experimentally validated GO annotations
- Measure: Fmax, AUPR per ontology
- Threshold: must match original DeepFRI paper results (±2%)

**Validation Set 2: EggNOG concordance on UHGP subset**
- 10,000 UHGP proteins with existing EggNOG annotations
- Measure: concordance rate at different GO depth levels
- Target: ≥65% concordance (comparable to the 70% reported in Maranga et al. 2023)

**Validation Set 3: Structure resolution quality**
- 500 proteins with known experimental structures
- Compare contact maps from homology transfer vs. true structure
- Measure: contact map F1 at 10Å threshold

#### 10.3 Regression Testing

Every PR must pass:
1. Unit + integration tests
2. Prediction determinism: same input FASTA → identical output TSV (bit-exact for ONNX, near-exact for TF)
3. Performance gate: 100-protein benchmark must not regress >10% in throughput

#### 10.4 Continuous Integration

```yaml
# GitHub Actions matrix
test:
  strategy:
    matrix:
      os: [ubuntu-latest, macos-latest]
      python: ["3.10", "3.11", "3.12"]
      backend: [onnx, tensorflow]
      extras: [base, structures]
```

#### 10.5 Maintainability Assessment

**Strengths**: The test pyramid ensures fast feedback on common changes (unit tests) while catching integration issues. Bit-exact determinism tests prevent silent model drift.

**Risks**: End-to-end tests depend on model weights (large files). Mitigate by (a) storing a tiny test model (random weights, correct architecture) in the repo for fast tests, (b) downloading real models only in nightly CI.

---

### 11. Resource Requirements and Performance Targets

#### 11.1 Minimal Configuration (Biologist's Laptop)

| Resource | Specification |
|----------|--------------|
| Hardware | MacBook Pro / Linux laptop, 16 GB RAM, no GPU |
| Storage | 5 GB (models) + 3 GB (AlphaFold Swiss-Prot FoldComp DB) |
| Processing mode | CPU, sequence-only (CNN) or with structure DB |
| Batch size | 8 |
| Throughput | ~4 proteins/sec (CNN), ~2 proteins/sec (GCN) |
| 200K proteins | ~14–28 hours (can pause/resume) |
| Peak memory | <4 GB |

#### 11.2 Full Configuration (Workstation/HPC)

| Resource | Specification |
|----------|--------------|
| Hardware | 32+ cores, 64 GB RAM, NVIDIA GPU (8+ GB VRAM) |
| Storage | 5 GB (models) + 114 GB (ESMAtlas FoldComp DB) |
| Processing mode | GPU inference, multi-threaded structure resolution |
| Batch size | 64–256 |
| Throughput | 50–200 proteins/sec |
| 200K proteins | 17 min – 1.1 hours |
| Peak memory | <16 GB RAM, <6 GB VRAM |

#### 11.3 Scalability Characteristics

| Proteins | Laptop (CPU) | Workstation (GPU) |
|----------|-------------|-------------------|
| 1K | 4–8 min | <1 min |
| 10K | 40–80 min | 2–5 min |
| 200K | 14–28 hours | 17 min – 1.1 hours |
| 1M | 3–6 days | 1.5–5.5 hours |

Structure resolution (MMseqs2 search) adds a one-time overhead of ~1–3 hours for 200K proteins on CPU, ~15 min with multi-threading. This cost is amortized by caching.

---

### 12. Implementation Phases

#### Phase 1: Core Pipeline (Weeks 1–4)
- ONNX model conversion and validation against TensorFlow outputs
- Dynamic batching engine with checkpoint/resume
- Sequence-only (CNN) prediction path
- CLI with `annotate` command
- TSV/JSON output writers
- Unit and integration tests

**Deliverable**: `deepfri-scale annotate proteins.fasta -o results/` works end-to-end on CPU with sequence-only mode.

#### Phase 2: Structure Resolution (Weeks 5–8)
- FoldComp database integration
- MMseqs2 + PyOpal homology search pipeline
- Contact map cache with memory-mapped storage
- Tiered resolution strategy
- GCN prediction path through ONNX

**Deliverable**: Structure-aware annotation with automatic fallback to CNN.

#### Phase 3: Interpretability and Integration (Weeks 9–12)
- Confidence metadata and IC scoring (Layers 1–2)
- GradCAM saliency computation (Layer 3)
- Pfam/InterPro domain cross-reference (Layer 4)
- EggNOG merge command
- GFF3 output writer
- Nextflow/Snakemake example workflows

**Deliverable**: Full annotation pipeline with interpretability and workflow integration.

#### Phase 4: Polish and Validation (Weeks 13–16)
- GPU optimization and profiling
- UHGP-200K benchmark run
- Accuracy validation against Swiss-Prot and EggNOG benchmarks
- Documentation, tutorials, and example notebooks
- PyPI publication

**Deliverable**: Production-ready release with benchmarked performance.

---

### 13. Critical Maintainability Assessment

#### 13.1 Identified Tight Couplings

| Coupling | Impact | Mitigation |
|----------|--------|------------|
| DeepFRI model architecture ↔ ONNX conversion | Model updates break ONNX export | Pin model version; maintain conversion test |
| GradCAM ↔ GCN layer internals | Layer name changes break saliency | Store layer names in model metadata |
| MMseqs2 binary ↔ structure resolver | External tool version changes | Pin MMseqs2 version; wrap behind protocol |
| Contact map normalization ↔ inference engine | Normalization must match training exactly | Extract as explicit preprocessing step with test |

#### 13.2 Unclear Boundaries to Resolve Early

1. **Where does sequence validation happen?** — Must be at the CLI entry point, not scattered across modules. Invalid characters, empty sequences, and excessive length should fail fast with clear error messages.

2. **Who owns the GO ontology data?** — The GO term hierarchy (for IC computation and concordance checking) should be a shared read-only resource, loaded once and passed by reference. Do not have each module load its own copy.

3. **How are model versions handled?** — A `ModelRegistry` should map (model_version, ontology) → (ONNX_path, metadata). All modules reference models through the registry, never by filesystem path.

#### 13.3 Decisions That Would Make Future Changes Expensive

1. **Hardcoding the 4-ontology assumption** (MF, BP, CC, EC): The pipeline should iterate over a configured list of ontologies, not have them baked in. Future GO slims or custom ontologies should require only configuration changes.

2. **Embedding batching logic in the inference engine**: Keep batching in the orchestrator. The inference engine should accept a single pre-padded batch. This allows the batching strategy to evolve independently (e.g., bucketing, dynamic padding, streaming).

3. **Storing results only as files**: The output module should produce structured Python objects first, then serialize. This enables programmatic use without parsing files.

4. **Monolithic configuration**: Use a hierarchical config (YAML) with per-module sections. Each module should accept only its own config subset, not the global config object.

#### 13.4 Reusability

The following components have value beyond this project:
- **ContactMapStore**: General-purpose sparse matrix cache, usable for any protein graph application
- **Dynamic batcher**: Sequence-length-aware batching for any variable-length protein model
- **GO ontology utilities**: IC computation, term ancestry, concordance checking
- **FoldComp wrapper**: Python interface for structure database queries

These should be implemented as standalone modules with no imports from the pipeline-specific code.
