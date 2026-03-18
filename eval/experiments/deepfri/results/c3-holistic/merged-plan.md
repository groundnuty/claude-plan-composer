# Merged Plan

# DeepFRI Scalability Plan for Metagenomics-Scale Protein Function Prediction

**Date:** 2026-03-18
**Target:** Annotate 200,000 proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog
**Scale design ceiling:** 2M proteins (UHGP-50 representative set); validate at 200K

---

## Table of Contents

1. [Critical Premises Audit](#1-critical-premises-audit)
2. [System Architecture Overview](#2-system-architecture-overview)
3. [Structure Strategy: Handling Proteins Without Known 3D Structures](#3-structure-strategy-handling-proteins-without-known-3d-structures)
4. [Inference Optimization](#4-inference-optimization)
5. [CLI and Packaging Design](#5-cli-and-packaging-design)
6. [Interpretability](#6-interpretability)
7. [Workflow Integration](#7-workflow-integration)
8. [Modularity and Extensibility](#8-modularity-and-extensibility)
9. [Testing and Validation](#9-testing-and-validation)
10. [Resource Requirements and Performance Targets](#10-resource-requirements-and-performance-targets)
11. [Security, Data Integrity, and Reproducibility](#11-security-data-integrity-and-reproducibility)
12. [Risk Register](#12-risk-register)
13. [Implementation Roadmap](#13-implementation-roadmap)

---

## 1. Critical Premises Audit

Before designing, interrogate each core assumption. [Source: critical-review]

### 1.1 "DeepFRI needs to be built from scratch for metagenomics scale"

**Metagenomic-DeepFRI (mDeepFRI, pip-installable, v1.1.10) already exists.** It achieves 2–12× speedup over vanilla DeepFRI via ONNX conversion, integrates FoldComp databases for structure retrieval, uses MMseqs2 for sequence search, and was explicitly built for metagenomic gene catalogues. Any new effort must justify divergence from mDeepFRI.

**Verdict:** Extend mDeepFRI rather than replacing it. Document every divergence and contribute improvements upstream where possible.

### 1.2 "Computing structures de novo for 200K proteins is prohibitively expensive"

ESMFold predicts approximately 1 protein/second on a single A100 for typical microbial proteins (200–400 residues). At that rate, 200K proteins ≈ 2.3 GPU-days. However, de novo structure prediction is **not the right default strategy**: the ESM Metagenomic Atlas already covers 617M+ metagenomic sequences, and AlphaFold DB covers 214M UniProt entries. The actual bottleneck is database lookup latency and disk I/O, not prediction time.

**Verdict:** De novo prediction is opt-in only (`--fold-novel` flag, GPU required). The default path is database lookup → CNN fallback.

### 1.3 "200K proteins is the scale target"

UHGP-50 has 4.7M proteins; UHGP-95 has 20M. Biologists who download "UHGP" will try all of it. The 200K figure is a pilot subset.

**Verdict:** Design for 2M protein scale, validate at 200K. Use chunked processing with checkpointing throughout.

### 1.4 "Structure always helps accuracy"

DeepFRI's sequence features (from the LSTM language model) dominate the prediction signal. For novel microbial proteins—the most scientifically interesting UHGP targets—there may be no structural homolog available, and the structure advantage diminishes precisely where it is most needed.

**Verdict:** Explicitly stratify output by confidence tier based on structure availability and alignment quality. Do not present all predictions as equally trustworthy.

### 1.5 "GradCAM provides interpretability"

From arXiv:2512.00642 (December 2024): GradCAM is 3–17× less sparse than PGExplainer; DeepFRI's predictions prioritize conserved structural motifs over true functional residues in >50% of examined proteins; adversarial tests show predictions survive replacement of all "important" residues. GradCAM maps presented without caveats mislead biologists. [Source: critical-review]

**Verdict:** Multi-method interpretability is required. GradCAM is retained for speed but labeled with uncertainty. PGExplainer is the higher-precision alternative for top predictions.

### 1.6 "The adoption barrier is the CLI"

The actual adoption barrier is scientific trust. EggNOG-mapper is cited in thousands of papers. A new tool will be compared immediately. No matter how good the engineering, biologists will trust orthology-based tools (EggNOG) over a neural network they cannot explain to a reviewer.

**Verdict:** Position deepfri-meta as a complement to EggNOG-mapper, not a replacement. Include concordance reporting and calibrated confidence. Benchmark where DeepFRI adds value (novel proteins without homologs in eggNOG).

---

## 2. System Architecture Overview

### 2.1 Layered Component Decomposition

The system is organized into four horizontal layers with strict downward-only dependencies: [Source: maintainability]

```
┌─────────────────────────────────────────────────────────────┐
│  Layer 4 – Integration Layer                                │
│  (CLI, Snakemake/Nextflow modules, Workflow I/O adapters)   │
├─────────────────────────────────────────────────────────────┤
│  Layer 3 – Application Layer                                │
│  (Orchestrator, batch scheduler, result aggregator)         │
├─────────────────────────────────────────────────────────────┤
│  Layer 2 – Domain Layer                                     │
│  (Structure resolver, inference engine, interpretability)   │
├─────────────────────────────────────────────────────────────┤
│  Layer 1 – Infrastructure Layer                             │
│  (FoldComp DB clients, ONNX runtime, filesystem/object store)│
└─────────────────────────────────────────────────────────────┘
```

No layer may import from a layer above it. This makes each layer independently testable and replaceable.

### 2.2 End-to-End Data Flow

```
Input FASTA (200K proteins)
        │
        ▼
[Stage 0] Input Validation & Deduplication
        │  ← sanitize headers, validate IUPAC characters, deduplicate exact sequences
        ▼
[Stage 1] Cluster-and-Annotate Pre-filter (opt-in, recommended)
        │  ← MMseqs2 Linclust at 90% identity → reduces to ~20–40K representatives
        ▼
[Stage 2] Structure Resolver (tiered)
        │  ├── Tier 1: MMseqs2 → PDB / AlphaFold / ESMAtlas via FoldComp
        │  ├── Tier 2: Sequence-only CNN fallback (no structure)
        │  └── Tier 3: ESMFold de novo (opt-in, GPU required)
        ▼
[Stage 3] Contact Map Construction
        │  ← Cα distance matrix → binary adjacency (8 Å threshold)
        │  ← Alignment transfer from homolog via PyOpal
        │  ← Coverage filter: >70% query length required [Source: critical-review]
        ▼
[Stage 4] Batch Inference (ONNX Runtime)
        │  ├── GCN path (structure available, Tiers 1 & 3)
        │  └── CNN path (sequence-only, Tier 2)
        │  ← Length-bucketed batching, persistent model session
        ▼
[Stage 5] Interpretability Layer
        │  ├── GradCAM (fast, broad — labeled as such)
        │  ├── PGExplainer (precise, on-demand for top predictions)
        │  └── GO term evidence linking + active site cross-reference
        ▼
[Stage 6] Output Formatting
            ├── TSV (EggNOG-mapper compatible)
            ├── JSON (full scores + saliency)
            ├── GFF3 (genome browser)
            └── run_metadata.json (audit record)
```

### 2.3 Confidence Tiering

Every protein prediction carries a confidence tier based on structure evidence quality: [Source: critical-review, extended]

| Tier | Condition | Model Branch | Trust Level |
|------|-----------|-------------|-------------|
| A | Experimental PDB structure + seq. identity ≥ 70% | GCN | High |
| B | AlphaFold/ESMAtlas hit + identity 50–70% + coverage ≥ 70% | GCN | Medium |
| C | AlphaFold/ESMAtlas hit + identity 30–50% + coverage ≥ 70% | GCN | Low |
| D | Sequence-only CNN (no structural homolog found) | CNN | Very Low |
| E | De novo ESMFold structure (opt-in, novel protein) | GCN | Experimental |

Tier is reported in every output row. Downstream tools can filter by tier. The 70% alignment coverage requirement (alongside identity) prevents artifacts from gap-heavy alignments. [Source: critical-review]

### 2.4 Core Interface Contracts

The most critical architectural seam is the `StructureResult` dataclass between Stage 2 and Stage 4: [Source: maintainability]

```python
@dataclass
class ContactMap:
    matrix: np.ndarray           # shape (L, L), dtype float32
    sequence: str
    threshold_angstroms: float   # typically 8.0
    source: str                  # 'pdb' | 'alphafold' | 'esmfold' | 'esmatlas'
    schema_version: str = "1.0"  # versioned to detect breaking changes

@dataclass
class StructureResult:
    protein_id: str
    sequence: str
    contact_map: Optional[ContactMap]   # None → route to CNN
    confidence_tier: str                # 'A' | 'B' | 'C' | 'D' | 'E'
    structure_source: Optional[str]
    structure_identity: Optional[float]
    alignment_coverage: Optional[float]
    schema_version: str = "1.0"
```

Using raw `np.ndarray` everywhere instead of typed dataclasses would make it impossible to add metadata (resolution, per-contact confidence, source) without changing all call sites. Use the dataclass from day one. [Source: maintainability]

### 2.5 Relationship to Existing mDeepFRI

This plan extends mDeepFRI rather than replacing it:

- **Adopt:** ONNX model conversion, FoldComp integration, MMseqs2 search, PyOpal alignment, pip packaging
- **Extend:** Improved interpretability (PGExplainer alongside GradCAM), comprehensive confidence tiering (A–E), workflow integration modules (Snakemake/Nextflow), ESM-2 CNN branch upgrade, cluster-and-annotate pre-filter, model registry, security hardening

---

## 3. Structure Strategy: Handling Proteins Without Known 3D Structures

### 3.1 The Core Problem

DeepFRI's GCN requires a contact map derived from a protein 3D structure. At metagenomics scale, many UHGP proteins are novel microbial sequences. The plan uses homology-based structure transfer as the primary strategy, with sequence-only fallback covering the remainder.

### 3.2 Pre-Processing: Cluster-and-Annotate

Before structure retrieval, cluster the input at 90% identity using MMseqs2 Linclust:

```bash
mmseqs easy-linclust proteins.faa cluster_result tmp --min-seq-id 0.9
```

- Completes in minutes on a laptop for 200K proteins
- Reduces effective inference load to ~20–40K representatives
- Propagate GO terms from representative to cluster members with `PROPAGATED` evidence code and the representative's sequence identity
- This is the highest-leverage single optimization: 5–10× reduction in inference work

### 3.3 Tiered Structure Resolution

The `StructureResolver` implements a priority-ordered chain. Each tier is independently configurable; disabling a tier drops gracefully to the next.

**Tier 1 — Structure Database Lookup (most proteins)**

Search query sequences against FoldComp databases in descending priority:

| Database | Compressed Size | Gut Microbiome Coverage | Notes |
|---|---|---|---|
| UHGP-FoldComp (pre-built subset) | ~50 GB | Highest | Build once from UHGP-50; distribute as artifact |
| AlphaFold Swiss-Prot | ~3 GB | Cultured species | Always download; high quality |
| ESMAtlas HQ | ~114 GB | Best for novel microbial | 617M+ metagenomic sequences |
| AlphaFold TrEMBL | ~1.1 TB | Broad | Optional; download by shard |
| PDB | ~10 GB | Low, highest confidence | Experimental; always include |

Identity threshold: ≥ 30% with coverage ≥ 70% triggers GCN.
- ≥ 70% identity: Tier A (high confidence)
- 50–70%: Tier B
- 30–50%: Tier C
- < 30% or coverage < 70%: fall through to Tier D

**CRITICAL:** Both identity AND coverage filters are required. Identity alone is insufficient when alignments contain large gaps; a 60% identity alignment covering only 40% of the query produces an inaccurate contact map. [Source: critical-review]

**Tier 2 — Sequence-Only CNN (fallback)**

When no structure match meets both thresholds:
- Route to CNN branch of DeepFRI (sequence-only predictions)
- **ESM-2 embedding upgrade:** Replace the original LSTM encoder with ESM-2 embeddings (esm2_t33_650M_UR50D) for improved representation of novel proteins without structural homologs. Cache embeddings to disk (HDF5 format, ~4 KB per protein) to avoid recomputation. [Source: performance]
- Expected to cover 30–40% of novel UHGP proteins
- Flag as Tier D in all outputs

**Tier 3 — On-demand ESMFold (opt-in only)**

Disabled by default. Enable with `--fold-novel` flag:
- Requires GPU with ≥ 16 GB VRAM
- Recommended for high-priority novel proteins (< 10K at a time)
- Cap at 1000 residues; truncate or split multi-domain proteins beyond this
- Store generated structures in FoldComp format for reuse
- pLDDT < 70 globally → downgrade to CNN (Tier D), flag as unreliable structure
- Flag all de novo predictions as Tier E in output

### 3.4 Contact Map Construction and Transfer

For Tier 1–3 proteins:
1. Decompress structure from FoldComp on-the-fly (do not store intermediate PDB files)
2. Compute Cα distance matrix → binary adjacency at 8 Å threshold
3. If structure is from a homolog: align query to template via PyOpal (Smith-Waterman), extract sub-matrix, fill insertion gaps with zero contacts (flag gap positions in saliency output with `NaN`)
4. Apply coverage filter: if alignment coverage < 70% of query length, fall through to CNN regardless of identity

Use an explicit `AlignmentResult` type with failure modes:

```python
class AlignmentStatus(Enum):
    OK = "ok"
    GAP_HEAVY = "gap_heavy"           # coverage < 70%
    IDENTITY_TOO_LOW = "identity_low"
    FORMAT_ERROR = "format_error"
```

All non-OK alignment results are logged to a structured error log and fall through to CNN. Never silently skip. [Source: maintainability]

### 3.5 Storage Strategy

- **Do not store raw PDB/mmCIF files** after contact map extraction
- FoldComp compression: ~7.7 KB per structure, 0.08 Å backbone RMSD reconstruction error
- Contact maps as sparse NPZ (most contact maps are sparse at 8 Å threshold)
- Storage estimates for 200K proteins: ~1.4 GB FoldComp + ~3.2 GB sparse contact maps
- Implement LRU disk cache with configurable size limit (default: 10 GB)
- For HPC shared installations: read-only shared FoldComp store on parallel filesystem; personal runs write only prediction outputs locally

### 3.6 Novel Protein Strategy for Validation Gap

The hardest validation case—proteins with no known function—cannot be validated by comparing to ground truth. Mitigation: [Source: critical-review]
- Report these separately with explicit uncertainty
- For novel protein families, cluster by sequence and report the most common predicted function within each cluster (consensus prediction is more trustworthy than individual predictions)
- Partner with wet-lab groups to select 5–10 high-confidence predictions for experimental validation
- Never claim validation without experimental follow-up for novel proteins

---

## 4. Inference Optimization

### 4.1 ONNX Conversion

Convert all DeepFRI models to ONNX format (eliminate TensorFlow at inference time):

```python
import tf2onnx
# For each ontology (MF, BP, CC, EC) × branch (GCN, CNN) = 8 models
tf2onnx.convert.from_saved_model(model_dir, opset=17, output_path="deepfri_mf_gcn.onnx")
```

Export at ONNX opset 17 (highest opset supported by ONNX Runtime 1.17+). Document the opset version in model metadata. [Source: maintainability]

Validate ONNX outputs against TF outputs on 100 benchmark proteins: assert max absolute difference < 1e-4 in logits.

ONNX Runtime configuration by hardware:

| Hardware | Provider | Additional Options |
|---|---|---|
| Laptop (no GPU) | CPUExecutionProvider | `intra_op_num_threads = N_CPU/2`; enable graph optimizations |
| Workstation (CUDA) | CUDAExecutionProvider | IOBinding API to eliminate host-device copies |
| HPC (A100/H100) | CUDAExecutionProvider | CUDA streams for data transfer/inference overlap; TensorRT EP optional |

### 4.2 Model Persistence (Critical Bottleneck Fix)

The original DeepFRI reloads TF models from disk for each invocation (~10–30 s per load). For 200K proteins in sequential chunks, this adds hours of pure loading overhead. [Source: performance]

**Solution:** Persistent model server — load all ONNX sessions once at startup, process batches from a queue:

```
Input FASTA chunks → Preprocessing workers (N CPU cores)
                         ├── MMseqs2 search (shared memory DB)
                         ├── Contact map extraction (FoldComp)
                         └── Sequence encoding (ESM-2 / LSTM)
                     → Model inference worker (persistent ONNX sessions, loaded once)
                     → Output writers (streaming, per-batch)
```

Use Python `multiprocessing` with a producer-consumer queue. The ONNX sessions are loaded once per process; inference workers drain the queue until empty.

Additionally: run a dummy forward pass on a small protein during initialization before real processing begins (CUDA JIT warm-up, eliminates 2–5 s first-inference latency). [Source: performance]

### 4.3 Length-Bucketed Batching

GCN input requires padding variable-length contact maps. Sort proteins by length, then batch within narrow length ranges: [Source: performance]

```
Bucket 0:  length ≤ 200  → batch_size 256 (GPU) / 64 (CPU)
Bucket 1:  201–500       → batch_size 128 (GPU) / 32 (CPU)
Bucket 2:  501–1000      → batch_size 32  (GPU) / 8  (CPU)
Bucket 3:  1001–1500     → batch_size 8   (GPU) / 2  (CPU)
Bucket 4:  >1500         → batch_size 1   (GPU, process individually)
```

Separate GCN and CNN batches before batching — they use different model branches and cannot be mixed.

Auto-detect: the CLI measures available RAM/VRAM at startup and selects batch sizes automatically, overridable via `--batch-size`.

Memory model: peak batch memory ≈ `batch_size × (L² + L×512) × 4 bytes`. For L=500, batch 32: ~26 MB. For L=1000, batch 8: ~32 MB. Safe within 8 GB VRAM.

### 4.4 INT8 Quantization (Laptop Optimization)

Apply dynamic INT8 quantization to LSTM encoder layers for CPU inference:

```python
from onnxruntime.quantization import quantize_dynamic, QuantType
quantize_dynamic("deepfri_gcn.onnx", "deepfri_gcn_int8.onnx", weight_type=QuantType.QInt8)
```

Expected: 1.5–2× CPU speedup with < 2% GO term F1 loss.

**Caveat:** Validate that GCN custom layers (`MultiGraphConv`, `GraphConv`) quantize correctly before production use. If custom op quantization fails, use FP16 as a safer alternative (less speedup but no correctness risk). [Source: critical-review]

### 4.5 Checkpointing and Resume

Processing 200K proteins will be interrupted on shared HPC clusters. Implement a SQLite progress database: [Source: security/performance]

```sql
CREATE TABLE progress (
    protein_id TEXT PRIMARY KEY,
    status TEXT,   -- 'pending' | 'done' | 'failed'
    confidence_tier TEXT,
    model_branch TEXT,
    timestamp INTEGER
);
```

Each batch writes results atomically to per-batch output files (`results/batch_0000.tsv`). On restart, skip proteins with `status='done'`. This is a correctness requirement, not just an optimization.

### 4.6 Uncertainty Quantification

For Tier D (CNN-only) predictions where structural validation is absent, apply Monte Carlo Dropout inference (10 forward passes with dropout active): [Source: performance]

- Compute mean prediction ± standard deviation per GO term
- Flag predictions with high variance as unreliable even when mean confidence is high
- Computationally cheap (10× inference cost for Tier D only, which has no contact map overhead)

### 4.7 Throughput Estimates (200K proteins, 65% GCN / 35% CNN)

| Configuration | MMseqs2 Search | Inference | Total (no GradCAM) | Total (with GradCAM) |
|---|---|---|---|---|
| Laptop, 4-core, no GPU | ~25 min | ~270 min | ~5 h | ~7.5 h |
| Workstation, 8-core + V100 | ~8 min | ~48 min | ~1.3 h | ~2 h |
| HPC node, 32-core + A100 | ~3 min | ~14 min | ~25 min | ~37 min |
| HPC, 20 nodes (array job) | ~3 min | ~1 min | ~5–10 min | ~15 min |

With cluster-and-annotate (reducing 200K → ~20K effective inferences), all times reduce by ~10×.

---

## 5. CLI and Packaging Design

### 5.1 Package Structure

```
deepfri-meta/
├── pyproject.toml              # PEP 517/518, ESM-2 extras
├── src/
│   └── deepfri_meta/
│       ├── structure/
│       │   ├── resolver.py     # StructureResolver orchestrator
│       │   ├── providers.py    # PDB, AlphaFold, ESMAtlas providers (protocol-based)
│       │   ├── foldcomp.py     # FoldComp decompression interface
│       │   └── alignment.py    # Contact map transfer (AlignmentResult types)
│       ├── inference/
│       │   ├── engine.py       # BatchInferenceEngine with persistent sessions
│       │   ├── router.py       # GCN vs CNN routing; tier assignment
│       │   └── models/         # ONNX model wrappers + model registry
│       ├── explain/
│       │   ├── gradcam.py      # GradCAM (fast, broad)
│       │   ├── pgexplainer.py  # PGExplainer (precise, on-demand)
│       │   └── ablation.py     # Ablation-based validation
│       ├── io/
│       │   ├── readers.py      # FASTA (validated), contact map readers
│       │   └── writers.py      # TSV, JSON, GFF3 (streaming, generator-based)
│       ├── pipeline/
│       │   ├── orchestrator.py # Top-level coordination (producer-consumer)
│       │   └── checkpoint.py   # SQLite-based resumable state
│       └── cli/
│           ├── annotate.py     # Main annotation command
│           ├── setup_db.py     # Database download/index
│           ├── validate.py     # Benchmark/QC
│           └── merge.py        # EggNOG + DeepFRI reconciliation
├── tests/
│   ├── unit/
│   ├── integration/
│   └── fixtures/
└── workflow/
    ├── deepfri_meta.smk        # Snakemake module
    ├── modules/deepfri_meta.nf  # Nextflow DSL2 module
    └── cwl/deepfri_annotate.cwl
```

### 5.2 Installation

```bash
# Minimal install (CPU only, no TensorFlow required)
pip install deepfri-meta

# With GPU support
pip install deepfri-meta[gpu]

# With ESM-2 CNN upgrade (requires ~1 GB model weights)
pip install deepfri-meta[esm2]

# Full (GPU + ESM-2 + ESMFold de novo)
pip install deepfri-meta[full]

# Bioconda (HPC standard)
conda install -c bioconda deepfri-meta
```

**No TensorFlow at inference time.** TF is only needed for model conversion (developer-only step). Inference-only deployment uses exclusively `onnxruntime`.

### 5.3 First-Run Setup

```bash
# Lightweight setup for laptops (~3 GB)
deepfri-meta setup --preset lightweight

# Standard setup for workstations (~55 GB)
deepfri-meta setup --preset gut-microbiome

# Full setup for HPC (~120 GB)
deepfri-meta setup --preset full

# Verify installed databases and model weights
deepfri-meta setup --verify
```

Downloads are verified against SHA-256 checksums from a signed manifest before use. The setup command refuses to proceed if checksums do not match. [Source: security]

### 5.4 Core CLI

**Minimal usage (biologist):**
```bash
deepfri-meta annotate --input proteins.faa --output results/
```

**With options:**
```bash
deepfri-meta annotate \
  --input proteins.faa \
  --output results/ \
  --preset gut-microbiome \        # laptop | gut-microbiome | hpc
  --cluster 0.9 \                  # cluster before inference (recommended)
  --ontology MF,BP \               # MF | BP | CC | EC | all
  --threads 8 \
  --gpu \
  --min-tier B \                   # only report predictions at tier B or better
  --saliency \                     # compute GradCAM for top predictions
  --format tsv,json                # output formats
```

**Merge with EggNOG:**
```bash
deepfri-meta merge \
  --eggnog eggnog_annotations.tsv \
  --deepfri deepfri_annotations.tsv \
  --output merged_annotations.tsv \
  --strategy union
```

**Offline / no-network mode (for clinical data):**
```bash
deepfri-meta annotate --input proteins.faa --output results/ --no-network
```
The `--no-network` flag disables all outbound connections after setup, ensuring sensitive data never leaves the local environment. [Source: security]

**Dry-run mode:** [Source: maintainability]
```bash
deepfri-meta annotate --input proteins.faa --output results/ --dry-run
# Validates inputs, database presence, and hardware without running inference
```

### 5.5 Configuration File Support

Support `~/.deepfri_meta.toml` and per-project `deepfri_meta.toml` with 3-tier precedence: CLI flags > config file > built-in defaults. [Source: maintainability]

```toml
[databases]
db_dir = "/data/deepfri_db"
structure_dbs = ["uhgp-foldcomp", "alphafold-swissprot", "esmatlas-hq"]

[inference]
batch_size = 32   # auto if not set
threads = 8
gpu = false
cluster_identity = 0.9

[output]
format = ["tsv", "json"]
include_saliency = true
min_confidence_tier = "C"
```

### 5.6 UX Design Principles [Source: maintainability]

1. **Progressive disclosure**: Sensible defaults for everything; advanced options behind `--advanced` or documented in `--help-full`
2. **Informative errors**: Every error includes a suggested fix — never a bare Python traceback

   ```
   ERROR: MMseqs2 index not found at ./deepfri_db/alphafold.idx
   Hint: Run 'deepfri-meta setup --preset gut-microbiome'
         or use '--sequence-only' to run CNN-only predictions
   ```

3. **Progress reporting**: tqdm progress bars with proteins/sec and ETA; `--quiet` suppresses; `--log-format json` for workflow integration
4. **Resource auto-detection**: Detect CPU cores, RAM, VRAM at startup; set batch size and thread counts automatically; print detected configuration
5. **Explicit warnings for scale mismatches**: If input has > 20K proteins and `--preset laptop` is used, warn the user and suggest HPC or cluster-and-annotate

### 5.7 Output Files

```
results/
├── annotations.tsv          # Main output: EggNOG-mapper compatible
├── annotations.json         # Full scores + saliency references
├── annotations.gff3         # Genome browser format
├── clusters.tsv             # Cluster membership (if --cluster was used)
├── structure_lookup.tsv     # Per-protein: tier, source, identity, coverage
├── saliency/                # Per-protein GradCAM (if --saliency)
│   └── {protein_id}_mf.json
├── run_metadata.json        # Parameters, database versions, runtime stats, checksums
└── run.log                  # Full structured log
```

**annotations.tsv columns (EggNOG-mapper compatible):**

```
#query          go_term       go_name          ontology  score  calibrated_score  confidence_tier  model_branch  structure_source  hit_identity  hit_coverage  evidence_code
protein_001     GO:0003677    DNA binding      MF        0.87   0.82              B                GCN           AF-Q8K1V7         0.74          0.88          DIRECT
protein_002     GO:0008270    zinc ion binding MF        0.65   0.61              D                CNN           -                 -             -             DIRECT
cluster_rep_01  GO:0016787    hydrolase act.   MF        0.91   0.89              A                GCN           PDB:1ABC          0.95          0.97          DIRECT
cluster_mem_01  GO:0016787    hydrolase act.   MF        0.91   0.89              A                GCN           (propagated)      0.95          -             PROPAGATED
```

Include both raw and calibrated scores (temperature scaling applied on SwissProt validation set). [Source: performance]

---

## 6. Interpretability

### 6.1 Why Multiple Methods Are Required

GradCAM maps from DeepFRI should not be presented as validated functional site annotations. From arXiv:2512.00642:
- GradCAM is 3–17× less sparse than PGExplainer
- The model prioritizes conserved structural motifs over functional residues in >50% of cases
- Adversarial tests: predictions survive replacement of all "important" GradCAM residues

This reflects a general limitation of gradient-based GNN explanations. Biologists who act on GradCAM saliency maps without this caveat may be misled. [Source: critical-review]

### 6.2 Multi-Method Interpretability Stack

**Method 1: GradCAM (default, fast)**
- Per-residue importance via gradients from last GCN layer
- Computes for all Tier A–C predictions above confidence threshold (default: 0.5)
- Labeled in output: "GradCAM (broad, approximate)"

**Method 2: PGExplainer (on-demand, precise)** [Source: critical-review]
- Subgraph attribution: identifies specific residue-contact edges driving the prediction
- 3–17× more sparse and biologically precise than GradCAM
- Run on-demand (`deepfri-meta explain --protein PROT_ID`) or for top-5 predictions of Tier A/B proteins only
- Computationally expensive: ~5× GradCAM overhead; not default

**Method 3: Monte Carlo Dropout for Tier D** [Source: performance]
- 10 forward passes with dropout active for CNN-only predictions
- Reports mean ± std per GO term
- Flags high-variance predictions as unreliable

**Method 4: GO Term Evidence Linking**
- For each predicted GO term, retrieve known functional residues from UniProt/InterPro
- Compute overlap between highlighted residues and known functional sites
- Report as saliency-function overlap score
- Example: "GO:0016301 (kinase activity) predicted; residues 45, 87, 112 drive prediction; residue 87 annotated as catalytic serine in Pfam PF00069"

**Method 5: Comparative Annotation Context**
- Show what EggNOG-mapper and InterPro predict for the same protein
- If multiple methods agree → higher trust
- If DeepFRI is the only tool predicting a specific function → flag as hypothesis

### 6.3 Saliency Output Format

Residue saliency is embedded in JSON output and summarized in TSV:

```json
{
  "protein_id": "UHGP_00001",
  "go_term": "GO:0016301",
  "confidence": 0.87,
  "calibrated_confidence": 0.82,
  "saliency": {
    "method": "gradcam",
    "scores": [0.01, 0.02, 0.98, 0.95, 0.03],
    "top_residues": [
      {"position": 142, "residue": "D", "score": 0.98, "uniprot_active_site": true},
      {"position": 144, "residue": "K", "score": 0.95, "uniprot_active_site": false}
    ],
    "saliency_function_overlap": 0.67,
    "structure_used": true,
    "provenance": "alphafold|Q8K1V7|identity=0.74|coverage=0.88"
  }
}
```

TSV saliency summary columns: `top_residues` (comma-separated positions), `saliency_concordance` (0/1 whether highlights overlap known functional sites). These must carry enough information to be interpretable without the HTML report. [Source: critical-review]

### 6.4 Visualization Exports

When a structure was used (GCN path), generate: [Source: security]
- PyMOL `.pml` script coloring residues by saliency score
- ChimeraX `.cxc` script equivalent

### 6.5 Mandatory Disclaimers

Every output containing saliency must include (in TSV header comments and JSON metadata):

> "GradCAM highlights reflect model decision patterns, not validated functional sites. They correlate with structurally conserved regions and may not identify catalytic residues. Experimental mutagenesis is required for functional validation."

---

## 7. Workflow Integration

### 7.1 Standard Input/Output Compatibility

| Tool | Integration |
|---|---|
| EggNOG-mapper | Compatible TSV columns; `deepfri-meta merge` subcommand for reconciliation |
| HUMAnN3 | Gene family table format via `--format humann` |
| Prokka | Accepts `.faa` output directly as input |
| DRAM | TSV compatible with DRAM annotation conventions |
| Anvi'o | `anvi-import-functions` compatible TSV |
| Standard streams | `--output -` writes to stdout; reads from stdin with `-i -` |

[Source: security for compatibility table; performance for stdin/stdout]

### 7.2 Recommended Annotation Workflow

```
Assembled contigs
    │
    ├─→ Prodigal → proteins.faa
    │
    ├─→ EggNOG-mapper (orthology-based annotation)
    │       ↓
    │   eggnog_annotations.tsv
    │
    ├─→ deepfri-meta annotate (structure-informed DL annotation)  ← NEW
    │       ↓
    │   deepfri_annotations.tsv
    │
    └─→ deepfri-meta merge (reconcile, flag novel/discordant)
            ↓
        final_functional_catalog.tsv
```

The merge command reports:
- Proteins annotated by DeepFRI only (novel, not in eggNOG database): highest-value predictions
- Proteins where annotations disagree: require manual review
- Proteins annotated by both: high-confidence functional assignments

### 7.3 Snakemake Module

```python
# workflow/deepfri_meta.smk — drop-in Snakemake module
rule deepfri_annotate:
    input:
        fasta = "{sample}.faa"
    output:
        tsv   = "annotations/{sample}_deepfri.tsv",
        json  = "annotations/{sample}_deepfri.json"
    params:
        preset   = config.get("deepfri_preset", "gut-microbiome"),
        ontology = config.get("deepfri_ontology", "MF,BP"),
        min_tier = config.get("deepfri_min_tier", "C")
    threads: config.get("deepfri_threads", 8)
    conda: "envs/deepfri_meta.yaml"
    shell:
        "deepfri-meta annotate --input {input.fasta} "
        "--output annotations/{wildcards.sample}/ "
        "--preset {params.preset} --threads {threads} "
        "--ontology {params.ontology} --min-tier {params.min_tier}"
```

### 7.4 Nextflow DSL2 Module (nf-core compatible)

```nextflow
process DEEPFRI_ANNOTATE {
    tag "$meta.id"
    label 'process_medium'
    conda "bioconda::deepfri-meta"
    container "${ workflow.containerEngine == 'singularity' ?
        'quay.io/biocontainers/deepfri-meta:latest' :
        'quay.io/biocontainers/deepfri-meta:latest' }"

    input:
    tuple val(meta), path(fasta)
    path db_dir

    output:
    tuple val(meta), path("*.tsv"), emit: annotations
    tuple val(meta), path("*.json"), emit: full_results, optional: true
    path "versions.yml", emit: versions

    script:
    """
    deepfri-meta annotate \\
        --input $fasta \\
        --output ./ \\
        --preset gut-microbiome \\
        --threads $task.cpus \\
        --format tsv,json

    cat <<-END_VERSIONS > versions.yml
    "${task.process}":
        deepfri-meta: \$(deepfri-meta --version)
    END_VERSIONS
    """
}
```

---

## 8. Modularity and Extensibility

### 8.1 Pluggable Protocol Architecture [Source: maintainability]

Extension points use Python protocols (structural subtyping) to decouple implementations:

```python
class StructureProvider(Protocol):
    """Returns a StructureResult if a hit is found, else None."""
    def search(self, sequence: str) -> StructureResult | None: ...

class ModelBackend(Protocol):
    """Returns logits for each protein × GO term."""
    def predict(
        self,
        sequences: list[str],
        contact_maps: list[ContactMap | None]
    ) -> list[np.ndarray]: ...

class OutputWriter(Protocol):
    """Consumes a stream of PredictionResult, writes to a destination."""
    def write(self, results: Iterable[PredictionResult]) -> None: ...
```

Adding a new database, model, or output format requires implementing one protocol and registering it — no existing code changes.

### 8.2 Model Registry [Source: critical-review, extended]

Abstract model loading behind a versioned registry:

```python
MODEL_REGISTRY = {
    "deepfri-v1": {
        "url": "https://...", "checksum": "sha256:...",
        "framework": "onnx", "opset": 17,
        "go_ontology_version": "2020-01-01",
        "training_cutoff": "2020-01-01"
    },
    "deepfri-v1-int8": {
        "url": "https://...", "checksum": "sha256:...",
        "framework": "onnx", "opset": 17, "quantized": True
    },
    "esm2-func-v1": {
        "url": "https://...", "checksum": "sha256:...",
        "framework": "pytorch", "status": "experimental"
    },
}
```

When GO annotations are generated, the GO ontology version used during training is bundled as model metadata. The pipeline warns if the user's local GO OBO file differs. [Source: maintainability]

**Critical:** Bundle the GO version used during training as model metadata. GO releases retire and replace terms; a mismatch between training GO version and annotation GO version produces incorrect term IDs in output.

### 8.3 Generator-Based Pipeline (No In-Memory Accumulation) [Source: maintainability]

Use a generator-based pipeline throughout. Writers consume iterators, not lists:

```python
# Correct: streaming
def predict_stream(proteins: Iterable[ProteinInput]) -> Iterable[PredictionResult]:
    for batch in make_batches(proteins):
        yield from run_inference(batch)

writer.write(predict_stream(read_fasta(input_path)))  # constant memory
```

Committing to in-memory accumulation now would require rewriting all consumers to add streaming outputs (e.g., real-time monitoring, PPI extension). Make this decision correctly at the start.

### 8.4 PPI Extension Design [Source: critical-review, maintainability]

Protein-protein interaction prediction is a planned future extension. Design decisions to make now:

- Separate model registry entry for PPI task: `{task: "GO", input_type: "single_protein"}` vs `{task: "PPI", input_type: "protein_pair"}`
- Pluggable graph builder abstracted to support both single-protein and multi-protein (complex) contact maps. The complex contact map is the block matrix `[[CA, CAB], [CBA, CB]]` where `CAB` encodes inter-chain contacts.
- A `PPIFeatureProvider` protocol alongside `StructureProvider`; `BatchInferenceEngine` accepts optional `feature_providers: list[FeatureProvider]`
- Multi-head self-attention hook between GCN layers (disabled by default) for long-range cross-chain interactions

What must NOT change when adding PPI: StructureResolver, GradCAM explainer, output writers, existing CLI commands (add `--ppi-db` flag, do not modify existing flags).

---

## 9. Testing and Validation

### 9.1 Unit Tests

**Structure module:**
- Cα distance extraction from known PDB structures (1ABC, insulin, lysozyme); verify contact maps match published results
- Property-based tests: contact map symmetry invariant (`matrix[i,j] == matrix[j,i]`) using Hypothesis [Source: maintainability]
- `AlignmentResult` failure modes: gap-heavy, identity-too-low, format-error
- Mock MMseqs2 subprocess calls with pre-recorded outputs
- Coverage filter: verify proteins with <70% coverage fall through to CNN [Source: critical-review]

**Inference module:**
- Batch routing: sequences with/without contact maps go to correct branch
- ONNX output matches TF output within 1e-4 on fixture proteins
- Quantized model output within 2% of original on CAFA5 benchmark subset
- Batch vs single-protein inference: identical outputs at all valid batch sizes
- Checkpoint read/write round-trip

**Interpretability module:**
- GradCAM scores sum to expected range
- Saliency scores are NaN for gap positions in aligned contact maps
- PGExplainer produces sparser highlights than GradCAM on 20 proteins with known active sites
- PyMOL/ChimeraX script generation produces valid syntax

**I/O module:**
- FASTA reader handles multi-line, gzipped, empty sequences
- Input validation rejects: binary data, sequences exceeding max length, non-IUPAC characters
- FASTA header sanitization: strips `../`, removes shell-injection characters [Source: security]
- TSV writer matches EggNOG-mapper column schema; GFF3 writer validated with gff3_validator

### 9.2 Integration Tests

- **End-to-end annotation**: 100-protein SwissProt subset with known GO annotations; verify correct GO terms appear with score > 0.5; < 5 min on CPU
- **Resumability test**: Interrupt pipeline mid-batch, restart; verify final output is identical to uninterrupted run [Source: maintainability]
- **Structure tier routing**: Fixture set with proteins known to hit each tier; verify routing and tier assignment are correct
- **Mixed batch**: Proteins with and without structural hits in same batch; verify no cross-contamination
- **FASTA injection tests**: Crafted headers containing `../`, shell metacharacters; verify sanitization [Source: security]
- **Cross-platform reproducibility**: Same input → same output on macOS M2, Linux x86 CPU, Linux x86 GPU

### 9.3 Biological Validation

**Primary benchmark: CAFA5 holdout set**
- 141K proteins with experimentally validated GO annotations (post-training cutoff)
- Metrics: Fmax (protein-centric F-measure), AUPR, Smin, weighted F1 by ontology (MF/BP/CC)
- Compare against: original DeepFRI, EggNOG-mapper v2, ProteInfer
- Required: Fmax ≥ 0.40 (MF), ≥ 0.30 (BP), ≥ 0.45 (CC) — matching published DeepFRI

**UHGP-specific validation:**
- 10K UHGP proteins with high-confidence EggNOG GO assignments (>3 supporting orthologs) as pseudo-ground-truth
- Target: ≥70% concordance for Tier A/B, ≥50% for Tier D
- Stratified performance by confidence tier — quantify where DeepFRI adds value over EggNOG

**Saliency precision validation:**
- Fraction of top-5 GradCAM residues overlapping UniProt annotated active sites (on 100 proteins with known active sites)
- Compare GradCAM vs PGExplainer sparsity: confirm PGExplainer is ≥3× more sparse
- This validates the multi-method interpretability claim [Source: critical-review]

**Calibration validation:** [Source: performance]
- Reliability diagrams: mean confidence vs actual fraction correct (binned by decile)
- Compute Expected Calibration Error (ECE) per tier
- Apply temperature scaling if ECE > 0.05 on validation set
- Target: well-calibrated Tier A/B predictions; Tier D may require stronger calibration

### 9.4 Performance Regression Tests

CI pipeline (weekly):
- Throughput benchmark on 1K-protein fixture; alert if drops >20% from baseline
- Fmax benchmark on CAFA5 holdout; alert if drops >0.02 vs previous release
- Memory profiling: verify peak RSS ≤ 16 GB for 1K proteins on CPU
- GPU memory: verify no OOM at default batch size on 8 GB VRAM

### 9.5 Security Tests [Source: security]

- FASTA header injection: verify headers with `../`, `;`, `|`, backticks are sanitized
- Path traversal: output paths containing `../` are rejected
- Oversized input: files > configured maximum are rejected with informative error
- Checksum verification: tampered model weight file is rejected at startup

---

## 10. Resource Requirements and Performance Targets

### 10.1 Minimal Configuration (Laptop, No GPU)

| Resource | Requirement |
|---|---|
| CPU | 4+ cores (x86-64 or ARM64, including Apple M-series) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 3 GB (lightweight preset: models + Swiss-Prot) to 60 GB (gut-microbiome preset) |
| GPU | Not required |
| Python | 3.11+ |

**Performance targets (laptop, lightweight preset, cluster-and-annotate enabled):**
- 200K proteins: ~4–6 hours wall-clock (cluster-and-annotate reduces to ~20K inferences)
- Throughput raw: ~200–500 proteins/hour (CNN), ~100–200/hour (GCN)
- Structure hit rate: ~45% (lightweight preset, PDB + Swiss-Prot only)
- Peak RAM: ~6 GB

**CLI warning:** If input has > 20K proteins and `--preset laptop` is active (or no GPU detected), print:

```
WARNING: 200K proteins without GPU will take ~20–30 hours in full mode.
  Consider: --cluster 0.9 (reduces inference to ~20K, ~4–6 hours)
         or: --sequence-only (5× faster, lower precision for structure-resolved proteins)
         or: use a workstation or HPC node
```

### 10.2 Standard Workstation (GPU)

| Resource | Requirement |
|---|---|
| CPU | 16+ cores |
| RAM | 32 GB |
| GPU | NVIDIA RTX 3080 or better, ≥ 8 GB VRAM |
| Disk | 60 GB (gut-microbiome preset) to 120 GB (ESMAtlas HQ added) |
| CUDA | 12.0+ |

**Performance targets (workstation, gut-microbiome preset):**
- 200K proteins end-to-end (with cluster-and-annotate): ~1–1.5 hours
- Structure hit rate: ~65% (UHGP-FoldComp + ESMAtlas HQ)
- Peak VRAM: ~8 GB at batch size 128 for L≤200

### 10.3 HPC Node

| Resource | Requirement |
|---|---|
| CPU | 32+ cores |
| RAM | 128 GB |
| GPU | NVIDIA A100 80 GB (or equivalent) |
| Disk | 1.5 TB NVMe scratch (databases on shared NFS acceptable) |
| CUDA | 12.0+ |

**Performance targets (HPC node):**
- 200K proteins: ~25–37 minutes (with GradCAM)
- Full UHGP-50 (4.7M proteins, 20 nodes): ~1–2 days

**HPC SLURM array job template:**

```bash
#!/bin/bash
#SBATCH --array=0-19     # 20 nodes × 10K proteins each
#SBATCH --cpus-per-task=32
#SBATCH --gres=gpu:a100:1
#SBATCH --mem=128G

deepfri-meta annotate \
    --input chunks/chunk_${SLURM_ARRAY_TASK_ID}.faa \
    --output results/chunk_${SLURM_ARRAY_TASK_ID}/ \
    --preset full \
    --threads 32 --gpu

# After all array jobs complete:
# deepfri-meta merge-chunks results/ --output final_annotations.tsv
```

### 10.4 Performance SLA for v1.0 Release

- 200K proteins in ≤ 6 hours on laptop (8 GB RAM, 4 cores, SSD, lightweight preset, cluster-and-annotate enabled)
- 200K proteins in ≤ 2 hours on single GPU workstation (16 GB RAM, V100)
- Fmax ≥ 0.40 (MF), ≥ 0.30 (BP), ≥ 0.45 (CC) on CAFA5 holdout
- Reproducibility: identical outputs with same random seed across runs

---

## 11. Security, Data Integrity, and Reproducibility

### 11.1 Threat Model [Source: security]

DeepFRI at metagenomics scale may process clinical microbiome samples that contain patient-identifiable information. Key threat surfaces:
- Malicious FASTA input files designed to exploit parsing (header injection, path traversal)
- Compromised upstream dependencies (poisoned PyPI packages, tampered model weights)
- Unauthorized access to clinical data on shared compute
- Modified model weights biasing GO term predictions in downstream clinical decision support

### 11.2 Input Validation and Sanitization

All input processing must:
- Enforce maximum sequence length (default: 5,000 aa; configurable)
- Enforce maximum file size (default: 500 MB; configurable)
- Validate all sequence characters are valid IUPAC amino acid codes
- Sanitize FASTA headers: strip or escape all non-alphanumeric characters (except `|`, `_`, `.`, `/`, ` `) before use in filenames, log messages, or database queries
- Validate output paths do not escape the specified output directory (`../` traversal)
- Never string-interpolate headers into SQL or shell commands; use parameterized queries

### 11.3 Model Weight Integrity

```bash
deepfri-meta setup --verify    # Checks SHA-256 hashes against signed manifest
```

- Publish SHA-256 checksums for all model files in a `MANIFEST.json` signed with project GPG key (public key in repository)
- `setup` command verifies checksums after download; hard failure (not warning) if mismatch
- For HPC shared installations: set model weight directories to read-only after verified installation
- Pin all dependency versions in `pyproject.toml` with exact version constraints
- Provide a Software Bill of Materials (SBOM) in SPDX format with each release
- Run `pip-audit` in CI to scan for known vulnerabilities

### 11.4 Clinical Data Confidentiality

- **Data never leaves the local compute environment**: all inference runs locally; no cloud API calls; no telemetry
- `--no-network` flag disables all outbound connections after initial database download
- Log files contain protein identifiers: if these map to patient samples, logs inherit the same data classification as input. Document this in the README.
- For shared HPC: set `umask 077` in submission scripts when processing sensitive data
- The tool does not implement authentication or access controls — enforce these at the OS/HPC level

### 11.5 Audit Logging

Every run writes a structured JSON audit record:

```json
{
  "run_id": "2026-03-18T14:23:00Z-abc123",
  "input_file_sha256": "d3b07384...",
  "model_versions": {"deepfri-mf-gcn": "v1.0.0", "checksum": "sha256:..."},
  "database_versions": {"uhgp-foldcomp": "v2024-01", "alphafold": "v4"},
  "parameters": {"threads": 8, "gpu": false, "min_tier": "C"},
  "n_proteins": 200000,
  "n_annotated": 198432,
  "runtime_seconds": 21600,
  "output_paths": ["results/annotations.tsv"]
}
```

The model version is also embedded in the output TSV header as a comment line, ensuring predictions are always traceable to the specific model and database used.

---

## 12. Risk Register

### 12.1 Technical Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| ONNX conversion fails for custom GCN layers (MultiGraphConv, GAT) | Medium | High | Pre-test conversion; tf2onnx with custom op handling; TF fallback for training only |
| INT8 quantization degrades GCN accuracy | Medium | Medium | Validate on CAFA5 benchmark; use FP16 as safer alternative if >2% F1 loss |
| Contact map transfer artifacts from gap-heavy alignments | High | Medium | Coverage filter (>70% query); `AlignmentResult` failure modes; tier downgrade |
| ESM-2 CNN upgrade requires retraining (not just embedding swap) | Medium | Medium | Treat as Phase 2 experimental feature; fallback to original LSTM CNN |
| FoldComp database random reads dominate on NFS | High | Medium | Local disk or high-speed scratch for databases; pre-sort queries by MMseqs2 hit |
| mDeepFRI installation issues on macOS | High | Medium | CI on macOS; conda fallback; binary wheel distribution |

### 12.2 Scientific Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| DeepFRI GCN no better than CNN for novel microbial proteins | Medium | High | Benchmark GCN vs CNN on UHGP test set; do not oversell structure benefit |
| GradCAM highlights are biologically misleading | High | Medium | Multi-method interpretability; mandatory disclaimers; PGExplainer validation |
| Novel protein predictions cannot be validated | High | Medium | Report separately; cluster consensus; wet-lab follow-up for 5–10 predictions |
| GO ontology version mismatch between training and output | Low | High | Bundle GO version as model metadata; warn on version mismatch |
| Biologists don't trust AI predictions without wet-lab validation | High | High | Calibrated confidence; concordance with EggNOG; transparent tier system |

### 12.3 The Strongest Counter-Argument [Source: critical-review]

**Should you build this at all?**

By 2026, several tools may surpass DeepFRI: DPFunc (domain-guided, Nature Comms 2024), ESM-2-based function predictors, ProteinBERT + structure adapters. mDeepFRI already solves the core scaling problem.

The honest case for building on DeepFRI:
1. Published, validated, widely cited (Nature Communications 2021) — reviewers accept results
2. Residue-level interpretability (unique among widely adopted tools)
3. mDeepFRI establishes a community ecosystem to extend

The honest case against: DeepFRI's LSTM features are outdated; the model was trained on PDB-deposited proteins; generalization to dark metagenome proteins is unvalidated.

**Recommendation:** Acknowledge this explicitly. Present the system as a validated, reproducible, interpretable pipeline for DeepFRI-based annotation — not as state-of-the-art in protein function prediction. Use the model registry architecture so the pipeline can adopt a better model when community consensus emerges.

---

## 13. Implementation Roadmap

### Phase 1: Foundation (Weeks 1–4)

**Goal:** Working end-to-end pipeline for 1K proteins on laptop and GPU workstation

- [ ] Fork/extend mDeepFRI; audit ONNX conversion accuracy vs TF baseline (assert < 1e-4 logit diff)
- [ ] Implement input validation and FASTA header sanitization
- [ ] Implement `ContactMap` dataclass and `StructureResult` interface with `schema_version`
- [ ] Implement `AlignmentResult` type with explicit failure modes; all failures logged, never silent
- [ ] Implement confidence tiering (A–E) based on structure source, identity, and coverage
- [ ] Implement coverage filter: >70% query length required for GCN routing [Source: critical-review]
- [ ] Implement length-bucketed batching with auto-detection of batch size from available RAM/VRAM
- [ ] Implement persistent model session (load once per process)
- [ ] Implement SQLite checkpoint/resume
- [ ] CLI skeleton: `annotate`, `setup`, and `check` commands
- [ ] Unit tests for all above modules (target: 80% line coverage)
- [ ] FASTA injection security tests
- [ ] Set up CI/CD: GitHub Actions, unit tests + 100-protein integration test on CPU
- [ ] **Benchmark:** ONNX vs TF on 1K proteins CPU and GPU; Fmax on CAFA5 holdout (regression baseline)

**Deliverable:** `deepfri-meta annotate` produces correct tiered TSV output for 1K proteins

### Phase 2: Structure Coverage and Scale (Weeks 5–8)

**Goal:** Tiered structure retrieval at 200K protein scale; throughput targets met

- [ ] `setup-db` command: download UHGP-FoldComp, AlphaFold Swiss-Prot, ESMAtlas HQ
- [ ] SHA-256 checksum verification for all downloaded artifacts (signed MANIFEST.json)
- [ ] FoldComp decompression + Cα contact map extraction (on-the-fly, no PDB storage)
- [ ] MMseqs2 integration for Tier 1 structure lookup
- [ ] ESMFold opt-in (Tier 3) with pLDDT gating
- [ ] Cluster-and-annotate pre-filter (`--cluster` flag)
- [ ] INT8 quantization; validate on CAFA5 benchmark; accept only if < 2% F1 loss
- [ ] LRU disk cache for contact maps (configurable size limit)
- [ ] Integration tests: structure tier routing, mixed batch, resumability
- [ ] **Benchmark:** Structure hit rate on 10K UHGP proteins; throughput on 200K UHGP proteins on standard hardware (laptop, workstation, HPC proxy)

**Deliverable:** Pipeline completes 200K UHGP proteins within performance SLA on workstation

### Phase 3: Interpretability and Calibration (Weeks 9–12)

**Goal:** Multi-method interpretability, calibrated scores, biological validation complete

- [ ] PGExplainer implementation for GCN predictions [Source: critical-review]
- [ ] Monte Carlo Dropout UQ for Tier D CNN predictions [Source: performance]
- [ ] GO term evidence linking to UniProt active sites and PROSITE patterns
- [ ] Comparative annotation context (EggNOG concordance)
- [ ] PyMOL/ChimeraX visualization export scripts
- [ ] Temperature scaling calibration on SwissProt holdout; reliability diagrams
- [ ] Interpretability validation: GradCAM vs PGExplainer sparsity comparison on 100 proteins with known active sites
- [ ] **Biological validation:** Fmax on CAFA5; EggNOG concordance on UHGP test set; stratified by confidence tier

**Deliverable:** Multi-method interpretability available; calibration validated; saliency precision benchmarked

### Phase 4: Packaging and Workflow Integration (Weeks 13–15)

**Goal:** Production-ready packaging and workflow integration

- [ ] PyPI package with CPU/GPU/ESM2/full extras
- [ ] Bioconda recipe
- [ ] Docker and Singularity images
- [ ] Snakemake module (drop-in rule) and Nextflow DSL2 module (nf-core compatible)
- [ ] `deepfri-meta merge` subcommand for EggNOG reconciliation
- [ ] SLURM array job templates for HPC
- [ ] TOML config file with 3-tier precedence
- [ ] SBOM in SPDX format
- [ ] User documentation (ReadTheDocs): installation, quickstart, result interpretation, confidence tiers, security notes, FAQ

**Deliverable:** `pip install deepfri-meta` works on macOS, Linux x86, Linux ARM; Snakemake module tested end-to-end

### Phase 5: Validation and Release (Weeks 16–20)

**Goal:** Validated performance claims for publication; public release

- [ ] Full 200K UHGP annotation run; report on novel proteins (what functions predicted for dark proteins?)
- [ ] Comparative benchmark: DeepFRI vs EggNOG-mapper on UHGP validation set — quantify the crossover where DeepFRI adds value [Source: critical-review]
- [ ] Select 5–10 high-confidence novel protein predictions for wet-lab validation follow-up [Source: critical-review]
- [ ] Community release: GitHub, preprint, documentation site
- [ ] External beta testing with 3 microbiome research groups

**Deliverable:** Preprint describing pipeline performance, UHGP annotation results, and novel protein candidates

---

## Appendix A: Architecture Decision Log

| Decision | Rationale | Cost if Reversed |
|---|---|---|
| Extend mDeepFRI, don't reinvent | Established community, ONNX done, pip-installable | Low: divergence is incremental |
| `ContactMap` dataclass (not raw numpy) | Carries metadata; enables future extensions [Source: maintainability] | High: changing call sites across modules |
| Coverage filter (>70%) alongside identity | Gap-heavy alignments produce inaccurate contact maps [Source: critical-review] | Low: adding filter is backward-compatible |
| Generator-based pipeline (no in-memory accumulation) | Constant memory; enables streaming; required for PPI [Source: maintainability] | High: refactoring all consumers |
| Persistent model session (load once) | Eliminates 10–30 s per-invocation TF reload overhead [Source: performance] | Low: refactoring session management |
| SQLite checkpoint file | Resumability; correctness on HPC [Source: performance/security] | Low: existing format is stable |
| `StructureResult.schema_version` field | Detect breaking interface changes between modules [Source: maintainability] | Low: version check at startup |
| Temperature-scaled calibrated scores | Raw sigmoid outputs are not calibrated probabilities [Source: performance] | Low: separate calibration step |
| Multi-method interpretability (GradCAM + PGExplainer) | GradCAM alone is biologically misleading [Source: critical-review] | Low: PGExplainer is additive |
| ONNX opset 17 | Highest opset for ONNX Runtime 1.17+; future custom ops | Low: re-export if needed |
| SHA-256 signed manifest for model weights | Prevent tampered weights biasing clinical predictions [Source: security] | Low: manifest is external file |
| `--no-network` flag | Clinical data must not leave local environment [Source: security] | Low: flag already present |

---

## Appendix B: Key References

- Gligorijević et al. (2021). Structure-based protein function prediction using graph convolutional networks. *Nature Communications*. doi:10.1038/s41467-021-23303-9
- Maranga et al. (2023). Comprehensive Functional Annotation of Metagenomes and Microbial Genomes Using a Deep Learning-Based Method. *mSystems*. doi:10.1128/msystems.01178-22
- Bioinf-MCB/Metagenomic-DeepFRI. https://github.com/bioinf-mcb/Metagenomic-DeepFRI
- Kim et al. (2023). Foldcomp: a library and format for compressing and indexing large protein structure sets. *Bioinformatics*. doi:10.1093/bioinformatics/btad153
- Lin et al. (2023). Evolutionary-scale prediction of atomic-level protein structure with a language model. *Science*. doi:10.1126/science.ade2574
- Steinegger & Söding (2017). MMseqs2 enables sensitive protein sequence searching for massive datasets. *Nature Biotechnology*. doi:10.1038/nbt.3988
- Almeida et al. (2021). A unified catalog of 204,938 reference genomes from the human gut microbiome. *Nature Biotechnology*. doi:10.1038/s41587-020-0603-3
- DeepFRI Demystified: Interpretability vs. Accuracy in AI Protein Function Prediction (2025). arXiv:2512.00642

---

## Phase 3 — Constitutional Review

**Principle 1: Every architecture decision must consider both laptop (no GPU) and HPC (multi-GPU) targets.**
✅ Section 10 provides explicit resource tables and performance targets for laptop (no GPU), workstation (GPU), and HPC node. Section 5.6 includes an explicit CLI warning when scale exceeds laptop capabilities. Section 4.3 provides hardware-specific batch size tables.

**Principle 2: Structure prediction alternatives must address the metagenomics scale constraint (200K+ proteins).**
✅ Section 3 addresses this via: cluster-and-annotate pre-filter (reduces 200K → ~20K), tiered FoldComp database lookup, sequence-only CNN fallback, and explicit opt-in gate for de novo ESMFold. The plan explicitly notes the 200K target is a pilot and designs for 2M scale.

**Principle 3: CLI design must be simple enough for biologists without ML expertise.**
✅ Section 5 provides a single-command minimal usage (`deepfri-meta annotate --input proteins.faa --output results/`), progressive disclosure with sensible defaults, informative error messages with suggested fixes, preset flags (laptop/gut-microbiome/hpc), and explicit warnings with actionable alternatives when resource limits are approached.

**Principle 4: Interpretability must provide biological explanations, not just scores.**
✅ Section 6 addresses this via: GO term evidence linking to UniProt active sites and PROSITE patterns, comparative annotation context (EggNOG concordance), PyMOL/ChimeraX structural visualization, the saliency-function overlap score, mandatory disclaimers about GradCAM limitations, and multi-method interpretability (GradCAM + PGExplainer + Monte Carlo Dropout). Every saliency output cross-references known biological features.

**Principle 5: Performance targets must be quantified (time, memory, throughput).**
✅ Section 4.7 provides a throughput table (wall-clock, by hardware and mode). Section 10 provides per-configuration performance targets including wall-clock time, proteins/hour, peak RAM, peak VRAM, and structure hit rates. Section 9.4 defines specific SLA thresholds for regression alerts (>20% throughput drop, >0.02 Fmax drop).

All five principles are satisfied. No revisions required.
