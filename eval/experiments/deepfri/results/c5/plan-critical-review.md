# Plan

## DeepFRI Metagenomics Scalability: A Critical-Review Perspective

**Author perspective:** Devil's advocate — challenging assumptions, surfacing hidden risks, and identifying where this plan might fail.

---

## Table of Contents

1. [Executive Challenge: Why This Plan Might Already Be Obsolete](#executive-challenge)
2. [Landscape Assessment: What Already Exists](#landscape-assessment)
3. [Architecture for Structure-Less Proteins at Scale](#architecture-structure-less)
4. [Structure Leverage Strategies: Contested Assumptions](#structure-leverage)
5. [Inference Optimization](#inference-optimization)
6. [CLI and Packaging Design](#cli-packaging)
7. [Interpretability: The Uncomfortable Truth](#interpretability)
8. [Workflow Integration](#workflow-integration)
9. [Modularity and Future Extension](#modularity)
10. [Testing and Validation](#testing-validation)
11. [Resource Requirements and Performance Targets](#resource-requirements)
12. [Risk Register](#risk-register)
13. [Self-Assessment](#self-assessment)

---

## 1. Executive Challenge: Why This Plan Might Already Be Obsolete {#executive-challenge}

Before a single line of code is written, this project must confront an uncomfortable question: **Metagenomic-DeepFRI (mDeepFRI) already exists, is pip-installable, reaches v1.1.10 as of January 2026, and addresses most of the stated problems.**

The mDeepFRI pipeline (bioinf-mcb/Metagenomic-DeepFRI) provides:
- MMseqs2-based structure database searching (FoldComp/AlphaFold/ESMFold)
- Sequence-only fallback for unstructured proteins
- ONNX-based inference (2–12× speedup over TensorFlow)
- `pip install mdeepfri` installation
- Contact map alignment without de novo structure prediction

**Critical question before proceeding:** Is this plan proposing a reimplementation of mDeepFRI, a wrapper around it, a critique of it, or something genuinely novel? The answer changes the entire technical direction. Any plan that ignores mDeepFRI and proposes solutions it already provides is building in a vacuum.

The following plan proceeds under the assumption that mDeepFRI exists but has identifiable weaknesses that justify a new or complementary effort — particularly around interpretability, biological validation rigor, and the fundamental accuracy trade-offs between structure-based and sequence-only predictions.

---

## 2. Landscape Assessment: What Already Exists {#landscape-assessment}

### 2.1 The mDeepFRI Solution (bioinf-mcb)

| Feature | mDeepFRI Status | Gaps/Risks |
|---------|-----------------|------------|
| Structure-less proteins | Sequence-only fallback via DeepFRI | No comparison against pure PLM baselines |
| Structure sourcing | FoldComp compressed AlphaFold/ESMFold | ESMFold degrades on truly novel sequences |
| Inference speed | ONNX runtime, 2–12× faster | Still TF model under the hood; conversion artifacts possible |
| Installation | `pip install mdeepfri` | External binaries (MMseqs2) complicate "pure pip" claim |
| Interpretability | Not addressed | Critical gap |
| Workflow integration | CLI only | No Snakemake/Nextflow modules |
| GPU/CPU flexibility | CUDA auto-detection | Laptop usability not benchmarked |

### 2.2 Competing Approaches Not Considered in the Original Problem Statement

The problem statement frames DeepFRI as the solution and asks only how to scale it. This is a form of **confirmation bias** — DeepFRI was chosen before alternatives were evaluated. The following tools challenge this assumption:

**ProteInfer (Google Research):** Pure sequence-based transformer for GO annotation. No structure required. Published approach achieves competitive Fmax on CAFA benchmarks. If ProteInfer or ESM2-based classifiers match DeepFRI accuracy, the entire structural complexity of this plan becomes unnecessary overhead.

**EggNOG-mapper v2:** Already widely deployed by the target user base. Uses Diamond/MMseqs2 alignment, orthology assignment, GO transfer. Handles millions of proteins routinely. The question is whether DeepFRI adds meaningful precision beyond what EggNOG-mapper provides, particularly for sequences below 30% identity to known proteins (the twilight zone where structural information would theoretically help).

**Key challenge to address explicitly:** At what sequence identity threshold does DeepFRI's structure-aware GCN actually outperform sequence-only methods? If the answer is "only below 30% identity," and if ESMFold degrades on those same low-identity sequences, the two limitations cancel each other out.

### 2.3 The UHGP Scale Problem Reframed

The task states "200K proteins from UHGP." This requires scrutiny:
- **UHGP-100 contains 170.6 million proteins** (100% identity clusters)
- **UHGP-50 contains 4.7 million proteins** (50% identity clusters, the non-redundant set)
- **200K proteins is a tiny fraction of UHGP** — this is a subset, probably a specific taxonomic group or functional category

The implication: if the plan scales to 200K proteins, it does **not** scale to UHGP. A plan claiming "metagenomics scale" must be honest that 200K is a pilot, not a production target. The actual production challenge is 4.7M–170M proteins depending on redundancy tolerance.

---

## 3. Architecture for Structure-Less Proteins at Scale {#architecture-structure-less}

### 3.1 The Core Problem: Two Prediction Modes

The critical design challenge is routing proteins between two prediction paths:

```
Input proteins (FASTA)
        │
        ▼
┌───────────────────┐
│  MMseqs2 search   │  Against FoldComp DB (AlphaFold/PDB)
│  (structural DB)  │
└───────────────────┘
        │
   Hit found? ───Yes──▶ Contact map alignment ──▶ GCN prediction (structure-aware)
        │
       No
        │
        ▼
  Sequence-only ──────────────────────────────▶ LSTM/PLM prediction (sequence-only)
  prediction
```

This architecture is exactly mDeepFRI's pipeline. The critical question is what happens at the **accuracy seam** between the two paths, and whether the seam is communicated to users.

### 3.2 Proposed Architecture (with Risks Annotated)

**Stage 1: Input Processing**
- Accept FASTA input; validate sequences (remove invalid AA codes, flag short sequences <50 AA which GCN cannot handle)
- Cluster at 90% identity (MMseqs2 linclust) to reduce redundancy before processing
- **Risk:** Clustering introduces a choice of representative. If the representative has a structure and cluster members don't, predictions may not transfer accurately across the cluster

**Stage 2: Structure Database Search**
- Search against priority-ordered FoldComp databases:
  1. PDB experimental structures (highest confidence)
  2. AlphaFold Swiss-Prot (high-quality predictions for known proteins)
  3. AlphaFold TrEMBL (broad but heterogeneous quality)
  4. ESMFold Metagenomic Atlas (widest coverage, lowest average quality)
- Report pLDDT-equivalent confidence scores alongside predictions
- **Risk:** The ordering assumes quality correlates with database tier. AlphaFold predictions for gut microbiome proteins in TrEMBL may have systematically lower pLDDT than ESMFold predictions for the same proteins in some cases. Quality must be evaluated per-protein, not per-database tier

**Stage 3: Contact Map Transfer**
- Use PyOpal sequence alignment to transfer contact maps from structural hits to query sequences
- Apply the mDeepFRI approach: aligned regions use transferred contacts; unaligned terminal regions use sequence-only embedding
- **Risk:** Contact map transfer assumes structural homology given sequence homology. Below 30% sequence identity, this assumption breaks down — precisely the regime where structural information would be most valuable. The architecture helps most where it is needed least

**Stage 4: Prediction Routing**
- Structural path: full GCN with transferred contact maps
- Sequence-only path: LSTM branch of DeepFRI (or PLM-based alternative)
- **Critical design decision:** Expose prediction path in output so users know which mode was used. Do not blend outputs without provenance

**Stage 5: Output and Provenance**
- Per-protein output: GO terms, scores, prediction path (structural/sequence-only), structural hit identity, pLDDT confidence
- Aggregate statistics: fraction of proteins with structural hits, distribution of hit identities, score distributions

### 3.3 The Missing Alternative: Pure PLM Approach

A critically underexplored alternative: skip structure entirely and use ESM2 or ESM-IF embeddings as input to a GO classifier. Published evidence (2024) shows ESM1b achieves Fmax of 0.626 on MF, 0.456 on BP, 0.736 on CC — competitive with DeepFRI's best structure-aware results.

**The honest comparison this plan must make:** Run ESM2-based sequence-only prediction against DeepFRI-with-structure on the 200K UHGP subset. If the accuracy difference is within noise for typical gut microbiome proteins, the entire structural infrastructure is over-engineering.

---

## 4. Structure Leverage Strategies: Contested Assumptions {#structure-leverage}

### 4.1 What the Plan Assumes vs. What Evidence Shows

**Assumption:** Using predicted structures (AlphaFold, ESMFold) for structure-aware inference improves accuracy over sequence-only predictions.

**Challenge:** DeepFRI's original paper notes that "the sequence branch of the model has the largest weight, thus even if the predicted structure is erroneous, it will have a minor effect on the prediction." This is a double-edged admission. It means:
1. Structure errors don't catastrophically hurt accuracy (good)
2. Structure adds marginal signal above the sequence branch (problematic for justifying structural complexity)

**Assumption:** AlphaFold/ESMFold coverage is sufficient for gut microbiome proteins.

**Challenge:** ESMFold accuracy degrades specifically when sampling "structurally uncharacterized regions of sequence space" — exactly where novel gut microbiome proteins live. A 2024 metagenomic-scale analysis found only one genuinely novel fold among 2.3M re-predicted proteins, suggesting predictors are interpolating rather than extrapolating. The structures they produce for truly novel proteins may be geometrically plausible but functionally misleading.

### 4.2 Contact Map Transfer: The 30% Identity Cliff

Contact map transfer from a structural homolog to a query sequence is valid when:
- Sequence identity >30% (reasonable structural conservation assumed)
- The aligned region covers the functional domain
- Gaps/insertions don't disrupt domain topology

For UHGP proteins that fail to find structural hits above 30% identity (a substantial fraction in a diverse gut microbiome), the fallback is sequence-only prediction. The architecture must be transparent about this and should not present transferred contact maps from low-identity hits as equivalent to experimental or high-confidence predicted structures.

**Recommendation:** Apply a hard cutoff: contact maps are only transferred when alignment identity exceeds 30% AND query coverage exceeds 60%. Below these thresholds, force the sequence-only path even if a structural hit exists. Log all such decisions.

### 4.3 Storage Strategy

FoldComp achieves ~3× better compression than alternatives with 0.08Å reconstruction error. For the recommended database tiers:

| Database | Raw size | FoldComp size |
|----------|----------|---------------|
| AlphaFold Swiss-Prot | ~40 GB | ~2.9 GB |
| AlphaFold TrEMBL | ~23 TB | ~1.1 TB |
| ESMFold Metagenomic | ~15 TB | ~114 GB |

**Critical storage design decision:** Do not require users to download multi-terabyte databases. The CLI should:
1. Default to AlphaFold Swiss-Prot only (2.9 GB, manageable for laptops)
2. Support remote API queries for on-demand structure retrieval as fallback
3. Make TrEMBL/ESMFold databases optional, documented, and separately downloaded

**Risk:** Remote API queries (AlphaFold EBI API) introduce network dependency, rate limits, and latency that destroy throughput at 200K+ protein scale. The plan must explicitly prohibit remote-only mode for production runs.

---

## 5. Inference Optimization {#inference-optimization}

### 5.1 The TensorFlow Performance Problem

The original DeepFRI TensorFlow implementation processes proteins sequentially and loads the model for each prediction batch. Identified bottlenecks:

1. **Model loading overhead:** `.hdf5` model loaded per run, not per protein — but if multiple processes run in parallel, each loads independently (no shared memory)
2. **Variable-length sequence handling:** GCN requires padding to the largest protein in the batch, wasting compute for heterogeneous-length batches
3. **Contact map generation:** CPU-bound; O(n²) per protein length for distance matrix computation

### 5.2 ONNX Conversion (mDeepFRI Approach)

mDeepFRI converts DeepFRI to ONNX Runtime for 2–12× speedup. Critical caveats:

- **Custom ops:** DeepFRI uses `MultiGraphConv` — a custom TensorFlow operation. ONNX conversion requires validating that this op converts correctly. Subtle numerical differences in converted models have been documented in the literature
- **Model validation after conversion:** Any ONNX-converted model must be validated against the original TF model on a test set before production deployment. mDeepFRI presumably does this, but users building custom pipelines must not skip this step
- **The 2–12× range is extremely wide:** This suggests performance varies dramatically by protein length, batch composition, and hardware. Claims of "12× speedup" likely apply to GPU-GPU comparison or specific protein length ranges. Laptop CPU performance may see 2× at best

### 5.3 Recommended Optimization Stack

**Batching strategy:**
- Sort proteins by length before batching (minimize padding waste)
- Batch size: dynamic, targeting ~1000 residues total per batch (not fixed N proteins)
- Use `torch.utils.data.DataLoader`-style parallel preprocessing with prefetch

**Model format:**
1. **GPU available:** ONNX with CUDA execution provider (or TensorRT for NVIDIA GPUs)
2. **CPU only:** ONNX with CPU execution provider, or quantized model (INT8) via ONNX quantization
3. **Apple Silicon:** CoreML conversion or ONNX with CoreML backend

**Throughput targets (to be validated empirically):**
| Hardware | Mode | Target throughput |
|----------|------|-------------------|
| Laptop CPU (M2/Ryzen 7) | Sequence-only ONNX | 50–200 proteins/min |
| Laptop CPU (M2/Ryzen 7) | Structure-aware ONNX | 10–50 proteins/min |
| GPU workstation (RTX 3090) | Structure-aware ONNX+CUDA | 500–2000 proteins/min |
| HPC node (8× A100) | Distributed structural | 5,000–20,000 proteins/min |

**Critical caution:** These estimates are derived from general GCN inference benchmarks and mDeepFRI documentation; they have not been measured for DeepFRI specifically. The plan **must include an empirical benchmarking phase** on representative UHGP data before committing to performance targets.

**Estimated time for 200K proteins:**
- Laptop (sequence-only): 17–67 hours (impractical for a single run; needs chunking and resumability)
- Laptop (structure-aware): 67–333 hours (entirely impractical without structural caching)
- GPU workstation (structure-aware): 1.7–6.7 hours (feasible)
- HPC node: 10–40 minutes (production viable)

**This reveals a critical design requirement:** The laptop use case is only realistic for sequence-only predictions on subsets. Honest documentation must state this. Packaging DeepFRI as a "runs on your laptop" tool for 200K proteins is misleading.

### 5.4 Checkpointing and Fault Tolerance

At 200K proteins, a pipeline crash at 80% completion represents hours of lost compute. The implementation must:
- Write incremental output (per-batch results) as computation proceeds
- Maintain a progress database (SQLite is sufficient) recording which proteins have been processed
- Support `--resume` flag that skips already-processed proteins
- Validate output completeness before declaring success

This is not optional for metagenomics-scale work. EggNOG-mapper implements this; any replacement must match it.

---

## 6. CLI and Packaging Design {#cli-packaging}

### 6.1 The Biologist's Expectation vs. Reality

The target users are described as "microbiome researchers accustomed to EggNOG-mapper or HUMAnN." Let's be precise about what that means:

EggNOG-mapper's actual installation:
```bash
pip install eggnog-mapper
# Then: download ~20-55 GB of databases
# Then: verify diamond/hmmer are in PATH
# Actual: conda install -c bioconda eggnog-mapper
```

The "pip install && run" promise is a myth even for EggNOG-mapper. The realistic minimum viable installation requires:
1. Conda environment (Python dependency management is routinely broken in bioinformatics)
2. External binary installation (MMseqs2, in the case of this pipeline)
3. Database download (non-trivial size)

**Recommendation:** Provide a `conda install -c bioconda deepfri-meta` package alongside pip. Bioinformatics users default to conda. Fighting this is fighting the ecosystem.

### 6.2 CLI Design

```bash
# Minimum viable command (laptop use case)
deepfri annotate --input proteins.fasta --output results/

# Production command (HPC use case)
deepfri annotate \
  --input uhgp_subset.fasta \
  --output results/ \
  --db-dir /data/foldcomp_dbs/ \
  --db alphafold_swissprot alphafold_trembl \
  --threads 32 \
  --gpu \
  --batch-size auto \
  --resume \
  --format tsv json

# Database management
deepfri db download --db alphafold_swissprot --out /data/foldcomp_dbs/
deepfri db list
deepfri db verify --db-dir /data/foldcomp_dbs/
```

### 6.3 Output Format: Must Interoperate

The output must be designed for downstream consumption, not just human reading:

**TSV output** (EggNOG-mapper-compatible columns where possible):
```
query_name  go_term    go_name                      score  ontology  pred_mode  struct_hit  struct_id
protein_1   GO:0003824  catalytic activity           0.823  MF        structural P12345      0.87
protein_2   GO:0008150  biological_process            0.445  BP        sequence   -           -
```

**Critical design choice:** Include `pred_mode` (structural vs. sequence) and `struct_hit_identity` in every row. Without this provenance, downstream users cannot assess prediction reliability. This metadata is what differentiates a research-grade tool from a black box.

### 6.4 Configuration File Support

Complex deployments (HPC clusters, different database sets per project) need YAML/TOML configuration:

```yaml
databases:
  - type: alphafold_swissprot
    path: /data/foldcomp/swissprot.foldcomp
  - type: pdb
    path: /data/foldcomp/pdb.foldcomp

inference:
  batch_size: auto
  device: cuda
  min_alignment_identity: 0.30
  min_query_coverage: 0.60

output:
  formats: [tsv, json]
  include_gradcam: false  # expensive; off by default
```

---

## 7. Interpretability: The Uncomfortable Truth {#interpretability}

### 7.1 GradCAM is Broken for Biological Validation

This section contains the most critical finding in the entire plan. A December 2024 preprint (arXiv:2512.00642, "DeepFRI Demystified: Interpretability vs. Accuracy in AI Protein Function Prediction") demonstrates that DeepFRI's GradCAM interpretability is **functionally unreliable**:

**Finding 1:** When residues identified as most important by GradCAM were mutated to their least similar amino acid counterparts, DeepFRI correctly predicted the same GO terms with the same confidence. The "important" residues could be completely replaced without affecting prediction.

**Finding 2:** For the lac repressor (330 AA), 206 mutations were required before the model misclassified — 62% of the entire sequence had to be changed. This means the model is making predictions based on distributed pattern matching across the full sequence, not on specific functional residues.

**Finding 3:** GradCAM has low sparsity — it identifies broad regions rather than specific sites. PGExplainer is more precise (identifies specific active sites), but PGExplainer is not implemented in DeepFRI.

**What this means for the plan:**

1. **GradCAM outputs should not be presented as "functional residues"** to biologists. Current DeepFRI documentation implies GradCAM highlights biologically meaningful sites. This is misleading and potentially harmful to research decisions.

2. **A regulatory or drug discovery context** cannot rely on GradCAM for mechanistic justification. The paper explicitly notes this limitation.

3. **The interpretability requirement in the problem statement must be addressed differently** than simply enabling GradCAM output.

### 7.2 A Realistic Interpretability Framework

**Tier 1: Prediction provenance (achievable)**
- Report structural hit identity, database source, alignment coverage
- Report sequence identity to known annotated proteins
- Provide a "confidence rationale": high score + high structural hit identity + known annotation = high confidence; low score + sequence-only + novel protein = low confidence
- This is metadata, not mechanistic interpretation, but it is honest and actionable

**Tier 2: Structural context (achievable with effort)**
- If a structural hit exists, map high-confidence GO predictions onto the structural hit's known active site residues
- Cross-reference with UniProt active site annotations for the structural homolog
- This transfers biological knowledge from the homolog, not from the model

**Tier 3: True mechanistic interpretability (research gap)**
- Replace GradCAM with PGExplainer (graph-aware, more precise per arXiv:2512.00642)
- Validate that highlighted residues are actually causal by cross-referencing with mutagenesis databases (e.g., UniProt variants, dbSNP functional variants)
- This requires model retraining or architecture modification — not achievable as a pipeline feature

**Tier 4: Experimental validation support (pipeline feature)**
- Output shortlists of candidate functional residues (Tier 3) formatted for primer design or mutagenesis experimental validation
- Integrate with AlphaFold2 multimer for binding site prediction if protein complex data exists
- This bridges computational prediction to experimental follow-up

### 7.3 Honest Communication with Users

The pipeline must include in its documentation and per-run reports:
- A section titled "Limitations of AI-based GO annotation" explaining what the scores mean and don't mean
- A warning that GradCAM residue highlights are correlative, not causal
- Guidance on when to trust predictions (high identity to known proteins, multiple independent tools agree) vs. when to treat as hypotheses requiring validation

---

## 8. Workflow Integration {#workflow-integration}

### 8.1 Standard Bioinformatics Pipeline Compatibility

The key integration points for metagenomics workflows:

**Input compatibility:**
- FASTA from Prodigal (gene prediction from assembled contigs)
- FASTA from FragGeneScan (gene prediction from short reads)
- Standard UniRef/UniProt FASTA format
- Compressed input (`.gz`, `.bz2`) without manual decompression

**Output compatibility:**
- TSV compatible with EggNOG-mapper output columns (allows drop-in replacement comparison)
- GFF3 annotation output for genome browsers
- JSON for programmatic access
- DIAMOND/BLAST tabular for alignment-based downstream tools

**Snakemake module:**
```python
rule deepfri_annotate:
    input:
        fasta = "{sample}/proteins.faa"
    output:
        tsv = "{sample}/deepfri_annotations.tsv",
        json = "{sample}/deepfri_annotations.json"
    params:
        db_dir = config["deepfri_db_dir"]
    threads: config.get("deepfri_threads", 8)
    shell:
        "deepfri annotate --input {input.fasta} "
        "--output {output.tsv} --db-dir {params.db_dir} "
        "--threads {threads} --format tsv json"
```

**Nextflow module:**
```nextflow
process DEEPFRI_ANNOTATE {
    tag "$meta.id"

    input:
    tuple val(meta), path(fasta)
    path(db_dir)

    output:
    tuple val(meta), path("*.tsv"), emit: tsv
    tuple val(meta), path("*.json"), emit: json

    script:
    """
    deepfri annotate \\
        --input $fasta \\
        --output ${meta.id}.deepfri \\
        --db-dir $db_dir \\
        --threads $task.cpus
    """
}
```

### 8.2 nf-core Module Submission

The highest-impact integration is an nf-core module submission. nf-core modules are the standard for bioinformatics pipeline integration (used by hundreds of pipelines). A properly submitted nf-core module would immediately make DeepFRI-meta available to any nf-core pipeline user.

**Requirements for nf-core module:**
- Dockerfile-based container (Biocontainers standard)
- Test data included in the module test suite
- bioconda recipe for conda compatibility
- Compliance with nf-core module template

This should be treated as a first-class deliverable, not an afterthought.

### 8.3 Integration Risk: Database Path Management

The single most common failure mode in bioinformatics pipeline integration is database path management. The tool must:
- Support `DEEPFRI_DB_DIR` environment variable (pipeline-friendly)
- Support per-run `--db-dir` flag (overrides environment)
- Fail fast and clearly when databases are missing: "Database not found at /path/. Run `deepfri db download` first."
- Validate database integrity at startup (checksum verification)

---

## 9. Modularity and Future Extension {#modularity}

### 9.1 Protein-Protein Interaction Extension

The problem statement requests that the architecture support future extension to protein-protein interaction (PPI) features. This has specific implications for the GCN architecture:

**Current DeepFRI limitation:** The GCN operates on single-protein contact maps. PPI requires either:
1. Multi-protein contact maps (protein complex graphs) — requires AlphaFold-Multimer predictions
2. PPI embedding (separate encoder for the interaction partner, concatenated with query embedding)
3. Dual-graph architecture (one graph per protein, cross-attention mechanism)

**Architectural recommendation for extensibility:**

The data pipeline should be designed to accept multi-protein inputs from day one, even if the initial model only processes single proteins. The contact map format should support:
- Single protein: `N × N` symmetric matrix
- Protein complex: `(N1 + N2) × (N1 + N2)` matrix with inter-protein contacts in off-diagonal blocks

The model interface should accept a `complex_mode` flag that determines how the GCN aggregates multi-protein graphs.

**Risk:** AlphaFold-Multimer predictions for 200K novel gut microbiome proteins are computationally prohibitive. PPI extension at metagenomics scale may require precomputed complex predictions from STRING database or similar resources, with the same structural coverage limitations described for single-protein structures.

### 9.2 Plugin Architecture

For long-term extensibility, the pipeline should separate concerns:

```
deepfri_meta/
├── core/
│   ├── searcher.py          # Structure DB search (pluggable backend)
│   ├── aligner.py           # Contact map alignment
│   ├── predictor.py         # Model inference (pluggable model backend)
│   └── reporter.py          # Output generation
├── models/
│   ├── deepfri_gcn.py       # Original GCN model
│   ├── plm_classifier.py    # PLM-based sequence-only model
│   └── base.py              # Abstract model interface
├── interpreters/
│   ├── gradcam.py           # GradCAM (with caveats documented)
│   ├── pgexplainer.py       # PGExplainer (more reliable)
│   └── provenance.py        # Structural provenance reporting
└── cli/
    └── main.py
```

This structure allows swapping model backends (e.g., replacing DeepFRI GCN with a newer model) without changing the search/alignment/reporting infrastructure.

---

## 10. Testing and Validation {#testing-validation}

### 10.1 The Validation Problem: Ground Truth is Sparse

The fundamental challenge in validating this pipeline on UHGP proteins is that **40% of UHGP lacks functional annotations** — and those that do have annotations likely obtained them through EggNOG-mapper or similar homology-based tools. Validating DeepFRI against EggNOG-mapper annotations is circular: both tools rely on sequence homology to known proteins.

True validation requires:
1. **Experimental validation** of predicted annotations for a small subset of novel proteins
2. **Cross-tool comparison** using CAFA-style held-out evaluation (predictions made before annotations are released)
3. **Consistency checking** across tools for overlapping protein sets

### 10.2 Testing Framework

**Unit tests (code correctness):**
- Contact map generation from PDB/NPZ inputs
- ONNX model numerical equivalence to TF model (within tolerance)
- Alignment score computation
- Output format validation (TSV schema, JSON schema)

**Integration tests (pipeline correctness):**
- End-to-end run on 100 proteins with known GO annotations
- Checkpoint/resume behavior (simulate crash at 50%, verify resume from 50%)
- CLI argument validation and error messages
- Database integrity check behavior

**Benchmark tests (performance validation):**
- Throughput on representative protein length distributions
- Memory usage under large batches
- GPU vs. CPU inference parity check

**Biological validation (accuracy):**
- DeepFRI-meta vs. EggNOG-mapper on UHGP proteins with Swiss-Prot annotations (most reliable ground truth)
- DeepFRI-meta vs. ProteInfer (sequence-only baseline comparison)
- DeepFRI-meta structure-aware mode vs. sequence-only mode (internal comparison to quantify structure contribution)
- Confusion analysis: where does DeepFRI-meta fail systematically?

### 10.3 Critical Validation Gaps to Address

**Gap 1: Structure mode vs. sequence mode accuracy difference**
The plan cannot justify the structural complexity without empirically demonstrating that structure-aware predictions are more accurate than sequence-only predictions on the target protein set. This comparison must be run on UHGP proteins, not just benchmark proteins.

**Gap 2: Novel protein accuracy**
Standard benchmarks (CAFA, DeepFRI test set) are dominated by proteins with known homologs. UHGP proteins in the twilight zone (<30% identity to any known protein) are the hardest cases and likely the most prevalent in underrepresented microbial taxa. Benchmark on twilight zone proteins specifically.

**Gap 3: False positive rate characterization**
The literature on GO annotation consistently shows that deep learning methods have high recall but variable precision. For biological use, a false positive GO annotation (predicting a function the protein doesn't have) can mislead experimental follow-up and waste resources. The tool must report precision alongside recall.

### 10.4 Continuous Integration Strategy

```yaml
# .github/workflows/ci.yml
test:
  runs-on: ubuntu-latest
  steps:
    - Unit tests (fast, no GPU required)
    - Integration test on 100-protein test set
    - Inference benchmark (CPU only in CI)
    - ONNX equivalence check

weekly-benchmark:
  runs-on: gpu-runner
  steps:
    - Full benchmark on 10K protein test set
    - Accuracy comparison against reference outputs
    - Performance regression detection
```

---

## 11. Resource Requirements and Performance Targets {#resource-requirements}

### 11.1 Laptop Configuration (Minimal)

**Hardware assumption:** M2 MacBook Pro / Ryzen 7 laptop, 16 GB RAM, no GPU

**Realistic capability:**
- Database: AlphaFold Swiss-Prot only (2.9 GB download)
- Mode: Sequence-only prediction (structural search possible but slow)
- Throughput: ~100–200 proteins/min (sequence-only ONNX, CPU)
- Time for 200K proteins: ~17–33 hours (overnight or weekend run, requires resumability)
- RAM: ~4 GB peak (model + batch)

**What a biologist on a laptop can realistically do:**
- Annotate small gene catalogues (<10K proteins): practical in <2 hours
- Annotate large catalogues (200K+): requires overnight or chunked processing
- Structural search: adds 2–5× time overhead for database searching

**Honest documentation must state:** "For 200K proteins, expect 24–48 hours on a laptop. For faster results, use a GPU workstation or HPC."

### 11.2 GPU Workstation Configuration (Full)

**Hardware assumption:** RTX 3090 (24 GB VRAM), 64 GB RAM, 16-core CPU

**Capability:**
- Database: AlphaFold Swiss-Prot + TrEMBL (requires ~1.1 TB disk)
- Mode: Full structural pipeline
- Throughput: ~1,000–2,000 proteins/min (structural, ONNX+CUDA)
- Time for 200K proteins: 1.7–3.3 hours
- RAM: ~16 GB peak (model + batch + structural DB index)

### 11.3 HPC Node Configuration (Production)

**Hardware assumption:** 2× A100 40 GB, 256 GB RAM, 32-core CPU

**Capability:**
- Database: Full FoldComp stack (AlphaFold TrEMBL + ESMFold Atlas)
- Mode: Full structural pipeline with parallelism
- Throughput: ~10,000–20,000 proteins/min (multi-GPU)
- Time for 200K proteins: 10–20 minutes

**UHGP-50 (4.7M proteins) at HPC scale:** ~4–8 hours — feasible for a production annotation run.

### 11.4 Database Storage Requirements

| Configuration | Databases | Storage Required |
|---------------|-----------|------------------|
| Minimal (laptop) | AlphaFold Swiss-Prot only | ~5 GB (with indices) |
| Standard (workstation) | Swiss-Prot + TrEMBL | ~1.2 TB |
| Full (HPC) | Swiss-Prot + TrEMBL + ESMFold Metagenomic | ~1.4 TB |
| Maximum (HPC) | All including PDB | ~1.5 TB |

**Critical observation:** The 1.1 TB TrEMBL database is non-trivial even for HPC environments. Many academic institutions have shared storage with quotas. The tool must support partial database downloads and clearly communicate the trade-offs of each database tier.

---

## 12. Risk Register {#risk-register}

### Critical Risks (Plan-Threatening)

**Risk 1: mDeepFRI already solves this problem**
- Probability: High (mDeepFRI v1.1.10 exists and is pip-installable)
- Impact: The entire plan becomes a reimplementation exercise with no novelty
- Mitigation: Explicitly differentiate from mDeepFRI; focus on interpretability gap, biological validation rigor, and nf-core integration as genuine contributions

**Risk 2: GradCAM interpretability is scientifically invalid**
- Probability: High (arXiv:2512.00642 demonstrates this)
- Impact: The interpretability requirement as stated cannot be met with current DeepFRI architecture
- Mitigation: Adopt honest Tier 1 (provenance) interpretability; invest in PGExplainer integration; do not overclaim

**Risk 3: Structure contribution to accuracy is marginal for novel metagenomic proteins**
- Probability: Medium-High (supported by "sequence branch has largest weight" admission and PLM comparison data)
- Impact: Structural infrastructure adds complexity without accuracy benefit
- Mitigation: Empirically measure structure vs. sequence accuracy difference on UHGP test set before committing to structural pipeline complexity

**Risk 4: ESMFold quality degrades for truly novel sequences**
- Probability: High (documented in literature)
- Impact: Structural predictions for the most interesting (novel) proteins are least reliable
- Mitigation: Expose pLDDT scores; flag low-confidence structures; offer sequence-only fallback

**Risk 5: Laptop use case is impractical for 200K proteins**
- Probability: High
- Impact: Target users (microbiome researchers) have unrealistic expectations
- Mitigation: Honest documentation; subset mode for laptop users; cloud execution option

### Moderate Risks

**Risk 6: ONNX conversion artifacts in custom ops (MultiGraphConv)**
- Mitigation: Automated equivalence testing in CI pipeline

**Risk 7: Database download failures corrupt the structural database**
- Mitigation: Checksum verification; atomic writes; clear error messages

**Risk 8: UHGP proteins are under-represented in DeepFRI training data**
- Impact: Systematic prediction errors for gut microbiome-specific proteins
- Mitigation: Fine-tune model on gut microbiome proteins with known annotations (requires new training data)

**Risk 9: GO term inflation — model predicts many terms with low scores**
- The threshold of 0.1 in the original model is very permissive
- Mitigation: Provide configurable threshold; report score distributions; avoid presenting all terms above threshold as equally reliable

### Low Risks (But Commonly Overlooked)

**Risk 10: Short proteins (<50 AA) crash the GCN**
- Mitigation: Input validation with clear error messages

**Risk 11: Pipeline does not scale gracefully when MMseqs2 database is unavailable**
- Mitigation: Graceful degradation to sequence-only with logging

---

## Self-Assessment {#self-assessment}

### Blind Spots

**1. Model retraining as a valid path**
This plan assumes the DeepFRI model weights are fixed and focuses entirely on infrastructure. A legitimate alternative is retraining or fine-tuning DeepFRI on gut microbiome-specific proteins with experimentally validated annotations. Fine-tuning could significantly improve performance for UHGP proteins without any of the infrastructure complexity described here. The plan underweights this option because infrastructure design is more immediately actionable, but the training data gap may be the binding constraint.

**2. Data governance and ethical considerations**
UHGP proteins come from human gut samples. Functional annotation of human microbiome proteins may have clinical implications (pathogen virulence factors, antibiotic resistance mechanisms, metabolic functions relevant to health). The plan does not address data governance, attribution, or the ethical considerations of deploying AI-based functional annotations in clinical contexts. A biologist using this tool for clinical research needs to know its regulatory status.

**3. Comparative benchmarking against EggNOG-mapper**
The plan frames EggNOG-mapper as a workflow context (how users are used to working) rather than as a performance baseline. The most important validation question — "Does DeepFRI-meta annotate proteins that EggNOG-mapper cannot?" — is discussed but not given sufficient prominence. If the accuracy differential in the twilight zone is small, the entire project's justification weakens. This analysis is necessary before committing to production deployment.

### Low Confidence Areas

**1. Performance targets for 200K protein processing**
The throughput numbers in Section 11 are estimates derived from general GCN inference benchmarks and mDeepFRI documentation, not empirical measurements on DeepFRI-meta specifically. The 2–12× ONNX speedup range from mDeepFRI documentation is too wide to plan capacity around. Real benchmarks on representative UHGP data are required before the plan's timing claims are defensible.

**2. ESMFold/AlphaFold structural accuracy for gut microbiome proteins**
The literature shows ESMFold degrades on novel sequences, but the degree of degradation for UHGP specifically is unknown. If 60% of UHGP proteins have low-pLDDT ESMFold predictions, the structural pipeline may produce more noise than signal for the majority of the target dataset.

**3. PGExplainer integration feasibility**
The recommendation to replace GradCAM with PGExplainer assumes PGExplainer can be integrated with DeepFRI's GCN architecture without retraining. This is uncertain; PGExplainer requires a training phase (it is a trained explainer), which may not be trivial for DeepFRI's custom layers.

### Suggestions for Other Perspectives

**For the performance/optimization perspective:**
Examine the specific numerical performance of ONNX-converted DeepFRI on variable-length protein sequences. The contact map computation (O(n²) in sequence length) may be a more significant bottleneck than the model inference itself for long proteins. Profile where time actually goes.

**For the maintainability/software engineering perspective:**
The mDeepFRI codebase (bioinf-mcb) and the flatironinstitute DeepFRI are maintained by different groups with different update schedules. Any plan that forks either codebase accepts maintenance burden. Examine the upstream dependency risk: if DeepFRI's model format changes or TensorFlow compatibility breaks, what is the remediation path?

**For the security perspective:**
The pipeline downloads model weights and database files from external servers. Weight file integrity verification (checksum) should be mandatory. Deserialization of `.hdf5` model files is a known security risk in Python — arbitrary code execution via crafted model files. The packaging must enforce model provenance.

---

*Sources consulted: [GitHub - flatironinstitute/DeepFRI](https://github.com/flatironinstitute/DeepFRI), [GitHub - bioinf-mcb/Metagenomic-DeepFRI](https://github.com/bioinf-mcb/Metagenomic-DeepFRI), [Metagenomic-DeepFRI Documentation](https://metagenomic-deepfri.readthedocs.io/en/latest/), [mSystems: Comprehensive Functional Annotation of Metagenomes](https://journals.asm.org/doi/10.1128/msystems.01178-22), [DeepFRI Demystified (arXiv:2512.00642)](https://arxiv.org/abs/2512.00642), [Nature Biotechnology: UHGP](https://www.nature.com/articles/s41587-020-0603-3), [FoldComp (Bioinformatics)](https://academic.oup.com/bioinformatics/article/39/4/btad153/7085592), [Nature Communications: DeepFRI original paper](https://www.nature.com/articles/s41467-021-23303-9)*
