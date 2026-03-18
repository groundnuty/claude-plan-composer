# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

**Target**: Annotate 200,000 proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog
**Date**: 2026-03-18
**Baseline**: DeepFRI (Gligorijević et al., Nature Communications 2021) — GCN + LSTM language model using contact maps and protein sequences to predict GO terms

---

## 1. Executive Summary

DeepFRI's original design targets single proteins or small batches. Scaling to 200K+ metagenomics proteins requires solving five interlinked problems: structure availability at scale, inference throughput, usability for biologist end-users, prediction interpretability, and integration into existing workflows. A sixth concern — security and data integrity — is often neglected in bioinformatics tools and requires explicit treatment given clinical-sample data.

The recommended architecture is a **tiered, modular pipeline** built on the Metagenomic-DeepFRI (`mDeepFRI`) foundation, extended with reproducibility tooling, clinical-grade data handling, and rigorous validation. The design is hardware-adaptive: it degrades gracefully from a GPU HPC node to a biologist's laptop.

---

## 2. Architecture Overview

```
Input FASTA (200K proteins)
         │
         ▼
┌─────────────────────┐
│  1. Input Validation│  ← size, format, header sanitisation
│     & Clustering    │  ← MMseqs2 cluster at 90% id → representative set
└─────────┬───────────┘
          │
          ▼
┌──────────────────────────────┐
│  2. Structure Retrieval      │
│     (Tiered, no de-novo)     │
│   a. FoldComp DB lookup      │  ← AlphaFold UniProt, ESMAtlas HQ, PDB
│   b. Precomputed UHGP structs│  ← if available
│   c. Sequence-only fallback  │  ← CNN branch, no structure needed
└─────────┬────────────────────┘
          │
          ▼
┌──────────────────────────────┐
│  3. Contact Map Alignment    │  ← PyOpal alignment + map transfer
│     (GCN path only)          │
└─────────┬────────────────────┘
          │
          ▼
┌──────────────────────────────┐
│  4. Batch Inference          │  ← ONNX runtime, GPU/CPU auto-detect
│     (GCN or CNN per protein) │  ← dynamic batching, 4 GO ontologies
└─────────┬────────────────────┘
          │
          ▼
┌──────────────────────────────┐
│  5. Interpretability Layer   │  ← GradCAM saliency, residue mapping
│                              │  ← cross-method validation (GradCAM +
│                              │    Excitation Backprop), PDB visual export
└─────────┬────────────────────┘
          │
          ▼
┌──────────────────────────────┐
│  6. Output & Integration     │  ← TSV/JSON/GFF3, EggNOG-compatible cols
│                              │  ← Snakemake/Nextflow module wrapper
└──────────────────────────────┘
```

---

## 3. Structure Dependency: Handling Proteins Without Known 3D Structures

### 3.1 The Core Problem

The GCN branch of DeepFRI requires a contact map derived from a protein 3D structure. At metagenomics scale, many UHGP proteins are novel microbial sequences with no experimental or predicted structure available. De-novo structure prediction for 200K proteins (even with fast tools) is cost-prohibitive without dedicated GPU clusters and produces gigabytes to terabytes of structural data.

### 3.2 Tiered Structure Strategy (No De-Novo Prediction)

**Priority 1 — FoldComp Database Lookup (MMseqs2 sequence search)**

Search query sequences against precomputed FoldComp databases in descending richness:

| Database | Coverage | Compressed Size | Notes |
|---|---|---|---|
| AlphaFold UniProt v4 TrEMBL | ~214M seqs | ~1.1 TB | Widest coverage; partial server download feasible |
| AlphaFold Swiss-Prot | ~570K curated | 2.9 GB | High quality; always download |
| ESMAtlas HQ | ~617M metagenomic | 114 GB | Best for novel microbial proteins |
| PDB | ~220K chains | <10 GB | Experimental; highest confidence |

Use MMseqs2 with identity threshold ≥ 30% and coverage ≥ 70% (configurable). Structures are accessed in-place from the FoldComp binary database without full decompression — contact maps are extracted on-the-fly, keeping disk footprint manageable.

**Priority 2 — UHGP-Specific Precomputed Structures**

The UHGP50 catalog (clustered at 50% identity) has ~4.7M representative proteins. A one-time batch job can precompute and store contact maps for UHGP50 representatives (approximately 80 GB with the Metagenomic-DeepFRI sparse contact map format), enabling instant lookup for subsequent runs.

**Priority 3 — Sequence-Only Fallback (CNN Branch)**

When no structure match is found above the similarity threshold, the pipeline routes to DeepFRI's CNN (sequence-only) branch. Research (Maranga et al., mSystems 2023) shows that 99% of a 1.9M-protein metagenomics catalogue can be annotated this way, with 70% concordance to eggNOG and 86% concordance to HUMAnN2. The CNN branch uses the same pre-trained LSTM language model embeddings, so no additional model download is required.

### 3.3 Structure Storage Strategy

- **Do not store raw PDB/mmCIF files** — use FoldComp binary format (3× better compression than gzip PDB).
- Contact maps (sparse, threshold 8 Å Cβ distance) are ~10–50 KB per protein vs ~1 MB for PDB; store only contact maps for the working set.
- Implement an LRU disk cache with configurable size limit (default: 10 GB). Evict least-recently-used contact maps when limit is reached.
- For shared installations (HPC), maintain a shared read-only contact map store on a network filesystem; personal runs write only prediction outputs locally.

### 3.4 Strategies for Novel Microbial Targets

Rather than predicting structures for novel targets, the pipeline exploits **homology transfer** within the metagenomics community:

- **Cluster-and-annotate**: Cluster 200K UHGP proteins at 50% identity with MMseqs2 Linclust (completes in minutes on a laptop). Annotate one representative per cluster; propagate GO terms to members. This reduces the effective inference problem to ~20–40K proteins.
- **ESMAtlas lookup**: The ESM Metagenomic Atlas (Meta AI, 2023) provides predicted structures for >617M metagenomic sequences with precomputed ESM2 embeddings. Many novel UHGP proteins will find matches here.
- **Transitive annotation confidence**: When annotation is propagated from a cluster representative, flag it with `PROPAGATED` evidence code and the representative's sequence identity. This is analogous to IEA (Inferred from Electronic Annotation) in the GO evidence hierarchy and enables downstream filtering.

---

## 4. Inference Optimization for 200K+ Proteins

### 4.1 Current Bottleneck

The original DeepFRI uses TensorFlow's eager execution, which has high per-protein overhead (model load, graph construction) and no dynamic batching. Processing 200K proteins sequentially would take days on CPU.

### 4.2 ONNX Runtime Conversion

Metagenomic-DeepFRI already provides ONNX-converted weights achieving 2–12× speedup over TF inference. The plan adopts and extends this:

- Export all four ontology models (MF, BP, CC, EC) to ONNX format with `tf2onnx`.
- Use ONNX Runtime with:
  - `CUDAExecutionProvider` when GPU available (auto-detected).
  - `CPUExecutionProvider` with parallel execution threads otherwise.
- Enable ONNX Runtime's graph optimizations: constant folding, operator fusion, memory planning.

### 4.3 Dynamic Batching

Proteins vary in length (and thus contact map size). Implement length-bucketed batching:

```
Bucket 0:  length ≤ 200  → batch_size=64
Bucket 1:  201–500       → batch_size=32
Bucket 2:  501–1000      → batch_size=16
Bucket 3:  >1000         → batch_size=8
```

For the sequence-only CNN path, fixed-length padding and batch sizes up to 256 are feasible.

### 4.4 Parallelism Strategy

```
Main Process
 ├── Preprocessing workers (N CPU cores)
 │    ├── MMseqs2 search (shared memory DB)
 │    ├── Contact map extraction (FoldComp)
 │    └── Sequence encoding (LSTM embeddings)
 └── Inference workers
      ├── GPU worker(s): GCN batch inference
      └── CPU worker(s): CNN fallback inference
```

Use Python `multiprocessing` with a queue-based producer/consumer pattern. The preprocessing is I/O and CPU bound; inference is GPU/CPU bound — these are naturally parallel.

### 4.5 Checkpoint and Resume

Processing 200K proteins can fail partway through. Implement a simple SQLite progress database:

```sql
CREATE TABLE progress (
    protein_id TEXT PRIMARY KEY,
    status TEXT,  -- 'pending'|'done'|'failed'
    model_branch TEXT,
    timestamp INTEGER
);
```

On restart, skip proteins with `status='done'`. This enables safe interruption and resumption.

### 4.6 Performance Targets

| Configuration | Hardware | Estimated Throughput | Time for 200K |
|---|---|---|---|
| Minimal (laptop) | CPU only, 8 cores | 200–500 proteins/hr (CNN), 50–100/hr (GCN) | 2–5 days (CNN) |
| Standard | 16-core workstation, GPU | 2,000–5,000 proteins/hr | 1–4 hours |
| HPC node | 64 cores + A100 | 20,000–50,000 proteins/hr | 15–45 minutes |

Note: With cluster-and-annotate strategy (Section 3.4), the effective inference load reduces to ~20K proteins, cutting times by ~10×.

---

## 5. CLI and Packaging Design for Biologist End-Users

### 5.1 Installation

```bash
pip install deepfri-meta          # PyPI; pulls ONNX runtime, MMseqs2 binary, FoldComp
deepfri-meta setup                # Downloads model weights + Swiss-Prot FoldComp DB (3 GB)
deepfri-meta setup --large        # Also downloads ESMAtlas HQ (114 GB) for better coverage
```

Distribute via:
- **PyPI**: Primary distribution channel. Tested on Python 3.11+.
- **Bioconda**: For conda users (common in bioinformatics). Automatic dependency resolution.
- **Docker/Singularity**: For HPC environments. Publish containers to Docker Hub and GitHub Container Registry with pinned dependency versions.

### 5.2 Core CLI Design

Following the EggNOG-mapper UX convention:

```bash
# Minimal run (laptop-friendly, sequence-only)
deepfri-meta annotate -i my_proteins.faa -o results/

# With structure lookup (recommended)
deepfri-meta annotate -i my_proteins.faa -o results/ \
  --db alphafold-swissprot

# Full run on HPC
deepfri-meta annotate -i uhgp.faa -o results/ \
  --db esmatlas-hq \
  --ontology mf bp cc ec \
  --threads 32 --gpu \
  --saliency \
  --min-score 0.3
```

### 5.3 CLI Design Principles

- **Progressive disclosure**: Sensible defaults for everything; advanced options behind `--advanced` flag group or documented in `--help-full`.
- **Clear progress reporting**: tqdm progress bars with ETA; log file written to `results/run.log`.
- **Informative errors**: When a FASTA header is malformed or a required database is missing, print an actionable message — not a Python traceback.
- **Dry-run mode**: `--dry-run` shows what would be executed without running, useful for HPC job submission sizing.
- **Resource auto-detection**: Automatically detect available CPU cores and GPU memory; set thread counts and batch sizes accordingly. Print detected configuration at startup.

### 5.4 Output Files

```
results/
├── annotations.tsv          # Main output: protein_id, go_term, score, evidence, ...
├── annotations.gff3         # GFF3 format for genome browser integration
├── saliency/                # Per-protein residue importance (if --saliency)
│   └── {protein_id}_mf.json
├── clusters.tsv             # Cluster membership (if clustering was applied)
├── structure_lookup.tsv     # Which proteins got GCN vs CNN treatment
└── run.log                  # Full run log with checksums
```

**annotations.tsv columns** (EggNOG-mapper compatible where overlapping):

| Column | Description |
|---|---|
| `query` | Protein identifier |
| `go_term` | GO accession (e.g., GO:0003824) |
| `go_name` | GO term name |
| `ontology` | mf / bp / cc |
| `score` | Prediction confidence (0–1) |
| `model_branch` | GCN or CNN |
| `evidence_code` | DIRECT / PROPAGATED / CLUSTER |
| `structure_source` | Database hit accession or NONE |
| `structure_identity` | Sequence identity to structure source |
| `saliency_file` | Path to saliency JSON (if computed) |

---

## 6. Interpretability: Making GCN Predictions Biologically Meaningful

### 6.1 The Interpretability Problem

Biologists distrust opaque AI scores. Two layers of skepticism must be addressed:

1. **Does the score reflect biology?** — Is the GO term assignment biologically defensible?
2. **What does the model see?** — Which residues drive the prediction?

Recent analysis (arXiv 2512.00642, 2025) reveals important caveats in DeepFRI's GradCAM: the model sometimes prioritizes structurally important residues over functionally critical ones, and the activation maps show low sparsity (many residues flagged as important). This must be communicated clearly to users.

### 6.2 Multi-Method Saliency (GradCAM + Excitation Backpropagation)

Compute two independent saliency methods and report agreement:

- **GradCAM** (gradient-weighted Class Activation Maps): Standard DeepFRI implementation.
- **Excitation Backpropagation**: Alternative attribution that flows contribution backward through the network.

Only residues ranked in the top quartile by **both** methods are reported as "high-confidence functional residues." Disagreements are flagged in the output, alerting the user that the model is uncertain about which residues matter.

### 6.3 Cross-Validation Against Known Functional Annotations

For UHGP proteins with UniProt entries or known InterPro domain matches:
- Map predicted high-importance residues to known active sites, binding sites, or conserved domain positions from InterPro.
- Report overlap fraction: "4/6 predicted key residues overlap with InterPro active site annotation."
- This gives a biologist immediate biological context without manual literature search.

### 6.4 Confidence Calibration

DeepFRI raw scores are not well-calibrated probabilities. Apply Platt scaling or isotonic regression calibration (trained on a held-out validation set with experimentally verified GO terms) to convert raw scores to calibrated confidence values. Report both raw and calibrated scores.

Recommend user-facing thresholds based on calibration analysis:

| Score | Recommendation |
|---|---|
| ≥ 0.5 | High confidence — use for downstream analysis |
| 0.3–0.5 | Moderate confidence — verify with orthogonal evidence |
| < 0.3 | Low confidence — treat as hypothesis only |

### 6.5 Biological Context in Output

For every predicted GO term, include in the output:
- GO term definition (from the GO ontology OBO file, bundled).
- Parent GO terms in the hierarchy (one level up).
- Link to QuickGO for manual review.
- For enzyme predictions (EC numbers): KEGG reaction link.

### 6.6 PyMOL/ChimeraX Visualization Export

When `--saliency` is enabled and a structure was used (GCN path), generate:
- A PyMOL `.pml` script that colors residues by saliency score on the structure.
- A ChimeraX `.cxc` script equivalent.

This lets a biologist open the structure and immediately see which residues the model flagged, enabling rapid visual verification.

### 6.7 Honest Communication of Limitations

The CLI output and documentation must explicitly state:
- GradCAM highlights structurally important residues, which may not always be functionally critical.
- Sequence-only (CNN) predictions have lower specificity than structure-based (GCN) predictions.
- Propagated cluster annotations inherit uncertainty from the representative protein.
- Novel proteins with <30% sequence identity to any database entry have the highest uncertainty.

---

## 7. Integration with Existing Bioinformatics Annotation Workflows

### 7.1 Standard Input/Output Compatibility

| Tool | Integration Strategy |
|---|---|
| EggNOG-mapper | Compatible TSV columns (query, GO terms, score); `--eggnog-compat` flag adds COG/KEGG cols |
| HUMAnN3 | Gene family table format; `--humann-compat` produces `genefamilies.tsv` |
| Prokka | GFF3 output importable as additional annotation |
| DRAM | TSV compatible with DRAM annotation DB conventions |
| Anvi'o | `anvi-import-functions` compatible TSV |

### 7.2 Snakemake Module

Provide a ready-to-use Snakemake module (`deepfri_meta.smk`) that can be included in existing pipelines:

```python
# In user's Snakefile:
module deepfri_meta:
    snakefile: "https://github.com/org/deepfri-meta/rules/deepfri_meta.smk"
    config: config

use rule * from deepfri_meta as deepfri_meta_*

rule all:
    input:
        rules.deepfri_meta_annotate.output.annotations
```

The module handles resource allocation, GPU detection, and checkpoint/resume automatically.

### 7.3 Nextflow DSL2 Module

Provide a Nextflow module for nf-core-compatible pipelines:

```groovy
include { DEEPFRI_ANNOTATE } from './modules/deepfri/annotate'

workflow {
    proteins_ch = Channel.fromPath(params.proteins)
    DEEPFRI_ANNOTATE(proteins_ch, params.deepfri_db)
}
```

### 7.4 CWL Tool Definition

For Galaxy and CWL-based platforms, provide a CWL tool description enabling use via workflow orchestrators without command-line expertise.

### 7.5 Modularity: Protein-Protein Interaction Extension

The architecture is designed for future extension to PPI-based features:

- The GCN input layer accepts an adjacency matrix representing amino acid contacts. This can be extended to accept **inter-protein** contact maps for protein complexes, enabling function prediction from interaction context.
- The LSTM embeddings can be concatenated with partner protein embeddings before the GCN layers.
- A dedicated `--ppi-mode` flag and corresponding model weights (requiring retraining) will activate this path.
- The modular data ingestion layer (Section 3) already supports multi-chain PDB/mmCIF inputs; contact map construction for complexes is a straightforward extension.

---

## 8. Testing and Validation Approach

### 8.1 Unit Tests

Test each pipeline stage independently:
- **Input validation**: Malformed FASTA, oversized sequences, binary injection attempts.
- **Contact map extraction**: Known-good PDB → verify distances against published values.
- **ONNX inference**: Compare ONNX vs TensorFlow outputs on 100 benchmark proteins; assert max absolute difference < 1e-4.
- **Clustering**: Verify that cluster representatives cover 99%+ of input sequences at the chosen threshold.
- **Output format**: Validate TSV column counts, GO term format (GO:XXXXXXX), score ranges [0,1].

### 8.2 Integration Tests

Run the full pipeline on:
- **Tiny set** (10 proteins): Human glutathione S-transferase, lysozyme, and other proteins with well-characterized GO terms and PDB structures. Verify correct GO terms appear with score > 0.5.
- **Medium set** (1,000 proteins): Random sample from UHGP50. Verify ≥99% annotation coverage. Compare MF GO term assignment to eggNOG; assert ≥65% concordance.
- **Stress test** (10,000 proteins): Verify checkpoint/resume works after simulated interruption. Verify no memory leaks over long runs.

### 8.3 Benchmark Against Gold Standard

Use the CAFA (Critical Assessment of Functional Annotation) benchmark sets:
- **CAFA3 benchmark proteins** with experimentally verified GO terms assigned after the DeepFRI training cutoff.
- Compute Fmax (protein-centric F-measure), AUPR (area under precision-recall), and Smin.
- Compare against published DeepFRI numbers to confirm no regression from the scalability modifications.

### 8.4 Calibration Validation

On a held-out set of 5,000 SwissProt proteins with experimental GO annotations:
- Plot calibration curves for each ontology.
- Compute Expected Calibration Error (ECE).
- Verify that the recommended thresholds (Section 6.4) achieve ≥80% precision at ≥0.5.

### 8.5 Reproducibility Tests

- **Determinism**: Same input → same output across two independent runs (including seed control for any stochastic steps).
- **Cross-platform**: Run on macOS M2, Linux x86 CPU-only, Linux x86 with CUDA. Assert annotation outputs are identical (within floating-point tolerance for scores).
- **Container reproducibility**: Verify Docker and Singularity container outputs match native installation outputs.

### 8.6 Performance Regression Tests

Automated CI benchmark (GitHub Actions, triggered weekly):
- Time the full pipeline on the 1,000-protein integration test set.
- Alert if runtime increases >20% vs baseline.
- Report memory peak usage.

---

## 9. Resource Requirements and Hardware Configuration

### 9.1 Minimal Configuration (Laptop, No GPU)

| Resource | Requirement |
|---|---|
| CPU | Any modern x86-64 or ARM64 (Apple M-series) |
| RAM | 8 GB minimum; 16 GB recommended |
| Disk | 5 GB (models + Swiss-Prot FoldComp DB) |
| Python | 3.11+ |
| GPU | None required |

**Performance**: ~200–500 proteins/hr on CNN path; ~50–100/hr on GCN path. For 200K proteins using cluster-and-annotate (reducing to ~20K effective), expect 2–4 days CPU-only.

**Recommended laptop workflow**:
```bash
deepfri-meta annotate -i uhgp.faa -o results/ \
  --cluster 0.9 \       # Cluster first; reduces inference load ~10×
  --db swissprot \      # Small DB, fits on laptop
  --threads $(nproc)    # Use all cores
```

### 9.2 Standard Workstation (16 cores + GPU)

| Resource | Requirement |
|---|---|
| CPU | 16+ cores |
| RAM | 32 GB |
| Disk | 120 GB (models + ESMAtlas HQ FoldComp DB) |
| GPU | NVIDIA with ≥8 GB VRAM (RTX 3080 or better) |
| CUDA | 11.8+ |

**Performance**: 2,000–5,000 proteins/hr. Full 200K run in 1–4 hours with clustering.

### 9.3 HPC Node

| Resource | Requirement |
|---|---|
| CPU | 64+ cores |
| RAM | 256 GB |
| Disk | 1.5 TB (full AlphaFold TrEMBL + ESMAtlas) |
| GPU | NVIDIA A100 (80 GB) or equivalent |
| Network | Shared FoldComp DB on NFS |

**Performance**: 20,000–50,000 proteins/hr. Full 200K run in 15–45 minutes.

**HPC-specific features**:
- SLURM job submission template included.
- MPI-aware MMseqs2 search across nodes for largest DB.
- Singularity container for environment isolation.

---

## 10. Security, Confidentiality, and Data Integrity

### 10.1 Threat Model

DeepFRI at metagenomics scale processes clinical microbiome samples, which may contain patient-identifiable information. The pipeline also downloads large external databases and model weights. Key threat actors:

- **Malicious input files**: Crafted FASTA files designed to exploit parsing vulnerabilities.
- **Compromised upstream dependencies**: Poisoned PyPI packages, tampered model weights, or modified FoldComp databases.
- **Unauthorized access to clinical data**: Patient microbiome samples processed on shared compute infrastructure.
- **Integrity attacks on model weights**: Modified weights could bias GO term predictions, affecting clinical decision support downstream.

### 10.2 Input Validation and Sanitisation

**CRITICAL — unvalidated FASTA parsing is a known attack surface.**

- Enforce maximum sequence length (default: 5,000 amino acids; configurable).
- Enforce maximum file size (default: 500 MB; configurable).
- Validate that all characters in sequences are valid IUPAC amino acid codes. Reject sequences containing non-standard characters silently or with a warning.
- **FASTA header injection risk**: FASTA headers are passed to filenames, log messages, and database queries. Strip or escape all non-alphanumeric characters (except `|`, `_`, `.`) from headers before use. Use parameterized database queries — never string-interpolate headers into SQL or shell commands.
- **Path traversal**: Validate that output paths do not escape the specified output directory (e.g., headers containing `../`).
- Implement a configurable maximum number of proteins per run to prevent resource exhaustion attacks.

### 10.3 Model Weight Integrity

Downloaded model weights must be verified before use:

```bash
# Manifest file published alongside weights
deepfri-meta verify-models --weights-dir /path/to/weights
# Checks SHA-256 hashes of all weight files against signed manifest
```

- Publish SHA-256 checksums for all model files in a signed `MANIFEST.json` (signed with a project GPG key, public key in the repository).
- The `setup` command verifies checksums after download and refuses to proceed if they do not match.
- Do not silently accept weight files that fail verification — this is a hard failure, not a warning.
- For HPC shared installations, set model weight directories to read-only (`chmod 444`) after verified installation to prevent tampering.

### 10.4 Database Integrity

FoldComp databases sourced from external providers (AlphaFold, Meta AI):

- Verify downloaded databases against published checksums where available (AlphaFold DB provides MD5 checksums).
- For custom institutional databases: require administrators to sign the database manifest with GPG before use.
- Do not execute any code embedded in structure files (FoldComp binary format is a data format, not executable — verify this assumption for each FoldComp library release).

### 10.5 Dependency Supply Chain Security

- Pin all dependency versions in `pyproject.toml` with exact version constraints.
- Publish a `requirements.txt` with full dependency tree and hashes (`pip hash`).
- Use `pip-audit` in CI to scan for known vulnerabilities in dependencies.
- Do not execute post-install scripts from third-party packages; audit the dependency tree for malicious install hooks.
- Provide a Software Bill of Materials (SBOM) in SPDX format with each release.

### 10.6 Clinical Data Confidentiality

When processing clinical microbiome samples:

- **Data never leaves the local compute environment** — all inference runs locally (no cloud API calls, no telemetry).
- Explicitly document in the README and CLI help that the tool does not transmit sequences externally.
- Provide a `--no-network` flag that disables all outbound connections after initial setup (database downloads only happen during setup).
- Log files may contain protein identifiers — if those identifiers map to patient samples, log files inherit the same data classification as the input. Document this clearly.
- For shared HPC environments: recommend that clinical data runs use dedicated project directories with access controls enforced by the HPC administrator, not by the tool itself. The tool does not implement its own authentication.

### 10.7 Authentication and Access Controls

The tool is a CLI application, not a service — it does not provide authentication. However:

- **Shared database access**: Recommend filesystem-level permissions for shared FoldComp databases (group-readable, not world-readable). Provide documentation on setting appropriate permissions.
- **Model weight access**: Same as above — use filesystem permissions.
- **Audit logging**: Every run writes a structured log (`run.log`) including: input file hash, model weight hashes, database version used, start/end timestamps, and number of proteins processed. This enables accountability (who ran what, when, on what data).
- **No privileged execution**: The tool must never require `sudo` or elevated privileges. Document this explicitly. Any installation step requiring root (e.g., system-wide binary installation) should be optional and clearly explained.

### 10.8 Accountability and Auditability

For regulatory compliance (e.g., clinical research, GDPR):

- The `run.log` functions as a run-level audit record. Include: input file SHA-256, model version, database version, all parameters used, and output file paths.
- Provide a `--audit-log` option to write a JSON-structured audit record suitable for import into laboratory information systems.
- Model version is embedded in the output TSV header as a comment line, ensuring predictions are always traceable to the specific model and database used.

### 10.9 Missing Access Controls — Flagged Gaps

The following are **not implemented by this tool** and must be addressed at the infrastructure level:

1. **No user authentication**: The tool relies entirely on OS-level user identity. In shared compute environments, ensure jobs run under appropriate user accounts.
2. **No encryption at rest**: Protein sequences and predictions are stored as plaintext. If clinical data, encrypt at the filesystem level (e.g., LUKS for Linux, FileVault for macOS).
3. **No encryption in transit for database downloads**: FoldComp databases are downloaded over HTTPS where the provider supports it (AlphaFold: HTTPS; verify for ESMAtlas). Do not use HTTP mirrors for database downloads.
4. **No role-based access control**: The tool does not distinguish between analysts who should only read results and administrators who manage databases. Enforce this at the OS/HPC level.
5. **Shared HPC log exposure**: Run logs written to shared filesystems may expose protein identifiers to other users. Set `umask 077` in HPC submission scripts when processing sensitive data.

---

## 11. Implementation Roadmap

### Phase 1 — Foundation (Weeks 1–4)

- [ ] Fork and audit Metagenomic-DeepFRI codebase; identify ONNX conversion quality and test coverage.
- [ ] Implement input validation and sanitisation layer.
- [ ] Set up model weight integrity checking (SHA-256 + signed manifest).
- [ ] Write unit tests for all existing pipeline stages.
- [ ] Package as `deepfri-meta` on TestPyPI; verify `pip install` works on macOS and Linux.

### Phase 2 — Scale (Weeks 5–8)

- [ ] Implement MMseqs2 cluster-and-annotate workflow.
- [ ] Implement dynamic batching and length-bucketed inference.
- [ ] Implement checkpoint/resume with SQLite progress tracking.
- [ ] Add FoldComp LRU disk cache.
- [ ] Benchmark on 10K UHGP proteins; tune batch sizes and thread counts.
- [ ] Publish Docker and Singularity containers.

### Phase 3 — Interpretability (Weeks 9–11)

- [ ] Implement dual-method saliency (GradCAM + Excitation Backpropagation).
- [ ] Implement confidence calibration (Platt scaling) on SwissProt validation set.
- [ ] Implement InterPro active-site overlap annotation.
- [ ] Add PyMOL/ChimeraX export scripts.
- [ ] Add GO term context (definitions, parent terms, links) to output.

### Phase 4 — Integration and Validation (Weeks 12–14)

- [ ] Release Snakemake and Nextflow module wrappers.
- [ ] Validate on CAFA3 benchmark; confirm no Fmax regression vs published DeepFRI.
- [ ] Run full 200K UHGP annotation; report coverage, concordance with eggNOG, and runtime.
- [ ] Complete security audit: run `pip-audit`, test FASTA injection scenarios, verify checksum enforcement.
- [ ] Publish SBOM and documentation.

### Phase 5 — Hardening and Release (Weeks 15–16)

- [ ] Set up CI/CD: automated tests on every PR, weekly performance regression benchmarks.
- [ ] Publish to PyPI and Bioconda.
- [ ] Write user-facing documentation (ReadTheDocs): installation, quick-start, result interpretation, FAQ, security notes.
- [ ] Announce on Biostars, SeqAnswers, and relevant Slack/Discord communities.

---

## 12. Key Dependencies and Technology Choices

| Component | Choice | Rationale |
|---|---|---|
| ML inference | ONNX Runtime | 2–12× faster than TF; GPU/CPU auto; no TF installation required |
| Sequence search | MMseqs2 | 10,000× faster than BLAST; handles billion-sequence DBs |
| Structure DB | FoldComp | 3× better compression than gzip PDB; MMseqs2-compatible |
| Structure alignment | PyOpal | Optimal local alignment with Smith-Waterman; SIMD-optimised |
| Workflow manager | Snakemake (primary) + Nextflow (secondary) | Wide adoption in metagenomics; Python-native for Snakemake |
| Package distribution | PyPI + Bioconda + Docker | Maximises reach across user communities |
| Progress tracking | SQLite | Zero-dependency; embedded; supports concurrent readers |
| Testing | pytest + pytest-benchmark | Standard Python testing; CI integration straightforward |
| Container | Docker + Singularity | Docker for workstations; Singularity for HPC |

---

## 13. Open Questions and Risks

1. **UHGP structure coverage**: The fraction of 200K UHGP proteins that will find a match in AlphaFold + ESMAtlas is unknown. Empirical measurement in Phase 2 will determine how many fall back to CNN-only. If >50% require CNN, Fmax will be lower than GCN-based benchmarks suggest.

2. **FoldComp database freshness**: AlphaFold v4 and ESMAtlas v2 are the current releases. The pipeline should version-pin databases and include update checks.

3. **ONNX model parity**: The ONNX conversion of the GCN layers must be validated carefully; GCN architectures with variable-size adjacency matrices require careful handling in ONNX's export graph. If parity cannot be achieved, TorchScript export of a PyTorch reimplementation is an alternative.

4. **Interpretability limitations**: As documented in recent literature, GradCAM on DeepFRI does not always highlight functionally critical residues. The plan mitigates this with dual-method validation and honest reporting, but users must be aware that saliency maps are hypotheses, not ground truth.

5. **Clinical use caution**: This tool provides functional annotation for research purposes. It is not validated as a clinical diagnostic tool and must not be used as such without independent validation.

---

## References

- Gligorijević et al. (2021). Structure-based protein function prediction using graph convolutional networks. *Nature Communications*. https://www.nature.com/articles/s41467-021-23303-9
- Maranga et al. (2023). Comprehensive Functional Annotation of Metagenomes and Microbial Genomes Using a Deep Learning-Based Method. *mSystems*. https://pmc.ncbi.nlm.nih.gov/articles/PMC10134832/
- Metagenomic-DeepFRI GitHub. https://github.com/bioinf-mcb/Metagenomic-DeepFRI
- Metagenomic-DeepFRI Documentation. https://metagenomic-deepfri.readthedocs.io/en/latest/
- Kim et al. (2023). Foldcomp: a library and format for compressing and indexing large protein structure sets. *Bioinformatics*. https://pmc.ncbi.nlm.nih.gov/articles/PMC10085514/
- Lin et al. (2023). Evolutionary-scale prediction of atomic-level protein structure with a language model. *Science*. https://www.science.org/doi/10.1126/science.ade2574
- Steinegger & Söding (2017). MMseqs2 enables sensitive protein sequence searching for massive datasets. *Nature Biotechnology*. https://www.nature.com/articles/nbt.3988
- DeepFRI Demystified: Interpretability vs. Accuracy in AI Protein Function Prediction (2025). arXiv. https://arxiv.org/html/2512.00642
- UHGP catalog: Almeida et al. (2021). A unified catalog of 204,938 reference genomes from the human gut microbiome. *Nature Biotechnology*. https://www.nature.com/articles/s41587-020-0603-3
- AlphaFold Database (2024). https://alphafold.ebi.ac.uk/
- ESM Metagenomic Atlas. https://esmatlas.com/about
