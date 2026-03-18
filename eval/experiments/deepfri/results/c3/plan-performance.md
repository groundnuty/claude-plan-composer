# Plan

# Scalability Plan: DeepFRI at Metagenomics Scale — Annotating 200K UHGP Proteins

**Date:** 2026-03-18
**Target:** 200,000 proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog
**Scope:** Performance, scalability, interpretability, usability, and integration

---

## 1. Executive Summary

DeepFRI is a Graph Convolutional Network (GCN) that predicts protein Gene Ontology (GO) terms from sequence features (via a pre-trained LSTM language model) combined with protein 3D contact maps. Running it at metagenomics scale on 200K gut-microbiome proteins requires solving six interdependent problems: structure coverage for novel proteins, storage efficiency, inference throughput, packaging for non-expert users, prediction interpretability, and integration with standard bioinformatics workflows.

The solution presented here is a layered, hardware-adaptive pipeline named **mDeepFRI-scale** (building on the existing `Metagenomic-DeepFRI` codebase). It uses a tiered structure strategy, ONNX-accelerated inference, a biologist-facing CLI, and Grad-CAM residue-level interpretability — all deployable from a laptop to an HPC cluster.

A critical starting point: Metagenomic-DeepFRI (bioinf-mcb/Metagenomic-DeepFRI) already addresses several of these problems (ONNX conversion, FoldComp integration, MMseqs2 search, CNN fallback). This plan quantifies its limitations at 200K scale and specifies the engineering work needed to close the remaining gaps.

---

## 2. Understanding the Existing Architecture

### 2.1 DeepFRI Model Architecture

The original DeepFRI (flatironinstitute/DeepFRI, v1.0) uses:
- **LSTM encoder**: Pre-trained on UniProt sequences in a self-supervised manner; produces per-residue embeddings of dimension 512.
- **GCN layers (3×)**: Aggregate structural neighborhood information via the protein's contact map (binary matrix of residue-residue distances < 10 Å). Each layer applies graph convolution followed by global max pooling.
- **CNN branch**: Processes sequence embeddings without structural input; used as fallback when no structure is available.
- **Output layer**: Multi-label sigmoid for GO term prediction (Molecular Function, Biological Process, Cellular Component) and optionally Enzyme Commission (EC) numbers.
- **Grad-CAM**: Class activation maps at the residue level — already implemented in the original code.

DeepFRI v1.1 (bioinf-mcb/DeepFRI) retrains the GCN on AlphaFold2 predicted structures + UniProt GO annotations, extending coverage dramatically. The CNN component was not retrained in v1.1.

### 2.2 Existing Metagenomic-DeepFRI Pipeline

The `bioinf-mcb/Metagenomic-DeepFRI` package already solves several scaling issues:
1. **Structure lookup**: MMseqs2 queries against FoldComp-compressed databases (AlphaFold, ESMFold, PDB).
2. **Structure transfer**: Contact maps are aligned from the best-matching database hit to the query sequence using PyOpal.
3. **CNN fallback**: When sequence identity to any database hit is <50%, the CNN-only branch runs.
4. **ONNX inference**: TF models converted to ONNX; CUDA used if available, CPU otherwise.
5. **Reported speedup**: 2–12× over vanilla DeepFRI.

**Remaining gaps at 200K scale** (detailed in Section 5):
- No chunked/parallel processing of large FASTA inputs
- No persistent model server (model reloaded per job)
- No confident batching strategy with resource-aware sizing
- No structured output compatible with downstream tools (GFF3, TSV with eggNOG columns)
- No CLI suitable for biologists (no pip-installable single command)
- No documented performance targets or SLA

---

## 3. Scale Target Analysis

### 3.1 UHGP Catalog Context

The UHGP catalogs are clustered at multiple identity thresholds:
- **UHGP-100**: 170.6M protein sequences
- **UHGP-95**: 20.2M sequences
- **UHGP-90**: 13.9M sequences
- **UHGP-50**: 4.7M sequences (representative set)

**200K proteins** represents a typical sub-catalog (e.g., a filtered set by abundance, novelty, or taxonomic origin). At UHGP-50 diversity, ~40% of sequences lack functional annotations (based on published catalog statistics) — making DeepFRI particularly valuable for this unannotated tail.

### 3.2 Structure Coverage Estimate

Based on the UHGP catalog and AlphaFold/ESMFold database sizes:
- ~60–70% of gut microbiome proteins have a structural homolog in AlphaFold DB or ESM Metagenomic Atlas at ≥50% sequence identity.
- ~30–40% will require CNN-only (sequence) prediction.
- <5% may be uncharacterized enough to benefit from de novo structure prediction (not recommended at scale; see Section 4.1).

---

## 4. Architecture: Handling Proteins Without Structures

### 4.1 Tiered Structure Strategy

The pipeline assigns each input protein to one of three tiers based on structure availability:

```
Input FASTA (200K proteins)
         │
         ▼
┌─────────────────────────────────────────┐
│  Tier 1: Structure Database Lookup      │
│  Tool: MMseqs2 → FoldComp databases     │
│  Threshold: ≥50% sequence identity      │
│  Coverage: ~60–70% of queries           │
│  Output: Contact map (from aligned hit) │
└─────────────┬──────────────────────────┘
              │ No hit ≥50%
              ▼
┌─────────────────────────────────────────┐
│  Tier 2: ESM2 Embedding + CNN Branch    │
│  Tool: esm2_t33_650M_UR50D embeddings   │
│  Coverage: remaining ~30–40%            │
│  Output: Sequence-only GO predictions   │
└─────────────┬──────────────────────────┘
              │ High novelty (optional)
              ▼
┌─────────────────────────────────────────┐
│  Tier 3: On-demand ESMFold (disabled    │
│  by default; opt-in flag --fold-novel)  │
│  Threshold: user-defined novelty score  │
│  Coverage: top-N most novel proteins    │
│  Output: Predicted structure → GCN      │
└─────────────────────────────────────────┘
```

**Tier 1 — Structure Database Lookup:**
- Databases searched (in order): AlphaFold DB (compressed with FoldComp, 1.1 TB for TrEMBL), ESM Metagenomic Atlas (~15 TB compressed; use subset for gut taxa), PDB-FoldComp.
- For gut microbiome specifically: maintain a curated **UHGP-FoldComp** database built from AlphaFold predictions of UHGP representative sequences (~50–100 GB compressed).
- Contact maps are aligned from the hit structure to the query using PyOpal (optimal local alignment); gaps in the alignment are handled by masking in the GCN adjacency matrix.
- Identity threshold of 50% is a pragmatic cutoff (Metagenomic-DeepFRI finding: "the sequence branch of the model has the largest weight," so structural misalignments at 50% identity have minimal impact).

**Tier 2 — CNN / Sequence-Only Branch:**
- The CNN branch of DeepFRI already exists. The key upgrade is replacing the original LSTM-only encoder with **ESM-2 embeddings** (esm2_t33_650M_UR50D, 33-layer transformer, 650M parameters) for Tier 2 proteins.
- ESM-2 embeddings can be batch-computed at ~500 proteins/minute on CPU or ~5,000/minute on a single A100. They capture evolutionary context without alignment.
- Decision: cache ESM-2 embeddings to disk (HDF5 format, ~4 KB per protein at 1024-dim) to avoid recomputation across runs.

**Tier 3 — On-demand ESMFold (opt-in):**
- Disabled by default. Only appropriate for HPC/GPU environments and small protein sets (< 10K).
- ESMFold is ~10× faster than AlphaFold2 and runs without MSA, making it feasible for novel protein subsets.
- Gate: enable only if `--fold-novel` flag is passed AND GPU VRAM ≥ 16 GB.
- Do NOT compute structures for all 200K proteins de novo — this would require ~55–60 GPU-hours on a single A100 (at ~1 protein/second for average 300 aa) and is unnecessary given Tier 1 coverage.

### 4.2 Structure Database Management

**FoldComp as the storage layer:**
- FoldComp achieves ~7.7 KB per structure with 0.08 Å backbone RMSD reconstruction error.
- Compression speed: ~0.003 s/structure; decompression: ~0.006 s/structure.
- The compressed AlphaFold TrEMBL database is ~1.1 TB; a gut-microbiome-specific subset (~1M representative proteins) is ~8 GB.
- Strategy: distribute a **pre-built UHGP-FoldComp database** (~50 GB) as a downloadable artifact. On first run, `mdeepfri download-db` fetches and validates it.
- For laptop users: provide a **lightweight database** (UHGP-50 representatives + PDB-seqres, ~5 GB) with lower structure hit rates.

---

## 5. Inference Optimization

### 5.1 ONNX Conversion and Runtime

The existing Metagenomic-DeepFRI already converts DeepFRI weights to ONNX. The following additional steps are needed:

**Conversion:**
```python
import tf2onnx
# GCN model
tf2onnx.convert.from_saved_model(gcn_model_dir, opset=17, output_path="deepfri_gcn.onnx")
# CNN model
tf2onnx.convert.from_saved_model(cnn_model_dir, opset=17, output_path="deepfri_cnn.onnx")
```

**Runtime configuration by hardware tier:**

| Hardware | ONNX Provider | Expected speedup over TF |
|----------|---------------|--------------------------|
| Laptop (no GPU) | CPUExecutionProvider + thread tuning | 2–4× |
| Workstation (CUDA) | CUDAExecutionProvider | 5–12× |
| HPC (A100/H100) | CUDAExecutionProvider + TensorRT | 10–20× |

**Quantization (laptop optimization):**
- Apply dynamic INT8 quantization to the LSTM encoder layers (which dominate CPU inference):
```python
from onnxruntime.quantization import quantize_dynamic
quantize_dynamic("deepfri_gcn.onnx", "deepfri_gcn_int8.onnx", weight_type=QuantType.QInt8)
```
- Expected additional speedup: 1.5–2× on CPU with <2% accuracy loss on GO term F1.

### 5.2 Batching Strategy

**GCN batching challenge:** Proteins have variable-length contact maps. Naïve padding to the longest sequence in a batch wastes memory quadratically.

**Solution — Length-bucketed batching:**
1. Sort input proteins by sequence length.
2. Group into buckets of ±50 residues.
3. Pad within each bucket to the maximum length in the bucket.
4. Process buckets as batches.

**Batch size guidelines:**

| Hardware | GCN Batch Size | CNN Batch Size | Max Protein Length |
|----------|---------------|---------------|-------------------|
| Laptop (8 GB RAM) | 8 | 64 | 500 aa |
| Workstation (16 GB RAM, 8 GB VRAM) | 32 | 256 | 800 aa |
| HPC node (64 GB RAM, 40 GB VRAM) | 128 | 1024 | 1500 aa |

**Memory model:**
- GCN contact map (L × L float32): 500 aa → 1 MB, 1000 aa → 4 MB per protein.
- Residue features (L × 512 float32): 500 aa → 1 MB per protein.
- Peak batch memory ≈ `batch_size × (L² + L×512) × 4 bytes`.
- Auto-detect: the CLI measures available RAM/VRAM at startup and selects batch size automatically.

### 5.3 Parallelism

**CPU parallelism (laptop/workstation):**
- MMseqs2 search: multi-threaded (use all available cores, default `-threads auto`).
- ONNX inference: use `OrtSessionOptions.intra_op_num_threads = N_CPU / 2`.
- Python-level: use `multiprocessing.Pool` for preprocessing (contact map alignment) with N_CPU workers.

**GPU parallelism (HPC):**
- Use CUDA streams to overlap data transfer and inference.
- For multi-GPU nodes: distribute protein batches across GPUs using `torch.multiprocessing` (one process per GPU, no gradient computation needed).
- ONNX Runtime's IOBinding API eliminates host-device memory copies in the inference loop.

**HPC job parallelism:**
- Split 200K proteins into chunks of 10K per SLURM job.
- Submit 20 jobs in parallel (embarrassingly parallel; proteins are independent).
- Merge outputs with a reduce step.
- Example: 20 HPC nodes × 2h each = 40 GPU-hours total; wall-clock time ~2h.

### 5.4 Model Loading and Persistence

**Current bottleneck in vanilla DeepFRI:** The TF model reloads from disk for each invocation (~10–30 s per load). At 200K proteins in sequential 1K chunks, this adds 33–100 minutes of pure loading overhead.

**Solution:** Persistent model server using `onnxruntime.InferenceSession` loaded once at startup, with a worker pool that processes batches from a queue:

```
Input FASTA chunks → Preprocessing workers (contact map alignment) →
  Model inference worker (single ONNX session) → Output writers
```

For HPC: use a producer-consumer pattern with `multiprocessing.Queue`. The ONNX session is loaded once per process; inference worker processes batches until the queue is empty.

### 5.5 Throughput Estimates

**Assumptions for 200K proteins (average length 350 aa, 65% GCN / 35% CNN):**

| Phase | Laptop (4-core, no GPU) | Workstation (8-core + V100) | HPC node (32-core + A100) |
|-------|------------------------|----------------------------|--------------------------|
| MMseqs2 database search | ~25 min | ~8 min | ~3 min |
| Contact map alignment (PyOpal) | ~60 min | ~20 min | ~8 min |
| GCN inference (130K proteins) | ~180 min | ~40 min | ~12 min |
| CNN inference (70K proteins) | ~30 min | ~8 min | ~2 min |
| Grad-CAM generation (optional) | +50% inference time | +50% inference time | +50% inference time |
| **Total (no Grad-CAM)** | **~5h** | **~1.3h** | **~25 min** |
| **Total (with Grad-CAM)** | **~7.5h** | **~2h** | **~37 min** |

**Scalability ceiling:**
- Laptop: practical limit ~500K proteins per day; bottleneck is RAM (contact map matrix for >1000 aa proteins) and CPU.
- Workstation: practical limit ~2M proteins/day; bottleneck is VRAM for very long proteins (>1500 aa) and I/O for database reads.
- HPC (20 nodes): practical limit ~50M proteins per run; bottleneck is MMseqs2 search against very large databases and file system IOPS during FoldComp decompression.

---

## 6. Bottleneck Analysis and Scalability Ceilings

### 6.1 Identified Bottlenecks

**Bottleneck 1: FoldComp database decompression (I/O-bound)**
- Decompression: 0.006 s/structure × 130K structures = 780 s (~13 min) on a single thread.
- Mitigation: decompress structures in parallel with `multiprocessing.Pool(N_CPU)` during the MMseqs2 search. Overlap structure decompression with contact map alignment. On SSDs, random read of 7.7 KB blocks is fast; on HPC with parallel file systems (Lustre), preload FoldComp index into memory.
- **Risk**: if using a network-mounted database (NFS), decompression I/O can dominate. Mitigation: always use local disk or high-speed scratch space for the FoldComp database.

**Bottleneck 2: MMseqs2 database indexing (one-time cost)**
- Creating the MMseqs2 index for a 50 GB FoldComp database: ~30–60 min, 80–120 GB RAM.
- Mitigation: distribute the pre-built MMseqs2 index alongside the FoldComp database. Users who download the curated UHGP-FoldComp database get the index pre-built.

**Bottleneck 3: GCN contact map padding for long proteins**
- Proteins >800 aa have contact maps >2.5 MB each; at batch size 32, this is 80 MB per batch, exceeding L1/L2 cache.
- Mitigation: for very long proteins (>1000 aa), process individually (batch size 1) or split into overlapping windows of 512 aa with stride 256 and aggregate predictions.

**Bottleneck 4: ONNX model warm-up latency**
- First inference call: ~2–5 s for CUDA provider JIT compilation.
- Mitigation: run a dummy forward pass on a small protein during model initialization, before the real processing loop begins.

**Bottleneck 5: Output file I/O for 200K proteins**
- Writing 200K rows to TSV: negligible. Writing per-protein Grad-CAM residue scores: ~200K × avg 350 residues × 1 GO term per protein ≈ 70M data points. At 100 bytes/row: ~7 GB.
- Mitigation: default to compact HDF5 output for Grad-CAM scores; convert to human-readable TSV only on request.

### 6.2 Missing Benchmarks

The following benchmarks are needed before production deployment and are not available from the existing Metagenomic-DeepFRI documentation:

1. **F1 score degradation by identity tier**: What is the GO prediction F1 for proteins at 50% vs 60% vs 70% identity to database hits? This calibrates the trust level for Tier 1 predictions.
2. **CNN vs GCN accuracy gap for gut microbiome proteins**: Published CAFA benchmarks use general protein sets; gut-specific proteins may behave differently.
3. **FoldComp database hit rate for UHGP-50**: What fraction of UHGP-50 representatives have a hit in AlphaFold TrEMBL at ≥50% identity? This determines the Tier 1/2 split in practice.
4. **Throughput at variable protein length distributions**: Real gut microbiome proteins skew shorter (median ~250 aa) but have a long tail. Benchmark with the actual UHGP length distribution.
5. **ESM-2 embedding quality for Tier 2 vs original LSTM encoder**: Does replacing the LSTM with ESM-2 embeddings in the CNN branch improve F1 for proteins without structures? This needs ablation experiments.

---

## 7. CLI and Packaging Design

### 7.1 Installation

```bash
pip install mdeepfri-scale
# or with conda:
conda install -c bioconda mdeepfri-scale

# First-time database download (one-time, ~50 GB default, ~5 GB lightweight):
mdeepfri download-db --preset gut-microbiome  # full UHGP-focused database
mdeepfri download-db --preset lightweight     # for laptops
```

**Dependencies packaged in the pip wheel:**
- ONNX Runtime (CPU or GPU wheel, selected by environment detection)
- MMseqs2 (pre-compiled binary, bundled via conda or downloaded at setup)
- PyOpal (pure Python)
- FoldComp Python bindings
- ESM-2 model weights for Tier 2 (downloaded on first run, cached in `~/.mdeepfri/`)

**No TensorFlow dependency** (ONNX-only inference). This removes a major installation pain point.

### 7.2 Core CLI Commands

```bash
# Basic usage (biologist-facing, one command):
mdeepfri annotate proteins.faa --output results/

# With options:
mdeepfri annotate proteins.faa \
  --output results/ \
  --ontologies MF BP CC \
  --threshold 0.3 \
  --grad-cam \
  --format tsv \
  --threads 8 \
  --gpu

# Download/update databases:
mdeepfri download-db [--preset lightweight|gut-microbiome|full]

# Check installation and hardware:
mdeepfri check

# Show version and citations:
mdeepfri info
```

### 7.3 Output Files

```
results/
├── annotations.tsv          # Main output: protein → GO terms, confidence, tier
├── summary.txt              # Statistics: N proteins, tier breakdown, timing
├── grad_cam.h5              # Residue-level attribution scores (if --grad-cam)
├── grad_cam.tsv             # Human-readable format (if --grad-cam --format tsv)
└── run.log                  # Full run log with provenance
```

**`annotations.tsv` columns (compatible with EggNOG-mapper output format):**

| protein_id | GO_term | GO_name | ontology | confidence | prediction_tier | structure_hit | hit_identity |
|-----------|---------|---------|----------|------------|----------------|---------------|-------------|
| UHGP_001 | GO:0003677 | DNA binding | MF | 0.82 | GCN | AF-Q8K1V7 | 0.74 |
| UHGP_002 | GO:0008152 | metabolic process | BP | 0.61 | CNN | - | - |

**Confidence calibration note:** Report calibrated probabilities, not raw sigmoid outputs. Apply temperature scaling calibrated on the CAFA3 holdout set.

### 7.4 Progress and Logging

- Real-time progress bar via `tqdm` showing proteins/sec and estimated time remaining.
- `--quiet` flag suppresses progress; `--verbose` shows per-protein tier assignment.
- Machine-readable JSON log for workflow integration: `--log-format json`.

---

## 8. Interpretability: Making Predictions Biologically Meaningful

### 8.1 Grad-CAM Residue Attribution (Built-in)

DeepFRI's GCN already implements Grad-CAM (Gradient-weighted Class Activation Mapping) adapted for graphs. For each predicted GO term, Grad-CAM identifies which residues contribute most to the prediction.

**How it works:**
1. Forward pass computes the GO term confidence score.
2. Gradient of the score with respect to the final GCN layer activations is computed.
3. Residue-level importance = weighted sum of activations weighted by their gradients.
4. Output: per-residue importance score in [0, 1].

**Biological meaning:** High Grad-CAM scores at specific residues indicate that those residues drive the GO prediction. For well-characterized GO terms (e.g., GO:0005515 "protein binding"), these typically co-locate with known binding interfaces, active sites, or conserved motifs.

**User-facing output:**
- TSV with residue positions and importance scores.
- PyMOL script for coloring PDB structures by Grad-CAM score (auto-generated when a structure hit exists).
- Integration with the RCSB PDB viewer via sequence annotation track.

### 8.2 Confidence Tier Labeling

Predictions are labeled by tier in the output to set expectations:

| Tier | Label | Explanation shown to user |
|------|-------|--------------------------|
| 1 (GCN, ≥70% id) | HIGH | Structure-informed; high confidence |
| 1 (GCN, 50–70% id) | MEDIUM | Structure-transferred; verify active site residues |
| 2 (CNN) | LOW | Sequence-only; treat as hypothesis |
| 3 (ESMFold+GCN) | PREDICTED | De novo structure; experimental verification recommended |

### 8.3 Cross-Validation with Known Annotations

For proteins in UHGP with partial existing annotations (eggNOG, KEGG, InterPro), generate a consistency report:
- Overlap between DeepFRI GO predictions and eggNOG-inferred GO terms.
- Flag proteins where DeepFRI disagrees with EggNOG (these are high-value cases: either novel function or mis-prediction).

### 8.4 Active Site and Domain Alignment

When Grad-CAM highlights specific residues:
1. Run those residues against **UniProt active site annotations** (SPARQL query to UniProt REST API).
2. Check if highlighted regions overlap with **Pfam domain boundaries** (via HMMER, optionally triggered by `--cross-annotate`).
3. Report alignment to known motifs (e.g., catalytic triads, zinc-binding motifs) using a curated lookup table of 500+ known functional motifs.

This allows biologists to say: *"The model predicts hydrolase activity and residues 45, 87, 112 drive this prediction; residue 87 is a known catalytic serine in Pfam PF00089."*

### 8.5 Uncertainty Quantification

Add Monte Carlo Dropout inference (10 forward passes with dropout active) to estimate prediction uncertainty:
- Mean prediction ± standard deviation per GO term.
- Flag predictions with high variance as unreliable (even if the mean confidence is high).
- Computationally cheap: 10× inference cost, but only on Tier 2 (CNN) proteins where structural validation is absent.

---

## 9. Integration with Bioinformatics Workflows

### 9.1 Output Format Compatibility

**EggNOG-mapper compatibility:** The `annotations.tsv` format mirrors EggNOG-mapper v2 output columns (GO terms, KEGG pathways optional, confidence). Biologists can concatenate DeepFRI and EggNOG outputs and use them interchangeably in downstream tools.

**GFF3 output:** For genome browser integration, `--format gff3` produces feature annotations with GO terms as attributes:
```
contig_001  mDeepFRI  protein  1200  1800  0.82  +  .  ID=gene_001;GO=GO:0003677;Ontology_term=GO:0003677
```

**Standard streams:** Reads from stdin, writes to stdout with `--output -`, enabling pipe composition:
```bash
prodigal -i genome.fna -a proteins.faa | mdeepfri annotate - | grep "GO:0003824"
```

### 9.2 Nextflow Module

Provide a Nextflow DSL-2 module for integration into metagenomics pipelines:

```nextflow
// modules/mdeepfri.nf
process MDEEPFRI_ANNOTATE {
    container 'quay.io/biocontainers/mdeepfri-scale:1.0.0'
    cpus params.mdeepfri_threads
    memory params.mdeepfri_memory

    input:
    path proteins_faa
    path db_dir

    output:
    path "annotations.tsv", emit: annotations
    path "grad_cam.h5", emit: grad_cam, optional: true

    script:
    """
    mdeepfri annotate ${proteins_faa} \
        --db ${db_dir} \
        --output ./ \
        --threads ${task.cpus} \
        ${params.grad_cam ? '--grad-cam' : ''}
    """
}
```

**Drop-in annotation in nf-core/mag or nf-core/funcscan pipelines:** The module follows nf-core module conventions (schema, test profile, Docker/Singularity containers).

### 9.3 Snakemake Wrapper

```python
# wrapper.py (Snakemake wrapper for mdeepfri)
shell(
    "mdeepfri annotate {snakemake.input.proteins} "
    "--db {snakemake.params.db} "
    "--output {snakemake.params.outdir} "
    "--threads {snakemake.threads} "
    "--threshold {snakemake.params.threshold} "
    "> {snakemake.log[0]} 2>&1"
)
```

### 9.4 Integration with Existing Annotation Tools

**Recommended workflow for UHGP-style projects:**
```
Assembled contigs
    │
    ├─→ Prodigal (gene prediction) → proteins.faa
    │
    ├─→ EggNOG-mapper (orthology-based annotation)
    │       ↓
    │   eggnog_annotations.tsv
    │
    ├─→ mDeepFRI-scale (DL-based annotation)   ← NEW STEP
    │       ↓
    │   deepfri_annotations.tsv
    │
    └─→ merge_annotations.py (reconcile + flag disagreements)
            ↓
        final_functional_catalog.tsv
```

A `mdeepfri merge` subcommand reconciles DeepFRI and EggNOG outputs, flagging:
- Proteins annotated by DeepFRI only (unannotated by EggNOG): high-value novel predictions.
- Proteins where annotations disagree: require manual review.
- Proteins annotated by both: high-confidence functional assignments.

---

## 10. Modularity: Supporting Future PPI Extension

### 10.1 Architecture for Protein-Protein Interaction (PPI) Features

The GCN architecture naturally extends to multi-protein graphs. The modular design anticipates this:

**Current graph:** single-protein contact map → node features (residues) → GCN → GO prediction.

**Future PPI graph:** protein complex contact map → node features (residues from both proteins) + edge features (interface contacts) → GCN → GO prediction AND interaction strength prediction.

**Design decisions to make now:**
1. **Separate model registry**: store GCN checkpoints indexed by task type (`{task: "GO", input_type: "single_protein"}` vs `{task: "PPI", input_type: "protein_pair"}`). The inference engine loads models by task.
2. **Pluggable graph builder**: the `ContactMapBuilder` class is abstracted to support both single-protein and multi-protein (complex) contact maps. The complex contact map is the block matrix `[[CA, CAB], [CBA, CB]]` where `CAB` encodes inter-chain contacts.
3. **Modular output schema**: the TSV/HDF5 output is tagged by `prediction_type`, allowing future PPI outputs in the same format.
4. **Attention mechanism hook**: add a multi-head self-attention layer between GCN layers (optional, disabled by default) to capture long-range interactions across protein chains. This is the primary architectural addition needed for PPI.

**Required data for PPI extension:**
- STRING database contacts (available via FTP) or AlphaFold-Multimer predictions.
- BioGRID / IntAct interaction labels for training.
- Estimated additional training time: 2–4 weeks on 4× A100 with STRING + GO co-annotation as training signal.

---

## 11. Testing and Validation

### 11.1 Unit Tests

- Contact map alignment: test against 10 known PDB structure pairs with ground-truth RMSD.
- ONNX inference consistency: verify ONNX output matches TF model output to within 1e-4 for all GO term predictions on 100 test proteins.
- Batch vs single-protein inference: verify identical outputs at all valid batch sizes (1, 8, 32, 128).
- CLI argument parsing: parameterized tests for all flag combinations.
- Output format: validate TSV column counts, GFF3 format, HDF5 schema.

### 11.2 Integration Tests

- End-to-end run on 100-protein FASTA (CI/CD, runs in <5 min on CPU).
- Tier routing test: verify that proteins with/without database hits are correctly routed to GCN/CNN.
- Database download: test against a mock database server.

### 11.3 Benchmark Datasets and Validation Metrics

**Primary benchmark: CAFA5 holdout set**
- 141K proteins with experimentally validated GO annotations.
- Metrics: F1_max (precision-recall curve), AUPR, weighted F1 by ontology (MF/BP/CC).
- Compare against: EggNOG-mapper v2, original DeepFRI, ProteInfer.

**Gut microbiome benchmark: UHGP-subset with EggNOG annotations**
- Select 10K UHGP proteins with high-confidence EggNOG GO assignments (>3 supporting orthologs).
- Treat as pseudo-ground-truth; compute agreement between DeepFRI and EggNOG as a proxy metric.
- Expected agreement: >70% for Tier 1 (GCN ≥70% id), >50% for Tier 2 (CNN).

**Throughput benchmark:**
- Run on 200K synthetic proteins (uniform length distribution) on standardized hardware.
- Report: wall-clock time, proteins/hour, peak RAM, peak VRAM.
- Hardware: AWS c6i.4xlarge (laptop proxy), AWS g4dn.xlarge (workstation proxy), AWS p3.8xlarge (HPC proxy).

**Calibration test:**
- Reliability diagrams: plot mean confidence vs actual fraction of correct predictions (binned by confidence decile).
- Expected: well-calibrated Tier 1 predictions; Tier 2 predictions may be overconfident without temperature scaling.

### 11.4 Regression Tests

- Model update regression: when new DeepFRI weights are released, verify F1 does not drop >2% on the CAFA5 benchmark.
- Database update regression: when FoldComp database is updated, verify Tier 1 hit rate does not drop >5%.

---

## 12. Resource Requirements and Performance Targets

### 12.1 Minimal Configuration (Laptop, No GPU)

| Resource | Requirement |
|----------|-------------|
| CPU | 4+ cores (x86_64 or ARM64) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 10 GB (lightweight DB) or 60 GB (gut-microbiome DB) |
| GPU | Not required |
| Network | 10 GB one-time download for database |

**Performance targets (laptop, lightweight DB):**
- 200K proteins: ~5 hours wall-clock time
- Throughput: ~11 proteins/min (40K proteins/day)
- RAM peak: ~6 GB
- Structure hit rate: ~45% (lightweight DB has lower coverage)

### 12.2 Full Configuration (Workstation/HPC, GPU)

| Resource | Workstation | HPC Node |
|----------|-------------|----------|
| CPU | 16+ cores | 32+ cores |
| RAM | 64 GB | 128 GB |
| GPU | 1× V100/A100 (16+ GB VRAM) | 4× A100 (40+ GB VRAM) |
| Disk | 60 GB (gut-microbiome DB) | 100 GB (full DB, NVMe scratch) |
| Network | Not needed during inference | Parallel filesystem for DB |

**Performance targets (workstation, full DB):**
- 200K proteins: ~1.3 hours wall-clock time
- Throughput: ~2,500 proteins/hour
- RAM peak: ~12 GB
- VRAM peak: ~8 GB
- Structure hit rate: ~65% (full UHGP-focused DB)

**Performance targets (HPC, 20 parallel nodes):**
- 200K proteins: ~25 minutes wall-clock time
- Per-node throughput: ~7,500 proteins/hour
- Scalability: linear up to ~100 nodes (I/O-bound with shared database beyond this)

### 12.3 Performance SLA for v1.0 Release

- 200K proteins processed in ≤6 hours on a laptop (8 GB RAM, 4 cores, SSD, lightweight DB).
- 200K proteins processed in ≤2 hours on a single GPU workstation (16 GB RAM, V100).
- Correctness: F1_max ≥ 0.40 (MF), ≥ 0.30 (BP), ≥ 0.45 (CC) on CAFA5 holdout — matching original DeepFRI performance.
- Reproducibility: identical outputs with same random seed across runs.

---

## 13. Scalability Ceiling Analysis

### 13.1 Where the System Breaks Down

| Scale | Failure Mode | Mitigation |
|-------|-------------|------------|
| >500K proteins, laptop | OOM during MMseqs2 database load | `--low-memory` flag streams database in chunks; use `mmseqs search --split` |
| >2M proteins, single workstation | I/O bottleneck: FoldComp random reads dominate | Distribute database across NVMe drives; pre-sort queries by MMseqs2 hit for sequential reads |
| >10M proteins, HPC | MMseqs2 index creation exceeds RAM | Pre-split database into taxonomic shards; users query the relevant shard only |
| Very long proteins (>2000 aa) | GCN OOM: contact map is 16 MB per protein | Automatic windowed processing with stride 256; aggregate predictions by voting |
| Highly novel proteins (no DB hit, novel fold) | CNN accuracy degrades; GO ontology coverage drops | Flag as "high novelty"; optionally trigger ESMFold Tier 3; recommend wet-lab validation |

### 13.2 Hard Ceiling: GO Ontology Coverage

DeepFRI's output vocabulary is fixed to GO terms present in its training set. For gut microbiome proteins with functions not represented in training (e.g., very novel biosynthetic pathways):
- The model will predict the nearest GO term in vocabulary, which may be incorrect.
- Mitigation: flag predictions where max GO confidence < 0.3 as "unpredictable" rather than forcing a low-confidence assignment.
- Long-term: fine-tune the model on gut-microbiome-specific proteins using self-supervised co-annotation from pangenome analysis.

---

## 14. Implementation Roadmap

### Phase 1 — Foundation (Weeks 1–4)

- [ ] Fork `bioinf-mcb/Metagenomic-DeepFRI`; audit existing ONNX conversion for accuracy parity with TF model.
- [ ] Implement length-bucketed batching with auto-detection of batch size by available RAM/VRAM.
- [ ] Build `mdeepfri check` command for hardware detection and installation validation.
- [ ] Build UHGP-FoldComp database (gut-microbiome-specific subset); validate hit rate on 10K UHGP proteins.
- [ ] Set up CI/CD with GitHub Actions: unit tests + 100-protein integration test on CPU.
- [ ] **Benchmark**: run full CAFA5 benchmark on ONNX model; verify F1 matches TF baseline.

### Phase 2 — Optimization and Packaging (Weeks 5–8)

- [ ] Implement INT8 dynamic quantization for CPU inference; measure F1 degradation and speedup.
- [ ] Implement ESM-2 embedding pipeline for Tier 2 (CNN) proteins; A/B test vs original LSTM encoder on UHGP test set.
- [ ] Finalize CLI (`mdeepfri annotate`, `mdeepfri download-db`, `mdeepfri merge`).
- [ ] Package as pip wheel with bundled ONNX Runtime (CPU wheel by default, GPU optional extra).
- [ ] Publish pre-built MMseqs2 index + FoldComp databases to Zenodo (~50 GB, versioned).
- [ ] **Benchmark**: 200K-protein run on standardized hardware (laptop proxy, workstation proxy, HPC proxy).

### Phase 3 — Interpretability and Integration (Weeks 9–12)

- [ ] Implement Grad-CAM output with PyMOL script generation and HDF5 storage.
- [ ] Implement Monte Carlo Dropout uncertainty estimates for Tier 2 predictions.
- [ ] Add `--cross-annotate` flag: align Grad-CAM residues to UniProt active sites + Pfam domains.
- [ ] Write Nextflow DSL-2 module and submit to nf-core/modules.
- [ ] Write Snakemake wrapper and submit to Snakemake wrapper repository.
- [ ] Implement `mdeepfri merge` for EggNOG/DeepFRI reconciliation.
- [ ] Prepare documentation, tutorial notebook (Jupyter), and video walkthrough.

### Phase 4 — Validation and Release (Weeks 13–16)

- [ ] External beta testing with 3 microbiome research groups (target: annotate their UHGP datasets).
- [ ] Run full 200K UHGP protein annotation; publish results and runtime report.
- [ ] Calibration analysis: reliability diagrams by tier; apply temperature scaling if needed.
- [ ] Submit to Bioconda; create Docker and Singularity images.
- [ ] Publish performance benchmarks in documentation.
- [ ] Tag v1.0.0 release.

---

## 15. Key References and Prior Art

- **DeepFRI (original)**: Gligorijević et al., *Nature Communications* 2021. doi:10.1038/s41467-021-23303-9
- **DeepFRI v1.1**: bioinf-mcb/DeepFRI — retrained on AlphaFold2 structures
- **Metagenomic-DeepFRI**: bioinf-mcb/Metagenomic-DeepFRI — the existing pipeline this plan extends
- **FoldComp**: Hyunbin Kim et al., *Bioinformatics* 2023. Compression of large protein structure sets; 7.7 KB/structure, 0.08 Å backbone RMSD
- **MMseqs2-GPU**: Steinegger et al., *Nature Methods* 2025. 18–110× speedup over CPU MMseqs2
- **ESM-2**: Lin et al., *Science* 2023. Protein language model; ESMFold for fast structure prediction
- **UHGP catalog**: Almeida et al., *Nature Biotechnology* 2021. 170M gut microbiome proteins; 40% unannotated
- **EggNOG-mapper v2**: Cantalapiedra et al., *MBE* 2021. Orthology-based annotation at metagenomics scale
- **ProteInfer**: Sanderson et al., *eLife* 2023. Deep learning protein function prediction (alternative approach)
- **Grad-CAM**: Selvaraju et al., *ICCV* 2017; adapted for GCNs in DeepFRI original paper

---

## 16. Summary of Recommendations

| Problem | Solution | Implementation Status |
|---------|---------|----------------------|
| No structure for novel proteins | Tiered strategy: DB lookup → CNN fallback → ESMFold (opt-in) | Partially implemented in mDeepFRI; needs ESM-2 upgrade |
| Storage of structures | FoldComp compressed database (7.7 KB/structure) + pre-built UHGP-FoldComp subset | Available; needs UHGP-specific build |
| Inference speed | ONNX + INT8 quantization + length-bucketed batching + model persistence | ONNX exists; batching and persistence need implementation |
| Usability | `pip install mdeepfri-scale` + single CLI command + biologist-friendly output | Needs new packaging layer |
| Interpretability | Grad-CAM residues + tier confidence labeling + active site alignment | Grad-CAM exists; alignment and labeling need implementation |
| Workflow integration | Nextflow DSL-2 module + Snakemake wrapper + EggNOG-compatible output | Needs new modules |
| Modularity for PPI | Abstracted graph builder + model registry + attention hook | Needs architectural design |
| Scalability | Length-bucketed batching + SLURM parallelism + FoldComp I/O optimization | Needs implementation |
| Validation | CAFA5 + UHGP test set benchmarks + calibration analysis | Needs benchmark runs |

The largest risk is **annotation quality for the 30–40% Tier 2 (CNN-only) proteins** — these are the most novel and scientifically interesting gut microbiome proteins, yet they are predicted without structural information. Investing in ESM-2-based CNN improvements and clear confidence communication for this tier is the highest-priority scientific work in this plan.
