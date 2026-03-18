# Merged Plan

# DeepFRI Scalability Plan: Metagenomics-Scale Protein Function Annotation for the UHGP Catalog

**Target**: Annotate 200,000 proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog
**Date**: 2026-03-18
**Reference implementation**: DeepFRI (Gligorijević et al., *Nature Communications* 2021); Metagenomic-DeepFRI (Szczerbiak et al., *mSystems* 2023)

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Codebase Audit: Current Bottlenecks](#2-codebase-audit-current-bottlenecks)
3. [Five-Tier Structure Resolution Cascade](#3-five-tier-structure-resolution-cascade)
4. [Contact Map Storage Strategy](#4-contact-map-storage-strategy)
5. [Inference Optimization](#5-inference-optimization)
6. [CLI and Packaging Design](#6-cli-and-packaging-design)
7. [Interpretability Framework](#7-interpretability-framework)
8. [Workflow Integration](#8-workflow-integration)
9. [Modular Architecture and Extensibility](#9-modular-architecture-and-extensibility)
10. [Testing and Validation](#10-testing-and-validation)
11. [Resource Requirements and Performance Targets](#11-resource-requirements-and-performance-targets)
12. [Implementation Roadmap](#12-implementation-roadmap)
13. [Key Design Decisions and Rationale](#13-key-design-decisions-and-rationale)
14. [References](#14-references)

---

## 1. Executive Summary

DeepFRI is a Graph Convolutional Network (GCN) that predicts Gene Ontology (GO) terms and Enzyme Commission (EC) numbers from protein sequence and 3D contact maps. Its original design targets individual proteins or small batches. Scaling to 200K gut microbiome proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog requires solving five coupled problems simultaneously: structure availability, inference throughput, storage efficiency, end-user accessibility, and prediction interpretability.

This plan proposes **deepfri-meta** — a production-ready annotation pipeline that:

- Resolves the structure bottleneck through a **five-tier structure cascade** (PDB → AlphaFold DB → Foldseek structural → ESMFold → CNN fallback), maximizing GCN coverage without prohibitive de novo folding
- Accelerates inference via **ONNX Runtime with FP16 mixed-precision and parallel ontology streams**, achieving 8 hours on a biologist's laptop and 90 minutes on 4×A100 HPC
- Compresses structural data via **FoldComp databases** (source) and **sparse COO + uint8 packbits** (derived), keeping working-set disk under 5 GB
- Delivers a `pip install deepfri-meta` tool with a single `annotate` command modeled on EggNOG-mapper, including `--dry-run`, `--resume`, and sensible defaults
- Provides biologically grounded **multi-method saliency** (GradCAM + Excitation Backpropagation + PGExplainer consensus) cross-referenced with UniProt active sites, Pfam domains, and evolutionary conservation, with honest uncertainty tiers
- Integrates natively into Snakemake, Nextflow (nf-core-compatible), and Galaxy workflows
- Is architected via `FeatureProvider` and `PredictorBackend` plugin interfaces for future protein–protein interaction (PPI) extension without core changes

The 200K UHGP proteins can be fully annotated in under 8 hours on a laptop and under 90 minutes on a 4×A100 HPC node.

---

## 2. Codebase Audit: Current Bottlenecks

### 2.1 DeepFRI Architecture

The model has three stages:

1. **Sequence encoder**: A bidirectional LSTM pre-trained on UniProt sequences. Produces per-residue feature vectors (512-dim) encoding evolutionary context without alignment.
2. **GCN layers**: 2–3 stacked graph convolutional layers (`MultiGraphConv`, `GraphConv`, `SAGEConv`, `ChebConv`, `GAT`) operating on the Cα–Cα contact graph (threshold ≤ 10 Å). A `SumPooling` layer collapses the residue-level representation to a single protein-level vector.
3. **Function classifier**: Dense → `FuncPredictor` (sigmoid outputs per GO term/EC number). Four separate models cover MF, BP, CC, and EC independently.

**Fallback mode**: When no contact map is available, a CNN branch (`deepfrier/DeepCNN.py`) performs sequence-only prediction — lower accuracy but always available.

**Interpretability**: The `GradCAM` class hooks into the `GCNN_concatenate` layer via `tf.GradientTape` to produce per-residue importance scores per GO term. `viz_gradCAM.py` generates PyMOL scripts from these scores.

### 2.2 Bottlenecks at Scale

| Bottleneck | Root Cause | Impact at 200K Scale |
|------------|-----------|----------------------|
| Serial inference | `for` loop in `predict_from_PDB_dir`: one protein, one model call | 2–10 s/protein on CPU → 5–28 days for 200K |
| No batching | Variable N×N contact maps, no length binning | 100% GPU idle between single-protein calls |
| Structure dependency | GCN requires Cα contact map; ~40–60% UHGP proteins lack known structures | Up to 60% proteins fall to lower-accuracy CNN path without a strategy |
| Inefficient storage | float64 N×N distance matrices in `.npz`; 500-aa protein = 2 MB | 400 GB for 200K proteins |
| Stale dependencies | `tensorflow-gpu==2.3.1`, `numpy==1.18.5` (2020); no `pyproject.toml`, no CLI entry point | Blocked installation on any modern system |
| Serial model loading | Four `.hdf5` models loaded separately per ontology | 2–8 s overhead per protein at scale |
| GradCAM not batched | Per-GO-term backward passes, one protein at a time | 50 terms × 200K proteins × ~50 ms = impractical |

---

## 3. Five-Tier Structure Resolution Cascade

This is the most critical architectural decision. De novo AlphaFold2 structure prediction for 200K proteins is infeasible (~10 min/protein on GPU = ~33,000 GPU-hours). The five-tier cascade maximizes structural coverage via lookup before resorting to de novo prediction.

### 3.1 Cascade Architecture

```
200K UHGP proteins (FASTA)
        │
        ▼
┌─────────────────────────────────────────────────────────────────────┐
│ TIER 1: PDB experimental structure lookup                           │
│   Tool: MMseqs2 vs PDB100 (FoldComp-PDB, ~8 GB)                    │
│   Threshold: ≥50% identity, ≥80% coverage, E ≤ 1e-5               │
│   Expected coverage: ~2–5% of UHGP (~5K proteins)                  │
│   Output: Highest-confidence GCN predictions                        │
└──────────────────────────┬──────────────────────────────────────────┘
                           │ No hit
                           ▼
┌─────────────────────────────────────────────────────────────────────┐
│ TIER 2: AlphaFold DB lookup                                         │
│   2a: FoldComp-AF-SwissProt (2.9 GB) — threshold: ≥30% id, ≥80% cov│
│   2b: FoldComp-AF-TrEMBL (1.1 TB; on-demand) — threshold: ≥25% id  │
│   Tool: MMseqs2 easy-search with FoldComp random-access decompression│
│   Expected coverage: ~50% of UHGP (~100K proteins, cumulative)      │
│   Note: structures retrieved per-protein via EBI AlphaFold API      │
│          when full TrEMBL mirror is unavailable [Source: variant-1] │
└──────────────────────────┬──────────────────────────────────────────┘
                           │ No hit
                           ▼
┌─────────────────────────────────────────────────────────────────────┐
│ TIER 3: Foldseek structural neighbor search                         │
│   Tool: Foldseek vs AFDB-Proteomes clusters (structural alphabet)   │
│   For proteins where sequence identity <30% but structural homologs  │
│   may exist (convergent evolution, remote homologs)                 │
│   TM-score threshold: ≥0.5; identity threshold: ≥20%               │
│   Expected additional coverage: ~10% of UHGP (~20K proteins)        │
│   Validation: Foldseek matches also validate ESMFold predictions    │
└──────────────────────────┬──────────────────────────────────────────┘
                           │ No hit
                           ▼
┌─────────────────────────────────────────────────────────────────────┐
│ TIER 4: ESMFold de novo structure prediction (GPU-gated, optional)  │
│   Applied to proteins: length <600 aa AND pLDDT >70 after folding   │
│   Speed: ~1–2 s/protein on GPU; ~30 s on CPU                        │
│   Budget: up to ~20K proteins in full HPC mode                      │
│   Structures stored as binary contact maps only (no PDB retained)   │
│   pLDDT <70 → routed to Tier 5 with a warning                      │
│   Expected additional coverage: ~7–8% of UHGP                       │
└──────────────────────────┬──────────────────────────────────────────┘
                           │ No structure (pLDDT <70, too long, no GPU)
                           ▼
┌─────────────────────────────────────────────────────────────────────┐
│ TIER 5: Sequence-only CNN fallback (always available)               │
│   Existing DeepFRI CNN branch (predict_from_fasta path)             │
│   Optional upgrade: ESM-2 (650M) per-residue embeddings replace     │
│                    LSTM encoder for improved accuracy on novel seqs  │
│   Coverage: all remaining (~30% of UHGP, ~60K proteins)             │
│   Output flagged: structure_tier=5, saliency_confidence=NA          │
└─────────────────────────────────────────────────────────────────────┘
```

### 3.2 Expected Coverage for 200K UHGP Proteins

| Tier | Method | Expected Coverage | Cumulative |
|------|--------|-------------------|-----------|
| 1 | PDB experimental | ~5K (2.5%) | 2.5% |
| 2 | AlphaFold DB | ~100K (50%) | 52.5% |
| 3 | Foldseek structural | ~20K (10%) | 62.5% |
| 4 | ESMFold de novo | ~15K (7.5%) | 70% |
| 5 | Sequence-only CNN | ~60K (30%) | 100% |

### 3.3 Contact Map Transfer Protocol

When a structural template is found (Tiers 1–3), the contact map is transferred using pairwise sequence alignment:

1. **PyOpal** (SIMD-accelerated Smith-Waterman) aligns query to template sequence
2. Template Cα coordinates are decompressed on-the-fly from FoldComp (6 ms/protein) [Source: variant-2]
3. Aligned residue positions are used to map template Cα distances to query positions
4. Binary contact matrix computed at threshold ≤ 10 Å over aligned positions
5. Insertion residues in query (no template coverage) receive zero rows/columns
6. **Quality filter**: alignment coverage <60% OR identity <20% → route to Tier 5, warn user with `structure_confidence: LOW`

### 3.4 Storage Architecture for Structural Data

**Source databases** (accessed via FoldComp random-access; no full extraction needed):

| Database | Compressed Size | Access |
|----------|----------------|--------|
| FoldComp-PDB | ~8 GB | Always local |
| FoldComp-AF-SwissProt | 2.9 GB | Always local |
| FoldComp-AF-TrEMBL | 1.1 TB | On-demand / HPC only |
| FoldComp-ESMatlas-HQ | 114 GB | Optional (novel microbiome) |

**Derived contact map cache** (stored locally per run):

- Format: sparse COO matrices (scipy) compressed as `.npz`
- Further compression: `numpy.packbits` on binary adjacency → 8× reduction [Source: variant-1]
- Index: SQLite database mapping `SHA256(sequence) → npz_path` for deduplication
- Two-level caching: in-memory LRU (2 GB, configurable) for hot proteins + on-disk sparse COO for persistence
- Size: ~1–5 GB for 200K proteins (vs 400 GB with original float64 format)

**On-demand retrieval alternative** (laptop mode without full TrEMBL mirror): [Source: variant-1]
- For Tier 2 matches, retrieve structures on-demand via EBI AlphaFold API: `https://alphafold.ebi.ac.uk/api/prediction/{uniprot_accession}`
- Extract contact map immediately; discard raw coordinates
- Cache derived contact maps locally

---

## 4. Contact Map Storage Strategy

### 4.1 Compression Comparison

| Format | Size (500-aa protein) | 200K proteins |
|--------|----------------------|---------------|
| float64 distance matrix (original) | 2.0 MB | 400 GB |
| float32 distance matrix | 1.0 MB | 200 GB |
| sparse COO (scipy CSR + npz) | ~0.005 MB | 1 GB |
| uint8 binary + packbits | 0.003 MB | 0.6 GB |

The model uses only `A = np.double(D < cmap_thresh)` — a binary matrix. Store only the binary adjacency as uint8 with `numpy.packbits` for 8× further compression. The SHA256 of the amino acid sequence serves as the content-addressable cache key, enabling deduplication across any two proteins with identical sequences.

### 4.2 No Permanent Storage of Full PDB Structures

Full PDB/CIF files are never written to disk during annotation. FoldComp databases are queried and structures decompressed into memory transiently. This keeps disk footprint under 5 GB for a full UHGP working set (databases excluded from this estimate).

---

## 5. Inference Optimization

### 5.1 TensorFlow → ONNX Conversion

The trained DeepFRI `.hdf5` models are converted once using `tf2onnx`:

```bash
python -m tf2onnx.convert \
  --keras trained_models/deepfri_mf_gcn.hdf5 \
  --output models/deepfri_mf_gcn.onnx \
  --opset 17
```

All six models (GCN × 3 ontologies + CNN × 3 ontologies; EC handled separately) are converted. Custom Keras layers (`MultiGraphConv`, `GraphConv`, `SumPooling`, `FuncPredictor`, `ChebConv`, `SAGEConv`, `GAT`) map cleanly to standard ONNX ops (`MatMul`, `BatchMatMul`, `ReduceSum`) and do not require custom op registration.

Converted ONNX models are distributed via HuggingFace Hub (~800 MB total). TensorFlow is **not required at runtime**.

**Runtime auto-detection**:
```python
# Automatically selects best available execution provider
providers = auto_detect_providers()
# → CUDAExecutionProvider (NVIDIA GPU)
# → CoreMLExecutionProvider (Apple Silicon)
# → CPUExecutionProvider (fallback)
```

**Additional GPU optimization** (optional):
```bash
# TensorRT FP16 compilation (NVIDIA only)
trtexec --onnx=deepfri_mf_gcn.onnx --saveEngine=deepfri_mf_gcn.trt --fp16
```

**CPU optimization**:
```python
from onnxruntime.quantization import quantize_dynamic
quantize_dynamic("deepfri_mf_gcn.onnx", "deepfri_mf_gcn_int8.onnx")
# ~3-4× speedup over FP32 TF on CPU with <1% accuracy drop
```

### 5.2 Dynamic Batching with Length Bucketing

The core challenge is variable-length N×N contact maps. Batching strategy:

1. **Sort all proteins by sequence length** before inference
2. **Assign to length bins**: [0–150], [151–300], [301–500], [501–800], [800+]
3. **Within each bin**: pad contact maps and sequences to `max_len` of the bin
4. **Batch size scales inversely with length**:

| Hardware | ≤150 aa | 151–300 | 301–500 | 501–800 | >800 aa |
|----------|---------|---------|---------|---------|---------|
| Laptop CPU (16 GB) | 32 | 16 | 8 | 4 | 1 |
| Workstation GPU (24 GB) | 256 | 128 | 64 | 32 | 8 |
| HPC A100 (80 GB) | 512 | 256 | 128 | 64 | 16 |

The `SumPooling` layer aggregates over residues; zero-padded rows contribute nothing to graph convolution output (zero rows in adjacency matrix have zero degree, nullified by normalization). Padding is numerically safe.

### 5.3 Parallel Ontology Inference

All four ONNX models (MF, BP, CC, EC) are loaded once at startup and run in parallel:

- **GPU mode**: 4 concurrent CUDA streams (one per model), 2× throughput vs sequential
- **CPU mode**: 4 concurrent ONNX sessions via `ThreadPoolExecutor`, uses all available cores
- Models share the same embedding representations — LSTM encoder output is computed once per protein and reused across all four models

### 5.4 Pipeline Parallelism Architecture

```
┌────────────────────────────────────────────────────────────────────┐
│                   PIPELINE THREAD ARCHITECTURE                     │
│                                                                    │
│  [Structure Resolution Workers]                                    │
│   N_CPU threads (MMseqs2 + PyOpal + FoldComp decomp)              │
│         │                                                          │
│         ▼ (bounded queue, 10K items)                               │
│  [Contact Map Cache Workers]                                       │
│   Check LRU → load sparse COO → pad → enqueue batch              │
│         │                                                          │
│         ▼                                                          │
│  [Inference Workers]                                               │
│   GPU: 4 CUDA streams (1 per ontology, parallel)                  │
│   CPU: 4 ONNX sessions (1 per ontology, ThreadPoolExecutor)        │
│         │                                                          │
│         ▼ (async)                                                  │
│  [Output Writers]                                                  │
│   Async append to TSV/Parquet; never blocks inference             │
└────────────────────────────────────────────────────────────────────┘
```

### 5.5 Checkpointing and Memory Management

- Progress tracked in SQLite (`{output_dir}/.deepfri_progress.db`)
- Each protein result written atomically: predict → write → mark done
- `--resume` skips already-completed proteins — safe to interrupt and restart
- Chunked processing: input FASTA split into 10,000-protein chunks internally [Source: variant-3]
  - Peak RAM ≤ 8 GB per chunk (manageable on any hardware tier)
  - Enables HPC job array distribution (one SLURM job per chunk)
  - Merge step consolidates chunk outputs at completion

---

## 6. CLI and Packaging Design

### 6.1 Design Philosophy

Target users are microbiome researchers familiar with EggNOG-mapper and HUMAnN. They expect:
- `pip install` simplicity — no Conda mandatory, no Docker required
- A single command that takes FASTA and produces a table, with no structural biology knowledge needed
- Sensible defaults for laptop use; explicit flags for HPC power users
- Clear progress, ETA, and resource estimation before committing to a long run

### 6.2 Package Structure

```
deepfri-meta/
├── pyproject.toml              # PEP 517/518; replaces setup.py
├── src/
│   └── deepfri_meta/
│       ├── __init__.py
│       ├── cli.py              # Click-based CLI entry points
│       ├── pipeline.py         # Orchestration logic
│       ├── structure/
│       │   ├── resolver.py     # Five-tier cascade logic
│       │   ├── foldcomp.py     # FoldComp interface (decomp, LRU cache)
│       │   ├── foldseek.py     # Tier 3 structural search
│       │   ├── esmfold.py      # Tier 4 de novo prediction wrapper
│       │   └── transfer.py     # Contact map transfer via PyOpal
│       ├── inference/
│       │   ├── engine.py       # ONNX inference engine + batch runner
│       │   ├── batching.py     # Length-bin bucketing, padding
│       │   ├── runtime.py      # Provider auto-detection, quantization
│       │   └── models.py       # Model loading, HuggingFace download
│       ├── interpret/
│       │   ├── gradcam.py      # GradCAM (ONNX-compatible)
│       │   ├── excitation_bp.py# Excitation backpropagation
│       │   ├── pgexplainer.py  # PGExplainer (graph edge masks)
│       │   ├── consensus.py    # Multi-method agreement scoring
│       │   ├── crossref.py     # UniProt/Pfam/ConSurf cross-reference
│       │   └── report.py       # HTML report + 3Dmol.js viewer
│       ├── output/
│       │   ├── writers.py      # TSV, Parquet, GFF3, BED, JSON writers
│       │   └── calibration.py  # Isotonic regression score calibration
│       ├── workflow/
│       │   ├── snakemake/      # Snakemake rules
│       │   ├── nextflow/       # Nextflow DSL2 module
│       │   └── galaxy/         # Galaxy tool XML wrapper
│       └── utils/
│           ├── db_manager.py   # Database download/update via rsync
│           └── validators.py   # Input validation, FASTA parsing
├── tests/
│   ├── unit/
│   ├── integration/
│   └── benchmarks/
├── docs/                       # ReadTheDocs source
└── containers/
    ├── Dockerfile
    └── Singularity.def
```

### 6.3 Installation

```bash
# Minimal (CPU, no GPU dependencies)
pip install deepfri-meta

# With GPU support
pip install "deepfri-meta[gpu]"

# With ESMFold (Tier 4 de novo, requires ~14 GB VRAM)
pip install "deepfri-meta[esmfold]"

# Complete
pip install "deepfri-meta[all]"

# Conda (recommended for HPC)
conda install -c bioconda -c conda-forge deepfri-meta
```

Dependencies declared in `pyproject.toml` with optional extras:
- **Core**: `numpy>=1.24`, `onnxruntime>=1.18`, `biopython>=1.83`, `click>=8.0`, `tqdm>=4.65`, `rich>=13`, `scipy>=1.11`, `foldcomp>=0.0.7`, `pyopal>=0.5`
- **GPU extra**: `onnxruntime-gpu`, `onnxruntime-directml` (for Apple Silicon via DirectML backend)
- **ESMFold extra**: `fair-esm[esmfold]`, `torch>=2.0`
- **Viz extra**: `matplotlib`, `plotly`

ONNX models are downloaded automatically on first use via `huggingface_hub`:

```bash
deepfri-meta models download --all   # ~800 MB; stored in ~/.deepfri/models/
```

### 6.4 First-Run Setup

```bash
# Minimal setup (laptop): PDB + AF-SwissProt databases (~11 GB)
deepfri-meta setup

# Extended setup (workstation): + ESMatlas HQ (~125 GB total)
deepfri-meta setup --dbs pdb afdb-swissprot esmatlas-hq

# Full setup (HPC): + AF-TrEMBL (~1.2 TB total)
deepfri-meta setup --full

# Database management
deepfri-meta db list                      # Show installed databases and versions
deepfri-meta db update afdb-swissprot     # rsync-based incremental update [Source: variant-2]
```

Databases stored in `~/.deepfri/databases/` by default; override with `--db-dir`.

### 6.5 Main Annotation Command

```bash
# Simplest invocation — all defaults, works on laptop
deepfri-meta annotate proteins.fasta --out results/

# Resource estimate BEFORE committing to the run [Source: variant-2]
deepfri-meta annotate proteins.fasta --out results/ --dry-run
# Output:
#   Proteins: 200,000
#   Hardware detected: CPU only (8 cores), 16 GB RAM
#   Estimated structure coverage: ~60% (Tiers 1-3, no ESMFold)
#   Estimated wall time: ~8 hours
#   Estimated disk use: ~3 GB (output) + ~11 GB (databases)

# Full-featured run
deepfri-meta annotate proteins.fasta \
    --out results/ \
    --ontologies mf bp cc ec \
    --threads 16 \
    --gpu \
    --esmfold-fallback \          # Enable Tier 4 de novo
    --saliency gradcam \          # GradCAM saliency maps
    --confidence-threshold 0.3 \  # Filter low-confidence predictions
    --format tsv parquet gff3 \   # Multiple output formats
    --quiet \                     # Suppress progress bar (pipeline use)
    --resume                      # Continue interrupted job

# Sequence-only mode (always available, no databases needed)
deepfri-meta annotate proteins.fasta --out results/ --mode seq

# Unix pipe interface [Source: variant-2]
cat proteins.fasta | deepfri-meta annotate --stdin --stdout --format tsv | \
    grep "GO:0016787" > hydrolases.tsv

# Additional commands
deepfri-meta validate results/ --benchmark swissprot  # Validate against gold standard
deepfri-meta merge \                                  # Merge with EggNOG-mapper output
    --deepfri results/annotations.tsv \
    --eggnog eggnog.emapper.annotations \
    --out merged_annotations.tsv
deepfri-meta viz saliency \                           # Visualize saliency
    --protein UHGP_00001 \
    --results results/ \
    --format html
```

### 6.6 Output Files

```
results/
├── annotations.tsv          # Main annotation table (EggNOG-compatible columns)
├── annotations.parquet      # Columnar format for pandas/polars/R [Source: variant-4]
├── annotations.gff3         # For Prokka/DRAM/Galaxy integration
├── saliency/
│   └── {protein_id}.json    # Per-protein residue importance scores
├── report.html              # Interactive summary with 3Dmol.js viewer
├── run_summary.txt          # Coverage stats, mode breakdown, timing
└── .deepfri_progress.db     # SQLite checkpoint (removed on clean completion)
```

**Main TSV columns** (EggNOG-mapper drop-in compatible):

```tsv
protein_id  go_term      go_name               ontology  score  calibrated_score
structure_tier  structure_source  alignment_identity  structure_confidence
saliency_residues  saliency_method  saliency_confidence  domain_match  biological_evidence
```

Key output fields:
- `structure_tier` (1–5): Higher = less reliable structural input
- `alignment_identity`: % identity to template structure
- `structure_confidence`: HIGH (≥50% id) | MEDIUM (30–50%) | LOW (<30%) | NA (Tier 5)
- `saliency_confidence`: STRONG (all 3 methods agree + UniProt match) | MODERATE (2 methods) | WEAK (1 method) | NA
- `calibrated_score`: Temperature-scaled probability (see Section 7.4)
- `biological_evidence`: Plain-text one-paragraph explanation (high-confidence only; see Section 7.5)

---

## 7. Interpretability Framework

### 7.1 The Interpretability Problem in Context

Research ("DeepFRI Demystified", Szczerbiak et al. 2025) shows an important nuance: DeepFRI saliency methods converge on biochemically meaningful residues for well-conserved domains (e.g., P-loop residues in GTPases), but the model is robust to single-residue mutations — approximately 200 simultaneous mutations are needed to flip a prediction. This means saliency maps identify **correlation-based evidence**, not mechanistic proof. The interpretability layer must communicate this clearly.

### 7.2 Multi-Method Saliency with Consensus Scoring

Three complementary methods are computed for each protein with score ≥ 0.5:

**Method 1 — GradCAM** (default, always computed with `--saliency`):
- Gradient of predicted GO term score with respect to `GCNN_concatenate` layer activations
- Continuous per-residue importance scores [0, 1]
- Captures broad functional regions (binding domains, active site vicinity)
- ~50 ms/protein on GPU; ~200 ms on CPU
- Known limitation: may highlight conserved scaffold residues alongside true active site

**Method 2 — Excitation Backpropagation** (with `--saliency-full`):
- Propagates relevance backward using only positive contributions
- Higher sparsity than GradCAM; identifies discrete hotspot residues
- ~150 ms/protein on GPU

**Method 3 — PGExplainer** (with `--saliency-full`):
- Graph-specific: learns masks over edges (contacts) most important for the prediction
- Best at identifying individual catalytic residues and binding site contacts
- ~500 ms/protein; recommended for high-confidence hits only

**Consensus scoring**:
```
For each predicted (protein, GO term) pair with score ≥ 0.5:
  Consensus residues = top-K residues appearing in top-10% of ≥2 methods
  If UniProt active site annotation available:
    Strong consensus = 3-method agreement + overlap with UniProt known sites
```

**Efficiency**: GradCAM runs only for top-5 GO terms per protein (covers biologically actionable predictions). `--saliency-all` runs GradCAM for all predicted terms above threshold — use for targeted follow-up on specific proteins. Computing GradCAM for all 5000+ GO terms for all 200K proteins is not tractable and is not the default.

### 7.3 Biological Cross-Reference

For each set of predicted functional residues:

1. **UniProt active site annotation**: When structural template has ≥50% identity to a UniProt entry, retrieve known active site/binding site residues via EBI Proteins API. Map to query positions via alignment. Report overlap between saliency-predicted and UniProt-annotated residues.

2. **Pfam domain mapping**: Map predicted residues onto Pfam domain boundaries using `pyhmmer` with Pfam-A HMMs. If the GCN predicts `GO:0016787 (hydrolase activity)` and saliency concentrates within `PF00150 (cellulase, E=1e-42)`, this is independently corroborating evidence. Output: `domain_match: YES`, domain name, accession, E-value.

3. **Evolutionary conservation**: Use MMseqs2 MSA over UniRef50 to compute per-residue conservation scores for query sequence. High-saliency + high-conservation residues are biologically credible functional sites. [Source: variant-1]

4. **3D visualization**: Per-protein 3Dmol.js viewer embedded in HTML report; residues colored by saliency score. PyMOL script generated for manual inspection. [Source: variant-1]

### 7.4 Confidence Calibration

Raw DeepFRI scores are not well-calibrated probabilities. Apply **isotonic regression calibration** (temperature scaling variant): [Source: variant-2]
- Calibration curves pre-computed on Swiss-Prot test set (held out from training) per GO term
- Calibrated score reported alongside raw score as `calibrated_score`
- Interpretation: `calibrated_score ≈ P(GO annotation is correct given prediction)`
- Warning emitted for Tier 5 (sequence-only) proteins with score >0.7 — high raw scores without structural input are a known overfitting artifact

### 7.5 Biologist-Facing Plain-Text Explanations

For each prediction with score >0.5 and STRONG or MODERATE saliency confidence, generate a human-readable paragraph: [Source: variant-4]

```
Protein UHGP_00001 is predicted to have hydrolase activity (GO:0016787, score=0.79,
calibrated=0.74). This prediction is supported by an AlphaFold DB structure
(template: UniProt P07983, 68% sequence identity). Key functional residues identified:
Ser147, His201, Asp225 (catalytic triad). All three saliency methods agree on these
residues. Ser147 and His201 correspond to annotated active site residues in the template
(UniProt feature annotation). Residues fall within Pfam domain PF00561
(alpha/beta hydrolase, E=1e-38). Confidence: HIGH.
```

Included in the HTML report and in an optional `--explain` output mode (adds `biological_evidence` column to TSV).

### 7.6 Honest Uncertainty Communication

Mandatory uncertainty fields in all output:
- `structure_tier` (1–5)
- `alignment_identity` (% to template)
- `saliency_confidence`: STRONG / MODERATE / WEAK / NA
- `domain_match`: YES / NO / NA
- Warning in `run_summary.txt` when >30% of predictions come from Tier 5

---

## 8. Workflow Integration

### 8.1 EggNOG-mapper Compatibility and Merge

The primary TSV output mirrors EggNOG-mapper v2's `*.emapper.annotations` column schema. A `merge` utility resolves conflicts: [Source: variant-4]

```bash
deepfri-meta merge \
    --deepfri results/annotations.tsv \
    --eggnog eggnog_results.emapper.annotations \
    --out merged_annotations.tsv
```

Merge logic:
- Well-characterized orthologs: prefer EggNOG (orthology-based, high precision)
- Novel proteins with structural hits (Tiers 1–3): prefer DeepFRI
- Proteins unannotated by EggNOG but annotated by DeepFRI: flag as `source: deepfri_only`
- Both tools agree: combine evidence, highest confidence

DeepFRI-meta adds value specifically for "dark matter" proteins unannotated by EggNOG. Target: annotate ≥20% of UHGP proteins unannotated by EggNOG-mapper.

### 8.2 HUMAnN Pathway Compatibility

GO terms from the merged annotation table can be converted to MetaCyc pathway abundance profiles via the GO–MetaCyc mapping file, producing per-sample pathway tables compatible with HUMAnN3's distill step. [Source: variant-4]

### 8.3 Prokka / DRAM Integration

GFF3 output can be directly merged with Prokka annotations:

```bash
bedtools intersect -a prokka.gff -b deepfri_annotations.gff3 > merged.gff
```

For DRAM, TSV output is compatible with DRAM's distill step format.

### 8.4 Snakemake Integration

```python
# workflow/rules/deepfri_meta.smk
rule deepfri_meta_annotate:
    input:
        fasta  = "results/{sample}/proteins.faa",
        db_dir = ancient("databases/deepfri/")
    output:
        tsv    = "results/{sample}/deepfri/annotations.tsv",
        parquet= "results/{sample}/deepfri/annotations.parquet",
        gff3   = "results/{sample}/deepfri/annotations.gff3",
        report = "results/{sample}/deepfri/report.html"
    threads: config.get("deepfri_threads", 8)
    resources:
        mem_mb = 16000,
        gpu    = config.get("use_gpu", 0)
    params:
        extra  = config.get("deepfri_extra", "")
    shell:
        """
        deepfri-meta annotate {input.fasta} \
            --db-dir {input.db_dir} \
            --threads {threads} \
            --out results/{wildcards.sample}/deepfri/ \
            --format tsv parquet gff3 \
            --quiet \
            {params.extra}
        """
```

### 8.5 Nextflow Module (nf-core Compatible)

```nextflow
// modules/deepfri_meta/main.nf
process DEEPFRI_META_ANNOTATE {
    tag "$meta.id"
    label 'process_high'
    container 'quay.io/biocontainers/deepfri-meta:1.0.0'

    input:
    tuple val(meta), path(fasta)
    path db_dir

    output:
    tuple val(meta), path("${meta.id}.annotations.tsv"), emit: annotations
    tuple val(meta), path("${meta.id}.annotations.gff3"), emit: gff3
    tuple val(meta), path("${meta.id}.saliency/"),        emit: saliency, optional: true
    path "versions.yml",                                   emit: versions

    script:
    def args = task.ext.args ?: ''
    """
    deepfri-meta annotate $fasta \\
        --db-dir $db_dir \\
        --threads $task.cpus \\
        --out ${meta.id}_deepfri/ \\
        --format tsv gff3 \\
        --quiet \\
        $args
    cp ${meta.id}_deepfri/annotations.tsv ${meta.id}.annotations.tsv
    cp ${meta.id}_deepfri/annotations.gff3 ${meta.id}.annotations.gff3
    """
}
```

This module follows nf-core conventions and is designed for submission to nf-core/modules.

### 8.6 Galaxy Tool Wrapper [Source: variant-4]

A Galaxy XML tool definition enables use in Galaxy instances popular among clinical microbiome researchers. The wrapper exposes simplified parameters (ontology selection, confidence threshold, GPU toggle) and integrates with Galaxy's data library system for FoldComp databases. This expands access beyond the bioinformatics command-line user to clinical translational researchers.

### 8.7 HPC SLURM Example

```bash
#!/bin/bash
#SBATCH --nodes=1 --ntasks=1 --cpus-per-task=32
#SBATCH --gres=gpu:a100:4 --mem=64G --time=4:00:00
#SBATCH --array=0-19   # 20 chunks × 10K proteins

CHUNK=${SLURM_ARRAY_TASK_ID}
deepfri-meta annotate uhgp_chunk_${CHUNK}.fasta \
    --db-dir /shared/databases/deepfri/ \
    --out /scratch/${SLURM_JOB_ID}/chunk_${CHUNK}/ \
    --threads 32 --gpu --esmfold-fallback \
    --format tsv parquet --quiet --resume

# Merge step (after all array jobs complete)
deepfri-meta merge-chunks \
    /scratch/${SLURM_JOB_ID}/chunk_*/annotations.tsv \
    --out /project/uhgp_200k_annotations.tsv
```

---

## 9. Modular Architecture and Extensibility

### 9.1 Dual Plugin Architecture

The system provides two orthogonal plugin interfaces:

**Layer 1: `FeatureProvider` — swap input representations** [Source: variant-4]

```python
class FeatureProvider(ABC):
    """Abstract base for input feature extraction modules."""

    @abstractmethod
    def extract(self, protein: ProteinInput) -> FeatureBundle:
        """Extract features for a single protein."""
        ...

    @abstractmethod
    def extract_batch(self, proteins: list[ProteinInput]) -> list[FeatureBundle]:
        """Batch extraction for efficiency."""
        ...

# Implemented providers
class SequenceLSTMProvider(FeatureProvider):   # Current LSTM encoder
class ESM2EmbeddingProvider(FeatureProvider):  # ESM-2 650M upgrade (--embedding esm2)
class ContactMapProvider(FeatureProvider):      # Structure-derived contacts

# Future providers (stubs, not implemented in v1)
class PPIGraphProvider(FeatureProvider):
    """Future: Interaction partner context from STRING/IntAct."""
    def extract(self, protein): raise NotImplementedError

class SyntenyProvider(FeatureProvider):
    """Future: Operon/gene neighborhood context for community-level annotation."""
    def extract(self, protein): raise NotImplementedError
```

**Layer 2: `PredictorBackend` — swap the entire model** [Source: variant-3]

```python
class PredictorBackend(ABC):
    @abstractmethod
    def predict_batch(self, inputs: list[ProteinInput]) -> list[PredictionResult]:
        ...

class GCNPredictor(PredictorBackend):      # DeepFRI GCN (current)
class CNNPredictor(PredictorBackend):      # DeepFRI CNN fallback (current)
class ESMPredictor(PredictorBackend):      # ESM-2 embedding-based (v2)
class SaProtPredictor(PredictorBackend):   # SaProt structure-aware LM (v2)
```

New providers and backends are registered via entry points in `pyproject.toml`. Neither layer requires changes to the core pipeline.

### 9.2 ESM-2 Embedding Upgrade Path

The current LSTM sequence embedder can be swapped for ESM-2 (650M) embeddings via `--embedding esm2`:
- ESM-2 encodes both structural and functional information at higher resolution than LSTM
- Improves MF-GO AUPR by approximately 3–5 percentage points on sequence-only inputs (published benchmarks)
- Requires `fair-esm` optional dependency
- Embeddings cached by sequence hash; computed once per unique sequence

### 9.3 PPI Extension Path (v2 Roadmap)

The GCN architecture is extensible to protein–protein interaction features via hierarchical graph pooling:

**Current (v1)**: Single-protein contact graph → residue-level GCN → `SumPooling` → protein-level embedding

**Phase 2 (PPI-aware)**: Paired contact maps (protein A + protein B + interface contacts) → Interface GCN layer → complex-level function prediction

**Phase 3 (Community-level)**: Hierarchical GCN: Level 1 (residue → protein), Level 2 (protein → complex/operon) — enables operon-context-aware annotation [Source: variant-4]

The `FeatureProvider` interface handles this cleanly: a `PPIGraphProvider` implementation supplies paired contact maps from STRING/IntAct lookup or AlphaFold-Multimer predictions without modifying the core inference pipeline.

---

## 10. Testing and Validation

### 10.1 Unit Tests

| Component | Test | Expected |
|-----------|------|----------|
| Contact map cache | Round-trip test: extract → packbits → load → compare (`.pdb`, `.pdb.gz`, `.npz`) | Bit-exact round-trip |
| Sequence one-hot | All 26 amino acid characters, unknown chars, edge cases | Correct encoding |
| ONNX model | Score difference between TF and ONNX for same input | <0.001 per GO term |
| Batch padding | Length-bin assignment, zero-pad correctness, batch vs. single match | Difference <1e-5 |
| GradCAM output | Shape matches sequence length; scores non-negative; sum ≈ 1.0 | Correct geometry |
| Structure tier | Mock MMseqs2 responses; assert correct tier assignment per scenario | Tier logic correct |
| Quantization | INT8 ONNX vs FP32 ONNX score difference | <1% AUPR drop |
| CLI commands | `subprocess` tests for all subcommands; exit codes and output files | All pass in <60 s |

### 10.2 Integration Tests

- **End-to-end on 100-protein fixture**: Full pipeline in `--mode seq` (no structures) completes in <60 seconds; output TSV has 100 rows [Source: variant-3]
- **All-tier exercise**: 1K gold-standard proteins across all five tiers; each tier exercised at least once
- **Batch vs. single consistency**: Predictions from batch inference (batch_size=8) match single-protein predictions within 1e-5
- **Resume test**: Run on 100 proteins, interrupt at protein 50, resume — no duplicates, identical results to uninterrupted run
- **CPU-only test**: Full pipeline runs correctly with no GPU available
- **EggNOG-mapper merge**: Output TSV column schema matches EggNOG-mapper expected format

### 10.3 Functional Accuracy Benchmarks

**Benchmark 1 — Swiss-Prot held-out validation** (automated on each release):
- 10,000 Swiss-Prot proteins with high-quality GO annotations not in DeepFRI training set
- Metrics: AUPR and Fmax per ontology (MF, BP, CC), per tier
- Minimum targets (based on published DeepFRI results):
  - MF-GO: AUPR >0.50, Fmax >0.55
  - BP-GO: AUPR >0.30, Fmax >0.40
  - CC-GO: AUPR >0.45, Fmax >0.50
- Compare: ONNX GCN vs TF GCN (must be within 0.5 percentage points)

**Benchmark 2 — CAFA 5 assessment**:
- Evaluate on CAFA 5 standard test set; report CAFA standard metrics (Fmax, Smax, AUPR)
- Compare against published baselines (Naïve, BLAST, EggNOG-mapper)
- Target: exceed EggNOG-mapper Fmax on MF terms by ≥5 percentage points for Tier 1–2 proteins

**Benchmark 3 — UHGP-50 validation**:
- 5,000 randomly sampled UHGP proteins with EggNOG-mapper annotations
- Measure GO term overlap (Jaccard similarity) between deepfri-meta predictions and eggnog-derived annotations
- Measure coverage of proteins unannotated by EggNOG: target ≥20% additional coverage
- Compare: GCN Tier 1/2 vs CNN Tier 5 (quantify accuracy gain from structure)

**Benchmark 4 — Speed benchmarks**:
- 1K, 10K, 50K protein batches on each hardware configuration
- Assert throughput targets (Section 11) not regressed by >10%
- Peak RAM profiling: assert <8 GB per 10K chunk

### 10.4 Interpretability Validation

- **Active site precision@K**: For 500 proteins with annotated active sites in UniProt (PDB SITE records), measure fraction of top-K saliency residues overlapping true active site positions. Report per method and consensus. Minimum: precision@5 >0.40 for GCN Tier 1 proteins.
- **Cross-method Jaccard agreement**: Report Jaccard overlap between GradCAM, ExcBP, PGExplainer top-20 residues across 1,000 test proteins. Tracks saliency method consistency.
- **Mutation sensitivity** [Source: variant-4]: For 50 well-characterized enzymes, verify predicted functional residues show evolutionary conservation (>85th percentile ConSurf score). This tests the key finding from "DeepFRI Demystified" that the model requires ~200 mutations to flip a prediction — high-saliency residues should be evolutionarily constrained.

### 10.5 CI/CD Configuration (GitHub Actions)

| Trigger | Tests Run |
|---------|-----------|
| Every PR | Unit tests (CPU) + integration tests (100-protein fixture + mini FoldComp DB) + ONNX consistency check |
| Merge to main | + Benchmark 1 on n=500 subset + performance benchmarks (CPU runner) |
| Release tag | + Full Benchmark 1 (n=10K) + CAFA5 + UHGP validation + all hardware benchmarks |

### 10.6 Regression Testing

Frozen reference outputs for 100-protein UHGP fixture; predictions (GO term + score, tolerance ±0.01) compared before each release. Detects model loading regressions, batching bugs, or dependency-induced numerical drift.

---

## 11. Resource Requirements and Performance Targets

### 11.1 Minimal Configuration: Biologist's Laptop

| Parameter | Specification |
|-----------|---------------|
| CPU | 8 cores (Intel/AMD/Apple M-series) |
| RAM | 16 GB |
| GPU | None |
| Disk | ~20 GB free (11 GB databases + 5 GB working + output) |
| Mode | `--mode auto` (Tiers 1–3 via local databases; Tier 4 skipped; Tier 5 for remainder) |

**Setup**: `pip install deepfri-meta && deepfri-meta setup` (~11 GB download)

**Performance for 200K proteins**:

| Stage | Time | Notes |
|-------|------|-------|
| MMseqs2 search (PDB + AF-SwissProt) | ~30–45 min | 8 CPU cores |
| Structure retrieval + contact maps | ~1–2 hours | FoldComp 6ms/protein decomp |
| ONNX inference, INT8 CPU | ~5–6 hours | ~120–150 proteins/min, 8 cores |
| Saliency (GradCAM, top-5 hits only) | +1 hour | ~1,000 most confident proteins |
| **Total** | **~8 hours** | Overnight run |

**Memory**: Peak 6–8 GB RAM (model weights + 10K-protein chunk buffer)
**Throughput**: 800–1,200 proteins/hour

### 11.2 Standard Configuration: Bioinformatician's Workstation

| Parameter | Specification |
|-----------|---------------|
| CPU | 16–32 cores |
| RAM | 64 GB |
| GPU | NVIDIA RTX 3090/4090 or A100 (24–40 GB VRAM) |
| Disk | ~150 GB SSD (databases + working) |
| Mode | `--mode auto --gpu` (all Tiers 1–4) |

**Performance for 200K proteins**:

| Stage | Time | Notes |
|-------|------|-------|
| MMseqs2 search (all tiers) | ~20–30 min | GPU-accelerated MMseqs2 or 16-core CPU |
| Structure retrieval + contact maps | ~45 min | Parallel FoldComp |
| ESMFold (Tier 4, ~15K proteins) | ~4–6 hours | Concurrent with other inference |
| ONNX inference, FP16 GPU | ~2–3 hours | ~800–1,200 proteins/min, 4 CUDA streams |
| GradCAM saliency | ~1 hour | Top-5 GO terms, all proteins |
| **Total** | **~6–8 hours** | Within a working day |

**Memory**: Peak 12 GB VRAM, 16–24 GB RAM
**Throughput**: 8,000–15,000 proteins/hour (GCN + GPU)

### 11.3 HPC Configuration: 4×A100 Node

| Parameter | Specification |
|-----------|---------------|
| CPU | 32–64 cores |
| RAM | 256 GB |
| GPU | 4× A100 80 GB |
| Disk | Shared NFS/Lustre (200 GB working space) |

**Performance for 200K proteins**:

| Stage | Time | Notes |
|-------|------|-------|
| MMseqs2 search | ~10 min | GPU-accelerated |
| Structure retrieval + contact maps | ~15–20 min | Parallel workers |
| ESMFold (Tier 4, ~15K proteins) | ~30 min | 1 dedicated GPU |
| ONNX inference (3 GPUs, FP16) | ~30 min | ~50K–80K proteins/hour |
| Full saliency (GradCAM + ExcBP) | ~30 min | 4th GPU |
| **Total** | **~90 minutes** | |

**Scale to UHGP-50 (4.7M proteins)**: ~30–36 hours on HPC node with checkpointing and SLURM array jobs

### 11.4 Summary Performance Table

| Hardware | Mode | Throughput | 200K ETA | Structure Coverage | Peak RAM |
|----------|------|-----------|----------|-------------------|----------|
| Laptop (CPU only) | auto, no Tier 4 | 800–1,200/hr | ~8 hours | ~62% | 6–8 GB |
| Laptop (CPU, seq mode) | seq | 2,000–5,000/hr | ~2–4 hours | 0% (CNN only) | 4 GB |
| Workstation (1× GPU) | auto + Tier 4 | 8,000–15,000/hr | ~6–8 hours | ~90% | 16–24 GB |
| HPC (4× A100) | auto + Tier 4 | 50,000–80,000/hr | ~90 min | ~90% | 24–32 GB |

### 11.5 Storage Budget Summary

| Data | Size | Required? |
|------|------|-----------|
| ONNX models (6 models) | ~800 MB | Always |
| FoldComp-PDB | ~8 GB | Always |
| FoldComp-AF-SwissProt | 2.9 GB | Always |
| FoldComp-ESMatlas-HQ | 114 GB | Optional (novel microbiome) |
| FoldComp-AF-TrEMBL | 1.1 TB | Optional (HPC, max coverage) |
| Derived contact map cache | ~1–5 GB | Per run, reusable |
| Output (200K proteins, TSV+Parquet) | ~2–5 GB | Per run |
| Saliency JSON (top-5 hits) | ~2 GB | Per run |
| **Minimum total** | **~22 GB** | Laptop setup |
| **Full total** | **~1.3 TB** | HPC setup |

---

## 12. Implementation Roadmap

### Phase 0 — Foundation (Weeks 1–2)

- Fork `bioinf-mcb/Metagenomic-DeepFRI` as base (already has ONNX conversion and MMseqs2 wrapper)
- Audit current ONNX model performance vs original TF (tolerance: <0.5% AUPR difference)
- Set up CI/CD (GitHub Actions) with mini FoldComp test database (~50 MB, 10K structures)
- Define output schema and file format specifications
- Establish regression baseline: 100-protein fixture with frozen reference outputs

### Phase 1 — Core Pipeline (Weeks 3–6)

- Implement five-tier structure cascade (Tiers 1–3 using MMseqs2 + FoldComp + PyOpal)
- Implement Foldseek structural search (Tier 3) with TM-score filtering
- Implement contact map transfer with sparse COO representation + packbits compression
- SQLite content-addressable cache with SHA256 keys; LRU in-memory layer
- Dynamic batching engine with length bucketing; hardware-adaptive batch sizes
- Parallel ontology inference (4 CUDA streams / ThreadPoolExecutor)
- CPU INT8 quantization via `onnxruntime.quantization`
- Click-based CLI skeleton with `annotate`, `setup`, `db`, `models` subcommands
- `--dry-run` resource estimation; `--resume` checkpointing
- Unit and integration test suite; performance benchmarks

### Phase 2 — Advanced Inference + Packaging (Weeks 7–10)

- GPU FP16 ONNX Runtime with TensorRT optional backend
- ESMFold integration (Tier 4) with pLDDT <70 filtering and graceful fallback
- ESM-2 embedding provider for Tier 5 (`--embedding esm2`)
- `--stdin`/`--stdout` Unix pipe interface
- `--quiet` flag for pipeline integration
- TSV, Parquet, GFF3, BED, JSON output formatters
- Isotonic regression calibration for GO-term-specific score calibration
- `pyproject.toml` with extras (gpu, esmfold, viz); resolve all dependency conflicts
- Docker and Singularity containers
- Conda recipe submitted to bioconda

### Phase 3 — Interpretability Layer (Weeks 11–14)

- GradCAM implementation for ONNX models (custom gradient hooks)
- Excitation Backpropagation
- PGExplainer (edge-level importance for graph models)
- Multi-method consensus scoring; three-tier confidence (STRONG/MODERATE/WEAK)
- UniProt active site cross-reference via EBI Proteins API
- Pfam domain mapping using `pyhmmer` with Pfam-A HMMs
- Evolutionary conservation via MMseqs2 MSA → ConSurf-like scores
- Plain-text biological evidence paragraph generation
- HTML report generator with 3Dmol.js embedded viewer
- GFF3/BED export of saliency as sequence features

### Phase 4 — Workflow Integration + Validation (Weeks 15–18)

- Snakemake module with full parameter documentation
- Nextflow DSL2 nf-core-compatible module; submit to nf-core/modules
- Galaxy tool XML wrapper
- EggNOG-mapper merge utility with conflict resolution
- HUMAnN GO-MetaCyc pathway mapping integration
- Full Benchmark 1 (10K Swiss-Prot), CAFA5, and UHGP-50 validation runs
- ReadTheDocs documentation site [Source: variant-2]
- Tutorial Jupyter notebook: end-to-end UHGP annotation example
- External beta testing with 3 microbiome research groups
- PyPI release (v1.0.0) + Zenodo DOI for databases + preprint submission

---

## 13. Key Design Decisions and Rationale

**Why not run AlphaFold2 de novo for all proteins?**
AlphaFold2 requires ~10 minutes/protein on GPU and 100+ GB of MSA databases. For 200K proteins this is ~33,000 GPU-hours — infeasible on any reasonable budget. ESMFold (60× faster, no MSA) and the AlphaFold DB (already computed for >214M proteins) cover the vast majority of UHGP proteins. ESMFold is reserved for the residual ~7–8% with no database match.

**Why keep TensorFlow models as ONNX rather than retraining in PyTorch?**
The trained DeepFRI weights are HDF5 files with custom Keras layers. Rewriting in PyTorch requires retraining from scratch. ONNX export preserves exact weights; biological equivalence is guaranteed and verified by automated AUPR regression (<0.5% difference). PyTorch rewrite is the correct path if ESM-2 fine-tuning or new training data is desired in v2.

**Why ONNX Runtime over native TensorFlow at inference time?**
ONNX Runtime eliminates TF session overhead, enables INT8 quantization for CPU (~3–4× speedup), FP16 for GPU (~2× throughput), and CoreML for Apple Silicon — all from the same exported model. TensorFlow is not required at runtime, simplifying installation.

**Why sequence-only CNN fallback rather than refusing to annotate structure-lacking proteins?**
Refusing would leave 30% of UHGP unannotated. Sequence-only predictions are imperfect but calibrated — the evidence tier system (`structure_tier=5`, `saliency_confidence=NA`) communicates their lower reliability, and the biologist decides how to use them. Annotating with appropriate uncertainty disclosure is always better than silence.

**Why five tiers rather than four?**
The Foldseek structural search (Tier 3) uniquely covers proteins with structural but not sequence similarity to known structures — a common pattern in microbial "dark matter" where convergent evolution produces similar folds with unrelated sequences. Skipping Tier 3 would lose ~10% additional structural coverage.

**Why GradCAM over attention weights?**
The GCN concatenates outputs from multiple graph convolution layers (`GCNN_concatenate`). GradCAM over this layer captures how much each residue's graph representation contributed to the final prediction. Attention weights (GAT layer) are interpretable differently and may not correlate with biological function. The "DeepFRI Demystified" analysis confirms GradCAM highlights biochemically meaningful residues for well-characterized protein families.

**Why compute GradCAM for only top-5 GO terms per protein?**
Computing GradCAM for all 5000+ GO terms for all 200K proteins requires ~5000 × 200K × 50 ms = 140,000 GPU-hours. Top-5 GO terms cover the biologically most actionable predictions at ~50 GPU-hours total. Full saliency is available via `--saliency-all` for targeted follow-up on specific proteins of interest.

**Why SQLite for the contact map index?**
SQLite provides ACID-compliant concurrent reads, is in the Python standard library, requires no server process, handles 200K entries trivially, and supports parallel HPC jobs reading the same cache with file locking. A flat CSV catalogue (as in the original codebase) does not support concurrent access.

**Why include a Galaxy wrapper?**
Clinical microbiome researchers — a growing user base — work primarily in Galaxy instances (Galaxy EU, Galaxy US). Adding a Galaxy tool XML wrapper costs ~2 days of engineering and expands the user base significantly beyond command-line bioinformaticians.

**Trade-off: Tiered saliency computation vs. full saliency for all proteins**
This is a genuine trade-off. Full saliency (all methods, all proteins) provides maximum information but is computationally prohibitive at scale. The default (GradCAM for top-5 GO terms) is the right balance for a scalable tool; `--saliency-full` and `--saliency-all` flags give power users the option to trade time for comprehensiveness.

**Trade-off: FoldComp databases vs. full AlphaFold DB mirror**
The full AF-TrEMBL FoldComp DB (1.1 TB) provides maximum coverage but is impractical for laptops. The EBI AlphaFold API alternative (stream single structures on demand) supports laptop users at the cost of network latency and internet dependency. Both approaches are supported: local mirror for HPC (`deepfri-meta setup --full`), on-demand API for laptops (default for Tier 2b when TrEMBL is not locally installed).

---

## 14. References

- Gligorijević et al. (2021). Structure-based protein function prediction using graph convolutional networks. *Nature Communications*. https://www.nature.com/articles/s41467-021-23303-9
- Szczerbiak et al. (2023). Comprehensive Functional Annotation of Metagenomes Using a Deep Learning-Based Method. *mSystems*. https://journals.asm.org/doi/10.1128/msystems.01178-22
- Szczerbiak et al. (2025). DeepFRI Demystified: Interpretability vs. Accuracy in AI Protein Function Prediction. *arXiv*. https://arxiv.org/html/2512.00642
- Metagenomic-DeepFRI GitHub. https://github.com/bioinf-mcb/Metagenomic-DeepFRI
- Lin et al. (2023). Evolutionary-scale prediction of atomic-level protein structure with a language model. *Science*. https://www.science.org/doi/10.1126/science.ade2574
- Kim & Steinegger (2023). Foldcomp: a library and format for compressing and indexing large protein structure sets. *Bioinformatics*. https://academic.oup.com/bioinformatics/article/39/4/btad153/7085592
- van Kempen et al. (2024). Fast and accurate protein structure search with Foldseek. *Nature Biotechnology*. https://www.nature.com/articles/s41587-023-01773-0
- Varadi et al. (2024). AlphaFold Protein Structure Database in 2024. *Nucleic Acids Research*. https://academic.oup.com/nar/article/52/D1/D368/7337620
- Cantalapiedra et al. (2021). eggNOG-mapper v2. *Mol. Biol. Evol.* https://academic.oup.com/mbe/article/38/12/5825/6379734
- Almeida et al. (2021). A unified catalog of 204,938 reference genomes from the human gut microbiome. *Nature Biotechnology*. https://www.nature.com/articles/s41587-020-0603-3
- Steinegger & Söding (2017). MMseqs2 enables sensitive protein sequence searching for the analysis of massive datasets. *Nature Biotechnology*. https://www.nature.com/articles/nbt.3988
- ONNX Runtime. https://onnxruntime.ai/docs/
- tf2onnx. https://github.com/onnx/tensorflow-onnx

---

## Appendix A: Comparison Phase — Unique Insight Disposition

| Insight | Source | Disposition |
|---------|--------|-------------|
| uint8+packbits 8× compression for binary contact maps | Variant-1 | ✅ Included (Section 4) |
| SHA256 content-addressable cache key for dedup | Variant-1 | ✅ Included (Section 3.4) |
| EBI AlphaFold API on-demand retrieval (laptop mode) | Variant-1 | ✅ Included (Section 3.4) |
| 3Dmol.js embedded HTML viewer | Variant-1 | ✅ Included (Section 7.3) |
| `--dry-run` resource estimation before run | Variant-2 | ✅ Included (Section 6.5) |
| `db update` with rsync checksumming | Variant-2 | ✅ Included (Section 6.4) |
| `--stdin`/`--stdout` Unix pipe interface | Variant-2 | ✅ Included (Section 6.5) |
| Isotonic regression calibration (temperature scaling) | Variant-2 | ✅ Included (Section 7.4) |
| ReadTheDocs as explicit deliverable | Variant-2 | ✅ Included (Section 12) |
| Chunked 10K-protein processing for memory management | Variant-3 | ✅ Included (Section 5.5) |
| Abstract `Predictor` backend class (GCN/CNN/ESM/SaProt) | Variant-3 | ✅ Included (Section 9.1) |
| `validate --benchmark swissprot` CLI command | Variant-3 | ✅ Included (Section 6.5) |
| ESMFold pLDDT <70 threshold for Tier 5 fallback | Variant-3 | ✅ Included (Section 3.1) |
| Galaxy tool XML wrapper | Variant-4 | ✅ Included (Section 8.6) |
| Mutation sensitivity testing for saliency validation | Variant-4 | ✅ Included (Section 10.4) |
| Community-level annotation (operon-aware) v2 roadmap | Variant-4 | ✅ Included (Section 9.3) |
| HUMAnN GO-MetaCyc pathway mapping | Variant-4 | ✅ Included (Section 8.2) |
| Parquet columnar output format | Variant-4 | ✅ Included (Section 6.6) |
| Plain-text biological evidence paragraph | Variant-4 | ✅ Included (Section 7.5) |
| Variant-1 SLURM array job example (file-based chunks) | Variant-1 | ✅ Adapted into Section 8.7 |
| Variant-2 model weight TF version compatibility note | Variant-1 | ❌ Excluded: ONNX approach makes TF version compatibility moot at inference |
| Variant-3 SaProt as future backend | Variant-3 | ✅ Included as stub in Section 9.1 |
