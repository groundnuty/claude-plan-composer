# Plan

## DeepFRI Metagenomics Scalability Plan: Performance & Capacity Engineering

**Perspective**: Time behavior, resource utilization, capacity under expected and peak loads
**Target**: Annotate 200,000 UHGP proteins end-to-end
**Date**: 2026-03-18

---

## Table of Contents

1. [Baseline Performance Analysis of the Existing Codebase](#1-baseline-performance-analysis)
2. [Architecture for Proteins Without 3D Structures](#2-architecture-for-proteins-without-3d-structures)
3. [Structure Strategies for Novel Microbial Targets](#3-structure-strategies-for-novel-microbial-targets)
4. [Inference Optimization](#4-inference-optimization)
5. [CLI and Packaging Design](#5-cli-and-packaging-design)
6. [Interpretability: Making Predictions Biologically Meaningful](#6-interpretability)
7. [Workflow Integration](#7-workflow-integration)
8. [Modularity for Future PPI Extension](#8-modularity-for-future-ppi-extension)
9. [Testing and Validation](#9-testing-and-validation)
10. [Resource Requirements and Performance Targets](#10-resource-requirements-and-performance-targets)
11. [Identified Bottlenecks and Scalability Ceilings](#11-bottlenecks-and-scalability-ceilings)

---

## 1. Baseline Performance Analysis

### 1.1 Current Architecture Bottlenecks (from code inspection)

#### Inference Loop — No Batching
The critical performance issue is in `Predictor.predict_from_PDB_dir()` and `predict_from_catalogue()`:

```python
for i, chain in enumerate(self.test_prot_list):
    A, S, seqres = self._load_cmap(self.chain2path[chain], cmap_thresh=cmap_thresh)
    y = self.model([A, S], training=False).numpy()[:, :, 0].reshape(-1)
```

Each protein triggers a separate TensorFlow graph execution with `batch_size=1`. The overhead of:
- Python → TF kernel dispatch per protein
- No GPU streaming between proteins
- `.numpy()` forces synchronization after every forward pass

These overheads dominate at scale.

#### Contact Map Computation — O(n²) Nested Loop
In `utils.py:load_predicted_PDB()`:
```python
for x in range(len(residues)):
    for y in range(len(residues)):
        one = residues[x]["CA"].get_coord()
        two = residues[y]["CA"].get_coord()
        distances[x, y] = np.linalg.norm(one-two)
```

A 500-residue protein requires 250,000 distance computations. This pure Python loop is 100-1000× slower than a vectorized numpy equivalent. For a 1000-residue protein: 1,000,000 iterations ≈ 10-30 seconds on a modern CPU.

#### Variable-Length Graph Problem
The GCN operates on variable-length sequences (the model uses `shape=(None, None)` for contact maps). Without true batching, each protein runs independently. The padded_batch approach used during training (with fixed `pad_len=1200`) is not used during inference at all.

#### GradCAM — Expensive at Scale
`compute_GradCAM()` iterates over every predicted GO term × every predicted protein, computing full backpropagation gradients. For 200K proteins with an average of 5 predicted GO terms each: 1,000,000 gradient computations, each taking ~2-5× inference time.

#### Output Format — JSON at Scale
`save_GradCAM()` writes all saliency data to a single JSON file. For 200K proteins with saliency maps, this file would reach 50-200GB — unworkable for loading or downstream processing.

### 1.2 Measured Complexity Estimates

| Operation | Per-Protein Cost | 200K Proteins (1 thread) |
|---|---|---|
| PDB parsing + distance matrix (Python loop, n=300) | ~2-5s | 111-278 hours |
| PDB parsing (vectorized numpy) | ~50-100ms | 3-6 hours |
| DeepFRI GCN inference, CPU, batch=1, n=300 | ~200-500ms | 11-28 hours |
| DeepFRI GCN inference, GPU, batch=32, n=300 (projected) | ~10-30ms | 0.6-1.7 hours |
| DeepFRI CNN inference (no structure), CPU, batch=1 | ~50-150ms | 3-8 hours |
| DeepFRI CNN inference, CPU, batch=64 (projected) | ~5-15ms | 0.3-0.8 hours |
| GradCAM, 5 GO terms/protein, CPU | ~500ms-2s | 28-111 hours |

**Conclusion**: The unmodified tool cannot annotate 200K proteins in a useful timeframe. Vectorizing contact map computation, implementing true batch inference, and parallelizing across cores/GPUs are all required.

### 1.3 Memory Footprint Analysis

| Component | Per-Protein (n=300) | Per-Protein (n=1200, padded) |
|---|---|---|
| Contact map float32 | 300×300×4 = 360KB | 1200×1200×4 = 5.76MB |
| One-hot sequence | 300×26×4 = 30KB | 1200×26×4 = 125KB |
| GCN activation (gc_dims=[64,128]) | ~192KB | ~3MB |
| Full distance matrix float64 | 720KB | 11.5MB |

For batch_size=32 at pad_len=1200: ~192MB contact maps + ~4MB sequences = ~200MB per batch. This is feasible on any modern hardware. However, loading all 200K contact maps simultaneously would require ~72GB RAM — requiring streaming/chunked loading.

### 1.4 Storage Requirements

| Data type | Per protein (compressed NPZ) | 200K proteins |
|---|---|---|
| Sparse contact map (thresholded) | ~20-80KB | 4-16GB |
| Full distance matrix NPZ | ~100-500KB | 20-100GB |
| AlphaFold predicted PDB | ~150-400KB | 30-80GB |
| Prediction output CSV | ~500 bytes | ~100MB |
| Saliency maps per GO term | ~3-10KB | ~1-3TB (impractical) |

**Key constraint**: Saliency map storage at full scale is not viable without aggressive compression or on-demand computation.

---

## 2. Architecture for Proteins Without 3D Structures

### 2.1 Tiered Structure Strategy

The fundamental challenge: the UHGP-100 catalog contains ~232M protein sequences (UHGP-50: ~87M; UHGP-90: ~18M). For our 200K target subset, structure availability follows a Pareto distribution:

```
Tier 0 (~15-25%):  Direct AlphaFold Database hit (high confidence, pLDDT > 70)
Tier 1 (~20-30%):  Homolog in AlphaFold DB via sequence search (MMseqs2)
Tier 2 (~15-20%):  ESMFold prediction (fast, no MSA required)
Tier 3 (~25-35%):  Sequence-only CNN path (NoGraphConv, no structure)
```

This tiered decision tree must be applied at preprocessing time and communicated clearly to users in output metadata.

### 2.2 Tier Decision Logic

```
for each protein in UHGP subset:
    1. MMseqs2 search against UniProt+AlphaFold DB (e-value < 1e-3, seq id >= 30%)
       → If hit found with pLDDT > 70: use structure (Tier 0/1)
    2. If no hit: run ESMFold (via API or local install)
       → Accept if pTM > 0.5 (reasonable global fold confidence)
       → Use structure (Tier 2)
    3. If ESMFold fails or is disabled (--no-esmfold flag):
       → Use sequence-only CNN path (Tier 3)
       → Flag in output with lower confidence metadata
```

The `gcn=True/False` flag is already supported in DeepFRI's `Predictor` class. This tiered approach maps directly onto the existing `params['gcn']` JSON configuration switch.

### 2.3 Confidence Scoring by Tier

Output TSV must include a `structure_source` column and adjust confidence interpretation:

| Tier | structure_source | Recommended confidence modifier |
|---|---|---|
| 0 | `alphafold_db` | None (use raw score) |
| 1 | `homolog_alphafold` | Penalize by sequence identity: score × (seq_id / 100)^0.5 |
| 2 | `esmfold` | Flag with pTM value; penalize if pTM < 0.7 |
| 3 | `sequence_only` | Label all predictions as "low-confidence structural context" |

This is critical for biologist trust: the tool must never present a structure-derived prediction without indicating whether the structure is real, predicted, or absent.

### 2.4 AlphaFold Database Coverage for Gut Microbiome

As of 2025, the AlphaFold DB v4 covers ~214M proteins including major gut microbiome organisms (reference proteomes of Bacteroidetes, Firmicutes, Proteobacteria). However:

- UHGP proteins are partially novel gut metagenome sequences — many lack UniProt IDs
- Estimated ~40-60% direct coverage for well-studied species, but as low as 5-10% for novel MAG-derived sequences

The MMseqs2 homology search (Tier 1) dramatically extends effective coverage. Using a 30% identity threshold recovers the contact map geometry at sufficient accuracy for DeepFRI GCN prediction (original paper demonstrated robustness to structure quality).

---

## 3. Structure Strategies for Novel Microbial Targets

### 3.1 ESMFold Integration (Preferred for Scale)

ESMFold (Lin et al., 2023, Science) predicts structure from single sequence in ~1-5 seconds per protein on GPU with no MSA requirement. This is the correct tool for microbial metagenomics at scale.

**Performance profile**:
- ESMFold on A100 GPU: ~1-3s per protein (300-500 aa)
- 200K proteins: ~55-170 GPU-hours on a single A100
- Available via: `esm` Python package or Meta's hosted API (rate-limited)

**Integration approach**:
```
deepfri annotate --input uhgp_200k.fasta \
    --structure-backend esmfold-local \
    --esmfold-batch-size 16 \
    --alphafold-db /path/to/alphafold_db \
    --output results/
```

The structure prediction step should be **separated from the DeepFRI inference step** in the pipeline. This allows:
1. Checkpointing (resume after crash)
2. Caching computed structures
3. Independent scaling of compute resources per stage

### 3.2 MMseqs2 Contact Map Transfer

For proteins with homologs in PDB or AlphaFold DB, transferring the contact map is more efficient than de novo structure prediction:

```
Step 1: MMseqs2 search → identify homolog with known structure
Step 2: Parse aligned region, extract C-alpha distances for aligned positions
Step 3: Construct transferred contact map with gaps handled by interpolation
Step 4: Run DeepFRI GCN on transferred contact map
```

This is ~100× faster than ESMFold (seconds vs. milliseconds per protein) and should be the first-pass approach.

**Vectorized contact map extraction** replacing the O(n²) Python loop:

```python
# Vectorized replacement for load_predicted_PDB
coords = np.array([r["CA"].get_coord() for r in residues])  # (n, 3)
diff = coords[:, np.newaxis, :] - coords[np.newaxis, :, :]  # (n, n, 3)
distances = np.sqrt((diff**2).sum(axis=-1))  # (n, n)
```

This reduces contact map computation from ~5 seconds (Python loop, n=300) to ~1ms.

### 3.3 Structural Caching Strategy

Contact maps (not full PDB files) are the currency of DeepFRI. A lean caching strategy:

```
Structure cache:
├── alphafold/          # Fetched from AFDB on-demand, cached as NPZ
│   └── {uniprot_id}.npz
├── esmfold/            # Locally computed, cached as NPZ
│   └── {protein_hash}.npz
├── homolog/            # Transferred from homolog, cached
│   └── {protein_id}_via_{homolog_id}.npz
└── cache_manifest.sqlite  # Protein ID → NPZ path, source tier, pLDDT/pTM
```

NPZ files store **only the sparse binary contact map and sequence** (not full distance matrix):
- Binary contact adjacency (bool): n×n×1 bit = 300×300 / 8 = ~11KB
- Compressed NPZ with `np.savez_compressed`: typically 5-30KB per protein
- 200K proteins: **1-6GB total storage** — easily manageable

SQLite manifest enables fast lookup and prevents re-computation on reruns.

---

## 4. Inference Optimization

### 4.1 True Batch Inference for GCN

The critical optimization: process proteins in padded batches rather than one at a time.

**Batching strategy**: Group proteins by length bucket (prevents extreme padding waste):

```
Bucket 0: length  50-200  → pad to 200  → batch_size 128
Bucket 1: length 201-400  → pad to 400  → batch_size 64
Bucket 2: length 401-700  → pad to 700  → batch_size 32
Bucket 3: length 701-1200 → pad to 1200 → batch_size 16
Bucket 4: length > 1200   → pad to 2000 → batch_size 4
```

This matches DeepFRI's training batch approach (`padded_batch` in `get_batched_dataset`). The `batch_size=1` current default should become `batch_size=32` minimum.

**GPU memory budget for batch inference** (per bucket):
- Bucket 1 (400, batch=64): contact maps = 64×400×400×4 = ~400MB; sequence = 64×400×26×4 = ~27MB → fits on 8GB GPU
- Bucket 3 (1200, batch=16): contact maps = 16×1200×1200×4 = ~110MB → fits on 4GB GPU

### 4.2 Model Format Migration: TensorFlow → ONNX

The current `.hdf5` model format with custom TF layers has overhead:
- Custom layer deserialization on every load: ~2-5 seconds startup
- TF eager execution overhead in Python
- No cross-platform optimized runtime

**Migration path**:

```python
# Convert once:
import tf2onnx
model_proto, _ = tf2onnx.convert.from_keras(model,
    input_signature=[...],
    output_path='deepfri_gcn_mf.onnx')
```

ONNX Runtime (ORT) with CPU execution provider provides:
- 1.5-3× speedup on CPU vs TF eager for inference
- No TensorFlow dependency for end-users
- Optimized kernels for matrix multiplications

**For GPU inference**: ONNX + TensorRT provides additional 2-4× speedup via operator fusion and FP16 quantization.

### 4.3 Model Quantization

FP16 quantization for inference (not training):
- Contact map: binary, no quantization needed
- Sequence features: one-hot encoding already ~1 bit effective → FP16 sufficient
- Model weights: FP32 → FP16: ~2× memory reduction, ~1.5× inference speedup
- GCN layer matrix ops: BLAS routines benefit from FP16 with Tensor Cores

INT8 quantization is risky for GCN (potentially degrades accuracy for low-probability GO terms near threshold 0.1). FP16 is the safe default.

### 4.4 CPU Parallelism Strategy (Laptop Mode)

For CPU-only execution, `multiprocessing.Pool` with chunked batches:

```python
# Parallel inference: each worker loads model once, processes a chunk
from multiprocessing import Pool
n_workers = min(cpu_count(), 8)  # cap at 8 to avoid memory pressure
chunk_size = total_proteins // n_workers
```

**Memory constraint**: Each worker loads the TF/ONNX model (~200MB). 8 workers = ~1.6GB RAM for models alone. On a laptop with 8-16GB RAM, limit to 4 workers.

**Throughput estimate (CPU, 4 cores, batch=32, bucket-sorted)**:
- CNN mode (sequence-only): 2,000-4,000 proteins/hour
- GCN mode (with cached contact maps): 800-1,500 proteins/hour
- 200K proteins CNN mode: 50-100 hours (2-4 days, suitable for background job)
- 200K proteins GCN mode: 130-250 hours (5-10 days, needs HPC)

### 4.5 Incremental Processing and Checkpointing

For a job processing 200K proteins that may be interrupted:

```
checkpoints/
├── completed.tsv       # Protein IDs already processed
├── batch_000001.npz    # Intermediate results per batch
└── batch_000001.tsv    # GO term predictions for batch
```

On restart: skip proteins in `completed.tsv`, merge batch outputs at end. This is critical for laptop users who may close their machine mid-run.

### 4.6 Streaming Output

Replace JSON output (single large file) with streaming TSV/Parquet:

```python
# Instead of:
json.dump(out_data, fw, indent=1)  # 200K proteins → multi-GB JSON

# Use:
import pyarrow.parquet as pq
# Write per-batch, append to Parquet file
```

Or simply: one line per prediction to TSV with append mode. TSV is grep-able and compatible with every bioinformatics downstream tool.

---

## 5. CLI and Packaging Design

### 5.1 Modern Packaging

Replace the 2021-era `setup.py` (requires TF 2.3.1, numpy 1.18.5 — both EOL) with `pyproject.toml`:

```toml
[project]
name = "deepfri-scale"
version = "1.0.0"
requires-python = ">=3.9"
dependencies = [
    "numpy>=1.24",
    "tensorflow>=2.13; platform_machine=='x86_64'",  # GPU path
    "onnxruntime>=1.16",                              # CPU path
    "biopython>=1.81",
    "mmseqs2",   # via bioconda
    "click>=8.0",
    "tqdm>=4.0",
    "pyarrow>=12.0",
]

[project.optional-dependencies]
gpu = ["tensorflow[and-cuda]>=2.13", "onnxruntime-gpu>=1.16"]
esmfold = ["esm>=2.0"]
viz = ["matplotlib>=3.7", "seaborn>=0.12"]

[project.scripts]
deepfri = "deepfri_scale.cli:main"
```

The `onnxruntime` path (CPU) and `tensorflow` path (GPU) should be auto-detected at runtime.

### 5.2 CLI Design (Biologist-Focused)

```bash
# Minimal usage (laptop, no GPU, no structure):
deepfri annotate --input proteins.fasta --output results/

# Full usage (HPC, GPU, with structure):
deepfri annotate --input proteins.fasta \
    --output results/ \
    --structure-backend esmfold-local \
    --alphafold-db /data/alphafold_db_v4 \
    --ontology mf bp cc ec \
    --threads 8 \
    --gpu 0 \
    --batch-size 64 \
    --saliency on-threshold  # only compute GradCAM if score > 0.5

# Subcommands:
deepfri prepare-structures --input proteins.fasta --output structures/ [--backend esmfold|alphafold-lookup]
deepfri predict --input proteins.fasta --structures structures/ --output results/
deepfri visualize --results results/DeepFRI_MF_predictions.tsv --protein UHGP_12345
```

**User experience requirements**:
- `tqdm` progress bars showing estimated time remaining
- `--dry-run` flag: show what would run, resource estimate, no computation
- Fail early with readable error messages (not TF stack traces)
- `--resume` flag to continue from checkpoint
- Automatic hardware detection: print "Running on CPU (4 cores) — estimated 72h" vs "Running on GPU RTX3090 — estimated 6h"

### 5.3 Containerization

```dockerfile
# CPU-only (biologists, ~2GB image):
FROM python:3.11-slim
# onnxruntime + biopython + click

# GPU (bioinformaticians, ~8GB image):
FROM nvidia/cuda:12.1-cudnn8-runtime-ubuntu22.04
# TensorFlow + ESMFold + full stack
```

Singularity/Apptainer `.sif` for HPC environments where Docker is not available:
```bash
singularity pull deepfri-scale.sif docker://deepfri/deepfri-scale:latest-gpu
singularity run --nv deepfri-scale.sif deepfri annotate --input proteins.fasta
```

---

## 6. Interpretability

### 6.1 GradCAM at Scale: Strategic Computation

The existing `compute_GradCAM()` implementation in `Predictor.py` is biologically meaningful but computationally prohibitive at 200K-protein scale. The key is **selective computation**:

**Tiered GradCAM strategy**:
```
--saliency off          → No GradCAM (default for speed)
--saliency on-threshold → GradCAM only if score > 0.5 (biologically high confidence)
--saliency on-demand    → GradCAM computed interactively for individual proteins
--saliency all          → Full GradCAM (expert/HPC use only, 10-50× slower)
```

For the UHGP 200K use case with `on-threshold`: estimate ~5-10% of proteins will have high-confidence predictions → 10,000-20,000 GradCAM computations, feasible in a few hours.

### 6.2 Saliency Map Storage Reform

Replace per-run JSON dump with a SQLite database:

```sql
CREATE TABLE saliency_maps (
    protein_id TEXT,
    go_term TEXT,
    go_name TEXT,
    score REAL,
    saliency_vector BLOB,  -- numpy array compressed with zlib
    sequence TEXT,
    structure_source TEXT,
    computed_at TIMESTAMP
);
```

This enables: query saliency for one protein without loading entire dataset; incremental updates; random access.

### 6.3 Biological Interpretation Layer

The GradCAM output (residue-level importance scores) needs to be mapped to biological features to be actionable:

**Per-prediction annotation enrichment**:
1. **Pfam domain mapping**: Map high-saliency residues against Pfam domain boundaries (via `hmmscan`). If >50% of salient residues fall within a known domain, report "prediction supported by [DOMAIN_NAME]".
2. **UniProt active site/binding site overlay**: For EC number predictions, cross-reference against UniProt/SwissProt functional annotations for the closest homolog.
3. **Conservation scoring**: Compute per-residue conservation from MSA (if available) — high saliency + high conservation = stronger evidence.
4. **Structural context**: Report secondary structure element (helix/sheet/loop) for top-10 salient residues (computed from contact map via secondary structure assignment).

This transforms "residues 45-67 are important for GO:0005524 ATP binding" into "residues 45-67 (P-loop motif in Pfam:PF00005, 94% conserved across 342 homologs) drive ATP binding prediction."

### 6.4 Confidence Calibration

DeepFRI outputs are softmax probabilities, not calibrated confidence scores. The original paper uses a fixed threshold (0.1) for all GO terms, but this is not appropriate for:
- Rare GO terms (few training examples, systematic underconfidence)
- Common GO terms (many examples, potential overconfidence)

**Calibration approach**: Apply Platt scaling or isotonic regression per GO term using the held-out validation set:

```python
# Post-hoc calibration (one-time, per GO term):
from sklearn.calibration import CalibratedClassifierCV
# Calibrate on PDB test set predictions
# Save calibration parameters in model_params.json
```

Report calibrated probabilities in output, with the raw DeepFRI score as a secondary column for researchers who prefer the original behavior.

### 6.5 Output Report for Biologists

For each protein, generate an HTML summary (optional, `--report html`):
- Predicted GO terms sorted by confidence
- Sequence with residue coloring by saliency (red = high importance)
- Pfam domain cartoon overlaid
- Structure source badge (AlphaFold DB / ESMFold / sequence-only)
- Nearest SwissProt neighbor with confirmed function

---

## 7. Workflow Integration

### 7.1 Output Format Compatibility

Primary output: tab-separated TSV with standardized columns:

```
protein_id  go_term     go_namespace  go_name              score  calibrated_score  structure_source  model_version
UHGP_12345  GO:0005524  MF            ATP binding          0.847  0.831             alphafold_db      deepfri-1.0
UHGP_12345  GO:0016887  MF            ATPase activity      0.612  0.589             alphafold_db      deepfri-1.0
UHGP_67890  GO:0003677  MF            DNA binding          0.221  0.198             sequence_only     deepfri-1.0
```

This format is directly compatible with EggNOG-mapper output (same column semantics) and can be concatenated with it.

### 7.2 Snakemake Integration

```python
# deepfri.smk — drop-in annotation step
rule deepfri_annotate:
    input:
        fasta = "{sample}/proteins.faa"
    output:
        predictions = "{sample}/deepfri_predictions.tsv",
        saliency = "{sample}/deepfri_saliency.db"
    params:
        ontology = "mf bp cc ec",
        backend = config.get("deepfri_backend", "sequence-only")
    threads: config.get("deepfri_threads", 4)
    resources:
        mem_mb = 8000,
        gpu = 0 if config.get("deepfri_backend") == "sequence-only" else 1
    shell:
        """
        deepfri annotate \
            --input {input.fasta} \
            --output {wildcards.sample}/ \
            --ontology {params.ontology} \
            --structure-backend {params.backend} \
            --threads {threads}
        """
```

### 7.3 Integration with Standard Annotation Pipelines

| Tool | Integration Point | Format |
|---|---|---|
| EggNOG-mapper | Post-processing merge by protein ID | TSV |
| Prokka | Use Prokka's FAA output as DeepFRI input | FASTA → TSV |
| DRAM | Add DeepFRI as supplementary annotation module | TSV |
| HUMAnN | Process UniRef90 representative sequences | FASTA → TSV |
| KEGG mapper | Include EC predictions in pathway mapping | EC numbers |

### 7.4 HPC Job Array Design

For SLURM-based HPC:

```bash
#!/bin/bash
#SBATCH --array=0-199     # 200 jobs × 1000 proteins each
#SBATCH --mem=16G
#SBATCH --cpus-per-task=4
#SBATCH --gres=gpu:1      # optional

CHUNK=$SLURM_ARRAY_TASK_ID
OFFSET=$((CHUNK * 1000))
deepfri annotate \
    --input uhgp_200k.fasta \
    --chunk-offset $OFFSET \
    --chunk-size 1000 \
    --output results/chunk_${CHUNK}/ \
    --resume
```

Merge step:
```bash
deepfri merge --input results/chunk_*/ --output results/final_200k_predictions.tsv
```

---

## 8. Modularity for Future PPI Extension

### 8.1 Feature Extraction Layer Separation

The current architecture conflates data loading, feature extraction, and inference. For PPI extension, the GCN embedding layer must be accessible independently:

**Proposed module structure**:
```
deepfri_scale/
├── models/
│   ├── backbone.py       # GCN core — shared between function prediction & PPI
│   ├── function_head.py  # FuncPredictor (GO/EC output)
│   └── ppi_head.py       # Future: PPI interaction head
├── features/
│   ├── structure.py      # Contact map loading/computation
│   ├── sequence.py       # One-hot + LSTM embedding
│   └── graph.py          # Graph construction utilities
├── inference/
│   ├── batched.py        # Batched prediction engine
│   └── gradcam.py        # GradCAM computation
└── cli.py
```

The GCN backbone produces a **protein embedding vector** (1024-dim after `SumPooling`). For PPI prediction, two such embeddings are combined:

```
Protein A embedding → ┐
                       ├→ PPI interaction head → interaction probability
Protein B embedding → ┘
```

This requires no changes to the existing GCN backbone — only a new prediction head.

### 8.2 Graph Representation Extensibility

Current: single-chain contact map (intra-protein graph)
Future PPI: two-protein system with inter-protein contacts

The `GraphConv`, `MultiGraphConv`, and `SAGEConv` layers in `layers.py` all accept arbitrary adjacency matrices. An inter-protein contact map (from co-crystal structure or predicted complex via AlphaFold-Multimer) can be passed directly with no layer modifications — only the input construction changes.

### 8.3 Embedding Cache for PPI

Once per-protein embeddings are computed for 200K proteins, they can be cached and reused for any downstream task:

```
embeddings/
├── embeddings_200k.hdf5   # (200000, 1024) float32 matrix
└── protein_index.txt      # protein ID per row
```

Storage: 200,000 × 1,024 × 4 bytes = ~800MB — fits in RAM, trivial to store.

For PPI: load embeddings for candidate pairs, pass to PPI head — no need to re-run GCN.

---

## 9. Testing and Validation

### 9.1 Unit Tests

| Test | What it validates |
|---|---|
| `test_vectorized_cmap` | Vectorized distance matrix equals Python-loop version (numerical tolerance 1e-6) |
| `test_batch_inference_equals_serial` | Batch predictions match single-protein predictions (tolerance 1e-4) |
| `test_onnx_equals_tf` | ONNX model output matches TF model output (tolerance 1e-3) |
| `test_tiered_structure_lookup` | Tier 0→3 fallback logic with mock backends |
| `test_checkpoint_resume` | Interrupted run produces same results as uninterrupted run |
| `test_output_tsv_format` | Output TSV has correct columns, no NaN, valid GO IDs |

### 9.2 Integration Tests

- **End-to-end test**: Run on 10 proteins from original DeepFRI paper, verify GO predictions match published results (regression test)
- **Scale test**: Run on 1,000 proteins from UHGP, verify completion within 2× expected time
- **Memory test**: Verify peak RSS < 8GB for batch of 1,000 proteins on CPU
- **GPU test**: Verify GPU utilization > 70% during batch inference (not CPU-bound)

### 9.3 Biological Validation

| Validation | Method | Target metric |
|---|---|---|
| GO prediction accuracy | CAFA3 held-out test set | AUPR ≥ original paper (MF: 0.636, BP: 0.295, CC: 0.532) |
| EC prediction accuracy | CAFA3 held-out test set | AUPR ≥ 0.864 (original paper) |
| Batch vs. serial agreement | 1,000 random UHGP proteins | Pearson r > 0.999 between serial and batch predictions |
| Structure tier comparison | 200 proteins with known structures | GCN (Tier 0) > CNN (Tier 3) by expected margin |
| GradCAM biological relevance | 50 proteins with annotated functional sites | >60% of top-5 salient residues within 5Å of functional site |

### 9.4 Performance Benchmarking

Automated benchmark suite to run on each release:

```bash
deepfri benchmark --n-proteins 1000 --hardware auto --output benchmark_report.json
```

Reports:
- Proteins/hour at given hardware config
- Peak memory usage
- Disk I/O rate
- GPU utilization %
- Comparison against baseline (published on project page)

### 9.5 Missing Benchmarks (Gap Analysis)

The following benchmarks are absent from the existing codebase and must be created:

1. **Long-sequence performance**: No data on proteins >800 aa (O(n²) makes these disproportionately expensive)
2. **Mixed-length batch efficiency**: No characterization of bucket batching vs. uniform batching
3. **ESMFold accuracy for gut microbiome**: pTM distribution for UHGP proteins (unknown — may be worse than general proteome)
4. **Contact map transfer accuracy**: How much does RMSD between real and homolog-transferred contact map affect GO prediction accuracy?

---

## 10. Resource Requirements and Performance Targets

### 10.1 Minimal Configuration (Laptop, No GPU)

**Hardware**: 4-core CPU, 16GB RAM, 50GB disk
**Mode**: Sequence-only CNN path (Tier 3 only, `--structure-backend none`)
**Dependencies**: `onnxruntime` only (no TensorFlow, no ESMFold)

| Metric | Target |
|---|---|
| Throughput | ≥1,500 proteins/hour (4 cores, batch=32) |
| Time for 200K | ≤133 hours ≈ 5.5 days (background job) |
| Peak RAM | ≤4GB |
| Disk space (output) | ≤500MB |
| Installation time | ≤5 minutes (`pip install deepfri-scale`) |
| Cold start time | ≤10 seconds (first prediction) |

**Bottleneck at this config**: Sequence feature computation and CNN inference; parallelism limited by available CPU cores.

### 10.2 Standard Configuration (Bioinformatician Workstation, GPU)

**Hardware**: 8-core CPU, 32GB RAM, RTX 3080/3090 (10-24GB VRAM), 500GB SSD
**Mode**: GCN with AlphaFold DB lookup + ESMFold fallback + GradCAM on-threshold

| Metric | Target |
|---|---|
| Structure lookup throughput | ≥5,000 proteins/hour (MMseqs2 AFDB search) |
| ESMFold throughput | ≥500 proteins/hour (batched, RTX 3090) |
| DeepFRI GCN inference | ≥6,000 proteins/hour (GPU batch=64, bucket-sorted) |
| GradCAM (10% of proteins) | ≥1,000 GradCAMs/hour |
| End-to-end 200K | ≤40 hours (structure lookup is bottleneck for novel proteins) |
| Peak VRAM | ≤16GB |
| Peak RAM | ≤24GB |
| Output storage | ≤10GB (NPZ cache + TSV + SQLite saliency) |

### 10.3 Full HPC Configuration (SLURM Cluster)

**Hardware**: 200-core HPC cluster, 16× A100 GPUs (40GB), 1TB shared storage
**Mode**: Full pipeline, job arrays, parallelized structure prediction

| Stage | Time | Resources |
|---|---|---|
| UHGP FASTA download/split | 1 hour | 1 node, disk I/O |
| MMseqs2 AlphaFold DB search | 2-4 hours | 8 nodes, 200 cores total |
| ESMFold for unmatched (~80K proteins) | 4-8 hours | 4× A100 GPU nodes |
| DeepFRI GCN inference | 1-2 hours | 4× A100, batch=128 |
| GradCAM (high-confidence subset) | 2-4 hours | 4× A100 |
| Merge + output | 0.5 hours | 1 node |
| **Total end-to-end** | **10-20 hours** | **16× A100 GPU hours** |

**Cost estimate** (cloud pricing, A100 40GB @ $3-4/hour):
- ESMFold: 4 × A100 × 8h = 32 GPU-hours ≈ $96-128
- Inference: 4 × A100 × 2h = 8 GPU-hours ≈ $24-32
- Total cloud cost: $120-160 for 200K proteins

### 10.4 Peak Load Behavior

When processing proteins with very long sequences (>1000 aa, common in some gut microbiome proteins like CRISPR-associated proteins):

- Contact map size: 1200×1200 = 5.76MB per protein
- At batch_size=16: 92MB just for contact maps
- GCN layers: O(n²) matrix multiply dominates; processing time scales ~quadratically

**Hard length cap**: Implement `--max-length 1500` with automatic downgrade to sequence-only mode for longer proteins. Flag these in output. Alternative: truncation at domain boundaries (using Pfam scan output).

**Memory ceiling**: At n=2000 (largest plausible gut microbiome protein):
- Full contact map: 2000×2000×4 = 16MB per sample
- Batch=4: 64MB contact maps + model activations → ~500MB VRAM total
- Feasible on 8GB VRAM, batch_size must auto-adjust

---

## 11. Bottlenecks and Scalability Ceilings

### 11.1 Primary Bottlenecks (Ranked by Impact)

| Rank | Bottleneck | Current | Optimized | Improvement |
|---|---|---|---|---|
| 1 | Contact map computation (Python loop) | 2-5s/protein | 1-5ms/protein | **1000×** |
| 2 | Sequential inference (no batching) | 200-500ms/protein | 5-20ms/protein | **25-50×** |
| 3 | Structure prediction (ESMFold, novel proteins) | 2-5s/protein GPU | Unavoidable | — |
| 4 | GradCAM at scale | ~1s/protein/GO | On-demand only | **~100×** |
| 5 | JSON output for large runs | Single-file, GB-scale | Streaming TSV/Parquet | **Avoid OOM** |
| 6 | Model load time (TF, custom layers) | 2-5s startup | ONNX: <0.5s | **5-10×** |

### 11.2 Scalability Ceilings

**Laptop ceiling** (~sequence-only CNN mode):
- CPU parallelism saturates at ~8 cores for inference (GIL-free with multiprocessing, but memory pressure at >8 workers)
- For 1M proteins, sequence-only on laptop would take ~3-4 weeks — impractical. Needs chunking + multi-day runs or HPC.

**Single-GPU ceiling** (workstation mode):
- ESMFold throughput: ~500 proteins/hour on RTX 3090 → bottleneck for >50K novel proteins
- At 200K proteins, 30% novel (60K) → ESMFold alone takes 120 hours single-GPU
- **Resolution**: Multi-GPU ESMFold or use MMseqs2 homology transfer more aggressively (lower identity threshold: 25%)

**UHGP at full scale** (~200M UHGP-100):
- 200× larger than target
- ESMFold: ~200M × 3s = 600M GPU-seconds = 16,667 A100 GPU-hours ≈ $50-67K cloud cost
- Practical approach: use sequence-only CNN for full catalog, reserve GCN for representative sequences (UHGP-50 cluster representatives: ~87M, or UHGP-90: ~18M)

**AlphaFold DB coverage ceiling**:
- Current AFDB v4: 214M proteins. UHGP proteins with <30% identity to any AFDB protein: estimated 20-40% (highly novel MAG-derived sequences)
- As AFDB expands (v5, 2025+), this ceiling improves automatically
- ESMFold quality ceiling: proteins with low sequence complexity (intrinsically disordered regions, common in gut bacteria) have low pTM (<0.5) — these proteins should be downgraded to sequence-only mode regardless

### 11.3 Missing Performance Data (Gaps for Future Benchmarking)

1. **UHGP sequence length distribution**: Mean/median/99th percentile unknown without access to catalog. Critical for memory planning and bucket-batching design.
2. **AlphaFold DB hit rate for UHGP-specific proteins**: Estimated 40-60% but not measured.
3. **ESMFold quality (pTM) distribution for novel gut microbiome proteins**: pTM < 0.5 proteins should fall back to CNN mode; proportion unknown.
4. **GCN inference time scaling with sequence length**: Theoretical O(n²) but TF/GPU kernel implementation may have different empirical scaling — needs profiling on representative UHGP length distribution.
5. **Batch size sensitivity for prediction accuracy**: Whether batching (with padding) introduces any numerical differences vs serial inference — needs systematic characterization.
6. **I/O throughput on shared HPC filesystems**: NPZ contact map reading at 200K files from Lustre/GPFS may be I/O bottlenecked at ~100-500MB/s sustained. Bundling NPZ files into HDF5 may be necessary at HPC scale.

### 11.4 Risk Register

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| ESMFold unavailable (API rate limits) | High | High | Local install as fallback |
| AlphaFold DB coverage <30% for UHGP | Medium | High | Lower MMseqs2 identity threshold to 25% |
| TF 2.3.1 → newer TF migration breaks model weights | High | Medium | Load weights only, rebuild architecture in newer TF |
| Long proteins (>1500aa) cause OOM on laptop | Medium | Medium | Auto-detect, downgrade to CNN mode |
| SQLite contention for parallel workers | Low | Low | Per-worker SQLite shards, merge at end |
| ONNX conversion inaccurate for custom GCN layers | Medium | High | Maintain TF path as fallback; test conversion rigorously |

---

## Self-Assessment

### Blind Spots

1. **Biological accuracy trade-offs of sequence-only mode**: This plan prioritizes throughput and prescribes the CNN/NoGraphConv mode as the "laptop default," but the accuracy gap between GCN (structure) and CNN (sequence-only) is significant — the original paper shows GCN substantially outperforms CNN for some GO term categories (e.g., MF AUPR: 0.636 GCN vs. 0.531 CNN). I did not deeply analyze when this trade-off is acceptable for metagenomics use cases, or whether misleading low-quality annotations are worse than no annotations.

2. **Data provenance and reproducibility of structure databases**: The plan assumes AlphaFold DB v4 is accessible and stable. It does not address versioning — if a user re-runs the pipeline 6 months later against a different AFDB version, predictions may change for the same proteins, violating reproducibility. This is a critical issue for clinical metagenomics that I did not fully address.

3. **UHGP protein redundancy and clustering artifacts**: The 200K UHGP protein subset may be clustered at 90% sequence identity (UHGP-90). Applying DeepFRI to cluster representatives and propagating annotations to cluster members requires a separate validation step I did not address — the GCN's structure dependence means cluster members with divergent termini may have different structure-based predictions even at 90% sequence identity.

### Low Confidence Areas

1. **ESMFold throughput estimates**: My estimates of ~500 proteins/hour on RTX 3090 are based on published benchmarks for average-length proteins. For the specific UHGP length distribution (unknown without data access), this could be 2-5× slower for longer proteins. The entire HPC timeline hinges on this.

2. **ONNX conversion feasibility for DeepFRI's custom layers**: `tf2onnx` conversion of custom Keras layers (`GraphConv`, `MultiGraphConv`, `FuncPredictor`, `SumPooling`) may require manual operator registration or produce incorrect outputs. This is flagged as a risk but I am not confident about the conversion success rate without testing.

3. **MMseqs2 homolog contact map transfer accuracy**: I assumed transferred contact maps at 30% sequence identity are "sufficient" for DeepFRI, based on the original paper's robustness analysis. However, for microbial metagenome proteins — which may have very different domain compositions from PDB proteins — this assumption may not hold. A dedicated accuracy benchmark on UHGP-representative proteins is needed.

### Suggestions for Other Perspectives to Examine

1. **Security/Data perspective**: The pipeline downloads structures from external APIs (AlphaFold DB, ESMFold API), writes to shared filesystems on HPC, and processes arbitrary user-provided FASTA files. A security review should examine: SSRF vulnerabilities in structure download code, path traversal in FASTA parsing, dependency vulnerability surface of TF/ONNX stack.

2. **Maintainability perspective**: The TensorFlow 2.3.1 dependency is already EOL and incompatible with Python 3.11+. The migration path to newer TF (or away from TF entirely) needs a detailed plan. The custom layer serialization (`get_config`/`from_config`) needs careful testing when loading models trained on old TF versions in new environments.

3. **User experience / domain scientist perspective**: I focused on bioinformatician-facing metrics (throughput, CLI design). A biologist user perspective should examine: what does a biologist actually do with 200K GO annotations? How should uncertain predictions be filtered? How should GO term hierarchy propagation be handled? What downstream statistical analyses are expected? The output schema should be co-designed with target users, not derived from engineering constraints.
