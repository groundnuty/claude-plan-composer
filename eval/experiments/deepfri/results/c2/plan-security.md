# Plan

# DeepFRI Scalability Plan: Metagenomics-Scale Protein Function Prediction for the UHGP Catalog

**Date:** 2026-03-18
**Target:** Annotate 200,000 proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog
**Tool:** DeepFRI — Graph Convolutional Network (GCN) for GO-term prediction from sequence + 3D contact maps

---

## Table of Contents

1. [Codebase Analysis and Current Architecture](#1-codebase-analysis-and-current-architecture)
2. [Architecture for Proteins Without Known 3D Structures](#2-architecture-for-proteins-without-known-3d-structures)
3. [Structure Leverage Strategy for Microbial Targets](#3-structure-leverage-strategy-for-microbial-targets)
4. [Inference Optimization for 200K+ Proteins](#4-inference-optimization-for-200k-proteins)
5. [CLI and Packaging Design](#5-cli-and-packaging-design)
6. [Interpretability: Making GCN Predictions Biologically Meaningful](#6-interpretability-making-gcn-predictions-biologically-meaningful)
7. [Integration with Bioinformatics Annotation Workflows](#7-integration-with-bioinformatics-annotation-workflows)
8. [Modular Architecture for Future Extensions](#8-modular-architecture-for-future-extensions)
9. [Testing and Validation Approach](#9-testing-and-validation-approach)
10. [Resource Requirements and Performance Targets](#10-resource-requirements-and-performance-targets)
11. [Security Analysis: Confidentiality, Integrity, Authentication, and Accountability](#11-security-analysis-confidentiality-integrity-authentication-and-accountability)

---

## 1. Codebase Analysis and Current Architecture

### 1.1 DeepFRI Source Code Review

The DeepFRI codebase (Gligorijević et al., *Nature Communications* 2021) consists of:

| File | Role |
|------|------|
| `predict.py` | CLI entry point; dispatches to Predictor |
| `deepfrier/Predictor.py` | Core prediction class; loads Keras models; handles PDB, NPZ, FASTA, catalogue inputs |
| `deepfrier/DeepFRI.py` | Model definition: GCN + language model (optional LSTM) + SumPooling + FuncPredictor |
| `deepfrier/utils.py` | `seq2onehot()`, `load_predicted_PDB()`, `norm_adj()`, TFRecord parsing, `micro_aupr()` |
| `viz_gradCAM.py` | GradCAM saliency computation for residue-level interpretability |
| `trained_models/` | Pre-trained Keras HDF5 weights (one per ontology × GCN/CNN branch) |

**Model inputs:**
- **Sequence**: 26-dimensional one-hot encoding per residue (20 amino acids + special tokens)
- **Contact map** (GCN branch only): C-alpha distance matrix thresholded to adjacency, normalized via `norm_adj()` (D⁻¹/²AD⁻¹/²)

**Model architecture (GCN branch):**
1. Amino-acid embedding layer: `Dense(lm_dim)` on one-hot input
2. Optional LSTM language model embedding added via `Add` + ReLU
3. Multiple GCN layers (configurable: GraphConv, ChebConv, SAGEConv, GAT, MultiGraphConv) with ELU activation and L2 regularization
4. Outputs from all GCN layers concatenated
5. `SumPooling` to collapse node-level → protein-level representation
6. Dense + Dropout layers
7. `FuncPredictor` sigmoid output over GO term vocabulary

**Fallback (CNN branch):** Same but without contact map; uses only sequence. Used when no structure is available.

**Critical bottlenecks identified:**
- Predictions run protein-by-protein in a Python loop; no true batch inference
- TensorFlow session overhead per prediction call is significant
- No streaming or parallelism; each ontology (MF, BP, CC, EC) requires a separate model instance
- Contact map computation via BioPython is slow for large structures
- GradCAM computation is done separately (`viz_gradCAM.py`) and not pipelined with prediction
- Models stored as Keras HDF5 with custom layers — not optimized for inference

---

## 2. Architecture for Proteins Without Known 3D Structures

### 2.1 The Challenge

The UHGP catalog contains proteins from gut metagenomes; >70% of contributing species lack cultured representatives and experimental structures. At 200K proteins, de novo structure prediction (AlphaFold2, RoseTTAFold) is cost-prohibitive (AlphaFold2 requires ~10 GPU-minutes per protein; 200K × 10 min ≈ 33 GPU-years).

### 2.2 Tiered Prediction Strategy

Assign each protein to a tier based on structural evidence availability, processed in priority order:

```
┌─────────────────────────────────────────────────────────────────────────┐
│                    TIERED STRUCTURE RESOLUTION                          │
│                                                                         │
│  Tier 1 ──► Known structure in PDB or AlphaFold DB                     │
│             → Load directly from FoldComp database                     │
│             → Use GCN branch (highest accuracy)                        │
│                                                                         │
│  Tier 2 ──► Homologous structure found via MMseqs2 search              │
│             (≥30% sequence identity, E-value < 1e-5)                   │
│             → Transfer contact map with alignment-guided               │
│               residue mapping                                           │
│             → Use GCN branch with uncertainty flag                     │
│                                                                         │
│  Tier 3 ──► Distant homolog (15–30% identity, detected by             │
│             HMM profile search via HHblits/HMMer)                      │
│             → ESMFold rapid structural prediction (~2 sec/protein)     │
│             → Use GCN branch with low-confidence flag                  │
│                                                                         │
│  Tier 4 ──► No structural information available                        │
│             → CNN branch (sequence only) using ESM-2 embeddings        │
│             → Supplement with ESM-2 zero-shot GO scores                │
│             → Output with "sequence-only" confidence tier              │
└─────────────────────────────────────────────────────────────────────────┘
```

### 2.3 Tier 1–2: FoldComp Database Lookup

FoldComp (Steinegger lab, 2023) stores protein structures in a compressed binary format (FCZ) using torsion angle encoding. Key properties:
- Reconstruction error: 0.08 Å RMSD — negligible for contact map derivation
- AlphaFold Swiss-Prot compressed: 2.9 GB; TrEMBL: 1.1 TB; ESMatlas high-quality: 114 GB
- O(1) random-access retrieval via built-in index

**Implementation plan:**
1. Pre-build a local FoldComp index from:
   - AlphaFold DB v4 (Swiss-Prot, 542K structures)
   - ESMatlas high-quality (MGnify + ESMFold predictions for uncultured microbes)
   - UHGP50 AlphaFold predictions where available
2. MMseqs2 search: query 200K UHGP proteins against FoldComp-indexed sequences
3. For hits with ≥30% identity: decompress structure on-demand, extract C-alpha coordinates, compute contact map
4. Contact map transfer for Tier 2: use PyOpal pairwise alignment to map residue indices from template to query

**Storage estimate (Tier 1–2 databases):**
- AlphaFold Swiss-Prot: ~3 GB
- ESMatlas high-quality subset (gut-relevant, ~5M proteins): ~5 GB
- Total: ~8 GB on disk — feasible on a laptop with 16 GB RAM

### 2.4 Tier 3: ESMFold for Remaining Proteins

For proteins with weak homology (15–30% identity) where contact map transfer is unreliable, run ESMFold:
- ESMFold (Lin et al., *Science* 2023): ~2 seconds per protein on GPU, ~30 seconds on CPU
- At 200K proteins with no Tier 1/2 hit (estimated 20–30%): 40K–60K ESMFold predictions
- GPU: 40K × 2 sec = ~22 GPU-hours (feasible on workstation)
- CPU: 40K × 30 sec = ~333 CPU-hours (overnight batch on 8-core machine)
- Use ESMFold API or local `esm` package from Meta Research

**Memory-efficient implementation:** ESMFold requires ~14 GB GPU VRAM for the full model. On minimal hardware (laptop CPU), use the ESMFold API endpoint or the `esmfold_v1` model in reduced-memory mode.

### 2.5 Tier 4: ESM-2 Sequence-Only Predictions

For proteins with no detectable homology and no ESMFold prediction:
- Replace DeepFRI's simple LSTM language model with ESM-2 (3B or 650M parameter) embeddings
- ESM-2 embeddings provide residue-level representations that implicitly encode structural context learned from 250M protein sequences
- Feed ESM-2 [CLS] token + per-residue embeddings into the CNN branch
- Optionally run ESM-2's built-in zero-shot GO-term classification as an independent score to compare

---

## 3. Structure Leverage Strategy for Microbial Targets

### 3.1 Why Novel Microbial Targets Are Tractable

UHGP proteins come from gut microbiota with diverse evolutionary origins. Key insight: microbial protein function is often conserved across distant taxa at the structural level even when sequence identity is low (structural dark matter). Strategy:

**3D structural homology search (Foldseek):**
- Foldseek (van Kempen et al., 2024) enables protein structure alignment at database scale (~1 second per 1M comparisons)
- After ESMFold/AlphaFold prediction, run Foldseek against the entire PDB + AlphaFold DB to find structural analogs
- Structural analogs with known function provide high-confidence GO term transfer *independent* of sequence identity
- This recovers function for proteins that fail MMseqs2 sequence search (Tier 2) but have conserved folds

**Implementation:**
```
ESMFold prediction → Foldseek structural search → GO term transfer from structural analogs
                                                 → Confidence weight by TM-score
```

### 3.2 Contact Map Compression and Caching Strategy

Contact maps for 200K proteins would be expensive to store naively (L×L float32 matrix per protein, mean ~300 residues = ~360 KB per protein = 72 GB total).

**Compression approach:**
- Store only upper triangle of the binary contact map (threshold 8 Å on C-alpha)
- Use sparse representation (CSR format, scipy.sparse) — typical contact maps are ~2% dense
- Sparse binary contact map per protein: ~500 bytes average at 300 residues
- Total for 200K proteins: ~100 MB
- Serialize as `.npz` archive (NumPy compressed) or HDF5 with gzip compression (ratio ~10:1)
- Cache keyed by protein MD5 hash — reuse across runs without recomputation

**On-disk storage hierarchy:**
```
data/
├── contact_maps/         # Sparse NPZ files, keyed by protein ID
├── foldcomp_db/          # FoldComp compressed structure indices
├── mmseqs_db/            # MMseqs2 sequence database (target)
└── predictions/          # Output CSV/JSON, keyed by run ID
```

---

## 4. Inference Optimization for 200K+ Proteins

### 4.1 ONNX Conversion

Convert DeepFRI Keras HDF5 models to ONNX format using `tf2onnx`:

```python
# Convert GCN and CNN models for each ontology
python -m tf2onnx.convert \
  --keras trained_models/DeepFRI-GCN_MF.hdf5 \
  --output models/onnx/DeepFRI-GCN_MF.onnx \
  --opset 17
```

Benefits:
- 2–12× speedup observed in Metagenomic-DeepFRI (ONNX runtime over TF session)
- Hardware-agnostic: `onnxruntime` (CPU) or `onnxruntime-gpu` (CUDA) with identical code path
- Enables quantization (INT8) for further 2–4× CPU speedup with minimal accuracy loss
- Removes TensorFlow dependency entirely from inference (lighter installation)

**Dynamic axes**: ONNX models must be exported with dynamic `sequence_length` and `batch_size` dimensions to support variable-length proteins and batch processing.

### 4.2 True Batch Inference

Refactor the `Predictor` class to support batched inference:

```python
class BatchPredictor:
    def __init__(self, model_path, batch_size=32):
        self.session = ort.InferenceSession(model_path,
            providers=['CUDAExecutionProvider', 'CPUExecutionProvider'])
        self.batch_size = batch_size

    def predict_batch(self, proteins: List[ProteinInput]) -> List[Prediction]:
        # Pad sequences and contact maps to max length in batch
        # Stack into (B, L, 26) and (B, L, L) tensors
        # Run single forward pass
        # Unpad and extract per-protein outputs
```

**Padding strategy for variable-length sequences:**
- Within each batch, pad to the maximum sequence length in that batch (not global maximum)
- Sort proteins by length descending before batching → reduces average padding overhead ~40%
- Use masking to zero out padded positions in SumPooling

**Batch size recommendations:**
| Hardware | GCN batch size | CNN batch size |
|----------|---------------|---------------|
| CPU (8-core laptop) | 4–8 | 16–32 |
| GPU 8 GB VRAM | 32–64 | 128–256 |
| GPU 24 GB VRAM | 128–256 | 512–1024 |

### 4.3 Parallelism Architecture

```
┌──────────────────────────────────────────────────────────┐
│                    WORKER POOL                           │
│                                                          │
│  Input Queue: 200K protein IDs                          │
│       ↓                                                  │
│  Stage 1: Parallel structure lookup (N=8 workers)       │
│    MMseqs2 batch search → FoldComp decompression        │
│       ↓                                                  │
│  Stage 2: ESMFold fallback (GPU worker, async)          │
│    Tier 3 proteins queued → ESMFold batch inference     │
│       ↓                                                  │
│  Stage 3: DeepFRI inference (GPU/CPU worker pool)       │
│    Batched ONNX inference, 4 ontologies in parallel     │
│       ↓                                                  │
│  Stage 4: GradCAM (optional, post-filter)               │
│    Only for high-confidence predictions > threshold     │
│       ↓                                                  │
│  Output: HDF5 result file + TSV annotation table        │
└──────────────────────────────────────────────────────────┘
```

**Technology:** Python `concurrent.futures.ProcessPoolExecutor` for CPU stages; asyncio + ONNX session for GPU batching.

### 4.4 Checkpointing and Resumability

Large batches can fail midway. Implement:
- SQLite-backed progress tracker: record (protein_id, tier, status, timestamp) per protein
- Resume from checkpoint on restart: skip already-predicted proteins
- Atomic writes: write results to temp file, rename on success

### 4.5 Memory Management

- Stream proteins from FASTA in chunks (10K per chunk) rather than loading all 200K into RAM
- Lazy-load contact maps from disk cache; evict after prediction
- Limit contact map cache to 1000 entries (LRU), ~500 MB RAM ceiling

---

## 5. CLI and Packaging Design

### 5.1 Packaging

Target: `pip install deepfri-scale` — a standalone Python package installable without manual setup.

**Package structure:**
```
deepfri_scale/
├── __init__.py
├── cli.py                    # Click CLI entry points
├── predictor/
│   ├── batch_predictor.py    # Batched ONNX inference
│   ├── structure_resolver.py # Tier assignment and structure lookup
│   └── contact_maps.py       # Contact map computation/cache
├── models/
│   ├── downloader.py         # Model weight download + verify
│   └── onnx/                 # ONNX model files (bundled or downloaded)
├── interpret/
│   ├── gradcam.py            # GradCAM computation
│   └── reporter.py           # HTML/TSV report generation
└── utils/
    ├── fasta.py
    ├── mmseqs.py             # MMseqs2 wrapper
    └── foldcomp.py           # FoldComp database wrapper
```

**Dependencies (pyproject.toml):**
```toml
[project]
name = "deepfri-scale"
requires-python = ">=3.9"
dependencies = [
    "onnxruntime>=1.17",       # CPU inference (no CUDA required)
    "numpy>=1.24",
    "scipy>=1.10",
    "biopython>=1.81",
    "click>=8.1",
    "tqdm>=4.65",
    "h5py>=3.9",
    "mmseqs2>=14.0",           # via conda or system install (optional)
    "foldcomp>=0.0.7",
    "esm>=2.0",                # optional, for Tier 3/4
]

[project.optional-dependencies]
gpu = ["onnxruntime-gpu>=1.17"]
esm = ["fair-esm>=2.0"]
dev = ["pytest", "pytest-cov", "mypy", "ruff"]

[project.scripts]
deepfri-scale = "deepfri_scale.cli:main"
```

### 5.2 CLI Design

Inspired by EggNOG-mapper's user experience:

```bash
# Minimal run (laptop, sequence-only fallback if no structure)
deepfri-scale annotate \
  --input proteins.faa \
  --output results/ \
  --ontology MF BP CC EC \
  --mode auto

# Full run with GPU and structure databases
deepfri-scale annotate \
  --input proteins.faa \
  --output results/ \
  --foldcomp-db /data/afdb_swissprot.foldcomp \
  --foldcomp-db /data/esmatlas_hq.foldcomp \
  --mmseqs-threads 16 \
  --gpu \
  --batch-size 64 \
  --gradcam high_confidence \
  --ontology MF BP CC EC

# Database setup (first-time)
deepfri-scale setup \
  --download-models \
  --download-db swissprot_alphafold \
  --output-dir ~/.deepfri_scale/

# Resume interrupted run
deepfri-scale annotate \
  --input proteins.faa \
  --output results/ \
  --resume

# Validate installation
deepfri-scale test
```

**CLI output (progress):**
```
[deepfri-scale] Loading 200,000 proteins from proteins.faa
[deepfri-scale] Structure lookup: MMseqs2 search against 2 databases
  ✓ Tier 1 (direct hit):  45,231 proteins (22.6%)
  ✓ Tier 2 (homolog):     98,441 proteins (49.2%)
  ⚡ Tier 3 (ESMFold):     38,112 proteins (19.1%) [queued]
  ~ Tier 4 (seq-only):    18,216 proteins (9.1%)
[deepfri-scale] Running DeepFRI inference [GPU: Tesla V100]
  [████████████████████] 200,000/200,000 proteins | 4 ontologies | ETA: 00:42:18
[deepfri-scale] Writing results to results/deepfri_annotations.tsv
[deepfri-scale] Done. 200,000 proteins annotated in 00:51:03
```

### 5.3 Output Formats

**Primary output (TSV)** — compatible with EggNOG-mapper, functional for direct import into R/Python:
```
protein_id    go_term        go_name                    ontology  score   confidence_tier  prediction_mode
UHGP_000001   GO:0003677     DNA binding               MF        0.84    Tier1            GCN
UHGP_000001   GO:0008270     zinc ion binding          MF        0.79    Tier1            GCN
UHGP_000002   GO:0016491     oxidoreductase activity   MF        0.91    Tier2            GCN
UHGP_000003   GO:0003824     catalytic activity        MF        0.67    Tier4            CNN
```

**Secondary output (JSON)** — full score vectors per protein for downstream analysis.

**GradCAM output (optional)** — residue-level saliency scores appended to JSON, with HTML visualization.

---

## 6. Interpretability: Making GCN Predictions Biologically Meaningful

### 6.1 The Interpretability Challenge

DeepFRI's GradCAM implementation identifies which residues most influenced each prediction, but a 2025 study (arXiv:2512.00642) revealed important limitations:
- GradCAM highlights are often **broad structural motifs** (beta sheets, helices) rather than specific functional residues
- The model showed extreme robustness (>200 mutations needed to flip prediction on a 330-aa protein), suggesting reliance on structural neighborhoods rather than catalytic sites
- However, for conserved domains (e.g., P-loop GTPases), all three explainability methods (GradCAM, Excitation Backpropagation, PGExplainer) converged on known functional residues

### 6.2 Multi-Method Saliency Ensemble

Run three complementary explainability methods and report their agreement:

| Method | Granularity | Best for |
|--------|-------------|----------|
| GradCAM | Broad (low sparsity) | Overall confidence, structural context |
| Excitation Backpropagation | Binary (high sparsity) | Active site pinpointing |
| PGExplainer | Intermediate per-residue | Balanced functional site annotation |

**Agreement score**: Report the number of top-20 residues shared across all three methods as a "saliency confidence" metric. High agreement → higher interpretability confidence.

### 6.3 Cross-Validation with Known Functional Annotations

Automatically cross-reference highlighted residues against:

1. **UniProtKB active site / binding site annotations**: For proteins with UniProt homologs (via MMseqs2 hit used in Tier 2), map experimentally annotated catalytic residues onto the query protein via the alignment. Check if GradCAM highlights overlap (Jaccard index reported in output).

2. **ConSurf evolutionary conservation**: High-saliency residues that are also evolutionarily conserved (ConSurf score ≥ 8) are more likely to be functionally important. Use pre-computed ConSurf scores for UniRef50 representatives where available.

3. **Pfam domain annotation**: If the protein contains a recognized Pfam domain (from HMMer search), highlight residues within the domain vs. outside. Predictions driven primarily by domain-internal residues are more trustworthy.

4. **GO term cross-check**: Compare DeepFRI predictions against EggNOG-mapper predictions (orthology-based) for proteins with detectable orthologs. Agreement between structure-based and orthology-based GO assignments increases confidence.

### 6.4 Interpretability Report

For each protein with high-confidence predictions (score > 0.7), generate:

```html
<!-- Per-protein HTML report (optional, --gradcam high_confidence) -->
Protein: UHGP_000001
Predicted GO: GO:0003677 (DNA binding) | Score: 0.84 | Tier: 1 (GCN)

Saliency Agreement: HIGH (17/20 residues shared across GradCAM/ExcBP/PGExplainer)
Top highlighted residues: R45, K67, R89, Y112 (known DNA-binding motif in template)
UniProt cross-validation: ✓ Residues R45, K67 annotated as "DNA contact" in 1A3I homolog
ConSurf conservation: R45 (9/9), K67 (8/9) — highly conserved
EggNOG cross-check: GO:0003677 ✓ confirmed via ortholog ENOG5003KGW

[Sequence viewer with color-coded saliency heatmap]
[3D structure viewer (NGL.js) with highlighted residues if structure available]
```

### 6.5 Confidence Tiering in Output

All predictions tagged with a confidence tier:
- **High**: Tier 1/2 GCN + score > 0.7 + saliency cross-validation ✓
- **Medium**: Tier 1/2 GCN + score > 0.5, OR Tier 3 GCN + score > 0.7
- **Low**: Tier 4 CNN, OR score < 0.5, OR saliency cross-validation fails
- **Speculative**: No structural data, no homolog, sequence-only ESM-2 prediction

Biologists can filter by confidence tier — `--min-confidence medium` to retain only trustworthy predictions.

---

## 7. Integration with Existing Bioinformatics Annotation Workflows

### 7.1 Standard File Format Compatibility

Output formats designed for direct compatibility:

| Tool | Integration point |
|------|------------------|
| EggNOG-mapper | Same TSV column format; can concatenate annotation tables |
| HUMAnN3 | Protein ID → GO/EC mapping importable as custom database |
| Prokka/DFAST | GFF3 output mode: GO terms added as `/product` and `/note` attributes |
| InterProScan | GO term columns match InterProScan GO output; can merge tables |
| KEGG-Decoder | EC number output compatible with KEGG-Decoder pathway reconstruction |

### 7.2 Snakemake Module

Provide a `deepfri_scale.smk` Snakemake module as a standard annotation step:

```python
# In user's Snakefile:
module deepfri_scale:
    snakefile: "https://github.com/your-org/deepfri-scale/workflow/Snakemake"
    config: config

use rule * from deepfri_scale as deepfri_*

rule all:
    input:
        expand("results/{sample}/deepfri_annotations.tsv", sample=config["samples"]),
        expand("results/{sample}/eggnog_annotations.tsv", sample=config["samples"]),
```

The module handles:
- Input validation (FASTA format check)
- Database download and caching in shared `~/.deepfri_scale/`
- Checkpoint-aware resumption
- Resource declaration (`threads`, `mem_mb`, `gpu`)

### 7.3 Nextflow DSL2 Module

```nextflow
// modules/deepfri_scale.nf
process DEEPFRI_SCALE {
    tag "$meta.id"
    label 'process_high'
    container 'quay.io/biocontainers/deepfri-scale:1.0.0'

    input:
    tuple val(meta), path(fasta)
    path(foldcomp_db)

    output:
    tuple val(meta), path("${meta.id}_deepfri.tsv"), emit: annotations
    tuple val(meta), path("${meta.id}_deepfri.json"), emit: scores

    script:
    """
    deepfri-scale annotate \\
        --input ${fasta} \\
        --output . \\
        --foldcomp-db ${foldcomp_db} \\
        --threads ${task.cpus} \\
        ${task.accelerator ? '--gpu' : ''} \\
        --prefix ${meta.id}_deepfri
    """
}
```

### 7.4 Container Distribution

Provide Docker/Singularity images for HPC environments:
```
quay.io/biocontainers/deepfri-scale:1.0.0-cpu    # CPU-only, ~2 GB
quay.io/biocontainers/deepfri-scale:1.0.0-gpu    # CUDA 12.x, ~5 GB
```

Singularity pull works without root — critical for HPC clusters where Docker is unavailable.

### 7.5 Galaxy Tool

Wrap as a Galaxy tool for web-based use by biologists who don't use the command line:
```xml
<tool id="deepfri_scale" name="DeepFRI-Scale" version="1.0.0">
  <description>Structure-guided protein function annotation at metagenomics scale</description>
  <command>deepfri-scale annotate --input $input --output ./out/ --ontology $ontology</command>
  <inputs>
    <param name="input" type="data" format="fasta" label="Protein sequences (FASTA)"/>
    <param name="ontology" type="select" multiple="true" label="GO ontologies to predict"/>
  </inputs>
</tool>
```

---

## 8. Modular Architecture for Future Extensions

### 8.1 Plugin Architecture

Design the `Predictor` interface as an abstract base class with a registry, enabling future backends to be added without modifying core code:

```python
from abc import ABC, abstractmethod
from typing import Protocol

class StructureResolver(Protocol):
    def resolve(self, protein_id: str, sequence: str) -> Optional[ContactMap]: ...

class FunctionPredictor(ABC):
    @abstractmethod
    def predict(self, proteins: List[ProteinInput]) -> List[Prediction]: ...

    @classmethod
    def register(cls, name: str):
        """Decorator to register a new predictor implementation."""
        ...

# Current implementations
@FunctionPredictor.register("deepfri-gcn")
class DeepFRIGCNPredictor(FunctionPredictor): ...

@FunctionPredictor.register("esm2-zero-shot")
class ESM2Predictor(FunctionPredictor): ...

# Future: protein-protein interaction
@FunctionPredictor.register("ppi-gcn")  # Reserved for future extension
class PPIPredictor(FunctionPredictor): ...
```

### 8.2 Protein-Protein Interaction Extension Path

The architecture specifically anticipates PPI prediction as a future module:

**Data requirements added now:**
- Contact maps stored with full coordinate information (not just binary) — enables interface prediction
- Protein embedding cache (ESM-2 per-residue) reusable for PPI scoring
- Protein ID → structure file mapping maintained in SQLite for efficient retrieval

**PPI module design (future):**
- Input: two protein sequences + optional structures
- Model: GCN on a joint interaction graph (protein A nodes + protein B nodes + predicted interface edges)
- Training signal: STRINGDB high-confidence interactions
- Integration: adds `--ppi-partners` flag to existing CLI

### 8.3 Configuration Schema

Expose all parameters via a YAML config file for reproducibility:

```yaml
# deepfri_config.yaml
model:
  ontologies: [MF, BP, CC, EC]
  confidence_threshold: 0.5
  gradcam: high_confidence

structure:
  foldcomp_databases:
    - path: ~/.deepfri_scale/afdb_swissprot.foldcomp
      priority: 1
    - path: ~/.deepfri_scale/esmatlas_hq.foldcomp
      priority: 2
  mmseqs_identity_threshold: 0.30
  mmseqs_evalue_threshold: 1e-5
  esm_fold_tier3: true

performance:
  batch_size: auto  # auto-detected from available GPU VRAM
  workers: auto     # auto-detected from CPU count
  gpu: auto         # use GPU if available

output:
  formats: [tsv, json]
  min_confidence: medium
  include_saliency: true
```

---

## 9. Testing and Validation Approach

### 9.1 Unit Tests

| Module | Tests |
|--------|-------|
| `contact_maps.py` | Contact map roundtrip (PDB → NPZ → adjacency); sparse encoding fidelity |
| `structure_resolver.py` | Tier assignment for mock proteins; FoldComp lookup correctness |
| `batch_predictor.py` | Batch vs. single prediction output equivalence; dynamic sequence length |
| `cli.py` | CLI argument parsing; invalid input error handling |
| `gradcam.py` | GradCAM output shape; non-negative saliency scores |

### 9.2 Integration Tests

**Gold standard benchmark (CAFA5 evaluation protocol):**
- Hold-out 1,000 proteins from UniProtKB with experimentally verified GO annotations
- Run full pipeline from FASTA → predictions
- Compute AUPR (Area Under Precision-Recall), Fmax (maximum F-measure) per ontology
- Compare vs. original DeepFRI baseline and Metagenomic-DeepFRI
- **Acceptance criteria**: Fmax ≥ 0.95× original DeepFRI Fmax (no more than 5% degradation from optimization)

**Tier consistency test:**
- Run same proteins through Tier 1 (real structure), Tier 2 (homolog structure), and Tier 4 (sequence only)
- Measure agreement between GCN Tier 1 and GCN Tier 2 predictions for proteins with good homologs
- Alert if Tier 2 agreement with Tier 1 drops below 80% for high-identity homologs (>60% identity)

**GradCAM biological validation:**
- Select 50 proteins with known active sites in PDB (catalytic residues annotated in PDBsite)
- Compute recall: fraction of annotated functional residues in top-20 GradCAM highlights
- **Acceptance criteria**: recall ≥ original DeepFRI paper reported values

### 9.3 Performance Regression Tests

Automated CI test on every release:
```python
def test_throughput_cpu():
    """Must process ≥100 proteins/minute on 8-core CPU."""
    start = time.time()
    results = predictor.predict(load_test_proteins(n=500))
    elapsed = time.time() - start
    assert len(results) == 500
    assert (500 / elapsed) * 60 >= 100  # 100 proteins/min

def test_throughput_gpu():
    """Must process ≥2000 proteins/minute on GPU."""
    ...
```

### 9.4 Validation on UHGP Subset

Before full 200K run:
1. Select 10K UHGP proteins (stratified: size distribution, taxonomy breadth)
2. Run full pipeline; inspect:
   - Tier distribution (expected: ~20% Tier 1, ~50% Tier 2, ~20% Tier 3, ~10% Tier 4)
   - GO term distribution (compare to EggNOG-mapper output on same 10K proteins)
   - Error rate (proteins that fail all tiers → manual inspection)
3. Cross-reference high-confidence predictions against UHGP functional annotations (where available) and dbPUP/DPCfam cluster annotations

### 9.5 Reproducibility

- All predictions include a run manifest: tool version, model SHA256 checksums, database versions, random seed, date
- Docker/Singularity images tagged with git SHA for exact reproducibility
- Test fixtures pinned to specific FASTA sequences with expected outputs (deterministic ONNX inference)

---

## 10. Resource Requirements and Performance Targets

### 10.1 Minimal Configuration (Biologist's Laptop)

**Hardware assumption:** MacBook Pro M2 / ThinkPad, 16 GB RAM, 8 CPU cores, no GPU, 50 GB free disk

| Component | Requirement |
|-----------|-------------|
| Python | 3.10+ |
| RAM | 8 GB working set (16 GB total comfortable) |
| Disk | 15 GB (models ~2 GB, FoldComp Swiss-Prot ~3 GB, ESMatlas subset ~5 GB, output ~2 GB) |
| ONNX Runtime | CPU execution provider only |
| ESMFold | Via API (network) or disabled; Tier 3 falls back to Tier 4 |

**Performance (200K proteins, laptop CPU):**
- MMseqs2 structure search: ~30 minutes (8 threads)
- Tier 1/2 contact map extraction: ~2 hours (parallel, BioPython bottleneck)
- DeepFRI ONNX CPU inference: ~4 hours (batch size 8, 4 ontologies)
- GradCAM (optional): ~6 hours additional
- **Total wall time: ~6–8 hours (overnight run)**
- Memory peak: ~6 GB RAM

**Throughput:** ~400–500 proteins/minute (CPU inference, no GradCAM)

### 10.2 Full Configuration (GPU Workstation / HPC Node)

**Hardware assumption:** Linux workstation, 64 GB RAM, 32 CPU cores, NVIDIA RTX 4090 (24 GB VRAM) or A100 (80 GB VRAM)

| Component | Requirement |
|-----------|-------------|
| Python | 3.10+ |
| CUDA | 12.x + cuDNN 9.x |
| RAM | 32 GB working set |
| Disk | 50 GB (add full ESMatlas ~114 GB for maximal coverage) |
| ONNX Runtime GPU | CUDA execution provider |
| ESMFold | Local GPU execution (~2 sec/protein) |

**Performance (200K proteins, GPU):**
- MMseqs2 structure search: ~5 minutes (GPU-accelerated MMseqs2 or 32-thread CPU)
- Tier 1/2 contact map extraction: ~20 minutes (parallel, 32 workers)
- ESMFold Tier 3 (~40K proteins): ~22 GPU-hours on A100 → ~4 hours (A100 is 6× faster than RTX 3090)
- DeepFRI ONNX GPU inference: ~25 minutes (batch size 128, 4 ontologies)
- GradCAM (high-confidence only, ~50K proteins): ~2 hours
- **Total wall time: ~6–8 hours including ESMFold, ~45 minutes without Tier 3**
- Memory peak: ~20 GB RAM + 16 GB VRAM

**Throughput:** ~5,000–8,000 proteins/minute (GPU inference, no GradCAM)

### 10.3 HPC Cluster (SLURM)

For institutions running UHGP-scale or larger analyses:

```bash
# SLURM job array: 20 × 10K protein batches
#SBATCH --array=0-19
#SBATCH --cpus-per-task=8
#SBATCH --mem=32G
#SBATCH --gres=gpu:1
#SBATCH --time=04:00:00

deepfri-scale annotate \
  --input chunk_${SLURM_ARRAY_TASK_ID}.faa \
  --output results/chunk_${SLURM_ARRAY_TASK_ID}/ \
  --foldcomp-db $SHARED_DB/afdb_swissprot.foldcomp \
  --gpu --batch-size 128 --resume
```

Parallel efficiency: 20 nodes × 10K proteins/node = 200K proteins in parallel. Total wall time: ~1–2 hours.

### 10.4 Summary Performance Table

| Configuration | Wall Time (200K proteins) | Memory | Disk |
|--------------|--------------------------|--------|------|
| Laptop CPU (no ESMFold) | 6–8 hours | 8 GB | 15 GB |
| Laptop CPU (with ESMFold API) | 10–14 hours | 10 GB | 15 GB |
| GPU workstation (RTX 4090) | 3–4 hours | 24 GB | 50 GB |
| HPC node (A100, 1 node) | 1.5–2 hours | 32 GB | 50 GB |
| HPC cluster (20 A100 nodes) | ~15 minutes | — | Shared |

---

## 11. Security Analysis: Confidentiality, Integrity, Authentication, and Accountability

This section systematically reviews attack surfaces, missing controls, and data-protection gaps relevant to deploying a protein annotation pipeline at metagenomics scale — particularly when processing clinical gut microbiome samples.

### 11.1 Data Confidentiality

#### Attack Surface: Clinical Metagenome Data Leakage

**Risk level: HIGH** when processing clinical samples (e.g., UHGP proteins derived from patient gut microbiomes).

**Specific threats:**
1. **Re-identification via metagenome composition**: Even after protein-level abstraction, the catalog of which proteins are present in a sample can function as a microbiome fingerprint. Studies demonstrate that gut microbiome composition enables individual re-identification with >80% accuracy. Protein function annotations derived from these fingerprints constitute derived personal data under GDPR Article 4(1).
2. **Intermediate file leakage**: Contact maps, FASTA sequences, and prediction outputs written to shared `/tmp` or NFS mounts on HPC clusters may be readable by other users.
3. **Log file exposure**: Verbose logging (protein IDs, GO terms, sample IDs) may inadvertently capture patient-identifiable metadata.

**Mitigations:**
- Classify pipeline inputs: add `--data-sensitivity [public|restricted|clinical]` flag that triggers appropriate controls
- For `clinical` mode:
  - Encrypt output TSV/JSON with patient study ID as key (AES-256-GCM via `cryptography` library)
  - Use `tempfile.TemporaryDirectory()` with `mode=0o700` for intermediate files; ensure cleanup on crash via context managers
  - Redact protein IDs from log files; log only aggregated counts
  - Store outputs in access-controlled directories (group-level Unix permissions, not world-readable)
- GDPR compliance checklist: document that protein sequences are processed as pseudonymous data (linked to sample ID, not patient ID); ensure no cross-reference to patient databases during pipeline execution
- For cloud execution (AWS/GCP/Azure): enforce encryption at rest (KMS) and in transit (TLS 1.3); use VPC-private compute; ensure no data leaves to external APIs unless explicitly consented (`--no-external-apis` flag for clinical mode)

#### Attack Surface: Model Output as Sensitive Data

GO term predictions for pathogen-derived proteins from clinical samples could reveal clinically actionable information (e.g., virulence factor functions, antibiotic resistance mechanisms). Consider:
- Output access controls: prediction result files should inherit input data sensitivity classification
- Audit log of who accessed results (see §11.4)

### 11.2 Model and Data Integrity

#### Attack Surface: Pre-trained Model Tampering

**Risk level: HIGH.** DeepFRI models are distributed as Keras HDF5 files. An attacker who substitutes a backdoored model could cause systematic misannotation of specific proteins (e.g., labeling virulence factors as housekeeping enzymes), or execute arbitrary code via malicious HDF5 deserialization.

**Known HDF5 vulnerability vector:** Python's `h5py` library with Keras's `load_model()` uses `pickle` for custom layer deserialization by default — a known arbitrary code execution pathway if the model file is substituted.

**Mitigations:**
- **Mandatory checksum verification** before model loading:
  ```python
  def verify_model_integrity(model_path: Path, expected_sha256: str):
      actual = hashlib.sha256(model_path.read_bytes()).hexdigest()
      if actual != expected_sha256:
          raise SecurityError(
              f"Model integrity check failed: {model_path}. "
              f"Expected {expected_sha256}, got {actual}. "
              "Do not use this model — possible tampering."
          )
  ```
- Publish SHA256 checksums for all released ONNX model files in a signed `CHECKSUMS.txt` (GPG-signed by maintainer key)
- Use ONNX format (not Keras HDF5) for distribution: ONNX avoids Python pickle deserialization entirely
- Pin model download URLs to specific releases with immutable checksums (no `latest` alias)
- Verify database files (FoldComp, MMseqs2): SHA256 of compressed archives before extraction

#### Attack Surface: Supply Chain — Python Package Tampering

**Risk level: MEDIUM–HIGH.** The 2024 Ultralytics PyPI compromise demonstrated that a legitimate PyPI package can be trojaned via GitHub Actions credential theft, shipping cryptomining or data exfiltration payloads to all users.

**Mitigations:**
- Pin all dependencies to exact versions in `pyproject.toml` and use a locked `requirements.txt` generated by `pip-compile`
- Use `pip install --require-hashes` with explicit SHA256 hashes for all dependencies
- Publish package to PyPI via OIDC-based Trusted Publishing (no stored API tokens)
- Enable GitHub Dependabot and OSSF Scorecard for automated dependency vulnerability scanning
- Do not execute arbitrary download scripts in `setup.py` or `__init__.py`; keep post-install model downloads explicit (`deepfri-scale setup --download-models`)

#### Attack Surface: Input Validation — Malicious FASTA/PDB Files

**Risk level: MEDIUM.** DeepFRI's original code calls BioPython's PDB parser on user-supplied PDB files without sanitization. Malformed PDB files could:
- Trigger BioPython parser bugs (buffer overflows in C extension layers)
- Cause excessive memory allocation (denial of service via giant sequences)
- Inject shell metacharacters into MMseqs2 command construction if protein IDs contain special characters

**Mitigations:**
- Validate FASTA input: enforce maximum sequence length (e.g., 5,000 residues — DeepFRI's practical limit), check alphabet against standard amino acids, reject sequences containing null bytes or control characters
- Sanitize protein IDs: strip or reject IDs containing shell metacharacters (`; | & $ ( ) > < \`); use `shlex.quote()` for any shell command construction
- Validate PDB files: check file size before parsing (reject >50 MB PDB files); run in subprocess with memory limit (ulimit)
- Use `subprocess.run(args_list)` — never `os.system()` or `shell=True` — for MMseqs2, FoldComp, and ESMFold subprocess calls

#### Attack Surface: FoldComp Database Integrity

FoldComp databases are multi-gigabyte files downloaded from external servers. A compromised CDN or DNS hijacking could serve malicious databases.

**Mitigations:**
- Require HTTPS for all database downloads; pin server certificates for official sources
- Verify SHA256 of downloaded database archives before extraction
- Optionally verify via content-addressable mirror (IPFS CID or Zenodo DOI)

### 11.3 Authentication and Access Control

#### Attack Surface: Shared HPC Environments

On multi-user HPC clusters, other users may be able to read pipeline outputs, intermediate files, or the MMseqs2 database index (which could be written with permissive umask defaults).

**Mitigations:**
- Set `umask 0077` at pipeline start (restricts all created files to owner-only)
- Explicitly set permissions on output directory: `os.chmod(output_dir, 0o700)`
- Do not use world-readable shared directories for intermediate files
- Warn users if output directory is group-writable or world-readable

#### Attack Surface: No Authentication on Model Download

`deepfri-scale setup --download-models` fetches models from GitHub releases or Zenodo. No authentication is required, which is appropriate for public data. However, the absence of authentication means there is no protection against serving a different file to a targeted user (BGP hijacking, cache poisoning).

**Mitigations:**
- HTTPS with certificate pinning for download connections
- Checksum verification post-download (see §11.2)
- Support for offline installation (`--models-dir /path/to/local/models`) for air-gapped environments

#### Attack Surface: External API Calls (ESMFold, ConSurf)

Tier 3 ESMFold via API and GradCAM cross-validation via ConSurf API send protein sequences to external servers. This is a data leakage risk for clinical samples and a dependency risk for air-gapped environments.

**Mitigations:**
- Default `--no-external-apis` for clinical data classification
- Document which data leaves the local system when external APIs are used
- Provide local ESMFold installation path as alternative: `--esm-fold-local /path/to/esm_model`
- Cache API results locally to avoid repeated transmission of the same sequences

### 11.4 Accountability and Audit Logging

#### Attack Surface: No Audit Trail

The original DeepFRI has no logging of what was predicted, when, by whom, and with which model version. In clinical or regulated research contexts, this creates:
- Inability to reconstruct which model version produced a published result
- No detection of unauthorized access to prediction results
- No ability to investigate if predictions were tampered with post-generation

**Mitigations:**
- **Immutable run manifest** (JSON file co-located with output):
  ```json
  {
    "run_id": "sha256:a3f4...",
    "timestamp": "2026-03-18T18:41:19Z",
    "tool_version": "1.0.0",
    "model_checksums": {
      "DeepFRI-GCN_MF.onnx": "sha256:abc123...",
      "DeepFRI-GCN_BP.onnx": "sha256:def456..."
    },
    "database_versions": {
      "afdb_swissprot.foldcomp": "v4.2026-01",
      "esmatlas_hq.foldcomp": "v2.2025-09"
    },
    "input_fasta_sha256": "sha256:789abc...",
    "n_proteins_input": 200000,
    "n_proteins_predicted": 199847,
    "execution_host": "hpc-node-42",
    "user": "user@institution.edu"
  }
  ```
- **Structured logging** (JSON-formatted, not human-readable plain text) to enable log aggregation and SIEM integration:
  ```python
  import structlog
  logger = structlog.get_logger()
  logger.info("prediction_complete", protein_id=pid, go_terms=go_list,
              model="GCN", tier=2, score=0.84, elapsed_ms=142)
  ```
- Log file rotation and retention: default 90 days, configurable via `--log-retention-days`
- **Output file signing** (optional, `--sign-output`): generate HMAC-SHA256 signature of output TSV using a user-provided key, enabling downstream verification that results have not been modified

#### Attack Surface: Undocumented Model Versions

If model weights are updated (e.g., retrained on AlphaFold v4 structures) without clear versioning, previously published results become unreproducible.

**Mitigations:**
- Version all model releases with SemVer and document breaking changes
- Include model version in all output files
- Deprecation warnings for models older than 2 years
- Maintain model archive (old versions downloadable by version tag, not just "latest")

### 11.5 Security Summary Table

| Threat | Risk | Control |
|--------|------|---------|
| Clinical metagenome re-identification | HIGH | Sensitivity classification; encrypted outputs; no external APIs |
| Backdoored pre-trained model | HIGH | SHA256 verification; ONNX (no pickle); signed checksums |
| PyPI supply chain attack | MEDIUM-HIGH | Hash-pinned dependencies; OIDC publishing; Dependabot |
| Malicious FASTA/PDB injection | MEDIUM | Input validation; no shell=True; memory limits |
| Shared filesystem data leakage | MEDIUM | umask 0077; explicit permissions; temp file cleanup |
| External API data leakage | MEDIUM | --no-external-apis default for clinical; local ESMFold |
| Audit trail absence | MEDIUM | Immutable run manifest; structured logging; output signing |
| FoldComp database tampering | LOW-MEDIUM | HTTPS + checksum verification before extraction |
| BGP/DNS hijacking on download | LOW | Certificate pinning; offline install support |

### 11.6 Compliance Notes

- **GDPR (EU)**: Metagenome-derived protein sequences from identified patients constitute personal data. Ensure data processing agreements (DPAs) cover any cloud processing. Implement right-to-erasure capability (delete run manifests and outputs linked to a data subject ID).
- **HIPAA (US)**: Gut microbiome data linked to patient identifiers falls under PHI. Use HIPAA-compliant cloud regions if cloud execution is required.
- **NIH Genomic Data Sharing Policy**: UHGP is a public catalog (not patient-specific), so the 200K proteins in this plan are not subject to patient data regulation. However, derivatives (e.g., applied to de novo clinical samples) require IRB review.

---

## Appendix A: Key Technology Choices

| Component | Choice | Rationale |
|-----------|--------|-----------|
| Structure storage | FoldComp | 3× better compression than PDB.gz; O(1) random access; 0.08 Å error |
| Homology search | MMseqs2 | 10,000× faster than BLAST; GPU-accelerated option |
| Structure prediction (Tier 3) | ESMFold | 2 sec/protein; no MSA required; 600M metagenomic structures available |
| Inference runtime | ONNX Runtime | Framework-agnostic; 2–12× faster than TF; CPU+GPU identical code |
| PLM embeddings (Tier 4) | ESM-2 (650M) | State-of-the-art sequence representations; open source; HuggingFace compatible |
| Structural search (validation) | Foldseek | Structure-level homology for proteins that fail sequence search |
| Interpretability | GradCAM + ExcBP + PGExplainer | Multi-method ensemble for saliency confidence |
| Workflow integration | Snakemake + Nextflow modules | Standard in bioinformatics; HPC-aware; container-native |
| Packaging | pip + conda + Docker/Singularity | Covers biologist laptop to HPC cluster |

## Appendix B: Key References

- Gligorijević et al. (2021). Structure-based protein function prediction using graph convolutional networks. *Nature Communications*. https://doi.org/10.1038/s41467-021-23303-9
- Kandathil et al. (2025). DeepFRI Demystified: Interpretability vs. Accuracy in AI Protein Function Prediction. *arXiv*:2512.00642
- Steinegger et al. (2023). Foldcomp: a library and format for compressing and indexing large protein structure sets. *Bioinformatics*. https://doi.org/10.1093/bioinformatics/btad153
- Lin et al. (2023). Evolutionary-scale prediction of atomic-level protein structure with a language model. *Science*. https://doi.org/10.1126/science.ade2574
- Steinegger & Söding (2017). MMseqs2 enables sensitive protein sequence searching. *Nature Biotechnology*.
- Bioinf-MCB (2023). Metagenomic-DeepFRI. https://github.com/bioinf-mcb/Metagenomic-DeepFRI
- Almeida et al. (2021). A unified catalog of 204,938 reference genomes from the human gut microbiome. *Nature Biotechnology*.
- Carrieri et al. (2024). Protein family annotation for the Unified Human Gastrointestinal Proteome. *Scientific Data*.
