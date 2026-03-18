# Plan

# DeepFRI Scalability Plan for Metagenomics-Scale Protein Function Prediction
## Critical Review Edition

**Date:** 2026-03-18
**Target:** Annotate 200K proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog
**Approach:** Devil's advocate analysis — every assumption is challenged, hidden risks are surfaced

---

## Executive Summary

This plan designs a scalable, interpretable, and user-friendly protein function prediction pipeline based on DeepFRI for metagenomic use at 200K-protein scale. It simultaneously challenges every core assumption underlying that design. The most important finding from pre-plan research: a pipeline called **Metagenomic-DeepFRI (mDeepFRI)** already exists (pip-installable, ONNX-optimized, FoldComp-integrated, documented), which satisfies a large fraction of the stated requirements. Any new effort must justify why it does not simply adopt and extend mDeepFRI. This plan proposes extending mDeepFRI rather than reinventing it, while addressing gaps in interpretability, hardware portability, workflow integration, and future extensibility.

---

## Table of Contents

1. [Critical Premises Audit](#1-critical-premises-audit)
2. [Architecture Overview](#2-architecture-overview)
3. [Structure Problem: Handling Proteins Without Known 3D Structures](#3-structure-problem-handling-proteins-without-known-3d-structures)
4. [Inference Optimization](#4-inference-optimization)
5. [CLI and Packaging Design](#5-cli-and-packaging-design)
6. [Interpretability](#6-interpretability)
7. [Workflow Integration](#7-workflow-integration)
8. [Modularity for Future Extension](#8-modularity-for-future-extension)
9. [Testing and Validation](#9-testing-and-validation)
10. [Resource Requirements and Performance Targets](#10-resource-requirements-and-performance-targets)
11. [Risk Register](#11-risk-register)
12. [Implementation Roadmap](#12-implementation-roadmap)

---

## 1. Critical Premises Audit

Before designing anything, interrogate each stated problem and assumption.

### 1.1 "DeepFRI needs to work at metagenomics scale"

**The challenge as stated:** DeepFRI was designed for small-batch analysis.
**What is actually true:** The mDeepFRI project (PyPI: `mdeepfri`, v1.1.10) already achieves 2–12× speedup over vanilla DeepFRI via ONNX conversion and batch processing, integrates FoldComp databases for structure retrieval, and uses MMseqs2 for sequence search. It was explicitly built for metagenomic gene catalogues and is pip-installable.

**Risk of ignoring this:** Building a parallel system wastes engineering effort, splits the community, and produces a tool with less maturity.
**Verdict:** The plan must start from mDeepFRI and document why any divergence is warranted.

### 1.2 "Computing structures de novo for 200K proteins is prohibitively expensive"

**The claim:** Structure computation is a bottleneck.
**Counterargument:** ESMFold can predict ~1 protein/second on a single GPU for typical microbial proteins (200–400 residues). At that rate, 200K proteins ≈ 2.3 GPU-days on one A100. The ESM Metagenomic Atlas already contains predictions for 617M+ metagenomic sequences. It is likely that most UHGP-50 (4.7M clusters) proteins are already represented in the ESM Atlas or AlphaFold DB. Even if 10% of 200K proteins are novel, that is 20K structures — trivially computed overnight on a single GPU.

**Hidden assumption exposed:** The 200K target is modest. The UHGP-100 has 170M proteins; UHGP-50 has 4.7M. If "200K proteins" refers to a representative subset (e.g., cluster representatives), the structure problem is largely solved by existing databases.

**Verdict:** De novo structure prediction at 200K scale is not prohibitively expensive. The bottleneck is database lookup latency and disk I/O, not prediction time. Reframe the problem accordingly.

### 1.3 "Structure is necessary for accuracy"

**The claim:** The GCN requires contact maps.
**What the paper actually says:** DeepFRI's sequence features (from the protein language model LSTM) dominate the prediction signal. Even for low TM-score predicted structures, the GCN outperforms the sequence-only CNN. However, this advantage diminishes for novel proteins with no homologous structures and for poorly characterized GO terms.

**Critical concern:** For novel microbial proteins — which are the most scientifically interesting targets in UHGP — there may be no structural homolog available, and ESMFold predictions for highly divergent sequences have higher error rates. The "structure helps" argument is based on benchmarks of PDB-deposited proteins, not dark metagenome proteins.

**Risk:** The system may preferentially annotate the easy proteins (those with structural homologs) and provide low-confidence or misleading predictions for the novel ones. Precisely the proteins researchers care most about.

**Verdict:** Explicitly stratify output by confidence tier based on structure availability and sequence homology. Do not present all predictions as equally trustworthy.

### 1.4 "The GCN is interpretable via GradCAM"

**The claim:** GradCAM saliency maps explain predictions.
**What recent research shows (arXiv:2512.00642):** GradCAM is 3–17× less sparse than competing explainability methods (PGExplainer, Excitation Backpropagation). DeepFRI's predictions prioritize conserved structural motifs over true functional residues in over 50% of examined proteins. Adversarial tests show the model is correctly classified even after replacing all "important" residues. The model relies on local neighborhood patterns, not specific catalytic sites.

**Conclusion:** GradCAM saliency maps are biologically misleading. They do not reliably identify active sites or functional residues. Presenting them as "interpretability" creates a false sense of biological validation.

**Verdict:** Interpretability must go beyond GradCAM. Multiple complementary methods are needed, and outputs must be explicitly labeled with uncertainty about their biological meaning.

### 1.5 "The tool needs to be like EggNOG-mapper or HUMAnN"

**The assumption:** Biologists want a simple CLI.
**The reality:** EggNOG-mapper takes a FASTA file and produces tab-separated annotations. HUMAnN integrates multiple databases with a single command. Both are mature, cited in thousands of papers, and trusted by the community. A new tool will be compared to these immediately.

**Risk:** No matter how good the engineering, biologists will trust EggNOG-mapper (which uses diamond BLAST + COG/GO transfer) over a neural network they cannot explain to a reviewer. The actual adoption barrier is not CLI design — it is scientific trust and peer review.

**Verdict:** The design must include comparison output compatible with EggNOG-mapper format, and predictions must be accompanied by calibrated confidence scores and a description of what data sources were used.

### 1.6 "200K proteins is the scale target"

**Concern:** UHGP-50 has 4.7M proteins; UHGP-95 has 20M. If a biologist runs this on "UHGP" they will try all of it. The 200K figure may represent a pilot, not the actual operational target.

**Verdict:** Design for 2M protein scale but validate at 200K. Use chunked processing with checkpointing so jobs can be interrupted and resumed.

---

## 2. Architecture Overview

### 2.1 High-Level Design

The pipeline consists of six modular stages that can be run end-to-end or independently:

```
Input FASTA
     │
     ▼
[Stage 1] Sequence Deduplication & Chunking
     │
     ▼
[Stage 2] Structure Retrieval
     │   ├── MMseqs2 → PDB database (experimental, highest trust)
     │   ├── MMseqs2 → ESM Atlas / AlphaFold DB via FoldComp (predicted, medium trust)
     │   └── ESMFold de novo (novel proteins, lowest trust)
     │
     ▼
[Stage 3] Contact Map Generation
     │   ├── From retrieved structure (Cα distance matrix → adjacency, 10Å threshold)
     │   └── From sequence only (GCN fallback: CNN mode)
     │
     ▼
[Stage 4] DeepFRI Inference (ONNX Runtime)
     │   ├── GCN path (structure available)
     │   └── CNN path (sequence only)
     │
     ▼
[Stage 5] Interpretability Layer
     │   ├── GradCAM residue saliency
     │   ├── PGExplainer edge attribution
     │   └── GO term evidence linking
     │
     ▼
[Stage 6] Output Formatting
         ├── TSV (EggNOG-mapper compatible)
         ├── JSON (programmatic access)
         └── HTML report (human-readable with confidence tiers)
```

### 2.2 Confidence Tiering

Every protein prediction is assigned a confidence tier based on evidence quality:

| Tier | Condition | Trust Level |
|------|-----------|-------------|
| A | Experimental PDB structure + sequence identity ≥ 95% | High |
| B | AlphaFold/ESM Atlas hit + sequence identity 50–95% | Medium |
| C | ESM Atlas hit + sequence identity 30–50% | Low |
| D | Sequence-only CNN prediction (no structural homolog) | Very Low |
| E | Novel protein, no database hit, de novo structure | Experimental |

Tier is reported in every output row. Downstream tools can filter by tier. This is non-negotiable for biological usability.

### 2.3 Relationship to Existing mDeepFRI

This plan extends mDeepFRI rather than replacing it:

- **Adopt:** ONNX model conversion, FoldComp integration, MMseqs2 search, PyOpal alignment, pip packaging
- **Extend:** Improved interpretability (PGExplainer, not just GradCAM), output confidence tiers, workflow integration (Snakemake/Nextflow modules), de novo structure fallback with ESMFold, biologist-facing HTML report

---

## 3. Structure Problem: Handling Proteins Without Known 3D Structures

### 3.1 Tiered Structure Retrieval Strategy

**Step 1: Database search (most proteins)**

Use MMseqs2 `easy-search` against:
- PDB sequence database (experimental structures, trust tier A)
- AlphaFold Swiss-Prot + TrEMBL via FoldComp (predicted, trust tiers B/C)
- ESM Metagenomic Atlas (617M+ structures, FoldComp format, trust tiers B/C)

The ESM Atlas is particularly relevant for UHGP proteins since it was generated from metagenomic sequences using ESMFold. Many UHGP proteins will have Atlas hits.

Identity thresholds:
- ≥ 50% identity: use GCN with transferred contact map
- 30–50% identity: use GCN but flag as lower confidence (tier C)
- < 30% identity: fall back to CNN sequence-only (tier D)

**Step 2: On-demand ESMFold for novel proteins (tier E)**

For proteins with no database hit (expected to be 10–30% of UHGP proteins):
- Queue for ESMFold prediction (batched, GPU if available)
- Use ESMFold's pLDDT score to annotate prediction quality
- Low pLDDT (< 70 globally) → downgrade to CNN-only, flag as unreliable structure
- Store generated structures in FoldComp format for reuse

**Critical challenge:** ESMFold requires 16GB GPU RAM for proteins > 700 residues. Microbial proteins are typically shorter (200–400 residues), so this is manageable. However, some UHGP proteins will be long multi-domain enzymes. Cap structure prediction at 1000 residues; truncate or split at domain boundaries beyond that.

### 3.2 Storage Strategy

FoldComp compression achieves ~7× size reduction vs. raw PDB with 0.08Å reconstruction error (negligible for contact map computation at 10Å threshold).

Storage estimates for 200K proteins:
- Average protein: 300 residues → ~50KB raw PDB → ~7KB FoldComp
- 200K proteins: ~1.4 GB in FoldComp format
- Contact maps (200×200 float32 × 200K): ~3.2 GB as sparse NPZ (most contact maps are sparse)

Total working storage: ~10 GB (including intermediates). Fits on a laptop.

For the full UHGP-50 (4.7M proteins): ~50–200 GB in FoldComp format. Manageable on a workstation.

**Do not store intermediate full PDB files after contact map extraction.** Extract contact maps on-the-fly and discard the PDB. Store only FoldComp archives.

### 3.3 The Hidden Problem: Contact Map Transfer Validity

When structure is transferred from a homolog via alignment, the contact map must be re-indexed to match the query sequence. This involves:
1. Aligning query to template (handled by PyOpal in mDeepFRI)
2. Extracting submatrix of contact map corresponding to aligned positions
3. Handling insertions/deletions: inserted residues have no structural data

**Critical flaw risk:** If the alignment contains large gaps (>20% of length), the transferred contact map may be highly inaccurate. mDeepFRI uses a 50% identity threshold to trigger GCN, but sequence identity is a poor proxy for structural accuracy when insertions/deletions are large.

**Mitigation:** Additionally require alignment coverage > 70% of query length. Below this threshold, fall back to CNN even if identity > 50%.

---

## 4. Inference Optimization

### 4.1 Current DeepFRI Bottlenecks (from code analysis)

From the `Predictor.py` and `utils.py` analysis:
- Model loading: separate `.hdf5` model loaded per GO category (MF, BP, CC, EC) — 4 model loads per protein batch
- Inference: TensorFlow eager execution, no batching across proteins
- Data pipeline: `get_batched_dataset()` is designed for training, not inference — includes unnecessary shuffle and repeat
- Contact map computation: `load_predicted_PDB()` uses pure Python/BioPython, slow for batch

### 4.2 ONNX Conversion (adopted from mDeepFRI)

Convert all four DeepFRI models (MF-GCN, BP-GCN, CC-GCN, EC-GCN + CNN variants) to ONNX format:

```
tf2onnx.convert → model.onnx
ONNX Runtime → CUDAExecutionProvider (GPU) or CPUExecutionProvider (laptop)
```

Benefits:
- ~2–4× CPU speedup vs. TensorFlow inference
- CUDA EP provides GPU acceleration without CUDA toolkit installation complexity
- Quantization (INT8) possible for further 2× CPU speedup (with accuracy validation)

### 4.3 Batching Strategy

The GCN processes variable-length protein sequences. Batching requires padding contact maps and sequences to the same length within a batch.

**Approach:** Sort proteins by length, then batch sequences of similar length together (bucket batching). This minimizes padding overhead while enabling vectorized inference.

```python
# Bucket boundaries (residue length)
BUCKETS = [100, 200, 300, 500, 700, 1000, 1500]
# Batch sizes per bucket (GPU 8GB)
BATCH_SIZES = [256, 128, 64, 32, 16, 8, 4]
```

**Critical constraint:** Contact maps are adjacency matrices — (N×N) per protein. In a batch of 64 proteins each 300 residues, the padded adjacency tensor is 64×300×300 × 4 bytes = 22MB. This is manageable. At longer lengths (1000 residues, batch 8), it is 64×1000×1000×4 = 256MB. Keep batch size small for long proteins.

### 4.4 Parallelization Strategy

**Laptop (no GPU, 8–16 cores):**
- ONNX Runtime with OpenMP parallelism (set OMP_NUM_THREADS)
- Process 4 GO categories in parallel using multiprocessing
- Expected throughput: ~500–1000 proteins/hour per category (CPU only)
- 200K proteins × 4 categories = 800K inferences → 2–7 days on laptop (unacceptable)

**Critical gap:** Laptop performance is too slow for 200K proteins. At 1000 proteins/hour, 200K proteins = 200 hours ≈ 8+ days. This is the actual usability barrier, not the CLI design.

**Mitigation for laptop use:**
- Run only on a protein subset (representative sequences, UHGP-50 cluster representatives)
- Use sequence-only CNN exclusively on laptop (5× faster than GCN)
- Provide a "quick mode" that predicts only MF GO terms (most actionable)
- Target < 24 hours on laptop for 20K proteins (1-day pilot scale)

**Workstation/HPC (GPU):**
- ONNX Runtime CUDA EP on A100/V100: ~10K–50K proteins/hour per category
- 200K proteins × 4 categories with GPU: ~4–20 hours
- Acceptable for overnight runs

**HPC batch mode:**
- Split input FASTA into chunks of 10K proteins
- Submit as array jobs (SLURM/PBS)
- Merge results with deduplication
- Checkpoint: output per-chunk TSV, resume from last completed chunk

### 4.5 Model Quantization

INT8 quantization of ONNX models can provide 2× CPU speedup with <2% accuracy loss for GO term prediction tasks. Apply dynamic quantization (no calibration dataset needed):

```python
from onnxruntime.quantization import quantize_dynamic
quantize_dynamic("model.onnx", "model_int8.onnx", weight_type=QuantType.QInt8)
```

**Caveat:** Must validate that GCN custom layers (`MultiGraphConv`, `GraphConv`) quantize correctly. Custom ops may require manual quantization handling.

---

## 5. CLI and Packaging Design

### 5.1 Installation

```bash
pip install deepfri-meta          # CPU only (laptop)
pip install deepfri-meta[gpu]     # CUDA GPU support
pip install deepfri-meta[full]    # GPU + ESMFold de novo structure prediction
```

Bioconda recipe should be provided for HPC environments (conda is dominant in bioinformatics).

Docker/Singularity images for HPC:
```
docker pull quay.io/biocontainers/deepfri-meta:latest
singularity pull deepfri-meta.sif docker://quay.io/biocontainers/deepfri-meta:latest
```

### 5.2 First-Run Experience

```bash
deepfri-meta setup   # Downloads model weights and required databases
                     # Interactive: asks GPU/CPU preference, disk space available
                     # Minimum download: ~500MB (models + PDB sequence DB)
                     # Full database: ~200GB (ESM Atlas FoldComp)
```

Model weights and databases should be versioned with checksums. `setup` verifies integrity.

### 5.3 Core CLI

**Minimal usage (biologist):**
```bash
deepfri-meta annotate --input proteins.fasta --output results/
```

**With options:**
```bash
deepfri-meta annotate \
  --input proteins.fasta \
  --output results/ \
  --mode auto \           # auto | sequence-only | structure-if-available
  --ontology MF,BP \     # MF | BP | CC | EC | all
  --threads 8 \
  --gpu \
  --confidence-tier B \  # only report predictions at tier B or better
  --format tsv,html      # output formats
```

**Outputs:**
```
results/
  annotations.tsv          # EggNOG-mapper-compatible format
  annotations.json         # programmatic access
  report.html              # interactive browser report with confidence tiers
  saliency/                # per-protein GradCAM + PGExplainer (optional)
  run_metadata.json        # parameters, database versions, runtime stats
```

### 5.4 TSV Output Format (EggNOG-mapper Compatible)

```
#query_name  GO_term      GO_name          ontology  score   confidence_tier  evidence_type
protein_001  GO:0003677   DNA binding      MF        0.87    B                GCN-structure
protein_001  GO:0046872   metal ion binding MF       0.73    B                GCN-structure
protein_002  GO:0008270   zinc ion binding  MF       0.65    D                CNN-sequence
```

Include column headers that match EggNOG-mapper's `seed_ortholog`, `GO_terms` columns for seamless merge.

### 5.5 Critical Packaging Risks

**Risk 1: TensorFlow is a heavyweight dependency.** Even with ONNX conversion, the original training and model conversion still requires TensorFlow. Inference-only deployment should use *only* ONNX Runtime (no TensorFlow required). This is achievable but requires clear separation of `train` and `predict` subpackages.

**Risk 2: Model weight distribution.** DeepFRI models are ~500MB each (4 GO categories × 2 modes = 8 models ≈ 4GB total). Embedding these in a PyPI package is impractical. Use a separate download mechanism (similar to BLAST database downloads) with a model registry URL that can be pointed to institutional mirrors.

**Risk 3: Bioconda dependency conflicts.** The mDeepFRI package has reported install issues with PyOpal/Opal alignment library on macOS. Must test on macOS, Linux x86_64, and Linux aarch64 (ARM HPC nodes).

---

## 6. Interpretability

### 6.1 Why Current GradCAM Is Insufficient

From the December 2024 interpretability study (arXiv:2512.00642):

1. GradCAM highlights broad regions rather than specific functional residues — it is 3–17× less sparse than PGExplainer
2. The model identifies structurally conserved motifs (not functional sites) in >50% of cases
3. Adversarial tests show predictions survive complete replacement of "important" residues — the highlighted residues may not be causally important
4. This is not unique to DeepFRI — it reflects a general limitation of gradient-based explanations for GNNs

**Conclusion:** GradCAM maps, if presented without caveats, mislead biologists into thinking they understand why a prediction was made when they may not.

### 6.2 Multi-Method Interpretability Stack

**Method 1: GradCAM (retained for speed)**
- Generates per-residue importance scores using gradients from last GCN layer
- Retained for fast, approximate visualization
- Labeled in output: "GradCAM (broad, low precision)"

**Method 2: PGExplainer (subgraph attribution)**
- Identifies the specific edges (residue contacts) most responsible for the prediction
- More computationally expensive but more biologically precise
- Applicable to GCN predictions only (not CNN)
- Run on-demand (not default) or for top predictions only

**Method 3: Ablation-based validation**
- Systematically mask high-scoring residues and observe prediction change
- If prediction is unchanged after masking top-10 residues, flag as "structurally driven" not "functionally specific"
- Computationally expensive: run only for high-confidence tier A/B predictions on request

**Method 4: GO term evidence linking**
- For each predicted GO term, retrieve known functional residues from UniProt/InterPro
- Compute overlap between highlighted residues and known functional sites
- Report as "saliency-function overlap score"
- Example: if GO:0003677 (DNA binding) is predicted and the model highlights the helix-turn-helix motif — that is biologically concordant

**Method 5: Comparative annotation context**
- Show what other annotation tools predict for the same protein: EggNOG hit, InterPro domains, BLAST best hit
- If multiple methods agree → higher trust
- If DeepFRI is the only tool predicting a specific function → flag as hypothesis-only

### 6.3 Output Interpretability in HTML Report

For each protein in the HTML report:
- 3D structure viewer (Mol* or NGL) if structure available, colored by saliency
- Sequence view with residue-level importance (heatmap)
- GO term predictions with confidence tier and evidence type
- Concordance with other annotation tools (if available in input)
- Explicit disclaimer: "GradCAM highlights reflect model decision patterns, not validated functional sites. Experimental mutagenesis is required for functional validation."

### 6.4 Critical Interpretability Risks

**Risk 1:** The HTML report will not be used in practice. Biologists run these tools on servers, get TSV files, and load them into R/Python. The HTML report is aspirational; the TSV must carry enough information to be interpretable without it.

**Solution:** Add saliency summary columns to TSV: `top_residues` (comma-separated positions), `saliency_concordance` (0/1 whether highlights overlap known functional sites).

**Risk 2:** Interpretability increases computational cost. Running PGExplainer adds ~5× overhead vs. GradCAM. At 200K proteins this is prohibitive.

**Solution:** Run interpretability analysis only on:
- Proteins with confidence tier A or B
- Top-5 GO terms per protein by score
- On-demand via `deepfri-meta explain --protein PROT_ID`

---

## 7. Workflow Integration

### 7.1 Snakemake Module

```python
# deepfri_meta.smk - drop-in Snakemake module
rule deepfri_annotate:
    input:
        fasta = "{sample}.faa"
    output:
        tsv = "annotations/{sample}_deepfri.tsv"
    params:
        mode = config.get("deepfri_mode", "auto"),
        ontology = config.get("deepfri_ontology", "MF,BP"),
        tier = config.get("deepfri_min_tier", "C")
    threads: config.get("deepfri_threads", 8)
    conda: "envs/deepfri.yaml"
    shell:
        "deepfri-meta annotate --input {input.fasta} "
        "--output annotations/{wildcards.sample}/ "
        "--threads {threads} --mode {params.mode} "
        "--ontology {params.ontology} --confidence-tier {params.tier}"
```

### 7.2 Nextflow Module (nf-core compatible)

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

    output:
    tuple val(meta), path("*.tsv"), emit: annotations
    path "versions.yml", emit: versions

    script:
    """
    deepfri-meta annotate \\
        --input $fasta \\
        --output ./ \\
        --threads $task.cpus \\
        --mode auto \\
        --format tsv
    """
}
```

### 7.3 Integration with Standard Annotation Pipelines

**EggNOG-mapper:** DeepFRI output TSV shares `query_name`, `GO_terms`, `score` column names. A simple merge script combines EggNOG orthology-based GO annotations with DeepFRI structure-based GO annotations, producing a consensus annotation where both methods agree.

**Prokka/Prodigal output:** Prokka outputs `.faa` (protein FASTA). DeepFRI-meta accepts `.faa` directly as input — no conversion needed.

**mettannotator compatibility:** This Nextflow pipeline (2025) includes eggNOG-mapper as an annotation step. A nf-core module for deepfri-meta would allow it to be added as an optional step after eggNOG.

**HUMAnN:** HUMAnN does pathway-level analysis from metagenomic reads, not from pre-predicted protein sets. Integration is indirect: DeepFRI GO annotations can be used to supplement HUMAnN's protein database for organisms not well-represented in UniRef.

### 7.4 CWL Tool Description

Provide a CWL tool description for Galaxy/cloud workflow compatibility:
```yaml
class: CommandLineTool
id: deepfri_annotate
baseCommand: deepfri-meta
arguments: [annotate]
inputs:
  fasta: {type: File, inputBinding: {prefix: --input}}
  output_dir: {type: string, inputBinding: {prefix: --output}}
outputs:
  annotations_tsv: {type: File, outputBinding: {glob: "*.tsv"}}
```

---

## 8. Modularity for Future Extension

### 8.1 Architecture Design for PPI Extension

Protein-protein interaction (PPI) prediction requires incorporating protein pairs as edges in a higher-order graph. The GCN architecture can be extended:

**Current:** Single protein → contact map graph → GO terms
**Extended:** Protein A + Protein B + interaction graph → PPI prediction

Design the data pipeline to support pair inputs from the start:

```python
class ProteinInput(BaseModel):
    sequence: str
    structure_path: Optional[str] = None
    contact_map: Optional[np.ndarray] = None
    partner_id: Optional[str] = None  # for PPI mode

class DeepFRIPredictor:
    def predict_function(self, protein: ProteinInput) -> FunctionPrediction: ...
    def predict_ppi(self, protein_a: ProteinInput, protein_b: ProteinInput) -> PPIPrediction: ...
```

**Key modularity requirements:**
- Separate the contact map construction step from the GCN inference step
- Allow contact maps to be constructed from intra-protein OR inter-protein contacts
- Store contact maps in a unified format (sparse COO matrix) regardless of source
- The ONNX model loading should be lazy and model-agnostic

### 8.2 Plugin Architecture

```
deepfri_meta/
  core/
    predictor.py          # Base predictor class
    contact_map.py        # Contact map construction
    sequence.py           # Sequence encoding utilities
  models/
    gcn_onnx.py          # GCN ONNX inference
    cnn_onnx.py          # CNN ONNX inference
    ppi_gcn.py           # PPI model (future)
  databases/
    structure_db.py      # FoldComp database interface
    sequence_db.py       # MMseqs2 database interface
  interpretability/
    gradcam.py           # GradCAM implementation
    pgexplainer.py       # PGExplainer implementation
    ablation.py          # Ablation-based validation
  outputs/
    tsv_writer.py        # EggNOG-compatible TSV
    json_writer.py       # JSON output
    html_report.py       # Interactive HTML report
  workflow/
    snakemake_module.smk
    nextflow_module.nf
    cwl_tool.cwl
```

### 8.3 Model Registry

Abstract model loading behind a registry to enable future model swaps:

```python
MODEL_REGISTRY = {
    "deepfri-v1": {"url": "...", "checksum": "...", "framework": "onnx"},
    "deepfri-v2": {"url": "...", "checksum": "...", "framework": "onnx"},
    "esm-func-v1": {"url": "...", "checksum": "...", "framework": "pytorch"},  # future
}
```

This allows the tool to be updated to use a better model (e.g., a model based on ESM-2 embeddings rather than LSTM features) without changing the user-facing interface.

---

## 9. Testing and Validation

### 9.1 Unit Tests

**Contact map computation:**
- Test Cα distance extraction from known PDB structures (1ABC, insulin, lysozyme)
- Verify contact map matches published results at 10Å threshold
- Test edge cases: single-residue proteins, proteins with missing atoms, non-standard residues

**Sequence encoding:**
- Test `seq2onehot()` with all 20 standard amino acids + gap characters
- Test handling of ambiguous amino acid codes (B, Z, X)

**ONNX inference:**
- Test that ONNX model produces identical predictions to original TF model within 1e-5 tolerance
- Test batch inference matches single-protein inference
- Test quantized model produces predictions within 2% of original model on benchmark set

### 9.2 Integration Tests

**End-to-end pipeline tests:**
- Input: 100-protein test FASTA with known GO annotations (use SwissProt subset)
- Run full pipeline: structure retrieval → contact map → inference → output
- Assert: precision/recall on held-out GO terms matches published DeepFRI performance

**Database retrieval tests:**
- Test MMseqs2 search against small test database
- Test FoldComp decompression and contact map extraction
- Test ESMFold de novo prediction (requires GPU environment — skip in CI, tag as `slow`)

### 9.3 Benchmark Validation Against Published Performance

DeepFRI published Fmax values (PDB-Swiss-Prot test set):
- MF: 0.547, BP: 0.385, CC: 0.458, EC: 0.864

The scaled pipeline must achieve within 5% of these values on the same benchmark. Any deviation indicates a bug in preprocessing, contact map construction, or model loading.

**UHGP-specific validation:**
- Randomly sample 1000 UHGP proteins with known annotations (from DPCfam or manual curation)
- Compare DeepFRI predictions to known annotations
- Report precision, recall, Fmax per confidence tier
- Compare to EggNOG-mapper on the same proteins

**Expected finding:** EggNOG-mapper will outperform DeepFRI on well-characterized protein families (it has better orthology transfer). DeepFRI may outperform on novel proteins without close homologs in eggNOG database. Quantify this crossover.

### 9.4 Performance/Regression Tests

- CI pipeline runs a 1000-protein benchmark on every PR
- Track throughput (proteins/hour) per hardware configuration
- Alert if throughput drops > 10% or Fmax drops > 2%

### 9.5 Critical Validation Gap: Novel UHGP Proteins

The hardest validation case — proteins with no known function — cannot be validated by comparing to a ground truth. The pipeline will produce predictions for these with no way to know if they are correct.

**Mitigation:**
- Report these separately with explicit uncertainty
- For novel protein families, cluster by sequence and report the most common predicted function within each cluster (consensus prediction is more trustworthy)
- Partner with wet-lab groups to select 5–10 DeepFRI-predicted functions for experimental validation
- Do not claim validation without experimental follow-up for novel proteins

---

## 10. Resource Requirements and Performance Targets

### 10.1 Minimal Configuration (Biologist's Laptop)

**Hardware:** MacBook Pro M2, 16GB RAM, no GPU, 50GB available disk

**Mode:** Sequence-only CNN (no structure retrieval), MF GO terms only

**Setup:**
```bash
pip install deepfri-meta  # ~500MB download (models only, no structure databases)
deepfri-meta setup --minimal  # Downloads CNN models only, ~200MB
```

**Performance targets:**
- 1K proteins: ~10 minutes
- 10K proteins: ~2 hours
- 20K proteins: ~4 hours (practical maximum for overnight run)
- 200K proteins: NOT SUPPORTED in minimal mode (>2 days)

**Honest communication:** The CLI must warn the user if their input has > 20K proteins in minimal mode and suggest HPC or cloud alternatives.

### 10.2 Workstation Configuration (Bioinformatician's Workstation)

**Hardware:** Linux workstation, 32GB RAM, NVIDIA RTX 4090 24GB VRAM, 1TB SSD

**Mode:** Full pipeline — PDB + ESM Atlas database search + GCN inference + GradCAM

**Setup:**
```bash
pip install deepfri-meta[gpu]
deepfri-meta setup --standard  # ~50GB: models + PDB DB + ESM Atlas subset
```

**Performance targets:**
- 200K proteins (structure retrieval via MMseqs2): ~6 hours
- 200K proteins (GCN inference, batch 64): ~4 hours
- 200K proteins (GradCAM for top predictions): ~2 hours additional
- Total 200K proteins end-to-end: ~12 hours (overnight run)

### 10.3 HPC Configuration (Cluster Node)

**Hardware:** 128-core node, 512GB RAM, 8× A100 80GB GPUs, parallel filesystem

**Mode:** Full pipeline with ESMFold de novo + all GO categories + full interpretability

**Performance targets:**
- 200K proteins end-to-end: ~2 hours (multi-GPU, array jobs)
- 2M proteins (full UHGP-50): ~1–2 days with 10 nodes
- Parallelization: SLURM array jobs, 10K proteins per job, ~20 simultaneous jobs

**Checkpoint/resume:** Required. If a node fails at protein 150K, the job resumes from protein 140K (last completed chunk), not from zero.

### 10.4 Cloud Deployment

For groups without HPC access:
- AWS Batch or Google Cloud Life Sciences integration
- Pre-built Docker image with GPU support
- Cost estimate: 200K proteins on a single p3.2xlarge (V100): ~$15–30 USD
- Provide Terraform/Pulumi scripts for reproducible cloud deployment

---

## 11. Risk Register

### 11.1 Technical Risks

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| ONNX conversion fails for custom GCN layers (MultiGraphConv, GAT) | Medium | High | Pre-test conversion; use tf2onnx with custom op handling; keep TF fallback |
| ESM Atlas does not cover novel UHGP proteins | Medium | Medium | De novo ESMFold fallback; CNN fallback as last resort |
| Contact map transfer artifacts from poor alignments | High | Medium | Coverage filter (>70% query length); confidence tier downgrade |
| INT8 quantization degrades accuracy | Medium | Medium | Validate quantized models on benchmark; use FP16 as safer alternative |
| ESMFold OOM for long proteins | Medium | Low | Cap at 1000 residues; domain-split long proteins |
| mDeepFRI installation issues on macOS | High | Medium | Pre-test CI on macOS; provide conda fallback |

### 11.2 Scientific Risks

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| DeepFRI GCN no better than CNN for novel microbial proteins | Medium | High | Explicitly benchmark GCN vs CNN on UHGP test set; don't oversell structure |
| GradCAM highlights are biologically meaningless | High | Medium | Multi-method interpretability; explicit disclaimers; PGExplainer |
| Biologists don't trust AI predictions without wet-lab validation | High | High | Partner with wet-lab; report concordance with EggNOG; calibrate confidence |
| GO term predictions not reproducible across DeepFRI versions | Low | High | Pin model versions with checksums; model registry with semantic versioning |
| Novel protein predictions cannot be validated | High | Medium | Report separately; cluster consensus; wet-lab follow-up |

### 11.3 Adoption Risks

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| EggNOG-mapper already does what biologists need | High | High | Benchmark where DeepFRI adds value; position as complement, not replacement |
| mDeepFRI already exists and this duplicates effort | High | High | Extend mDeepFRI; contribute upstream; don't fork unless necessary |
| Bioinformatics community skeptical of black-box AI | High | Medium | Transparent confidence tiers; interpretability stack; preprint benchmarks |
| Tool abandoned after paper publication (common in bioinformatics) | Medium | High | CI/CD, automated tests, semantic versioning; community-driven development |
| Laptop performance too slow for 200K proteins | High | High | Clear documentation of scale limits; cloud alternative; quick-mode |

### 11.4 The Strongest Counter-Argument

**Should you build this at all?**

By 2025/2026, several tools surpass DeepFRI:
- **DPFunc** (Nature Comms 2024): domain-guided structure information, superior accuracy
- **ESM-based function predictors**: use ESM-2 embeddings directly, no structure needed
- **ProteinBERT + structure adapters**: transformer-based with comparable or better performance
- **mDeepFRI**: already solves the core scaling problem

The honest case for building on DeepFRI specifically:
1. Published, validated, widely cited (Nature Communications 2021)
2. Residue-level interpretability (unique among widely adopted tools)
3. mDeepFRI establishes a community ecosystem
4. Reviewers accept DeepFRI results; newer tools lack this credibility

The honest case against:
1. DeepFRI's LSTM sequence features are outdated — ESM-2 embeddings are superior
2. The model was trained on PDB-deposited proteins; generalization to dark metagenome proteins is unvalidated
3. Any performance claim for UHGP proteins will be based on proxy benchmarks (PDB test set), not true validation

**Recommendation:** Acknowledge this explicitly in all publications. Present the system as a validated, reproducible, interpretable pipeline for DeepFRI-based annotation — not as the state-of-the-art in protein function prediction. Include a model registry architecture so the pipeline can switch to a better model when one becomes community-accepted.

---

## 12. Implementation Roadmap

### Phase 1: Foundation (Weeks 1–4)

**Goal:** Working end-to-end pipeline for 1K proteins on laptop and GPU workstation

- [ ] Fork/extend mDeepFRI repository
- [ ] Validate ONNX conversion for all 8 DeepFRI models (4 GO categories × 2 modes)
- [ ] Implement bucket batching for variable-length proteins
- [ ] Implement confidence tiering (A–E) based on structure source and alignment quality
- [ ] Implement coverage filter for contact map transfer (>70% query coverage)
- [ ] CLI skeleton with `annotate` and `setup` commands
- [ ] Unit tests for contact map computation, sequence encoding, ONNX inference
- [ ] Benchmark: ONNX vs TF on 1K proteins, CPU and GPU

**Deliverable:** `deepfri-meta annotate` produces correct TSV output for 1K proteins

### Phase 2: Structure Integration (Weeks 5–8)

**Goal:** Tiered structure retrieval working for 200K proteins

- [ ] MMseqs2 integration for PDB + ESM Atlas FoldComp databases
- [ ] FoldComp decompression and Cα contact map extraction
- [ ] ESMFold de novo prediction for tier-E proteins (GPU only)
- [ ] Checkpoint/resume implementation for large batches
- [ ] Storage optimization (on-the-fly contact map extraction, no PDB intermediates)
- [ ] Integration tests with real UHGP protein subset (1K proteins)
- [ ] Benchmark: structure retrieval throughput for 10K proteins

**Deliverable:** Pipeline completes 10K UHGP proteins in < 2 hours on workstation

### Phase 3: Interpretability (Weeks 9–11)

**Goal:** Multi-method interpretability stack with biological validation

- [ ] PGExplainer implementation for GCN predictions
- [ ] Ablation-based validation (mask top-K residues, observe prediction change)
- [ ] GO term evidence linking to UniProt functional sites
- [ ] Comparative annotation context (EggNOG concordance)
- [ ] HTML report with 3D structure viewer and saliency visualization
- [ ] Benchmark: GradCAM vs PGExplainer sparsity comparison on 100 proteins with known active sites

**Deliverable:** Interpretability outputs available for top predictions; sparsity comparison validates PGExplainer superiority

### Phase 4: Packaging and Workflow (Weeks 12–14)

**Goal:** Production-ready packaging and workflow integration

- [ ] PyPI package with CPU/GPU extras
- [ ] Bioconda recipe
- [ ] Docker/Singularity images
- [ ] Snakemake module (drop-in rule)
- [ ] Nextflow nf-core compatible module
- [ ] CWL tool description
- [ ] SLURM array job templates for HPC
- [ ] Cloud deployment scripts (AWS Batch)

**Deliverable:** `pip install deepfri-meta` works on macOS, Linux; Snakemake module tested end-to-end

### Phase 5: Validation and Publication (Weeks 15–20)

**Goal:** Validated performance claims for publication

- [ ] Full 200K UHGP protein annotation run
- [ ] Benchmark against EggNOG-mapper on UHGP validation set
- [ ] Stratified performance report by confidence tier
- [ ] Novel protein analysis: what functions are predicted for dark UHGP proteins?
- [ ] Community release: GitHub, preprint, documentation site
- [ ] Wet-lab validation: select 5–10 high-confidence predictions for experimental follow-up

**Deliverable:** Preprint describing pipeline performance and UHGP annotation results

---

## Appendix: DeepFRI Architecture Summary (From Codebase Analysis)

### Model Layers

- **Input:** One-hot sequence (N×26) + contact map adjacency (N×N)
- **GCN layers:** MultiGraphConv (processes 3 normalization variants simultaneously), followed by dense layers
- **MultiGraphConv kernel:** 3×input_dim → output_dim (concatenates raw, asymmetric, symmetric normalizations)
- **GAT option:** 4-head attention with LeakyReLU(0.2) + softmax
- **Output:** GO term probability vector (multi-label binary classification per GO term)
- **Pooling:** SumPooling over residue dimension → protein-level representation
- **Trained models:** MF-GCN, BP-GCN, CC-GCN, EC-GCN (structure) + MF-CNN, BP-CNN, CC-CNN, EC-CNN (sequence)

### Current Prediction Pipeline (predict.py)

1. Load model from `.hdf5` with custom layer registration
2. For each GO category: instantiate `Predictor`, call prediction method
3. Predictor methods: `predict()`, `predict_from_PDB_dir()`, `predict_from_catalogue()`, `predict_from_fasta()`
4. Output: CSV and JSON per GO category

### Key Bottlenecks Identified

1. Separate model load per GO category (4× overhead)
2. BioPython-based contact map extraction (pure Python, slow for batch)
3. No inter-protein batching (one-at-a-time inference)
4. TensorFlow eager mode during inference (no graph compilation benefit)
5. Intermediate PDB files stored to disk unnecessarily

---

*This plan was written as a critical review. Every architectural decision is challenged above. The strongest argument against this work is that mDeepFRI already exists and substantially solves the stated problem. Any new engineering effort must be justified by specific gaps that mDeepFRI does not address: better interpretability, hardware portability documentation, explicit confidence tiering, workflow integration modules, and a model-agnostic registry for future updates.*
