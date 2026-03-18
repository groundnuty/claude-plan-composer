# Plan

# DeepFRI Scalability Plan: Metagenomics-Scale Protein Function Annotation

## Executive Summary

This plan describes a production-ready scalability architecture for DeepFRI, transforming a single-protein research tool into a pipeline capable of annotating 200,000 proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog. The design is grounded in the actual DeepFRI source code — the TF 2.x Keras GCN architecture, the one-protein-at-a-time inference loop in `Predictor.py`, the `MultiGraphConv` / `SumPooling` stack, and the existing GradCAM implementation — and extends each component systematically.

The core insight is that DeepFRI already has two working modes: a **GCN mode** (requires contact map + sequence) and a **CNN mode** (sequence only, uses the `predict_from_fasta` path). The scalability plan exploits both, routing proteins through a tiered structure-acquisition pipeline so that the higher-accuracy GCN path is used wherever affordable and the CNN path covers the remainder. Inference is accelerated via ONNX Runtime and optional TensorRT conversion. The system is packaged as a pip-installable CLI tool with Snakemake integration.

---

## 1. Codebase Audit — Current State and Bottlenecks

### 1.1 Architecture Summary

**GCN model** (`deepfrier/DeepFRI.py`):
- Inputs: adjacency matrix `A` (shape `[1, N, N]`) + one-hot sequence `S` (shape `[1, N, 26]`)
- Embedding: 26-dim one-hot → 1024-dim dense layer (`AA_embedding`); optionally adds LSTM language model embeddings
- Graph convolution: 2–3 stacked layers (configurable: `GraphConv`, `MultiGraphConv`, `SAGEConv`, `ChebConv`, `GAT`)
- Aggregation: `SumPooling` over the residue axis — the entire protein collapses to a single vector
- Output head: dense → `FuncPredictor` (softmax over GO-term positive/negative pairs)
- Interpretability: `GradCAM` class hooks into the `GCNN_concatenate` layer

**CNN model** (`deepfrier/DeepCNN.py`): sequence-only fallback; used by `predict_from_fasta`.

**Inference loop** (`deepfrier/Predictor.py`, `predict_from_PDB_dir` / `predict_from_catalogue`):
```python
for i, chain in enumerate(self.test_prot_list):
    A, S, seqres = self._load_cmap(self.chain2path[chain], cmap_thresh=cmap_thresh)
    y = self.model([A, S], training=False).numpy()[:, :, 0].reshape(-1)
```
Each protein is loaded and inferred **independently**, one at a time. No batching, no parallelism, no caching.

### 1.2 Bottlenecks Identified

| Bottleneck | Root cause | Impact at 200K scale |
|---|---|---|
| Serial inference | `for` loop over proteins, one-at-a-time | ~2–10 s/protein on CPU → 5–28 days |
| No structure, no path | GCN requires `.npz` or `.pdb`; absent proteins skip | ~40–60% of UHGP proteins have no available structure |
| N×N memory per protein | Full C_alpha distance matrix allocated per call | 300-residue protein = 90K floats; 200K proteins cannot fit in RAM simultaneously |
| TF 2.3.1 overhead | Old TF version, no XLA/JIT, no batched graph ops | 3–5× slower than ONNX Runtime equivalent |
| No packaging | `setup.py` pins `tensorflow-gpu==2.3.1`; conflicts with modern environments | Blocked for most biologists |
| GradCAM not batched | `compute_GradCAM` iterates per GO term per protein, sequentially | Too slow for 200K; cannot be run on full outputs |

---

## 2. Structure Acquisition Strategy

The GCN mode is significantly more accurate than the CNN mode. The goal is to maximize GCN coverage without de novo structure prediction for every protein.

### 2.1 Four-Tier Structure Pipeline

```
200K UHGP proteins (FASTA)
        │
        ▼
┌─────────────────────────────────────────────────┐
│ TIER 1: AlphaFold DB sequence lookup             │
│ Tool: MMseqs2 against AFDB sequence index        │
│ Threshold: ≥ 50% identity, ≥ 70% coverage        │
│ Expected yield: ~50–70% of UHGP proteins         │
│ Output: AFDB accession → download .cif → .npz   │
└──────────────┬──────────────────────────────────┘
               │ unmatched
               ▼
┌─────────────────────────────────────────────────┐
│ TIER 2: ESM Metagenomic Atlas lookup             │
│ Tool: MMseqs2 against ESM Atlas sequence DB      │
│ 617M metagenomic proteins, many gut-derived      │
│ Threshold: ≥ 40% identity, ≥ 60% coverage        │
│ Output: ESMAtlas accession → download structure  │
└──────────────┬──────────────────────────────────┘
               │ unmatched
               ▼
┌─────────────────────────────────────────────────┐
│ TIER 3: ESMFold on-demand                        │
│ For remaining orphan proteins (est. 10–20%)      │
│ ESMFold: ~1–2 s/protein on GPU, ~30 s on CPU    │
│ 20K–40K proteins: feasible on workstation GPU    │
│ Output: predicted .pdb → .npz                    │
└──────────────┬──────────────────────────────────┘
               │ ESMFold confidence < 0.5 (pLDDT)
               ▼
┌─────────────────────────────────────────────────┐
│ TIER 4: CNN fallback (sequence-only)             │
│ Use existing DeepFRI CNN path                    │
│ Flag predictions as "structure-free" in output   │
│ Expected: < 5% of inputs                         │
└─────────────────────────────────────────────────┘
```

### 2.2 AFDB Coverage for UHGP

The AlphaFold DB (2024) covers >214 million protein sequences, including all UniProt/Swiss-Prot, TrEMBL, and major gut microbiome reference genomes. A fast MMseqs2 pre-search (using `mmseqs easy-search` with `--min-seq-id 0.5 -c 0.7`) typically covers 50–70% of environmental proteins in the UHGP-90 cluster set. The GPU-accelerated MMseqs2 (2025 Nature Methods) runs such a search in minutes on a workstation GPU.

### 2.3 Contact Map Caching

All retrieved or predicted structures are immediately converted to C_alpha distance matrices (`.npz` format matching DeepFRI's existing `_load_cmap` convention):
- Stored as binarized adjacency with `cmap_thresh=10.0` (as per original code)
- Compressed `npz`: ~30–80 KB per protein (300-residue average, sparse binary)
- 200K proteins: **6–16 GB total storage** — manageable on any workstation

An SQLite index maps `protein_id → npz_file_path` for fast lookup. An HDF5 aggregate store is offered as an alternative for HPC contexts.

### 2.4 Structural Homology Transfer via Foldseek

For proteins where sequence identity to known structures is below threshold but a predicted structure exists, **Foldseek** provides structural alignment against the AlphaFold DB. Foldseek is 20,000× faster than traditional structural aligners (Nature Biotechnology 2023), enabling this as a practical step even at metagenomics scale. Foldseek structural matches can also validate ESMFold predictions by confirming known-fold coverage.

---

## 3. Inference Optimization

### 3.1 Model Export: TF → ONNX → Runtime

The trained DeepFRI `.hdf5` models are converted to ONNX using `tf2onnx`:

```bash
python -m tf2onnx.convert \
  --keras deepfri_mf_gcn.hdf5 \
  --custom-ops MultiGraphConv,GraphConv,FuncPredictor,SumPooling \
  --output deepfri_mf_gcn.onnx \
  --opset 17
```

The custom Keras layers (`MultiGraphConv`, `GraphConv`, `SumPooling`, `FuncPredictor`, `ChebConv`, `SAGEConv`, `GAT`) must be registered as custom ONNX ops or, preferably, re-expressed as standard ONNX matmul/reduce primitives. Since these layers are all expressed via standard `tf.keras.backend.dot`, `tf.keras.backend.batch_dot`, and `tf.reduce_sum` operations, they map cleanly to ONNX `MatMul`, `BatchMatMul`, and `ReduceSum`.

**GPU acceleration:** The ONNX model is further compiled via:
```bash
# TensorRT (NVIDIA GPU, FP16)
trtexec --onnx=deepfri_mf_gcn.onnx --saveEngine=deepfri_mf_gcn.trt --fp16
```

**Inference runtime selection** (auto-detected at startup):
- NVIDIA GPU detected → ONNX Runtime with `CUDAExecutionProvider` or TensorRT engine
- Apple Silicon → ONNX Runtime with `CoreMLExecutionProvider`
- CPU only → ONNX Runtime with `CPUExecutionProvider` (still 2–3× faster than raw TF)

### 3.2 Batching Strategy

The core challenge is that GCN inputs are variable-length N×N matrices. The model uses `SumPooling` (residue-level aggregation to protein-level), which allows padding:

**Length-bin batching:**
1. Sort 200K proteins by sequence length
2. Assign to length bins: `[0–100], [101–200], [201–350], [351–500], [501–800], [800+]`
3. Within each bin, pad all inputs to `max_len × max_len`; batch size scales inversely (larger proteins → smaller batch)
4. For the `[800+]` bin (large proteins), use batch size 1 but with XLA/TF JIT or TensorRT dynamic shapes

Recommended batch sizes by hardware:

| Hardware | Small proteins (≤200 aa) | Medium (201–500 aa) | Large (>500 aa) |
|---|---|---|---|
| Laptop CPU (16 GB RAM) | 32 | 8 | 1 |
| Workstation GPU (24 GB) | 256 | 64 | 8 |
| HPC A100 (80 GB) | 512 | 128 | 16 |

### 3.3 Parallel Data Pipeline

The bottleneck shifts from inference to **data loading** after ONNX conversion. The optimized pipeline uses:

```
Worker Pool (N CPU cores)
    │── load_npz → threshold → normalize adjacency → one-hot encode sequence
    │── yield (A_padded, S_padded, protein_id, length)
    │
    ▼
Inference Thread (GPU/CPU)
    │── batch inference via ONNX Runtime
    │
    ▼
Output Writer (async)
    └── write TSV/JSON results
```

Implementation uses `multiprocessing.Pool` for data workers + a queue feeding the inference thread. This mirrors DeepFRI's existing TFRecord pipeline (used in training via `get_batched_dataset`) but adapted for inference.

### 3.4 Chunked Processing for Memory Management

200K proteins cannot be processed in-memory simultaneously. The pipeline chunks inputs into groups of **10,000 proteins** per job, each writing intermediate results. A final merge step consolidates outputs. This enables:
- Checkpointing: restart from last completed chunk on failure
- Parallelism: multiple chunk jobs running in parallel on HPC
- Memory bound: peak RAM ≤ 8 GB per chunk worker

---

## 4. CLI and Packaging Design

### 4.1 Package Structure

```
deepfri-scale/
├── pyproject.toml          # PEP 517/518, replaces setup.py
├── src/
│   └── deepfri_scale/
│       ├── __init__.py
│       ├── cli.py          # Click-based CLI entry points
│       ├── predictor.py    # Refactored ONNX-based Predictor class
│       ├── structure/
│       │   ├── acquire.py  # Tier 1–4 structure pipeline
│       │   ├── cmap.py     # Contact map generation/caching
│       │   └── esmfold.py  # ESMFold wrapper
│       ├── inference/
│       │   ├── batch.py    # Batching and length-bin logic
│       │   ├── runtime.py  # ONNX/TRT runtime selection
│       │   └── worker.py   # Data loading workers
│       ├── interpret/
│       │   ├── gradcam.py  # GradCAM adapted for batched inference
│       │   ├── report.py   # HTML report generator
│       │   └── export.py   # GFF3/BED export
│       └── workflow/
│           ├── snakemake/  # Snakemake rules and config
│           └── nextflow/   # Nextflow modules
├── models/                 # Downloaded models cached here
├── tests/
│   ├── unit/
│   ├── integration/
│   └── benchmarks/
└── containers/
    ├── Dockerfile
    └── Singularity.def
```

### 4.2 Installation

```bash
# Minimal (CPU, no GPU dependencies)
pip install deepfri-scale

# With GPU support
pip install "deepfri-scale[gpu]"

# With ESMFold (requires ~15 GB model download)
pip install "deepfri-scale[esmfold]"

# Complete (all features)
pip install "deepfri-scale[all]"

# Conda (recommended for HPC)
conda install -c bioconda -c conda-forge deepfri-scale
```

Dependencies are declared in `pyproject.toml` with optional extras:
- Core: `numpy`, `onnxruntime`, `biopython`, `click`, `tqdm`, `rich`, `mmseqs` (via conda)
- GPU extra: `onnxruntime-gpu`, `tensorrt`
- ESMFold extra: `fair-esm[esmfold]`, `torch`
- Viz extra: `matplotlib`, `seaborn`, `plotly`

Model weights are downloaded automatically on first run via `pooch`:
```
deepfri-scale models download --all
```

### 4.3 CLI Design

The CLI follows the EggNOG-mapper philosophy: a single entry point with intuitive subcommands.

```bash
# Core annotation command
deepfri-scale annotate \
  --input proteins.fasta \
  --output results/ \
  --ontology mf bp cc ec \
  --threads 16 \
  --mode auto              # auto | gcn | cnn

# With structure acquisition
deepfri-scale annotate \
  --input proteins.fasta \
  --output results/ \
  --ontology mf bp cc ec \
  --acquire-structures \   # triggers Tier 1–4 pipeline
  --afdb-index /data/afdb_seqdb \
  --esmatlas-index /data/esmatlas_seqdb \
  --threads 32

# With interpretability maps (subset of top predictions)
deepfri-scale annotate \
  --input proteins.fasta \
  --output results/ \
  --saliency \
  --saliency-top 5         # compute GradCAM for top 5 GO terms per protein

# Structure acquisition only (pre-computation step)
deepfri-scale acquire-structures \
  --input proteins.fasta \
  --output structures/ \
  --afdb-index /data/afdb_seqdb \
  --threads 16

# Model management
deepfri-scale models download [--model-dir /path/to/models]
deepfri-scale models list
deepfri-scale models convert-onnx   # convert HDF5 → ONNX

# Visualization
deepfri-scale viz saliency \
  --saliency-json results/saliency.json \
  --output figures/ \
  --format html             # html | png | pymol
```

### 4.4 Output Formats

The standard output is a TSV file compatible with downstream tools:

```tsv
# deepfri-scale v1.0 | mode: gcn | ontology: mf
# protein_id  go_term   score  go_name                      source_mode  has_structure  structure_source
UHGP_00001    GO:0016787  0.94  hydrolase activity           gcn          true           afdb
UHGP_00001    GO:0003824  0.87  catalytic activity           gcn          true           afdb
UHGP_00042    GO:0005488  0.71  binding                      cnn          false          none
```

Additional formats:
- **GFF3**: saliency maps as feature annotations on protein sequences
- **BED**: salient residue windows
- **JSON**: full prediction scores (original DeepFRI format, for compatibility)
- **HTML report**: interactive per-protein summary with embedded saliency heatmaps

---

## 5. Interpretability: Making GCN Predictions Biologically Meaningful

### 5.1 GradCAM Already Exists — Expose It Properly

DeepFRI's `GradCAM` class (`deepfrier/Predictor.py:15–46`) uses gradient-weighted class activation maps to score per-residue importance for each GO prediction. The `heatmap()` method returns a normalized vector over residues. The `viz_gradCAM.py` script already generates PyMOL visualization scripts. The problem is that this is buried in optional code and produces JSON blobs that biologists cannot interpret directly.

### 5.2 Residue-Level Saliency → Biological Features

The saliency pipeline is extended into a full interpretability layer:

**Step 1 — Compute GradCAM** (residue importance scores, existing code):
```
protein → GradCAM → [0.0–1.0 per residue per GO term]
```

**Step 2 — Map to Protein Features**:
- **Active site residues**: cross-reference with UniProt/PDB SITE records; flag salient residues overlapping annotated catalytic residues
- **Secondary structure**: run DSSP (via BioPython) on retrieved/predicted structures; label salient residues by SS element (helix/sheet/loop)
- **Domain boundaries**: run HMMER3 with Pfam HMMs on the sequence; annotate which salient residues fall within which domain
- **Conservation**: compute per-residue conservation from MMseqs2 MSA against UniRef50; salient + conserved residues are high-confidence functional sites

**Step 3 — Human-Readable Output**:

```
Protein: UHGP_00001
Predicted function: GO:0016787 (hydrolase activity) | Score: 0.94

Top salient residues:
  Res 147 (SER): saliency=0.91 | Secondary structure: loop | Pfam domain: PF00561 (alpha/beta hydrolase)
  Res 201 (HIS): saliency=0.87 | Secondary structure: helix | UniProt active site hit
  Res 225 (ASP): saliency=0.79 | Secondary structure: loop | Catalytic triad (predicted)

Verification: Salient residues (147, 201, 225) match canonical Ser-His-Asp catalytic triad
              Pfam domain PF00561 annotation consistent with hydrolase activity
```

**Step 4 — HTML Report**:
For each protein, an interactive HTML card shows:
- Saliency heatmap over sequence (replaces static PNG from `viz_gradCAM.py`)
- 3D structure viewer (NGL.js embedded, colors residues by saliency)
- GO term hierarchy showing predicted terms in context of ontology DAG
- Evidence table linking salient residues to database annotations
- Confidence rating: `HIGH` (GCN + domain match + active site overlap), `MEDIUM` (GCN + domain), `LOW` (CNN only)

### 5.3 Calibration and Confidence Scores

The existing `thresh = 0.1 * np.ones(len(self.goterms))` threshold is ontology-wide and not calibrated per GO term. The plan replaces it with:
- **Per-term precision-recall calibrated thresholds** derived from the CAFA validation set
- **Ontology-aware filtering**: propagate positive predictions up the GO DAG (standard GO annotation practice)
- **Confidence tiers** in output: high (>0.7), medium (0.3–0.7), low (0.1–0.3)

---

## 6. Workflow Integration

### 6.1 Snakemake Module

A Snakemake module provides a drop-in annotation step that plugs into existing metagenomics workflows after gene prediction (Prodigal/Prokka) and before downstream analysis:

```python
# Snakefile snippet
module deepfri_scale:
    snakefile: "https://github.com/[org]/deepfri-scale/raw/main/workflow/Snakefile"
    config: config

use rule * from deepfri_scale

rule annotate_catalog:
    input:
        fasta="results/proteins.faa",
        structures="results/structures/"    # optional
    output:
        annotations="results/deepfri_annotations.tsv",
        saliency="results/deepfri_saliency.json"
    params:
        ontology=["mf", "bp", "cc", "ec"],
        threads=config.get("threads", 8)
    wrapper:
        "deepfri-scale/annotate"
```

### 6.2 EggNOG-mapper Complementarity

EggNOG-mapper v2 provides orthology-based GO annotation via DIAMOND/MMseqs2 search. DeepFRI-scale provides **structure-informed, ML-based** GO annotation. These are complementary:

| | EggNOG-mapper | DeepFRI-scale |
|---|---|---|
| Basis | Orthology transfer | Structure-informed GCN |
| Speed | Very fast (hours for 200K) | Moderate (hours–days) |
| Coverage | Good for known orthologs | Good for novel/divergent proteins |
| GO precision | High (conserved function) | High (structure-informed) |
| Interpretability | Ortholog evidence | Residue-level saliency |

The merged output table combines both, with a `source` column and an `evidence_code` (IEA for EggNOG, ISM for DeepFRI). High-confidence predictions are those where both tools agree.

```bash
# Merge script included in deepfri-scale
deepfri-scale merge-annotations \
  --deepfri results/deepfri_annotations.tsv \
  --eggnog results/eggnog.emapper.annotations \
  --output results/combined_annotations.tsv
```

### 6.3 HUMAnN Compatibility

HUMAnN3 uses UniRef90 gene families. The merged annotation output can be converted to HUMAnN-compatible pathway abundance tables:
- Map DeepFRI GO terms → MetaCyc pathways via the GO-MetaCyc mapping file
- Produce per-sample pathway abundance profiles consistent with HUMAnN output format

### 6.4 Standard Input/Output Expectations

Designed to be a drop-in step alongside:
- **Input**: protein FASTA from Prodigal, Prokka, or any gene caller
- **Compatible with**: CWL tool description, Nextflow DSL2 module
- **No external services required**: all computation is local (models cached locally)

---

## 7. Modular Architecture for Future Extension

### 7.1 Plugin Architecture

The system uses an abstract `Predictor` base class with backends as plugins:

```python
class PredictorBackend(ABC):
    @abstractmethod
    def predict_batch(self, inputs: List[ProteinInput]) -> List[PredictionResult]:
        ...

class GCNPredictor(PredictorBackend):       # current DeepFRI GCN
class CNNPredictor(PredictorBackend):       # current DeepFRI CNN
class ESMPredictor(PredictorBackend):       # ESM2 embedding-based (future)
class SaProtPredictor(PredictorBackend):    # SaProt structure-aware LM (future)
```

This allows swapping or ensembling backends without changing the pipeline.

### 7.2 Extension to Protein-Protein Interaction (PPI) Features

The GCN architecture is a natural fit for PPI extension. The `MultiGraphConv` layer operates on arbitrary adjacency matrices. Extension path:

1. **Single-protein graph** (current): nodes = residues, edges = C_alpha contacts within 10Å
2. **Interface graph** (Phase 2): nodes = residues from both chains, edges = intra-chain contacts + inter-chain contacts from Foldseek-Multimer or AF-Multimer predictions
3. **Protein interaction graph** (Phase 3): nodes = proteins, edges = experimental/predicted PPIs; GCN predicts complex-level function

The `SumPooling` layer (which aggregates residue → protein level) can be extended to a two-level pooling:
- Level 1: residue → chain (existing)
- Level 2: chain → complex (new)

This is fully compatible with the existing model architecture since `SumPooling` is a general graph pooling layer.

---

## 8. Testing and Validation

### 8.1 Unit Tests

| Test | What it checks |
|---|---|
| `test_cmap_loading` | `.npz` / `.pdb` / `.pdb.gz` loading, C_alpha extraction, threshold |
| `test_seq2onehot` | All 26 amino acid characters, unknown characters, edge cases |
| `test_model_loading` | ONNX model loads, custom ops registered |
| `test_batch_padding` | Length-bin assignment, padding correctness |
| `test_gradcam_shape` | GradCAM output length matches sequence length |
| `test_structure_tier` | Each tier (AFDB/ESMAtlas/ESMFold/CNN) returns expected format |

### 8.2 Integration Tests

- **Regression test**: run on 4 example proteins (existing `examples/`) and compare against original DeepFRI predictions; predictions must match within ±0.01
- **Batch vs single**: batch inference output must match single-protein inference output (critical: confirm padding does not introduce errors)
- **End-to-end**: `deepfri-scale annotate --input examples/pdb_chains.fasta --output /tmp/test/` completes in < 60 seconds on a laptop

### 8.3 Biological Validation

**CAFA benchmark**: evaluate on CAFA5 protein function prediction dataset (public, standard). Measure Fmax (F-measure maximized over thresholds) per ontology. Target: match or exceed original DeepFRI reported performance (MF Fmax ~0.56, BP Fmax ~0.44).

**UHGP validation subset**: manually curated set of 500 UHGP proteins with experimentally validated functions (from UniProt/literature). Measure precision at top-1 and top-5 GO term predictions.

**Cross-tool comparison**: on the 500-protein validation set, compare:
- DeepFRI-scale GCN
- DeepFRI-scale CNN fallback
- EggNOG-mapper
- Combined (majority vote)

**Saliency validation**: for 50 proteins with known active sites (from PDB SITE records), verify that GradCAM top-10% salient residues overlap known active site residues (area under precision-recall curve).

### 8.4 Performance Benchmarks

```bash
# Benchmark script included
deepfri-scale benchmark \
  --input examples/pdb_chains.fasta \
  --n-proteins 1000 \
  --report benchmark_report.html
```

Tracks: proteins/second, peak RAM, disk I/O, GPU utilization.

---

## 9. Resource Requirements and Performance Targets

### 9.1 Hardware Configurations

#### Minimal: Biologist's Laptop (no GPU)
- **CPU**: 8 cores, x86-64 or Apple Silicon
- **RAM**: 16 GB
- **Storage**: 50 GB free (models ~5 GB, contact maps ~15 GB, results ~5 GB)
- **Mode**: CNN (sequence-only) for full 200K; GCN for pre-acquired structures

**Performance (CNN mode, ONNX Runtime CPU)**:
- ~0.05–0.1 s/protein on modern laptop CPU with ONNX
- 200K proteins ≈ 3–6 hours (parallelized over 8 cores)
- GCN mode on CPU: ~0.5–1 s/protein with ONNX → 28–56 hours for 200K (feasible for subsets)

**Recommended workflow on laptop**:
1. Run structure acquisition overnight (AFDB lookup via MMseqs2 against pre-built index)
2. Run CNN annotation for full catalog (~3–6 hours)
3. Run GCN annotation for the ~60% with retrieved structures (~16–24 hours)

#### Full: Bioinformatician Workstation or HPC Node (GPU)
- **GPU**: NVIDIA RTX 4090 or A100 (24–80 GB VRAM)
- **CPU**: 32 cores
- **RAM**: 128 GB
- **Storage**: 500 GB NVMe SSD

**Performance (GCN mode, TensorRT FP16, batch=64)**:
- ~20–50 ms/protein in batched mode
- 200K proteins ≈ **1–3 hours** (GCN + GradCAM for top predictions)
- Structure acquisition: ~30 minutes (MMseqs2 GPU-accelerated against AFDB)
- ESMFold for orphan proteins (~20K): ~6 hours on single GPU

**Full 200K UHGP annotation timeline (GPU workstation)**:

| Step | Time | Notes |
|---|---|---|
| MMseqs2 AFDB search | 30 min | GPU-accelerated |
| Structure download + convert | 2 hours | ~130K proteins, parallel |
| ESMFold orphan structures | 6 hours | ~20K proteins |
| GCN inference (all tiers) | 2 hours | TensorRT FP16, batched |
| CNN fallback | 15 min | ~10K proteins |
| GradCAM for top predictions | 1 hour | Top 3 GO terms per protein |
| Output merge + report | 30 min | |
| **Total** | **~12 hours** | |

#### HPC Cluster
- Embarrassingly parallel over chunks: 20 jobs × 10K proteins each
- All chunk jobs run in parallel → **wall time < 2 hours for full 200K**
- Snakemake handles job scheduling and dependency management
- Resource spec per job: 4 GPUs, 32 CPUs, 256 GB RAM, 4-hour time limit

### 9.2 Storage Budget Summary

| Data type | Size estimate | Notes |
|---|---|---|
| ONNX models (4 ontologies × 2 modes) | ~2 GB | One-time download |
| Contact maps (200K proteins, npz) | 6–16 GB | Cached after acquisition |
| Raw predictions (TSV) | ~500 MB | All 200K proteins, all GO terms |
| Saliency maps (JSON) | ~20 GB | If computed for all; ~2 GB for top-5 per protein |
| HTML reports | ~1 GB | Compressed |
| **Total** | **~30–40 GB** | Manageable on any workstation |

---

## 10. Implementation Roadmap

### Phase 1 — Core Infrastructure (Weeks 1–4)
- [ ] Convert ONNX models; validate predictions match original DeepFRI on reference set
- [ ] Implement length-bin batching in inference engine
- [ ] Add `multiprocessing`-based data loading pipeline
- [ ] Refactor `Predictor` class to ONNX Runtime backend
- [ ] Write unit tests and regression tests
- [ ] Benchmark: confirm 10× speedup on CPU, 50× on GPU vs original

### Phase 2 — Structure Acquisition (Weeks 5–8)
- [ ] Implement Tier 1 (AFDB MMseqs2 lookup) with local index support
- [ ] Implement Tier 2 (ESM Atlas lookup)
- [ ] Implement Tier 3 (ESMFold wrapper with pLDDT filtering)
- [ ] Implement contact map caching (SQLite index + npz store)
- [ ] Integration test: end-to-end with 10K UHGP proteins

### Phase 3 — CLI and Packaging (Weeks 9–11)
- [ ] `pyproject.toml` with extras; resolve dependency conflicts with modern environments
- [ ] Click-based CLI with all subcommands
- [ ] Auto-model-download via `pooch`
- [ ] Docker and Singularity containers
- [ ] Conda recipe submitted to bioconda

### Phase 4 — Interpretability Layer (Weeks 12–14)
- [ ] Batch GradCAM (compute for top-K predictions only; avoid GradCAM for all 5000+ GO terms)
- [ ] DSSP + Pfam domain mapping
- [ ] HTML report generator (Jinja2 templates + NGL.js)
- [ ] GFF3/BED export

### Phase 5 — Workflow Integration and Validation (Weeks 15–18)
- [ ] Snakemake module + Nextflow DSL2 module
- [ ] EggNOG-mapper merge script
- [ ] CAFA5 benchmark evaluation
- [ ] UHGP 500-protein validation
- [ ] Documentation: user guide, developer guide, API reference

---

## 11. Key Design Decisions and Trade-offs

### 11.1 Why ONNX Runtime over Rewriting in PyTorch

Rewriting the model in PyTorch would enable cleaner batching with `torch.nn.utils.rnn.pad_sequence` and native GNN libraries (PyTorch Geometric). However:
- It would invalidate the trained weights and require retraining or careful weight transfer
- The existing Keras custom layers (`MultiGraphConv`, `ChebConv`, etc.) have published hyperparameters tied to the original model
- ONNX conversion preserves the exact trained model; biological equivalence is guaranteed

PyTorch rewrite is flagged as a Phase 2 extension if retraining with ESM2 embeddings is desired (for improved accuracy on novel microbial proteins).

### 11.2 Why Not Run AlphaFold2 De Novo

AlphaFold2 requires ~10 minutes per protein on GPU and generates MSAs requiring ~15 GB of sequence databases. For 200K proteins this is ~33,000 GPU-hours — clearly infeasible. ESMFold at ~1–2 s/protein is 300–600× faster and achieves >85% of AlphaFold2 accuracy for single-domain proteins, which are the majority in gut metagenomes.

### 11.3 Why Keep the CNN Fallback

The CNN path (`predict_from_fasta`) is already implemented and validated. For proteins where even ESMFold produces low-confidence predictions (pLDDT < 50), the structural information is unreliable and can degrade GCN performance. The CNN path is honest: it is clearly labeled in output as `structure_source: none`, giving downstream users appropriate uncertainty information.

### 11.4 Interpretability Scope

Computing GradCAM for every GO term for every protein (as the original code does in `compute_GradCAM`) is computationally prohibitive at 200K scale — a single protein with 50 predicted GO terms requires 50 backward passes. The plan computes GradCAM for the **top-5 GO terms per protein by score**, which covers the biologically most actionable predictions. Full saliency computation is available as an optional `--saliency-all` flag for targeted follow-up on a small number of proteins of interest.

---

## References and Tools

- DeepFRI original: Gligorijevic et al., Nature Communications 2021
- AlphaFold DB 2024: Varadi et al., Nucleic Acids Research 2024
- ESMFold / ESM Metagenomic Atlas: Lin et al., Science 2023
- Foldseek: van Kempen et al., Nature Biotechnology 2023
- MMseqs2 GPU: Steinegger et al., Nature Methods 2025
- EggNOG-mapper v2: Cantalapiedra et al., Mol. Biol. Evol. 2021
- SaProt: Su et al., ICLR 2024
- ONNX Runtime: https://onnxruntime.ai/
- NVIDIA TensorRT: https://developer.nvidia.com/tensorrt
- UHGP catalog: Almeida et al., Nature Biotechnology 2021
