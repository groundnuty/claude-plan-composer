# Plan

# DeepFRI at Metagenomics Scale: A Critical Scalability Review

> **Critical review lens**: This document deliberately challenges every assumption, surfaces hidden risks, and identifies where optimism may outpace evidence. Claims are interrogated against the actual codebase and current literature.

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Codebase Reality Check](#2-codebase-reality-check)
3. [The Elephant in the Room: Prior Work](#3-the-elephant-in-the-room-prior-work)
4. [Architecture for Proteins Without 3D Structures](#4-architecture-for-proteins-without-3d-structures)
5. [Structure Coverage Strategy at Scale](#5-structure-coverage-strategy-at-scale)
6. [Inference Optimization](#6-inference-optimization)
7. [CLI and Packaging for Biologists](#7-cli-and-packaging-for-biologists)
8. [Interpretability: Making GCN Predictions Trustworthy](#8-interpretability-making-gcn-predictions-trustworthy)
9. [Workflow Integration](#9-workflow-integration)
10. [Modularity for Future PPI Extension](#10-modularity-for-future-ppi-extension)
11. [Testing and Validation](#11-testing-and-validation)
12. [Resource Requirements and Performance Targets](#12-resource-requirements-and-performance-targets)
13. [Devil's Advocate: The Hardest Questions](#13-devils-advocate-the-hardest-questions)
14. [Risk Register](#14-risk-register)
15. [Recommended Phased Approach](#15-recommended-phased-approach)

---

## 1. Executive Summary

This plan addresses scaling DeepFRI — a Graph Convolutional Network (GCN) for protein function prediction — to annotate 200,000 proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog. The approach centers on a tiered inference pipeline: proteins with available structures (from FoldComp-compressed AlphaFold/ESMfold databases or fast homology transfer) use the full GCN; proteins without structures fall back to the CNN branch or ESM2-derived pseudo-contact maps.

**Critical caveat upfront**: Metagenomic-DeepFRI (bioinf-mcb) already implements much of this pipeline. The plan addresses whether extending that existing work is preferable to a ground-up redesign, and where the existing tool falls short for the UHGP use case specifically. It also challenges five common but shaky assumptions: (a) that structures are the bottleneck for most proteins; (b) that DeepFRI outperforms simpler baselines for metagenomics targets; (c) that GradCAM provides biologically meaningful explanations; (d) that laptop support is realistic for GCN inference at this scale; and (e) that 200K proteins is the genuine target and not a proxy for a much larger problem.

---

## 2. Codebase Reality Check

### 2.1 What the Code Actually Does

Examining the DeepFRI source reveals several architectural constraints that will directly constrain any scalability plan:

**`deepfrier/Predictor.py` — Sequential processing loop**:
```python
for i, chain in enumerate(self.test_prot_list):
    A, S, seqres = self._load_cmap(self.chain2path[chain], cmap_thresh=cmap_thresh)
    y = self.model([A, S], training=False).numpy()[:, :, 0].reshape(-1)
```
Every protein is processed individually, with no batching. Each call crosses the Python-TF boundary once per protein. At 200K proteins this means 200K individual model invocations with corresponding Python overhead.

**`deepfrier/utils.py` — O(L²) distance matrix calculation**:
```python
for x in range(len(residues)):
    for y in range(len(residues)):
        one = residues[x]["CA"].get_coord()
        two = residues[y]["CA"].get_coord()
        distances[x, y] = np.linalg.norm(one-two)
```
This pure-Python double loop is O(L²) with Python overhead. For a 500-residue protein, this is 250,000 iterations. For 200K proteins of average length ~300 residues, this alone would take ~weeks on a laptop. This must be vectorized with NumPy (`np.linalg.norm(coords[:, np.newaxis] - coords[np.newaxis], axis=-1)`) as a prerequisite to any scalability work.

**`deepfrier/DeepFRI.py` — Model architecture**:
- Input: `(None, None)` contact map + `(None, 26)` one-hot sequence → no fixed padding constraint
- LSTM language model is loaded as frozen submodule — 1024-dim features per residue
- GCN layers operate on L×L adjacency matrix: **O(L²) memory per protein**
- SumPooling collapses residue-level representations to protein-level
- FuncPredictor outputs softmax over (GO term × {positive, negative}) — an unusual formulation
- Model saved as `.hdf5` with custom layer objects; fragile across TF version changes

**GradCAM implementation**:
- `compute_GradCAM` loops over every predicted GO term, then for every protein predicted to have that term
- For 200K proteins each annotated with ~5-10 GO terms, this means 1M-2M gradient computations
- GradCAM operates on `GCNN_concatenate` layer — this is the concatenation of all GCN layer outputs, not a final prediction layer

**CNN fallback (`predict_from_fasta`)**:
- Uses one-hot encoding only (26-dim per residue)
- Processes through same Dense + Dropout layers without graph convolution
- Significantly lower accuracy than GCN branch (the original paper documents this gap, with AUPR dropping ~10-20% depending on ontology)

### 2.2 Immediate Blockers at Scale

| Issue | Impact | Severity |
|-------|--------|----------|
| Sequential per-protein inference | 200K × overhead | Critical |
| Python double-loop distance matrix | ~weeks on CPU | Critical |
| O(L²) contact map memory | OOM for proteins >1000 aa | High |
| .hdf5 + custom objects | TF version lock-in | High |
| GradCAM at scale | 1M+ gradient passes | High |
| Threshold=0.1 hardcoded for all GO terms | Systematic over/under-prediction | Medium |
| GO terms from 2019 | Deprecated/obsolete terms in output | Medium |
| `open(filename, 'rU')` in load_FASTA | Deprecated Python 3 mode | Low |

---

## 3. The Elephant in the Room: Prior Work

### 3.1 Metagenomic-DeepFRI Already Exists

Before designing a new architecture, the plan must honestly assess **Metagenomic-DeepFRI** (github.com/bioinf-mcb/Metagenomic-DeepFRI), which already implements:

1. **MMseqs2 database search** against FoldComp structure databases (PDB, AlphaFold, ESMAtlas)
2. **Contact map transfer** from the best sequence match to the query protein
3. **Intelligent fallback**: GCN when structure found, CNN when not
4. **ONNX-format models** for inference (2-12× speedup over original TF)
5. **Multi-ontology support**: MF, BP, CC, EC
6. **GPU auto-detection**

**Critical question**: Is the task here to extend Metagenomic-DeepFRI, or to rebuild it? The plan below assumes the latter has legitimate justification (e.g., better interpretability, deeper UHGP-specific customization, updated models, integration into a specific pipeline). But teams should seriously consider forking Metagenomic-DeepFRI rather than starting fresh.

**Where Metagenomic-DeepFRI falls short for this use case**:
- Python 3.11-3.12 only (narrow compatibility)
- Does not produce per-residue interpretability output at scale
- No native Snakemake/Nextflow module
- No confidence calibration or uncertainty quantification
- AlphaFold database coverage may miss novel UHGP proteins
- No UHGP-specific benchmark or validation set
- Contact map transfer quality degrades at <30% sequence identity (common for dark metagenome proteins)

### 3.2 The Simpler Alternative: Homology-Based Annotation

**Devil's advocate**: For most UHGP proteins, EggNOG-mapper v2 (DIAMOND search against eggNOG 5 database + orthology transfer) achieves comparable or better precision than DeepFRI on the overlapping annotation space, runs in hours not days, requires no GPU, and requires far less infrastructure. DeepFRI's unique value is for proteins with **no homologs** in any database — the true "dark proteome."

What fraction of UHGP proteins have no usable homologs? The UHGP paper reports ~40% lack functional annotations, but this means annotations in existing databases, not that they have no homologs. EggNOG-mapper likely covers the majority of those 40% at low e-value. The genuinely "dark" fraction — where DeepFRI's structural approach adds unique value — may be 5-15%.

**Recommendation**: Run EggNOG-mapper first. Use DeepFRI only on proteins that EggNOG-mapper fails to annotate with high confidence. This reduces the DeepFRI workload by 80-90% and concentrates computational resources where they matter.

---

## 4. Architecture for Proteins Without 3D Structures

### 4.1 The Structure Coverage Landscape

For UHGP proteins, structure availability follows a hierarchy:

| Tier | Source | Expected Coverage | Quality |
|------|--------|------------------|---------|
| T1 | PDB (experimental) | ~1-5% | Very High |
| T2 | AlphaFold DB v4 | ~20-40% | High (pLDDT >70) |
| T3 | ESM Metagenomic Atlas | ~30-60% | Medium-High |
| T4 | FoldSeek homology transfer | ~10-20% additional | Variable |
| T5 | ESMFold de novo | remaining | Lower |
| T6 | ESM2 contact prediction | all | Approximate |
| T7 | CNN (no structure) | all (fallback) | Low |

The key insight: the ESM Metagenomic Atlas already covers >617M metagenomic proteins with predicted structures. Given that UHGP is a metagenomics catalog, a large fraction of the 200K targets likely already have structures in ESMAtlas or can be matched there. This should be verified before any de novo computation.

### 4.2 Recommended Tiered Architecture

```
Input: 200K UHGP protein sequences (FASTA)
        │
        ▼
[Step 1] MMseqs2 search vs. ESMAtlas + AlphaFold + PDB (FoldComp format)
        │
        ├──[Match found, pident ≥ 30%, coverage ≥ 0.8]──►  GCN branch
        │                                                    (transferred contact map)
        │
        ├──[No match or low identity]──► ESMFold de novo    ──► GCN branch
        │         (GPU only; skip on CPU-only environments)
        │
        └──[No structure, CPU-only mode]──► ESM2 contact    ──► GCN branch
                                           prediction        (approximate)
                                           OR
                                           ──► CNN branch (sequence only)
```

**Critical caveat on contact map transfer quality**:
Contact maps transferred from a 35% identity homolog are not equivalent to genuine contact maps of the query protein. The GCN was trained on real contact maps; transferred maps introduce systematic errors particularly in loop regions and variable surface patches. DeepFRI's predictions degrade meaningfully below 50% sequence identity. The plan must report confidence tiers based on contact map source.

### 4.3 ESM2 Contact Prediction as Pseudo-Structure

ESM2 attention heads encode residue-residue contact information without requiring 3D structure. The model can generate a pseudo-contact map by averaging attention logits across relevant layers. This approach:
- Runs on CPU in seconds per protein
- Produces approximate but useful contact graphs
- Has been validated for function prediction tasks

**Critical challenge**: DeepFRI's GCN was not trained on ESM2 attention-derived contact maps. Using them requires either (a) fine-tuning on ESM2-contact maps, or (b) accepting unvalidated domain shift. Option (a) requires labeled training data with ESM2-derived contacts; option (b) may produce overconfident but unreliable predictions. Neither option is trivial.

**Alternative worth benchmarking**: Simply use the ESM2 embeddings directly as sequence features (replacing DeepFRI's LSTM language model) and train a new classifier. This is what ESM-based function predictors do. It may outperform DeepFRI + approximate contact maps for the dark proteome.

### 4.4 Storage Strategy for Contact Maps

FoldComp stores structures at **13 bytes per residue** in compressed format, compared to ~100+ bytes/residue in raw PDB format. For 200K proteins averaging 300 residues:
- FoldComp compressed: 200K × 300 × 13B ≈ **780 MB** total
- Raw .npz contact maps (float32, L×L): 200K × 300² × 4B ≈ **72 GB**

**Architecture decision**: Do not store pre-computed float32 contact matrices. Instead, store FoldComp-compressed structures and compute contact matrices on-the-fly during inference. The decompress-then-threshold step takes milliseconds and saves 100× storage.

For a database-backed approach (HPC/server):
- Use FoldComp's SQLite-backed indexed database for O(1) structure retrieval
- Cache hot structures (recently accessed) in compressed NumPy format in RAM
- Avoid materializing O(L²) float32 matrices until immediately before inference

---

## 5. Structure Coverage Strategy at Scale

### 5.1 Prioritized Search Strategy

**Phase 1 — Bulk database search (hours, CPU-parallelizable)**:
```bash
# Search against FoldComp databases in order of reliability
mmseqs2 easy-search uhgp_200k.fasta esmatlas_db results.tsv tmp \
    --min-seq-id 0.3 -c 0.8 --cov-mode 0 --alignment-mode 3
```
Expected: covers 60-80% of proteins. Remaining 20-40% need structure prediction.

**Phase 2 — De novo structure prediction for unmatched proteins (GPU-only)**:
ESMFold at ~2-14 seconds per protein (GPU): 40K remaining × 5 sec avg ≈ **55 GPU-hours** on a single V100/A100. This is entirely feasible in a single overnight run on a workstation or a 2-hour HPC job with 30-node parallelism.

**Critical point**: On a **laptop without GPU**, ESMFold inference is not practical. CPU inference for ESMFold (690M parameters) takes ~5-10 minutes per protein — 40K × 7 minutes = **194,000 minutes ≈ 135 days**. The plan must be honest about this: full coverage at laptop scale is not achievable. The laptop mode must restrict to: (a) database-matched structures (already computed), or (b) CNN/ESM2-contact fallback.

**Phase 3 — Coverage audit**:
After phases 1-2, report:
- % with experimental structure (T1)
- % with high-confidence predicted structure (pLDDT ≥ 70)
- % with transferred contact map (identity range)
- % CNN fallback
- % with no annotation possible

### 5.2 Novel Microbial Target Strategy

For truly novel proteins (no homologs anywhere):
1. **ESMFold + FoldSeek search back** against PDB: sometimes a structural match exists with no sequence match
2. **ESM2 contact prediction** as described above
3. **Ensemble uncertainty**: run both GCN (ESM2-contact) and CNN branches; report divergence as a signal of high uncertainty
4. **Domain decomposition**: many novel proteins contain recognizable domains embedded in novel contexts. HHpred or Pfam can identify domains; contact maps for domains can be transferred separately and stitched

**Warning**: "Novel" in metagenomics often means "novel to databases" not "novel in biology." Dark UHGP proteins frequently turn out to be distant homologs of known proteins once better search tools (HHblits, phmmer with larger MSAs) are applied. Exhausting homology search before invoking de novo prediction is the correct order of operations.

---

## 6. Inference Optimization

### 6.1 Immediate Optimizations (No Architecture Change)

**Vectorized distance matrix**:
Replace the Python double loop with NumPy broadcasting. This alone provides ~100-1000× speedup for the preprocessing step.

**Model export to ONNX**:
Metagenomic-DeepFRI already demonstrated 2-12× speedup from ONNX conversion. The TF → ONNX → ONNX Runtime path:
- Enables quantization (INT8) for additional 2-4× speedup on CPU
- Removes TF dependency from the inference environment
- Makes deployment to environments without TF possible

**GCN batch inference**:
The current code calls `model([A, S])` for each protein individually. TF/ONNX supports batched inference, but the variable-length nature of protein sequences requires padding. The original training code already handles this (see `get_batched_dataset` with `padded_batch`). Inference should use the same approach: group proteins into length buckets, pad within bucket, run batched inference.

Example batching strategy:
```python
# Group by length bracket to minimize padding waste
buckets = [(0,128), (128,256), (256,512), (512,1024), (1024, inf)]
for low, high in buckets:
    batch = [p for p in proteins if low <= len(p.seq) < high]
    run_batched_inference(batch, pad_len=high)
```

**GradCAM at scale**:
Do not compute GradCAM for all 200K proteins. The current implementation computes a separate gradient pass per GO term per protein. For a protein predicted with 10 GO terms, that is 10 forward+backward passes. For 200K proteins, this is 2M gradient computations — impractical for bulk annotation.

Proposed approach:
1. Always compute predictions (forward pass only) for all proteins
2. Compute GradCAM only when explicitly requested (flag `--saliency`) or for a user-defined subset
3. Cache and store gradient activations efficiently (hdf5 compressed)

### 6.2 Throughput Targets

| Mode | Hardware | Expected throughput |
|------|----------|-------------------|
| CNN only | Laptop CPU (8 cores) | ~500-1000 proteins/min |
| GCN + ONNX, batch | Laptop CPU (8 cores) | ~50-100 proteins/min |
| GCN + ONNX, batch | GPU workstation | ~500-2000 proteins/min |
| GCN + TensorRT | A100 GPU | ~3000-8000 proteins/min |

**200K proteins at GCN/ONNX on GPU**: ~1.7-6.7 hours. Feasible.
**200K proteins at GCN/ONNX on CPU laptop**: ~33-67 hours. Marginal; users need to accept overnight-to-multiday runs.

### 6.3 Memory Management

The O(L²) contact map is the dominant memory consumer for long proteins. A 1000-residue protein requires a 1000×1000 float32 matrix = 4 MB. In a batch of 32 such proteins: 128 MB just for contact maps.

Mitigation strategies:
- **Sparse adjacency representation**: the contact map is typically sparse (15-30% contacts at 10Å threshold). Store as sparse matrix, expand only at model input
- **Length cap**: truncate proteins >1200 residues at multiple overlapping windows, run separately, aggregate predictions
- **Streaming inference**: never load more than batch_size × max_L² contact maps into RAM simultaneously

---

## 7. CLI and Packaging for Biologists

### 7.1 Target User Profile

The target user — a microbiome researcher accustomed to EggNOG-mapper or HUMAnN — expects:
- `conda install` or `pip install` with no compilation
- One command to run: `deepfri-metag run --input my_proteins.fasta --out results/`
- Results as a standard TSV/CSV that opens in Excel or R
- No need to understand what a contact map is
- Progress bar and estimated time to completion
- Clear error messages when something goes wrong

**Current state**: DeepFRI requires manual model download, manual model_config.json creation, separate invocations per ontology, no progress reporting, and produces JSON output. None of this is acceptable for the target user.

### 7.2 Package Structure

```
deepfri-metag/
├── src/deepfri_metag/
│   ├── __init__.py
│   ├── cli.py              # Typer/Click CLI
│   ├── pipeline.py         # Orchestration
│   ├── search.py           # MMseqs2 wrapper
│   ├── structure.py        # FoldComp, ESMFold wrappers
│   ├── inference.py        # ONNX inference engine
│   ├── interpretability.py # GradCAM + alternatives
│   ├── output.py           # TSV/JSON/GFF output formatters
│   └── models/             # Model metadata, config
├── tests/
├── pyproject.toml          # PEP 517 build
└── README.md
```

**Dependency strategy**:
- Core (required): `numpy`, `onnxruntime`, `biopython`, `mmseqs2` (conda), `click`/`typer`, `rich` (progress)
- Structure (optional, GPU): `esmfold`, `foldcomp`
- Development: `pytest`, `hypothesis`

The ONNX runtime separates inference from TensorFlow entirely. Users on laptops do not need TensorFlow installed. This is a significant simplification.

### 7.3 CLI Design

```bash
# Minimal: sequence-only, no structure, laptop-friendly
deepfri-metag annotate --input proteins.fasta --output results.tsv

# Standard: with structure search, auto-mode
deepfri-metag annotate --input proteins.fasta --output results/ \
    --database /path/to/esmatlas_foldcomp \
    --ontology mf bp cc ec

# Full: GPU, de novo ESMFold for unmatched
deepfri-metag annotate --input proteins.fasta --output results/ \
    --database /path/to/esmatlas_foldcomp \
    --denovo-structure --gpu 0 \
    --saliency-subset top100

# Database download helper
deepfri-metag download-db esmatlas-hq --output /data/dbs/
deepfri-metag download-models --output /data/models/

# Validation mode
deepfri-metag validate --input predictions.tsv --reference ground_truth.tsv
```

### 7.4 Output Format

Primary output: TSV (compatible with EggNOG-mapper output format for drop-in comparison):
```
protein_id  GO_term        GO_name                  score  source     confidence_tier
UHGP_00001  GO:0003824    catalytic activity        0.847  GCN_T2     high
UHGP_00001  GO:0046872    metal ion binding         0.623  GCN_T2     high
UHGP_00002  GO:0005488    binding                   0.312  CNN_T7     low
```

`source` encodes the inference pathway (GCN_T1 = experimental structure, GCN_T2 = AlphaFold, GCN_T4 = FoldSeek transfer, CNN_T7 = sequence-only fallback). This is critical for helping biologists interpret confidence levels.

Optional outputs:
- JSON with raw scores (compatible with original DeepFRI format)
- Per-protein saliency maps (when `--saliency` requested)
- Summary statistics: coverage per tier, GO term distribution

---

## 8. Interpretability: Making GCN Predictions Biologically Meaningful

### 8.1 The GradCAM Problem

The 2024 analysis (Jha et al., arxiv 2512.00642) reveals a fundamental problem with DeepFRI's GradCAM:

**DeepFRI's GradCAM identifies structurally conserved residues, not functionally deterministic ones.** Mutating the highest-scoring residues does not change predictions; the model requires >2/3 of all residues to be mutated before misclassification occurs. This implies the model learns a diffuse structural signature, not a localized active site.

**Why this matters for metagenomics**: A biologist who sees "residues 45-52 are highlighted for ATP binding" and looks them up against a Pfam Walker-A motif will be reassured. A biologist who is shown structural scaffold residues highlighted as "important for ATP binding" will be misled. At metagenomics scale, most predictions are not manually reviewed — the interpretability output must not create false confidence.

### 8.2 Recommended Interpretability Stack

**Layer 1 — GradCAM (retained for backward compatibility)**:
Keep existing GradCAM but add explicit caveats in output: "GradCAM highlights structurally important regions correlated with this function. These are not necessarily catalytic residues."

**Layer 2 — Excitation Backpropagation (add)**:
More precise than GradCAM; produces sparser, more localized attributions. Implemented as alternative gradient propagation rule. Useful for identifying potential active sites.

**Layer 3 — Cross-reference against known databases (new)**:
After prediction and saliency computation:
1. BLAST/HHblits highlighted residues against UniProt active site annotations
2. Map to known Pfam domain architectures (is the highlighted region in a conserved domain?)
3. For EC predictions: cross-reference against PROSITE patterns and BRENDA reaction sites
4. For GO CC predictions: cross-reference against SignalP/TMHMM predictions

This transforms an opaque score into a verifiable hypothesis: "DeepFRI predicts GO:0004364 (glutathione transferase activity); top residues (Y9, K44, G65) overlap with PROSITE PS00062 (GST_N domain signature)."

**Layer 4 — Confidence calibration**:
The hardcoded threshold `self.thresh = 0.1*np.ones(len(self.goterms))` is deeply problematic. GO terms vary enormously in frequency and difficulty. A 0.1 threshold appropriate for GO:0003824 (catalytic activity, ~30% of proteins) is wildly wrong for GO:0004553 (hydrolase activity, acting on glycosyl bonds, ~2% of proteins).

Solution: calibrate per-GO-term thresholds using Platt scaling or isotonic regression on a held-out evaluation set. Report calibrated probabilities alongside raw scores.

**Layer 5 — Structure visualization integration**:
When a structure is available, output PyMOL/ChimeraX commands that color the protein by GradCAM score. This single feature dramatically increases biological utility — biologists can literally see where the model "looks."

```python
# Auto-generate PyMOL coloring script
def generate_pymol_script(prot_id, seq, saliency_scores, go_term):
    ...
    return f"color_by_saliency.pml"
```

### 8.3 Critical Warning on Interpretability at Scale

**Do not present GradCAM outputs as validated active sites.** At metagenomics scale, it is impossible to manually verify even a fraction of the interpretability outputs. The temptation will be to show heatmaps as if they are confirmed functional sites. This could mislead downstream experimental work.

Recommended language for all saliency outputs: "Predicted functional residues based on gradient-weighted class activation mapping. These residues should be experimentally validated before conclusions are drawn."

---

## 9. Workflow Integration

### 9.1 The Standard Microbiome Analysis Stack

Microbiome researchers typically use:
- **Assembly**: MetaSPAdes, MEGAHIT
- **Gene prediction**: Prodigal, FragGeneScan
- **Annotation**: EggNOG-mapper, Prokka, HUMAnN3
- **Functional profiling**: HUMAnN3, KEGG pathways
- **Taxonomy**: Kraken2, MetaPhlAn4
- **Workflow management**: Snakemake or Nextflow

DeepFRI-metag must fit into this stack as an annotation step, not replace it.

### 9.2 Snakemake Module

```python
# rules/deepfri_annotation.smk

rule deepfri_download_dbs:
    output:
        db = directory("resources/dbs/esmatlas_hq"),
        models = directory("resources/models/deepfri")
    shell:
        "deepfri-metag download-db esmatlas-hq --output {output.db} && "
        "deepfri-metag download-models --output {output.models}"

rule prodigal_predict_proteins:
    input: "data/{sample}/assembly.fa"
    output: "data/{sample}/proteins.faa"
    shell: "prodigal -i {input} -a {output} -f aa -p meta"

rule deepfri_annotate:
    input:
        proteins = "data/{sample}/proteins.faa",
        db = "resources/dbs/esmatlas_hq",
        models = "resources/models/deepfri"
    output:
        annotations = "results/{sample}/deepfri_annotations.tsv",
        stats = "results/{sample}/deepfri_stats.json"
    threads: 8
    resources:
        mem_mb = 16000,
        gpu = 1  # optional; pipeline runs without GPU
    shell:
        "deepfri-metag annotate "
        "--input {input.proteins} "
        "--database {input.db} "
        "--models {input.models} "
        "--threads {threads} "
        "--output {output.annotations} "
        "--stats {output.stats}"

rule merge_annotations:
    input:
        eggnog = "results/{sample}/eggnog_annotations.tsv",
        deepfri = "results/{sample}/deepfri_annotations.tsv"
    output: "results/{sample}/merged_annotations.tsv"
    script: "scripts/merge_annotations.py"
```

**Key design choices**:
- Snakemake resource declaration for optional GPU: runs with or without
- Separate database download rule with cached output
- Merge step combines DeepFRI with EggNOG-mapper rather than replacing it
- `threads` passed through to control CPU parallelism

### 9.3 Nextflow Module (for HPC environments)

```nextflow
process DEEPFRI_ANNOTATE {
    tag "$meta.id"
    label 'process_high'
    label 'process_gpu'

    input:
    tuple val(meta), path(proteins)
    path database
    path models

    output:
    tuple val(meta), path("*_annotations.tsv"), emit: annotations
    tuple val(meta), path("*_stats.json"),      emit: stats

    script:
    def gpu_flag = task.accelerator ? "--gpu 0" : ""
    """
    deepfri-metag annotate \\
        --input $proteins \\
        --database $database \\
        --models $models \\
        --threads $task.cpus \\
        $gpu_flag \\
        --output ${meta.id}_annotations.tsv
    """
}
```

### 9.4 Output Compatibility

The TSV output format should mirror EggNOG-mapper column headers where possible, enabling drop-in comparison and merging with existing pipelines. Critical shared columns:
- `query` (protein ID)
- `GO_terms` (comma-separated GO IDs — same format as eggNOG-mapper)
- `KEGG_ko`, `COG_category` (empty if not predicted, to preserve column structure)

---

## 10. Modularity for Future PPI Extension

### 10.1 Why This Is Harder Than It Sounds

The task specifies that the architecture should support future extension to **protein-protein interaction (PPI) features**. This is a significant design constraint because:

1. **GCN for PPI requires a different graph definition**: In DeepFRI, the graph nodes are residues and edges are contact maps within a single protein. For PPI, graph nodes are proteins and edges are interaction pairs. This is a fundamentally different model architecture.

2. **Dual-protein models**: Predicting whether two proteins interact (or the interface residues) requires encoding both proteins simultaneously — either as a combined graph or through separate encoders with a cross-attention interaction module.

3. **Training data scarcity**: PPI training data is sparse and biased toward well-studied organisms. For gut microbiome proteins, high-quality PPI labels are nearly nonexistent.

4. **Interface prediction vs. interaction prediction**: These are different tasks. Interaction prediction answers "do these two proteins bind?" Interface prediction answers "which residues form the binding interface?" Both require different architectures.

### 10.2 Modular Design for PPI Extension

Design the encoder as a reusable module:

```python
class ProteinEncoder(nn.Module):
    """
    Shared encoder for single-protein and PPI tasks.
    Input: sequence (one-hot or LM embeddings) + contact map
    Output: residue-level features (L × d) + protein-level features (d)
    """
    def __init__(self, gcn_dims, lm_dim=1024):
        ...

    def forward(self, seq, cmap):
        # returns (residue_features [L × d], protein_features [d])
        ...

class FunctionPredictor(nn.Module):
    """Single-protein GO/EC predictor."""
    def __init__(self, encoder, output_dim):
        self.encoder = encoder
        ...

class PPIPredictor(nn.Module):
    """Future PPI predictor. Reuses same encoder."""
    def __init__(self, encoder):
        self.encoder = encoder
        self.cross_attention = CrossAttentionModule(...)
        self.interaction_head = InteractionHead(...)

    def forward(self, seq1, cmap1, seq2, cmap2):
        res1, prot1 = self.encoder(seq1, cmap1)
        res2, prot2 = self.encoder(seq2, cmap2)
        # Cross-attention over residue features
        interface = self.cross_attention(res1, res2)
        return self.interaction_head(prot1, prot2, interface)
```

**Critical warning**: The "reuse encoder" approach assumes the same residue-level features are useful for both function prediction and interaction prediction. This is plausible (both require structural awareness) but unproven. The GCN encoder trained for GO term classification may not generalize well to PPI interface prediction without fine-tuning.

### 10.3 Realistic PPI Roadmap

- **Phase 0** (now): Build the function predictor with a modular encoder
- **Phase 1** (6 months post-function deployment): Validate that encoder features transfer to known PPI benchmarks (SKEMPI, PDBbind)
- **Phase 2** (12 months): Add PPI interaction head; train on STRING DB + BioGRID with microbial protein coverage
- **Phase 3**: Interface-level prediction for gut microbiome protein complexes

---

## 11. Testing and Validation

### 11.1 Unit Tests

**Model inference tests**:
```python
def test_gcn_inference_single_protein():
    """GCN produces valid GO predictions for a known protein."""
    # Use 1S3P-A from examples/ — has known experimental structure
    # Assert predictions contain expected GO terms
    # Assert scores are in [0, 1]
    # Assert no NaN/Inf values

def test_cnn_fallback_inference():
    """CNN produces predictions from FASTA sequence only."""

def test_distance_matrix_vectorized():
    """Vectorized distance matrix equals nested loop output."""
    # Property test: both methods give identical results

def test_contact_map_threshold():
    """Thresholded contact map is binary."""

def test_batch_inference_equals_sequential():
    """Batched inference gives same results as sequential."""
    # Critical: ensures batching doesn't introduce numerical errors
```

**Integration tests**:
```python
def test_full_pipeline_with_catalogue():
    """End-to-end pipeline on example catalogue."""

def test_foldcomp_decompression():
    """FoldComp decompressed structure gives valid contact map."""

def test_mmseqs2_search():
    """Search against example database returns expected match."""

def test_output_format_compatibility():
    """Output TSV is parseable by EggNOG-mapper merge script."""
```

### 11.2 Benchmark Against Ground Truth

**Critical methodological issue**: DeepFRI was trained and evaluated on PDB proteins. The UHGP proteins are metagenomic — they were never in the training set. But validating predictions for UHGP proteins requires ground truth, which is exactly what we don't have (that's why we're running the tool).

Validation strategy:
1. **Hold-out set from characterized UHGP representatives**: For the ~30% of UHGP proteins that do have annotations (typically from cultured isolates), hold out a test set, run the pipeline blind, and evaluate Fmax and AUPR
2. **Cross-comparison with EggNOG-mapper**: On the annotated fraction, compare DeepFRI predictions to EggNOG-mapper predictions. High agreement validates the pipeline; high divergence warrants investigation
3. **Benchmarks on standard datasets**: Reproduce published DeepFRI performance on nrPDB-GO_2019.06.18 test set — if the reimplemented pipeline doesn't match published numbers, something is wrong
4. **Domain transfer test**: Evaluate specifically on proteins with AlphaFold/ESMFold structures vs. contact map transfer vs. CNN fallback. Performance differences should inform confidence tiers

**Regression suite**:
Store the predictions on the 4 example proteins in `examples/` and assert them in CI. Any optimization that changes predictions should require explicit review.

### 11.3 What "Validation" Cannot Do

**Devil's advocate**: True validation of dark proteome predictions is impossible without experimental data. For UHGP proteins with no known function, there is no ground truth. Any "validation" on annotated proteins is subject to selection bias — annotated proteins are not representative of the dark proteome. The plan should be honest: DeepFRI predictions for novel metagenomics proteins are **computational hypotheses**, not validated annotations. This must be communicated clearly in all outputs.

---

## 12. Resource Requirements and Performance Targets

### 12.1 Minimal Configuration: Laptop (No GPU)

**Target**: A biologist's MacBook or Linux laptop, 16 GB RAM, 8 CPU cores, no GPU.

**What is feasible**:
- CNN-only inference: 200K proteins in **3-7 hours** (ONNX, batched, 8 cores)
- GCN with pre-computed contact maps (from FoldComp DB, pre-downloaded): 200K proteins in **12-24 hours**
- Structure database search (MMseqs2, local DB): 200K proteins in **1-3 hours**

**What is NOT feasible**:
- ESMFold de novo structure prediction (690M parameter model, needs GPU)
- GradCAM for all 200K proteins (too slow)
- Storing 72 GB of pre-computed float32 contact maps (RAM + disk constraint)

**Honest recommendation for laptop users**:
Run in "laptop mode" which (1) skips de novo structure prediction, (2) searches only against a local pre-built FoldComp subset (~10 GB for high-confidence AlphaFold Swiss-Prot), (3) uses CNN fallback for unmatched proteins, (4) disables GradCAM. Annotates 200K proteins in ~8-16 hours overnight. This should be the default mode.

**Storage budget for laptop**:
- Pre-built structure database (AlphaFold Swiss-Prot FoldComp): **2.9 GB**
- DeepFRI ONNX model files (4 ontologies × GCN + CNN): ~**800 MB**
- Temporary working files: **2-5 GB**
- Output (TSV + JSON): **~50-200 MB**
- **Total: ~7-9 GB** — feasible on most laptops

### 12.2 Full Configuration: GPU Workstation or HPC Node

**Target**: A workstation with 1-2 GPUs (V100/A100, 16-80 GB VRAM) or HPC node.

**What is feasible**:
- Full GCN inference with structure search: 200K proteins in **2-4 hours**
- ESMFold de novo for ~40K unmatched proteins: **~8 hours** (V100) / **~2 hours** (A100)
- GradCAM for top 5% most interesting proteins: **~2 hours**
- Total wall time: **~6-14 hours** (parallelizable to 1-2 hours with multiple nodes)

**HPC resource profile**:
```
GPU: 1-4× A100 (40GB) or equivalent
CPU: 16-32 cores
RAM: 64-128 GB
Storage: 500 GB scratch (for temp structures + working files)
Time: 6-14 hours wall (single node) → 1-2 hours (4-node HPC job)
```

### 12.3 Performance Targets

| Metric | Target (Laptop) | Target (GPU) |
|--------|----------------|--------------|
| 200K protein annotation | ≤24 hours | ≤8 hours |
| Coverage (structure found) | ≥50% | ≥80% |
| GCN fraction | ≥30% | ≥80% |
| CNN fraction | ≤70% | ≤20% |
| Precision (Fmax, MF) | >0.40 (CNN) / >0.52 (GCN) | same |
| Peak RAM | ≤12 GB | ≤64 GB |
| Output file size | ≤500 MB | ≤500 MB |
| GradCAM (optional) | N/A | ≤4h (10K proteins) |

---

## 13. Devil's Advocate: The Hardest Questions

### 13.1 Does DeepFRI Actually Beat Simpler Baselines for UHGP?

The 2024 comparative study (Briefings in Bioinformatics) found that **MMseqs2 and BLASTp consistently outperform DeepFRI for homology-based function transfer** under default parameters. For proteins with any usable homologs, simple sequence search + annotation transfer is competitive or superior.

DeepFRI's advantage is specifically for proteins with **no usable homologs**. For the UHGP, what fraction of the 200K targets truly have no homologs? If it's 10%, then DeepFRI adds unique value for 20K proteins — worthwhile. If it's 2%, then the elaborate infrastructure may not be justified.

**Required pre-experiment**: Before building this pipeline, run EggNOG-mapper and DIAMOND on all 200K proteins. Measure what fraction remains unannotated. Build the complex infrastructure only if the gap is large enough to justify the investment.

### 13.2 Is the GCN Actually Better Than CNN for Metagenomic Proteins?

DeepFRI's GCN outperforms CNN by ~10-20% AUPR on **PDB proteins with experimental structures**. But for metagenomic proteins with:
- Contact maps transferred from a 35% identity homolog
- Contact maps derived from ESMFold predictions (LDDT ~0.68 vs. >0.9 for AF2)
- Contact maps from ESM2 attention (not 3D coordinates at all)

...the gap narrows and may reverse. Introducing noisy structural information as additional input could harm predictions relative to the CNN baseline. **This must be benchmarked, not assumed.**

ESMFold structures achieve mean LDDT ≈ 0.68, compared to AlphaFold's ≈ 0.85 and experimental structures' ≈ 0.95. For proteins where ESMFold is the only structure source, the contact map quality may be insufficient to provide GCN improvement over CNN.

### 13.3 Is the GO Term Vocabulary Dangerously Stale?

DeepFRI uses GO terms from **June 2019**. As of 2026, the Gene Ontology has undergone significant revision. Obsolete terms have been deprecated and merged; new terms have been added. A prediction of "GO:0004556" (alpha-glucosidase activity, obsolete) in the output is actively harmful — it maps to a GO term that no longer exists or has been renamed.

**Required step**: Map all model output GO terms against the current GO release before any user-facing output. Flag predictions that map to obsolete terms. This is a correctness issue, not just a feature.

### 13.4 Is the 200K Target a Realistic Scope?

The UHGP-50 catalog (clustered at 50% identity) contains **4.7 million** protein clusters. The UHGP-90 contains **13.9 million**. The 200K target appears to be a UHGP-50 subset — perhaps a specific genus subset or the "unannotated" fraction.

**The risk**: The infrastructure built for 200K may need to scale to 4.7M (UHGP-50) or beyond. Decisions made for 200K that don't scale (e.g., in-memory contact map storage, single-process MMseqs2) will become bottlenecks. Design for 10× from day one.

### 13.5 What is the True Failure Mode of the Architecture?

The single most likely failure mode of the full pipeline is **silent errors that pass all tests but produce biologically wrong results**. Specifically:

1. **Contact map transfer with wrong alignment**: If MMseqs2 finds a homolog but the alignment is wrong, the transferred contact map will be shifted relative to the query sequence. The GCN will use a misaligned structure-sequence pair. There is no error — just wrong predictions with high confidence.

2. **FoldComp decompression artifacts**: FoldComp uses torsion angle representation. Decompressed structures have ~0.08 Å backbone RMSD from the original but can have locally larger errors. For very short motifs (active sites), this can flip contact assignments.

3. **ESMFold on disordered proteins**: UHGP contains many intrinsically disordered proteins. ESMFold will predict a structure for them, but the predicted structure is meaningless. The GCN will process a meaningless contact map. Outputs should include an IDR prediction step (IUPred2A or SPOT-Disorder) to flag proteins predicted to be largely disordered.

---

## 14. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|-----------|
| DeepFRI GCN does not outperform CNN for metagenomics proteins | Medium | High | Benchmark before full deployment |
| GO term vocabulary staleness corrupts output | High | High | GO term update step mandatory |
| Contact map transfer quality below threshold | High | Medium | Report confidence tiers in output |
| ESMFold on disordered proteins yields junk predictions | High | Medium | IDR prediction filter |
| Silent alignment errors in contact map transfer | Medium | High | Alignment quality score filter (e-value, coverage) |
| Metagenomic-DeepFRI already solves the problem | High | Medium | Fork existing tool, don't rebuild |
| GradCAM misleads biologists | High | High | Add caveats; use ensemble of methods |
| 200K is actually 4.7M | Medium | High | Design for 10× from day one |
| TF version lock-in breaks ONNX conversion | Medium | Medium | Test ONNX export early; pin TF version |
| Training domain shift (PDB → metagenomics) | High | Medium | Benchmark, report expected accuracy drop |
| Laptop users have insufficient disk (>10 GB for DBs) | High | Medium | Offer "mini" database option (~500 MB) |
| GPU memory OOM for very long proteins (>1500 aa) | Medium | Medium | Length-based routing to CPU or windowed inference |

---

## 15. Recommended Phased Approach

### Phase 0: Baseline Assessment (2 weeks)

Before writing a line of code:
1. Run EggNOG-mapper v2 on all 200K UHGP proteins. Measure unannotated fraction.
2. Search all 200K against ESMAtlas + AlphaFold DB with MMseqs2. Measure structure coverage.
3. Assess whether Metagenomic-DeepFRI can be directly applied. Run it on a 10K subset and evaluate output.
4. Update GO terms in existing DeepFRI models — all terms, map obsolete → current.
5. Establish baseline Fmax on a validation set of annotated UHGP proteins.

**Decision gate**: If EggNOG-mapper annotates >80% of proteins and structure coverage is >80%, the marginal value of a custom pipeline is low. Proceed only if the dark fraction justifies the investment.

### Phase 1: Core Pipeline (4-6 weeks)

1. Fork Metagenomic-DeepFRI or build equivalent with:
   - Vectorized distance matrix (fix the double loop)
   - ONNX model export and batched inference
   - FoldComp structure database integration
   - Confidence tier annotation in output
   - GO term vocabulary update
2. Basic Snakemake rule
3. Unit tests + regression suite on example proteins
4. Benchmark: GCN vs. CNN at different identity thresholds for contact map transfer

### Phase 2: Usability (2-3 weeks)

1. `pip install deepfri-metag` with model/DB auto-download
2. Typer/Click CLI with `--help` and progress bars
3. EggNOG-mapper-compatible TSV output
4. Laptop mode (no GPU required, limited DB, overnight feasible)
5. PyMOL visualization script generation

### Phase 3: Interpretability (3-4 weeks)

1. Ensemble interpretability: GradCAM + Excitation Backpropagation
2. Cross-reference against Pfam/PROSITE/UniProt active site annotations
3. Per-term confidence calibration (Platt scaling)
4. IDR filter for disordered proteins
5. Clear uncertainty communication in output

### Phase 4: Scale Hardening (2-3 weeks)

1. Nextflow module for HPC
2. Streaming inference for large input files (don't load all 200K into RAM)
3. Sparse adjacency matrix representation
4. Windowed inference for very long proteins (>1500 aa)
5. Parallelization across multiple GPUs/nodes

### Phase 5: PPI Foundation (6 months later)

1. Modular encoder extraction (shared between function and PPI)
2. PPI benchmark on STRING/BioGRID data
3. Microbial PPI dataset curation for fine-tuning
4. Interface prediction prototype

---

## Appendix: Key Architecture Invariants

These design decisions must hold throughout all phases:

1. **Confidence tiers in all outputs**: Every prediction must carry its structural evidence tier (T1-T7). Never report a GCN prediction without indicating whether it came from an experimental structure or a 30% identity transferred contact map.

2. **GO term currency**: Before any output leaves the pipeline, map all GO terms against the current release. Obsolete terms must not appear in user-facing results.

3. **Laptop-first design**: The core annotation pipeline (without de novo structure prediction) must complete in <24 hours on a modern laptop with 16 GB RAM and no GPU. GPU is an enhancement, not a requirement.

4. **Benchmark before claiming improvement**: Every optimization must be validated against the published DeepFRI Fmax on the original nrPDB-GO test set. Batch processing, ONNX conversion, and contact map approximations must not silently degrade accuracy.

5. **Interpretability caveats are mandatory**: GradCAM and saliency outputs must include explicit warnings that highlighted residues are structural correlates of function, not necessarily catalytic sites, and require experimental validation.

6. **Don't be a hero**: Metagenomic-DeepFRI, ESMAtlas, and FoldComp are production-grade tools developed by expert teams. Integrate and extend them. Do not reinvent them.

---

## References and Further Reading

- Gligorijević et al. (2021). Structure-based protein function prediction using graph convolutional networks. *Nature Communications*. https://www.nature.com/articles/s41467-021-23303-9
- Metagenomic-DeepFRI pipeline. https://github.com/bioinf-mcb/Metagenomic-DeepFRI
- Steinegger Lab. FoldComp: a library and format for compressing protein structures. *Bioinformatics* (2023). https://pmc.ncbi.nlm.nih.gov/articles/PMC10085514/
- Lin et al. (2023). Evolutionary-scale prediction of atomic-level protein structure with a language model. *Science*. https://www.science.org/doi/10.1126/science.ade2574
- ESM Metagenomic Atlas. https://esmatlas.com/about
- Jha et al. (2024). DeepFRI Demystified: Interpretability vs. Accuracy in AI Protein Function Prediction. arXiv:2512.00642
- Camargo et al. (2023). Comprehensive Functional Annotation of Metagenomes. *mSystems*. https://journals.asm.org/doi/10.1128/msystems.01178-22
- Cantalapiedra et al. (2021). eggNOG-mapper v2: Functional Annotation at the Metagenomic Scale. *Mol. Biol. Evol.* https://academic.oup.com/mbe/article/38/12/5825/6379734
- Almeida et al. (2021). A unified catalog of 204,938 reference genomes from the human gut microbiome. *Nature Biotechnology*. https://www.nature.com/articles/s41587-020-0603-3
- GPU-accelerated MMseqs2 (2025). *Nature Methods*. https://www.nature.com/articles/s41592-025-02819-8
- DPFunc (2024). Accurately predicting protein function via deep learning with domain-guided structure information. *Nature Communications*. https://www.nature.com/articles/s41467-024-54816-8
