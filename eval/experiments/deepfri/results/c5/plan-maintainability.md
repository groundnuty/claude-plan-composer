# Plan

## Scalability Plan for DeepFRI at Metagenomics Scale
### Focus: Modularity, Maintainability, and Long-term Evolvability

---

## 1. Executive Summary

DeepFRI is a published, production-quality research tool that was designed for single-protein or small-batch annotation. Scaling it to annotate 200,000 proteins from the UHGP catalog requires not just performance engineering but deep architectural restructuring. This plan identifies the six core problems—structure dependency, storage, inference speed, usability, interpretability, and workflow integration—and designs a solution that is modular enough to evolve without rewrites, testable at every layer, and maintainable by a small team of bioinformaticians who are not ML engineers.

The critical insight from reading the codebase is that the existing `Predictor` class entangles data loading, format parsing, inference, and result accumulation in a single loop. At 200K proteins this creates correctness risks (in-memory accumulation of `Y_hat`, `prot2goterms`, `data` dictionaries), performance bottlenecks (one model call per protein, model reloaded per ontology), and testability problems (no separation of concerns). The refactoring plan below addresses these root causes, not just their symptoms.

---

## 2. Codebase Diagnosis

### 2.1 Current Architecture (from code inspection)

```
predict.py
  → Predictor.__init__()          # loads TF .hdf5 model + JSON metadata
  → predict_from_fasta()          # loads all sequences, loops 1-by-1
  → predict_from_catalogue()      # loads all cmap paths, loops 1-by-1
  → predict_from_PDB_dir()        # globs directory, loops 1-by-1
  → compute_GradCAM()             # computes saliency over all stored data
  → save_predictions() / export_csv() / save_GradCAM()
```

**GCN path** (structure available): `PDB/NPZ → contact_map (NxN float32) + one-hot seq (Nx26) → model([A, S]) → GO scores`

**CNN path** (sequence only): `FASTA → one-hot seq (Nx26) → model(S) → GO scores`

The model uses: 1-hot encoding (26-dim alphabet) → Dense embedding → GCN layers (GraphConv, MultiGraphConv, SAGEConv, ChebConv, GAT) → SumPooling → Dense → FuncPredictor (softmax over GO term pairs).

GradCAM taps into `GCNN_concatenate` layer, computing per-residue gradient × activation weighted sums.

### 2.2 Tight Coupling Problems

| Problem | Location | Consequence |
|---------|----------|-------------|
| Data format parsing, inference, and output writing in one class | `Predictor.py` | Cannot test inference independently; cannot swap output format |
| Four models loaded sequentially per run | `predict.py` lines 35–56 | RAM multiplied unnecessarily; model loading not reusable across processes |
| Results accumulated in `self.data`, `self.Y_hat`, `self.prot2goterms` dicts | `Predictor.predict_from_*` | Memory O(N); fails at scale |
| `seq2onehot` hardcodes 26-character vocabulary | `utils.py:seq2onehot` | Cannot swap embedding model without touching core logic |
| `_load_cmap` branches on file extension | `Predictor._load_cmap` | File-type detection mixed with preprocessing logic |
| `compute_GradCAM` iterates over stored `self.data` | `Predictor.py:223` | Requires all inference data kept in RAM |
| TF 2.3.1, numpy 1.18.5, biopython 1.76 pinned | `setup.py` | Incompatible with modern toolchains, security vulnerabilities |

### 2.3 What Works and Must Be Preserved

- The GradCAM implementation is scientifically correct and biologically meaningful. Residue-level saliency maps are the core interpretability mechanism.
- The dual-mode design (GCN with structure / CNN without) is architecturally sound and should be preserved as a first-class concept.
- Pretrained model weights (`.hdf5`) encode years of training; retraining is out of scope.
- The `FuncPredictor` softmax output design (two-class per GO term) is unconventional but functional—any wrapping must account for `[:, :, 0]` indexing.

---

## 3. Target Architecture

### 3.1 System Layers

The redesigned system is organized into five independent, well-bounded layers:

```
┌─────────────────────────────────────────────────────────────┐
│  Layer 1: CLI & Configuration                               │
│  (deepfri-scale CLI, YAML config, hardware detection)       │
├─────────────────────────────────────────────────────────────┤
│  Layer 2: Structure Resolution Pipeline                     │
│  (MMseqs2 search → FoldComp lookup → fallback paths)        │
├─────────────────────────────────────────────────────────────┤
│  Layer 3: Feature Extraction                                │
│  (contact map building, sequence encoding, ESM2 embedding)  │
├─────────────────────────────────────────────────────────────┤
│  Layer 4: Inference Engine                                  │
│  (ONNX runtime, batching, checkpointing, GPU/CPU switching)  │
├─────────────────────────────────────────────────────────────┤
│  Layer 5: Output & Interpretation                           │
│  (GradCAM, TSV/GFF3/BIOM writers, GO enrichment summary)   │
└─────────────────────────────────────────────────────────────┘
```

Each layer communicates through well-typed data contracts (dataclasses or typed dicts), making any layer independently testable and replaceable.

### 3.2 Data Flow Contract

```python
# src/deepfri_scale/contracts.py

@dataclass
class ProteinRecord:
    protein_id: str
    sequence: str
    structure_source: Literal["pdb", "alphafold", "esmfold", "aligned", "none"]
    contact_map: Optional[np.ndarray]   # shape (L, L) float32, or None
    embedding: Optional[np.ndarray]     # shape (L, D), or None (if using 1-hot)

@dataclass
class PredictionResult:
    protein_id: str
    ontology: str                        # "mf" | "bp" | "cc" | "ec"
    go_terms: List[str]
    go_names: List[str]
    scores: List[float]
    structure_source: str
    saliency_maps: Optional[List[np.ndarray]]  # per-GO, per-residue

@dataclass
class RunConfig:
    input_fasta: Path
    ontologies: List[str]
    output_dir: Path
    structure_db: Optional[Path]
    mmseqs2_db: Optional[Path]
    max_workers: int
    batch_size: int
    device: Literal["cpu", "cuda", "auto"]
    threshold: float
    compute_saliency: bool
    checkpoint_interval: int
```

This contract is the only thing shared between layers. If a layer needs to change its internal implementation, it only breaks things if the contract changes.

---

## 4. Structure Resolution: The Core Scalability Problem

### 4.1 The Structural Data Problem (Metagenomics Scale)

The GCN model needs an N×N contact map. For 200K UHGP proteins:
- ~40% lack any functional annotation (confirmed by DPCfam-UHGP50 2024 paper)
- A much larger fraction lack experimental structure (PDB coverage of microbiome proteins is minimal)
- De novo structure prediction via ESMFold or AlphaFold for 200K sequences: ~2–6 GPU-hours per protein → infeasible

The solution is a **priority cascade** that avoids de novo prediction for the vast majority:

### 4.2 Structure Resolution Priority Cascade

```
Priority 1: Pre-computed structural databases (zero cost)
  → ESM Metagenomic Atlas (600M+ metagenomic proteins, via API or local FoldComp)
  → AlphaFold Database v4 (AFDB, bacterial/archaeal predicted structures)
  → PDB (experimentally determined)
  Search tool: MMseqs2 at e-value < 1e-3, min seq identity ≥ 30%

Priority 2: Contact map transfer (near-zero cost, ~1ms per protein)
  → If MMseqs2 finds a hit with known structure, use PyOpal to align
    sequences, then geometrically transfer contact map via residue mapping
  → This is the core innovation of Metagenomic-DeepFRI (bioinf-mcb/Metagenomic-DeepFRI)
    and should be adopted directly

Priority 3: Sequence-only CNN mode (cost: inference only, no structure)
  → Use DeepFRI's built-in CNN branch (no contact map required)
  → Augment with ESM2 embeddings instead of 1-hot encoding for improved accuracy
  → Flag output clearly: `structure_source: "none"`, lower confidence tier

Priority 4: Optional de novo (batch queue, not default)
  → ESMFold for high-priority proteins (e.g., novel protein families)
  → Enabled only via explicit flag, async job submission
  → Never a blocking step in the main pipeline
```

### 4.3 Pre-indexed Structure Database Setup

Before running the annotation pipeline, a one-time setup step builds the searchable structure index:

```bash
deepfri-scale setup-db \
  --sources esm-atlas pdb alphafold \
  --output /data/deepfri_struct_db \
  --mmseqs2-threads 16
```

This creates:
- `struct_db/mmseqs2/` — MMseqs2 sequence index over all sources
- `struct_db/foldcomp/` — FoldComp-compressed structure files (~100x compression vs PDB)
- `struct_db/manifest.json` — source coverage statistics

The `manifest.json` enables the pipeline to report what fraction of the 200K input proteins had structural information vs. sequence-only predictions, which is critical for downstream consumers to calibrate trust.

### 4.4 Maintainability of Structure Resolution

The cascade is implemented as a chain-of-responsibility pattern, not a series of `if/elif` branches in a single function:

```python
# src/deepfri_scale/structure/resolvers.py

class StructureResolver(Protocol):
    def resolve(self, protein: ProteinRecord) -> Optional[ProteinRecord]: ...

class EsmAtlasResolver:
    """Queries ESM Metagenomic Atlas via MMseqs2 and FoldComp."""
    ...

class AlphaFoldDbResolver:
    """Queries AFDB via sequence identity lookup."""
    ...

class ContactMapTransferResolver:
    """Transfers contact map from homologous structure via PyOpal alignment."""
    ...

class SequenceOnlyFallback:
    """Returns ProteinRecord with contact_map=None, marks structure_source='none'."""
    ...

class ResolverChain:
    def __init__(self, resolvers: List[StructureResolver]):
        self.resolvers = resolvers

    def resolve(self, protein: ProteinRecord) -> ProteinRecord:
        for resolver in self.resolvers:
            result = resolver.resolve(protein)
            if result is not None:
                return result
        return SequenceOnlyFallback().resolve(protein)
```

Adding a new structure source (e.g., ColabFold MSA, RoseTTAFold) requires only writing a new `StructureResolver` implementation and inserting it into the chain—no changes to any other layer.

---

## 5. Inference Engine Redesign

### 5.1 Model Format Migration: TF → ONNX

The existing TF 2.3.1 `.hdf5` models are a significant technical debt:
- Incompatible with modern TensorFlow versions (requires Python 3.7, old CUDA)
- Cannot run on CPU-only machines without tensorflow-cpu (large install)
- No support for hardware-agnostic deployment

**Migration plan**:
1. Convert pretrained `.hdf5` weights to ONNX format (one-time, offline step)
2. Use `tf2onnx` with custom op registration for `GraphConv`, `MultiGraphConv`, `SumPooling`, `FuncPredictor`
3. Validate ONNX outputs match TF outputs to within 1e-5 on a held-out test set
4. Use `onnxruntime` for inference (CPU and CUDA execution providers, auto-detected)
5. Keep TF `.hdf5` models as archived originals for reproducibility

This reduces the inference dependency from `tensorflow-gpu==2.3.1` to `onnxruntime` (~80MB vs ~2GB), making laptop installation realistic.

**ONNX model registry** — each model is described by a metadata file:

```json
{
  "model_id": "deepfri-gcn-mf-v1",
  "ontology": "mf",
  "mode": "gcn",
  "onnx_path": "models/gcn_mf.onnx",
  "input_names": ["cmap", "seq"],
  "output_names": ["labels"],
  "goterms": ["GO:0003677", ...],
  "gonames": ["DNA binding", ...],
  "n_goterms": 489,
  "source_tf_model": "GCN-PDB_MF.hdf5",
  "sha256": "abc123..."
}
```

This registry decouples model files from code and allows model updates without code changes.

### 5.2 Batch Processing Architecture

The current `predict_from_catalogue` loops protein-by-protein. The redesign uses a producer-consumer pipeline:

```
FASTA Input
    ↓
[Producer] Read proteins in chunks of --chunk-size (e.g., 5000)
    ↓
[Structure Worker Pool] Parallel MMseqs2 lookup + contact map transfer
    ↓
[Feature Queue] ProteinRecord objects ready for inference
    ↓
[Inference Worker] Batched ONNX inference (GPU or CPU)
    ↓  (batch_size tunable: 1 on laptop, 64 on GPU node)
[Result Writer] Streaming TSV append (never in-memory accumulation)
    ↓
[Checkpoint] Write progress file every N proteins
```

Key design decisions for maintainability:

- **Streaming output**: Results are written to disk as they complete, not accumulated in memory. `PredictionResult` objects are never stored as a growing list.
- **Checkpointing**: A `checkpoint.db` (SQLite) tracks completed protein IDs. Re-running after interruption skips already-processed proteins.
- **Separation of structure resolution and inference**: These are in separate worker pools because their bottlenecks differ (I/O-bound vs. compute-bound). Mixing them would make profiling impossible.

### 5.3 Batching Within ONNX

The current model uses variable-length sequences padded at training time. For ONNX inference:

- **Laptop (CPU, no GPU)**: batch_size=1, dynamic axes enabled in ONNX export
- **Workstation (GPU, ~16GB VRAM)**: batch_size=32, sequences bucketed by length to minimize padding waste
- **HPC node (multi-GPU)**: one process per GPU, data-parallel sharding of the 200K input

Sequence bucketing implementation:

```python
def length_bucket_batch(records: List[ProteinRecord], batch_size: int,
                        bucket_boundaries: List[int] = [128, 256, 512, 1024]) -> Iterator[List[ProteinRecord]]:
    """Group sequences by length to reduce padding overhead by ~40%."""
    buckets = defaultdict(list)
    for rec in records:
        bucket = next((b for b in bucket_boundaries if len(rec.sequence) <= b), bucket_boundaries[-1])
        buckets[bucket].append(rec)
        if len(buckets[bucket]) >= batch_size:
            yield buckets.pop(bucket)
    for bucket in buckets.values():
        if bucket:
            yield bucket
```

### 5.4 Hardware Detection and Graceful Degradation

```python
# src/deepfri_scale/runtime.py

def detect_execution_provider() -> str:
    """Auto-detect best available ONNX execution provider."""
    import onnxruntime as ort
    available = ort.get_available_providers()
    if "CUDAExecutionProvider" in available:
        return "CUDAExecutionProvider"
    if "CoreMLExecutionProvider" in available:  # Apple Silicon
        return "CoreMLExecutionProvider"
    return "CPUExecutionProvider"
```

The CLI auto-selects based on hardware but allows override with `--device cpu|cuda|auto`. This makes the same codebase work on a MacBook and an A100 node without configuration changes.

---

## 6. CLI and Packaging Design

### 6.1 Package Structure

```
deepfri-scale/
├── pyproject.toml              # PEP 517/518, no setup.py
├── src/
│   └── deepfri_scale/
│       ├── __init__.py
│       ├── cli.py              # Typer-based CLI entry points
│       ├── contracts.py        # Shared dataclasses / protocols
│       ├── config.py           # YAML config loading, validation
│       ├── runtime.py          # Hardware detection, ONNX session factory
│       ├── structure/
│       │   ├── __init__.py
│       │   ├── resolvers.py    # Resolver chain
│       │   ├── mmseqs.py       # MMseqs2 wrapper
│       │   ├── foldcomp.py     # FoldComp reader
│       │   └── cmap_transfer.py # PyOpal alignment + contact map projection
│       ├── features/
│       │   ├── __init__.py
│       │   ├── encoding.py     # seq2onehot, ESM2 embedding
│       │   └── cmap_builder.py # Distance matrix → adjacency
│       ├── inference/
│       │   ├── __init__.py
│       │   ├── engine.py       # ONNX session, batch inference
│       │   ├── batching.py     # Length bucketing, chunk management
│       │   └── checkpoint.py   # SQLite progress tracking
│       ├── interpretation/
│       │   ├── __init__.py
│       │   ├── gradcam.py      # GradCAM (adapted for ONNX + TF backend)
│       │   └── report.py       # Per-protein HTML saliency report
│       └── output/
│           ├── __init__.py
│           ├── writers.py      # TSV, GFF3, BIOM format writers
│           └── summary.py      # GO enrichment, coverage statistics
├── tests/
│   ├── unit/
│   ├── integration/
│   └── fixtures/               # Small test FASTA, reference outputs
├── models/                     # ONNX model registry (downloaded on first use)
└── docs/
```

### 6.2 CLI Design

The CLI uses [Typer](https://typer.tiangolo.com/) for auto-generated help and type validation:

```bash
# One-time setup (downloads models + builds structure DB)
deepfri-scale setup \
  --db-path /data/deepfri_db \
  --sources pdb alphafold esm-atlas \
  --model-dir /data/deepfri_models

# Main annotation command
deepfri-scale annotate \
  --input proteins.fasta \
  --output results/ \
  --ontology mf bp cc ec \
  --db-path /data/deepfri_db \
  --threads 16 \
  --device auto \
  --saliency              # optional: adds ~3x runtime
  --checkpoint results/checkpoint.db \
  --format tsv            # tsv | gff3 | biom | all

# Resume interrupted run
deepfri-scale annotate \
  --input proteins.fasta \
  --output results/ \
  --resume results/checkpoint.db

# Quick single-protein mode (laptop use)
deepfri-scale predict --seq "MKTAYIAKQRQISFVKSHFSRQ..." --ontology mf
```

**Biologist-facing outputs** (defaults, no flags needed):
- `results/predictions.tsv` — tab-separated with columns: protein_id, go_term, go_name, score, ontology, structure_source
- `results/summary.txt` — human-readable: N proteins annotated, N with structure, top GO terms, runtime
- `results/run_config.yaml` — exact parameters for reproducibility

The `--format gff3` option is critical for downstream workflow integration (e.g., genome annotation pipelines). GFF3 format uses attribute field: `ID=prot_id;GO=GO:0003677,GO:0005488;Evidence=DeepFRI_GCN;Score=0.95`.

### 6.3 Installation

```toml
# pyproject.toml
[project]
name = "deepfri-scale"
version = "1.0.0"
requires-python = ">=3.9"
dependencies = [
    "onnxruntime>=1.16",          # CPU; GPU users install onnxruntime-gpu
    "numpy>=1.24",
    "biopython>=1.81",
    "typer[all]>=0.9",
    "pyyaml>=6.0",
    "tqdm>=4.65",
    "scipy>=1.10",                # sparse matrix ops for contact maps
]

[project.optional-dependencies]
gpu = ["onnxruntime-gpu>=1.16"]
esm = ["fair-esm>=2.0"]           # optional ESM2 embeddings
viz = ["matplotlib>=3.7", "seaborn>=0.12"]
dev = ["pytest", "pytest-cov", "ruff", "mypy"]

[project.scripts]
deepfri-scale = "deepfri_scale.cli:app"
```

`pip install deepfri-scale` gives a working tool on a laptop (CPU, no GPU). `pip install deepfri-scale[gpu]` switches to GPU runtime. This matches the EggNOG-mapper pattern that microbiome researchers already know.

---

## 7. Interpretability Architecture

### 7.1 The Biological Trust Problem

Biologists distrust black-box predictions. The existing GradCAM implementation produces per-residue saliency scores but they are currently only accessible via a separate `viz_gradCAM.py` script that produces static PNG files. This is a usability dead-end.

The scalable interpretability design has three tiers:

**Tier 1: Automatic (always on)**
- Confidence tier label: `HIGH` (structure GCN, score ≥ 0.7), `MEDIUM` (structure GCN, 0.3–0.7 or CNN ≥ 0.7), `LOW` (CNN < 0.7)
- Structure source label in every output row
- Nearest annotated neighbor: report the closest sequence in the training set (MMseqs2 hit), its known GO terms, and identity %

**Tier 2: On request (`--saliency`)**
- GradCAM computed per predicted GO term per protein
- Output: per-protein JSON with residue-level scores (backward compatible with original format)
- Integration: TSV file links to PyMOL script output (same approach as original `viz_gradCAM.py`, but auto-generated)
- HTML report: one page per protein showing sequence highlighted by saliency, top 3 predicted GO terms, functional domain annotations (from Pfam HMM scan output if provided)

**Tier 3: Domain-level explanation (optional enrichment)**
- If `--pfam-annotations` provided (pre-computed Pfam scan), map saliency peaks to known domains
- Output example: "High saliency at residues 45–78 overlaps Pfam domain PF00091 (Tubulin/FtsZ family, GTPase domain), consistent with predicted GO:0003924 (GTPase activity)"
- This is a post-processing step that requires no model changes

### 7.2 GradCAM Adaptation for ONNX

GradCAM requires intermediate layer activations and their gradients with respect to predictions. ONNX does not support gradient computation natively. Two approaches:

**Option A (preferred for maintainability)**: Keep a TF/PyTorch thin wrapper only for saliency computation. ONNX for all forward-pass inference; TF only when `--saliency` is requested. Document this dual-backend design clearly.

**Option B**: Re-implement GradCAM in pure numpy using ONNX intermediate outputs. More portable but harder to maintain.

Option A is recommended because:
- The saliency computation is scientifically sensitive; re-implementing in numpy introduces subtle bugs
- Saliency is not in the critical performance path (computed only when requested)
- The dual-backend boundary is explicit and testable

```python
# src/deepfri_scale/interpretation/gradcam.py

class GradCAMBackend(Protocol):
    """Backend-agnostic interface for GradCAM computation."""
    def compute(self, protein: ProteinRecord, go_index: int) -> np.ndarray: ...

class TFGradCAMBackend:
    """Uses original TF model for gradient computation."""
    def __init__(self, tf_model_path: str, layer_name: str = "GCNN_concatenate"):
        ...

class ONNXGradCAMBackend:
    """Approximates GradCAM using finite differences (fallback)."""
    ...
```

### 7.3 Nearest-Neighbor Explanation

For every predicted GO term, report the training data evidence:

```
Protein: UHGP_00001234
Predicted: GO:0003677 (DNA binding), score=0.89, HIGH confidence
Structure source: ESM Atlas (UniRef90_A0A234; 67% identity)
Nearest annotated neighbor: 1TF3-A (PDB), 58% identity, known annotations: GO:0003677, GO:0005488
Evidence: Structure-based GCN prediction supported by homologous PDB entry
```

This gives biologists a clear evidence trail without requiring them to understand GCN mechanics.

---

## 8. Workflow Integration

### 8.1 Snakemake Module

The tool integrates into Snakemake workflows as a standardized annotation step:

```python
# Snakefile
rule deepfri_annotate:
    input:
        fasta="proteins/{sample}.faa",
    output:
        tsv="annotations/{sample}_deepfri.tsv",
        summary="annotations/{sample}_deepfri_summary.txt",
    params:
        ontology="mf bp cc ec",
        db=config["deepfri_db"],
        threads=config.get("deepfri_threads", 8),
    conda:
        "envs/deepfri_scale.yaml"
    shell:
        """
        deepfri-scale annotate \
            --input {input.fasta} \
            --output annotations/{wildcards.sample}_deepfri \
            --ontology {params.ontology} \
            --db-path {params.db} \
            --threads {params.threads}
        """
```

### 8.2 Nextflow Module (nf-core compatible)

```nextflow
process DEEPFRI_ANNOTATE {
    tag "$meta.id"
    label 'process_high'
    conda "bioconda::deepfri-scale=1.0.0"

    input:
    tuple val(meta), path(fasta)
    path db

    output:
    tuple val(meta), path("*.tsv"), emit: predictions
    tuple val(meta), path("*.txt"), emit: summary
    path "versions.yml", emit: versions

    script:
    """
    deepfri-scale annotate \\
        --input $fasta \\
        --output ${meta.id} \\
        --db-path $db \\
        --threads $task.cpus \\
        --device auto

    cat <<-END_VERSIONS > versions.yml
    "${task.process}":
        deepfri-scale: \$(deepfri-scale --version)
    END_VERSIONS
    """
}
```

### 8.3 EggNOG-mapper Complementarity

DeepFRI-scale and EggNOG-mapper are complementary, not competing:
- EggNOG-mapper: fast, alignment-based, well-calibrated for known protein families
- DeepFRI-scale: structure-aware, discovers function in remote homologs and novel proteins

The recommended pipeline:

```
Input proteins (200K)
    ↓
EggNOG-mapper (sequence alignment, fast, covers well-characterized families)
    ↓
Unannotated proteins → DeepFRI-scale (structure-aware ML for novel sequences)
    ↓
Merge annotations (deepfri-scale merge --eggnog eggnog.tsv --deepfri deepfri.tsv)
    ↓
GO enrichment analysis (downstream: goatools, topGO)
```

The `merge` subcommand handles non-redundant merging: EggNOG annotations preferred when present (higher confidence), DeepFRI fills gaps.

### 8.4 Conda/Bioconda Recipe

```yaml
# meta.yaml (bioconda)
package:
  name: deepfri-scale
  version: 1.0.0

source:
  url: https://pypi.io/packages/source/d/deepfri-scale/deepfri-scale-1.0.0.tar.gz

requirements:
  host: [python >=3.9, pip]
  run:
    - python >=3.9
    - onnxruntime >=1.16
    - numpy >=1.24
    - biopython >=1.81
    - mmseqs2 >=15
    - foldcomp
```

Bioconda availability is essential for microbiome researchers using conda-based workflows.

---

## 9. Modularity for Future Extension: PPI Features

The task requires the architecture to support future protein-protein interaction (PPI) features without major restructuring. The current plan accommodates this through:

### 9.1 Extending ProteinRecord

```python
@dataclass
class ProteinRecord:
    protein_id: str
    sequence: str
    ...
    # Future PPI extension (not populated today, but schema is forward-compatible):
    interaction_partners: Optional[List[str]] = None
    protein_complex_pdb: Optional[Path] = None
    interface_residues: Optional[List[int]] = None
```

### 9.2 Extending the ResolverChain

A future `PPIContextResolver` can enrich the contact map with inter-chain edges from protein complexes. This requires no changes to `InferenceEngine`, only a new resolver.

### 9.3 Model Registry Forward Compatibility

Future models trained on protein-pair inputs (e.g., a GCN over a protein complex graph) register themselves with a new `input_mode: "pair"` field. The inference engine dispatches based on this field, not on model file names.

### 9.4 PPI-Ready Output Schema

The current output TSV includes a `protein_id` column. For PPI, this extends to `protein_id_A`, `protein_id_B`, `interaction_context`. The output layer is designed to write from `PredictionResult` objects; extending the dataclass adds a column without breaking existing consumers.

---

## 10. Testing and Validation Architecture

### 10.1 Test Pyramid

```
                /\
               /  \   E2E Tests (5–10)
              /----\  Full pipeline on 100-protein UHGP subset
             /      \ Expected output checked against reference TSV
            /--------\
           /          \ Integration Tests (20–40)
          /  Structure  \ Resolver chain with mock MMseqs2
         / + Inference   \ Batching with small ONNX model
        /------------------\
       /                    \ Unit Tests (100+)
      /  seq2onehot           \ contact map normalization
     /  GradCAM computation    \ length bucketing
    /  output format writers    \ checkpoint read/write
   /____________________________\
```

### 10.2 Unit Test Examples

```python
# tests/unit/test_features.py
def test_seq2onehot_shape():
    seq = "ACDEFGHIKLMNPQRSTVWY"
    result = seq2onehot(seq)
    assert result.shape == (len(seq), 26)

def test_seq2onehot_unknown_char():
    # 'X' is a valid ambiguous amino acid; should not raise
    result = seq2onehot("ACXYZ")
    assert result.shape == (5, 26)

# tests/unit/test_batching.py
def test_length_bucket_batch_no_overflow():
    records = [ProteinRecord(protein_id=str(i), sequence="A"*i, ...) for i in range(1, 300)]
    batches = list(length_bucket_batch(records, batch_size=32))
    total = sum(len(b) for b in batches)
    assert total == len(records)
    # All sequences within a batch are in the same length bucket
    for batch in batches:
        lengths = [len(r.sequence) for r in batch]
        assert max(lengths) - min(lengths) <= 128

# tests/unit/test_checkpoint.py
def test_checkpoint_resume_skips_completed():
    with tempfile.TemporaryDirectory() as tmpdir:
        db_path = Path(tmpdir) / "checkpoint.db"
        ckpt = CheckpointDB(db_path)
        ckpt.mark_complete(["prot_001", "prot_002"])
        remaining = ckpt.filter_pending(["prot_001", "prot_002", "prot_003"])
        assert remaining == ["prot_003"]
```

### 10.3 Integration Tests with Controlled Inputs

Use the existing example files from `DeepFRI/examples/` as fixtures:
- `1S3P-A.npz` — known calcium-binding protein, expected to predict GO:0005509 ≥ 0.95 via GCN
- `pdb_chains.fasta` — 4 sequences, known expected GO terms from original paper

```python
# tests/integration/test_gcn_pipeline.py
def test_gcn_prediction_matches_reference():
    """Test that ONNX model output matches original TF model within tolerance."""
    record = load_fixture_record("1S3P-A.npz")
    result = engine.predict_single(record, ontology="mf")
    # GO:0005509 must be predicted with score >= 0.95
    go_scores = {r.go_term: r.score for r in result}
    assert go_scores.get("GO:0005509", 0) >= 0.95
```

### 10.4 Regression Test Suite

Before any model or code change:
1. Run against a held-out subset of 1,000 UHGP proteins with known GO annotations (from Swiss-Prot matches)
2. Compute AUPR (area under precision-recall) per ontology
3. Fail CI if AUPR drops > 1% relative to baseline

```yaml
# .github/workflows/regression.yml
on: [push, pull_request]
jobs:
  regression:
    steps:
      - run: deepfri-scale annotate --input tests/fixtures/regression_1k.fasta ...
      - run: python tests/regression/compute_aupr.py
```

### 10.5 What Makes Components Testable

The single biggest testability improvement is that `InferenceEngine` accepts `ProteinRecord` objects and returns `PredictionResult` objects—no file paths, no format parsing inside inference. This means:

- Inference can be tested with in-memory numpy arrays
- Structure resolution can be tested by mocking MMseqs2 subprocess calls
- Output writers can be tested by passing `PredictionResult` lists without running the model

---

## 11. Component Coupling Analysis

### 11.1 Tight Coupling in Original Code (Must Be Fixed)

| Coupling | Where | Fix |
|----------|-------|-----|
| Model loading entangled with prediction | `Predictor.__init__` loads model, same class does inference | Separate `ModelLoader` and `InferenceEngine` |
| Result accumulation inside prediction loop | `self.Y_hat`, `self.data` grow unboundedly | Stream results to disk; inference engine returns per-batch results only |
| File extension determines preprocessing path | `_load_cmap` branches on `.pdb`/`.npz`/`.pdb.gz` | `StructureResolver` returns normalized `ProteinRecord`; `_load_cmap` logic moved to `cmap_builder.py` |
| GradCAM requires kept inference data (`self.data`) | `compute_GradCAM` iterates over `self.data` | GradCAM recomputes per-request from disk-persisted contact maps; or store per-protein data in SQLite |
| Ontology-specific model loaded once per run, not shared | 4 separate `Predictor` instantiations in `predict.py` | Single `ModelRegistry` loads all 4 models once, dispatches by ontology key |

### 11.2 Acceptable Coupling (Preserve)

- `GradCAMBackend` depends on specific TF layer names (`GCNN_concatenate`): acceptable because this is part of the model architecture contract, not user-facing code. Document as `@internal_contract`.
- `FuncPredictor` output shape `[:, :, 0]` is idiosyncratic: keep as a named constant `GO_PROB_INDEX = 0` and document.

### 11.3 Planned Component Dependency Graph

```
cli.py
  → config.py (reads YAML)
  → runtime.py (detects hardware)
  → structure/resolvers.py (finds structure)
    → structure/mmseqs.py (subprocess)
    → structure/foldcomp.py (file I/O)
    → structure/cmap_transfer.py (PyOpal)
  → features/encoding.py (seq to tensor)
  → features/cmap_builder.py (PDB → adjacency)
  → inference/engine.py (ONNX forward pass)
    → inference/batching.py
    → inference/checkpoint.py (SQLite)
  → interpretation/gradcam.py (optional)
  → output/writers.py (TSV/GFF3/BIOM)
  → output/summary.py (GO stats)
```

No circular dependencies. Each module imports only from lower layers or from `contracts.py`.

---

## 12. Storage Management

### 12.1 Structure Data Storage Estimate

| Source | Proteins | Raw size | FoldComp size |
|--------|----------|----------|---------------|
| ESM Atlas (gut subset) | ~5M | ~500 GB | ~5 GB |
| AlphaFold DB (bacteria/archaea) | ~48M | ~23 TB | ~230 GB |
| PDB (complete) | ~200K structures | ~50 GB | ~0.5 GB |
| Contact maps (NPZ, for 200K proteins) | 200K | ~40 GB | ~0.4 GB (sparse) |

For a 200K annotation run, the realistic storage requirement depends on how many proteins hit the structure DB:
- Best case (80% structure hits): only contact maps transferred, ~2 GB working storage
- Worst case (all de novo): impractical; not recommended

**Storage recommendation**:
- Index ESM Atlas + AFDB using FoldComp: ~250 GB one-time setup
- Working directory per run: 10–50 GB (FASTA, contact maps cache, results)
- Results TSV (200K proteins × 4 ontologies): ~2 GB uncompressed, ~200 MB gzipped

### 12.2 Contact Map Cache

Contact maps that are computed during a run are cached in a content-addressed store:

```
cache/
  cmaps/
    <mmseqs2_hit_id>_<query_id>.npz   # contact map transferred from hit to query
    <protein_id>.npz                  # de novo computed (if any)
  index.db                            # SQLite: protein_id → cache path
```

Re-running on an overlapping input set reuses cached contact maps.

---

## 13. Resource Requirements and Performance Targets

### 13.1 Minimal Configuration: Biologist's Laptop

| Spec | Value |
|------|-------|
| CPU | 4-core, any modern architecture |
| RAM | 8 GB |
| GPU | None |
| Storage | 50 GB (pre-built structure index not required; sequence-only mode) |
| Python | 3.9–3.12 |
| Install time | < 5 minutes (`pip install deepfri-scale`) |

**Performance** (sequence-only CNN mode, no structure lookup):
- 200K proteins: ~12–24 hours
- Throughput: ~2–5 proteins/second (ONNX CPU)
- Memory peak: < 2 GB

**Performance** (with structure lookup via local structure DB):
- Requires additional 50–250 GB for pre-indexed DB
- Throughput: ~0.5–1 protein/second (MMseqs2 + ONNX)
- 200K proteins: ~2–5 days (acceptable for a metagenomics annotation job)

### 13.2 Full Configuration: HPC Node with GPU

| Spec | Value |
|------|-------|
| CPU | 16+ cores |
| RAM | 64 GB |
| GPU | NVIDIA A100 or equivalent (40 GB VRAM) |
| Storage | 1 TB (full structure DBs) |
| MMseqs2 | Pre-indexed, stored on fast NVMe |

**Performance** (GCN mode with GPU, batch_size=64):
- ONNX GPU inference: ~200 proteins/second per GPU
- Structure resolution: ~50 proteins/second (MMseqs2 bottleneck, parallelizable)
- Wall time for 200K proteins: ~1–2 hours (GPU inference), ~1 hour (structure resolution, 16 CPU threads)
- Total: **2–4 hours on a single A100 node**

### 13.3 HPC Parallelization Strategy

For cluster environments, split the 200K FASTA by line count into N shards:

```bash
# Preprocessing (done once, shared storage)
deepfri-scale setup-db --sources esm-atlas alphafold pdb --output /shared/deepfri_db

# Per-shard jobs (array job)
#SBATCH --array=0-19
deepfri-scale annotate \
    --input shards/shard_${SLURM_ARRAY_TASK_ID}.fasta \
    --output results/shard_${SLURM_ARRAY_TASK_ID}/ \
    --db-path /shared/deepfri_db \
    --device cuda \
    --threads 8

# Merge after all jobs complete
deepfri-scale merge-shards results/shard_*/*.tsv --output results/merged_predictions.tsv
```

The `merge-shards` command deduplicates and sorts by protein ID. It does not require re-running inference.

---

## 14. Dependency Modernization

| Old dependency | Version | New version | Notes |
|---------------|---------|-------------|-------|
| tensorflow-gpu | 2.3.1 | Removed from runtime | ONNX replaces it; TF optional for saliency |
| numpy | 1.18.5 | ≥1.24 | Security fixes, API stability |
| biopython | 1.76 | ≥1.81 | Fixes `SeqIO.parse(..., 'rU')` deprecation |
| scikit-learn | 0.23.1 | ≥1.3 | Breaking changes: need migration testing |
| networkx | 2.4 | Remove | Not used in inference; was training-only |

The `biopython` migration is particularly important: `load_FASTA` uses `open(filename, 'rU')` (deprecated since Python 3.3, removed in 3.11). This silently fails on modern Python. Fix: use `open(filename, 'r')`.

---

## 15. Migration Strategy from Original DeepFRI

### Phase 0: Preparation (Week 1–2)
- Extract and validate ONNX models from TF `.hdf5` files
- Write tolerance tests comparing TF vs. ONNX outputs on example files
- Freeze original `DeepFRI/` code as read-only reference

### Phase 1: Core Infrastructure (Week 3–5)
- Implement `contracts.py`, `runtime.py`, `inference/engine.py`
- Port `seq2onehot`, `load_FASTA`, `_load_cmap` logic to new layer structure
- Unit tests for all ported logic (≥ 90% coverage)

### Phase 2: Structure Resolution (Week 6–8)
- Integrate MMseqs2 wrapper, FoldComp reader, contact map transfer
- Integration tests against original example files (`1S3P-A.npz`)
- CLI: `deepfri-scale setup-db` and `deepfri-scale annotate` (basic)

### Phase 3: Scalability (Week 9–11)
- Implement batching, checkpointing, streaming output
- Performance benchmarks at 10K, 50K, 200K scale
- GFF3 and BIOM output writers
- Snakemake and Nextflow module files

### Phase 4: Interpretability (Week 12–13)
- GradCAM adaptation with dual-backend design
- HTML report generation
- Nearest-neighbor evidence reporting

### Phase 5: Packaging and Documentation (Week 14–15)
- PyPI package, Bioconda recipe
- User documentation (install, quick start, CLI reference)
- Regression test suite with 1K held-out UHGP proteins
- Performance numbers documented at README top

---

## 16. Decisions That Will Be Expensive to Change Later

The following architectural choices, once made, have high reversal cost:

1. **Output schema**: The TSV column schema becomes an API contract. Biologists who write downstream scripts depend on it. Define it precisely in Phase 1 and commit to backward compatibility. Avoid adding columns that might be removed.

2. **Checkpoint DB format**: The SQLite schema for tracking completed proteins must be versioned from day one. Adding a `schema_version` table with migration scripts prevents breakage when the schema evolves.

3. **ONNX model naming and registry format**: Model IDs become references in output files (`model_id: deepfri-gcn-mf-v1`). Renaming models breaks provenance tracking. Use content-addressed IDs (SHA256 prefix of model weights) rather than semantic version strings.

4. **Structure DB format**: The FoldComp database format is controlled by an external project. Build a thin abstraction layer (`StructureStore` protocol) so that a format change in FoldComp does not require changes to `resolvers.py`.

5. **GradCAM backend selection**: If interpretability computation is mixed with the main inference path (as in the original `Predictor`), splitting them later requires a full refactor. Keep them separate from day one, even if it means loading the TF model redundantly.

---

## Self-Assessment

### Blind Spots

1. **Model accuracy degradation at distribution shift**: This plan focuses heavily on infrastructure but does not deeply address whether DeepFRI's pretrained models (trained on PDB + Swiss-Model) will perform well on UHGP proteins, which are predominantly novel microbial sequences with very different evolutionary profiles. The contact map transfer step may produce low-quality maps for distant homologs (< 30% identity), and the plan does not include a mechanism to flag or suppress low-confidence structural transfers before inference.

2. **MMseqs2 sensitivity vs. speed tradeoff at 200K scale**: The structure resolution cascade depends critically on MMseqs2 finding structural homologs. At the sensitivity settings required to detect distant homologs (e.g., 20% identity), MMseqs2 searches can be slow even with a pre-indexed DB. The plan does not analyze the expected hit rate for UHGP proteins against the ESM Atlas or AFDB, which would determine whether the cascade needs a different search strategy (e.g., HHpred, Foldseek structure-based search).

3. **Regulatory and provenance tracking for clinical samples**: The task mentions "clinical samples." For clinical metagenomics, downstream use of predictions may require audit trails, input/output checksums, and tool versioning beyond what the checkpoint DB provides. The plan does not address compliance requirements (e.g., 21 CFR Part 11 for FDA contexts), assuming a research-grade use case.

### Low Confidence Areas

- **ONNX export of custom TF layers**: Converting `FuncPredictor`, `MultiGraphConv`, and other custom TF layers to ONNX is technically feasible but may require operator-level workarounds. The confidence is moderate; a prototype conversion should be done early in Phase 0 before committing to ONNX as the inference backend.

- **ESM2 embedding integration**: Using ESM2 embeddings instead of 1-hot encoding in the CNN branch should improve accuracy, but the original DeepFRI CNN was trained with 1-hot encoding. Using ESM2 embeddings requires either fine-tuning the model head or accepting a distribution mismatch. This assumption has not been validated.

- **Performance estimates**: The 2–4 hour estimate for 200K proteins on an A100 is based on back-of-envelope calculations (200 proteins/second GPU inference). Actual throughput depends heavily on sequence length distribution in UHGP, MMseqs2 I/O latency, and ONNX session initialization overhead. Benchmark early.

### Suggestions for Other Analytical Perspectives

- **Performance perspective**: Should examine the batching strategy in detail—specifically whether variable-length sequence padding for contact maps (which are N×N, not just N) causes quadratic memory growth for long proteins. Also: GPU utilization during mixed GCN/CNN mode (where some proteins have contact maps and others don't—batching heterogeneous inputs is non-trivial with ONNX fixed-shape models).

- **Security perspective**: The pipeline accepts FASTA files, PDB files, and contact map NPZ files from external sources. Maliciously crafted NPZ files (numpy pickle vulnerability), PDB files with extremely large contact maps (OOM attacks), and MMseqs2 database poisoning should all be considered. Model weights downloaded from external URLs should be SHA256-verified against a pinned manifest.

- **Scientific validity perspective**: Should closely examine the contact map transfer accuracy as a function of sequence identity. The GCN relies on structural information; a systematically wrong contact map (transferred from a distant homolog via poor alignment) may be worse than no contact map at all. The threshold for falling back to sequence-only mode needs empirical determination on a held-out benchmark.
