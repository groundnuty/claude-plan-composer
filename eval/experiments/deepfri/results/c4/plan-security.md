# Plan

## DeepFRI Scalability Plan: Metagenomics-Scale Protein Function Prediction

**Target**: Annotate 200K proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog
**Date**: 2026-03-18
**Scope**: Architecture, inference optimization, packaging, interpretability, workflow integration, security

---

## 1. Codebase Analysis: Grounding the Plan

### 1.1 Current Architecture Summary

The existing DeepFRI code (`deepfrier/`) has two prediction modes:

**GCN mode** (structure-aware, higher accuracy):
- Input: Contact map adjacency matrix `A` (NxN float) + one-hot encoded sequence `S` (Nx26)
- Embedding: Dense(1024) on sequence, optionally fused with an LSTM language model via `Add`
- GCN layers: Multiple variants available — `MultiGraphConv`, `GraphConv`, `SAGEConv`, `ChebConv`, `GAT`
- Pooling: `SumPooling` over residue axis → Dense → Dropout
- Output: `FuncPredictor` (Dense → Reshape → Softmax) producing per-GO-term probabilities

**CNN mode** (sequence-only, lower accuracy):
- Input: One-hot sequence `S` (Nx26)
- CNN layers → Dense → FuncPredictor
- Used when no structure is available

**Interpretability** (already implemented):
- `GradCAM` class uses `tf.GradientTape` to compute per-residue saliency maps for each predicted GO term, via a named intermediate layer (`GCNN_concatenate`)

### 1.2 Critical Scalability Bottlenecks Identified in Code

1. **Sequential per-protein inference loop**: `predict_from_catalogue()` and `predict_from_PDB_dir()` call `model([A, S], training=False)` one protein at a time with no batching whatsoever. At 200K proteins this is a serial bottleneck.

2. **Variable-length inputs prevent naive batching**: Contact maps are NxN where N is protein length — no two proteins have the same N. The training code pads to `pad_len=1200` but inference never does this.

3. **Temp file writes during inference**: `_load_cmap()` writes and deletes a temp `.pdb` file for gzipped inputs. Under concurrent load this creates race conditions and I/O pressure.

4. **In-memory accumulation**: `self.data[chain]` stores `[A, S]` tensors in RAM for all proteins — catastrophic at 200K scale (contact maps alone: N=300 average → 300×300×8 bytes × 200K ≈ 144 GB).

5. **TF 2.3.1 dependency**: Pinned to a 4-year-old TensorFlow version — no support for modern hardware (CUDA 12+, ROCm, Apple Silicon), no TF-Lite or SavedModel optimizations.

6. **No checkpointing**: If inference fails at protein 150K, there is no resume capability.

7. **Model loading overhead**: `Predictor.__init__()` loads the full `.hdf5` model once per ontology, serially. For 4 ontologies this is done 4× even if the architecture is shared.

---

## 2. Architecture for Proteins Without 3D Structure

### 2.1 Tiered Inference Strategy

The core problem is that the high-accuracy GCN model requires a contact map, but contact maps require structures. At metagenomics scale, the vast majority of UHGP proteins lack experimental structures. The solution is a **tiered inference pipeline** that maximizes structure coverage without de-novo folding.

```
Input: 200K UHGP protein sequences (FASTA)
        │
        ▼
┌───────────────────────────────────────────────────────┐
│  TIER 0: Structure Database Lookup (~60-70% coverage) │
│  Sources (in priority order):                         │
│  1. AlphaFold2 Database (AFDB) — 200M+ proteins      │
│  2. ESMFold pre-computed structures (EMBL-EBI)        │
│  3. Swiss-Model Repository                            │
│  4. RCSB PDB (experimental)                           │
│                                                       │
│  Method: MMseqs2 sequence search against AFDB         │
│  Threshold: seq identity ≥ 30%, coverage ≥ 70%        │
│  Result: contact maps from matched structures         │
└───────────────────────┬───────────────────────────────┘
                        │ ~30-40% no hit
                        ▼
┌───────────────────────────────────────────────────────┐
│  TIER 1: Protein Language Model Contact Prediction    │
│  (~20-30% of original set)                            │
│                                                       │
│  Method: ESM-2 (Meta) attention maps as pseudo-       │
│  contact maps. ESM-2 3B model attention heads         │
│  correlate strongly with true contacts (APC-          │
│  corrected). No 3D coordinate prediction needed.      │
│  Cost: ~0.1s per protein on CPU (vs. 5-20min for     │
│  AlphaFold2 per protein)                              │
│  Accuracy: sufficient for GCN-level annotation        │
└───────────────────────┬───────────────────────────────┘
                        │ ~10% remaining (short/unusual)
                        ▼
┌───────────────────────────────────────────────────────┐
│  TIER 2: Sequence-Only CNN Model (fallback)           │
│  DeepFRI's built-in CNN mode                         │
│  No contact map required                              │
│  Lower confidence — predictions flagged accordingly   │
└───────────────────────────────────────────────────────┘
```

**Why this works**:
- AlphaFold Database already contains ~200M protein structures including many microbial proteins. UHGP proteins from cultured gut bacteria will have substantial coverage.
- ESM-2 attention maps (specifically the 36-layer 3B model) have been validated as pseudo-contact maps for GCN-based annotation.
- The CNN fallback already exists in DeepFRI — no new model needed.

### 2.2 MMseqs2 Structure Database Search

For Tier 0, use **MMseqs2 `easy-search`** against the AFDB clustered database:

```bash
mmseqs easy-search uhgp_200k.fasta \
    afdb_clusters_rep_seq.fasta \
    uhgp_vs_afdb_hits.tsv \
    /tmp/mmseqs_tmp \
    --min-seq-id 0.30 \
    --cov-mode 0 -c 0.70 \
    --format-output "query,target,pident,qcov,tcov,evalue" \
    --threads 32
```

This search takes ~10-30 minutes for 200K sequences on a modern workstation with 32 cores. The output maps UHGP proteins to AFDB accessions from which pre-computed contact maps can be fetched.

Contact maps from AFDB structures are extracted using C-alpha distances, thresholded at 10Å, and stored as compressed `.npz` files. This avoids full PDB storage — a 300-residue contact map in binary sparse format is ~50 KB vs ~500 KB for the full PDB file.

### 2.3 ESM-2 Attention-Based Contact Maps (Tier 1)

For proteins with no database hit, use ESM-2 to generate pseudo-contact maps:

```python
import esm
import torch

model, alphabet = esm.pretrained.esm2_t36_3B_UR50D()
batch_converter = alphabet.get_batch_converter()
model.eval()

def get_esm2_contacts(sequence, model, batch_converter):
    data = [("protein", sequence)]
    _, _, tokens = batch_converter(data)
    with torch.no_grad():
        results = model(tokens, repr_layers=[36],
                       return_contacts=True)
    # contacts shape: (L, L), values in [0,1]
    contacts = results["contacts"][0].numpy()
    return contacts
```

The contact map returned is directly usable as the `A` input to DeepFRI's GCN — it is already a symmetric probability matrix that can be thresholded at 0.5 to generate a binary adjacency matrix. This approach:
- Requires no structure prediction
- Takes ~1-2 seconds per protein on CPU, ~0.1s on GPU
- Runs entirely offline after model download
- ESM-2 3B model is ~5.5 GB, downloaded once

### 2.4 Contact Map Storage Strategy

**Problem**: 200K contact maps × average 300×300 matrix × float32 = ~72 GB uncompressed.

**Solution**: Sparse binary storage with compression.
- Store only the upper triangle of the binary adjacency matrix (symmetric)
- Use `scipy.sparse.save_npz` (CSR format) — compression ratio ~10-50× for typical contact maps
- Estimated storage: 200K × ~15 KB average = **~3 GB total**
- For the AFDB-lookup pipeline, cache by AFDB ID so shared templates are stored once
- Use a **content-addressed store**: key = SHA-256(sequence) → avoids re-computation for duplicates within UHGP

```
/data/cmaps/
    afdb/          # From AFDB lookup (shared pool, keyed by AFDB ID)
    esm2/          # Generated by ESM-2 (keyed by protein ID)
    index.sqlite   # Maps protein_id → {source, path, tier, identity, coverage}
```

---

## 3. Inference Optimization for 200K+ Proteins

### 3.1 Batched Inference with Padding

The core optimization is implementing proper batched inference. Variable-length contact maps require padding. Looking at the training code, `get_batched_dataset()` pads to `pad_len=1200` for both `cmap` ([pad_len, pad_len]) and `seq` ([pad_len, channels]). The same approach must be applied at inference time.

**Protein length distribution strategy**:
- Sort proteins by length before batching (length-bucketing)
- Group proteins into buckets: [0-150], [151-300], [301-500], [501-1000], [1001+]
- Pad within bucket to bucket maximum — avoids padding short proteins to 1200 for no reason
- Within each bucket, batch size scales inversely with sequence length squared (due to NxN contact map)

```python
# Length bucket → batch size mapping (GPU, 16 GB VRAM)
BATCH_SIZES = {
    (0, 150):   256,
    (151, 300): 64,
    (301, 500): 32,
    (501, 1000): 8,
    (1001, float('inf')): 2,
}
```

### 3.2 TensorFlow Model Export and Optimization

**Export to TF SavedModel** (replaces `.hdf5`):
- SavedModel format supports TF-Serving, TF-Lite conversion, and XLA compilation
- XLA (Accelerated Linear Algebra) JIT compilation provides 2-4× speedup on GPU

```python
@tf.function(
    input_signature=[
        tf.TensorSpec(shape=[None, None, None], dtype=tf.float32, name='cmap'),
        tf.TensorSpec(shape=[None, None, 26], dtype=tf.float32, name='seq'),
    ]
)
def predict_batch(cmap, seq):
    return model([cmap, seq], training=False)
```

**Mixed precision inference** (GPU):
- Enable `tf.keras.mixed_precision.set_global_policy('mixed_float16')` at inference
- Halves VRAM usage, typically 1.5-2× throughput improvement with no accuracy loss for inference

**TensorRT conversion** (for NVIDIA GPUs):
- Convert SavedModel to TensorRT engine for maximum GPU throughput
- Expected 3-5× speedup over standard TF on V100/A100

**ONNX export** (CPU path, laptop):
- Export to ONNX and run with ONNX Runtime on CPU
- ONNX Runtime CPU backend is significantly faster than TF CPU (~2-4×) for inference
- Enables use on systems without CUDA

### 3.3 Parallelism Architecture

```
Input FASTA (200K proteins)
        │
        ▼
┌─────────────────────────────────────────┐
│     Pre-processing worker pool          │
│     (multiprocessing, N_CPU workers)    │
│     - MMseqs2 lookup → contact map      │
│     - ESM-2 fallback contact map        │
│     - One-hot encode sequence           │
│     - Output: (protein_id, A, S, tier)  │
└────────────────┬────────────────────────┘
                 │  Queue (bounded, ~1000 items)
                 ▼
┌─────────────────────────────────────────┐
│     Batching/Bucketing layer            │
│     Groups by length bucket             │
│     Pads to bucket max                  │
│     Yields batches of (A_batch, S_batch)│
└────────────────┬────────────────────────┘
                 │
                 ▼
┌─────────────────────────────────────────┐
│     Inference engine (GPU or CPU)       │
│     DeepFRI GCN/CNN (TF/ONNX)          │
│     One pass per batch                  │
│     Output: Y_hat per ontology          │
└────────────────┬────────────────────────┘
                 │
                 ▼
┌─────────────────────────────────────────┐
│     Post-processing + output writer     │
│     - Threshold predictions (>0.1)      │
│     - Optional GradCAM for flagged      │
│     - Write to Parquet/TSV              │
│     - Checkpoint progress               │
└─────────────────────────────────────────┘
```

### 3.4 Checkpointing and Resume

Current code has no resume capability. Add a SQLite progress database:

```sql
CREATE TABLE progress (
    protein_id TEXT PRIMARY KEY,
    status TEXT,  -- 'pending', 'preprocessed', 'predicted', 'failed'
    tier INTEGER,
    batch_id INTEGER,
    error_msg TEXT
);
```

On restart, skip proteins with `status = 'predicted'`. This allows crash recovery without reprocessing completed work.

### 3.5 Performance Targets

| Configuration | Throughput | Time for 200K | Notes |
|---|---|---|---|
| Laptop (CPU-only, 8 cores) | ~200 proteins/min | ~17 hours | ONNX Runtime, batch=4, sequence-only fallback preferred |
| Workstation (CPU 32 cores + single GPU) | ~2,000 proteins/min | ~1.7 hours | GPU inference, CPU preprocessing |
| HPC node (A100 80GB GPU) | ~10,000 proteins/min | ~20 minutes | TensorRT, large batches |

These assume Tier 0/1 contact maps are pre-computed (which can be parallelized separately).

---

## 4. CLI and Packaging Design

### 4.1 Package Name and Structure

```
deepfri-scale/
├── pyproject.toml          # PEP 517/518, replaces setup.py
├── README.md
├── src/
│   └── deepfri_scale/
│       ├── __init__.py
│       ├── cli.py          # Click-based CLI entry points
│       ├── pipeline.py     # Orchestration
│       ├── preprocess/
│       │   ├── structure_lookup.py   # AFDB/MMseqs2
│       │   ├── esm_contacts.py       # ESM-2 Tier 1
│       │   └── onehot.py
│       ├── inference/
│       │   ├── batch_engine.py       # Batched TF/ONNX inference
│       │   ├── gradcam.py            # Adapted from original
│       │   └── postprocess.py
│       ├── io/
│       │   ├── cmap_store.py         # Content-addressed storage
│       │   ├── progress_db.py        # SQLite checkpointing
│       │   └── output_writer.py      # TSV/Parquet output
│       └── compat/
│           └── deepfri_original.py   # Thin wrapper around original models
├── tests/
└── docker/
    ├── Dockerfile.cpu
    └── Dockerfile.gpu
```

### 4.2 CLI Design

**Primary interface — biologist-friendly, modeled on EggNOG-mapper:**

```bash
# Minimal usage (sequence-only, laptop)
deepfri-annotate --input proteins.fasta --output results/

# Full usage with structure lookup (workstation)
deepfri-annotate \
    --input proteins.fasta \
    --output results/ \
    --ontology mf bp cc ec \
    --use-afdb \
    --afdb-db /data/afdb_mmseqs.db \
    --use-esm2 \
    --threads 16 \
    --gpu

# Resume interrupted run
deepfri-annotate --input proteins.fasta --output results/ --resume

# Just precompute contact maps (can be done in advance)
deepfri-precompute-cmaps --input proteins.fasta --output cmaps/ --threads 32

# View run progress
deepfri-status results/
```

**Key design principles**:
- `--output dir/` creates the directory, writes all outputs there, no filename guessing needed
- `--resume` auto-detects prior progress from SQLite checkpoint
- Sensible defaults: auto-detect GPU, auto-tune batch sizes
- No model config JSON needed — models downloaded automatically on first run to `~/.deepfri/models/`
- Progress bar via `tqdm` or `rich` — biologists expect visual feedback
- `deepfri-annotate --help` explains every option clearly, with example values

### 4.3 Packaging and Installation

```toml
# pyproject.toml
[build-system]
requires = ["hatchling"]
build-backend = "hatchling.build"

[project]
name = "deepfri-scale"
version = "1.0.0"
requires-python = ">=3.9"
dependencies = [
    "numpy>=1.24",
    "biopython>=1.80",
    "click>=8.0",
    "rich>=13.0",
    "tqdm>=4.60",
    "scipy>=1.10",
    "pandas>=2.0",
    "pyarrow>=13.0",         # Parquet output
    "onnxruntime>=1.16",     # CPU inference
]

[project.optional-dependencies]
gpu = [
    "tensorflow>=2.14",
    "tensorrt",
]
esm2 = [
    "fair-esm>=2.0",
    "torch>=2.0",
]
all = ["deepfri-scale[gpu,esm2]"]

[project.scripts]
deepfri-annotate = "deepfri_scale.cli:annotate"
deepfri-precompute-cmaps = "deepfri_scale.cli:precompute_cmaps"
deepfri-status = "deepfri_scale.cli:status"
```

**Installation paths**:
```bash
# Biologist minimal (laptop, CPU-only)
pip install deepfri-scale

# With GPU support
pip install "deepfri-scale[gpu]"

# Full installation
pip install "deepfri-scale[all]"

# Conda (recommended for complex deps)
conda install -c conda-forge -c bioconda deepfri-scale

# Docker (zero-dependency)
docker pull ghcr.io/org/deepfri-scale:latest
docker run -v $(pwd):/data deepfri-scale deepfri-annotate --input /data/proteins.fasta --output /data/results/
```

**Model auto-download** (similar to EggNOG-mapper's database download):
```bash
deepfri-download-models  # One-time setup
# Downloads ~500 MB of pre-trained weights to ~/.deepfri/models/
```

### 4.4 Output Format

Primary output: TSV (compatible with standard bioinformatics tools):
```
#protein_id    go_term       score    go_name                     tier    ontology
UHGP_000001    GO:0005524    0.952    ATP binding                 1       mf
UHGP_000001    GO:0016887    0.831    ATP hydrolysis activity     1       mf
UHGP_000002    GO:0003824    0.412    catalytic activity          2       mf
```

Secondary: Parquet file for programmatic analysis.

Columns `tier` (0=AFDB hit, 1=ESM2 pseudo-contact, 2=sequence-only) and confidence score enable downstream filtering.

---

## 5. Interpretability: Making GCN Predictions Biologically Meaningful

### 5.1 GradCAM Integration at Scale

The original codebase already implements `GradCAM` via `tf.GradientTape` on the `GCNN_concatenate` layer. The limitation is that computing GradCAM for every protein×GO-term combination is computationally expensive and produces output too large for 200K proteins.

**Tiered interpretability strategy**:
1. **Always**: Output prediction score + GO term name + tier
2. **On request** (`--saliency`) or for high-confidence predictions (score > 0.9): Compute GradCAM, output residue-level saliency
3. **Batch GradCAM**: Modify `GradCAM.heatmap()` to process batches — compute gradients for all top-k GO terms in one tape call per batch

### 5.2 Biological Grounding of Saliency Maps

Raw GradCAM residue scores are not directly interpretable. Add a **functional residue annotation layer**:

```
GradCAM saliency map (per-residue scores)
        │
        ▼
Cross-reference with:
├── UniProt active sites & binding sites (via API or local DB)
├── Pfam domain coordinates (via hmmscan)
├── Conservation scores (from MSA if available)
└── Known functional residues from literature (manually curated for top GO terms)
        │
        ▼
Output enriched annotation:
"Residue 147 (His): GradCAM score 0.92 — overlaps with predicted active site
 (UniProt feature: 'Active site' for GO:0016787). Top-5 salient residues
 concentrated in [Pfam: PF00069 Pkinase domain]."
```

**Concrete implementation**:
- Download UniProt functional annotations (active_sites, binding_sites, metal_binding) for SwissProt (~500K entries) as a local lookup table
- For each high-confidence prediction, align the query protein to the closest SwissProt hit (via MMseqs2, already run in Tier 0)
- Map functional residue positions from the SwissProt hit to the query via pairwise alignment
- Report: which salient residues correspond to known functional sites in homologs

### 5.3 Confidence Calibration and Uncertainty

The current threshold of `0.1` (from `self.thresh = 0.1*np.ones(len(self.goterms))`) is extremely low and will produce many false positives. For metagenomics scale:

- Report calibrated probabilities alongside raw scores using Platt scaling (calibration layer trained on a held-out set)
- Add GO term–specific thresholds (molecular functions have different distributions than biological processes)
- Report whether prediction is concordant between GCN and CNN modes when both are available — concordance increases confidence

### 5.4 Visualizations for Biologists

- Per-protein HTML report (opt-in, `--html-report`): protein sequence displayed with residues colored by saliency, GO terms listed with scores, link-out to AmiGO/QuickGO for each term
- Aggregate summary: top-10 GO terms across the entire dataset with protein counts (useful for "what functions does this microbiome have?")

---

## 6. Workflow Integration

### 6.1 Standard Bioinformatics Pipeline Compatibility

The output TSV is designed to slot in alongside:

**EggNOG-mapper** (ortholog-based annotation):
```bash
emapper.py -i proteins.fasta -o eggnog_results
deepfri-annotate --input proteins.fasta --output deepfri_results/
# Merge results for proteins where EggNOG has no ortholog hit
join_annotations.py eggnog_results.tsv deepfri_results/predictions.tsv > combined.tsv
```

**HUMAnN** (functional profiling):
- DeepFRI-scale predictions can supplement HUMAnN's UniRef database lookups for novel microbial proteins not present in UniRef
- Output GO terms can be mapped to MetaCyc pathways (via go2metacyc mapping, distributed as part of HUMAnN)

**Prokka / Bakta** (prokaryotic genome annotation):
- Prokka produces FASTA of predicted CDS proteins
- `deepfri-annotate --input prokka_output.faa --output deepfri_out/` — drop-in
- DeepFRI predictions can be added to the GFF3 file as additional `Dbxref=GO:XXXXXXX` attributes

**Snakemake / Nextflow rules**:

```python
# Snakemake rule
rule deepfri_annotate:
    input:
        fasta = "{sample}/proteins.faa"
    output:
        tsv = "{sample}/deepfri/predictions.tsv",
        done = touch("{sample}/deepfri/.done")
    params:
        outdir = "{sample}/deepfri/",
        threads = config.get("deepfri_threads", 8)
    shell:
        "deepfri-annotate --input {input.fasta} "
        "--output {params.outdir} "
        "--threads {params.threads} "
        "--resume"
```

### 6.2 Nextflow DSL2 Module

Provide a ready-to-use Nextflow module for nf-core compatibility:

```nextflow
process DEEPFRI_ANNOTATE {
    tag "$meta.id"
    label 'process_high'
    container 'ghcr.io/org/deepfri-scale:latest'

    input:
    tuple val(meta), path(fasta)

    output:
    tuple val(meta), path("*.tsv"), emit: predictions
    path "versions.yml",            emit: versions

    script:
    def prefix = task.ext.prefix ?: "${meta.id}"
    """
    deepfri-annotate --input $fasta --output ./ --threads $task.cpus
    mv predictions.tsv ${prefix}_deepfri.tsv
    """
}
```

### 6.3 UHGP-Specific Integration

The UHGP catalog uses specific protein identifiers (e.g., `UHGP-90` clusters). The pipeline should:
- Accept UHGP representative sequence FASTA directly
- Output predictions keyed by UHGP cluster ID
- Support annotation transfer within clusters (if cluster representative is predicted, annotate all members with same GO terms at reduced confidence)

---

## 7. Modularity: Extension to Protein-Protein Interaction (PPI) Features

### 7.1 Architecture Design for Future PPI Integration

The current GCN treats each protein independently. PPI integration requires representing protein interaction graphs. Design the architecture to support this from the start:

**Abstraction layer**: Introduce a `ProteinEncoder` interface:

```python
class ProteinEncoder(ABC):
    """Abstract base class for protein representation modules."""

    @abstractmethod
    def encode(self, sequence: str, contact_map: Optional[np.ndarray]) -> np.ndarray:
        """Returns fixed-dim protein embedding vector."""
        pass
```

Implementations:
- `DeepFRIGCNEncoder`: Current GCN model, extracts embedding from SumPooling layer
- `ESM2Encoder`: ESM-2 mean-pool embedding
- `PPIEncoder`: Future — graph over protein embeddings connected by interaction edges

**For PPI future extension**, the embedding extracted at `SumPooling` (before Dense layers) is the natural attachment point. This 192-dim vector (64+128 from the two GCN layers) represents the protein's structural context and can be:
- Used as node features in a protein-protein interaction graph
- Combined with interaction evidence (STRING DB, co-IP data) via a second GCN layer
- Fine-tuned for complex-level GO term prediction

**Modular plugin system**:
```python
# Future usage
deepfri-annotate \
    --input proteins.fasta \
    --ppi-network string_interactions.tsv \
    --plugin ppi_gcn \
    --output results/
```

The `--plugin` flag loads additional encoder modules without modifying the core pipeline.

---

## 8. Testing and Validation

### 8.1 Correctness Tests

**Unit tests** (pytest):
- Contact map loading: test `.npz`, `.pdb`, `.pdb.gz` inputs and edge cases (single-residue protein, max-length protein)
- One-hot encoding: verify `seq2onehot()` handles all 26 valid characters and raises on invalid
- Batch padding: verify padded batch produces identical predictions to single-protein mode
- GradCAM: verify saliency map has same length as sequence, values in [0,1]

**Integration tests**:
- End-to-end on the 5 proteins provided in `examples/` — verify output matches reference CSV to 4 decimal places
- Resume test: run on 100 proteins, kill after 50, resume, verify all 100 predicted with no duplicates
- Tier routing test: proteins with structure hits go via Tier 0, novel proteins go via Tier 1/2

### 8.2 Accuracy Validation on UHGP

Before full 200K run, validate on a held-out set:

1. **Cross-species validation**: Take 1,000 UHGP proteins with experimentally determined GO annotations from related organisms. Evaluate Fmax (maximum F-score over thresholds) per ontology.

2. **Tier accuracy comparison**: For ~5,000 proteins where all three tiers can be computed, measure Fmax for each tier — quantifies the accuracy cost of the fallback strategy.

3. **Calibration check**: Plot predicted score vs. fraction of true positives — a well-calibrated model should show monotone relationship.

4. **Comparison with EggNOG-mapper**: On proteins with EggNOG hits, compare GO term overlap. High concordance validates that DeepFRI-scale predictions are biologically coherent.

### 8.3 Performance Benchmarks

Automated benchmark script:
```bash
deepfri-benchmark \
    --input benchmark_1k_proteins.fasta \
    --reference benchmark_1k_go_annotations.tsv \
    --config cpu_8core     # or gpu_a100
```

Reports: throughput (proteins/min), peak RAM, peak VRAM, Fmax per ontology, tier distribution.

### 8.4 Regression Tests

CI/CD pipeline (GitHub Actions):
- Run on every PR using the 5 example proteins
- Fail if predictions differ from reference by >0.01 (floating point tolerance)
- Fail if runtime on standard CI runner exceeds 2× baseline (performance regression)

---

## 9. Resource Requirements

### 9.1 Minimal Configuration (Laptop, No GPU)

**Hardware**: 8-core CPU, 16 GB RAM, 50 GB disk
**Software**: `pip install deepfri-scale` (CPU/ONNX only)

**Workflow**:
- Tier 0: MMseqs2 lookup (offline, can use pre-built index) — ~30 min for 200K
- Tier 1: ESM-2 contact maps on CPU — slow for large proteins; use only for Tier 1 proteins <300 residues; others fall to Tier 2
- Inference: ONNX Runtime, batch_size=4, ~200 proteins/min
- **Total wall time for 200K**: ~18 hours (overnight run)
- **Peak RAM**: ~8 GB (ONNX model ~500 MB + batch buffers)
- **Disk**: ~5 GB (contact maps) + ~2 GB (output)

**Recommendation**: Run with `--tier-limit 2` to skip ESM-2 on CPU for fastest results. Accept lower accuracy for Tier 2 proteins.

### 9.2 Full Configuration (HPC/Workstation with GPU)

**Hardware**: 32-core CPU, 64 GB RAM, 500 GB fast NVMe, 1× A100 80 GB (or V100 16 GB)
**Software**: `pip install "deepfri-scale[all]"`, CUDA 12+

**Workflow**:
- Pre-computation (1 time): MMseqs2 AFDB search (all 200K) — 30 min on 32 cores
- ESM-2 contact maps (GPU): ~1,500 proteins/min for remaining Tier 1 proteins
- Inference (GPU, TF with XLA): ~5,000-10,000 proteins/min
- **Total wall time for 200K**: ~30-60 minutes
- **Peak RAM**: ~32 GB (ESM-2 model + input buffers)
- **Peak VRAM**: ~20 GB (DeepFRI GCN large batches)
- **Disk**: ~5 GB (contact maps) + ~2 GB (output) + ~50 GB (AFDB MMseqs2 index, downloaded once)

---

## 10. Security, Integrity, and Access Control

### 10.1 Attack Surface Analysis

The following attack surfaces were identified by examining the codebase:

#### 10.1.1 Model Loading — Arbitrary Code Execution (HIGH RISK)

**Finding**: `Predictor._load_model()` calls:
```python
self.model = tf.keras.models.load_model(self.model_prefix + '.hdf5', ...)
```
The `--model_config` CLI argument directly controls `model_prefix`. An attacker who can supply a malicious `.hdf5` file can achieve **arbitrary code execution**, because TensorFlow's HDF5 loading can execute Python lambdas and custom layer `__init__` code embedded in the model.

**Risk**: If a biologist downloads a "pre-trained model" from an untrusted source and runs it, full system compromise is possible.

**Mitigations**:
- Distribute models via a signed, verified channel only (e.g., GitHub Releases with SHA-256 checksums published separately)
- Implement checksum verification before model loading:
  ```python
  def verify_model_checksum(model_path: str, expected_sha256: str) -> None:
      actual = hashlib.sha256(open(model_path, 'rb').read()).hexdigest()
      if actual != expected_sha256:
          raise SecurityError(f"Model checksum mismatch for {model_path}")
  ```
- Ship checksums in the package itself (`deepfri_scale/checksums.json`), not only in the download location
- Convert models to ONNX format — ONNX Runtime is sandboxed and cannot execute arbitrary Python
- Do **not** accept `--model_config` as a user-facing argument in the scaled CLI; models are managed internally

#### 10.1.2 Path Traversal via User-Supplied Filenames (MEDIUM RISK)

**Finding**: `load_catalogue()` reads a CSV file and constructs file paths directly from its contents:
```python
path = line[1].strip()
chain2path[pdb_chain] = path
```
If the catalogue CSV contains `../../etc/passwd` as a path, the code will attempt to open it.

**Mitigation**:
- Validate all paths against an allowlist of input directories before opening:
  ```python
  def safe_open(path: str, base_dir: str) -> str:
      resolved = os.path.realpath(path)
      base = os.path.realpath(base_dir)
      if not resolved.startswith(base):
          raise SecurityError(f"Path traversal attempt: {path}")
      return resolved
  ```
- Use `pathlib.Path` for all path operations and never concatenate strings directly

#### 10.1.3 Temp File Race Condition (LOW-MEDIUM RISK)

**Finding**: For gzipped PDB files, `_load_cmap()` writes to a temp file:
```python
rnd_fn = "".join([secrets.token_hex(10), '.pdb'])
with gzip.open(filename, 'rb') as f, open(rnd_fn, 'w') as out:
    out.write(f.read().decode())
D, seq = load_predicted_PDB(rnd_fn)
os.remove(rnd_fn)
```
The file is written in the current working directory. In a multi-user HPC environment, the CWD may be world-readable. The file is not opened with restricted permissions (mode `0o600`).

**Mitigation**:
- Use `tempfile.NamedTemporaryFile(mode='w', suffix='.pdb', delete=False, dir='/tmp')` with `os.chmod(tf.name, 0o600)` immediately after creation
- Or better: avoid temp files entirely — parse the gzipped PDB in memory using `io.StringIO`

#### 10.1.4 Input Validation — Sequence Injection (LOW RISK)

**Finding**: `seq2onehot()` iterates `embed_x = [vocab_embed[v] for v in seq]`. If `v` is not in `vocab_embed`, Python raises a `KeyError` that propagates as an unhandled exception, crashing the process and losing all progress.

In a web API or automated pipeline context, a malformed FASTA could be a denial-of-service vector.

**Mitigation**:
- Validate sequences before processing: `assert all(c in VALID_AMINO_ACIDS for c in seq)`
- Map unknown characters to `'X'` (already in the vocabulary) with a warning, rather than crashing
- Enforce maximum sequence length (e.g., 5,000 residues) to prevent memory exhaustion from adversarially long inputs

#### 10.1.5 FASTA File Parsing — Billion Laughs / ZIP Bomb Analog (LOW RISK)

Large FASTA files with millions of entries or individual sequences of extreme length (100K+ residues) can cause memory exhaustion. The current `load_FASTA()` loads the entire file into memory.

**Mitigation**:
- Stream FASTA entries using a generator (BioPython's `SeqIO.parse` is already a generator — do not collect all entries into a list before processing)
- Set a hard limit on sequence length (configurable, default 5,000)
- Set a hard limit on total file size before opening

#### 10.1.6 Dependency Supply Chain (MEDIUM RISK)

The original `setup.py` pins extremely old versions (`tensorflow-gpu==2.3.1`, `numpy==1.18.5`) that contain known CVEs. Updating to current versions fixes these but introduces a different risk: dependency confusion attacks if any package name is squatted.

**Mitigation**:
- Pin dependencies with hashes in `requirements.txt` (using `pip-compile --generate-hashes`)
- Use a `pyproject.toml` with minimum version bounds, not exact pins, in the distributed package
- Run `pip audit` in CI to detect known vulnerable dependencies
- Use a private PyPI mirror or artifact registry (Artifactory, AWS CodeArtifact) in institutional deployments to avoid supply-chain attacks

#### 10.1.7 External Network Requests (MEDIUM RISK)

The pipeline fetches structures from AFDB, SwissProt, and downloads model weights. These external requests:
- May leak protein sequences to third parties (privacy concern for unpublished microbiome data)
- May be intercepted (MITM) if not using TLS with certificate pinning

**Mitigations**:
- All external requests use HTTPS with standard certificate validation (never `verify=False`)
- Provide `--offline` mode that disables all network requests — all data must be pre-staged
- For clinical/sensitive microbiome samples, document that sequence data is sent to external servers for structure lookup; offer a fully offline alternative using locally-installed AFDB mirror
- Log all external requests (URL, timestamp) for audit trail

#### 10.1.8 UHGP Data Handling — Clinical/Research Data (MEDIUM RISK)

If UHGP protein sequences derive from human gut microbiome samples, they may be considered sensitive research data subject to data use agreements. The pipeline itself does not store patient-linkable data (it processes protein sequences, not metadata), but:

**Risk**: Protein sequences + sample IDs in the same file could be re-linked to donors in a de-anonymization attack.

**Mitigations**:
- Accept input FASTA with anonymized sequence IDs only — strip sample metadata before processing
- Do not log protein sequences to disk (progress DB stores only protein ID and status, not sequence)
- Provide a `--no-log-sequences` flag (default: on) that ensures sequences never appear in log files
- If using a database backend, ensure sequences are hashed for the content-addressed cmap store, not stored in plaintext

### 10.2 Integrity Controls

**Model integrity**: All distributed model files must be accompanied by SHA-256 checksums verified at load time (see §10.1.1).

**Output integrity**: Append an MD5 checksum to the output TSV header line for verification:
```
#deepfri-scale v1.0.0 | input_sha256=a3f2... | n_proteins=200000 | timestamp=2026-03-18T19:00:00Z
```

**Reproducibility**: Log the full invocation command, software version, and model checksums to a `.deepfri-run.log` in the output directory. This ensures the run is reproducible and auditable.

### 10.3 Authentication and Access Control

The tool runs as a local CLI application without authentication, which is appropriate for its use case. However:

**HPC/multi-user environments**:
- Output directories should be created with mode `0o750` (not world-readable)
- The contact map store (SQLite + npz files) should have appropriate filesystem permissions
- If running as a batch job (SLURM/PBS), ensure the job runs under the user's own account, not a shared service account

**Web API deployment** (if wrapping in a future REST interface):
- Require API key authentication — no anonymous access
- Rate-limit requests per API key to prevent denial-of-service
- Run inference in an isolated subprocess or container — never execute model loading in the API process directly
- Sanitize all file paths — never expose internal filesystem paths in API responses
- Validate all uploaded FASTA files against a size limit (e.g., 100 MB) and sequence count limit before processing

### 10.4 Accountability and Audit Trail

Every annotation run should produce:
```
results/
├── predictions.tsv            # Main output
├── predictions.parquet        # Programmatic output
├── run_manifest.json          # Full audit record
└── .deepfri-progress.sqlite   # Checkpoint DB (deletable after run)
```

`run_manifest.json` contains:
```json
{
  "deepfri_scale_version": "1.0.0",
  "run_timestamp": "2026-03-18T19:00:00Z",
  "input_file": "uhgp_200k.fasta",
  "input_sha256": "a3f2b1...",
  "n_proteins_input": 200000,
  "n_proteins_predicted": 199847,
  "n_proteins_failed": 153,
  "model_checksums": {
    "mf_gcn": "sha256:d4e5f6...",
    "bp_gcn": "sha256:...",
    "cc_gcn": "sha256:...",
    "ec_gcn": "sha256:..."
  },
  "tier_distribution": {"0": 141000, "1": 43000, "2": 16000},
  "command": "deepfri-annotate --input uhgp_200k.fasta ...",
  "cli_version_hash": "git:abc123"
}
```

This supports scientific reproducibility (rerun with same inputs produces same outputs) and institutional audit requirements.

### 10.5 Summary of Security Concerns by Severity

| Issue | Severity | Mitigation |
|---|---|---|
| HDF5 model loading → arbitrary code exec | HIGH | Checksum verification + ONNX conversion |
| Path traversal via catalogue CSV | MEDIUM | Path validation against allowlist |
| Old TF dependencies with CVEs | MEDIUM | Dependency update + `pip audit` in CI |
| External requests leaking sequences | MEDIUM | `--offline` mode + audit logging |
| Clinical data de-anonymization risk | MEDIUM | Accept anonymized IDs only; no sequence logging |
| Temp file world-readable on HPC | LOW-MEDIUM | `tempfile` with restricted permissions |
| No input length validation → DoS | LOW | Length limits + streaming FASTA |
| `KeyError` on invalid amino acids → crash | LOW | Input validation + graceful handling |

---

## 11. Implementation Roadmap

### Phase 1 — Foundation (Weeks 1-4)

- [ ] Refactor Predictor to support batched inference with length-bucketed padding
- [ ] Implement checkpointing via SQLite progress DB
- [ ] Export models to ONNX; validate predictions match TF reference to 4 decimal places
- [ ] Fix all security issues from §10 (model checksums, path validation, temp files, input validation)
- [ ] Replace `setup.py` with `pyproject.toml`; update dependencies off TF 2.3.1
- [ ] Basic `deepfri-annotate` CLI with Click

### Phase 2 — Structure Pipeline (Weeks 5-8)

- [ ] MMseqs2 AFDB lookup pipeline (Tier 0)
- [ ] ESM-2 contact map generation (Tier 1)
- [ ] Content-addressed contact map store (SQLite index + compressed npz)
- [ ] Parallel preprocessing worker pool

### Phase 3 — Scale and Performance (Weeks 9-12)

- [ ] TF SavedModel with XLA + mixed precision
- [ ] TensorRT conversion (GPU path)
- [ ] Benchmark on 10K, 100K, 200K protein sets; validate against reference annotations
- [ ] Docker images (CPU and GPU)

### Phase 4 — Interpretability and Integration (Weeks 13-16)

- [ ] Batch GradCAM
- [ ] UniProt active site cross-referencing
- [ ] Snakemake/Nextflow modules
- [ ] HTML report generator
- [ ] Documentation, tutorials, example datasets

### Phase 5 — Validation and Release (Weeks 17-20)

- [ ] Full UHGP 200K annotation run; publish results
- [ ] Comparison with EggNOG-mapper on shared proteins
- [ ] Fmax evaluation across all ontologies and tiers
- [ ] User testing with 3-5 microbiome researchers
- [ ] PyPI and Bioconda release

---

## 12. Key Design Decisions Summary

| Decision | Choice | Rationale |
|---|---|---|
| Structure source for novel proteins | AFDB lookup → ESM-2 contacts → sequence-only | Maximizes coverage without de-novo folding cost |
| Contact map storage | Sparse binary NPZ, content-addressed | 10-50× compression vs. dense; deduplication |
| Inference batching | Length-bucketed padding | Enables GPU batching while minimizing padding waste |
| Model format | ONNX (CPU) + TF SavedModel/TensorRT (GPU) | Maximum hardware compatibility |
| CLI design | Click + auto-detect GPU + model auto-download | EggNOG-mapper usability model |
| Interpretability | GradCAM + UniProt cross-reference | Grounds AI predictions in known biology |
| Security priority | Model checksum + ONNX (no arbitrary exec) | Highest-risk vector closed first |
| Output format | TSV + Parquet + manifest JSON | Drop-in for existing bioinformatics pipelines |
| PPI extension point | ProteinEncoder abstraction at SumPooling | Natural attachment point for future GNN over PPI graph |
