# Plan

## DeepFRI Metagenomics-Scale Scalability Plan
### Target: 200K Proteins from the UHGP Catalog — Performance, Capacity, and Architecture

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Codebase Analysis and Baseline Architecture](#2-codebase-analysis-and-baseline-architecture)
3. [Structure Handling at Metagenomics Scale](#3-structure-handling-at-metagenomics-scale)
4. [Inference Optimization](#4-inference-optimization)
5. [Storage Architecture](#5-storage-architecture)
6. [CLI and Packaging](#6-cli-and-packaging)
7. [Interpretability Layer](#7-interpretability-layer)
8. [Workflow Integration](#8-workflow-integration)
9. [Modularity and Future Extensions](#9-modularity-and-future-extensions)
10. [Testing and Validation](#10-testing-and-validation)
11. [Resource Requirements and Performance Targets](#11-resource-requirements-and-performance-targets)
12. [Bottleneck Analysis and Scalability Ceilings](#12-bottleneck-analysis-and-scalability-ceilings)
13. [Rollout Roadmap](#13-rollout-roadmap)

---

## 1. Executive Summary

DeepFRI's Graph Convolutional Network (GCN) architecture delivers state-of-the-art protein function prediction but was designed for single-protein or small-batch analysis. Scaling it to 200K proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog requires addressing five compounding problems simultaneously: structure availability, inference throughput, storage footprint, usability, and interpretability.

This plan describes a layered architecture — **deepfri-scale** — that wraps the existing DeepFRI model with:

- A **three-tier structure resolution pipeline** (AlphaFold DB lookup → Foldseek homology transfer → ESMFold de novo fallback) that avoids de novo computation for the majority of proteins.
- **ONNX-based inference** with dynamic batching that achieves 10–30× throughput improvement over the baseline TensorFlow pipeline.
- A **FoldComp-backed compressed structure cache** that reduces structure storage to ~1.5 GB for 200K microbial proteins.
- A `pip install deepfri-scale && deepfri-scale annotate proteins.faa` user experience.
- **Dual interpretability output** combining GradCAM saliency maps (residue-level heat maps) with PGExplainer subgraph attribution and cross-referencing against known active sites from UniProt/PDB.
- Drop-in compatibility with EggNOG-mapper/HUMAnN output conventions and Nextflow/Snakemake module standards.

**Performance targets** (detailed in §11):

| Environment | Throughput | Wall time (200K proteins) |
|---|---|---|
| Laptop (CPU only, 8 cores) | ~200 proteins/min | ~17 h |
| Workstation (GPU, RTX 3080) | ~3,000 proteins/min | ~67 min |
| HPC node (4× A100) | ~18,000 proteins/min | ~11 min |

---

## 2. Codebase Analysis and Baseline Architecture

### 2.1 DeepFRI Model Architecture

The published DeepFRI model (flatironinstitute/DeepFRI; Nature Communications 2021) uses a two-stage architecture:

**Stage 1 — Sequence encoder:**
An LSTM-based protein language model pre-trained on Pfam sequences extracts per-residue embeddings from the amino acid sequence. These embeddings serve as node features in the graph.

**Stage 2 — Graph Convolutional Network:**
The protein structure is represented as a contact graph: each residue is a node; two residues are connected by an edge if their Cα–Cα distance is ≤ 10 Å (from the contact map). Three graph convolutional layers propagate information across the graph. A global pooling operation produces a protein-level representation, which feeds a sigmoid classifier trained separately for each Gene Ontology (GO) namespace (Molecular Function / MF, Biological Process / BP, Cellular Component / CC) and Enzyme Commission (EC) numbers.

**Fallback — CNN branch:**
When no structure is available, the GCN is bypassed and only the LSTM-derived sequence embedding passes through a 1D Convolutional Neural Network. This branch has lower predictive power (AUPR ~0.35 vs. ~0.58 for GCN on held-out CAFA benchmarks) but requires no structural data.

**Key implementation details:**

| Aspect | Detail |
|---|---|
| Framework | TensorFlow 1.x / 2.x (Keras API) |
| Input (GCN) | Contact map NPZ (C_alpha array + seqres), sequence FASTA |
| Input (CNN) | Sequence FASTA only |
| Output | CSV/JSON with GO term scores; JSON saliency maps |
| Interpretability | GradCAM via `viz_gradCAM.py` |
| Model files | One HDF5 per ontology × mode (GCN/CNN) = 8 model files |
| Average protein length | ~350 residues (UHGP microbial proteins) |
| Contact map size (NPZ) | ~0.5–5 MB per protein (length-dependent O(L²)) |

### 2.2 Baseline Performance (Single-Protein Mode)

From community benchmarks and the Metagenomic-DeepFRI project:

- **Single protein prediction (GCN):** ~2–5 s on CPU, ~0.3–0.5 s on GPU (per protein, per ontology)
- **Sequential processing of 200K proteins:** 111–278 h on CPU — entirely infeasible without optimization
- **TF model loading overhead:** ~10–15 s per invocation (model deserialization dominates for small batches)
- **Contact map generation (PDB→NPZ):** ~0.1 s per protein if structure exists; de novo ESMFold: 14 s/protein on GPU, hours on CPU

### 2.3 Critical Bottlenecks in the Baseline

1. **No batch inference:** The prediction loop calls `model.predict()` on one protein at a time, reinitializing Keras sessions.
2. **Model reloading:** Each CLI invocation loads all eight model files, creating a ~15 s cold-start overhead replicated for every protein in a naïve loop.
3. **Contact map pre-computation:** No caching; contact maps are recomputed from PDB files on every run.
4. **TF graph mode incompatibility:** TF 1.x graph compilation prevents dynamic shape batching.
5. **Contact map storage:** Storing NPZ files for 200K proteins at average 1.5 MB each = 300 GB — unacceptable for most users.

---

## 3. Structure Handling at Metagenomics Scale

### 3.1 The Three-Tier Structure Resolution Pipeline

The core innovation is a cascaded lookup that resolves structures for the maximum number of proteins at the lowest computational cost:

```
Input FASTA (200K proteins)
        │
        ▼
┌─────────────────────────────────────┐
│  Tier 1: Pre-built DB Lookup         │  ~50–60% coverage expected for UHGP
│  AlphaFold UniProt DB +              │  Tool: Foldseek (3Di alphabet)
│  ESM Metagenomic Atlas (600M prots) │  Speed: ~5 min for 200K vs. 600M DB
└───────────────┬─────────────────────┘
                │ Unresolved (~40–50%)
                ▼
┌─────────────────────────────────────┐
│  Tier 2: MMseqs2 Sequence Homology  │  ~20–30% additional coverage
│  Search against PDB + AlphaFold    │  Coverage cutoff: ≥70% seq identity,
│  Structures → Contact Map Transfer │  ≥80% query coverage
└───────────────┬─────────────────────┘
                │ Still unresolved (~15–25%)
                ▼
┌─────────────────────────────────────┐
│  Tier 3: Conditional De Novo        │  Fallback for novel/dark proteins
│  ESMFold (GPU env) or              │  Laptop: CNN sequence-only branch
│  CNN-only fallback (CPU env)        │  GPU: ~14 s/protein → ~1 h for 250K
└─────────────────────────────────────┘
```

### 3.2 Tier 1: Foldseek Structural Database Search

**Tool:** Foldseek (Steinegger lab) with the AlphaFold Database (AFDB) + ESM Metagenomic Atlas

**Why Foldseek over MMseqs2 for structure lookup:**
Foldseek converts 3D structures into sequences over the 3Di structural alphabet, enabling structure-space search at sequence-search speeds — typically 1,000× faster than conventional structural aligners (DALI, TM-align). GPU acceleration with MMseqs2-GPU provides an additional 4–27× speedup.

**Expected UHGP coverage:**
- AFDB covers ~200M UniProtKB proteins (essentially all characterized proteins)
- ESM Metagenomic Atlas covers ~600M metagenomic sequences with ESMFold structures
- For UHGP-50 (50% identity representative set), ~55–65% of query proteins will find a structure hit with pairwise identity ≥ 70%
- Acceptance criteria: TM-score ≥ 0.5, sequence identity ≥ 40%, query coverage ≥ 70%

**Contact map transfer procedure:**
When a structural hit is found, the contact map is transferred from the template to the query using the sequence alignment output by Foldseek/MMseqs2:
1. Extract Cα coordinates from the FoldComp-compressed template structure
2. Apply alignment-based residue mapping (gap filling with mean-field approximation)
3. Compute Cα–Cα contact map (threshold: 10 Å) for the aligned residues
4. Pad/trim to query sequence length

This procedure is adapted from the Metagenomic-DeepFRI implementation (bioinf-mcb/Metagenomic-DeepFRI), which demonstrated 2–12× speedup using ONNX models and validated the contact-map-transfer approach.

**Benchmarks for Tier 1:**
- Foldseek search: 200K queries vs. 200M AFDB + 600M ESM Atlas → ~5–20 min on 8-core CPU with pre-indexed databases
- Contact map transfer: ~0.05 s/protein → 200K × 0.05 s = ~2.8 h sequential; trivially parallelizable to ~20 min with 8 workers

### 3.3 Tier 2: Sequence Homology with Contact Map Transfer

**Tool:** MMseqs2 with sensitivity `-s 7.5`, E-value cutoff 1e-5

For proteins not resolved by Tier 1, MMseqs2 sequence search against the PDB sequence database (clustered at 70% identity) finds sequence homologs with known structures. Contact maps are transferred via the same alignment-based procedure.

**Coverage expectation:** An additional 15–25% of UHGP proteins have detectable sequence homology (30–70% identity) to PDB entries. The PyOpal aligner (used in Metagenomic-DeepFRI) optimizes alignment accuracy for this step.

**Limitation:** Contact map transfer accuracy degrades below 40% sequence identity. For proteins with 30–40% identity to the template, saliency maps from the GCN should be flagged with reduced confidence. A per-protein `structure_confidence` metadata field (high/medium/low/sequence_only) is included in all output files.

### 3.4 Tier 3: ESMFold De Novo Prediction (GPU) / CNN Fallback (CPU)

**GPU environment:** ESMFold (ESM-2 650M backbone) predicts structure de novo.
- Speed: ~14 s per protein (350 residues) on a single A100/V100
- For 25K remaining unresolved proteins: ~97 h on 1 GPU; ~12 h on 8 GPUs (trivially parallel, embarrassingly so)
- Alternatively: batch ESMFold API calls against the EMBL service (rate-limited to 100 req/s for registered users) — acceptable for small residual sets
- ESMFold pLDDT scores are preserved and included in output as structural confidence metrics

**CPU-only (laptop) environment:**
- De novo structure prediction on CPU with ESMFold takes 10–30 min per protein — completely unacceptable for even a few thousand proteins
- **Fallback decision:** When running on CPU-only hardware AND no template is found, the system falls back to the DeepFRI CNN branch (sequence-only mode) automatically
- The user is informed via warning: `[WARNING] 12,432 proteins have no structural template. Running CNN-mode (lower accuracy). Use --gpu to enable ESMFold de novo prediction.`
- Prediction confidence is annotated in the output: `prediction_mode: gcn_high | gcn_medium | gcn_low | cnn_only`

### 3.5 Structure Resolution Decision Tree (Implementation)

```python
# Pseudocode for structure resolution tier logic
def resolve_structure(protein_id, sequence, config):
    # Tier 1: Foldseek lookup
    hit = foldseek_db.query(sequence,
                            min_tmscore=0.5,
                            min_identity=0.4,
                            min_coverage=0.7)
    if hit:
        contact_map = transfer_contact_map(hit, sequence)
        return contact_map, "gcn_high"

    # Tier 2: MMseqs2 sequence search
    hit = mmseqs2_db.query(sequence,
                            evalue=1e-5,
                            min_identity=0.3,
                            min_coverage=0.7)
    if hit:
        contact_map = transfer_contact_map(hit, sequence)
        confidence = "gcn_high" if hit.identity >= 0.5 else "gcn_medium"
        return contact_map, confidence

    # Tier 3: De novo or fallback
    if config.gpu_available and config.esmfold_enabled:
        structure = esmfold_predict(sequence)
        contact_map = extract_contact_map(structure)
        return contact_map, "gcn_low"
    else:
        return None, "cnn_only"  # triggers CNN branch
```

---

## 4. Inference Optimization

### 4.1 ONNX Model Conversion

**Problem:** TensorFlow model loading and graph compilation costs 10–15 s per invocation. TF's eager-mode overhead adds latency per batch.

**Solution:** Convert all eight DeepFRI model files (4 ontologies × 2 modes) to ONNX format using `tf2onnx`. ONNX Runtime enables:
- Cross-platform execution (CPU, CUDA, TensorRT, CoreML on Apple Silicon)
- Dynamic batching without TF session overhead
- ~2–5× faster inference than TensorFlow on CPU (ONNX Runtime CPU backend with graph optimizations)
- ~1.5–3× additional speedup on GPU via ONNX Runtime CUDA execution provider

**Conversion procedure:**
```bash
python -m tf2onnx.convert \
    --saved-model deepfri_mf_gcn.h5 \
    --output deepfri_mf_gcn.onnx \
    --opset 17 \
    --dynamic-axes "input:0": {0: "batch", 1: "num_residues"}
```

**Handling variable-length inputs (critical issue):**
GCN contact maps are L×L matrices (variable per protein). Two strategies:
1. **Padding + masking:** Pad all contact maps to `max_L` (e.g., 1024) within a batch; use attention masking to ignore pad tokens. Works well for batches of similar-length proteins.
2. **Length-bucketed batching:** Sort proteins by length into buckets (0–128, 128–256, 256–512, 512–1024, 1024+); batch proteins within each bucket. Reduces wasted compute from padding. Recommended approach.

### 4.2 Dynamic Batching Strategy

```
Proteins sorted by length
        │
        ▼
Length buckets: [<128] [128-256] [256-512] [512-1024] [1024+]
        │
        ▼
Per-bucket batch size (target: fill GPU memory to ~80%):
  - <128 residues:    batch_size = 256 (GPU) / 32 (CPU)
  - 128-256 residues: batch_size = 128 (GPU) / 16 (CPU)
  - 256-512 residues: batch_size = 64  (GPU) / 8  (CPU)
  - 512-1024 residues:batch_size = 32  (GPU) / 4  (CPU)
  - >1024 residues:   batch_size = 8   (GPU) / 1  (CPU)
        │
        ▼
ONNX Runtime InferenceSession (CUDA EP on GPU, CPU EP on laptop)
```

**Memory footprint per batch (GPU):**
- Contact map tensor: `batch × L × L × 1` float32
- Node feature tensor: `batch × L × 512` float32 (LSTM embedding)
- For batch=64, L=256: ~1.1 GB contact maps + ~0.8 GB features = ~2 GB per forward pass
- RTX 3080 (10 GB VRAM): fits 4 concurrent batches with model weights (~800 MB per model)

### 4.3 Model Serving Architecture

For HPC environments, a model server pattern decouples structure resolution from inference:

```
[Structure Resolution Workers]     [Inference Server]
  N × CPU workers                    GPU workers
  (Foldseek/MMseqs2/ESMFold)   →    ONNX Runtime
  Produce (protein_id,               Consume batches
   contact_map, embedding)    →      from shared queue
                                      Produce GO scores
```

**Recommended tooling:** Use Ray or Dask for worker orchestration on HPC; use a local queue (asyncio.Queue or multiprocessing.Queue) on laptops. This avoids heavyweight dependencies like Kubernetes.

**Model pre-loading:** All eight ONNX models are loaded once at process start. On a GPU workstation, total model memory: ~6–8 GB. For GPU with <8 GB VRAM, serialize predictions per ontology and reuse memory.

### 4.4 Parallelism Strategy by Environment

| Layer | Laptop (CPU) | Workstation (GPU) | HPC (4× A100) |
|---|---|---|---|
| Structure resolution | 4–8 threads (MMseqs2 native) | 8 threads + ESMFold GPU | 64+ cores; distributed |
| ONNX inference | 4–8 CPU threads (ORT) | 1× CUDA EP (ORT) | 4× CUDA EP, 1 per GPU |
| GO term post-processing | 2 threads | 4 threads | 16 threads |
| I/O (reading FASTA, writing TSV) | Async | Async | Parallel writers |

### 4.5 Throughput Projections

**Assumptions:**
- Average protein length: 350 residues
- GCN mode (ONNX, GPU, batch=64): ~0.8 ms/protein inference time
- CNN mode (ONNX, GPU, batch=128): ~0.3 ms/protein inference time
- Structure resolution (Tier 1+2): ~0.05 s/protein (parallel, 8 workers)
- Structure resolution (Tier 3, ESMFold): ~14 s/protein (GPU, serialized per GPU)

**End-to-end throughput (GCN + Tier 1/2 only, 80% coverage):**
- 200K × 0.8 = 160K proteins in GCN mode
- 200K × 0.2 = 40K proteins in CNN mode (or ESMFold queue)
- Wall time GPU workstation: ~20 min structure resolution + ~20 min inference + ~10 min I/O = **~50 min total**

---

## 5. Storage Architecture

### 5.1 The Storage Problem

Raw NPZ contact maps for 200K proteins:
- Average NPZ size: ~1–5 MB (L² scaling)
- Total for 200K proteins at mean L=350: ~150–300 GB
- Unacceptable for laptops; borderline for most workstations

### 5.2 FoldComp-Based Compressed Structure Cache

**FoldComp** (Steinegger lab, Bioinformatics 2023) compresses protein structures using internal coordinate representation + anchored Cartesian coordinates. Compression ratio vs. PDB mmCIF: ~10× (from ~100 KB to ~10 KB per structure). Reconstruction error: 0.08 Å (negligible for contact map derivation at 10 Å threshold).

**Storage for 200K UHGP proteins:**
- FoldComp archive (200K structures): ~2 GB (at ~10 KB/protein)
- Contact map cache (derived NPZ, kept on-disk as needed): generated on-the-fly and discarded after inference, OR cached to SSD for reruns

**Pre-built databases available for download:**
- AlphaFold Swiss-Prot: 2.9 GB
- ESM Metagenomic Atlas (HQ filtered): 114 GB
- Users download only the subset they need (the tool supports streaming decompression from FoldComp archives)

**Tiered storage strategy:**

```
Hot cache (RAM): Contact maps for current batch in memory
                 (~2 GB for batch_size=64, L=350)

Warm cache (SSD): FoldComp archive for resolved templates
                  (~2 GB for 200K proteins)
                  Evicted after run unless --cache flag is set

Cold storage: AlphaFold/ESM databases (user-downloaded)
              Accessed via Foldseek index (memory-mapped)
              NOT copied to local disk for laptop users
              → Foldseek supports remote MMDB format
```

### 5.3 On-the-Fly Contact Map Computation

Contact maps are never written to disk in the default pipeline. They are computed in memory from FoldComp-decompressed Cα coordinates and fed directly to the ONNX inference engine as float32 tensors. This eliminates the 150–300 GB intermediate storage requirement entirely.

```python
def compute_contact_map_in_memory(foldcomp_bytes: bytes,
                                   threshold_A: float = 10.0) -> np.ndarray:
    structure = foldcomp.decompress(foldcomp_bytes)  # ~1 ms
    ca_coords = structure.get_ca_coordinates()        # L × 3
    dist_matrix = cdist(ca_coords, ca_coords)         # L × L
    contact_map = (dist_matrix < threshold_A).astype(np.float32)
    return contact_map  # L × L, no disk I/O
```

---

## 6. CLI and Packaging

### 6.1 Design Principles

Target users are microbiome researchers accustomed to EggNOG-mapper, HUMAnN, or Prokka. Design requirements:
- `pip install deepfri-scale` installs everything (including compiled dependencies)
- Single command to run: `deepfri-scale annotate input.faa -o results/`
- No manual model download step (auto-download on first run, like EggNOG-mapper)
- Clear progress reporting with ETA
- Explicit warnings when falling back to lower-accuracy modes

### 6.2 Package Structure

```
deepfri_scale/
├── __init__.py
├── cli.py               # Click-based CLI entrypoint
├── pipeline.py          # Orchestration (structure resolution + inference)
├── structure/
│   ├── foldseek.py      # Tier 1: Foldseek DB search
│   ├── mmseqs2.py       # Tier 2: MMseqs2 search
│   ├── esmfold.py       # Tier 3: ESMFold wrapper
│   ├── contact_map.py   # Contact map computation + transfer
│   └── foldcomp_cache.py# FoldComp read/write
├── inference/
│   ├── model_manager.py # ONNX model loading + session management
│   ├── batcher.py       # Length-bucketed dynamic batcher
│   └── runner.py        # Inference loop
├── interpretability/
│   ├── gradcam.py       # GradCAM saliency maps
│   ├── pgexplainer.py   # PGExplainer subgraph attribution
│   └── active_site.py   # Active site cross-reference (UniProt/PDB)
├── output/
│   ├── formatter.py     # TSV/JSON/GFF output
│   └── visualization.py # PyMOL script generation
├── models/              # ONNX model files (downloaded on first run)
└── databases/           # DB index files (downloaded on first run)
```

### 6.3 CLI Design

```bash
# Basic usage (laptop-friendly, auto-detects hardware)
deepfri-scale annotate proteins.faa -o results/

# Specify ontologies
deepfri-scale annotate proteins.faa -o results/ --ontologies MF BP

# Use local AlphaFold database (pre-downloaded)
deepfri-scale annotate proteins.faa -o results/ --db /data/afdb_foldcomp/

# HPC mode with explicit GPU and parallelism
deepfri-scale annotate proteins.faa -o results/ \
    --gpu \
    --workers 16 \
    --batch-size 128 \
    --esmfold-fallback  # enables de novo for unresolved proteins

# Generate interpretability output
deepfri-scale annotate proteins.faa -o results/ \
    --saliency gradcam \       # or: pgexplainer, both
    --active-site-check        # cross-reference against UniProt active sites

# Download databases (first-time setup)
deepfri-scale setup --db afdb_swissprot  # 2.9 GB
deepfri-scale setup --db esm_atlas_hq   # 114 GB
deepfri-scale setup --db pdb            # 50 GB

# Pipeline integration mode (reads from stdin, writes to stdout)
cat proteins.faa | deepfri-scale annotate --stdout | downstream_tool

# EggNOG-mapper compatible output
deepfri-scale annotate proteins.faa -o results/ --format emapper
```

### 6.4 Output Formats

**Primary output (TSV, compatible with EggNOG-mapper columns):**
```
#query_name  GO_terms          GO_scores        EC_number  prediction_mode  structure_source  max_score
prot_001     GO:0003677,…      0.87,0.72,…      3.1.1.-    gcn_high         afdb_hit          0.87
prot_002     GO:0005215,…      0.91,0.65,…      -          gcn_medium       mmseqs2_hit       0.91
prot_003     GO:0008152,…      0.61,…           -          cnn_only         no_structure      0.61
```

**Saliency output (JSON, per-protein, only when --saliency is set):**
```json
{
  "protein_id": "prot_001",
  "go_term": "GO:0003677",
  "method": "gradcam",
  "residue_scores": [0.12, 0.88, 0.91, …],
  "active_site_overlap": {"known_residues": [42, 43, 119], "overlap_fraction": 0.67}
}
```

**PyMOL visualization script:** Generated alongside saliency JSON for biologist review in PyMOL.

### 6.5 Progress and Hardware Auto-Detection

```
$ deepfri-scale annotate 200k_proteins.faa -o results/

deepfri-scale v1.0.0
Hardware: CPU (8 cores), 16 GB RAM, No GPU detected
Mode: CPU-optimized (contact map transfer + ONNX CPU inference)
Note: Use --gpu on a GPU-enabled machine for 15× speedup

Database: AlphaFold Swiss-Prot (local, /home/user/.deepfri_scale/afdb/)
Loading ONNX models...  [✓] 8 models loaded (3.2 GB)

[Structure Resolution]
  Tier 1 (Foldseek):  ████████████████░░░  142,531 / 200,000 (71.3%) [12:34]
  Tier 2 (MMseqs2):   ████████████░░░░░░░   38,201 / 57,469  (66.5%) [08:12]
  Tier 3 (CNN mode):  19,268 proteins → sequence-only prediction (9.6%)

[Inference]
  GCN mode:    ████████████████████  180,732 proteins  [38:42]
  CNN mode:    ████████████████████   19,268 proteins  [02:18]

[Output]
  Writing results/annotations.tsv ... [✓]
  Writing results/summary.json ...    [✓]

Done. 200,000 proteins annotated in 01:04:31
  GCN (high confidence):   142,531 (71.3%)
  GCN (medium confidence):  38,201 (19.1%)
  CNN (sequence-only):      19,268  (9.6%)
Results: results/annotations.tsv
```

### 6.6 Packaging and Distribution

- **PyPI package:** `deepfri-scale` with platform wheels for Linux (x86_64, aarch64), macOS (x86_64, arm64), Windows
- **Conda package:** `conda install -c bioconda deepfri-scale` (bioinformatics community standard)
- **Bioconda-compatible:** Follows bioconda guidelines (versioned dependencies, CI testing on all platforms)
- **Docker/Singularity image:** `docker pull deepfri-scale:1.0.0` — includes GPU-enabled base image (CUDA 12.x) and CPU-only image
- **Model and database auto-download:** Uses `pooch` library with SHA256 verification; stored in `~/.deepfri_scale/`
- **Minimal dependencies:** ONNX Runtime, NumPy, Biopython, Click, Rich (for progress), requests. Heavy ML frameworks (TensorFlow, PyTorch) are NOT required at inference time.

---

## 7. Interpretability Layer

### 7.1 The Interpretability Problem

The 2024 arXiv paper "DeepFRI Demystified" (arxiv:2512.00642) demonstrates that DeepFRI's GradCAM saliency maps, while useful, have significant limitations:
- **Broad attribution:** GradCAM highlights wide swaths of the structure rather than specific functional residues
- **Conserved motif bias:** The model often attributes predictions to conserved structural scaffolds rather than catalytic residues
- **Robustness concerns:** Adversarial mutations require disruption of >60% of residues to flip predictions — suggesting the model relies on distributed signals, not single active sites

This means a raw saliency score without biological context is insufficient for biologist validation.

### 7.2 Multi-Layer Interpretability Strategy

**Layer 1 — GradCAM (fast, broad):**
Generated by default for top-3 GO term predictions per protein. Produces residue-level heat maps that highlight the most influential structural regions. Fast: ~50 ms per protein (ONNX, GPU).

**Layer 2 — PGExplainer (precise, on-demand):**
Perturbation-based graph explainer that identifies the minimal subgraph driving each prediction. More computationally expensive (~2–5 s per protein) but pinpoints specific catalytic residues. Generated on-demand (`--saliency pgexplainer`) or for a user-specified subset.

**Layer 3 — Active Site Cross-Reference:**
For each predicted GO term, query the UniProt functional annotation database (via local indexed copy or API) to retrieve known active site residues for structurally similar proteins. Compute overlap fraction between saliency-highlighted residues and known active sites.

```
active_site_overlap = |saliency_top10% ∩ known_active_site| / |known_active_site|
```

An overlap fraction > 0.5 gives a biologist high confidence that the model is reasoning about the correct biochemical mechanism. Output includes a per-prediction `biological_support` flag.

**Layer 4 — Sequence Conservation Overlay:**
Where a multiple sequence alignment (MSA) can be retrieved (via HHblits or from the MMseqs2 search results), compute per-residue conservation scores. Compare GradCAM scores against conservation: a well-validated prediction shows saliency concentrated at positions that are highly conserved in the ortholog group AND known to be functionally relevant.

### 7.3 Biologist-Facing Output

**PyMOL visualization script** (auto-generated):
```python
# Auto-generated by deepfri-scale v1.0.0
# Load structure and color by saliency for GO:0003677 (DNA binding)
load prot_001_template.pdb
spectrum b, blue_white_red, minimum=0, maximum=1
# Known active site residues (from UniProt P00533)
show sticks, resi 42+43+119
color yellow, resi 42+43+119
# GradCAM top-10% residues
color red, resi 38+41+42+43+44+45+117+119+120+122
```

**HTML report (optional, `--report html`):**
Interactive report with:
- Protein summary table with GO predictions, confidence scores, mode
- Per-protein expandable panel with saliency heat map mapped onto sequence
- Known active site comparison with overlap score
- Structural alignment image (template vs. query)

**Plain-text annotation in TSV:**
For bioinformatics pipeline users who don't need visualization, the TSV includes a `saliency_summary` column: `top_residues:42,43,119;known_overlap:0.67;flag:high_confidence`

### 7.4 Validation Guidance for Biologists

The tool output includes a documentation link and brief inline guidance:
```
# Confidence interpretation guide:
# gcn_high + biological_support:high → Strong prediction; check saliency map
# gcn_medium + biological_support:medium → Use as hypothesis; experimental validation recommended
# cnn_only → Sequence-only prediction; treat as exploratory only
# For all novel predictions: cross-check with EggNOG-mapper, InterProScan
```

---

## 8. Workflow Integration

### 8.1 EggNOG-Mapper Compatibility

The primary TSV output format mirrors EggNOG-mapper's `.emapper.annotations` format:
- Same column order for GO terms, EC numbers, KEGG pathways (where available)
- Compatible with downstream tools (R packages: `clusterProfiler`, `topGO`; Python: `goatools`)
- Includes EggNOG OG column (populated where MMseqs2 search hits eggNOG clusters)

### 8.2 Nextflow Module

A Nextflow DSL2 module for drop-in integration:

```nextflow
// modules/deepfri_scale.nf
process DEEPFRI_SCALE {
    tag "$meta.id"
    label 'process_high'
    container 'deepfri-scale:1.0.0'

    input:
    tuple val(meta), path(fasta)
    path db

    output:
    tuple val(meta), path("${meta.id}.annotations.tsv"), emit: annotations
    tuple val(meta), path("${meta.id}.saliency.json"),   emit: saliency, optional: true
    path "versions.yml",                                  emit: versions

    script:
    def gpu_flag = task.accelerator ? '--gpu' : ''
    """
    deepfri-scale annotate \\
        $fasta \\
        --db $db \\
        --output ${meta.id} \\
        --format tsv \\
        --workers $task.cpus \\
        $gpu_flag
    """
}
```

### 8.3 Snakemake Rule

```python
rule deepfri_scale:
    input:
        fasta = "proteins/{sample}.faa",
        db    = config["deepfri_db"]
    output:
        tsv   = "annotations/{sample}.deepfri.tsv"
    params:
        gpu   = "--gpu" if config.get("use_gpu") else ""
    threads: config.get("threads", 8)
    shell:
        "deepfri-scale annotate {input.fasta} "
        "--db {input.db} -o annotations/{wildcards.sample} "
        "--workers {threads} {params.gpu}"
```

### 8.4 CWL Tool Definition

A CWL CommandLineTool descriptor is provided for Galaxy/Terra/DNAnexus compatibility.

### 8.5 Integration with Existing Metagenomics Workflows

**Standard metagenomics annotation pipeline integration point:**
```
Raw reads → Assembly (Megahit/metaSPAdes) → ORF prediction (Prodigal)
    → [EggNOG-mapper] → GO/COG/KEGG annotations
    → [deepfri-scale]  → Structure-aware GO annotations (complementary)
    → [InterProScan]   → Domain annotations
    → Combined output (merge on protein ID)
```

deepfri-scale adds value to proteins that:
1. Have no EggNOG ortholog (novel microbial proteins — common in gut metagenomics)
2. Have a known structure but no functional annotation (dark proteome)
3. Require residue-level functional mapping

The tool explicitly does NOT try to replace EggNOG-mapper; the recommended workflow runs both in parallel and merges results, using deepfri-scale's GCN predictions as evidence for proteins with structural data and EggNOG's orthology-based annotations as the primary source for well-characterized proteins.

---

## 9. Modularity and Future Extensions

### 9.1 Plugin Architecture

The pipeline is designed as a set of loosely coupled stages with defined interfaces:

```python
class StructureResolver(Protocol):
    def resolve(self, protein_id: str, sequence: str) -> StructureResult: ...

class InferenceBackend(Protocol):
    def predict(self, batch: ProteinBatch) -> PredictionBatch: ...

class InterpretabilityMethod(Protocol):
    def explain(self, model, input, prediction) -> SaliencyMap: ...

class OutputFormatter(Protocol):
    def write(self, predictions: list[Prediction], path: str) -> None: ...
```

New structure resolvers, inference backends, or interpretability methods can be added without modifying core pipeline logic.

### 9.2 Protein-Protein Interaction (PPI) Extension

The GCN architecture can be extended to model PPI features:

**Short-term (6 months):** Add a PPI context feature to the CNN branch:
- For each query protein, retrieve known interaction partners from STRING DB
- Compute co-occurrence GO enrichment for partners
- Append as an additional input feature vector to the classifier head

**Medium-term (12 months):** Graph-level extension for PPI networks:
- Represent a protein complex or co-regulated cluster as a higher-order graph
- Nodes = proteins; edges = PPI evidence
- Node features = individual DeepFRI GCN embeddings (already computed)
- Second-level GCN learns complex-level functional predictions
- Compatible with co-elution MS data (AP-MS, thermal proximity coaggregation)

**Architecture change required:** Add a `protein_graph` input channel to the prediction pipeline. The existing per-protein GCN embeddings serve as node features for the second-level graph — no retraining of the base model needed.

### 9.3 Model Update Path

The ONNX model files are versioned and independently updatable:
- Base DeepFRI models can be updated to v2 (retrained on AlphaFold structures per Metagenomic-DeepFRI v1.1) without code changes
- ESM2-based sequence encoder can replace the LSTM encoder as a drop-in (same embedding dimension, different weights)
- New ontology classifiers (e.g., PANTHER pathways, Reactome) can be added as additional ONNX model files

---

## 10. Testing and Validation

### 10.1 Correctness Validation

**Benchmark dataset:** CAFA3 targets with experimentally verified GO annotations (2,259 proteins with ≥1 GO term, MF/BP/CC)

**Metrics:**
- Area Under Precision-Recall Curve (AUPR) per ontology namespace
- Fmax score (maximum F-measure across score thresholds)
- Comparison baseline: original DeepFRI on same proteins (should match within ±2% to confirm ONNX conversion correctness)

**Regression test suite:**
```bash
deepfri-scale validate --test-set cafa3_mf.faa --expected cafa3_mf.tsv --tolerance 0.02
```

**Contact map transfer validation:**
- Gold standard: 500 UHGP proteins with AlphaFold structures (ground truth contact map from full AFDB download)
- Test: transfer contact map from best sequence homolog
- Metric: contact map precision at L/5 (standard structural biology benchmark)
- Target: ≥ 85% of transferred contact maps achieve precision ≥ 0.5 at L/5

### 10.2 Performance Benchmarks

**Throughput benchmarks (CI, run on every release):**

| Benchmark | Metric | Target |
|---|---|---|
| 10K proteins, CPU, 8 threads | Wall time | < 60 min |
| 10K proteins, GPU (A10) | Wall time | < 5 min |
| 200K proteins, GPU (A100) | Wall time | < 90 min |
| Memory peak (CPU, 200K) | RSS | < 16 GB |
| Memory peak (GPU, 200K) | VRAM | < 24 GB |
| Model cold-start | Time to first result | < 30 s |

**Benchmark script:**
```bash
deepfri-scale benchmark --n-proteins 10000 --hardware cpu --threads 8
```

### 10.3 Unit and Integration Tests

**Unit tests (pytest):**
- Contact map computation from known PDB structure (compare against reference)
- ONNX inference session output matches TF model output (within float32 tolerance)
- Length-bucketed batcher produces correct batches with proper padding
- FoldComp decompression → contact map round-trip
- Output TSV parsing + column validation

**Integration tests:**
- End-to-end: 100 proteins through full pipeline (Tier 1 → 3 → inference → output)
- EggNOG-mapper output format compatibility (load into R `clusterProfiler`)
- Nextflow module: test with nf-test framework
- Saliency map generation + active site cross-reference

**Property-based tests (Hypothesis library):**
- Variable-length sequence inputs produce correctly-shaped contact maps
- Batch size variation does not affect per-protein predictions (regression test for batching bugs)

### 10.4 Biological Validation on UHGP

**Concordance with EggNOG-mapper:**
- Run both tools on a 10K protein subset of UHGP
- Target: ≥ 70% concordance (GO term overlap at depth ≤ 3) for proteins where EggNOG assigns high-confidence annotations
- Note: Lower concordance is expected for novel proteins — this is the target use case

**Active site validation:**
- For UHGP proteins with PDB structures (can retrieve from PDB-in-UHGP list), compare GradCAM saliency top-10% residues against PDB-annotated active sites
- Target: ≥ 50% overlap fraction for enzymes

**Known enzyme subset:**
- Select 1,000 UHGP proteins with known EC numbers (from HUMAnN/MetaCyc assignment)
- Run deepfri-scale EC prediction
- Target: ≥ 80% correct at EC level 3 (first three digits)

---

## 11. Resource Requirements and Performance Targets

### 11.1 Laptop (Minimal Environment)

**Hardware:** 8-core CPU, 16 GB RAM, no GPU, SSD storage

**Setup:**
- Download: AlphaFold Swiss-Prot database (2.9 GB) + ONNX models (~1.5 GB) = 4.4 GB
- Foldseek index pre-built: ~8 GB for Swiss-Prot 3Di + sequence
- Total disk required (databases + models + temp files): ~15 GB

**Performance for 200K proteins:**

| Stage | Time | Notes |
|---|---|---|
| Foldseek search (Tier 1) | ~45 min | Against Swiss-Prot only (not ESM Atlas on laptop) |
| MMseqs2 search (Tier 2) | ~25 min | Against PDB sequences |
| Structure resolution total | ~70 min | ~65% coverage via Tier 1+2 |
| CNN fallback (35K proteins) | ~8 min | ONNX CPU, batch=32 |
| GCN inference (165K proteins) | ~55 min | ONNX CPU, batch=8, 8 threads |
| Output writing | ~5 min | TSV + JSON saliency (disabled by default) |
| **Total** | **~2.5 h** | No ESMFold de novo |

**Memory peak:** ~8–10 GB RAM (Foldseek index memory-mapped)

**Laptop caveats:**
- ESM Atlas (114 GB) is not feasible for laptop users; omitted from Tier 1
- ESMFold de novo is disabled (CPU-only is too slow)
- Swiss-Prot only gives ~50–60% structure coverage for UHGP proteins; CNN fallback handles the rest

### 11.2 Workstation (GPU, Single RTX 3080 / A5000)

**Hardware:** 16-core CPU, 32 GB RAM, RTX 3080 (10 GB VRAM) or A5000 (24 GB), NVMe SSD

**Setup:**
- AlphaFold Swiss-Prot + ESM Atlas HQ: ~117 GB
- ONNX models: ~1.5 GB
- Total disk: ~130 GB

**Performance for 200K proteins:**

| Stage | Time | Notes |
|---|---|---|
| Foldseek search (Tier 1) | ~8 min | Against full AFDB + ESM Atlas HQ |
| MMseqs2 search (Tier 2) | ~6 min | Against PDB |
| ESMFold de novo (Tier 3) | ~40 min | ~20K proteins × 14 s / 8 GPU batches concurrent |
| GCN inference (175K proteins) | ~18 min | ONNX CUDA EP, batch=64 |
| CNN inference (5K proteins) | ~1 min | ONNX CUDA EP, batch=128 |
| Output writing | ~3 min | |
| **Total** | **~76 min** | Full coverage |

**Memory peak:** ~24 GB RAM, ~9 GB VRAM

### 11.3 HPC Node (4× A100 80 GB)

**Hardware:** 128-core CPU (2× EPYC), 512 GB RAM, 4× A100 80 GB, fast parallel filesystem (Lustre/BeeGFS), InfiniBand

**Performance for 200K proteins:**

| Stage | Time | Notes |
|---|---|---|
| Foldseek search (Tier 1) | ~3 min | GPU-accelerated MMseqs2-GPU, AFDB + ESM Atlas |
| MMseqs2 search (Tier 2) | ~2 min | 128 CPU threads |
| ESMFold de novo (Tier 3) | ~8 min | 20K proteins, 4 GPUs, embarrassingly parallel |
| GCN inference (175K proteins) | ~5 min | 4× ONNX CUDA EP, distributed across GPUs |
| CNN inference (5K proteins) | ~30 s | |
| Output writing | ~1 min | Parallel writers |
| **Total** | **~20 min** | Full coverage |

**SLURM job template:**
```bash
#!/bin/bash
#SBATCH --job-name=deepfri_scale
#SBATCH --nodes=1
#SBATCH --ntasks=4
#SBATCH --gpus-per-task=1
#SBATCH --cpus-per-task=32
#SBATCH --mem=256G
#SBATCH --time=01:00:00

module load cuda/12.1 singularity

singularity exec --nv deepfri-scale_gpu.sif \
    deepfri-scale annotate 200k_proteins.faa \
    --db /scratch/shared/afdb/ \
    --gpu --workers 128 --batch-size 128 \
    --esmfold-fallback \
    -o /scratch/$USER/deepfri_results/
```

### 11.4 Summary Performance Table

| Environment | Wall Time (200K proteins) | Structure Coverage | Peak RAM | Peak VRAM |
|---|---|---|---|---|
| Laptop (8-core CPU, no GPU) | ~2.5 h | ~65% GCN, 35% CNN | 10 GB | — |
| Workstation (16-core + 1× GPU) | ~76 min | ~97% GCN, 3% CNN | 24 GB | 9 GB |
| HPC (128-core + 4× A100) | ~20 min | ~99% GCN, 1% CNN | 256 GB | 80 GB/GPU |

---

## 12. Bottleneck Analysis and Scalability Ceilings

### 12.1 Identified Bottlenecks

**Bottleneck 1: Foldseek Database Search I/O**
- Symptom: Foldseek index (AFDB + ESM Atlas) exceeds 120 GB; random access patterns thrash spinning disk
- Impact: 3× slowdown on HDD vs. NVMe SSD
- Mitigation: Require NVMe or RAM-backed storage for full databases; document minimum storage requirements; provide smaller Swiss-Prot-only option for laptop users
- Benchmark missing: Per-database search throughput vs. storage medium

**Bottleneck 2: ESMFold De Novo Memory Pressure**
- Symptom: ESMFold 650M model requires ~16 GB VRAM; conflicts with ONNX inference models on single GPU
- Impact: On GPUs < 24 GB VRAM, must serialize ESMFold and inference (cannot overlap)
- Mitigation: Use separate GPU contexts for ESMFold vs. inference, or schedule ESMFold as a pre-pass before loading inference models
- Benchmark missing: Multi-GPU GPU memory allocation strategy under concurrent ESMFold + GCN inference

**Bottleneck 3: Contact Map Computation for Long Proteins**
- Symptom: L × L matrix computation is O(L²); for L > 1000, contact map is >4 MB and takes >100 ms to compute
- Impact: ~5% of UHGP proteins are > 1,000 residues; these create disproportionate batching delays
- Mitigation: Cap contact map at a sliding window (default: 1,000 residue window; proteins > 1,000 are processed in segments); document accuracy trade-off
- Benchmark missing: Accuracy delta for windowed vs. full contact maps on long proteins

**Bottleneck 4: ONNX Dynamic Shape Batching Overhead**
- Symptom: Variable protein lengths within a bucket still require zero-padding to the max length in the bucket; padding fraction can be high for uneven length distributions
- Impact: Up to 2× wasted computation for highly variable-length batches
- Mitigation: Tighter bucketing (8 buckets instead of 5); length-sorted FASTA input; histogram analysis of UHGP length distribution before setting bucket boundaries
- Benchmark missing: Optimal bucket boundaries for UHGP length distribution (median ~320 aa, 95th percentile ~900 aa)

**Bottleneck 5: Saliency Map Computation Throughput**
- Symptom: GradCAM requires a backward pass through the ONNX model; ONNX Runtime does not natively support gradients
- Impact: GradCAM must be computed using PyTorch or TensorFlow backend (reloading model in TF/PT), or via finite-difference approximation (expensive)
- Mitigation: Maintain a parallel PyTorch port of the GCN for saliency-only (inference-only ONNX for prediction, PT for saliency). Alternatively, use ONNX gradient operators (supported in ORT ≥ 1.16 for training mode). This is a significant engineering effort.
- Benchmark missing: Saliency throughput comparison: TF GradCAM vs. PT GradCAM vs. finite-difference vs. ORT training mode

**Bottleneck 6: Output File I/O for Saliency at Scale**
- Symptom: JSON saliency files for 200K proteins × 4 ontologies = 800K files; filesystem metadata overhead
- Impact: On HPC shared filesystems (Lustre), millions of small files cause severe metadata server load
- Mitigation: Use HDF5 or Zarr as the saliency output format (single file, internally indexed); provide converter to per-protein JSON on demand
- Benchmark missing: File I/O throughput on typical HPC Lustre vs. NVMe for 800K small files

### 12.2 Scalability Ceilings

**Sequence length ceiling:** The current GCN architecture handles up to L=1,024 residues (LSTM context limit). Proteins exceeding this length (rare in gut metagenomics but present in some phage proteins) are processed with windowed contact maps. Accuracy impact: unknown; benchmark needed.

**Database coverage ceiling:** Even with AFDB + ESM Atlas, ~10–15% of highly novel microbial proteins (true "dark proteome" — no detectable homologs) will lack structural templates. CNN-mode predictions for these proteins have AUPR ~0.35 vs. ~0.58 for GCN. This ceiling is a biological limitation, not an engineering one.

**GO term prediction ceiling:** DeepFRI is trained on GO terms with ≥ 50 positive training examples. Rare GO terms (< 50 annotated proteins in training set) are absent from the prediction vocabulary. For gut microbiome-specific functions (novel biosynthetic pathways, phage defense mechanisms), the model may produce no prediction or a distant proxy GO term. Future work: fine-tuning on gut microbiome-specific training data.

**Multi-domain protein ceiling:** DeepFRI treats the full protein as a single graph. Multi-domain proteins with independent functional domains are assigned a single GO prediction for the entire protein. Domain-segmented prediction (using Pfam domain boundaries) is a planned extension.

**Scalability beyond 200K:** The pipeline is linearly scalable to 1M+ proteins:
- Foldseek search time scales approximately linearly with query count
- ONNX inference is perfectly batch-parallelizable
- At 1M proteins on 4× A100: estimated ~100 min total
- Disk footprint for 1M proteins (contact maps, on-disk cache): ~10 GB (FoldComp)

### 12.3 Missing Benchmarks (Priority Order)

1. **UHGP-specific protein length distribution** → needed to optimize bucket boundaries
2. **Structure coverage empirical measurement** → run Foldseek on 10K UHGP proteins against AFDB + ESM Atlas; measure actual hit rate (not estimated)
3. **ONNX vs. TF inference throughput** → measure actual speedup on representative UHGP batch (mixed lengths)
4. **Contact map transfer accuracy** → compare transferred vs. true contact maps for 500 UHGP proteins with known AFDB structures
5. **GradCAM throughput** → benchmark saliency computation time per protein, ONNX vs. PyTorch vs. finite-difference
6. **Multi-GPU scaling efficiency** → measure speedup from 1→2→4 A100 GPUs (expect near-linear for embarrassingly parallel stages, sublinear for shared-memory stages)
7. **HPC filesystem throughput** → benchmark output writing on Lustre vs. NVMe for 200K TSV rows + 800K JSON saliency files

---

## 13. Rollout Roadmap

### Phase 1: Foundation (Months 1–3)
**Deliverable: deepfri-scale v0.1 — ONNX inference + contact map transfer**

- [ ] Convert all 8 DeepFRI TF models to ONNX (tf2onnx)
- [ ] Implement length-bucketed batcher
- [ ] Implement Tier 2 contact map transfer (MMseqs2 → alignment → contact map)
- [ ] Basic CLI: `deepfri-scale annotate` with TSV output
- [ ] Unit tests + CAFA3 regression benchmark
- [ ] PyPI package (Linux x86_64)

**Performance gate:** ≥ 2× speedup over baseline TF pipeline on 10K proteins (CPU)

### Phase 2: Structure Pipeline (Months 3–5)
**Deliverable: deepfri-scale v0.5 — full three-tier structure resolution**

- [ ] Integrate Foldseek (Tier 1) with AFDB + Swiss-Prot FoldComp databases
- [ ] Integrate ESMFold (Tier 3, GPU-only) with automatic hardware detection
- [ ] FoldComp streaming decompression (no disk write for contact maps)
- [ ] CLI: hardware auto-detection, mode reporting, ETA
- [ ] Docker/Singularity GPU image
- [ ] Integration tests (end-to-end 1K proteins)
- [ ] Conda/bioconda recipe

**Performance gate:** 200K proteins in < 90 min on RTX 3080

### Phase 3: Interpretability + Validation (Months 5–7)
**Deliverable: deepfri-scale v0.8 — interpretability layer + biological validation**

- [ ] GradCAM implementation (PyTorch backend for saliency)
- [ ] UniProt active site cross-reference database (local index)
- [ ] PyMOL script generation
- [ ] HTML report generator
- [ ] UHGP 10K validation: concordance with EggNOG-mapper, active site overlap
- [ ] Saliency output in HDF5 format

**Validation gate:** ≥ 70% EggNOG concordance; ≥ 50% active site overlap for enzymes

### Phase 4: Ecosystem Integration + Polish (Months 7–9)
**Deliverable: deepfri-scale v1.0 — production release**

- [ ] Nextflow DSL2 module + nf-test suite
- [ ] Snakemake wrapper
- [ ] CWL tool definition
- [ ] PGExplainer implementation (on-demand)
- [ ] Multi-platform wheels (macOS arm64, Windows)
- [ ] Documentation site (readthedocs)
- [ ] Full 200K UHGP benchmark paper
- [ ] SLURM job templates

### Phase 5: Extensions (Months 9–15)
**Deliverable: deepfri-scale v1.5 — PPI extension + model updates**

- [ ] ESM2 encoder replacement for LSTM
- [ ] Domain-segmented prediction (Pfam-guided)
- [ ] PPI context features (STRING DB integration)
- [ ] Second-level GCN for protein complex functional prediction
- [ ] Web UI (optional, for institutional deployments)

---

## References and Prior Art

- Gligorijevic et al. (2021). "Structure-based protein function prediction using graph convolutional networks." *Nature Communications*. https://www.nature.com/articles/s41467-021-23303-9
- Metagenomic-DeepFRI (bioinf-mcb/Metagenomic-DeepFRI). https://github.com/bioinf-mcb/Metagenomic-DeepFRI
- Lin et al. (2023). "Evolutionary-scale prediction of atomic-level protein structure with a language model." *Science*. https://www.science.org/doi/10.1126/science.ade2574
- Kim, Mirdita & Steinegger (2023). "Foldcomp: a library and format for compressing and indexing large protein structure sets." *Bioinformatics*. https://academic.oup.com/bioinformatics/article/39/4/btad153/7085592
- van Kempen et al. (2024). "Fast and accurate protein structure search with Foldseek." *Nature Biotechnology*. https://www.nature.com/articles/s41587-023-01773-0
- Camargo et al. (2024). "Protein family annotation for the Unified Human Gastrointestinal Proteome by DPCfam clustering." *Scientific Data*. https://www.nature.com/articles/s41597-024-03131-4
- arxiv:2512.00642 — "DeepFRI Demystified: Interpretability vs. Accuracy in AI Protein Function Prediction." https://arxiv.org/abs/2512.00642
- Cantalapiedra et al. (2021). "eggNOG-mapper v2: Functional Annotation, Orthology Assignments, and Domain Prediction at the Metagenomic Scale." *Molecular Biology and Evolution*. https://academic.oup.com/mbe/article/38/12/5825/6379734
- Steinegger & Söding (2017). "MMseqs2 enables sensitive protein sequence searching for the analysis of massive data sets." *Nature Biotechnology*.
