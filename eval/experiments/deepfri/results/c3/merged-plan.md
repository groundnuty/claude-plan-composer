# Merged Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

**Date:** 2026-03-18
**Target:** Annotate 200,000 proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog
**Baseline:** DeepFRI (Gligorijević et al., Nature Communications 2021) — GCN + LSTM language model using contact maps and protein sequences to predict GO terms
**Foundation:** Extend `bioinf-mcb/Metagenomic-DeepFRI` (mDeepFRI) rather than reimplementing from scratch [Source: critical-review]

---

## Phase 1 Analysis Summary

Four plans were evaluated across five weighted dimensions. **Maintainability** won architecture/extensibility (weight 3+1=4); **performance** won ML optimization (weight 2); **security** won usability and testing (weight 1+1=2). The merged plan draws modular architecture from maintainability, optimization specifics from performance, security and testing rigor from security, and candid scientific honesty from critical-review. All four plans converge on ONNX inference, MMseqs2+FoldComp structure retrieval, tiered CNN/GCN fallback, and Snakemake/Nextflow integration. The merged plan resolves the one genuine trade-off — extend mDeepFRI vs. build new — by adopting mDeepFRI as the upstream base and introducing the refactored layered architecture on top of it.

---

## 1. Executive Summary

DeepFRI's original design targets single proteins or small batches. Scaling to 200K+ metagenomics proteins requires solving five interlinked engineering problems and one scientific one:

1. **Structure availability at scale** — most novel UHGP proteins have no experimental structure; database coverage is uneven
2. **Inference throughput** — TensorFlow eager execution processes one protein at a time; batch GPU inference is needed
3. **Usability** — biologists need a single install command, not a multi-step research pipeline
4. **Interpretability** — opaque confidence scores are insufficient; residue-level explanations with biological context are required
5. **Workflow integration** — results must be consumable by EggNOG-mapper, Snakemake, Nextflow, and standard bioinformatics tools
6. **Scientific trust** — adoption is gated by biological credibility, not CLI design [Source: critical-review]

The recommended approach is a **layered, modular pipeline** — `deepfri-meta` — built on mDeepFRI with a refactored four-layer architecture, ONNX-accelerated batch inference, tiered confidence stratification (tiers A–E), multi-method interpretability, and full workflow integration. The design is hardware-adaptive: it degrades gracefully from a GPU HPC cluster to a laptop, with explicit communication of throughput limits at each tier.

> **Critical honest note:** A laptop running 200K proteins in CNN-only mode at ~500 proteins/hour requires approximately 400 hours of compute. For laptop-scale work, the "quick mode" (MF-only, representative clustering, CNN-only) reduces the effective inference load ~10–20× to a manageable overnight run. Full 200K annotation realistically requires a GPU workstation (overnight) or HPC cluster (under an hour). [Source: critical-review]

---

## 2. Architecture Overview

### 2.1 Relationship to Metagenomic-DeepFRI

mDeepFRI (pip: `mdeepfri`, v1.1.10) already provides ONNX conversion, FoldComp integration, MMseqs2 search, PyOpal alignment, and CNN fallback. The plan **extends** mDeepFRI rather than forking:

- **Adopt as-is:** ONNX model conversion, FoldComp integration, MMseqs2 search, PyOpal alignment, pip packaging
- **Refactor:** monolithic scripts → layered module architecture with typed interface contracts
- **Add:** INT8 quantization, model persistence, multi-method interpretability, confidence tiers, workflow wrappers, security hardening, calibrated output probabilities

### 2.2 Four-Layer Architecture

Dependencies flow strictly downward. No layer may import from a layer above it. This makes each layer independently testable and replaceable.

```
┌─────────────────────────────────────────────────────────────────┐
│  Layer 4 – Integration Layer                                    │
│  (CLI, Snakemake/Nextflow/CWL modules, EggNOG merge adapter)   │
├─────────────────────────────────────────────────────────────────┤
│  Layer 3 – Application Layer                                    │
│  (Orchestrator, batch scheduler, checkpoint manager,            │
│   result aggregator)                                            │
├─────────────────────────────────────────────────────────────────┤
│  Layer 2 – Domain Layer                                         │
│  (Structure resolver, inference engine, GradCAM + PGExplainer,  │
│   confidence calibrator)                                        │
├─────────────────────────────────────────────────────────────────┤
│  Layer 1 – Infrastructure Layer                                 │
│  (FoldComp DB clients, MMseqs2 subprocess, ONNX Runtime,        │
│   filesystem / S3)                                              │
└─────────────────────────────────────────────────────────────────┘
```

### 2.3 Core Module Map

| Module | Responsibility | Key Boundary |
|---|---|---|
| `deepfri_meta.structure` | Protein sequence → `ContactMap` or `None` | Does not know about GO terms |
| `deepfri_meta.inference` | `ContactMap | None` + sequence → GO logits | Does not know where structures came from |
| `deepfri_meta.explain` | GO logits → per-residue saliency (multi-method) | Does not modify model state |
| `deepfri_meta.calibration` | Raw logits → calibrated probabilities | Stateless transform |
| `deepfri_meta.io` | FASTA reading, TSV/JSON/GFF3/HTML writing | No business logic |
| `deepfri_meta.pipeline` | Orchestrates all above; checkpoint/resume | No direct file I/O below Layer 2 |
| `deepfri_meta.cli` | Entry points (`annotate`, `setup-db`, `check`, `explain`) | Thin wrappers only — no logic |
| `deepfri_meta.validation` | Benchmark, calibration, regression routines | Test-only dependency |

### 2.4 Key Interface Contract: `StructureResult`

The most important seam in the system. The `structure` and `inference` modules are connected **only** through this typed dataclass. [Source: maintainability]

```python
@dataclass
class ContactMap:
    matrix: np.ndarray           # shape (L, L), dtype float32
    sequence: str
    threshold_angstroms: float   # typically 8.0–10.0
    source: str                  # 'pdb' | 'alphafold' | 'esmfold' | 'esmatlas'
    schema_version: int = 1      # bump when interface changes

@dataclass
class AlignmentResult:
    status: AlignmentStatus      # OK | GAP_HEAVY | FORMAT_ERROR | IDENTITY_TOO_LOW
    contact_map: ContactMap | None
    template_id: str
    sequence_identity: float
    query_coverage: float

class AlignmentStatus(Enum):
    OK = "ok"
    GAP_HEAVY = "gap_heavy"              # >30% gaps in alignment
    FORMAT_ERROR = "format_error"        # PDB parsing failure
    IDENTITY_TOO_LOW = "identity_too_low"

@dataclass
class StructureResult:
    sequence: str
    alignment: AlignmentResult | None    # None = sequence-only fallback
    confidence_tier: ConfidenceTier
    schema_version: int = 1
```

Violating this contract — e.g., passing raw PDB file paths into the inference module — couples the two halves of the pipeline and makes independent testing, replacement, and parallelization impossible.

### 2.5 Confidence Tiers (A–E)

Every prediction carries a `confidence_tier` based on evidence quality. [Source: critical-review]

| Tier | Condition | Trust | Model Branch |
|---|---|---|---|
| A | Experimental PDB structure, identity ≥ 95% | High | GCN |
| B | AlphaFold/ESMAtlas hit, identity 50–95%, coverage ≥ 70% | Medium | GCN |
| C | AlphaFold/ESMAtlas hit, identity 30–50% OR coverage 50–70% | Low | GCN (flagged) |
| D | No structural homolog; sequence-only prediction | Very Low | CNN |
| E | Novel protein; de-novo ESMFold structure (opt-in only) | Experimental | GCN (de-novo) |

Tier is mandatory in every output row. Downstream analyses should filter by tier; this is non-negotiable for biological usability.

### 2.6 End-to-End Data Flow

```
Input FASTA (200K proteins)
         │
         ▼
[1] Input Validation & Clustering
     ├── FASTA header sanitisation (strip non-alphanumeric; prevent injection)
     ├── Sequence length and character validation (IUPAC amino acids only)
     └── Optional MMseqs2 Linclust at 90% ID (10× effective load reduction)
         │
         ▼
[2] Structure Resolver (tiered, see §3)
     ├── Tier A/B: PDB/AlphaFold/ESMAtlas via MMseqs2 + FoldComp
     ├── Tier C: Lower-identity hits with coverage filter
     ├── Tier D: Sequence-only fallback
     └── Tier E: On-demand ESMFold (--fold-novel flag, GPU required)
         │
         ▼
[3] Batch Inference Engine (ONNX Runtime, §4)
     ├── GCN branch (tiers A–C, E): contact map + LSTM embeddings
     └── CNN branch (tier D): sequence embeddings only
         │
         ▼
[4] Confidence Calibration
     └── Temperature scaling (trained on SwissProt holdout)
         │
         ▼
[5] Interpretability Layer (§6)
     ├── GradCAM residue saliency (fast, all predictions)
     ├── PGExplainer subgraph attribution (tiers A/B, top-5 GO terms)
     └── Active site / domain overlap annotation
         │
         ▼
[6] Output & Integration (§5, §7)
     ├── TSV (EggNOG-mapper compatible)
     ├── JSON (full scores + saliency)
     ├── GFF3 (genome browser)
     └── HTML report (interactive, with structure viewer)
```

---

## 3. Structure Strategy: Handling Proteins Without Known 3D Structures

### 3.1 The Core Problem

The GCN branch of DeepFRI requires a contact map. At metagenomics scale, many UHGP proteins are novel microbial sequences with no experimental or predicted structure available. However, de-novo structure computation for all 200K proteins is NOT prohibitively expensive: ESMFold processes ~1 protein/second on one A100, making 200K proteins feasible in ~2.3 GPU-days. The real constraint is that 60–70% of UHGP proteins already have structural homologs in AlphaFold DB or ESM Atlas, making de-novo prediction unnecessary for the majority. [Source: critical-review]

The pipeline therefore uses **homology transfer as the primary strategy** and reserves de-novo prediction for the tail of genuinely novel proteins.

### 3.2 `StructureProvider` Protocol

The resolution chain is a pluggable ordered list of `StructureProvider` objects. [Source: maintainability]

```python
class StructureProvider(Protocol):
    def search(self, sequence: str) -> AlignmentResult | None:
        """Return AlignmentResult if a hit is found above thresholds, else None."""
        ...
```

Adding a new provider (e.g., MGnify structures, RoseTTAFold DB) requires implementing this protocol and registering it — no changes to the resolver logic.

### 3.3 Tiered Resolution Chain

**Priority 1 — Experimental PDB (Tier A)**
- MMseqs2 search against PDB SEQRES sequences
- Threshold: ≥ 70% identity, ≥ 80% coverage
- Contact map from PDB `ATOM` coordinates; highest confidence
- Provenance: `source=pdb, pdb_id=XXXX, identity=0.92`

**Priority 2 — AlphaFold Database (Tier B)**
- MMseqs2 search against AlphaFold UniProt v4 (FoldComp, ~1.1 TB TrEMBL or ~2.9 GB Swiss-Prot)
- Threshold: ≥ 50% identity AND ≥ 70% query coverage
- Contact map decompressed from FoldComp on-the-fly; discarded after contact map extraction
- Provenance: `source=alphafold, uniprot_id=XXXX, identity=0.67`

**Priority 3 — ESM Metagenomic Atlas (Tier B/C)**
- MMseqs2 search against ESMAtlas HQ (617M+ metagenomic sequences, 114 GB)
- Threshold: ≥ 50% identity, ≥ 70% coverage → Tier B; 30–50% identity OR coverage 50–70% → Tier C
- Particularly relevant for novel gut microbiome proteins: many UHGP sequences have Atlas hits
- Provenance: `source=esmatlas, identity=0.44`

**Priority 4 — Sequence-Only CNN Fallback (Tier D)**
- No structural match found above any threshold
- Route to CNN branch; no contact map
- **Upgrade for CNN accuracy:** replace original LSTM encoder with ESM-2 embeddings (`esm2_t33_650M_UR50D`) for Tier D proteins. ESM-2 captures evolutionary context without alignment and improves accuracy on novel sequences. [Source: performance]
- ~30–40% of UHGP proteins expected here

**Priority 5 — On-demand ESMFold (Tier E, opt-in)**
- Enabled only with `--fold-novel` flag AND GPU VRAM ≥ 16 GB
- For proteins with no database hit at any threshold
- ESMFold pLDDT < 70 globally → downgrade to CNN (Tier D)
- Cap at 1,000 residues; split/truncate longer proteins at predicted domain boundaries
- Store generated structures in FoldComp format for reuse

### 3.4 Alignment Transfer Validity

When structure is transferred from a homolog, the contact map is re-indexed to match the query sequence via PyOpal (Smith-Waterman local alignment). This step has known failure modes.

**Critical quality filter:** If the alignment contains > 30% gaps relative to query length, the transferred contact map may be highly inaccurate even at 50% identity. **Additionally require coverage ≥ 70%** beyond identity threshold. [Source: maintainability]

All alignment failures are logged to a structured error log using the `AlignmentStatus` enum — never silently skipped. Alignment failures fall through to the next tier gracefully; they do not crash the pipeline.

### 3.5 Cluster-and-Annotate Workflow (Recommended for Large Runs)

MMseqs2 Linclust at 90% identity completes in minutes and reduces the effective inference problem ~10×. [Source: security]

1. Cluster 200K input proteins at 90% ID with `mmseqs linclust`
2. Run DeepFRI inference on ~20K cluster representatives
3. Propagate GO terms to cluster members
4. Flag propagated annotations with evidence code `PROPAGATED` and representative identity
5. Analogous to IEA (Inferred from Electronic Annotation) in GO evidence hierarchy

### 3.6 Storage Strategy

- **Do not store intermediate raw PDB/mmCIF files** — extract contact maps on-the-fly from FoldComp and discard
- Contact maps (sparse, threshold 8–10 Å Cβ distance): ~10–50 KB each vs. ~1 MB for PDB [Source: security]
- Pre-built UHGP-focused FoldComp database (~50–100 GB) distributed as versioned artifact
- Lightweight database (Swiss-Prot + PDB-seqres, ~5 GB) for laptop users
- LRU disk cache with configurable size limit (default: 10 GB) evicts least-recently-used contact maps

### 3.7 GO Ontology Version Coupling

The model was trained on a specific GO release. Bundle the GO version used during training as model metadata (in `model_manifest.json`). Warn if the user's local GO OBO file is a different version — term IDs may have changed between releases. [Source: maintainability]

---

## 4. Inference Optimization

### 4.1 ONNX Conversion

Export all eight DeepFRI models (MF/BP/CC/EC × GCN/CNN) to ONNX opset 17 (maximum opset supported by ONNX Runtime 1.17+):

```python
import tf2onnx
tf2onnx.convert.from_saved_model(gcn_model_dir, opset=17, output_path="deepfri_mf_gcn.onnx")
```

**Validate ONNX parity** against TF baseline on 100 benchmark proteins; assert maximum absolute difference < 1×10⁻⁴ in logits. Store the ONNX opset version in model metadata. [Source: maintainability]

**Runtime configuration by hardware:**

| Hardware | ONNX Provider | Additional Optimization |
|---|---|---|
| Laptop (no GPU) | CPUExecutionProvider + OpenMP | Dynamic INT8 quantization (see §4.2) |
| Workstation (CUDA) | CUDAExecutionProvider | ONNX IOBinding (no host-device copies) [Source: performance] |
| HPC (A100/H100) | CUDAExecutionProvider + TensorRT | ONNX IOBinding; model warm-up pass |

**No TensorFlow dependency** at inference time — only `onnxruntime`. This removes a major installation pain point.

### 4.2 INT8 Dynamic Quantization (CPU Optimization)

Apply dynamic INT8 quantization for CPU deployments; provides ~2× additional CPU speedup with < 2% accuracy loss: [Source: performance]

```python
from onnxruntime.quantization import quantize_dynamic, QuantType
quantize_dynamic("deepfri_mf_gcn.onnx", "deepfri_mf_gcn_int8.onnx", weight_type=QuantType.QInt8)
```

**Validation required:** GCN custom layers (`MultiGraphConv`, `GraphConv`) must be verified to quantize correctly; custom ops may require manual quantization handling. Run Fmax comparison between FP32 and INT8 on CAFA5 benchmark; reject if drop exceeds 2%.

### 4.3 Model Persistence and Warm-Up

**Current bottleneck:** Vanilla DeepFRI reloads TF model from disk per invocation (~10–30 s per load × 4 GO categories). At 200K proteins in sequential chunks, this adds 1–2 hours of pure loading overhead. [Source: critical-review — code analysis]

**Solution:** Load all ONNX sessions once at startup, then process batches from a queue:

```
Main Process
 ├── Preprocessing workers (CPU pool)
 │    ├── MMseqs2 search (shared DB)
 │    ├── FoldComp decompression + contact map extraction
 │    └── Sequence encoding (ESM-2 / LSTM embeddings)
 └── Inference worker (ONNX session, loaded once)
      ├── GCN batch inference (GPU/CPU)
      └── CNN batch inference (GPU/CPU)
```

**CUDA JIT warm-up:** Execute one dummy forward pass on a small synthetic protein during initialization to trigger CUDA JIT compilation before real processing begins. [Source: performance] First real batch processes at full speed.

**ONNX IOBinding:** Use `onnxruntime.IOBinding` to bind GPU tensors directly, eliminating host-device memory copies in the inference loop. [Source: performance]

### 4.4 Length-Bucketed Batching

Proteins have variable-length contact maps. Naïve full-batch padding wastes memory quadratically (contact map is L×L). Bucket batching minimizes padding waste:

```
Bucket 0:  length ≤ 200   → batch_size 256 (CPU) / 128 (GPU 8 GB) / 512 (A100)
Bucket 1:  201–500        → batch_size 64  (CPU) / 32  (GPU 8 GB) / 128 (A100)
Bucket 2:  501–1000       → batch_size 16  (CPU) / 8   (GPU 8 GB) / 32  (A100)
Bucket 3:  > 1000         → batch_size 4   (CPU) / 2   (GPU 8 GB) / 8   (A100)
```

**Memory model (GCN):** Peak batch memory ≈ `batch_size × (L² + L×512) × 4 bytes`. At batch 32, L=500: 32 × (250K + 256K) × 4 ≈ 65 MB — manageable on GPU. At L > 2000 aa: automatic windowed processing with stride 256, predictions aggregated by voting.

**Separate GCN and CNN batches:** Proteins with and without contact maps go through different model branches and cannot be batched together. The router separates them before batching.

**Streaming output:** Write results per completed batch; never accumulate all 200K results in memory. Use a generator-based pipeline throughout so writers consume iterators, not lists. [Source: maintainability]

### 4.5 FoldComp I/O Optimization

FoldComp decompression is the primary I/O bottleneck: at 0.006 s/structure serially, 130K structures = ~780 s (~13 min). [Source: performance]

Mitigations:
- Decompress structures in parallel with `multiprocessing.Pool(N_CPU)` overlapping with MMseqs2 search
- On SSDs: random reads of 7.7 KB FoldComp blocks are fast
- On HPC with NFS: always use local NVMe scratch space for the FoldComp database; do not run against a network-mounted database
- Pre-sort queries by MMseqs2 hit accession for sequential reads from FoldComp index

### 4.6 Checkpoint and Resume

Processing 200K proteins will be interrupted. A non-resumable pipeline is unusable in production.

```python
# checkpoint.json — written atomically per batch
{
  "completed_batches": ["batch_000.tsv", "batch_001.tsv"],
  "processed_protein_ids": ["UHGP_001", "UHGP_002", ...],
  "run_id": "20260318-185911",
  "schema_version": 1
}
```

On restart: read checkpoint, skip completed protein IDs, resume from last completed batch. Final aggregation merges per-batch TSV files into the single output.

### 4.7 Performance Targets

| Configuration | Hardware | GCN throughput | CNN throughput | 200K proteins (no Grad-CAM) |
|---|---|---|---|---|
| Quick mode (laptop) | CPU only, 8 cores, INT8 | N/A (structure skipped) | ~1,000 proteins/hr | ~8 hrs (20K effective after clustering) |
| Standard (laptop) | CPU only, 8 cores, INT8 | ~200 proteins/hr | ~500 proteins/hr | **~400 hrs — NOT RECOMMENDED** [Source: critical-review] |
| Workstation | 16-core + RTX 3080 (8 GB VRAM) | ~2,500 proteins/hr | ~5,000 proteins/hr | ~10 hrs |
| HPC node | 64-core + A100 (80 GB VRAM) | ~25,000 proteins/hr | ~50,000 proteins/hr | ~1.5 hrs |
| HPC × 20 array jobs | 20 × A100 | — | — | ~5–10 min wall-clock |

> **Laptop reality check:** Full 200K annotation on a laptop without GPU requires ~400 CPU-hours. Use `--quick-mode` (MF-only, CNN-only, clustering at 90% ID) to reduce to ~8 hours on a laptop. For full annotation, use a workstation or HPC. [Source: critical-review]

---

## 5. CLI and Packaging Design

### 5.1 Installation

```bash
pip install deepfri-meta          # CPU only (laptop)
pip install deepfri-meta[gpu]     # CUDA GPU support
pip install deepfri-meta[full]    # GPU + ESMFold de-novo prediction

# Bioconda (for conda users, common in bioinformatics)
conda install -c bioconda deepfri-meta

# Singularity (HPC)
singularity pull deepfri-meta.sif docker://quay.io/biocontainers/deepfri-meta:latest
```

**No TensorFlow dependency in any install path** — inference-only deployment uses only ONNX Runtime.

### 5.2 First-Run Setup

```bash
deepfri-meta setup               # Downloads models (~4 GB) + Swiss-Prot DB (~3 GB)
deepfri-meta setup --preset gut  # Also downloads ESMAtlas HQ gut subset (~15 GB)
deepfri-meta setup --preset full # Full AlphaFold TrEMBL + ESMAtlas (~1.1 TB)
deepfri-meta check               # Validates installation, detects GPU, reports hardware tier
```

Model weights are versioned with SHA-256 checksums in a signed `model_manifest.json` (signed with the project GPG key, public key in the repository). Setup verifies checksums after download and refuses to proceed if they do not match. [Source: security]

### 5.3 Core CLI

```bash
# Minimal (biologist, laptop, quick mode)
deepfri-meta annotate -i proteins.faa -o results/ --quick-mode

# Standard (workstation)
deepfri-meta annotate -i proteins.faa -o results/ \
  --db esmatlas-gut \
  --ontology mf bp cc ec \
  --gpu \
  --saliency \
  --min-score 0.3

# HPC (overnight batch)
deepfri-meta annotate -i uhgp.faa -o results/ \
  --db full \
  --ontology mf bp cc ec \
  --gpu \
  --threads 32 \
  --cluster 0.9 \
  --saliency \
  --min-tier C

# Air-gapped / clinical environment (no network after setup)
deepfri-meta annotate -i clinical_sample.faa -o results/ --no-network

# Interactive explanation for one protein
deepfri-meta explain --protein-id UHGP_00142 --run-dir results/
```

### 5.4 CLI Design Principles

- **Progressive disclosure:** Sensible defaults for everything; `--help-full` exposes advanced options
- **`--quick-mode`:** Automatically applies `--cluster 0.9 --ontology mf --db swissprot --no-structure-search`; warns if input > 20K proteins (laptop practical limit). Outputs clearly marked `QUICK_MODE=true` in TSV header. [Source: critical-review]
- **Clear progress reporting:** `tqdm` progress bars with ETA; alert if silent > 30 seconds; full log to `results/run.log`
- **Informative errors:** Every error message includes a suggested fix, not a Python traceback:
  ```
  ERROR: MMseqs2 index not found at ./deepfri_db/alphafold.idx
  Hint: Run 'deepfri-meta setup-db --databases alphafold-swissprot --outdir ./deepfri_db'
        or use '--no-structure-search' to run sequence-only predictions
  ```
- **Dry-run mode:** `--dry-run` validates inputs and database presence, estimates runtime, and prints resource requirements without running inference
- **Resource auto-detection:** At startup, detect available CPU cores, GPU VRAM, and RAM; select batch sizes and thread counts accordingly; print detected configuration
- **`--no-network` flag:** Disables all outbound connections after initial setup; required for clinical/air-gapped environments [Source: security]
- **`--audit-log` flag:** Writes a structured JSON audit record for regulatory compliance (see §11)

### 5.5 Configuration File

Three-tier precedence: CLI flags > environment variables (`DEEPFRI_*`) > `deepfri_meta.toml` project file > `~/.deepfri_meta.toml` user file > built-in defaults.

```toml
[databases]
db_dir = "/data/deepfri_db"
structure_dbs = ["pdb", "alphafold-swissprot", "esmatlas-gut"]

[inference]
batch_size = "auto"   # or integer
threads = "auto"
gpu = true
int8_quantization = false  # enable for CPU-only workloads

[output]
format = ["tsv", "json"]
include_saliency = true
min_tier = "C"
min_score = 0.3
```

### 5.6 Output Files

```
results/
├── annotations.tsv          # Main output (EggNOG-mapper compatible)
├── annotations.json         # Full output with saliency and calibrated scores
├── report.html              # Interactive browser report with structure viewer
├── annotations.gff3         # Genome browser format
├── clusters.tsv             # Cluster membership (if --cluster used)
├── structure_lookup.tsv     # Per-protein tier assignment and hit provenance
├── saliency/                # Per-protein residue saliency (if --saliency)
│   └── {protein_id}_{ontology}.json
├── run_metadata.json        # Parameters, database versions, model versions, timestamps
└── run.log                  # Full human-readable log
```

**`annotations.tsv` columns (EggNOG-mapper compatible where overlapping):**

| Column | Description |
|---|---|
| `query` | Protein identifier |
| `go_term` | GO accession (GO:XXXXXXX) |
| `go_name` | GO term name |
| `ontology` | mf / bp / cc |
| `score_raw` | Raw sigmoid output (0–1) |
| `score_calibrated` | Temperature-scaled probability (0–1) |
| `confidence_tier` | A / B / C / D / E |
| `model_branch` | GCN or CNN |
| `evidence_code` | DIRECT / PROPAGATED / CLUSTER |
| `structure_source` | Database hit accession or NONE |
| `structure_identity` | Sequence identity to structure source |
| `top_saliency_residues` | Comma-separated residue positions (top-5 GradCAM) |
| `saliency_active_site_overlap` | Fraction of top residues overlapping known active sites |
| `saliency_file` | Path to full saliency JSON (if computed) |

---

## 6. Interpretability: Making GCN Predictions Biologically Meaningful

### 6.1 The GradCAM Limitation Problem

**Critical finding from recent research (arXiv:2512.00642, 2025):** GradCAM is 3–17× less sparse than competing methods. DeepFRI's GradCAM prioritizes conserved structural motifs over true functional residues in over 50% of examined proteins. Adversarial tests show predictions survive complete replacement of the "important" residues — the highlighted residues may not be causally important. [Source: critical-review]

**Consequence:** GradCAM maps presented without caveats mislead biologists into thinking they understand why a prediction was made. The pipeline must use GradCAM as a fast first-pass tool, supplement it with more precise methods, and communicate its limitations explicitly.

### 6.2 Multi-Method Interpretability Stack

**Method 1: GradCAM (default, fast)**
- Gradient-weighted Class Activation Maps from the last GCN layer
- Computed for all predictions above confidence threshold
- Labeled in output: "GradCAM (broad attribution — see PGExplainer for higher precision)"

**Method 2: PGExplainer (Tier A/B, top-5 GO terms per protein)**
- Identifies specific edges (residue contacts) most responsible for the prediction
- More computationally expensive (~5× GradCAM cost) but more biologically precise
- Run on-demand by default; auto-enabled for Tier A/B predictions with `--saliency`

**Method 3: Ablation-Based Validation (on-request)**
- Mask top-10 GradCAM-scored residues; re-run prediction
- If prediction score drops < 10%: flag as "structurally driven, not functionally specific"
- Available via `deepfri-meta explain --ablation --protein-id XXXX`
- Computationally expensive; not default

**Method 4: Monte Carlo Dropout Uncertainty (Tier D only)**
- For CNN-only (Tier D) predictions lacking structural validation: run 10 forward passes with dropout active [Source: performance]
- Report mean ± standard deviation per GO term
- Flag high-variance predictions as unreliable even if mean confidence is high
- Computationally cheap: 10× CNN inference cost

**Method 5: Active Site and Domain Cross-Referencing**
- For every protein with a structural hit (Tiers A–C, E), query UniProt active site annotations for the homologous template
- Compute overlap between GradCAM and PGExplainer highlighted residues and known active sites, binding sites, and conserved domain positions from InterPro
- Report: "4/6 predicted key residues overlap with InterPro active site annotation" [Source: security]
- Run PROSITE/InterPro mini-scan on salient residue windows for known motif patterns

### 6.3 Confidence Calibration

DeepFRI raw scores are not well-calibrated probabilities. Apply temperature scaling (trained on SwissProt holdout with experimental GO annotations) to produce calibrated confidence values. Report both raw and calibrated scores.

| Calibrated Score | Recommendation |
|---|---|
| ≥ 0.5 | High confidence — use for downstream analysis |
| 0.3–0.5 | Moderate — verify with orthogonal evidence |
| < 0.3 | Low — treat as hypothesis only |

### 6.4 Biological Context in Output

For every predicted GO term include:
- GO term definition (from bundled GO OBO file, version-matched to training data)
- Parent GO terms in the hierarchy (one level up)
- Link to QuickGO for manual review
- For EC predictions: KEGG reaction link

### 6.5 Structure Visualization Export

When `--saliency` is enabled and a structure was used (Tiers A–C, E), generate:
- A PyMOL `.pml` script coloring residues by GradCAM saliency on the 3D structure
- A ChimeraX `.cxc` equivalent
- An interactive HTML protein viewer (Mol* embedded) in `report.html`

### 6.6 Explicit Limitation Communication

The CLI output, report.html, and documentation must state:
- GradCAM highlights structurally important regions, which may not always be functionally critical. Use PGExplainer for targeted functional residue identification.
- Sequence-only (CNN, Tier D) predictions lack structural validation; uncertainty estimates are provided via Monte Carlo Dropout.
- Propagated cluster annotations inherit uncertainty from the representative protein.
- Predictions for novel proteins with < 30% sequence identity to any database entry are speculative hypotheses.
- This tool is for research purposes; it is not validated for clinical diagnostic use.

---

## 7. Workflow Integration

### 7.1 Output Format Compatibility

| Tool | Integration |
|---|---|
| EggNOG-mapper v2 | Compatible TSV columns; `deepfri-meta merge --eggnog` subcommand for reconciliation |
| HUMAnN3 | Gene family table format; `--humann-compat` flag |
| Prokka | Reads `.faa` directly; GFF3 output importable via `prokka --proteins` |
| DRAM | TSV compatible with DRAM annotation conventions |
| Anvi'o | `anvi-import-functions` compatible TSV |

**EggNOG merge subcommand:**

```bash
deepfri-meta merge \
  --eggnog results/eggnog_annotations.tsv \
  --deepfri results/deepfri_annotations.tsv \
  --output results/merged_annotations.tsv \
  --strategy union   # or 'deepfri_only', 'eggnog_priority', 'consensus'
```

Merge report flags: proteins annotated by DeepFRI only (novel predictions), proteins where annotations disagree (review needed), proteins annotated by both (high confidence). [Source: performance]

### 7.2 Snakemake Module

```python
# deepfri_meta.smk — drop-in Snakemake module
module deepfri_meta:
    snakefile: "https://github.com/org/deepfri-meta/rules/deepfri_meta.smk"
    config: config

rule deepfri_annotate:
    input:
        fasta = "{sample}/proteins.faa"
    output:
        tsv   = "{sample}/deepfri_annotations.tsv",
        json  = "{sample}/deepfri_annotations.json"
    params:
        db      = config["deepfri_db"],
        ontology = config.get("deepfri_ontology", "mf,bp,cc"),
        tier    = config.get("deepfri_min_tier", "C")
    threads: config.get("deepfri_threads", 8)
    conda: "envs/deepfri_meta.yaml"
    shell:
        "deepfri-meta annotate --input {input.fasta} "
        "--output {wildcards.sample}/ "
        "--threads {threads} --ontology {params.ontology} "
        "--min-tier {params.tier}"
```

### 7.3 Nextflow DSL2 Module (nf-core Compatible)

```groovy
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
    tuple val(meta), path("*.tsv"),  emit: annotations
    tuple val(meta), path("*.json"), emit: full_results
    path "versions.yml",             emit: versions

    script:
    """
    deepfri-meta annotate \\
        --input $fasta \\
        --db-dir $db_dir \\
        --output ./ \\
        --threads $task.cpus \\
        ${task.accelerator ? '--gpu' : ''}
    """
}
```

### 7.4 CWL Tool Description (Galaxy/Cloud Platforms)

```yaml
class: CommandLineTool
id: deepfri_annotate
baseCommand: deepfri-meta
arguments: [annotate]
inputs:
  fasta: {type: File, inputBinding: {prefix: --input}}
  db_dir: {type: Directory, inputBinding: {prefix: --db-dir}}
  ontology: {type: string, inputBinding: {prefix: --ontology}, default: "mf,bp,cc"}
outputs:
  annotations_tsv: {type: File, outputBinding: {glob: "*.tsv"}}
  full_json: {type: File, outputBinding: {glob: "*.json"}}
```

### 7.5 HPC SLURM Array Job Template

```bash
#!/bin/bash
#SBATCH --array=0-19
#SBATCH --cpus-per-task=32
#SBATCH --gres=gpu:1
#SBATCH --mem=128G

deepfri-meta annotate \
    --input chunks/chunk_${SLURM_ARRAY_TASK_ID}.faa \
    --db-dir $SCRATCH/deepfri_db \
    --output results/chunk_${SLURM_ARRAY_TASK_ID}/ \
    --threads 32 --gpu

# After all array jobs complete:
deepfri-meta merge-chunks results/ --output final_annotations.tsv
```

Proteins are processed independently across nodes — embarrassingly parallel; no inter-node communication.

---

## 8. Modularity and Future Extensibility

### 8.1 `StructureProvider` and `OutputWriter` Protocols

Adding new structure databases or output formats requires only implementing the relevant protocol and registering it — no changes to pipeline logic. [Source: maintainability]

```python
class StructureProvider(Protocol):
    def search(self, sequence: str) -> AlignmentResult | None: ...

class ModelBackend(Protocol):
    def predict(
        self,
        sequences: list[str],
        contact_maps: list[ContactMap | None]
    ) -> list[np.ndarray]: ...  # logits: [n_proteins × n_go_terms]

class OutputWriter(Protocol):
    def write(self, predictions: Iterator[PredictionResult], path: Path) -> None: ...
```

### 8.2 Model Registry

Abstract model loading behind a versioned registry to enable future model swaps without changing the user interface. [Source: critical-review]

```python
MODEL_REGISTRY = {
    "deepfri-v1.1": {
        "url": "https://...",
        "checksum": "sha256:...",
        "go_ontology_version": "2021-01-01",
        "onnx_opset": 17,
        "framework": "onnx"
    },
    # Future: ESM-2-based model, DPFunc, etc.
    "esm-func-v1": {
        "url": "https://...",
        "checksum": "sha256:...",
        "framework": "pytorch"
    }
}
```

When a superior model becomes community-accepted (e.g., DPFunc, ESM-2 fine-tuned), the pipeline can switch via `--model-version esm-func-v1` without any changes to the structure retrieval, interpretability, or output layers.

> **Scientific honesty note:** DeepFRI uses outdated LSTM sequence features. By 2026 several tools (DPFunc, ESM-2-based predictors) may match or surpass DeepFRI accuracy. The model registry architecture ensures this pipeline can adopt improved models without a rewrite. Present the system as a validated, reproducible, interpretable pipeline — not as state-of-the-art in protein function prediction. [Source: critical-review]

### 8.3 PPI Extension Design

The GCN architecture extends naturally to multi-protein graphs. The modular design anticipates this extension without requiring changes to existing modules. [Source: maintainability]

**What must NOT change when adding PPI:** the `StructureResolver` module, the `GradCAM` explainer, the output writers, the existing CLI commands (PPI adds `--ppi-db` flag only). [Source: maintainability]

**PPI extension design:**
- Add `PPIFeatureProvider` protocol alongside `StructureProvider`
- `BatchInferenceEngine` accepts an optional `feature_providers: list[FeatureProvider]` argument
- Inter-protein contact map = block matrix `[[C_A, C_AB], [C_BA, C_B]]` where `C_AB` encodes inter-chain contacts
- PPI-aware model is a separate ONNX model in the registry; router selects it when PPI features are available
- Add multi-head self-attention layer between GCN layers (optional, disabled by default) to capture long-range cross-chain interactions
- `ContactMap` dataclass already supports multi-chain inputs by design

### 8.4 Package Structure

```
deepfri-meta/
├── pyproject.toml
├── src/
│   └── deepfri_meta/
│       ├── structure/
│       │   ├── resolver.py      # StructureResolver orchestrator
│       │   ├── providers.py     # PDB, AlphaFold, ESMAtlas, ESMFold providers
│       │   ├── foldcomp.py      # FoldComp decompression interface
│       │   └── alignment.py     # Contact map transfer; AlignmentResult
│       ├── inference/
│       │   ├── engine.py        # BatchInferenceEngine; model persistence
│       │   ├── router.py        # GCN vs CNN routing; tier assignment
│       │   ├── quantize.py      # INT8 dynamic quantization
│       │   └── models/          # ONNX model wrappers; model registry
│       ├── explain/
│       │   ├── gradcam.py       # GradCAM saliency
│       │   ├── pgexplainer.py   # PGExplainer subgraph attribution
│       │   ├── ablation.py      # Ablation-based validation
│       │   └── mc_dropout.py    # Monte Carlo Dropout uncertainty (CNN)
│       ├── calibration/
│       │   └── temperature.py   # Temperature scaling calibration
│       ├── io/
│       │   ├── readers.py       # FASTA (gzipped, multi-line, stdin)
│       │   └── writers.py       # TSV, JSON, GFF3, HTML report
│       ├── pipeline/
│       │   ├── orchestrator.py  # Top-level run coordination
│       │   └── checkpoint.py    # Resumable state management
│       └── cli/
│           ├── annotate.py      # Main annotation command
│           ├── setup_db.py      # Database download/index
│           ├── check.py         # Hardware detection and install validation
│           ├── explain.py       # On-demand per-protein explanation
│           └── merge.py         # EggNOG/DeepFRI reconciliation
├── tests/
│   ├── unit/
│   ├── integration/
│   ├── fixtures/                # 100-protein SwissProt fixture set
│   └── benchmarks/              # CAFA5 holdout; throughput benchmarks
└── workflow/
    ├── deepfri_meta.smk
    ├── deepfri_meta.nf
    └── deepfri_annotate.cwl
```

---

## 9. Testing and Validation

### 9.1 Unit Tests

**`structure/` tests:**
- `ContactMap` creation from synthetic PDB coordinates with known distances
- Alignment transfer with known gap patterns; verify sub-matrix extraction correctness
- All `AlignmentStatus` failure modes trigger correct fallback behavior
- Mocked MMseqs2 subprocess calls with pre-recorded outputs
- Property-based test: contact map symmetry invariant `matrix[i,j] == matrix[j,i]`
- Coverage filter: verify alignment with 40% gaps routes to next tier despite 55% identity

**`inference/` tests:**
- Batch routing: sequences with/without contact maps go to correct branch
- Length bucketing groups proteins correctly
- ONNX FP32 model outputs match TF baseline on 100 fixture proteins (tolerance: < 1×10⁻⁴)
- INT8 quantized model F1 within 2% of FP32 on CAFA5 benchmark subset
- Batch vs. single-protein inference: identical outputs at all valid batch sizes
- Checkpoint read/write round-trip: identical final output after simulated interruption

**`explain/` tests:**
- GradCAM scores in [0, 1] range; NaN for gap positions
- PGExplainer returns fewer highlighted residues than GradCAM (sparsity check)
- Monte Carlo Dropout returns 10 prediction samples with correct shape
- Ablation test: verify predicted masking correctly reduces score
- PyMOL script generation produces valid PML syntax

**`io/` tests:**
- FASTA reader handles multi-line, gzipped, empty sequences, stdin
- FASTA header injection: headers containing `../`, SQL metacharacters, shell metacharacters are sanitised before use
- TSV writer matches EggNOG-mapper column schema exactly
- GFF3 writer produces valid format (validated with gff3_validator)
- Model weight checksum verification fails correctly on corrupted file [Source: security]

### 9.2 Integration Tests

Tests use a 100-protein fixture set from SwissProt (well-characterized GO annotations, PDB structures available):

- **End-to-end annotation:** Full pipeline produces expected GO terms at score > 0.5 for benchmark proteins
- **Resumability:** Interrupt pipeline mid-batch; restart; verify final output is bit-for-bit identical to uninterrupted run
- **Tier routing:** Fixture proteins designed to hit each of Tiers A, B, C, D; verify correct routing
- **Mixed batch:** Fixture set contains proteins with and without structural hits; verify routing is correct and outputs clearly labeled
- **Cluster-and-annotate:** Verify propagated annotations carry `PROPAGATED` evidence code with correct source identity

### 9.3 Biological Validation

**Primary benchmark: CAFA5 holdout set**
- 141K proteins with experimentally verified GO annotations (held out from DeepFRI training)
- Metrics: F1_max (protein-centric; the CAFA standard), AUPR, weighted F1 by ontology (MF/BP/CC/EC)
- Compare against: EggNOG-mapper v2, original DeepFRI, Metagenomic-DeepFRI
- **Regression gate:** Any PR that decreases F1_max by > 0.02 requires explicit justification and approval

**UHGP concordance benchmark:**
- Select 10K UHGP proteins with high-confidence EggNOG GO assignments (≥ 3 supporting orthologs)
- Treat as pseudo-ground-truth; measure DeepFRI agreement with EggNOG
- Target: ≥ 70% concordance for Tier A/B predictions; ≥ 50% for Tier D (CNN-only)
- Discordant predictions are not necessarily errors — they may represent DeepFRI's value-add for novel proteins — but extreme discordance flags a pipeline bug

**Calibration validation:**
- On 5,000 SwissProt proteins with experimental GO annotations (held-out)
- Plot reliability diagrams (mean predicted confidence vs. actual correctness fraction, binned by decile)
- Compute Expected Calibration Error (ECE) before and after temperature scaling
- Verify recommended threshold (≥ 0.5) achieves ≥ 80% precision

**Interpretability validation (saliency precision):**
- For Tier A proteins with UniProt active site annotations: compute fraction of top-5 GradCAM and top-5 PGExplainer residues that overlap known functional sites
- PGExplainer must show ≥ 20% higher precision than GradCAM on this metric (validating superiority claim)

**Novel protein validation — wet-lab follow-up (required for publication):**
- Select 5–10 high-confidence Tier D predictions (novel proteins, no structural homolog) spanning diverse GO functions
- Partner with wet-lab collaborators for experimental validation (mutagenesis, binding assay, or orthogonal annotation)
- Do not claim validation of novel protein predictions without experimental evidence [Source: critical-review]

### 9.4 Performance Regression Tests

Automated CI benchmark (GitHub Actions, triggered weekly):
- Run full pipeline on 1,000-protein fixture set on standardized CPU-only runner
- Alert if throughput drops > 20% vs. recorded baseline
- Alert if peak RSS exceeds 16 GB for a batch of 1,000 proteins
- Alert if F1_max on CAFA5 fixture drops > 0.02

### 9.5 Reproducibility Tests

- **Determinism:** Same input → identical output across two independent runs (seed-controlled)
- **Cross-platform:** Run on macOS M2, Linux x86 CPU-only, Linux x86 with CUDA; assert identical TSV outputs within floating-point tolerance for scores
- **Container reproducibility:** Verify Docker and Singularity outputs match native install outputs on 100-protein fixture set

---

## 10. Resource Requirements

### 10.1 Minimal Configuration (Laptop, No GPU)

| Resource | Minimum | Recommended |
|---|---|---|
| CPU | 4 cores (x86-64 or ARM64) | 8+ cores |
| RAM | 8 GB | 16 GB |
| Disk | 5 GB (lightweight DB, Swiss-Prot + models) | 15 GB |
| GPU | Not required | — |

**Performance in `--quick-mode`** (CNN-only, MF-only, pre-clustered at 90% ID):
- Effective inference load: ~20K proteins after clustering
- Throughput: ~500–1,000 proteins/hour with INT8 quantization
- Time for 200K input proteins: ~8–16 hours overnight

**For full 200K annotation on laptop:** Expected ~400 hours. Not recommended. CLI will warn and suggest workstation/HPC alternatives. [Source: critical-review]

**Recommended laptop workflow:**
```bash
deepfri-meta annotate -i uhgp.faa -o results/ \
  --quick-mode \         # CNN-only, MF, clusters at 90% ID
  --threads $(nproc) \
  --int8                 # 2× CPU speedup via quantization
```

### 10.2 Workstation Configuration (16 cores + GPU)

| Resource | Requirement |
|---|---|
| CPU | 16+ cores |
| RAM | 32 GB |
| Disk | 120 GB (models + ESMAtlas HQ gut subset + AlphaFold Swiss-Prot) |
| GPU | NVIDIA with ≥ 8 GB VRAM (RTX 3080 or better) |
| CUDA | 12.0+ |

**Performance:** 2,500–5,000 proteins/hour mixed GCN/CNN. Full 200K run in ~10 hours overnight.

### 10.3 HPC Node

| Resource | Requirement |
|---|---|
| CPU | 64+ cores |
| RAM | 256 GB |
| Disk | 1.5 TB NVMe scratch (full AlphaFold TrEMBL + ESMAtlas) |
| GPU | NVIDIA A100 (80 GB) or equivalent |
| Shared | FoldComp DB on NFS acceptable; local NVMe strongly preferred |

**Performance:** 25,000–50,000 proteins/hour. Full 200K run in ~1.5 hours. With 20 SLURM array jobs: ~5–10 minutes wall-clock.

### 10.4 Scalability Ceilings

| Scale | Failure Mode | Mitigation |
|---|---|---|
| > 500K proteins, laptop | OOM during MMseqs2 | `--low-memory` streams DB in chunks; use `mmseqs search --split` |
| > 2M proteins, single workstation | FoldComp I/O bottleneck | Distribute DB across NVMe drives; pre-sort by accession for sequential reads |
| > 10M proteins, HPC | MMseqs2 index RAM | Pre-split DB into taxonomic shards; query relevant shard only |
| Very long proteins (> 2000 aa) | GCN OOM (16 MB contact map) | Automatic windowed processing stride 256; aggregate by voting |
| Novel proteins (< 30% ID, no DB hit) | CNN accuracy degrades | Flag as "high novelty"; trigger ESMFold Tier E; recommend wet-lab validation |

---

## 11. Security and Data Integrity

### 11.1 Input Validation and Sanitisation [Source: security]

**FASTA header injection is a real attack surface.** FASTA headers are passed to filenames, log messages, and database queries. Strip or escape all non-alphanumeric characters (except `|`, `_`, `.`, `-`) from headers before any downstream use. Never string-interpolate headers into SQL or shell commands — use parameterized queries.

- Enforce maximum sequence length (default: 5,000 amino acids; configurable)
- Enforce maximum file size (default: 500 MB; configurable)
- Validate all characters are valid IUPAC amino acid codes; reject or warn on non-standard characters
- Validate output paths do not escape the specified output directory (path traversal via `../` in headers)
- Enforce configurable maximum number of proteins per run to prevent resource exhaustion

### 11.2 Model Weight Integrity [Source: security]

```bash
deepfri-meta verify-models --weights-dir /path/to/weights
# Checks SHA-256 hashes against GPG-signed model_manifest.json
```

- SHA-256 checksums for all model files in a signed `model_manifest.json` (project GPG key; public key in repository)
- `setup` verifies checksums after download; hard failure (not a warning) if mismatch
- On HPC shared installations: set model directories to `chmod 444` read-only after verified install

### 11.3 Clinical Data Confidentiality [Source: security]

- **All inference runs locally** — no cloud API calls, no telemetry, no sequence transmission
- `--no-network` flag disables all outbound connections after initial setup
- Log files contain protein identifiers; if identifiers map to patient samples, logs inherit the same data classification as the input — document this clearly
- For shared HPC: recommend `umask 077` in job submission scripts when processing sensitive data
- `--audit-log` writes JSON-structured audit record: input file SHA-256, model version, database version, all parameters, start/end timestamps, output file paths
- Model version is embedded in output TSV header as a comment line for full provenance

### 11.4 Dependency Supply Chain Security [Source: security]

- Pin all dependency versions in `pyproject.toml`
- Include `requirements.txt` with full dependency tree and pip hashes
- Run `pip-audit` in CI to scan for known vulnerabilities
- Provide SBOM (Software Bill of Materials) in SPDX format with each release
- Do not execute post-install scripts from third-party packages; audit dependency tree for malicious install hooks

---

## 12. Implementation Roadmap

### Phase 1 — Foundation (Weeks 1–4)

**Goal:** Working end-to-end pipeline on a 100-protein test set; architecture refactored; no performance optimisation yet.

- [ ] Fork Metagenomic-DeepFRI; audit ONNX conversion accuracy vs. TF baseline on CAFA5 fixture
- [ ] Implement 4-layer module structure; introduce `StructureResult`, `ContactMap`, `AlignmentResult` typed interfaces
- [ ] Implement input validation and FASTA header sanitisation
- [ ] Implement model weight integrity checking (SHA-256 + signed manifest)
- [ ] ONNX model persistence (load once, process queue); warm-up pass
- [ ] Port structure resolver to `StructureProvider` protocol with PDB tier only
- [ ] Write unit tests for all modules (target: 80% line coverage)
- [ ] CLI skeleton: `annotate`, `setup-db`, `check` commands
- [ ] End-to-end integration test on 100-protein SwissProt fixture set
- [ ] **Deliverable:** `deepfri-meta annotate` produces correct TSV for 100 proteins

### Phase 2 — Structure Coverage and Scale (Weeks 5–8)

**Goal:** Tiered structure retrieval working; 200K proteins processable.

- [ ] AlphaFold and ESMAtlas providers (Tiers B/C) with FoldComp decompression
- [ ] Coverage filter: require ≥ 70% query coverage alongside identity threshold
- [ ] ESM-2 embedding pipeline for Tier D CNN proteins (upgrade from LSTM)
- [ ] INT8 dynamic quantization for CPU inference; validate Fmax < 2% drop
- [ ] ONNX IOBinding for GPU zero-copy inference
- [ ] Length-bucketed batching with auto-sizing by available RAM/VRAM
- [ ] FoldComp I/O parallelization (multiprocessing pool)
- [ ] Checkpoint/resume system
- [ ] `setup-db` command: download + index all database tiers with checksum verification
- [ ] Pre-built UHGP-focused FoldComp database published to Zenodo
- [ ] Benchmark: structure retrieval + GCN inference throughput on 10K UHGP proteins
- [ ] **Deliverable:** Full 200K proteins processable on GPU workstation overnight

### Phase 3 — Interpretability and Calibration (Weeks 9–12)

**Goal:** Multi-method saliency, calibrated probabilities, biological context in output.

- [ ] PGExplainer as importable module with typed API
- [ ] Monte Carlo Dropout uncertainty for Tier D predictions
- [ ] Ablation-based validation (on-request via `deepfri-meta explain`)
- [ ] Temperature scaling calibration (trained on SwissProt holdout)
- [ ] UniProt active site and InterPro domain overlap annotation
- [ ] PyMOL/ChimeraX export scripts
- [ ] HTML report with embedded Mol* structure viewer and saliency heatmap
- [ ] GO term context: definitions, parent terms, QuickGO links
- [ ] Validate PGExplainer sparsity superiority over GradCAM on 100 proteins with known active sites
- [ ] **Deliverable:** Full interpretability outputs with explicit limitation documentation

### Phase 4 — Integration and Workflow (Weeks 13–15)

**Goal:** Production-ready packaging and workflow integration.

- [ ] `deepfri-meta merge` for EggNOG/DeepFRI reconciliation
- [ ] Snakemake module; Nextflow DSL2 module (nf-core compatible); CWL tool description
- [ ] SLURM array job templates and cloud deployment scripts (AWS Batch)
- [ ] PyPI packaging (CPU/GPU extras); Bioconda recipe
- [ ] Docker + Singularity images with GPU support
- [ ] CI/CD: automated tests on every PR, weekly throughput regression benchmark
- [ ] **Deliverable:** `pip install deepfri-meta` works on macOS and Linux; Snakemake module tested end-to-end

### Phase 5 — Validation and Publication (Weeks 16–20)

**Goal:** Validated performance claims; community release; wet-lab follow-up initiated.

- [ ] Full 200K UHGP annotation run; report coverage, runtime, tier distribution
- [ ] CAFA5 benchmark: confirm F1_max within 5% of published DeepFRI values
- [ ] UHGP concordance analysis vs. EggNOG-mapper; report precision per tier
- [ ] Calibration analysis: reliability diagrams; ECE before and after temperature scaling
- [ ] Complete security audit: `pip-audit`, FASTA injection test scenarios, checksum enforcement
- [ ] Publish SBOM and ReadTheDocs documentation
- [ ] Identify 5–10 high-confidence novel Tier D predictions for wet-lab validation partnership
- [ ] Preprint on bioRxiv; announce on Biostars, Galaxy community, nf-core Slack
- [ ] **Deliverable:** v1.0.0 on PyPI and Bioconda; preprint submitted

---

## 13. Key Technology Decisions

| Component | Choice | Rationale |
|---|---|---|
| Foundation | Extend mDeepFRI (not reimplement) | Existing community ecosystem; ONNX + FoldComp already proven |
| ML inference | ONNX Runtime (FP32) + INT8 quantization | Framework-agnostic; 2–12× TF speedup; no TF at inference time |
| Sequence search | MMseqs2 | 10,000× faster than BLAST; handles billion-sequence DBs |
| Structure DB | FoldComp (PDB + AlphaFold + ESMAtlas) | 3× better compression than gzip PDB; MMseqs2-compatible |
| CNN embeddings | ESM-2 (`esm2_t33_650M_UR50D`) replacing LSTM | Better accuracy for novel sequences without alignment [Source: performance] |
| Structure alignment | PyOpal (Smith-Waterman, SIMD) | Fast optimal local alignment |
| Architecture | 4-layer with typed interface contracts | Independent testing/replacement per layer; prevents coupling |
| Confidence stratification | Tiers A–E per evidence quality | Non-negotiable for biological usability |
| Interpretability | GradCAM (fast) + PGExplainer (precise) + MC Dropout (uncertainty) | No single method is sufficient [Source: critical-review] |
| Calibration | Temperature scaling | Simple, effective, requires only holdout set |
| Workflow | Snakemake + Nextflow + CWL | Maximum reach across bioinformatics communities |
| Package distribution | PyPI + Bioconda + Docker/Singularity | Laptop to HPC coverage |
| Progress tracking | Per-batch TSV files + `checkpoint.json` | Resumable; no database dependency |
| Future model swaps | Model registry with semantic versioning | Enables adopting DPFunc, ESM-based models without rewrite [Source: critical-review] |

---

## 14. Open Questions and Risks

1. **UHGP structure coverage (empirical):** The fraction of 200K UHGP proteins finding a hit in AlphaFold + ESMAtlas is not precisely known. Measurement in Phase 2 determines the tier D fraction. If > 50% are CNN-only, F1_max will be lower than GCN benchmarks suggest — communicate this clearly.

2. **ESM-2 CNN improvement (requires ablation):** Replacing the LSTM encoder with ESM-2 for Tier D proteins is expected to improve F1 for novel sequences, but this requires experimental validation in Phase 3 before claiming as a feature.

3. **INT8 quantization of custom GCN layers:** `MultiGraphConv` and `GraphConv` may require manual quantization handling. If parity cannot be achieved within 2% F1, fall back to FP16 (1.5× speedup) instead.

4. **GradCAM biological validity:** As documented in arXiv:2512.00642, GradCAM does not reliably identify functional residues. The plan mitigates this with PGExplainer and honest reporting — but this limitation must be stated in all publications.

5. **Novel protein validation gap:** ~30–40% of UHGP proteins (Tier D) have no structural homolog and no existing functional annotation. These are simultaneously the most scientifically interesting and impossible to validate computationally. Wet-lab partnership is required before making publication claims about these predictions. [Source: critical-review]

6. **Scientific trust barrier:** Adoption of AI-based annotation tools by microbiome biologists is primarily gated by scientific trust, not CLI design. The most important adoption enabler is a preprint demonstrating calibrated, reproducible performance on UHGP proteins with comparison to EggNOG-mapper — not feature completeness. [Source: critical-review]

---

## 15. References

- Gligorijević et al. (2021). Structure-based protein function prediction using graph convolutional networks. *Nature Communications*. https://doi.org/10.1038/s41467-021-23303-9
- Maranga et al. (2023). Comprehensive Functional Annotation of Metagenomes and Microbial Genomes Using a Deep Learning-Based Method. *mSystems*. https://pmc.ncbi.nlm.nih.gov/articles/PMC10134832/
- Metagenomic-DeepFRI. https://github.com/bioinf-mcb/Metagenomic-DeepFRI
- Kim et al. (2023). Foldcomp: a library and format for compressing and indexing large protein structure sets. *Bioinformatics*. https://pmc.ncbi.nlm.nih.gov/articles/PMC10085514/
- Lin et al. (2023). Evolutionary-scale prediction of atomic-level protein structure with a language model. *Science*. https://doi.org/10.1126/science.ade2574
- Steinegger & Söding (2017). MMseqs2 enables sensitive protein sequence searching for massive datasets. *Nature Biotechnology*. https://doi.org/10.1038/nbt.3988
- DeepFRI Demystified: Interpretability vs. Accuracy in AI Protein Function Prediction (2025). arXiv:2512.00642. https://arxiv.org/html/2512.00642
- Almeida et al. (2021). A unified catalog of 204,938 reference genomes from the human gut microbiome. *Nature Biotechnology*. https://doi.org/10.1038/s41587-020-0603-3
- AlphaFold Database v4 (2024). https://alphafold.ebi.ac.uk/
- ESM Metagenomic Atlas. https://esmatlas.com/about
- Cantalapiedra et al. (2021). eggNOG-mapper v2. *Molecular Biology and Evolution*. https://doi.org/10.1093/molbev/msab293

---

## Appendix: Phase 1 Analysis Summary

### Dimension Winners

| Dimension | Weight | Winner | Justification |
|---|---|---|---|
| Architecture and Scalability | 3 | Maintainability | 4-layer architecture with typed `StructureResult` interface contract and `StructureProvider` protocol is the most actionable and future-proof structural foundation |
| ML Pipeline Optimization | 2 | Performance | Most detailed on INT8 quantization, ONNX IOBinding, FoldComp I/O bottleneck (780 s quantified), model persistence, and concrete batch size tables per hardware tier |
| Usability and Packaging | 1 | Security | Most systematic CLI principles: progressive disclosure, dry-run, `--no-network`, resource auto-detect, informative errors |
| Testing and Validation | 1 | Security | Most comprehensive: unit + integration + CAFA + calibration (ECE) + reproducibility + weekly regression CI |
| Integration and Extensibility | 1 | Maintainability | `StructureProvider` and `OutputWriter` protocols with explicit "what must NOT change" documentation for PPI extension |

### Disagreement Classifications

| Disagreement | Classification | Resolution |
|---|---|---|
| Build new vs. extend mDeepFRI | GENUINE TRADE-OFF | Extend mDeepFRI with refactored architecture; model registry for future swaps |
| GradCAM only vs. multi-method interpretability | COMPLEMENTARY | Both: GradCAM for speed, PGExplainer for precision, MC Dropout for CNN uncertainty |
| Specific batch sizes across plans | ARBITRARY DIVERGENCE | Use performance plan's hardware-stratified tables |
| Confidence tiers (A–E vs. HIGH/MEDIUM/LOW) | GENUINE TRADE-OFF | A–E is more informative and actionable for filtering; adopted |
| SQLite vs. per-batch TSV checkpoint | ARBITRARY DIVERGENCE | Per-batch TSV with `checkpoint.json` (simpler, no database dependency) |

### Unique Insights by Source

All unique insights surfaced in Phase 1 analysis were incorporated in the merged plan and tagged with their source variant. No unique insights were excluded; the critical-review plan's "should you build this at all" section was reframed constructively as the model registry and mDeepFRI extension decision rather than as a discouraging frame.
