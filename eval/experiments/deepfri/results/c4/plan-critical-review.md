# Plan

## DeepFRI Scalability for Metagenomics: A Critical Architecture Review

**Target**: Annotate 200,000 proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog
**Date**: 2026-03-18
**Mode**: Devil's advocate — every assumption challenged, weaknesses surfaced

---

## Table of Contents

1. [Codebase Reality Check](#1-codebase-reality-check)
2. [Why DeepFRI at All? (The Honest Question)](#2-why-deepfri-at-all)
3. [Architecture Overview](#3-architecture-overview)
4. [Structure Acquisition Without De Novo Prediction](#4-structure-acquisition-without-de-novo-prediction)
5. [Inference Optimization](#5-inference-optimization)
6. [CLI and Packaging](#6-cli-and-packaging)
7. [Interpretability](#7-interpretability)
8. [Workflow Integration](#8-workflow-integration)
9. [Modularity for PPI Extension](#9-modularity-for-ppi-extension)
10. [Testing and Validation](#10-testing-and-validation)
11. [Resource Requirements and Performance Targets](#11-resource-requirements-and-performance-targets)
12. [Risk Register and Critical Challenges](#12-risk-register-and-critical-challenges)
13. [Recommended Decision Framework](#13-recommended-decision-framework)

---

## 1. Codebase Reality Check

Before planning, a hard look at what the code actually does and does not do:

### What DeepFRI Is

The codebase (`deepfrier/`) implements a multi-layer GCN for protein function prediction. The core model (`DeepFRI.py`) takes two inputs:
- **Contact map** (`cmap`): `[N×N]` binary adjacency matrix of C-alpha contacts within 10Å
- **Sequence** (`seq`): `[N×26]` one-hot encoding across a 26-character vocabulary (not ESM2 embeddings — a simplistic 1980s-era representation)

An optional LSTM-based protein language model can augment embeddings, but the released pretrained models use a much older LSTM LM, not a modern PLM.

The GCN supports six graph convolution variants (GraphConv, MultiGraphConv, SAGEConv, ChebConv, GAT, NoGraphConv). Interpretability is via GradCAM implemented in `Predictor.py` through `tf.GradientTape`.

### Critical Bottlenecks Found in Code

**No batching during inference.** Every prediction method in `Predictor.py` — `predict_from_PDB_dir`, `predict_from_catalogue`, `predict_from_fasta` — loops protein by protein:

```python
for i, chain in enumerate(self.test_prot_list):
    A, S, seqres = self._load_cmap(self.chain2path[chain], ...)
    y = self.model([A, S], training=False).numpy()[:, :, 0].reshape(-1)
```

Each call invokes a separate TensorFlow session. There is no batched tensor construction. For 200K proteins, this is 200K separate model forward passes with no GPU utilization between calls.

**Quadratic contact map computation.** In `utils.py`, `load_predicted_PDB` computes a full N×N distance matrix with a nested Python loop — O(N²) in pure Python. For a 500-residue protein, this means 250,000 distance computations per protein.

**Memory management.** The entire `self.data` dict accumulates all processed proteins in memory (`self.data[chain] = [[A, S], seqres]`). Processing 200K proteins without flushing would exhaust RAM.

**Python 3.7 + TensorFlow 1.x/2.x mismatch.** The code uses `open(filename, 'rU')` (deprecated in Python 3.9, removed in 3.11), `tf.py_func` (TF1 API), and HDF5 model format. This creates dependency hell for packaging.

**Output bloat.** `save_predictions` serializes the full N×|GO| prediction matrix to JSON with `indent=1`. For 200K proteins × 489 MF terms = ~98M floats. The JSON file would be multi-gigabyte.

### What the Existing mDeepFRI Already Solves

The [Metagenomic-DeepFRI pipeline](https://github.com/bioinf-mcb/Metagenomic-DeepFRI) (hereafter mDeepFRI) from Małopolskie Centrum Biotechnologii already addresses many of the obvious problems:

- **ONNX conversion** of the TensorFlow model — 2-12× speedup vs. original TF
- **MMseqs2 search** against FoldComp-compressed structure databases (AlphaFold DB, ESMFold DB, PDB)
- **Contact map transfer** from structural homologs (>50% sequence identity by default)
- **Fallback to CNN branch** (sequence-only) when no structural homolog is found
- **`pip install mdeepfri`** packaging

**The first question to answer is why we are not simply using mDeepFRI.** Any plan that reimplements mDeepFRI's functionality without a clear differentiating reason is engineering waste.

**Legitimate reasons to build beyond mDeepFRI:**
1. mDeepFRI's 50% identity threshold for contact map transfer is conservative — many valid structural homologs exist at 30-40% identity
2. mDeepFRI does not expose a Snakemake/Nextflow module for pipeline integration
3. mDeepFRI's interpretability output is not enriched with biological context
4. mDeepFRI does not support PPI extension
5. mDeepFRI's UHGP-specific benchmarking is absent
6. mDeepFRI still processes proteins sequentially in the ONNX inference step

These are real gaps, but they should be articulated as extensions to mDeepFRI, not replacements.

---

## 2. Why DeepFRI at All?

This question must be answered honestly before committing to this architecture.

### The Honest Comparison

| Tool | Approach | Speed | Interpretability | Structure needed |
|------|----------|-------|-----------------|-----------------|
| **EggNOG-mapper v2** | Orthology transfer | Very fast (~1K proteins/min) | Via COG/GO/KEGG mappings | No |
| **DeepFRI (sequence)** | CNN on 1-hot sequence | Moderate | GradCAM (unreliable — see §7) | No |
| **DeepFRI (GCN)** | GCN on contact map | Slow (per-protein TF) | GradCAM on residues | Yes |
| **ESM2 + fine-tuning** | Protein LM embeddings | Fast (batched) | Attention maps | No |
| **ProteInfer** | CNN on ESM embeddings | Fast | Limited | No |
| **BLAST → UniProt** | Homology transfer | Fast | Known annotations | No |

**EggNOG-mapper** covers ~60-70% of known protein space at metagenomic scale and is the gold standard for gut microbiome annotation. For the 40% of UHGP lacking annotations, the question is whether DeepFRI adds signal over EggNOG-mapper on *novel* proteins — proteins with no close homologs.

**The core DeepFRI value proposition**: For proteins with known structures (or structural homologs), the GCN branch outperforms sequence-only methods, particularly for molecular function (Fmax ~0.46 vs. ~0.37 for CNN). This ~9 Fmax point advantage is real but modest.

**The critical assumption being made**: That 200K UHGP proteins are sufficiently different from the EggNOG database that orthology-based methods fail, AND that they have sufficient structural homologs in AlphaFold DB / ESMFold DB that the GCN branch can be engaged. Both assumptions need empirical validation before committing to this plan.

**Recommendation**: Run EggNOG-mapper first. Use DeepFRI only for proteins without confident EggNOG assignments (e-value > 1e-3 or coverage < 50%). This is likely 20-30% of the 200K input set.

---

## 3. Architecture Overview

The proposed system is a **layered annotation pipeline** that wraps and extends mDeepFRI with four improvements: expanded structure acquisition, true batched inference, biological interpretability enrichment, and workflow integration.

```
┌─────────────────────────────────────────────────────────┐
│                    INPUT: FASTA (200K proteins)          │
└─────────────────────────┬───────────────────────────────┘
                          │
              ┌───────────▼───────────┐
              │  Stage 0: Pre-filter  │
              │  EggNOG-mapper fast   │
              │  annotation (DIAMOND) │
              └───────────┬───────────┘
                          │ ~70% annotated with high confidence
                          │ ~30% unannotated or low confidence → proceed
              ┌───────────▼───────────┐
              │  Stage 1: Structure   │
              │  Acquisition          │
              │  (§4, priority queue) │
              └───────────┬───────────┘
                          │
              ┌───────────▼───────────┐
              │  Stage 2: Batched     │
              │  ONNX Inference       │
              │  GCN branch / CNN     │
              │  branch (§5)          │
              └───────────┬───────────┘
                          │
              ┌───────────▼───────────┐
              │  Stage 3:             │
              │  Interpretability     │
              │  Enrichment (§7)      │
              └───────────┬───────────┘
                          │
              ┌───────────▼───────────┐
              │  Stage 4: Output      │
              │  TSV / Parquet /      │
              │  EggNOG-compatible    │
              └─────────────────────────┘
```

### Core Design Principles

1. **Don't re-predict what's already known** — filter with EggNOG-mapper first
2. **Don't predict structures de novo** — find structural homologs instead
3. **Batch everything** — no per-protein Python loops in the inference hot path
4. **Fail gracefully** — always produce some annotation (CNN fallback) even without structure
5. **Audit trail** — every prediction carries metadata about which branch was used and evidence quality

---

## 4. Structure Acquisition Without De Novo Prediction

### The Scale Constraint

De novo structure prediction for 200K proteins is feasible on GPU hardware but operationally expensive:
- ESMFold: ~14 seconds per protein on a single A100 GPU → ~800 GPU-hours for 200K proteins
- AlphaFold2 (no MSA): ~60 seconds per protein → ~3,300 GPU-hours
- ColabFold (with MMseqs2 MSA): variable, ~2-10 min per protein

**Running de novo prediction for all 200K proteins is not the right approach.** The correct approach is a priority hierarchy that exhausts cheaper alternatives first.

### Priority Hierarchy for Structure Acquisition

**Priority 1: AlphaFold Database lookup** (free, fast)
AlphaFold DB v4 covers ~200M UniProt sequences. Many UHGP proteins have UniProt IDs or near-identical sequences. Use MMseqs2 easy-search against the AFDB sequence index at ≥90% identity.
- Estimated hit rate for UHGP: 20-40% (gut microbiome proteins are partially covered by AFDB)
- Cost: negligible (download index once, ~100GB; search is fast)

**Priority 2: ESMFold DB / FoldSeek-indexed databases** (free, fast)
ESMFold predicted structures for ESM Metagenomic Atlas (772M metagenome proteins) and MGNIFY. Many UHGP proteins will have homologs here.
- Use FoldComp-compressed databases as in mDeepFRI
- Extend identity threshold: accept homologs at 30% identity with ≥70% query coverage IF TM-score from Foldseek alignment > 0.5

**Priority 3: PDB structural search via Foldseek** (fast, structure-space search)
For proteins without sequence homologs, Foldseek can search structure space using 3Di descriptors after a rapid ESMFold prediction on a representative subset.
- Apply only to proteins with estimated function importance (e.g., high expression in metagenomes, or from novel taxa)

**Priority 4: Targeted ESMFold prediction** (expensive, selective)
Reserve de novo prediction for proteins that:
  - Lack any structural homolog above 25% identity
  - Have estimated signal (non-hypothetical annotation from HMMER/Pfam scan)
  - Are shorter than 300 residues (ESMFold accuracy degrades for longer chains)

**Priority 5: CNN fallback** (always available)
For all remaining proteins, use the DeepFRI CNN branch (sequence-only). The accuracy gap (Fmax ~0.37 vs. ~0.46 for GCN) is real but better than no annotation.

### Contact Map Transfer: The Critical Assumption

The mDeepFRI approach transfers contact maps from structural homologs to query proteins by aligning homolog contact maps using sequence alignment. **This is an approximation with important failure modes:**

1. **Insertions/deletions degrade contact map quality.** An indel in a loop region can shift contact assignments by several residues, corrupting the adjacency matrix.
2. **50% identity is not a safe threshold.** Two proteins at 50% identity in sequence space can have substantially different structures, especially in multi-domain proteins where domain recombination occurred.
3. **Contact maps from predicted structures inherit prediction errors.** AlphaFold2 predictions are excellent for globular domains but poor for intrinsically disordered regions and novel folds. A contact map transferred from a poor AlphaFold structure propagates structural error into the GCN.

**Mitigation:**
- Compute per-residue pLDDT confidence from AlphaFold structures; mask low-confidence regions (pLDDT < 70) from the contact map before inference
- Report the sequence identity and coverage of the structural homolog in output metadata
- When TM-score of the alignment is below 0.4, route to CNN branch despite available structure
- Use per-residue alignment confidence (PAE if available from AlphaFold) to flag unreliable contact map regions

### Storage Strategy

Full PDB/mmCIF files: ~200KB-2MB each
Contact maps in NPZ format: ~2-10KB each for typical proteins
For 200K proteins, storing contact maps is ~400MB-2GB. This is acceptable.

**Do not store full structure files** unless required for PyMOL visualization. Store:
- `.npz` contact map (C-alpha distances, seqres)
- Homolog metadata (source database, hit ID, identity, coverage, pLDDT)
- Alignment coordinates (for contact map remapping audit)

Use `FoldComp` format for compressed structure storage if structures must be retained (30-40× compression vs. PDB).

---

## 5. Inference Optimization

### The Batching Problem

The original DeepFRI `Predictor.py` calls `self.model([A, S], training=False)` for each protein individually. The GCN operates on variable-length proteins (the contact map is `[None, None]`), making naive batching impossible — proteins of different lengths cannot be stacked into a single tensor without padding.

**Padding-based batching** is the standard solution:
- Group proteins into length bins (e.g., <100, 100-300, 300-600, 600-1200, >1200 residues)
- Within each bin, pad to the maximum length in that batch
- Process batches of 32-128 proteins simultaneously
- For the contact map, padding with zeros is safe (zero entries in the adjacency matrix = no contact)

The variable-length nature of proteins means padding efficiency decreases for heterogeneous batches. Sorting proteins by length before batching (bucketed batching) maximizes GPU utilization.

### ONNX Conversion

mDeepFRI already converts the TensorFlow model to ONNX and uses ONNX Runtime for 2-12× speedup. The variable-length inputs require ONNX dynamic shape support.

**Additional optimizations beyond mDeepFRI:**

1. **INT8 quantization**: Post-training quantization of the ONNX model can yield 2-4× further speedup with <1% accuracy drop on held-out test data. Must be validated per-ontology.

2. **Model pruning**: The GCN layers have regularization weights (`l2_reg=1e-4`). Weights with magnitude below a threshold can be zeroed without significant accuracy impact.

3. **ONNX Runtime GPU provider**: Ensure `CUDAExecutionProvider` is used when GPU is available; fall back to `CPUExecutionProvider` automatically.

4. **Precomputed CNN embeddings**: For the CNN (sequence-only) branch, sequences can be chunked, embedded, and cached. A protein's CNN prediction does not change if the sequence doesn't change.

5. **Parallelism**: Use Python multiprocessing to parallelize contact map computation (CPU-bound, I/O-bound) while inference runs on GPU. Pre-load the next batch to GPU while the current batch infers.

### Inference Speed Estimates

*Assumptions: ONNX + batching (batch=64), mixed GCN/CNN, median protein length 300 residues*

| Hardware | Proteins/hour | Time for 200K |
|----------|--------------|---------------|
| Laptop (CPU, 8 cores) | ~1,000 | ~8 days (unacceptable) |
| Laptop CPU + batching + multiprocessing | ~6,000 | ~33 hours |
| Workstation GPU (RTX 3090) | ~40,000 | ~5 hours |
| HPC node (A100) | ~100,000 | ~2 hours |
| HPC node (A100 × 4) | ~400,000 | ~30 minutes |

**The laptop case is problematic.** A biologist running 200K proteins on a laptop will wait 1-2 days minimum. This must be communicated clearly in documentation. The laptop configuration is appropriate for testing (1K-10K proteins), not the full 200K UHGP dataset.

### Checkpoint and Resumability

Inference at this scale will be interrupted by timeouts, memory limits, or node preemption. The pipeline must support checkpointing:
- Write results in chunks to append-only Parquet or SQLite
- Track processed protein IDs in a manifest file
- On restart, skip already-processed proteins

---

## 6. CLI and Packaging

### Target User Experience

EggNOG-mapper's UX is the gold standard. Users can:
```bash
pip install eggnog-mapper
download_eggnog_data.py -y --data_dir /path/to/eggnog_data
emapper.py -i proteins.fasta --output results -m diamond
```

The DeepFRI-scale tool must match this pattern:

```bash
# Installation
pip install deepfri-scale

# First-time setup (downloads models + databases)
deepfri-scale setup --data-dir ~/.deepfri-data --databases alphafold pdb

# Annotation
deepfri-scale annotate \
  --input proteins.fasta \
  --output results/ \
  --ontology mf bp cc ec \
  --threads 8 \
  --gpu  # optional flag

# Check progress
deepfri-scale status results/

# Resume interrupted run
deepfri-scale annotate --resume results/
```

### Output Format

Output should mimic EggNOG-mapper's `.annotations` TSV format so it can be used as a drop-in with downstream tools:

```
#query_name  GO_mf  GO_bp  GO_cc  EC  score  branch  structure_source  seq_id_to_template
UHGP_001  GO:0005509,GO:0046872  GO:0008150  GO:0005575  -  0.85  gcn  alphafold:A0A000_AF  0.72
UHGP_002  GO:0003677  -  -  -  0.43  cnn  none  -
```

Fields:
- `branch`: `gcn` or `cnn` (was structure used?)
- `structure_source`: which database provided the template
- `seq_id_to_template`: sequence identity of structural homolog (quality proxy)
- `score`: maximum GO term confidence score

### Packaging Constraints

- **Python ≥ 3.9** (3.7 is EOL; the `open(filename, 'rU')` call must be fixed)
- **ONNX Runtime** replaces TensorFlow as the inference dependency
- **No mandatory GPU dependency** — ONNX Runtime CPU is the default
- **Docker/Singularity images** for HPC environments where pip install is restricted
- **Conda package** for biology-oriented users (`conda install -c bioconda deepfri-scale`)
- **Bioconda recipe** submitted to bioconda channel (essential for bioinformatics credibility)

### Model and Database Downloads

Models (~2GB) and databases (AFDB sequence index ~100GB, FoldComp databases ~50-200GB) are large. Follow EggNOG-mapper's pattern:
- Separate `setup` subcommand that downloads and validates data
- Support partial downloads (e.g., `--databases alphafold` only)
- SHA256 checksums for data integrity
- Support proxy/air-gapped environments via `--data-dir` pointing to pre-downloaded files

---

## 7. Interpretability

### What DeepFRI Currently Provides

GradCAM (`compute_GradCAM` in `Predictor.py`) computes class activation maps over protein residues. For each predicted GO term, GradCAM produces a saliency score per residue indicating which residues contributed to that prediction. The implementation hooks into the `GCNN_concatenate` layer via `tf.GradientTape`.

This is surfaced as:
- A heatmap over the sequence (linear plot)
- A PyMOL script for 3D visualization

### The GradCAM Reliability Problem (Critical)

A December 2024 preprint ([arXiv:2512.00642](https://arxiv.org/abs/2512.00642)) performs adversarial testing of DeepFRI's interpretability:

**Key finding**: When the amino acids highlighted as most relevant by GradCAM were mutated to dissimilar residues, DeepFRI continued to predict the same GO terms with the same confidence. It required **206 mutations** in a 330-residue protein (the lac repressor) before misclassification occurred. This means GradCAM is not identifying truly causal residues — it is identifying correlates of conserved protein families.

**The implication**: Showing a biologist a "saliency map" that highlights residues as functionally important, when those residues are actually just family-level sequence conserved positions, is actively misleading. A biologist who uses these maps to design mutations will be guided to irrelevant positions.

**Additional finding**: GradCAM has "low sparsity" — it assigns moderate scores to many residues rather than pinpointing specific functional sites. PGExplainer, a graph-specific explainability method, produces sparser and more accurate attributions but is computationally more expensive.

### What Interpretability Should Actually Do

Rather than treating GradCAM output as the end point, interpretability should be a multi-layer process:

**Layer 1: Prediction provenance**
Every GO term prediction must carry:
- Branch used (GCN vs. CNN)
- Structural template identity and source
- Training data distribution similarity (is this protein similar to DeepFRI's training distribution?)

A gut microbiome protein that is 15% identical to all PDB proteins is extrapolating far beyond the training data. This must be flagged.

**Layer 2: Cross-validation with sequence features**
- Run HMMER against Pfam/TIGRfam to find domain annotations
- If a GO term is predicted by DeepFRI AND supported by a Pfam domain known to carry that function, flag as **high confidence**
- If DeepFRI predicts a GO term that contradicts the Pfam domain annotation, flag as **conflict** and report both

**Layer 3: Residue attribution (with caveats)**
- Compute GradCAM as currently implemented
- Also compute PGExplainer attributions (computationally expensive, make optional)
- Cross-reference highlighted residues against UniProt active site annotations for the structural template
- Report: "Residues 45, 89, 112 highlighted by GradCAM; residues 89, 112 are annotated as active site in template Q8F123"
- This turns an opaque heatmap into a verifiable biological statement

**Layer 4: Confidence calibration**
DeepFRI uses a default threshold of 0.1, which is extremely permissive. The model outputs a softmax over [positive, negative] for each GO term — the 0.1 threshold on the positive class means anything with >10% confidence is called positive. At 200K protein scale, this generates enormous numbers of predictions, most of which are false positives at low-confidence GO terms.

Calibrate confidence:
- Report calibrated probability estimates (Platt scaling applied post-hoc on held-out data)
- Apply ontology-specific thresholds derived from precision-recall analysis
- Use three tiers: **High** (Fmax-calibrated threshold), **Medium** (0.3), **Low** (0.1, reported but flagged)

**The honest interpretability caveat**: Tell biologists explicitly in documentation that DeepFRI's residue attribution highlights structurally conserved positions, not necessarily catalytic residues. For catalytic residue identification, recommend CatRes or FireProt databases cross-referenced with the structural template.

---

## 8. Workflow Integration

### Standard Bioinformatics Pipeline Compatibility

Bioinformatics workflows for metagenomics annotation typically follow:

```
Assembly → Gene Prediction (Prodigal) →
Functional Annotation (EggNOG-mapper, HUMAnN) →
Pathway Analysis (MetaCyc, KEGG)
```

DeepFRI-scale must insert cleanly into the annotation step.

**Nextflow module**:
```nextflow
process DEEPFRI_ANNOTATE {
    input:
    path fasta

    output:
    path "*.deepfri.tsv"

    script:
    """
    deepfri-scale annotate \
      --input ${fasta} \
      --output deepfri_out/ \
      --threads ${task.cpus} \
      ${params.gpu ? '--gpu' : ''}
    """
}
```

**Snakemake rule**:
```python
rule deepfri_annotate:
    input:
        fasta = "{sample}.proteins.fasta"
    output:
        annotations = "{sample}.deepfri.tsv"
    threads: 8
    resources:
        gpu = 1  # optional
    shell:
        "deepfri-scale annotate --input {input.fasta} "
        "--output {output.annotations} --threads {threads}"
```

### Output Compatibility with Downstream Tools

- **GO enrichment** (topGO, clusterProfiler): output must include protein ID → GO terms mapping in standard format
- **KEGG pathway mapping**: EC numbers from DeepFRI EC branch map directly to KEGG reactions
- **MEGAN6** metagenomics viewer: supports custom function assignments in standard format
- **Anvio** pangenomics: accepts custom annotation layers

The TSV output format proposed in §6 is directly compatible with R's `read.table` and Python's pandas. Additionally, provide an optional `--output-format {tsv,json,parquet}` flag.

---

## 9. Modularity for PPI Extension

### Design for Future PPI Features

The GCN architecture in DeepFRI is naturally extensible to protein-protein interaction features because graph convolution is already operating over protein contact graphs. Extension to PPI would involve representing a protein complex as a heterogeneous graph:

```
Single protein graph:     Protein complex graph:
Nodes: residues (N)       Nodes: residues from chain A + chain B
Edges: contacts (<10Å)    Edges: intra-chain contacts + inter-chain contacts
                          Interface edges flagged separately
```

**Modular interface to enable this:**

Define a `ProteinGraph` abstraction in the codebase:
```python
class ProteinGraph:
    nodes: np.ndarray  # [N, feature_dim] residue features
    edges: np.ndarray  # [N, N] adjacency matrix
    metadata: dict     # chain IDs, lengths, source info

class ProteinComplexGraph(ProteinGraph):
    chain_assignments: np.ndarray  # [N] chain index per residue
    interface_mask: np.ndarray     # [N, N] boolean for inter-chain contacts
```

The `Predictor` class should accept `ProteinGraph` objects, not raw file paths. This abstraction hides whether the graph represents a monomer or complex from the GCN inference code.

**Practical constraints:**
- PPI graph GCN training requires co-crystal structure data (PDB biological assemblies) — a much smaller training set than single-chain data
- Inference on complexes requires contact maps of complexes, not individual chains — this requires either experimental complex structures or protein-protein docking predictions (a separate hard problem)
- This is a research direction, not a near-term deliverable; the architecture should support it without requiring it

---

## 10. Testing and Validation

### What "Working at Scale" Means

Testing a scalability plan is not just unit testing. There are three distinct validation challenges:

**Challenge 1: Does the optimized pipeline produce the same predictions as the original?**
- Take 100 proteins with known contact maps from the original `examples/` directory
- Run original DeepFRI and the new ONNX pipeline
- Assert predictions match within floating-point tolerance (>0.99 Spearman correlation per GO term)

**Challenge 2: Does the structure acquisition give good enough contact maps?**
- Take 500 proteins with PDB structures (ground truth contact maps)
- Simulate the pipeline as if the PDB structures were unknown: find AlphaFold homologs, transfer contact maps
- Compare transferred contact maps against ground truth (contact precision at L/5 contacts)
- Measure GCN prediction Fmax with transferred vs. true contact maps

**Challenge 3: Does the pipeline perform well on the target domain (gut microbiome)?**
- Use the UHGP-100 subset of proteins that DO have UniProt annotations (as ground truth)
- Predict with the pipeline (leaving out the annotations during prediction)
- Compute Fmax per ontology
- Compare against EggNOG-mapper and sequence-only DeepFRI CNN

### Regression Test Suite

Minimum regression tests for CI/CD:
- `test_single_protein_cnn`: predict from sequence, assert expected GO terms
- `test_single_protein_gcn`: predict from contact map, assert expected GO terms
- `test_batch_matches_single`: verify batched ONNX matches per-protein results
- `test_checkpointing`: interrupt mid-run, resume, verify no duplicate predictions
- `test_large_protein`: protein >1000 residues (tests padding logic)
- `test_missing_structure`: verify CNN fallback works when no homolog found
- `test_output_tsv_format`: assert output format is parseable by pandas and EggNOG-downstream tools

### Benchmark Dataset for UHGP-scale Validation

The UHGP-50 cluster representatives (4.7M proteins) are the scalability target, with 200K as the immediate milestone. For validation:

1. Use CAFA5 (Critical Assessment of protein Function Annotation) 2023 dataset — contains experimentally validated function annotations for thousands of proteins, including some from gut microbiomes
2. Use the `nrPDB-GO_2019.06.18_test` dataset already in the repo (DeepFRI's original test set) for regression
3. For gut microbiome-specific validation: [UHGG](https://www.nature.com/articles/s41587-020-0603-3) proteins with known experimental phenotypes (antibiotic resistance genes, metabolic pathways validated by growth assays)

### Known Accuracy Risks

- **Training distribution shift**: DeepFRI was trained on PDB + Swiss-Model structures. Gut microbiome proteins are phylogenetically distant from most PDB proteins. The model is extrapolating. Expected accuracy drop: 5-20% relative to published benchmarks.
- **Novel folds**: Some gut microbiome proteins belong to novel protein families. GCN trained on known fold-space cannot generalize to truly novel topologies.
- **Multi-domain proteins**: The SumPooling operation in DeepFRI (`SumPooling` layer in `layers.py`) treats all residues equally. For multi-domain proteins where domains have different functions, this collapses domain-specific signals into noise.

---

## 11. Resource Requirements and Performance Targets

### Minimal Configuration (Laptop, No GPU)

**Hardware**: 16GB RAM, 8 CPU cores, 100GB free disk

**What works**:
- Testing on 1K-10K proteins: feasible (1-2 hours)
- Full 200K protein run: ~2-3 days (impractical but technically possible)

**Recommended limits**:
- `--max-proteins 10000` as default on CPU-only detection
- Clear warning message when >50K proteins are submitted without GPU

**Software stack**:
- ONNX Runtime (CPU) — no TensorFlow required
- MMseqs2 (CPU search against local FoldComp database)
- Databases: subset only (PDB + small AFDB download option, ~20GB)

### Full Configuration (Workstation / HPC)

**Hardware**: 64GB RAM, 32 CPU cores, 1-4× A100/H100 GPUs, 1TB NVMe storage

**Performance targets**:

| Stage | Time for 200K proteins | Notes |
|-------|----------------------|-------|
| EggNOG-mapper filter | ~2 hours | ~1K proteins/min on 32 CPU |
| MMseqs2 structure search | ~1 hour | GPU-accelerated MMseqs2 |
| Contact map transfer | ~30 min | Parallelized on 32 CPU |
| ONNX GCN inference (GPU) | ~2 hours | Batch size 64, A100 |
| ONNX CNN inference (GPU) | ~30 min | Faster, no contact map |
| Interpretability (GradCAM) | ~4 hours | Sequential bottleneck |
| Total | ~10 hours | End-to-end |

**Storage requirements**:
| Data | Size |
|------|------|
| AFDB sequence index (MMseqs2) | 80-120GB |
| FoldComp databases (AFDB + PDB) | 50-200GB |
| Pre-trained ONNX models | 2GB |
| Contact maps for 200K proteins | ~1GB |
| Output TSV | ~500MB |
| Interpretability JSON (optional) | ~20GB |

**Disk warning**: The interpretability output (GradCAM for all predictions) is large. For 200K proteins × median 20 GO terms × 300 residues × float32 = ~480GB as JSON. Use compressed binary format (HDF5 or Parquet) or generate on-demand via `deepfri-scale explain --protein UHGP_001`.

---

## 12. Risk Register and Critical Challenges

### R1: The Interpretability Claim Is Misleading (HIGH RISK)

**Description**: The 2024 adversarial study (arXiv:2512.00642) demonstrates that DeepFRI's GradCAM maps do not reliably identify functionally critical residues. Representing GradCAM output as "biologically meaningful" in documentation is scientifically inaccurate and could mislead biologists into making incorrect experimental decisions.

**Mitigation**:
- Document explicitly that GradCAM identifies structurally conserved positions, not causal functional residues
- Cross-reference with known active site databases rather than presenting GradCAM in isolation
- Consider PGExplainer as an optional better alternative
- Include a "caveat" box in all interpretability outputs

**If mitigation fails**: Omit residue-level attribution entirely from the initial release; add it as an advanced feature once properly validated.

### R2: Training Distribution Mismatch for Novel Microbial Proteins (HIGH RISK)

**Description**: DeepFRI was trained on PDB structures (mostly eukaryotic, characterized proteins) and Swiss-Model homology models. The UHGP contains many proteins from uncultured gut microorganisms with genuinely novel sequences and potentially novel folds. The accuracy drop from training distribution shift is unknown but could be substantial.

**Mitigation**:
- Measure sequence similarity of 200K UHGP proteins to DeepFRI's training set (nrPDB-GO sequences provided in repo)
- Flag predictions where the query sequence has <20% identity to any training set member
- Consider fine-tuning DeepFRI on experimentally validated gut microbiome annotations (CAZy, VFDB, ResFinder) if available

**If mitigation fails**: The tool produces unreliable predictions for novel proteins. In this case, EggNOG-mapper alone is more reliable for the high-novelty subset.

### R3: Contact Map Transfer Quality Degrades for Distant Homologs (HIGH RISK)

**Description**: The mDeepFRI approach of transferring contact maps from homologs works well at >70% identity. Between 30-50% identity (the range where the approach becomes most valuable), contact maps can diverge significantly due to insertions, deletions, and structural rearrangements. The GCN receives an incorrect graph and produces incorrect predictions.

**Mitigation**:
- Add TM-score threshold (>0.5) as secondary filter for contact map acceptance, in addition to sequence identity
- Use pLDDT masking to exclude unreliable contact predictions
- Validate on a gold-standard set: pairs of proteins with known structures at 30-50% identity

**If mitigation fails**: Lower the identity threshold for GCN branch activation from 30% to 50%, accepting more CNN fallbacks. This reduces throughput but improves reliability.

### R4: The Laptop Performance Claim Is Unrealistic (MEDIUM RISK)

**Description**: The requirement states the solution must support "a biologist's laptop with no GPU." At 200K proteins, CPU-only ONNX inference takes ~2-3 days. This is not "working" — it is technically possible but practically unusable.

**Mitigation**:
- Set honest expectations in documentation: laptop = up to 10K proteins, HPC = 200K+
- Provide a cloud-run option (AWS/Google Colab notebook)
- Implement automatic downsampling warning: "You have 200K proteins. Estimated runtime on CPU: 72 hours. Consider using --sample 10000 for testing or submitting to HPC."

**If mitigation fails**: This is a fundamental hardware physics constraint. No software optimization makes 200K protein inference fast on a laptop without a GPU. The user story for biologist-on-laptop must be scoped to smaller datasets.

### R5: AlphaFold DB Coverage Gap for Novel Gut Microbiome Proteins (MEDIUM RISK)

**Description**: AFDB covers UniProt sequences. Many UHGP proteins are from uncultured organisms not in UniProt. A 2021 analysis found >40% of UHGP proteins have no functional annotations, partly because they have no UniProt entries. The structure lookup hit rate may be lower than the expected 20-40%.

**Mitigation**:
- Include ESM Metagenomic Atlas (772M metagenome protein structures) in the database hierarchy — this specifically targets novel metagenome proteins
- Check coverage empirically on a 10K protein pilot before committing to the full 200K run

**If mitigation fails**: More proteins fall through to CNN branch. This is the designed fallback; document the branch distribution in output metadata.

### R6: GCN Handles Variable-Length Proteins Poorly for Very Long Proteins (MEDIUM RISK)

**Description**: The SumPooling operation in DeepFRI sums node embeddings across all residues. For a 1200-residue multi-domain protein vs. a 100-residue single-domain protein, the sum is dominated by the longer protein's higher residue count. The model was trained with `pad_len=1200`, so proteins longer than 1200 residues are truncated.

**Mitigation**:
- Use mean pooling instead of sum pooling for inference (can be done without retraining by post-processing)
- Explicitly truncate proteins to 1200 residues during preprocessing and document this limitation
- For proteins >1200 residues, consider domain splitting via HMMER domain coordinates

**If mitigation fails**: Accept lower accuracy for long proteins; flag them in output.

### R7: The EggNOG-mapper Pre-filter May Remove True Positives (LOW-MEDIUM RISK)

**Description**: Using EggNOG-mapper to filter "already annotated" proteins before DeepFRI assumes EggNOG's annotations are correct. EggNOG-mapper uses orthology transfer, which can fail or be incorrect for proteins in divergent lineages. DeepFRI might find different (and complementary) annotations for proteins that EggNOG "annotated" with low-quality hits.

**Mitigation**:
- Use EggNOG-mapper filter only for HIGH-confidence annotations (e-value <1e-10, coverage >80%)
- Run DeepFRI on proteins with EggNOG hits below this threshold
- Report EggNOG and DeepFRI annotations side-by-side, let user decide

### R8: Dependency on External Databases Creates Reproducibility Issues (LOW RISK)

**Description**: The pipeline depends on AlphaFold DB, ESMFold DB, and FoldComp databases that are updated over time. A run in 2026 may produce different results than a run in 2027 due to database version changes.

**Mitigation**:
- Always record database versions and download dates in output metadata
- Support `--freeze-db` mode that uses a pinned database snapshot
- Document database versions used in any published results

---

## 13. Recommended Decision Framework

### Before Building: The Validation Pilot

Before committing to full implementation, run a **2-week validation pilot**:

1. Sample 1,000 UHGP proteins spanning the novelty spectrum (binned by sequence identity to PDB)
2. Run EggNOG-mapper, DeepFRI original, mDeepFRI, and ESM2-based function prediction on this sample
3. Compare against any available ground truth (experimental annotations, curated databases)
4. Measure: hit rate by branch (GCN vs. CNN), coverage rate of structural databases, runtime per protein

**Decision criteria**:
- If GCN branch is engaged for <30% of proteins (most fall to CNN), the structure acquisition strategy needs revision
- If accuracy on novel proteins (<20% identity to PDB) is not significantly better than EggNOG-mapper, reconsider the entire DeepFRI investment for that subset
- If mDeepFRI already covers >80% of requirements, extend mDeepFRI rather than rebuilding

### Build vs. Extend Decision

| Scenario | Recommendation |
|----------|---------------|
| mDeepFRI handles structure acquisition and inference; gaps are only in packaging, interpretability, and workflow integration | **Extend mDeepFRI** with a thin wrapper |
| mDeepFRI cannot handle the 200K scale or UHGP database specifics | **New pipeline with mDeepFRI as library** |
| Pilot shows DeepFRI doesn't add value over EggNOG-mapper for UHGP | **Drop DeepFRI; invest in EggNOG + ESM2 fine-tuning** |

### Minimum Viable Product Scope

A realistic 3-month MVP should deliver:
1. mDeepFRI-based batch inference with ONNX (not a from-scratch build)
2. `pip install deepfri-scale` with `setup` and `annotate` subcommands
3. EggNOG-mapper pre-filter integration
4. EggNOG-compatible TSV output format
5. Nextflow and Snakemake modules
6. Checkpoint/resume support
7. Interpretability as Pfam domain cross-reference (NOT GradCAM as primary), with GradCAM as optional output with explicit caveats

**NOT in MVP**: PPI extension, INT8 quantization, PGExplainer, cloud integration, GUI.

### The Weakest Arguments in the Plan

In the spirit of devil's advocate, these are the plan's most vulnerable claims:

1. **"GradCAM provides interpretability"** — The 2024 adversarial study shows this is false for DeepFRI. Any plan that leads with GradCAM as the interpretability solution is scientifically questionable.

2. **"Structure-based prediction is worth the complexity"** — For truly novel proteins (no structural homolog), you fall back to CNN anyway. For proteins with structural homologs, EggNOG-mapper probably already annotates them (they have a characterized relative). The GCN adds the most value precisely in the hardest intermediate case: structural homolog exists but sequence is too divergent for orthology transfer.

3. **"The laptop configuration is supported"** — At 200K protein scale, this is a marketing statement, not an engineering reality. A laptop can run the tool, but cannot run the full task in a reasonable time.

4. **"200K proteins is the target"** — UHGP-100 has 170M proteins. UHGP-50 has 4.7M. The "200K" figure is a project milestone, not the actual scale of the problem. Any architecture that cannot scale beyond 200K is not truly solving the metagenomics problem.

5. **"DeepFRI generalizes to gut microbiome proteins"** — The model was not trained or validated on gut microbiome proteins. The published Fmax scores are for PDB proteins. Claiming similar accuracy for UHGP proteins requires empirical validation first.

---

## References

- Gligorijević et al. (2021), [Structure-based protein function prediction using graph convolutional networks](https://www.nature.com/articles/s41467-021-23303-9), *Nature Communications*
- Szczurek et al. (2022), [Comprehensive Functional Annotation of Metagenomes using DeepFRI](https://journals.asm.org/doi/10.1128/msystems.01178-22), *mSystems*
- [Metagenomic-DeepFRI (mDeepFRI)](https://github.com/bioinf-mcb/Metagenomic-DeepFRI), Małopolskie Centrum Biotechnologii
- [mDeepFRI Documentation](https://metagenomic-deepfri.readthedocs.io/en/latest/)
- [DeepFRI Demystified: Interpretability vs. Accuracy in AI Protein Function Prediction](https://arxiv.org/abs/2512.00642), arXiv:2512.00642 (December 2024)
- Almeida et al. (2021), [A unified catalog of 204,938 reference genomes from the human gut microbiome](https://www.nature.com/articles/s41587-020-0603-3), *Nature Biotechnology*
- Protein family annotation for UHGP by [DPCfam clustering](https://www.nature.com/articles/s41597-024-03131-4), *Scientific Data* (2024)
- [eggNOG-mapper v2: Functional Annotation at Metagenomic Scale](https://pubmed.ncbi.nlm.nih.gov/34597405/), *Molecular Biology and Evolution*
- [GPU-accelerated homology search with MMseqs2](https://www.nature.com/articles/s41592-025-02819-8), *Nature Methods* (2025)
