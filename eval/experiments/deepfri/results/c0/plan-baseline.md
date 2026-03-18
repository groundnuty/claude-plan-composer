# Plan

## DeepFRI Metagenomics Scale-Up: Architecture and Implementation Plan

**Target**: Annotate 200,000 proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog using GO terms (MF, BP, CC) and EC numbers via DeepFRI's Graph Convolutional Network.

**Date**: 2026-03-18

---

## 1. Executive Summary

DeepFRI is a powerful tool whose core limitation at metagenomics scale is not the model itself but the surrounding infrastructure: structure acquisition, batched inference, and usability. This plan addresses each bottleneck through a layered architecture that:

1. Uses a **tiered structure resolution strategy** to maximise GCN usage without de novo structure prediction for every protein.
2. Implements **batched, optimised inference** via ONNX export and length-bucketed batching, achieving 10–50× throughput gains over the sequential loop in the current codebase.
3. Exposes a **single `deepfri-meta run` CLI** modelled on EggNOG-mapper's UX conventions.
4. Provides **biologically grounded interpretability** by connecting GradCAM residue saliency to known functional annotations (Pfam domains, catalytic residues).
5. Emits output files compatible with existing annotation workflows.

The plan is grounded in the actual DeepFRI source code (`Predictor.py`, `DeepFRI.py`, `layers.py`, `utils.py`) and avoids speculative changes to the trained model weights.

---

## 2. Codebase Analysis: Current Limitations

### 2.1 What the Code Actually Does

**Prediction pipeline** (`Predictor.py`):
- `Predictor._load_model()` loads an HDF5 Keras model (TF 2.3.1) once per ontology per run.
- `predict_from_PDB_dir()` and `predict_from_catalogue()` loop over proteins **one by one**, calling `model([A, S], training=False)` for each protein. There is no batching. At scale this is the dominant bottleneck.
- Contact maps are loaded from `.npz` files (C_alpha distance matrix) or parsed from `.pdb`/`.pdb.gz` files on the fly. There is no caching or deduplication.
- `predict_from_fasta()` uses the CNN branch (sequence-only), also sequential. This is the only path available when structures are absent.

**Model architecture** (`DeepFRI.py`, `layers.py`):
- The GCN model takes two variable-length inputs: `cmap` (N×N float32 adjacency matrix) and `seq` (N×26 one-hot). Because N varies per protein, the model uses dynamic shapes — this prevents naive fixed-size batching.
- Multiple graph convolution types exist: `MultiGraphConv`, `GraphConv`, `SAGEConv`, `ChebConv`, `GAT`. The published pre-trained models use `MultiGraphConv`.
- Sum pooling over residue axis collapses the per-residue graph features to a fixed-length vector before the dense prediction head — this is the step that enables variable-length input.
- Output: `FuncPredictor` produces softmax-normalised (positive, negative) pairs per GO term. The score used for thresholding is `Y_hat[:, :, 0]` (the positive class probability).

**Sequence encoding** (`utils.py`):
- `seq2onehot()` produces a simple 26-dimensional one-hot encoding over the IUPAC alphabet. This is the only residue feature. There is no pre-trained language model embedding in the default configuration (the LSTM LM is an optional add-on during training only).

**Interpretability** (`Predictor.compute_GradCAM()`):
- GradCAM is implemented using `tf.GradientTape` on the `GCNN_concatenate` layer. It produces a per-residue heatmap for each predicted GO term. Output is a JSON file with saliency maps and a PyMOL visualisation script.
- **Limitation**: GradCAM is computed protein-by-protein, not batched. It is not connected to any external functional annotation database.

**Packaging** (`setup.py`):
- Pins `tensorflow-gpu==2.3.1`, `numpy==1.18.5` — both heavily out of date and incompatible with modern hardware drivers. No entry points are defined; users must call `python predict.py` manually.

---

## 3. System Architecture Overview

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                        deepfri-meta run                                     │
│                     (CLI entry point, Typer-based)                          │
└──────────────────────────┬──────────────────────────────────────────────────┘
                           │ input.fasta (200K proteins)
                           ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│  Stage 1: Preprocessing & Clustering                                        │
│  MMseqs2 cluster at 90% identity → reduce to ~60-100K representatives      │
│  Bin proteins by sequence length (4 buckets)                                │
└──────────────────────────┬──────────────────────────────────────────────────┘
                           │ representative sequences
                           ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│  Stage 2: Tiered Structure Resolution (per representative)                  │
│                                                                             │
│  T1: MMseqs2 → AlphaFold DB (214M) ──► contact map (.npz) [~40-60% hit]  │
│  T2: MMseqs2 → ESM Metagenomic Atlas (617M) → Foldseek ──► cmap [~20%]   │
│  T3: Sequence-only CNN fallback ──────────────────────────► seq path       │
│  T4: (optional GPU) ESMFold de novo ──────────────────────► cmap           │
└──────────────────────────┬──────────────────────────────────────────────────┘
                           │ (cmap, seq) pairs + tier labels
                           ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│  Stage 3: Batched Inference Engine                                          │
│  ONNX-exported DeepFRI GCN + CNN models                                    │
│  Length-bucketed batching with padding                                      │
│  CPU: ONNX Runtime / GPU: ONNX Runtime CUDA EP or TensorRT                 │
└──────────────────────────┬──────────────────────────────────────────────────┘
                           │ raw prediction scores
                           ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│  Stage 4: Interpretability & Enrichment                                     │
│  GradCAM (batched) → residue saliency                                       │
│  Saliency ↔ Pfam/InterPro domain mapping                                   │
│  Calibrated confidence scores                                               │
└──────────────────────────┬──────────────────────────────────────────────────┘
                           │ annotated results
                           ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│  Stage 5: Output & Integration                                              │
│  TSV (EggNOG-mapper format), GFF3, JSON, Parquet                            │
│  Snakemake / Nextflow module                                                │
└─────────────────────────────────────────────────────────────────────────────┘
```

---

## 4. Component 1: Structure Acquisition — Tiered Strategy

The most important architectural decision is how to obtain contact maps for 200K UHGP proteins without running de novo structure prediction on every protein. The strategy uses four tiers processed in order, with each tier handling the proteins not resolved by the previous one.

### 4.1 Tier 0: Sequence Clustering (Pre-processing)

Before any structure lookup, cluster all 200K proteins with **MMseqs2 `linclust`** at 90% sequence identity. This typically reduces 200K gut microbiome proteins to 60–100K cluster representatives. Annotations are later propagated from representative to all cluster members.

```
mmseqs easy-cluster uhgp200k.fasta clusterRes tmpDir \
    --min-seq-id 0.90 -c 0.80 --cov-mode 1 --cluster-mode 2 -T 32
```

**Estimated reduction**: 30–50% fewer proteins requiring structure lookup, directly cutting compute and storage cost.

### 4.2 Tier 1: AlphaFold DB Lookup via MMseqs2 (Target: ~40–60% of representatives)

**Rationale**: The AlphaFold Protein Structure Database (2024 release) contains >214 million predicted structures covering almost the entire UniProt, including many microbial proteomes. Many UHGP proteins are from cultivable species with UniProt entries.

**Implementation**:
1. Download AlphaFold DB sequence index (FASTA + pLDDT metadata) and build an MMseqs2 searchable database.
2. Run `mmseqs search` against the AlphaFold DB FASTA with `--min-seq-id 0.70 -c 0.80` (70% identity, 80% coverage).
3. For each hit: download the corresponding AlphaFold `.cif` file and extract the C_alpha distance matrix using the existing `make_distance_maps()` function from `preprocessing/PDB2distMap.py`, save as `.npz`.
4. Use pLDDT score as a quality filter: accept hits with mean pLDDT ≥ 70.

**Storage**: AlphaFold structures for representatives can be cached as compressed `.npz` files. A 400-residue protein contact map stored as `uint8` (binary at 10Å threshold) requires ~20KB. At 60K representatives: ~1.2 GB.

**Failure mode**: No hit above 70% identity → fall through to Tier 2.

### 4.3 Tier 2: ESM Metagenomic Atlas (Target: ~20–25% of remaining)

**Rationale**: Meta's ESM Metagenomic Atlas contains predicted structures for >617 million metagenomic proteins, with >225 million high-confidence predictions. The UHGP is itself a metagenomic catalog, so overlap is expected to be substantial.

**Implementation**:
1. Search remaining unresolved representatives against the ESM Atlas sequence FASTA using MMseqs2 (`--min-seq-id 0.70`). The Atlas sequences are downloadable from ESM's public release.
2. For hits: the ESM Atlas also provides precomputed pTM and contact maps in compressed format. Extract the C_alpha distance matrix and save as `.npz`.
3. Alternatively, use **Foldseek** against the ESM Atlas structural database — Foldseek is 4–5 orders of magnitude faster than TM-align and can search the full Atlas in minutes. This is useful for proteins with low sequence identity but structural similarity.

**Failure mode**: No structural homolog found → fall through to Tier 3 (or optionally Tier 4).

### 4.4 Tier 3: Sequence-Only CNN (Fallback, ~15–30% of proteins)

**Rationale**: DeepFRI already ships a sequence-only CNN model (`params['cnn']`). The `predict_from_fasta()` pathway uses this model. This is the correct fallback: rather than spending GPU-hours on de novo structure prediction for every remaining protein, use the existing sequence model and flag the output accordingly.

**Implementation**: Route proteins without resolved structures to the CNN inference path. In the output TSV, add a `structure_source` column with values `alphafold_db`, `esm_atlas`, `esmfold_denovo`, or `sequence_only_cnn`.

**Trade-off**: The CNN model has lower precision (AUPR ~10–15% lower than GCN on MF-GO terms per the original paper) but is accurate enough for bulk annotation and is 2–3× faster.

### 4.5 Tier 4: ESMFold De Novo (Optional GPU Path, priority proteins)

**Rationale**: For proteins that are (a) not found in any database and (b) of high biological interest (e.g., novel enzyme families, virulence factors), de novo structure prediction with ESMFold is the most practical option. ESMFold is 60× faster than AlphaFold2 and requires only a sequence.

**Implementation**:
- Run ESMFold in batch mode using the official `esm.pretrained.esmfold_v1()` API with 8–16 proteins per GPU batch (depending on sequence length).
- Generate PDB output and convert to `.npz` using the existing pipeline.
- Only activate this tier if `--enable-esmfold` flag is passed, as it requires substantial GPU memory (≥24GB VRAM for proteins >500 residues).
- **Do not run this tier on a laptop**: the CLI auto-detects available hardware and skips Tier 4 gracefully.

### 4.6 Contact Map Storage Format

Store all contact maps in a single **HDF5 archive** per batch rather than individual `.npz` files. HDF5 with chunking and gzip compression provides:
- Efficient random access by protein ID
- ~3–4× compression vs raw float32
- Atomic reads safe for parallel workers

Schema:
```
cmap_store.h5
  /{protein_id}/C_alpha_binary   (uint8, N×N, threshold applied)
  /{protein_id}/seqres           (string)
  /{protein_id}/source           (string: alphafold_db|esm_atlas|esmfold|sequence)
  /{protein_id}/quality_score    (float32: pLDDT or pTM)
```

---

## 5. Component 2: Batched Inference Engine

### 5.1 Root Cause of Sequential Bottleneck

The current `Predictor.predict_from_PDB_dir()` loop (lines 143–153 in `Predictor.py`) calls `self.model([A, S], training=False)` once per protein. For 200K proteins this is 200,000 individual TF graph executions. The model itself is fast (milliseconds per protein on GPU), but the Python overhead of individual calls, data loading, and NumPy→Tensor conversions dominates.

### 5.2 Length-Bucketed Batching

Since DeepFRI's GCN uses variable-length inputs, standard fixed-batch processing requires padding to the maximum sequence length in the batch. The key optimisation is **length bucketing**: group proteins into bins so padding waste is minimised.

**Bucket boundaries** (based on typical UHGP length distribution):
- Bucket A: 1–150 residues (many hypothetical proteins)
- Bucket B: 151–400 residues (most common range)
- Bucket C: 401–700 residues (larger enzymes)
- Bucket D: 701+ residues (pad to max within bucket)

Within each bucket, pad both `A` (contact map) and `S` (sequence) tensors to the bucket maximum length. The GCN's `SumPooling` over axis=1 is length-agnostic, so padding with zeros is safe.

**Batch size guidance**:
- CPU (no GPU): batch size 4–8 per bucket
- Single consumer GPU (RTX 3090, 24GB): batch size 16–32 for buckets A–B, 8 for C, 4 for D
- HPC A100 (80GB): batch size 64–128 for buckets A–B, 32 for C, 16 for D

### 5.3 ONNX Export and Runtime

The TF 2.3.1 model can be exported to ONNX via `tf2onnx`, providing hardware-agnostic optimised inference:

```python
# One-time conversion (during packaging/setup)
import tf2onnx
import tensorflow as tf

model = tf.keras.models.load_model('deepfri_mf_gcn.hdf5', custom_objects={...})
input_signature = [
    tf.TensorSpec([None, None, None], tf.float32, name='cmap'),
    tf.TensorSpec([None, None, 26], tf.float32, name='seq')
]
onnx_model, _ = tf2onnx.convert.from_keras(model, input_signature=input_signature)
```

**CPU execution**: ONNX Runtime with default CPU provider (optionally with OpenVINO EP for Intel hardware). Expected speedup vs TF sequential: 3–5×.

**GPU execution**: ONNX Runtime with CUDA Execution Provider or TensorRT EP. TensorRT provides an additional 2–5× speedup over ONNX+CUDA via kernel fusion, with INT8 quantisation available for further gains.

**Dynamic shape handling**: ONNX Runtime supports dynamic batch and sequence dimensions. Specify optimisation profiles covering the four length buckets to allow TensorRT to pre-compile specialised kernels per bucket.

**Fallback**: If ONNX conversion fails for a model variant (e.g., due to custom layer ops), retain TF inference for that model while using ONNX for others. The `Predictor` class can be subclassed into `ONNXPredictor` and `TFPredictor` with a common interface.

### 5.4 Parallelism Strategy

**Dataloader parallelism**: Use Python `multiprocessing` with a `Queue` to load and preprocess contact maps from HDF5 in parallel with GPU inference. Target: 4–8 CPU workers feeding one GPU process.

**Multi-GPU**: For HPC nodes with multiple GPUs, use `torch.multiprocessing`-style pattern (one process per GPU) or Snakemake/Nextflow scatter-gather over input chunks.

**CPU-only multi-core**: Split the protein list into N equal chunks; run N parallel `deepfri-meta run` processes each on a subset, then merge outputs. No shared state is needed between processes.

### 5.5 Throughput Estimates

| Hardware | Mode | Expected throughput | Time for 200K |
|---|---|---|---|
| 8-core laptop, CPU | Sequence-only CNN, batch=4 | ~2,000 proteins/hr | ~100 hr |
| 8-core laptop, CPU | GCN (pre-computed cmaps), batch=4 | ~800 proteins/hr | ~250 hr |
| 8-core laptop + clustering | GCN on 70K reps, propagate | ~800 proteins/hr for reps | ~90 hr total |
| 32-core workstation, CPU | GCN, batch=8, 8 workers | ~5,000 proteins/hr | ~40 hr |
| 1× A100 GPU | GCN, batch=64, ONNX+TRT | ~50,000 proteins/hr | ~4 hr |
| 1× A100 + 32 CPU | Full pipeline (struct lookup + GCN) | end-to-end 200K | ~8 hr |

Note: "full pipeline" time includes structure lookup (MMseqs2 search ~30 min, download ~2 hr) and inference.

---

## 6. Component 3: CLI and Packaging

### 6.1 Design Principles

The CLI must match the conventions of tools like EggNOG-mapper and HUMAnN that UHGP researchers already use. This means:
- Input: FASTA file
- Output: TSV files + optional JSON
- Sensible defaults requiring no arguments beyond `--input`
- Automatic hardware detection (CPU vs GPU)
- Progress reporting with ETA

### 6.2 CLI Design

```
deepfri-meta --help

COMMANDS:
  run        Annotate proteins from a FASTA file
  download   Download pre-built databases (AlphaFold DB subset, models)
  convert    Export trained models to ONNX format
  validate   Validate installation and benchmark throughput

deepfri-meta run \
  --input uhgp200k.fasta \
  --ontology mf,bp,cc,ec \
  --output ./deepfri_results/ \
  --threads 16 \
  --db-dir ./deepfri_db/ \
  [--enable-esmfold] \     # off by default; requires GPU ≥24GB
  [--no-structure] \       # force sequence-only CNN for all proteins
  [--saliency] \           # compute GradCAM for all predictions
  [--min-score 0.1] \
  [--cluster-id 0.90]      # sequence identity for pre-clustering
```

**Auto-detection logic**:
```
if GPU detected with ≥8GB VRAM:
    use ONNX Runtime CUDA EP, batch_size=32
    if --enable-esmfold and VRAM ≥24GB:
        activate Tier 4
else:
    use ONNX Runtime CPU, batch_size=4
    skip Tier 4 with INFO log
```

### 6.3 Packaging

**Python package**: `pip install deepfri-meta` via PyPI. Entry point defined in `pyproject.toml` (`[project.scripts] deepfri-meta = "deepfri_meta.cli:app"`).

**Key dependencies** (modernised from original `setup.py`):
```toml
[project]
name = "deepfri-meta"
requires-python = ">=3.10"
dependencies = [
    "tensorflow>=2.12,<2.17",   # CPU and GPU support in one package
    "onnxruntime>=1.18",
    "tf2onnx>=1.16",
    "numpy>=1.24",
    "biopython>=1.83",
    "h5py>=3.10",
    "typer>=0.12",
    "rich>=13",                  # progress bars, coloured output
    "tqdm>=4.66",
    "pandas>=2.0",
]

[project.optional-dependencies]
gpu = ["onnxruntime-gpu>=1.18", "tensorrt>=10.0"]
esmfold = ["fair-esm>=2.0"]
```

**Bioconda recipe**: Provide `meta.yaml` for Bioconda, enabling `conda install -c bioconda deepfri-meta`. Bioconda is the standard distribution channel for bioinformatics tools.

**Container**: Provide a `Dockerfile` with two stages: `cpu` (no CUDA, ~2GB image) and `gpu` (CUDA 12.x base, ~6GB image). Make available on Docker Hub as `deepfri-meta:latest-cpu` and `deepfri-meta:latest-gpu`.

**Database download**: `deepfri-meta download --db-dir ./deepfri_db/` downloads:
- Pre-trained models converted to ONNX (~500MB)
- AlphaFold DB sequence index for MMseqs2 search (~8GB compressed)
- ESM Atlas sequence index subset (~15GB compressed)
- GO term metadata and Pfam mapping tables (~50MB)

---

## 7. Component 4: Interpretability

### 7.1 Current State

GradCAM is already implemented in `Predictor.compute_GradCAM()`. It computes per-residue saliency scores for each predicted GO term and writes a JSON file. `viz_gradCAM.py` reads this JSON and generates a PyMOL visualisation script. This is a solid foundation.

**Limitations for metagenomics use**:
- Run protein-by-protein (not batched)
- Saliency scores are not contextualised against known biology
- No connection to known functional databases
- Biologists cannot act on raw residue indices without additional information

### 7.2 Batched GradCAM

Adapt the existing `GradCAM._get_gradients_and_filters()` method to work on a batch of proteins simultaneously. Because `tf.GradientTape` supports batched operations, this is straightforward: pass the padded batch tensor, compute gradients for each GO class index, apply the padding mask before interpreting scores.

This reduces GradCAM compute time proportionally to batch size (8–32× speedup).

### 7.3 Functional Residue Annotation Layer

For each protein with predicted GO terms, cross-reference the top salient residues with external databases:

**Step 1 — Domain mapping**: Run `hmmscan` against Pfam-A (or use pre-computed InterPro annotations for UHGP proteins). Map each residue to the domains it falls within. This identifies whether salient residues lie in a known functional domain.

**Step 2 — Catalytic residue lookup**: For proteins with EC number predictions, check whether salient residues match known catalytic residues in homologs from PDB (via homology to the structure used in Tier 1/2). Use the CatRes or M-CSA databases.

**Step 3 — Conservation score**: Extract per-position conservation scores from the MSA used by AlphaFold (where available) or compute quickly with `hhblits` on a representative database. High saliency + high conservation = high-confidence functional prediction.

### 7.4 Output: Explainability Report

For each predicted protein, the saliency JSON is augmented with:

```json
{
  "UHGP_00001": {
    "GO_ids": ["GO:0004364"],
    "GO_names": ["glutathione transferase activity"],
    "scores": [0.847],
    "structure_source": "alphafold_db",
    "sequence": "MSTDLL...",
    "saliency_maps": [[0.12, 0.88, 0.45, ...]],
    "top_salient_residues": [
      {"position": 45, "amino_acid": "Y", "saliency": 0.88,
       "pfam_domain": "GST_N (PF02798)", "conserved": true,
       "note": "matches catalytic Tyr in GST human (PDB:1AQW)"}
    ],
    "confidence_tier": "high",
    "evidence_note": "Saliency peak at residue 45 overlaps GST_N domain; consistent with known active site"
  }
}
```

**Confidence tiering** (for biologist trust):
- `high`: GCN model, structure from AlphaFold DB, score ≥ 0.5, salient residues in known domain
- `medium`: GCN model, structure from ESM Atlas OR score 0.1–0.5
- `low`: Sequence-only CNN OR score below calibrated threshold
- `uncertain`: Novel protein with no structural homolog and score 0.1–0.3

### 7.5 Calibration

The raw softmax scores from `FuncPredictor` are not calibrated probabilities. Apply **temperature scaling** (post-hoc calibration) using a held-out validation set of UHGP proteins with known GO annotations (from UniProt-reviewed entries or experimental data). This converts scores to calibrated confidence values and reduces overconfidence in the `uncertain` tier.

### 7.6 Visualisation

Retain the existing `viz_gradCAM.py` PyMOL script generator. Add a lightweight HTML report generator (using Jinja2 templates) that renders:
- Per-protein prediction table
- Saliency bar chart over sequence
- Domain layout (coloured blocks)
- Links to GO term pages at AmiGO
- Tier badge and confidence level

This HTML report is self-contained (single file) and can be shared via email without any server infrastructure.

---

## 8. Component 5: Workflow Integration

### 8.1 Output Formats

**Primary: TSV (EggNOG-mapper compatible)**

DeepFRI-meta output mirrors the EggNOG-mapper `.emapper.annotations` format, allowing drop-in replacement in downstream scripts:

```
#query    seed_ortholog    evalue    score    eggNOG_OGs    ...    GOs    EC
UHGP_001  -                -         0.847    -             ...    GO:0004364,GO:0016765    2.5.1.-
UHGP_002  -                -         0.234    -             ...    GO:0003677              -
```

Additional columns specific to DeepFRI-meta: `structure_source`, `confidence_tier`, `top_salient_residues`.

**Secondary: GFF3**

For genome-resolved metagenomics workflows (Prodigal → annotation → assembly):
```
contig1   deepfri-meta   gene   100   400   0.847   +   .   ID=UHGP_001;GO=GO:0004364;EC=2.5.1.-
```

**Tertiary: Parquet**

For large-scale computational analyses: a Parquet file with all predictions and saliency data, readable with pandas or polars. Parquet supports predicate pushdown — useful when querying "all proteins with GO:0016787 score >0.5" from 200K results without loading the full dataset.

### 8.2 Snakemake Integration

Provide a Snakemake module (`deepfri_meta.smk`):

```python
# In user's Snakefile:
module deepfri_meta:
    snakefile: "path/to/deepfri_meta.smk"
    config: {"input_fasta": "proteins.fasta", "ontologies": ["mf", "bp", "cc"], "db_dir": "/data/deepfri_db"}

use rule * from deepfri_meta
```

The module exposes rules: `deepfri_cluster`, `deepfri_structure_lookup`, `deepfri_inference`, `deepfri_saliency`, `deepfri_merge`.

### 8.3 Nextflow DSL2 Module

Provide a Nextflow DSL2 module compatible with nf-core conventions:

```nextflow
include { DEEPFRI_META } from './modules/deepfri_meta/main.nf'

workflow {
    ch_fasta = Channel.fromPath(params.input_fasta)
    DEEPFRI_META(ch_fasta, params.ontology, params.db_dir)
}
```

The module accepts a proteins FASTA channel and emits annotation TSV, saliency JSON, and HTML report channels.

### 8.4 Common Annotation Workflow Positions

DeepFRI-meta slots in after gene prediction and before downstream functional profiling:

```
Raw reads → Assembly (metaSPAdes) → Gene prediction (Prodigal/FragGeneScan)
         → [EggNOG-mapper] + [DeepFRI-meta] + [DIAMOND vs UniRef90]
         → HUMAnN3 pathway analysis
         → Functional profile matrix
```

EggNOG-mapper provides orthology-based GO terms; DeepFRI-meta provides structure-informed GO terms. The two can be merged (union with score-weighted voting) to increase coverage, especially for hypothetical proteins where EggNOG-mapper has no ortholog.

---

## 9. Component 6: Modularity for Future Extension

### 9.1 Architecture for Extensibility

The codebase is refactored into three loosely coupled layers:

**Layer 1 — Feature extraction** (`deepfri_meta.features`):
- `ContactMapExtractor`: abstract base class with implementations `AlphaFoldLookup`, `ESMAtlasLookup`, `ESMFoldPredictor`, `SequenceOnlyPath`.
- `ResidueEncoder`: wraps `seq2onehot` (current) with optional `ESM2Encoder` subclass for protein language model embeddings.

**Layer 2 — Inference** (`deepfri_meta.inference`):
- `GCNPredictor`: ONNX-based batched GCN inference.
- `CNNPredictor`: ONNX-based batched CNN inference.
- Both implement `predict(sequences, contact_maps, ontology) → DataFrame`.

**Layer 3 — Annotation** (`deepfri_meta.annotation`):
- `GradCAMAnnotator`: batched saliency computation.
- `DomainAnnotator`: Pfam/InterPro cross-reference.
- `CalibrationLayer`: temperature scaling.
- `OutputFormatter`: TSV, GFF3, Parquet, HTML.

### 9.2 Protein–Protein Interaction Extension

The modular design explicitly anticipates extension to PPI function prediction. The pathway:

1. **Edge features**: The `ContactMapExtractor` abstraction can be extended to `InteractionMapExtractor`, which takes two protein chains and returns a cross-chain contact map — the direct input needed for GCN-based PPI prediction. This is a natural extension of the existing `MultiGraphConv` layer, which already operates on arbitrary adjacency matrices.

2. **Multi-graph GCN**: The `MultiGraphConv` layer (which computes three normalised adjacency matrices for intra-chain contacts) can be extended to a bipartite graph where nodes are residues from chain A and chain B, and edges are inter-chain contacts. The sum pooling would then be applied separately to each chain subgraph before concatenation and joint function prediction.

3. **Data interface**: A `PPIPredictor` class in `deepfri_meta.inference` accepting `(chain_a_seq, chain_b_seq, inter_chain_contact_map)` tuples, using the same ONNX inference backend.

4. **Input pre-processing**: ESMFold can predict complex structures (via ESMFold-Multimer), providing the inter-chain contact maps needed. Foldseek-Multimer (released 2025) can search against existing complex structure databases for structural homologs of protein pairs.

The key modularity constraint: the inference layer does not depend on how contact maps were produced. Any source of (N×N) and (N×26) tensors can be fed to the GCN. Adding PPI support requires no changes to Layers 2 or 3, only a new `InteractionMapExtractor` in Layer 1.

---

## 10. Testing and Validation

### 10.1 Unit Tests

**Feature extraction tests**:
- `test_seq2onehot_consistency`: verify 26-dim encoding matches expected for all IUPAC codes.
- `test_contact_map_loading`: test `.npz` and `.pdb` and `.pdb.gz` paths from the existing `_load_cmap` logic.
- `test_hdf5_roundtrip`: write a contact map to HDF5, read it back, verify equality.

**Inference tests**:
- `test_onnx_vs_tf_parity`: for 10 test proteins (from `examples/`), compare ONNX Runtime output vs TF `model([A, S])` output; assert max absolute difference < 1e-4.
- `test_batched_vs_sequential`: batch N proteins together; compare per-protein scores with sequential results; assert agreement.
- `test_padding_invariance`: pad a protein's contact map with extra zero rows/columns; verify prediction is unchanged (GCN sum pooling should be zero for padded nodes as long as adjacency is zero).

**End-to-end tests**:
- `test_e2e_fasta`: run `deepfri-meta run` on `examples/pdb_chains.fasta`; verify output TSV contains expected GO terms for 1S3P-A (GO:0005509, calcium ion binding).
- `test_e2e_catalogue`: run on `examples/catalogue_pdb_chains.csv`; verify GCN scores match README expected output within 0.01.

### 10.2 Integration / Benchmark Tests

**Speed benchmarks** (CI-excluded, run manually before release):
- Measure proteins/hour for each hardware tier on a 10K protein subset.
- Assert that ONNX throughput is ≥ 5× faster than TF sequential baseline on CPU.

**Accuracy benchmarks**:
- Use the CAFA3 benchmark dataset (standard protein function prediction benchmark). Run DeepFRI-meta GCN and CNN modes; report protein-centric AUPR and Fmax for MF, BP, CC.
- Compare against original published DeepFRI scores to verify no regression from ONNX conversion.
- For UHGP specifically: use the ~40% of UHGP proteins that have existing functional annotations (EggNOG-mapper annotations as pseudo-ground truth for MF-GO overlap).

### 10.3 Biological Validation

**GO term recall on experimentally characterised gut microbiome proteins**:
- Extract ~1,000 UHGP proteins with experimentally validated UniProt annotations (evidence codes EXP, IDA, IPI, IMP).
- Compare DeepFRI-meta predictions against UniProt ground truth.
- Expected: Fmax ~0.55–0.65 for MF-GO (consistent with published DeepFRI performance).

**Saliency validation**:
- For 20 proteins with known active sites (e.g., gut bacterial enzymes with PDB structures), verify that GradCAM top-5 salient residues include the known catalytic residues.
- Report sensitivity (fraction of known active site residues in top-10% saliency).

**Novel protein characterisation**:
- Select 50 UHGP proteins annotated as "hypothetical protein" by EggNOG-mapper.
- Run DeepFRI-meta GCN with AlphaFold structure lookup.
- Manually review top predictions and saliency reports for biological plausibility.
- Publish findings as a supplementary case study in tool documentation.

### 10.4 Regression Tests

Automated CI (GitHub Actions) runs on every pull request:
- Unit tests on CPU (no GPU in CI).
- End-to-end test with `examples/` data.
- ONNX parity test.
- Output format validation (TSV column schema check).

CI matrix: Python 3.10, 3.11, 3.12 × Ubuntu 22.04, macOS 14 (Apple Silicon).

---

## 11. Resource Requirements and Performance Targets

### 11.1 Minimal Configuration: Biologist's Laptop

**Hardware**: MacBook Pro M2 or equivalent (8-core CPU, 16GB RAM, no discrete GPU).

**Workflow**:
1. `deepfri-meta download --minimal` — downloads models and AlphaFold DB sequence index only (~10GB).
2. MMseqs2 clustering (built-in, CPU): clusters 200K → ~70K representatives in ~20 min.
3. MMseqs2 search vs AlphaFold DB: ~30 min (reads-only, no GPU needed).
4. Structure download and `.npz` conversion: ~2 hr (network-bound).
5. ONNX Runtime CPU inference, batch=4: ~5,000 proteins/hr for GCN (70K reps in ~14 hr), CNN fallback at ~8,000 proteins/hr.
6. Annotation propagation to 200K cluster members: ~5 min.
7. Saliency maps (optional): 2–4× additional time.

**Total wall time**: ~18–24 hours for full 200K annotation with structure lookup.
**Peak RAM**: ~6–8 GB during MMseqs2 search.
**Disk**: ~15 GB for databases, ~2 GB for results.

**Performance target (laptop)**: Complete 200K UHGP annotation in under 24 hours, end-to-end, on a modern 8-core laptop with no GPU.

### 11.2 Full Configuration: HPC Node with GPU

**Hardware**: 1× NVIDIA A100 80GB, 32-core CPU (e.g., AMD EPYC 7543), 256 GB RAM.

**Workflow**:
1. `deepfri-meta download` — downloads full databases (~25GB).
2. MMseqs2 clustering: 200K → ~70K reps in ~5 min (32 threads).
3. MMseqs2 search (32 threads): ~5 min.
4. Structure download: ~30 min (parallel wget, 16 connections).
5. ESMFold de novo for Tier 4 (if enabled): ~2 hr for 10K novel proteins.
6. ONNX Runtime + TensorRT, batch=64: ~50,000 proteins/hr for GCN.
   - 70K representatives: ~1.5 hr.
7. Saliency maps (GradCAM, batched): ~1 hr.
8. Annotation propagation and output: ~5 min.

**Total wall time**: ~4–6 hours end-to-end for 200K proteins (including structure acquisition).
**Peak GPU memory**: ~20 GB (GCN batch 64, avg length 300 residues).
**Peak RAM**: ~32 GB (MMseqs2 database indexing).
**Disk**: ~25 GB databases, ~5 GB results (with saliency JSON).

**Performance target (HPC)**: Complete 200K UHGP annotation with GradCAM in under 8 hours on a single A100 node.

### 11.3 Mid-Range Configuration: Bioinformatician's Workstation

**Hardware**: 1× RTX 4090 (24GB VRAM), 16-core CPU, 64GB RAM.

**Performance target**: Complete 200K annotation (no ESMFold de novo) in under 12 hours.
- Clustering: 10 min. Structure lookup: 1 hr. GCN inference batch=32: 70K reps in ~3 hr. Total: ~6 hr.

---

## 12. Implementation Roadmap

### Phase 1 — Foundation (Weeks 1–4)

**Goal**: Working end-to-end pipeline for sequence-only mode with EggNOG-compatible output.

- [ ] Modernise `setup.py` → `pyproject.toml`; update TF to ≥2.12, fix pinned dependencies.
- [ ] Implement `ONNXPredictor` class with batched inference via length bucketing; verify parity with TF.
- [ ] Implement `CLIApp` using Typer with `run`, `download`, `convert`, `validate` commands.
- [ ] Implement HDF5 contact map store with read/write API.
- [ ] Write unit tests and CI (GitHub Actions).
- [ ] Publish to PyPI as `deepfri-meta` v0.1.0-alpha.

**Deliverable**: `pip install deepfri-meta && deepfri-meta run --input proteins.fasta --no-structure` works for sequence-only annotation with TSV output.

### Phase 2 — Structure Acquisition (Weeks 5–8)

**Goal**: Tiered structure pipeline (Tier 1–3) operational.

- [ ] Implement Tier 1: MMseqs2 vs AlphaFold DB, structure download, `.npz` conversion.
- [ ] Implement Tier 2: MMseqs2 vs ESM Atlas sequence FASTA, contact map extraction.
- [ ] Implement Tier 3: Automatic fallback to CNN for unresolved proteins.
- [ ] Implement MMseqs2 pre-clustering and annotation propagation.
- [ ] Add `structure_source` and `confidence_tier` columns to TSV output.
- [ ] Integration test on 10K UHGP protein subset; validate throughput and accuracy.

**Deliverable**: End-to-end pipeline on a workstation processes 10K proteins in <2 hours with GCN for structure-resolved proteins and CNN fallback for others.

### Phase 3 — Interpretability and Output (Weeks 9–12)

**Goal**: Biologically meaningful output with GFF3, HTML report, Pfam cross-reference.

- [ ] Implement batched GradCAM.
- [ ] Implement Pfam domain mapping via `hmmscan` wrapper.
- [ ] Implement calibrated confidence scoring via temperature scaling.
- [ ] Implement HTML report generator (Jinja2).
- [ ] Implement GFF3 and Parquet output formatters.
- [ ] Write Snakemake module.
- [ ] Benchmark accuracy on CAFA3 and UHGP validation set.

**Deliverable**: `deepfri-meta run --saliency` produces TSV + JSON + HTML report with domain-annotated saliency for all predicted proteins.

### Phase 4 — Scale, Optimisation, and Release (Weeks 13–16)

**Goal**: Full 200K UHGP benchmark; Bioconda package; Nextflow module; documentation.

- [ ] TensorRT integration (GPU deployments).
- [ ] Implement Tier 4 ESMFold de novo (optional, GPU-gated).
- [ ] Full 200K UHGP benchmark; publish performance and accuracy results.
- [ ] Bioconda recipe submission.
- [ ] Docker images (CPU and GPU variants).
- [ ] Nextflow DSL2 module.
- [ ] User documentation (ReadTheDocs): quickstart, API reference, tutorials.
- [ ] v1.0.0 release.

---

## 13. Risk Assessment and Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| AlphaFold DB lookup hit rate too low (<30%) for UHGP | Medium | High | Expand to ESM Atlas search; accept CNN fallback for uncharacterised gut bacteria |
| TF→ONNX conversion fails for MultiGraphConv | Medium | Medium | Test conversion early (Phase 1); fallback to TF inference with `tf.function` tracing |
| ONNX padded-batch predictions diverge from sequential TF | Low | High | Automated parity tests in CI; numerical tolerance enforced at 1e-4 |
| ESMFold de novo too slow on available hardware | High | Low | Tier 4 is optional; sequence-only CNN is sufficient fallback |
| HDF5 corruption under parallel writes | Low | Medium | Use separate per-worker HDF5 files, merge after all workers complete |
| UHGP protein sequences are too short (<30 residues) for GCN | Medium | Low | Filter sequences <30 residues to CNN-only; add `min_length` CLI option |
| Pfam `hmmscan` too slow for 200K proteins | Low | Medium | Use pre-computed InterPro annotations for UHGP if available; parallelize `hmmscan` |
| GradCAM memory overflow for large contact maps (>1000 residues) | Medium | Low | Chunk large proteins; compute GradCAM with `tf.GradientTape` per GO term subset |

---

## 14. Summary of Key Design Decisions

1. **Tiered structure strategy** avoids the false choice between "run AlphaFold on everything" (prohibitively expensive) and "use sequence-only" (leaves information on the table). By leveraging precomputed databases (AlphaFold DB, ESM Atlas), 60–80% of proteins can use the higher-accuracy GCN model.

2. **Clustering before structure lookup** is the single highest-impact optimisation: reducing 200K to 70K unique proteins immediately cuts all downstream compute by ~65%.

3. **ONNX export and length-bucketed batching** address the root bottleneck in the current codebase (sequential protein-by-protein model calls) without modifying the model architecture or re-training.

4. **GradCAM + Pfam cross-reference** transforms an opaque score into a biologically actionable explanation: "this protein was predicted to have glutathione transferase activity because residues 45 and 67 are highly salient — these residues fall within the GST_N domain and match the known catalytic Tyr and Ser positions."

5. **EggNOG-mapper-compatible output** ensures DeepFRI-meta integrates into existing microbiome annotation workflows without requiring any changes to downstream scripts.

6. **Modular feature extraction layer** makes the addition of PPI prediction a matter of implementing a new `InteractionMapExtractor` class, without touching the inference or annotation layers.
