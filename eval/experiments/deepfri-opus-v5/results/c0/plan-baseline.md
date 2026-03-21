# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

### Executive Summary

This plan transforms DeepFRI from a single-protein analysis tool into a scalable metagenomics annotation pipeline capable of processing 200K+ proteins from the UHGP catalog. The core challenges are: (1) the GCN model requires 3D contact maps that most metagenomic proteins lack, (2) the prediction loop processes proteins one-at-a-time with no batching, (3) the tool has no CLI packaging or workflow integration, and (4) predictions are opaque. The plan addresses all of these through a tiered architecture combining structure lookup, approximate contact maps, and sequence-only fallback, with batch inference optimization, a pip-installable CLI, enhanced interpretability, and standard bioinformatics output formats.

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 Problem Analysis

The GCN model (`DeepFRI.py` lines 70-104) takes two inputs: an adjacency matrix `A` (contact map, shape `[1, L, L]`) and a one-hot sequence encoding `S` (shape `[1, L, 26]`). For metagenomic proteins, experimentally determined structures are unavailable for the vast majority. Computing AlphaFold2 predictions for 200K proteins is prohibitively expensive (~2-10 GPU-minutes per protein = ~7,000-33,000 GPU-hours).

### 1.2 Three-Tier Structure Resolution Strategy

Implement a tiered approach that maximizes GCN usage while gracefully degrading to sequence-only prediction:

**Tier 1: Pre-computed Structure Lookup (target: ~40-60% of proteins)**

- Build a local index of AlphaFold Database (AFDB) structures, particularly the AFDB-clustered representatives covering UniRef50/90 clusters. AFDB now provides >200M predicted structures.
- For each query protein, run MMseqs2 sequence search against the AFDB index. If a hit exceeds a configurable identity threshold (default ≥30% sequence identity, ≥70% coverage), retrieve the pre-computed structure.
- Extract the contact map from the aligned structure using the existing `_load_cmap` logic (threshold C-alpha distances at 10Å, `Predictor.py` line 75).
- Store retrieved contact maps in compressed NPZ format with an LRU disk cache keyed by UniRef cluster ID.

**Tier 2: Approximate Contact Maps from Sequence Alignment (target: ~20-30% of proteins)**

- For proteins without direct AFDB hits but with detectable homologs in PDB/AFDB (identity 20-30%), generate approximate contact maps via structural alignment:
  - Use Foldseek or MMseqs2 to find the closest structural template.
  - Thread the query sequence onto the template structure using pairwise alignment.
  - Transfer the contact map from template to query, inserting identity-matrix diagonal entries for gaps (analogous to the `__diagnolize_to_fill_gaps` logic in `contact_map_builder.py` lines 262-277).
- These approximate contact maps preserve the coarse fold topology, which is sufficient for the GCN's graph convolution (the `MultiGraphConv` layer uses normalized adjacency with self-loops, making it tolerant of contact map noise).

**Tier 3: Sequence-Only CNN Fallback (target: ~10-30% of proteins)**

- DeepFRI already ships a CNN model (`DeepCNN.py`) that operates on sequence alone (no contact map). The `predict.py` script selects between `gcn` and `cnn` model configs.
- For proteins with no detectable structural homologs, route to the CNN model automatically.
- Tag output predictions with a `prediction_mode` field: `gcn_experimental`, `gcn_afdb`, `gcn_template`, or `cnn_sequence_only`, so users know the evidence basis.

### 1.3 Structure Resolution Pipeline

```
Input FASTA (200K proteins)
    │
    ├─ MMseqs2 search vs AFDB index
    │   ├─ Hit ≥30% id, ≥70% cov → Tier 1: fetch AFDB structure → extract contact map
    │   ├─ Hit 20-30% id → Tier 2: template threading → approximate contact map
    │   └─ No hit → Tier 3: CNN sequence-only mode
    │
    └─ Contact map cache (NPZ, ~0.5-2 MB per protein depending on length)
```

### 1.4 Novel Microbial Target Strategy

For gut microbiome proteins specifically:
- Pre-index the AFDB proteomes for common gut species (>4,600 species in UHGP).
- Use ESM-2 or ProtTrans embeddings to cluster the 200K UHGP proteins and share structure lookups within clusters.
- For truly novel sequences (e.g., dark matter proteins), the CNN fallback provides predictions, but flag these for potential follow-up with targeted structure prediction for cluster representatives only (reducing 200K to ~5-10K representative predictions).

---

## 2. Storage Strategy

### 2.1 Contact Map Compression

The current code stores contact maps as dense `[L, L]` float64 arrays (`utils.py` line 21). For a 500-residue protein, that's ~2 MB uncompressed. At 200K proteins, naive storage would require ~400 GB.

**Optimizations:**
- Store binary adjacency matrices (after thresholding) as sparse matrices using `scipy.sparse.csr_matrix` in NPZ format. A typical 500-residue protein contact map has ~5% non-zero entries → ~50 KB compressed.
- Total storage for 200K proteins: ~10 GB (50 KB × 200K).
- Implement a two-level cache: (1) in-memory LRU cache for current batch, (2) disk cache organized by cluster ID for reuse across runs.
- Precompute and store contact maps for AFDB cluster representatives rather than individual proteins. ~50K representatives cover 200K proteins.

### 2.2 Model Storage

- The four model files (MF, BP, CC, EC × HDF5 + JSON params) total ~200 MB. Package them as downloadable assets hosted on Zenodo/FigShare, fetched on first run.
- Support model versioning for reproducibility.

---

## 3. Inference Optimization for 200K+ Proteins

### 3.1 Current Bottlenecks

From `Predictor.py`, inference is a sequential Python loop:
```python
for i, chain in enumerate(self.test_prot_list):
    A, S, seqres = self._load_cmap(self.chain2path[chain])
    y = self.model([A, S], training=False).numpy()[:, :, 0].reshape(-1)
```

Each protein is loaded, preprocessed, and predicted individually. There is no batching, no parallelism, and each `model()` call has Python-to-TensorFlow overhead.

### 3.2 Batched Inference

**Length-binned batching:**
- Sort proteins by sequence length into bins (e.g., 0-200, 200-400, 400-600, 600-800, 800-1200).
- Within each bin, pad all sequences and contact maps to the bin's max length, then batch.
- The model already supports variable-length input via `Input(shape=(None, None))` for contact maps and `Input(shape=(None, 26))` for sequences. Padding is handled by the existing training pipeline (`utils.py` line 229: `padded_batch`).
- Use batch sizes of 16-64 depending on protein length and available memory.

**Implementation:**
```python
# Pseudocode for batched inference
bins = group_by_length(proteins, bin_edges=[200, 400, 600, 800, 1200])
for bin_proteins in bins:
    max_len = max(len(p) for p in bin_proteins)
    for batch in chunk(bin_proteins, batch_size=32):
        A_batch = pad_and_stack([p.cmap for p in batch], max_len)
        S_batch = pad_and_stack([p.seq_onehot for p in batch], max_len)
        Y_batch = model([A_batch, S_batch], training=False)
```

### 3.3 Data Loading Pipeline

- Replace sequential file loading with `tf.data.Dataset` or Python multiprocessing-based prefetching.
- Use a producer-consumer pattern: N worker threads load and preprocess contact maps while the GPU runs inference on the current batch.
- For sequence-only CNN predictions, processing is I/O-free (sequences are already in memory from FASTA parsing), so this path is bottlenecked purely on compute.

### 3.4 TensorFlow Optimization

- Convert HDF5 models to TensorFlow SavedModel format, then to TFLite or ONNX for faster inference.
- Enable XLA compilation: `tf.function(jit_compile=True)` for the model call.
- For CPU-only execution (laptop scenario), use ONNX Runtime which provides significant speedups over raw TensorFlow on CPU.
- For GPU execution, use TensorRT optimization via TF-TRT for the static computation graph.

### 3.5 Parallelism Strategy

- **Multi-GPU**: Split protein batches across GPUs using `tf.distribute.MirroredStrategy`.
- **Multi-node (HPC)**: Shard the input FASTA and run independent processes per shard, merge results. This is embarrassingly parallel.
- **CPU multiprocessing**: For laptop use, run 4 ontology models (MF, BP, CC, EC) in parallel across CPU cores rather than sequentially (current code loops over ontologies sequentially in `predict.py` line 34).

### 3.6 Performance Targets

| Configuration | Hardware | Throughput | Total Time (200K) |
|---|---|---|---|
| Minimal (laptop) | 8-core CPU, 16 GB RAM, no GPU | ~5-10 proteins/sec (CNN), ~1-3 proteins/sec (GCN) | 12-48 hours |
| Standard (workstation) | 32-core CPU, 64 GB RAM, 1× A100 GPU | ~200-500 proteins/sec (CNN), ~50-100 proteins/sec (GCN) | 30-60 minutes |
| Full (HPC node) | 64-core CPU, 256 GB RAM, 4× A100 GPU | ~1000-2000 proteins/sec (CNN), ~200-400 proteins/sec (GCN) | 5-15 minutes |

*Note: GCN throughput depends heavily on protein length due to the L×L contact map. The length-binned batching mitigates padding waste.*

---

## 4. CLI and Packaging Design

### 4.1 Package Structure

```
deepfri-scale/
├── pyproject.toml          # PEP 621 metadata, build config
├── src/
│   └── deepfri_scale/
│       ├── __init__.py
│       ├── cli.py           # Click-based CLI entry point
│       ├── pipeline.py      # Main orchestration pipeline
│       ├── structure/
│       │   ├── resolver.py  # Tiered structure resolution
│       │   ├── afdb.py      # AFDB index & lookup
│       │   ├── template.py  # Template threading for Tier 2
│       │   └── cache.py     # Contact map disk/memory cache
│       ├── models/
│       │   ├── loader.py    # Model loading (HDF5/SavedModel/ONNX)
│       │   ├── gcn.py       # GCN inference wrapper
│       │   ├── cnn.py       # CNN inference wrapper
│       │   └── registry.py  # Model download & version management
│       ├── inference/
│       │   ├── batcher.py   # Length-binned batching
│       │   ├── runner.py    # Batched inference execution
│       │   └── parallel.py  # Multi-GPU/multi-process dispatch
│       ├── interpret/
│       │   ├── gradcam.py   # GradCAM computation
│       │   ├── residue.py   # Residue-level annotation
│       │   └── report.py    # Human-readable interpretation
│       ├── output/
│       │   ├── formats.py   # CSV, JSON, TSV, GFF3 writers
│       │   └── integration.py  # EggNOG/InterProScan merge
│       └── extensions/
│           └── ppi.py       # Future PPI feature module (stub)
├── tests/
├── models/                  # Downloaded model weights (gitignored)
└── data/                    # AFDB index (gitignored)
```

### 4.2 CLI Interface Design

Target: familiar to biologists who use EggNOG-mapper or Prokka.

```bash
# Installation
pip install deepfri-scale

# First run: download models and AFDB index
deepfri-scale setup --download-models --download-afdb-index

# Basic usage: annotate a FASTA file
deepfri-scale predict \
    --input proteins.fasta \
    --output results/ \
    --ontology mf bp cc ec \
    --format tsv gff3

# With pre-computed structures
deepfri-scale predict \
    --input proteins.fasta \
    --structures structures_dir/ \
    --output results/

# Specify hardware
deepfri-scale predict \
    --input proteins.fasta \
    --output results/ \
    --device gpu \
    --batch-size 64 \
    --workers 8

# Generate interpretability reports
deepfri-scale predict \
    --input proteins.fasta \
    --output results/ \
    --saliency \
    --report html

# CPU-only laptop mode (automatic resource detection)
deepfri-scale predict \
    --input proteins.fasta \
    --output results/ \
    --device cpu \
    --low-memory
```

### 4.3 Key CLI Features

- **Auto-detection**: Automatically detect GPU availability, memory, and CPU cores. Default batch size and worker count adapt to hardware.
- **Progress bar**: `tqdm`-based progress with ETA, proteins/sec, and tier breakdown.
- **Resumability**: Write a checkpoint file every N proteins. On restart, skip already-processed proteins.
- **Streaming output**: Write results incrementally so partial results are available during long runs.
- **Config file support**: `deepfri-scale predict --config params.yaml` for reproducible runs.

### 4.4 Dependency Management

Current `setup.py` pins ancient versions (`tensorflow-gpu==2.3.1`, `numpy==1.18.5`). Modernize:

```toml
[project]
requires-python = ">=3.9"
dependencies = [
    "tensorflow>=2.13,<3.0",   # Or onnxruntime for CPU-only
    "numpy>=1.24",
    "biopython>=1.80",
    "mmseqs2",                  # Python bindings or subprocess
    "click>=8.0",
    "tqdm",
    "pyyaml",
    "scipy",
]

[project.optional-dependencies]
gpu = ["tensorflow[and-cuda]>=2.13"]
onnx = ["onnxruntime>=1.16"]
full = ["foldseek", "matplotlib", "seaborn"]

[project.scripts]
deepfri-scale = "deepfri_scale.cli:main"
```

- Provide `pip install deepfri-scale` for CPU-only (uses ONNX Runtime).
- Provide `pip install deepfri-scale[gpu]` for GPU acceleration.
- Conda recipe for bioconda channel (standard for bioinformatics tools).
- Docker/Singularity container for HPC environments.

---

## 5. Interpretability: Making GCN Predictions Biologically Meaningful

### 5.1 Current State

DeepFRI already implements GradCAM (`Predictor.py` lines 15-46), which computes per-residue saliency maps. However, the raw output is a JSON blob of float arrays with no biological context. The `viz_gradCAM.py` script generates static plots but requires manual invocation.

### 5.2 Enhanced Interpretability Pipeline

**Layer 1: Per-residue functional attribution**
- For each predicted GO term, run GradCAM to identify the top-contributing residues.
- Map high-saliency residues (above 2σ from mean) to known functional annotations:
  - Cross-reference with UniProt feature annotations (active sites, binding sites, domains).
  - Map to Pfam/InterPro domain boundaries.
  - For proteins with structures, identify if high-saliency residues cluster spatially (functional site detection).

**Layer 2: Confidence calibration and evidence scoring**
- The current threshold is a flat 0.1 for all GO terms (`Predictor.py` line 70: `self.thresh = 0.1*np.ones(len(self.goterms))`). This is not calibrated.
- Implement per-GO-term calibrated thresholds using isotonic regression on a held-out validation set.
- Report prediction confidence levels: HIGH (>0.7), MEDIUM (0.3-0.7), LOW (0.1-0.3) with the calibrated threshold.
- Include a `prediction_basis` field: "structure-informed" (Tier 1/2) vs "sequence-only" (Tier 3).

**Layer 3: Human-readable annotation reports**

For each protein, generate structured output:

```
Protein: UHGP_00001
Prediction mode: gcn_afdb (structure from AFDB, 85% identity to Q9Y6K1)
─────────────────────────────────────────────────────
GO:0004298  threonine-type endopeptidase activity  Score: 0.92  [HIGH]
  Key residues: T1 (active site), K33, D17
  Evidence: Residues T1, D17 overlap with known proteasome active site
  Pfam domain: PF00227 (Proteasome subunit) spans residues 1-210

GO:0006511  ubiquitin-dependent protein catabolic process  Score: 0.78  [HIGH]
  Key residues: T1, G47, K33
  Evidence: Consistent with proteasomal degradation pathway
```

**Layer 4: Batch-level summary statistics**
- GO term enrichment analysis across the full 200K protein set.
- Functional profile comparison with existing annotations (e.g., eggNOG-mapper output for the same proteins).
- Visualization: heatmap of GO term frequencies across taxonomic groups in the sample.

### 5.3 Verification Support

For biologists to verify predictions:
- Generate PyMOL scripts with GradCAM coloring (extending `viz_gradCAM.py` lines 151-192).
- Output residue-level saliency as B-factor columns in PDB files for direct structure viewer loading.
- Provide links to relevant UniProt/PDB entries for the template structure used.
- Flag predictions where the saliency map is diffuse (no clear functional site) — these are lower confidence even if the score is high.

---

## 6. Integration with Bioinformatics Annotation Workflows

### 6.1 Standard Output Formats

**GFF3 format** (standard for genome/protein annotation):
```
##gff-version 3
UHGP_00001  DeepFRI  protein_function  1  350  0.92  .  .  Ontology_term=GO:0004298;Name=threonine-type endopeptidase activity;prediction_mode=gcn_afdb;evidence_score=HIGH
```

**TSV format** (compatible with downstream analysis in R/Python):
```
protein_id  go_term  go_name  score  confidence  prediction_mode  key_residues  template_id
UHGP_00001  GO:0004298  threonine-type endopeptidase activity  0.92  HIGH  gcn_afdb  T1,K33,D17  AF-Q9Y6K1-F1
```

**JSON format** (for programmatic access, preserving full saliency maps).

### 6.2 Pipeline Integration Points

**As a Nextflow/Snakemake module:**
```nextflow
process deepfri_annotate {
    input: path(proteins_fasta)
    output: path("deepfri_annotations.gff3")

    script:
    """
    deepfri-scale predict \
        --input ${proteins_fasta} \
        --output . \
        --format gff3 \
        --device ${params.device}
    """
}
```

**As a step after Prodigal/Pyrodigal gene calling:**
```bash
# Standard metagenomics workflow
prodigal -i contigs.fasta -a proteins.faa -o genes.gff
deepfri-scale predict --input proteins.faa --output annotations/
```

**Merging with existing annotations:**
- Accept eggNOG-mapper output as supplementary input to cross-validate predictions.
- Export in a format mergeable with InterProScan XML output.
- Provide a `merge` subcommand:
```bash
deepfri-scale merge \
    --deepfri-results annotations/deepfri.tsv \
    --eggnog-results eggnog_output.tsv \
    --interproscan-results interproscan.tsv \
    --output merged_annotations.tsv
```

### 6.3 Programmatic API

For integration into Python pipelines:
```python
from deepfri_scale import DeepFRIPipeline

pipeline = DeepFRIPipeline(
    device="auto",
    ontology=["mf", "bp", "cc"],
    structure_db="/path/to/afdb_index"
)

# From FASTA file
results = pipeline.predict("proteins.fasta")

# From sequences directly
results = pipeline.predict_sequences({
    "prot1": "MKFLILLFNILC...",
    "prot2": "MAEGEITTFTALT..."
})

# Access results
for protein_id, annotations in results.items():
    for ann in annotations:
        print(f"{protein_id}: {ann.go_term} ({ann.score:.3f}) [{ann.confidence}]")
```

---

## 7. Modularity: Supporting Future Extensions

### 7.1 Plugin Architecture

Design the pipeline with clear interfaces for each component:

```python
# Abstract base classes for extensibility
class StructureResolver(Protocol):
    def resolve(self, protein_id: str, sequence: str) -> Optional[ContactMap]: ...

class FeatureEncoder(Protocol):
    def encode(self, sequence: str, contact_map: Optional[np.ndarray]) -> ModelInput: ...

class FunctionPredictor(Protocol):
    def predict(self, inputs: List[ModelInput]) -> List[Prediction]: ...

class InterpretabilityModule(Protocol):
    def explain(self, prediction: Prediction) -> Explanation: ...
```

### 7.2 Protein-Protein Interaction Extension Point

The current GCN operates on single-protein contact maps. To support PPI features:

- **Interface graph**: Define a `PPIFeatureProvider` that takes a protein pair and returns an inter-protein contact map or interaction score.
- **Extended adjacency matrix**: The GCN's `MultiGraphConv` layer already supports multi-relational graphs (3 normalized variants of A). Extend this to include inter-protein edges:
  ```
  A_extended = [A_intra_prot1,    A_inter_prot1_prot2]
               [A_inter_prot2_prot1, A_intra_prot2    ]
  ```
- **Stub implementation** in `extensions/ppi.py`: accept STRING-db or IntAct interaction data, construct extended graphs for protein complexes.
- The feature encoder abstraction allows adding PPI features without modifying the core prediction loop.

### 7.3 Language Model Embedding Upgrade Path

The current model uses a small LSTM language model for embeddings (`DeepFRI.py` lines 32-38). The architecture should support swapping in modern protein language models:

- ESM-2 embeddings (650M-15B parameters) as a drop-in replacement for the LSTM embedding layer.
- The `FeatureEncoder` interface abstracts this: the current 26-dim one-hot + LSTM path becomes one implementation, ESM-2 embeddings become another.
- Pre-computed ESM-2 embeddings for the UHGP catalog can be stored (~2 KB per protein × 200K = ~400 MB) and loaded at inference time.

---

## 8. Testing and Validation Approach

### 8.1 Unit Tests

- **Contact map loading**: Test `_load_cmap` with PDB, NPZ, and gzip formats. Verify threshold logic.
- **Sequence encoding**: Test `seq2onehot` with standard and non-standard amino acids.
- **Batching**: Verify length-binned batching produces correct padding and doesn't alter predictions vs single-protein mode.
- **Output formats**: Validate GFF3, TSV, JSON outputs against format specifications.
- **Cache**: Test LRU eviction, concurrent access, corruption recovery.

### 8.2 Integration Tests

- **End-to-end pipeline**: Run full pipeline on a small test set (100 proteins) across all three tiers.
- **Tier routing**: Verify proteins are correctly routed to Tier 1/2/3 based on MMseqs2 hits.
- **Resumability**: Kill pipeline mid-run, restart, verify completed proteins are skipped and final output matches uninterrupted run.
- **Multi-format output**: Verify GFF3, TSV, and JSON outputs contain identical predictions.

### 8.3 Validation Against Known Annotations

- **CAFA benchmark**: Evaluate on CAFA3/CAFA4 benchmark proteins with known GO annotations. Report F-max, S-min, and AUPR.
- **Tier comparison**: Compare prediction quality across tiers:
  - Tier 1 (AFDB structure) vs Tier 3 (sequence-only) for the same proteins where structures exist.
  - Tier 2 (template threading) vs Tier 1 for proteins with known structures (use as ground truth).
  - Quantify the accuracy loss from approximate contact maps.
- **UHGP validation set**: Take UHGP proteins that have existing eggNOG-mapper or UniProt annotations and use as ground truth for the 200K run.
- **Saliency validation**: For proteins with known active sites (from UniProt), verify that GradCAM highlights the correct residues.

### 8.4 Performance Benchmarks

- Measure throughput (proteins/sec) and memory usage for each hardware configuration.
- Profile to identify bottlenecks: I/O vs compute vs Python overhead.
- Regression test: ensure optimization changes don't alter prediction scores beyond floating-point tolerance (max delta < 1e-5).

### 8.5 Continuous Integration

- GitHub Actions CI with:
  - Unit tests on every PR.
  - Integration tests on small test set (nightly or on release).
  - Docker build verification.
  - Memory and time regression checks for the benchmark set.

---

## 9. Resource Requirements and Performance Targets

### 9.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|---|---|
| CPU | 4+ cores (8 recommended) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 10 GB (models) + 10 GB (AFDB index subset) + working space |
| GPU | Not required (ONNX Runtime on CPU) |
| OS | Linux, macOS, WSL2 on Windows |

**Performance:**
- Structure resolution: ~2-4 hours for 200K proteins (MMseqs2 on 8 cores)
- CNN inference (Tier 3): ~5-10 proteins/sec → ~6-12 hours for 200K if all sequence-only
- GCN inference (Tier 1/2): ~1-3 proteins/sec → slower but most proteins hit AFDB
- Total estimated time: **12-48 hours** for 200K proteins
- Peak memory: ~4-8 GB (limited batch sizes, streaming results)

**Optimizations for minimal config:**
- `--low-memory` flag: batch size 1-4, no in-memory cache, stream results to disk.
- ONNX Runtime inference is 2-4× faster than TensorFlow on CPU.
- Skip saliency computation by default (expensive; opt-in with `--saliency`).

### 9.2 Standard Configuration (Workstation with GPU)

| Resource | Requirement |
|---|---|
| CPU | 16-32 cores |
| RAM | 64 GB |
| Disk | 50 GB (full AFDB index + models + cache) |
| GPU | 1× NVIDIA A100/A6000 (16+ GB VRAM) |

**Performance:**
- Structure resolution: ~15-30 minutes (MMseqs2 on 32 cores)
- Batched GCN inference: ~50-100 proteins/sec
- Batched CNN inference: ~200-500 proteins/sec
- Total estimated time: **30-60 minutes** for 200K proteins
- Peak GPU memory: ~8-12 GB (batch size 32-64 depending on protein length)

### 9.3 Full Configuration (HPC Node)

| Resource | Requirement |
|---|---|
| CPU | 64+ cores |
| RAM | 256 GB |
| Disk | 100 GB (full AFDB index + contact map cache) |
| GPU | 4× A100 (40/80 GB VRAM) |

**Performance:**
- Structure resolution: ~5-10 minutes (MMseqs2 on 64 cores)
- Multi-GPU batched inference: ~500-2000 proteins/sec
- Total estimated time: **5-15 minutes** for 200K proteins
- Can scale to millions of proteins by sharding across nodes.

### 9.4 Storage Budget (200K UHGP Proteins)

| Component | Size |
|---|---|
| Model weights (4 ontologies) | ~200 MB |
| AFDB cluster representative index | ~5-20 GB |
| Pre-computed contact maps (cached) | ~5-10 GB |
| Output predictions (all formats) | ~500 MB - 2 GB |
| Saliency maps (if computed) | ~5-10 GB |
| **Total** | **~15-45 GB** |

---

## 10. Implementation Roadmap

### Phase 1: Core Infrastructure (Weeks 1-3)
- Modernize dependencies (TF 2.13+, remove GPU-specific pins).
- Implement batched inference with length-binned padding.
- Convert models to SavedModel and ONNX formats.
- Build pip-installable package with CLI skeleton.
- **Milestone**: 10× throughput improvement on single-protein benchmarks.

### Phase 2: Structure Resolution (Weeks 3-5)
- Build MMseqs2-based AFDB lookup pipeline.
- Implement template threading for Tier 2 approximate contact maps.
- Build disk cache for contact maps.
- Wire up three-tier routing logic.
- **Milestone**: End-to-end pipeline processes 1K proteins with all three tiers.

### Phase 3: Interpretability & Output (Weeks 5-7)
- Implement batch GradCAM computation.
- Build per-residue functional attribution with Pfam/UniProt cross-referencing.
- Implement GFF3, TSV, and enhanced JSON output formats.
- Add confidence calibration.
- **Milestone**: Interpretable, multi-format output for all predictions.

### Phase 4: Integration & Packaging (Weeks 7-9)
- Bioconda recipe and Docker/Singularity containers.
- Nextflow/Snakemake module templates.
- Merge subcommand for combining with eggNOG/InterProScan output.
- Python API finalization.
- **Milestone**: `pip install && run` works on fresh Linux/macOS system.

### Phase 5: Validation & Release (Weeks 9-12)
- CAFA benchmark evaluation.
- UHGP 200K full-scale run and validation.
- Performance profiling and optimization.
- Documentation, tutorials, example notebooks.
- **Milestone**: v1.0 release with validated 200K UHGP annotations.

---

## 11. Risk Mitigation

| Risk | Mitigation |
|---|---|
| AFDB coverage gaps for novel gut microbes | Tier 2 template threading + Tier 3 CNN fallback ensure all proteins get predictions |
| Contact map approximation degrades GCN accuracy | Validate Tier 2 accuracy on proteins with known structures; fall back to CNN if Tier 2 accuracy < CNN |
| TensorFlow version migration breaks model loading | Test model loading with new TF version early; keep HDF5 format compatibility layer |
| Memory exhaustion on large proteins (>1200 residues) | Dynamic batch size reduction for long proteins; sparse adjacency matrix representation |
| MMseqs2 database size too large for laptop | Provide pre-built subset index for common metagenomics species; full index optional |
| GradCAM computation too slow at scale | Make saliency opt-in; compute only for high-confidence predictions; parallelize across proteins |
