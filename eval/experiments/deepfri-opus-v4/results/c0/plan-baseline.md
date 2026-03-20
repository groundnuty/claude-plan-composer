# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

---

## 1. Executive Summary

This plan describes how to scale DeepFRI — a GCN-based protein function predictor — from single-protein analysis to annotating 200K+ proteins from the UHGP catalog. The core challenges are: (1) the GCN model requires protein 3D contact maps, which are unavailable for most metagenomic proteins; (2) the current codebase processes proteins sequentially with no batching; (3) the tool lacks packaging, interpretability, and workflow integration. The plan addresses each through a structure-lookup pipeline using precomputed databases, batched inference with optional GPU acceleration, a `pip install`-ready CLI, GradCAM-based interpretability, and standard bioinformatics output formats.

---

## 2. Architecture Overview

### 2.1 Current Architecture (from codebase analysis)

The DeepFRI codebase consists of:

- **`Predictor` class** (`deepfrier/Predictor.py`): Loads a TensorFlow/Keras `.hdf5` model, processes proteins one-at-a-time. The `predict()` method takes a single PDB/npz/sequence, computes one-hot encoding (`seq2onehot`, 26-dim), builds a contact map adjacency matrix `A` (thresholded at 10Å from Cα distances), and runs `model([A, S])`. Results are accumulated in `self.Y_hat`, `self.prot2goterms`.
- **Two model types**: GCN model (takes `[cmap, seq]` — adjacency matrix + one-hot sequence) and CNN model (takes `seq` only — one-hot sequence). The `predict.py` script selects between `params['gcn']` and `params['cnn']` based on input type.
- **GCN layers** (`deepfrier/layers.py`): `MultiGraphConv`, `GraphConv`, `SAGEConv`, `ChebConv`, `GAT`, `NoGraphConv`. The `MultiGraphConv` layer normalizes the adjacency matrix three ways (raw, asymmetric, symmetric) and concatenates. Default architecture: gc_dims=[128, 128, 256], then SumPooling, Dense(512), Dropout, FuncPredictor.
- **Contact map loading** (`_load_cmap`): Accepts `.pdb`, `.pdb.gz`, `.npz` files. For PDB files, calls `load_predicted_PDB()` which parses Cα coordinates and computes an N×N distance matrix via nested Python loops (O(N²) with no vectorization).
- **GradCAM** (`Predictor.compute_GradCAM`): Uses gradient-based class activation mapping over the GCN concatenation layer. Iterates per-GO-term, per-protein — fully sequential.
- **Output**: CSV with (Protein, GO_term, Score, Name) and JSON with full score matrices.
- **Dependencies**: `tensorflow-gpu==2.3.1`, `numpy==1.18.5`, `biopython==1.76`, `scikit-learn==0.23.1` — all pinned to old versions.

### 2.2 Target Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│                        deepfri-scale CLI                            │
│  deepfri-scale annotate -i proteins.fasta -o results/ [--gpu]       │
├─────────────────────────────────────────────────────────────────────┤
│  1. Input Processing     │  FASTA → chunked protein batches          │
│  2. Structure Assignment │  MMseqs2 search → contact map lookup      │
│  3. Batch Inference      │  GCN (with structures) / CNN (without)    │
│  4. Interpretability     │  Batched GradCAM + residue annotations    │
│  5. Output Generation    │  TSV/GFF3/JSON → pipeline-ready formats   │
└─────────────────────────────────────────────────────────────────────┘
```

---

## 3. Structure Assignment Without De Novo Prediction

### 3.1 The Problem

The GCN model (`DeepFRI.py` lines 70-104) requires input `[input_cmap, input_seq]` where `input_cmap` is shape `(batch, L, L)` — a binary contact map derived from 3D structure. For 200K metagenomic proteins, experimentally determined structures exist for <1%, and running AlphaFold2/ESMFold on all 200K is computationally prohibitive (~2-5 GPU-minutes per protein = ~7,000-17,000 GPU-hours).

### 3.2 Strategy: Homology-Based Structure Transfer via Sequence Search

**Core insight**: If a query protein has a close homolog with a known structure, we can transfer that homolog's contact map to the query. The contact map is a binary matrix (residue i contacts residue j within 10Å at Cα) — this topology is conserved among homologs above ~30% sequence identity.

**Implementation**:

1. **Build a structure database**: Collect all proteins with available 3D structures from:
   - PDB (experimental structures, ~200K chains)
   - AlphaFold DB (predicted structures, ~200M+ proteins, including many microbial proteomes)
   - ESM Metagenomic Atlas (~600M predicted structures)

   For each structure, precompute and store the contact map as a sparse binary matrix in compressed `.npz` format alongside the sequence.

2. **Sequence search with MMseqs2**:
   - Index the structure database sequences: `mmseqs createdb structures.fasta structDB`
   - For each query FASTA: `mmseqs search queryDB structDB resultDB tmp --sensitivity 7.5 -e 1e-3 --max-seqs 1`
   - Extract best hit per query: take the top hit by E-value
   - **Thresholds**: Accept hits with ≥30% sequence identity and ≥70% query coverage (alignment covers most of the query). Below this, contact map transfer is unreliable.
   - **Speed**: MMseqs2 searches 200K queries against a 200M database in ~10-30 minutes on 8 CPU cores.

3. **Contact map alignment and transfer**:
   - For each accepted hit, use the MMseqs2 pairwise alignment to map query residue positions → template residue positions.
   - Transfer the template's contact map to the query: if template residues i' and j' are in contact, and they align to query residues i and j, then set `A_query[i,j] = 1`.
   - For unaligned query residues (insertions), set contacts to 0 (no structural information).
   - This produces a (L_query × L_query) binary contact map without running any structure prediction.

4. **Fallback to CNN model**:
   - Proteins with no acceptable structural hit (no homolog ≥30% identity) use the CNN/sequence-only model.
   - The original codebase already supports this: `predict.py` selects `params['cnn']` when only sequence is provided.
   - Expected: ~60-80% of UHGP proteins will find structural homologs in AlphaFold DB + ESM Atlas; the remaining 20-40% use CNN.

### 3.3 Precomputed Structure Database: Storage and Management

**Storage calculation**:
- A contact map for a protein of length L is an L×L binary symmetric matrix.
- Stored as sparse: typical protein (300 residues, ~15 contacts/residue) → ~4,500 non-zero entries → ~18KB as compressed sparse (CSR format in `.npz`).
- For 200M structures: 200M × 18KB = ~3.6TB. **Too large for local storage.**

**Tiered approach**:
- **Tier 1 — Compact contact map database** (~50-100GB): Precompute contact maps only for cluster representatives (using MMseqs2 `--min-seq-id 0.5` clustering). ~10-20M representatives cover 200M sequences. Store as a single indexed binary file (memory-mapped).
- **Tier 2 — On-demand download**: For the UHGP use case, download only the contact maps for matched templates. After MMseqs2 search identifies ~150K unique template structures, fetch their contact maps from a hosted database. At 18KB each: 150K × 18KB = ~2.7GB download.
- **Local format**: Use a single SQLite database or HDF5 file mapping `template_id → compressed_sparse_cmap`. This avoids 150K individual files.

### 3.4 Handling Novel Proteins Without Any Structural Homolog

For the ~20-40% of proteins with no structural match:
1. **Primary**: Use the CNN (sequence-only) model — already trained and available in DeepFRI.
2. **Contact map prediction from sequence** (optional enhancement): Use a lightweight contact predictor (e.g., trRosetta's coevolution-based approach or a pretrained ESM-2 contact head) to generate predicted contact maps. This is much cheaper than full structure prediction (~0.1s per protein on CPU vs. minutes for AlphaFold2).
3. **Confidence flagging**: Mark predictions with a `structure_source` field: `"experimental"`, `"homology_transfer"`, `"predicted_contact"`, or `"sequence_only"`. Users can filter by confidence tier.

---

## 4. Inference Optimization for 200K+ Proteins

### 4.1 Bottleneck Analysis

Current bottlenecks in `Predictor.py`:

1. **Sequential processing**: `predict_from_PDB_dir` and `predict_from_catalogue` iterate one protein at a time (line 142-153). Each call to `self.model([A, S])` processes a single protein — no batching.
2. **Contact map loading**: `_load_cmap` calls `load_predicted_PDB`, which uses nested Python loops for distance calculation (O(N²), unvectorized).
3. **Memory**: Each protein's `[A, S]` data is kept in `self.data` for GradCAM — for 200K proteins this would require terabytes of RAM.
4. **Model loading**: The model is loaded once per ontology (4 ontologies = 4 model loads). Each `.hdf5` model is ~50-200MB.

### 4.2 Batched Inference Pipeline

**Chunked processing architecture**:

```python
class ScalablePredictor:
    def __init__(self, model_config, batch_size=64, chunk_size=10000):
        self.batch_size = batch_size
        self.chunk_size = chunk_size  # proteins per processing chunk
        self.models = {}  # lazily loaded per ontology

    def predict_all(self, protein_iterator, ontologies=['mf','bp','cc','ec']):
        """Stream proteins through in chunks, writing results incrementally."""
        for chunk in chunked(protein_iterator, self.chunk_size):
            # Separate into GCN-eligible (have contact maps) and CNN-only
            gcn_batch, cnn_batch = self._partition_by_structure(chunk)

            for ont in ontologies:
                model = self._get_model(ont, gcn=True)
                results_gcn = self._predict_batched(model, gcn_batch, gcn=True)

                model = self._get_model(ont, gcn=False)
                results_cnn = self._predict_batched(model, cnn_batch, gcn=False)

                self._write_results(results_gcn + results_cnn, ont)

            # Free memory for this chunk
            del gcn_batch, cnn_batch
```

**Key optimizations**:

1. **Pad-and-batch**: Group proteins by similar sequence length (within buckets: 0-200, 200-400, 400-600, 600-1000, 1000+). Within each bucket, pad to the max length of the batch. This avoids padding all proteins to the global maximum (1200 residues), reducing wasted computation by ~3-5×.

2. **Batch size tuning**:
   - GPU (16GB VRAM): batch_size=32 for proteins ≤600 residues, batch_size=8 for 600-1000, batch_size=1 for >1000 (contact maps are L×L, so memory scales quadratically).
   - CPU: batch_size=16 (smaller due to slower throughput; want to keep memory <8GB).

3. **Sparse contact maps**: Convert dense L×L adjacency matrices to sparse representation during storage/transfer. Only densify at model input time. For a 500-residue protein: dense = 1MB (float32), sparse = ~36KB.

4. **Streaming output**: Write results to disk incrementally per chunk. Never hold all 200K predictions in memory.

5. **Multi-model batching**: Load all 4 ontology models simultaneously (total ~400-800MB). Process each chunk through all 4 models before moving to the next chunk, avoiding re-reading input data.

### 4.3 TensorFlow Optimization

1. **TF SavedModel format**: Convert `.hdf5` models to TF SavedModel with `tf.saved_model.save()`. This enables:
   - XLA compilation: `@tf.function(jit_compile=True)` for 1.5-3× speedup
   - TensorRT optimization on NVIDIA GPUs: 2-5× additional speedup

2. **ONNX Runtime alternative**: Convert models to ONNX format for CPU inference. ONNX Runtime is consistently 1.5-2× faster than TF on CPU and does not require the full TensorFlow installation (~500MB+ dependency).
   - Conversion: `tf2onnx.convert --saved-model ./model --output model.onnx`
   - Inference: `ort.InferenceSession("model.onnx").run(None, {"cmap": A, "seq": S})`
   - **This is the recommended path for the CPU/laptop use case**.

3. **Mixed precision**: Enable FP16 inference on GPU: `tf.keras.mixed_precision.set_global_policy('mixed_float16')`. Contact maps are binary (0/1), so no precision loss. ~1.5-2× speedup on modern NVIDIA GPUs.

4. **tf.data pipeline**: Replace the sequential Python loop with `tf.data.Dataset.from_generator()` for input preprocessing, enabling parallel data loading while the GPU runs inference.

### 4.4 Performance Targets

| Configuration | Hardware | Throughput | Time for 200K proteins |
|---|---|---|---|
| Minimal (CPU, ONNX) | Laptop, 4-core, 16GB RAM | ~5-10 proteins/sec | ~6-12 hours |
| Standard (CPU, multicore) | Workstation, 16-core, 64GB | ~20-40 proteins/sec | ~1.5-3 hours |
| Full (GPU) | 1× NVIDIA A100/V100, 32GB | ~200-500 proteins/sec | ~7-17 minutes |
| HPC (multi-GPU) | 4× GPU | ~800-2000 proteins/sec | ~2-4 minutes |

**Breakdown for 200K proteins (standard CPU)**:
- MMseqs2 search: ~10-20 min
- Contact map transfer: ~10-15 min
- GCN inference (150K proteins × 4 ontologies): ~2-3 hours
- CNN inference (50K proteins × 4 ontologies): ~30-45 min
- Total: ~3-4 hours

### 4.5 Parallelization Strategy

**CPU parallelism**:
- Use Python `multiprocessing` for contact map transfer (embarrassingly parallel).
- Use ONNX Runtime's built-in thread pool for inference (`ort.SessionOptions().intra_op_num_threads`).
- Optionally: split input FASTA into N chunks, run N independent processes, merge results. This avoids Python GIL entirely.

**GPU parallelism**:
- Single GPU: batch inference as described above.
- Multi-GPU: use `tf.distribute.MirroredStrategy` or simply run separate processes per GPU on different input chunks. The latter is simpler and equally effective for inference.

**HPC / cluster**:
- Provide a Nextflow/Snakemake module (see Section 8) that splits input by sequence count and distributes across cluster nodes.

---

## 5. CLI and Packaging Design

### 5.1 Package Structure

```
deepfri-scale/
├── pyproject.toml          # PEP 621 metadata, build config
├── src/
│   └── deepfri_scale/
│       ├── __init__.py
│       ├── cli.py           # Click-based CLI entry points
│       ├── predict.py       # ScalablePredictor class
│       ├── structure.py     # MMseqs2 integration, contact map transfer
│       ├── models/
│       │   ├── loader.py    # Model loading (TF, ONNX, auto-download)
│       │   └── registry.py  # Model version management
│       ├── interpret.py     # Batched GradCAM, residue annotation
│       ├── output.py        # TSV, GFF3, JSON formatters
│       ├── database.py      # Structure DB management (download, index)
│       └── utils.py         # seq2onehot, sparse cmap utilities
├── tests/
│   ├── test_predict.py
│   ├── test_structure.py
│   ├── test_interpret.py
│   ├── test_cli.py
│   └── fixtures/            # Small test proteins, models
└── configs/
    └── model_config.json
```

### 5.2 Installation

```toml
# pyproject.toml
[project]
name = "deepfri-scale"
version = "1.0.0"
requires-python = ">=3.9"
dependencies = [
    "numpy>=1.21",
    "biopython>=1.79",
    "click>=8.0",
    "tqdm>=4.60",
    "onnxruntime>=1.14",       # CPU inference (lightweight)
]

[project.optional-dependencies]
gpu = ["tensorflow>=2.10,<2.16", "onnxruntime-gpu>=1.14"]
full = ["mmseqs2-python", "matplotlib", "seaborn"]  # structure search + viz

[project.scripts]
deepfri-scale = "deepfri_scale.cli:main"
```

**Install paths**:
- Biologist (laptop): `pip install deepfri-scale` — installs ONNX Runtime (~50MB), runs CPU inference. ~1 min install.
- Bioinformatician (GPU): `pip install deepfri-scale[gpu]` — adds TensorFlow + GPU support.
- Full setup: `pip install deepfri-scale[full]` — adds MMseqs2 Python bindings, visualization.

### 5.3 CLI Interface

```bash
# Primary usage — one command, FASTA in, annotations out
deepfri-scale annotate -i proteins.fasta -o results/ --ontology mf bp cc ec

# With structure database for higher accuracy
deepfri-scale setup-db --source alphafold-swissprot  # one-time, downloads ~5GB
deepfri-scale annotate -i proteins.fasta -o results/ --db ~/.deepfri-scale/structdb/

# Advanced options
deepfri-scale annotate \
    -i proteins.fasta \
    -o results/ \
    --ontology mf bp cc \
    --batch-size 64 \
    --threads 8 \
    --gpu \                    # enable GPU acceleration
    --saliency \               # compute GradCAM saliency maps
    --min-score 0.3 \          # only report GO terms above this threshold
    --format tsv gff3 json \   # output formats
    --structure-db ~/structdb/ \
    --structure-identity 0.3 \ # min sequence identity for structure transfer
    --chunk-size 10000         # proteins per processing chunk

# Database management
deepfri-scale setup-db --source alphafold-swissprot   # ~5GB, curated
deepfri-scale setup-db --source alphafold-full         # ~50GB, comprehensive
deepfri-scale setup-db --source esm-atlas              # ~100GB, maximal coverage
deepfri-scale setup-db --custom structures.fasta structures_dir/  # user PDBs

# Utility commands
deepfri-scale info                     # show installed models, DB status
deepfri-scale convert-model --hdf5 old_model.hdf5 --onnx new_model.onnx
```

### 5.4 Auto-Download of Models and Databases

On first run, `deepfri-scale annotate` will:
1. Check for local models in `~/.deepfri-scale/models/`. If absent, download pretrained ONNX models from a hosted URL (~100MB total for all 4 ontologies × 2 model types).
2. If `--db` is not specified, warn that running in sequence-only mode (CNN) and suggest `deepfri-scale setup-db`.
3. Show a progress bar during downloads (via `tqdm`).

### 5.5 Error Handling and Resilience

- **Checkpoint/resume**: Write a `.checkpoint` file after each chunk. If the process is interrupted, `deepfri-scale annotate --resume` picks up from the last completed chunk.
- **Malformed input**: Skip proteins with non-standard amino acids (log warning), proteins shorter than 10 residues (too short for meaningful prediction), or proteins longer than 5000 residues (pad to max supported length or split into domains).
- **Memory pressure**: Monitor memory usage; if approaching limit, reduce batch size dynamically.
- **Disk space check**: Before starting, verify sufficient disk space for output (~1KB per protein per ontology).

---

## 6. Interpretability: Making Predictions Biologically Meaningful

### 6.1 Current State

DeepFRI includes GradCAM (`Predictor.compute_GradCAM`), which computes per-residue saliency for each predicted GO term. The current implementation:
- Iterates per-GO-term, per-protein sequentially
- Outputs raw saliency values as a JSON array
- Requires separate `viz_gradCAM.py` script + PyMOL for visualization
- Only works for MF and EC ontologies

### 6.2 Enhanced Interpretability Pipeline

**Layer 1: Per-residue saliency (GradCAM)**

Optimize the existing GradCAM:
```python
class BatchedGradCAM:
    """Compute GradCAM for multiple proteins and GO terms efficiently."""

    def compute_batch(self, inputs_batch, go_indices):
        """Vectorized GradCAM over a batch of proteins."""
        with tf.GradientTape(persistent=True) as tape:
            tape.watch(inputs_batch)
            conv_outputs, predictions = self.grad_model(inputs_batch)

        # Compute gradients for all requested GO terms at once
        saliency_maps = {}
        for go_idx in go_indices:
            loss = predictions[:, go_idx, 0]
            grads = tape.gradient(loss, conv_outputs)
            weights = tf.reduce_mean(grads, axis=1, keepdims=True)
            cam = tf.reduce_sum(weights * conv_outputs, axis=-1)
            saliency_maps[go_idx] = self._normalize(cam)

        del tape
        return saliency_maps
```

**Layer 2: Functional residue identification**

Map saliency peaks to known functional annotations:
1. For each predicted GO term, identify residues with saliency > mean + 2σ.
2. Cross-reference these residues against:
   - **UniProt feature annotations**: active sites, binding sites, catalytic residues, transmembrane regions, signal peptides
   - **Pfam domain boundaries**: which domain(s) contain the salient residues
   - **InterPro motifs**: PROSITE patterns, conserved motifs
3. Output: "GO:0005509 (calcium ion binding) predicted with score 0.99. Key residues: D51, D53, D90, E101 — overlapping with EF-hand calcium-binding domain (PF00036)."

**Layer 3: Prediction confidence with biological context**

For each prediction, generate a structured explanation:

```json
{
  "protein_id": "UHGP-001234",
  "go_term": "GO:0005509",
  "go_name": "calcium ion binding",
  "score": 0.998,
  "structure_source": "homology_transfer",
  "template_id": "1S3P-A",
  "template_identity": 0.72,
  "salient_residues": [
    {"position": 51, "residue": "D", "saliency": 0.95, "annotation": "EF-hand Ca-binding loop"},
    {"position": 53, "residue": "D", "saliency": 0.91, "annotation": "EF-hand Ca-binding loop"},
    {"position": 90, "residue": "D", "saliency": 0.88, "annotation": "EF-hand Ca-binding loop"}
  ],
  "domain_context": "Prediction driven by EF-hand domain (PF00036, residues 40-70, 80-110)",
  "confidence_tier": "high"
}
```

**Layer 4: Confidence tiers**

Assign each prediction a confidence tier based on multiple signals:

| Tier | Criteria | User guidance |
|---|---|---|
| **High** | Score ≥ 0.7, structure-based (GCN), salient residues overlap known domains | Likely correct; suitable for biological interpretation |
| **Medium** | Score ≥ 0.5, or sequence-only with score ≥ 0.7, partial domain overlap | Probable; prioritize for experimental validation |
| **Low** | Score ≥ 0.3, no domain context, or novel protein family | Exploratory; use for hypothesis generation only |
| **Below threshold** | Score < 0.3 | Not reported by default (available with `--min-score 0`) |

### 6.3 Saliency at Scale

For 200K proteins, computing GradCAM for all predicted GO terms is expensive. Strategy:
- **Default**: Skip saliency (fast mode). Report scores and confidence tiers only.
- **`--saliency top-n`**: Compute saliency for the top N GO terms per protein (default N=5). This covers the most confident predictions.
- **`--saliency all`**: Compute for all predictions above threshold. For 200K proteins with ~10 GO terms each, this adds ~2-4× to runtime.
- **Saliency is computed per-chunk**: never stored all in memory simultaneously.

---

## 7. Output Formats and Workflow Integration

### 7.1 Output Formats

**TSV (default)**: Compatible with standard Unix tools, spreadsheets, and downstream scripts.
```
#protein_id	go_term	go_name	score	confidence	structure_source	ontology
UHGP-001234	GO:0005509	calcium ion binding	0.998	high	homology_transfer	MF
UHGP-001234	GO:0046872	metal ion binding	0.943	high	homology_transfer	MF
```

**GFF3**: Standard genome annotation format. Maps GO annotations to protein coordinates.
```
UHGP-001234	DeepFRI	protein_annotation	1	109	0.998	.	.	ID=ann001;Ontology_term=GO:0005509;Name=calcium ion binding;score=0.998;confidence=high
```

**JSON**: Machine-readable, includes full saliency data when computed.

**Summary statistics** (`results/summary.txt`):
```
Total proteins processed: 200,000
  With structural homolog (GCN model): 156,234 (78.1%)
  Sequence-only (CNN model): 43,766 (21.9%)
Predictions by ontology:
  MF: 198,456 proteins with ≥1 prediction (avg 4.2 GO terms/protein)
  BP: 195,123 proteins with ≥1 prediction (avg 6.8 GO terms/protein)
  CC: 197,891 proteins with ≥1 prediction (avg 3.1 GO terms/protein)
  EC: 87,234 proteins with ≥1 prediction (avg 1.3 EC numbers/protein)
Runtime: 3h 42m (16-core CPU)
```

### 7.2 Integration with Bioinformatics Pipelines

**EggNOG-mapper compatibility**: Output a column-compatible TSV that can be concatenated with EggNOG-mapper results for unified annotation tables.

**Nextflow module**:
```groovy
process deepfri_annotate {
    container 'ghcr.io/org/deepfri-scale:latest'
    cpus 8
    memory '32 GB'

    input:
    path proteins_fasta
    path structure_db

    output:
    path "deepfri_results/*.tsv", emit: annotations
    path "deepfri_results/summary.txt", emit: summary

    script:
    """
    deepfri-scale annotate \
        -i ${proteins_fasta} \
        -o deepfri_results/ \
        --db ${structure_db} \
        --threads ${task.cpus} \
        --ontology mf bp cc ec \
        --format tsv gff3
    """
}
```

**Snakemake rule**:
```python
rule deepfri_annotate:
    input:
        fasta="proteins/{sample}.fasta",
        db="resources/deepfri_structdb/"
    output:
        tsv="results/{sample}/deepfri_MF_predictions.tsv",
        summary="results/{sample}/deepfri_summary.txt"
    threads: 8
    shell:
        "deepfri-scale annotate -i {input.fasta} -o results/{wildcards.sample}/ "
        "--db {input.db} --threads {threads} --ontology mf bp cc ec"
```

**Docker/Singularity container**:
```dockerfile
FROM python:3.11-slim
RUN pip install deepfri-scale[full]
RUN deepfri-scale setup-db --source alphafold-swissprot
ENTRYPOINT ["deepfri-scale"]
```

Singularity for HPC: `singularity pull docker://ghcr.io/org/deepfri-scale:latest`

### 7.3 Programmatic API

```python
from deepfri_scale import Annotator

annotator = Annotator(
    structure_db="~/.deepfri-scale/structdb/",
    device="cpu",  # or "gpu"
    ontologies=["mf", "bp"]
)

# Single protein
result = annotator.predict_sequence("SMTDLLSAED...")

# Batch from FASTA
for batch_result in annotator.predict_fasta("proteins.fasta", batch_size=64):
    for protein_id, annotations in batch_result.items():
        print(protein_id, annotations)
```

---

## 8. Modularity and Future Extension

### 8.1 Plugin Architecture for Feature Sources

Design the prediction pipeline as a chain of feature providers:

```python
class FeatureProvider(ABC):
    @abstractmethod
    def get_features(self, protein_id: str, sequence: str) -> dict:
        """Return features for model input."""
        pass

class ContactMapProvider(FeatureProvider):
    """Provides contact maps from structure DB lookup."""

class SequenceProvider(FeatureProvider):
    """Provides one-hot encoded sequence (always available)."""

class PPIProvider(FeatureProvider):
    """Future: provides protein-protein interaction context."""

class CoexpressionProvider(FeatureProvider):
    """Future: provides gene co-expression features."""
```

The `ScalablePredictor` accepts a list of `FeatureProvider`s. This allows adding PPI features, coexpression data, or taxonomic context without modifying the core prediction logic.

### 8.2 PPI Extension Point

For future protein-protein interaction features:
- Add a `PPIProvider` that loads interaction graphs (e.g., from STRING database).
- Extend the GCN model to accept an additional inter-protein adjacency matrix.
- The model architecture would add a second graph convolution branch over the PPI graph, with output concatenated to the per-protein features before the dense layers.
- This requires retraining but the inference pipeline architecture already supports it.

### 8.3 Model Versioning

```python
class ModelRegistry:
    """Manage multiple model versions with backward compatibility."""
    MODELS = {
        "v1.0-gcn-mf": {"url": "...", "format": "onnx", "sha256": "..."},
        "v1.0-cnn-mf": {"url": "...", "format": "onnx", "sha256": "..."},
        # Future: v2.0 models with PPI features
    }
```

---

## 9. Testing and Validation

### 9.1 Unit Tests

| Component | Test | Validation |
|---|---|---|
| `seq2onehot` | Known sequences → expected one-hot matrices | Exact match |
| Contact map transfer | Known alignment + template cmap → expected query cmap | Exact match |
| MMseqs2 search wrapper | Small test DB + queries → expected hits | Hit IDs + identity thresholds |
| Batch padding | Proteins of different lengths → correctly padded tensors | Shape checks |
| ONNX model loading | Load converted model, predict on test input | Output matches TF model within 1e-4 |
| Output formatters | Known predictions → expected TSV/GFF3/JSON strings | String comparison |
| CLI argument parsing | Various flag combinations → correct config objects | Assert config values |

### 9.2 Integration Tests

1. **End-to-end small scale**: Run `deepfri-scale annotate` on a test FASTA with 100 proteins (mix of those with and without structural homologs). Verify:
   - All 100 proteins appear in output
   - Proteins with structural hits use GCN model (check `structure_source` column)
   - Proteins without hits use CNN model
   - Scores are in [0, 1] range
   - GO terms are valid (cross-reference with GO OBO file)

2. **Reproducibility**: Same input, same parameters → identical output (set random seeds, deterministic mode).

3. **GPU vs CPU consistency**: Run same input on CPU (ONNX) and GPU (TF). Predictions should match within tolerance (< 0.01 score difference per GO term).

### 9.3 Biological Validation

1. **Benchmark on CAFA test set**: Use the CAFA (Critical Assessment of Functional Annotation) challenge test proteins. Compare Fmax, Smin, and AUPR metrics against published DeepFRI results and other methods.
   - Expected: GCN (with structure) should match or exceed published DeepFRI performance. CNN (sequence-only) will be lower but should still exceed naive baselines.

2. **UHGP validation subset**: Select ~500 UHGP proteins that have experimental GO annotations in UniProt. Run the pipeline and compute:
   - Precision at different score thresholds
   - Recall of known annotations
   - Fraction of predictions supported by Pfam domain evidence

3. **Contact map transfer validation**: For proteins where both the real structure and a homolog's structure are available, compare:
   - GCN predictions using real contact map vs. transferred contact map
   - Expected: predictions should be highly correlated (Pearson r > 0.9) for homologs ≥ 50% identity, moderately correlated (r > 0.7) for 30-50% identity.

### 9.4 Performance Tests

1. **Scaling test**: Run on 1K, 10K, 50K, 100K, 200K proteins. Verify that runtime scales linearly (±10%) and memory stays bounded.
2. **Memory profiling**: Monitor peak RSS during 200K protein run. Must stay below 16GB for the CPU path, 32GB for GPU path.
3. **Checkpoint/resume test**: Kill process at random point, resume, verify identical output.

---

## 10. Resource Requirements and Performance Targets

### 10.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|---|---|
| CPU | 4+ cores (Intel i5/M1 equivalent) |
| RAM | 8GB minimum, 16GB recommended |
| Disk | ~2GB for models + software; ~5GB for compact structure DB; ~1GB for 200K results |
| GPU | Not required |
| Python | 3.9+ |
| OS | Linux, macOS, Windows (WSL) |
| Install time | < 5 minutes |
| Runtime (200K proteins, no structure DB) | ~8-12 hours (CNN-only) |
| Runtime (200K proteins, with structure DB) | ~6-10 hours |

### 10.2 Standard Configuration (Bioinformatician's Workstation)

| Resource | Requirement |
|---|---|
| CPU | 16+ cores |
| RAM | 32-64GB |
| Disk | ~50GB for comprehensive structure DB |
| GPU | Optional, 1× NVIDIA with 8GB+ VRAM (RTX 3070/4070 or better) |
| Runtime (200K, CPU only, 16 threads) | ~2-4 hours |
| Runtime (200K, GPU) | ~15-30 minutes |

### 10.3 HPC Configuration

| Resource | Requirement |
|---|---|
| CPU | 64+ cores or multi-node |
| RAM | 64-128GB per node |
| GPU | 1-4× NVIDIA A100/V100 |
| Disk | ~100GB for full ESM Atlas structure DB |
| Runtime (200K, 4× GPU) | ~5-10 minutes |
| Runtime (200K, 64 CPU cores, no GPU) | ~30-60 minutes |

### 10.4 Disk Space Breakdown

| Component | Size |
|---|---|
| `deepfri-scale` package + ONNX models | ~200MB |
| AlphaFold SwissProt structure DB (compact) | ~5GB |
| AlphaFold full structure DB (clustered) | ~50GB |
| ESM Atlas structure DB | ~100GB |
| MMseqs2 index for structure DB | ~2-10GB |
| Output per 200K proteins (all ontologies, TSV) | ~500MB |
| Output per 200K proteins (with saliency, JSON) | ~5GB |

---

## 11. Implementation Sequence

### Phase 1: Core Pipeline (Weeks 1-3)
**Dependencies: None**

1. **Model conversion** (Week 1): Convert all pretrained `.hdf5` models to ONNX format. Validate numerical equivalence. Register custom layers (`MultiGraphConv`, `GraphConv`, `FuncPredictor`, `SumPooling`).
   - Risk: Custom Keras layers may not convert cleanly to ONNX. Mitigation: If conversion fails for a layer type, implement it as a custom ONNX operator or use `tf2onnx` with opset 15+.

2. **Batched predictor** (Week 1-2): Implement `ScalablePredictor` with chunked processing, length-bucketed batching, and streaming output. Test against original `Predictor` for numerical equivalence.

3. **Contact map transfer** (Week 2-3): Implement MMseqs2 search wrapper, alignment-based contact map transfer, and structure database builder.

### Phase 2: CLI and Packaging (Weeks 3-4)
**Dependencies: Phase 1**

4. **CLI implementation** (Week 3): Click-based CLI with `annotate`, `setup-db`, `info` commands. Auto-download logic for models.

5. **Packaging** (Week 3-4): pyproject.toml, pip-installable package, Docker image, CI/CD pipeline.

6. **Output formatters** (Week 4): TSV, GFF3, JSON output. Summary statistics.

### Phase 3: Interpretability (Weeks 4-5)
**Dependencies: Phase 1**

7. **Batched GradCAM** (Week 4): Vectorized saliency computation. Top-N mode for efficiency.

8. **Biological context mapping** (Week 5): Cross-reference salient residues with Pfam domains and UniProt features. Confidence tier assignment.

### Phase 4: Integration and Validation (Weeks 5-6)
**Dependencies: Phases 1-3**

9. **Workflow modules** (Week 5): Nextflow process, Snakemake rule, Docker/Singularity images.

10. **Validation** (Week 5-6): CAFA benchmark, UHGP validation subset, performance/scaling tests.

11. **Documentation** (Week 6): User guide, API reference, tutorial for UHGP annotation.

### Phase 5: Extension Points (Week 7+)
**Dependencies: Phase 4**

12. **PPI plugin interface**: Define `FeatureProvider` ABC, implement for STRING database.
13. **Predicted contact maps**: Integrate ESM-2 contact prediction as fallback for proteins without structural homologs.

---

## 12. Risk Mitigation

| Risk | Impact | Probability | Mitigation |
|---|---|---|---|
| ONNX conversion fails for custom GCN layers | Blocks CPU-optimized path | Medium | Fall back to TFLite; or re-implement layers in pure numpy for ONNX custom ops |
| MMseqs2 finds structures for <50% of UHGP | Reduces GCN accuracy advantage | Low (AlphaFold DB is comprehensive) | Use ESM-2 predicted contacts as intermediate tier; CNN fallback still works |
| Contact map transfer degrades GCN predictions | Reduces accuracy vs. real structures | Medium | Validate transfer quality; set higher identity threshold (40%); flag transferred predictions |
| Memory exceeds 16GB on laptop for 200K proteins | Blocks minimal configuration | Low | Reduce chunk_size; smaller batch sizes; streaming I/O prevents accumulation |
| TensorFlow dependency conflicts | Install fails on user machines | High | ONNX path avoids TF entirely for CPU; separate `[gpu]` extra |
| Saliency computation too slow at scale | Users skip interpretability | Medium | Default to off; top-N mode; optional async computation post-prediction |

---

## 13. Success Criteria

1. **Correctness**: GCN predictions match original DeepFRI within 1e-4 on the same inputs (same contact maps, same model weights).
2. **Scale**: 200K UHGP proteins annotated in <4 hours on a 16-core CPU workstation, <30 minutes with GPU.
3. **Usability**: A microbiome researcher can install and run the tool in under 10 minutes on a fresh machine with `pip install deepfri-scale && deepfri-scale annotate -i my_proteins.fasta -o results/`.
4. **Coverage**: ≥70% of UHGP proteins assigned structural homologs (using AlphaFold DB + ESM Atlas).
5. **Interpretability**: Every prediction includes a confidence tier; `--saliency` mode produces per-residue explanations with domain context for ≥80% of high-confidence predictions.
6. **Integration**: Nextflow and Snakemake modules work out of the box. Docker image available on GHCR.
