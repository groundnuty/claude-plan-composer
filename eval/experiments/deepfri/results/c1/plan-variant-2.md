# Plan

# DeepFRI Scalability Plan: Metagenomics-Scale Protein Function Annotation

**Target:** Annotate 200K proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog
**Date:** 2026-03-18
**Status:** Technical design proposal

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Current State Analysis](#2-current-state-analysis)
3. [Architecture Overview](#3-architecture-overview)
4. [Structure Acquisition Strategy](#4-structure-acquisition-strategy)
5. [Inference Optimization](#5-inference-optimization)
6. [CLI and Packaging Design](#6-cli-and-packaging-design)
7. [Interpretability Framework](#7-interpretability-framework)
8. [Workflow Integration](#8-workflow-integration)
9. [Modular Extension Points](#9-modular-extension-points)
10. [Testing and Validation](#10-testing-and-validation)
11. [Resource Requirements and Performance Targets](#11-resource-requirements-and-performance-targets)
12. [Implementation Roadmap](#12-implementation-roadmap)

---

## 1. Executive Summary

DeepFRI's Graph Convolutional Network (GCN) combines LSTM-derived sequence embeddings with protein contact maps to predict Gene Ontology (GO) terms across Molecular Function (MF), Biological Process (BP), and Cellular Component (CC) namespaces. Scaling to 200K+ metagenomic proteins requires solving four coupled problems: structure availability, inference throughput, usability, and interpretability.

This plan proposes a layered pipeline — **mDeepFRI-scale** — that:

- Resolves the structure bottleneck through a tiered structural lookup strategy rather than de novo prediction, reusing compressed databases (FoldComp) of AlphaFold/PDB structures via fast MMseqs2 homology search
- Converts the TensorFlow model to ONNX for 2–12× inference speedup on both CPU and GPU
- Packages the tool as a single `pip install` command with a `deepfri-annotate` CLI that mimics the ergonomics of EggNOG-mapper
- Provides biologically grounded interpretability via multi-method grad-CAM and residue-level annotations, with domain/motif cross-referencing
- Outputs TSV/GFF3 files compatible with downstream tools (Prokka, DRAM, EggNOG-mapper)
- Is built from the start with modular interfaces to support future protein-protein interaction (PPI) features

The 200K UHGP-50 cluster representatives can be fully annotated in under 4 hours on a GPU workstation and under 48 hours on a modern laptop.

---

## 2. Current State Analysis

### 2.1 DeepFRI Architecture

DeepFRI (Gligorijević et al., *Nature Communications* 2021) uses a two-branch architecture:

**Branch 1 — Sequence (LSTM Language Model):**
- Pre-trained bidirectional LSTM on Pfam domain sequences
- Produces per-residue embeddings (dimension 512) encoding evolutionary context
- This branch dominates predictive signal; the model works in CNN-only mode (sequence-only) when structures are unavailable

**Branch 2 — Structure (GCN):**
- Contact map: binary adjacency matrix at Cα–Cα distance ≤ 10 Å
- Multi-layer graph convolutional operations propagate sequence embeddings through structural topology
- Residue interactions enrich function signal for catalytic sites, binding pockets

**Inference modes:**
- `GCN mode`: sequence + contact map → higher confidence, especially for function driven by 3D architecture
- `CNN mode` (sequence-only fallback): no contact map required; accuracy is lower but still competitive

**Interpretability:** grad-CAM (gradient-weighted Class Activation Mapping) adapted for GCN identifies per-residue importance scores for each predicted GO term. Research has shown this approach highlights conserved motifs; precision varies and benefits from cross-validation with PGExplainer and excitation backpropagation.

### 2.2 Bottlenecks at Scale

| Problem | Root Cause | Impact at 200K proteins |
|---------|-----------|------------------------|
| Structure dependency | GCN requires Cα contact map | Only ~30% of UHGP-50 have AF2 structures; de novo prediction (AlphaFold2) costs ~2 GPU-hours/protein |
| TF inference speed | Single-protein batching, no ONNX | ~1 s/protein on CPU = 55 hours for 200K |
| Storage | PDB files ~500 KB each | 200K × 500 KB = ~100 GB per run |
| Setup complexity | Manual pip installs, no Docker | Not usable by biologists |
| Opacity | Score without explanation | Clinicians/ecologists reject "black box" annotations |
| No pipeline hooks | No stdin/stdout/GFF3 | Cannot drop into Snakemake/Nextflow pipelines |

### 2.3 Context: UHGP Catalog

The UHGP-50 cluster representatives (~4.7M sequences) represent a manageable entry point; a 200K subset (e.g., a single study's novel proteins) is the immediate target. Over 40% of UHGP proteins lack any functional annotation, making DeepFRI-scale annotation high-value. At UHGP-90 (13.9M) or UHGP-100 (170M) scale, the same architecture applies but requires HPC.

---

## 3. Architecture Overview

```
INPUT: FASTA (200K proteins)
         │
         ▼
┌─────────────────────────────────────────────────────────────┐
│  STAGE 1: STRUCTURE TIER RESOLUTION                         │
│                                                             │
│  1a. MMseqs2 vs FoldComp-PDB        → exact hit?           │
│  1b. MMseqs2 vs FoldComp-AlphaFold  → homolog hit?         │
│  1c. MMseqs2 vs FoldComp-ESMatlas   → low-identity hit?    │
│  1d. No hit → CNN-only (sequence fallback)                  │
│                                                             │
│  Contact map transferred via PyOpal alignment               │
└─────────────────────────────────────────────────────────────┘
         │
         ▼
┌─────────────────────────────────────────────────────────────┐
│  STAGE 2: BATCH INFERENCE ENGINE                            │
│                                                             │
│  DeepFRI ONNX models (GCN + CNN)                            │
│  Batch size: 64 (GPU) / 8 (CPU)                             │
│  Parallel workers: N_CPU or 1×GPU                           │
│  Outputs: GO term scores (MF, BP, CC)                       │
└─────────────────────────────────────────────────────────────┘
         │
         ▼
┌─────────────────────────────────────────────────────────────┐
│  STAGE 3: INTERPRETABILITY LAYER                            │
│                                                             │
│  Multi-method saliency: grad-CAM + excitation backprop      │
│  Cross-reference: InterPro domains, UniProt active sites    │
│  Confidence calibration: isotonic regression                │
└─────────────────────────────────────────────────────────────┘
         │
         ▼
┌─────────────────────────────────────────────────────────────┐
│  STAGE 4: OUTPUT FORMATTING                                 │
│                                                             │
│  TSV (EggNOG-compatible), GFF3, JSON-LD                     │
│  Per-protein: GO terms, scores, structure source, saliency  │
│  Summary: coverage stats, score distributions               │
└─────────────────────────────────────────────────────────────┘
```

### 3.1 Execution Modes

**Minimal (laptop, no GPU):**
- CPU-only ONNX inference
- Skip saliency computation (or run on subset)
- Process up to ~50K proteins overnight

**Standard (workstation, GPU):**
- GPU ONNX inference (CUDA)
- Full saliency on all proteins
- 200K in ~4 hours

**HPC (cluster):**
- Distributed via Snakemake/Nextflow
- One node per 50K chunk
- SLURM-aware resource allocation

---

## 4. Structure Acquisition Strategy

This is the most critical architectural decision. De novo structure prediction for 200K proteins is prohibitively expensive (AlphaFold2 requires ~2 GPU-hours per protein = 400K GPU-hours). The strategy below avoids de novo prediction entirely for the vast majority of proteins.

### 4.1 Tiered Structural Lookup

The pipeline queries a local mirror of compressed structural databases using MMseqs2, executing queries in decreasing priority order:

**Tier 1 — PDB (experimental structures, highest confidence)**
- Database: FoldComp-PDB (~500K structures, ~8 GB compressed)
- Threshold: ≥50% sequence identity, E-value ≤ 1e-5
- Expected hit rate for UHGP gut microbiome proteins: ~5–15%
- GCN mode with high-confidence contact map

**Tier 2 — AlphaFold Database Swiss-Prot (curated predicted structures)**
- Database: FoldComp-AF-SwissProt (~500K structures, 2.9 GB)
- Threshold: ≥30% identity + bidirectional coverage ≥80%
- Expected hit rate: additional ~20–30%
- GCN mode with moderate-confidence contact map; flag in output

**Tier 3 — AlphaFold TrEMBL (full predicted structures)**
- Database: FoldComp-AF-TrEMBL (214M entries, 1.1 TB compressed)
- Practical approach: use a pre-built MMseqs2 index; download only retrieved structures on demand
- Threshold: ≥25% identity + TM-score filtering
- Expected hit rate: additional ~25–35%

**Tier 4 — ESMatlas HQ (ESMFold predictions)**
- Database: FoldComp-ESMatlas-HQ (114 GB)
- For sequences with no AF2 match
- Lower threshold: ≥20% identity accepted, warn user

**Tier 5 — CNN Fallback (no structure)**
- Remaining unmatched sequences (~10–30% depending on dataset novelty)
- CNN-only mode (sequence-only DeepFRI branch)
- Explicitly flagged as `mode=sequence_only` in output with lower confidence estimates

### 4.2 Contact Map Transfer Protocol

When a structural template is found, the contact map is transferred to the query sequence via pairwise alignment:

1. PyOpal (SIMD-accelerated Smith-Waterman) aligns query to template
2. Alignment is used to map template Cα coordinates to query positions
3. Contact map is derived from mapped coordinates (Cα–Cα ≤ 10 Å)
4. Unaligned query positions (insertions relative to template) receive zero-padded rows/columns
5. Template identity and alignment coverage are stored in the output for user transparency

**Quality filter:** If alignment coverage < 60% or identity < 20%, the contact map is considered unreliable and the protein is routed to CNN mode with a warning.

### 4.3 Storage Strategy

| Database | Compressed Size | Access Strategy |
|----------|----------------|-----------------|
| FoldComp-PDB | ~8 GB | Local mirror (always downloaded) |
| FoldComp-AF-SwissProt | 2.9 GB | Local mirror (default) |
| FoldComp-AF-TrEMBL | 1.1 TB | On-demand decompression; indexed |
| FoldComp-ESMatlas-HQ | 114 GB | Optional; for novel microbiome |

FoldComp's random-access API allows decompressing individual structures in ~6 ms without extracting the entire archive. A local cache of recently decompressed structures (LRU, configurable size) avoids redundant decompression during batch runs.

**Laptop configuration:** Only PDB + AF-SwissProt required (~11 GB). This covers the majority of gut microbiome proteins with known homologs.

**Incremental database update:** A `deepfri-annotate db update` command mirrors new database releases using rsync checksumming.

---

## 5. Inference Optimization

### 5.1 TensorFlow → ONNX Conversion

The existing TensorFlow SavedModel is converted using `tf2onnx`:

```bash
python -m tf2onnx.convert \
  --saved-model trained_models/DeepFRI-GCN_molecular_function \
  --output models/deepfri_gcn_mf.onnx \
  --opset 17
```

This conversion is performed once per model variant (GCN×3 + CNN×3 = 6 models). The converted models are distributed with the package via HuggingFace Hub or a dedicated release asset (total ~800 MB).

**Estimated speedup:** 2–12× over native TF inference (consistent with benchmarks from Metagenomic-DeepFRI), primarily from:
- Operator fusion and constant folding in ONNX Runtime
- Elimination of TF session overhead per inference call
- Batch processing across the full protein set

### 5.2 Batch Inference Engine

The original DeepFRI processes one protein at a time. The batch engine:

1. **Sequence embedding pre-computation:** LSTM embeddings for all N proteins are computed in a single batched forward pass (padded to max sequence length in batch, with attention masking). This is the most expensive step and benefits most from batching.

2. **GCN batching:** Contact maps vary in size (protein length × length). For batching:
   - Proteins are bucketed by length (±50 aa bins)
   - Within each bucket, contact maps are zero-padded to uniform size
   - Batch size: 64 proteins on GPU (16 GB VRAM), 8 on CPU

3. **Parallelism:**
   - CPU mode: `multiprocessing.Pool` with worker count = N_CPU - 1
   - GPU mode: single GPU, async data loading via `prefetch_generator`
   - HPC mode: chunk input FASTA, one job per chunk via `parallel` or Snakemake

4. **Memory management:**
   - Contact maps loaded lazily from FoldComp; not held in RAM simultaneously
   - Embedding cache keyed by sequence hash; avoids recomputation for duplicate proteins

### 5.3 Model Quantization (Optional)

For CPU-only environments, INT8 quantization of the ONNX model reduces memory footprint by ~4× and improves throughput by ~2× with <1% accuracy drop:

```python
from onnxruntime.quantization import quantize_dynamic
quantize_dynamic("deepfri_gcn_mf.onnx", "deepfri_gcn_mf_int8.onnx")
```

Available as `--quantized` CLI flag. Default: disabled (FP32 for accuracy).

### 5.4 Throughput Estimates

| Hardware | Mode | Batch Size | Throughput | Time for 200K |
|----------|------|-----------|------------|---------------|
| MacBook Air M2 | CPU, FP32 | 8 | ~50 proteins/min | ~67 hours |
| MacBook Air M2 | CPU, INT8 | 16 | ~120 proteins/min | ~28 hours |
| Workstation + V100 | GPU, FP32 | 64 | ~800 proteins/min | ~4 hours |
| HPC 4×A100 | GPU, FP32 | 256 | ~3,200 proteins/min | ~1 hour |

Note: Structure lookup (MMseqs2) typically runs in parallel and is not the bottleneck. For 200K queries against FoldComp-AF-SwissProt: ~5 minutes on 8 CPU cores.

---

## 6. CLI and Packaging Design

### 6.1 Installation

```bash
pip install deepfri-scale
# or with GPU support:
pip install deepfri-scale[gpu]
```

The package:
- Publishes to PyPI with a `pyproject.toml`-based build (no setup.py)
- Has a minimal dependency tree: `onnxruntime`, `mmseqs2` (bundled binary), `pyopal`, `foldcomp`, `click`, `pandas`, `numpy`, `biopython`
- Optional: `onnxruntime-gpu` for GPU support (detected automatically)
- Pre-built wheels for Linux (x86_64, aarch64), macOS (arm64, x86_64)
- Docker image available: `docker pull ghcr.io/lab/deepfri-scale:latest`

### 6.2 First-Run Setup

```bash
deepfri-annotate setup
# Downloads ONNX models (~800 MB) and PDB+AF-SwissProt databases (~11 GB)
# Stores in ~/.deepfri/ by default; override with --db-path

deepfri-annotate setup --full
# Also downloads AF-TrEMBL and ESMatlas (~1.2 TB total; for HPC)
```

### 6.3 Main Annotation Command

```bash
deepfri-annotate run \
  --input proteins.faa \
  --output results/ \
  --threads 8 \
  [--gpu] \
  [--ontology mf,bp,cc] \
  [--min-score 0.3] \
  [--interpretability] \
  [--format tsv,gff3]
```

Flags follow EggNOG-mapper conventions deliberately. Output is written incrementally (proteins appended to output file as completed), so the user can monitor progress without waiting for job completion.

### 6.4 Output Files

```
results/
├── annotations.tsv          # Main annotation table (EggNOG-compatible columns)
├── annotations.gff3         # For Prokka/DRAM integration
├── saliency/
│   └── {protein_id}.json    # Per-protein residue importance scores
├── run_summary.txt          # Coverage stats, mode breakdown, timing
└── deepfri_run.log          # Full verbose log
```

**Main TSV columns** (modeled on EggNOG-mapper output for drop-in compatibility):

```
query_name  seed_ortholog  score  go_terms  go_names  go_namespace
structure_source  structure_identity  inference_mode
mf_terms  bp_terms  cc_terms
```

### 6.5 Progress and Logging

- Progress bar via `tqdm` with ETA, current protein, and mode (GCN/CNN)
- `--verbose` flag for debug output
- `--quiet` flag for pipeline use (only warnings/errors to stderr)
- Checkpointing: if run interrupted, resumes from last completed protein

### 6.6 Conda Recipe

For bioconda distribution (preferred by bioinformaticians):

```yaml
# meta.yaml
package:
  name: deepfri-scale
  version: 1.0.0
requirements:
  run:
    - python >=3.10
    - onnxruntime
    - mmseqs2
    - foldcomp
```

---

## 7. Interpretability Framework

Biologists need to verify predictions before acting on them. The interpretability framework has two layers: **saliency mapping** (which residues drove the prediction?) and **biological grounding** (do those residues correspond to known functional features?).

### 7.1 Multi-Method Saliency

Three complementary methods are computed for each confident prediction (score ≥ 0.5):

**Method 1 — Grad-CAM (default)**
- Gradient of predicted GO term score with respect to final GCN layer activations
- Produces continuous residue importance scores [0, 1]
- Fast: ~50 ms/protein on GPU
- Captures broad functional regions (e.g., binding domains)
- Known limitation: may highlight conserved scaffold residues rather than true active site

**Method 2 — Excitation Backpropagation (optional, `--interp-full`)**
- Propagates relevance backward through the network using only positive contributions
- Higher sparsity than grad-CAM; identifies discrete hotspot residues
- ~150 ms/protein on GPU

**Method 3 — PGExplainer (optional, `--interp-full`)**
- Graph-specific explainer: learns a mask over graph edges (contacts) that are most important for the prediction
- Best at identifying individual catalytic residues and binding site contacts
- ~500 ms/protein; recommended for high-confidence hits only

**Ensemble confidence:** When two or more methods agree on the same residue (within 5 Å), the residue is flagged as a high-confidence functional site. This ensemble agreement metric is stored in the output.

### 7.2 Biological Grounding

Saliency scores alone are not interpretable to a biologist. Each predicted GO term is contextualized:

**InterPro/Pfam cross-reference:**
- The top-scoring residue regions are compared against InterPro domain boundaries (via an embedded lightweight HMM scan using `pyhmmer`)
- If saliency peak overlaps a known Pfam domain, output includes: domain name, accession, E-value, coverage
- Example: "GO:0016787 (hydrolase activity) — saliency residues 142–198 overlap PF00150 (cellulase, E=1e-42)"

**UniProt active site annotation:**
- For proteins with ≥50% identity to a UniProt entry, known active site residues (from UniProt feature annotations) are mapped onto the query
- Saliency-predicted sites are compared against UniProt known sites
- Concordance score reported as "annotation support" flag

**3D visualization output:**
- Per-protein PyMOL script generated that colors residues by saliency score
- Run with `deepfri-annotate visualize --protein PROT_ID --results results/`

### 7.3 Confidence Calibration

Raw DeepFRI scores are probabilities but are not well-calibrated. Isotonic regression calibration is applied using a held-out validation set:

- Calibration curves are pre-computed on Swiss-Prot test set and stored with the model
- Calibrated scores are reported alongside raw scores
- Users can interpret calibrated score as: "P(correct GO annotation) ≈ this value"

### 7.4 Output for Biologists

Each protein in the TSV output includes a `biological_evidence` column summarizing the interpretability result in plain text:

```
GO:0016787 [score=0.87, calibrated=0.82] | Hydrolase activity
  Evidence: saliency overlaps PF00150 (cellulase, residues 142-198, E=1e-42)
  Active site concordance: residues H201, E261 match UniProt P07983
  Inference mode: GCN (template P07983, identity=68%)
```

---

## 8. Workflow Integration

### 8.1 EggNOG-mapper Compatibility

The TSV output format mirrors EggNOG-mapper's output columns. A user can run:

```bash
# Existing EggNOG-mapper annotation
emapper.py -i proteins.faa -o eggnog_results

# Add DeepFRI structural GO annotations
deepfri-annotate run -i proteins.faa -o deepfri_results --format tsv

# Merge (provided utility)
deepfri-annotate merge \
  --eggnog eggnog_results.emapper.annotations \
  --deepfri deepfri_results/annotations.tsv \
  --output merged_annotations.tsv
```

The merge utility resolves conflicts by GO namespace, preferring eggnog for well-characterized orthologs and DeepFRI for novel sequences with structural hits.

### 8.2 Prokka / DRAM Integration

GFF3 output can be directly used to augment Prokka annotations:

```bash
# Generate GFF3 from DeepFRI
deepfri-annotate run -i contigs_proteins.faa -o deepfri/ --format gff3

# Merge with Prokka output
bedtools intersect -a prokka.gff -b deepfri/annotations.gff3 > merged.gff
```

For DRAM (metagenome annotation), the TSV output is already compatible with DRAM's distill step.

### 8.3 Snakemake Integration

```python
# Snakefile
rule deepfri_annotate:
    input:
        faa = "results/{sample}/proteins.faa"
    output:
        tsv = "results/{sample}/deepfri/annotations.tsv",
        gff = "results/{sample}/deepfri/annotations.gff3"
    params:
        outdir = "results/{sample}/deepfri",
        threads = config["deepfri_threads"]
    resources:
        mem_mb = 16000,
        gpu = 1 if config.get("use_gpu") else 0
    shell:
        "deepfri-annotate run "
        "--input {input.faa} "
        "--output {params.outdir} "
        "--threads {params.threads} "
        "{gpu_flag} "
        "--format tsv,gff3 "
        "--quiet"
```

### 8.4 Nextflow Integration

A DSL2 Nextflow module is provided:

```nextflow
// modules/deepfri.nf
process DEEPFRI_ANNOTATE {
    tag "$meta.id"
    label 'process_high'

    input:
    tuple val(meta), path(faa)

    output:
    tuple val(meta), path("${meta.id}/annotations.tsv"), emit: tsv
    tuple val(meta), path("${meta.id}/annotations.gff3"), emit: gff3

    script:
    """
    deepfri-annotate run \\
        --input $faa \\
        --output ${meta.id} \\
        --threads $task.cpus \\
        --format tsv,gff3 \\
        --quiet
    """
}
```

### 8.5 Standard Stream Interface

For Unix pipeline composition:

```bash
# Read from stdin, write TSV to stdout
cat proteins.faa | deepfri-annotate run --stdin --stdout --format tsv | \
  grep "GO:0016787" | \
  cut -f1,4,9 > hydrolases.tsv
```

---

## 9. Modular Extension Points

The architecture is designed for future extension, particularly for protein-protein interaction (PPI) features.

### 9.1 Plugin Architecture

Core inference is separated from input preparation and output formatting via a plugin interface:

```python
# Base class for input handlers
class StructureProvider(Protocol):
    def get_contact_map(self, sequence_id: str, sequence: str) -> ContactMap | None: ...

# Base class for output handlers
class AnnotationFormatter(Protocol):
    def write(self, annotations: list[ProteinAnnotation], path: Path) -> None: ...

# Base class for explainability methods
class SaliencyMethod(Protocol):
    def compute(self, model: OnnxModel, protein: ProteinInput) -> SaliencyMap: ...
```

New providers, formatters, and saliency methods are registered via entry points in `pyproject.toml`.

### 9.2 PPI Extension Path

The current GCN operates on a single-protein contact graph. Extension to PPI requires:

**Phase 1 — Paired protein input:** Accept protein pairs as input (protein_A.faa + protein_B.faa). Construct interface contact map from docked or co-crystal structures.

**Phase 2 — Interface GCN layer:** Add a cross-protein message-passing layer that propagates features across the interface contact map. This is a new trainable component on top of the existing per-protein GCN.

**Phase 3 — PPI-specific GO terms:** Extend GO term vocabulary to include interaction-relevant terms (e.g., GO:0005488 binding, GO:0005515 protein binding, GO:0043167 ion binding).

The modular `StructureProvider` interface supports this extension: a `PPIStructureProvider` implementation can supply paired contact maps without changing the core inference pipeline.

### 9.3 Alternative Embedding Backends

The current LSTM sequence embedder can be swapped for ESM-2 embeddings:

```python
class ESM2EmbeddingProvider(EmbeddingProvider):
    """Provides per-residue embeddings via ESM-2 (650M or 3B)"""
    def embed(self, sequence: str) -> np.ndarray:
        # Returns [L, 1280] embedding matrix
        ...
```

ESM-2 embeddings are known to encode both structural and functional information at higher resolution than the original LSTM, potentially improving prediction accuracy for novel microbial proteins with no Pfam homologs. This swap is gated behind a `--embedding esm2` flag and requires the `fair-esm` optional dependency.

---

## 10. Testing and Validation

### 10.1 Unit Tests

| Component | Test Strategy |
|-----------|--------------|
| Contact map transfer | Compare aligned contact map against ground truth for identical sequences; assert Cα RMSD < 0.5 Å |
| ONNX inference | Assert prediction score difference < 0.001 between TF and ONNX outputs for same input |
| Saliency methods | Smoke test on 10 proteins from Swiss-Prot with known active sites; assert top-5 residues overlap known functional sites |
| CLI | `subprocess` tests for all CLI commands; assert exit codes and output file creation |
| Structure tier selection | Mock MMseqs2 responses; assert correct tier assignment for each scenario |

### 10.2 Integration Tests

**End-to-end test dataset:** A curated set of 1,000 proteins from Swiss-Prot with:
- 200 proteins with PDB structures (Tier 1 hits)
- 200 proteins with AF2 structures only (Tier 2 hits)
- 200 proteins with distant homologs only (Tier 3-4 hits)
- 400 proteins with no structural hits (CNN fallback)

**Metrics compared against published DeepFRI benchmarks:**
- AUPR (Area Under Precision-Recall) per GO namespace
- Fmax (maximum F-measure across thresholds)
- Expected: GCN mode within 2% of published DeepFRI on MF/BP/CC
- Expected: CNN mode within 5% of published CNN branch

### 10.3 Validation Against Gold Standards

**CAFA5 benchmark:** The Critical Assessment of protein Function Annotation benchmark provides a standardized evaluation set. Run pipeline on CAFA5 targets and report standard CAFA metrics.

**UHGP validation subset:** Sample 5,000 proteins from UHGP-50 that have EggNOG-mapper annotations. Compare GO term overlap between DeepFRI predictions and eggnog-derived GO annotations:
- Expected: >60% GO term overlap at namespace level
- Novel predictions (not in eggnog) flagged for manual curation

### 10.4 Regression Tests

Continuous integration (GitHub Actions) runs on every PR:
- Unit tests on CPU (no GPU required in CI)
- Integration test on 100-protein subset
- ONNX vs TF consistency check
- Package installation test on Python 3.10, 3.11, 3.12

### 10.5 Performance Benchmarks

Automated benchmark suite:
- 1K, 10K, 50K protein batches on standard hardware
- Assert throughput targets not regressed by >10%
- Memory profiling: assert peak RAM < 16 GB for 10K batch on CPU

---

## 11. Resource Requirements and Performance Targets

### 11.1 Minimal Configuration (Biologist's Laptop)

**Hardware:** MacBook Air / equivalent, 16 GB RAM, 8-core CPU, no GPU, ~50 GB free disk

**Setup:**
```bash
pip install deepfri-scale
deepfri-annotate setup  # Downloads ~11 GB: models + PDB + AF-SwissProt
```

**Performance for 200K proteins:**

| Stage | Time | Notes |
|-------|------|-------|
| MMseqs2 search (PDB+AF-SP) | ~30 min | 8 CPU cores |
| ONNX inference, CPU INT8 | ~28 hours | ~120 proteins/min |
| Saliency (grad-CAM only) | +6 hours | Only top-confidence hits |
| **Total** | **~35 hours** | Overnight + next morning |

**Memory:** Peak 8 GB RAM (sequence batches + model weights)
**Disk:** ~11 GB databases + ~2 GB output (200K × ~10 KB per protein)

**Practical recommendation for laptop users:** Process in two overnight runs of 100K each, or use `--no-interpretability` to skip saliency and reduce to ~28 hours.

### 11.2 Standard Configuration (Bioinformatician's Workstation)

**Hardware:** Linux workstation, 64 GB RAM, 16-core CPU, 1× NVIDIA RTX 3090/4090 (24 GB VRAM)

**Performance for 200K proteins:**

| Stage | Time | Notes |
|-------|------|-------|
| MMseqs2 search (all tiers) | ~45 min | Includes AF-TrEMBL subset search |
| ONNX inference, GPU FP32 | ~4 hours | ~800 proteins/min |
| Saliency (all methods) | ~2 hours | Grad-CAM + excitation backprop |
| **Total** | **~7 hours** | Single working day |

### 11.3 HPC Configuration

**Hardware:** 4× A100 GPU node, 256 GB RAM, 64 cores

**Performance for 200K proteins:**

| Stage | Time | Notes |
|-------|------|-------|
| MMseqs2 search | ~10 min | GPU-accelerated MMseqs2 |
| ONNX inference, 4× GPU | ~1 hour | Distributed across GPUs |
| Full saliency | ~45 min | PGExplainer enabled |
| **Total** | **~2 hours** | |

**Scaling to UHGP-50 (4.7M proteins):** ~2 days on HPC node with checkpointing

### 11.4 Storage Requirements

| Component | Size | Required? |
|-----------|------|----------|
| ONNX models (6 models) | ~800 MB | Always |
| FoldComp-PDB | ~8 GB | Always |
| FoldComp-AF-SwissProt | 2.9 GB | Always |
| FoldComp-AF-TrEMBL | 1.1 TB | Optional (HPC) |
| FoldComp-ESMatlas-HQ | 114 GB | Optional |
| MMseqs2 indices | ~30 GB | Per database |
| Output (200K proteins) | ~2 GB | Per run |

**Minimum disk:** ~50 GB (models + PDB + AF-SP + indices)
**Full disk:** ~1.5 TB (all databases)

---

## 12. Implementation Roadmap

### Phase 1 — Core Infrastructure (Weeks 1–4)

**Week 1–2: Model conversion and validation**
- Convert all 6 DeepFRI TF models to ONNX
- Validate ONNX outputs against TF outputs (< 0.001 score difference)
- Benchmark inference speed on CPU and GPU
- Implement INT8 quantization

**Week 3–4: Structure pipeline**
- Integrate FoldComp Python API for structure decompression
- Implement MMseqs2 wrapper with tiered search logic
- Implement contact map transfer via PyOpal alignment
- Unit tests for all tier combinations

### Phase 2 — Batch Engine and CLI (Weeks 5–8)

**Week 5–6: Batch inference**
- Implement length-bucketed batching for GCN and CNN modes
- Implement async data loading (FoldComp decompression + model inference pipelined)
- Checkpoint/resume mechanism
- Memory profiling and optimization

**Week 7–8: CLI and packaging**
- `click`-based CLI with all flags documented
- `setup` command for database download
- TSV and GFF3 output formatters
- `deepfri-annotate merge` utility for EggNOG-mapper integration
- Snakemake and Nextflow modules

### Phase 3 — Interpretability (Weeks 9–11)

**Week 9–10: Saliency methods**
- Grad-CAM implementation for ONNX models (requires custom gradient hooks)
- Excitation backpropagation
- Ensemble agreement scoring

**Week 11: Biological grounding**
- InterPro/Pfam domain cross-reference using pyhmmer
- UniProt active site mapping
- PyMOL visualization script generation
- `biological_evidence` column in TSV output

### Phase 4 — Validation and Release (Weeks 12–14)

**Week 12: Testing**
- Full integration test suite on 1K gold-standard proteins
- CAFA5 benchmark run
- UHGP-50 validation subset

**Week 13: Documentation**
- ReadTheDocs site
- Tutorial notebook (Jupyter): UHGP annotation example end-to-end
- FAQ for common biologist questions

**Week 14: Release**
- PyPI release
- Bioconda recipe submission
- Docker image publication
- GitHub release with pre-built databases (DOI via Zenodo)

---

## Appendix A: Key Dependencies

| Library | Purpose | Version |
|---------|---------|---------|
| `onnxruntime` | ONNX inference (CPU) | ≥1.18 |
| `onnxruntime-gpu` | ONNX inference (GPU) | ≥1.18 |
| `tf2onnx` | TF→ONNX conversion (dev only) | ≥1.16 |
| `foldcomp` | Structure decompression | ≥0.0.7 |
| `pyopal` | SIMD sequence alignment | ≥0.5 |
| `mmseqs2` | Sequence search | ≥14.7564 |
| `pyhmmer` | Pfam domain search | ≥0.10 |
| `biopython` | PDB/sequence parsing | ≥1.81 |
| `click` | CLI framework | ≥8.1 |
| `pandas` | Table I/O | ≥2.0 |
| `tqdm` | Progress bars | ≥4.65 |

---

## Appendix B: References and Prior Art

- Gligorijević et al. (2021). Structure-based protein function prediction using graph convolutional networks. *Nature Communications*. [https://www.nature.com/articles/s41467-021-23303-9](https://www.nature.com/articles/s41467-021-23303-ts9)
- Metagenomic-DeepFRI pipeline: [https://github.com/bioinf-mcb/Metagenomic-DeepFRI](https://github.com/bioinf-mcb/Metagenomic-DeepFRI)
- DeepFRI Demystified (interpretability analysis): [https://arxiv.org/html/2512.00642](https://arxiv.org/html/2512.00642)
- Foldcomp (Kim et al., 2023): [https://academic.oup.com/bioinformatics/article/39/4/btad153/7085592](https://academic.oup.com/bioinformatics/article/39/4/btad153/7085592)
- UHGP catalog (Almeida et al., 2020): [https://www.nature.com/articles/s41587-020-0603-3](https://www.nature.com/articles/s41587-020-0603-3)
- MMseqs2 (Steinegger & Söding, 2017): [https://www.nature.com/articles/nbt.3988](https://www.nature.com/articles/nbt.3988)
- EggNOG-mapper v2: [https://academic.oup.com/mbe/article/38/12/5825/6379734](https://academic.oup.com/mbe/article/38/12/5825/6379734)
- Comprehensive Functional Annotation of Metagenomes using Metagenomic-DeepFRI (*mSystems* 2023): [https://journals.asm.org/doi/10.1128/msystems.01178-22](https://journals.asm.org/doi/10.1128/msystems.01178-22)
