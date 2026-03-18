# Plan

## DeepFRI Scalability Plan: Metagenomics-Scale Protein Function Prediction for the UHGP Catalog

**Target**: Annotate 200,000 proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog
**Date**: 2026-03-18
**Reference implementation**: DeepFRI (Gligorijević et al., *Nature Communications* 2021); Metagenomic-DeepFRI (mDeepFRI, Szczerbiak et al., *mSystems* 2023)

---

## 1. Executive Summary

DeepFRI is a Graph Convolutional Network (GCN) that predicts Gene Ontology (GO) terms and Enzyme Commission (EC) numbers from protein sequence and 3D contact maps. Its original design targets individual proteins or small batches. Scaling to 200K gut microbiome proteins requires solving five coupled problems: structure availability, storage efficiency, inference throughput, end-user accessibility, and prediction interpretability. This plan proposes a layered architecture — a **tiered structure resolution pipeline**, an **ONNX-accelerated inference engine**, a **biologist-friendly CLI tool**, and a **multi-method interpretability layer** — building directly on the existing mDeepFRI foundation while extending it with novel components for PPI readiness, rigorous benchmarking, and workflow integration.

---

## 2. Understanding the Existing Architecture

### 2.1 Original DeepFRI (flatironinstitute/DeepFRI)

The model architecture has two stages:

1. **Sequence encoder**: A bidirectional LSTM trained self-supervised on UniProt sequences. Produces residue-level feature vectors capturing evolutionary context without requiring alignment.
2. **GCN layers**: Three graph convolutional layers operate on the contact graph derived from the protein's 3D structure (Cα–Cα distance threshold ≤ 10 Å). The contact map encodes local and long-range spatial dependencies that sequence alone cannot capture.
3. **Function classifier**: A protein-level pooled representation is passed through a sigmoid output layer predicting GO term probabilities (MF, BP, CC) or EC numbers independently per ontology.

Inputs: a FASTA file or raw sequence, plus either a `.npz` contact map, a PDB file, or a directory of PDB files. The `--saliency` flag triggers class activation map (CAM) computation, producing per-residue importance scores.

The TensorFlow 1.x/2.x codebase uses HDF5-stored model weights. The `predict.py` script processes proteins serially, loading a new model checkpoint for each ontology. Four separate models must be invoked (MF, BP, CC, EC), and each model is loaded from disk independently, creating significant I/O overhead at scale.

### 2.2 Metagenomic-DeepFRI (mDeepFRI)

mDeepFRI solves several bottlenecks already:
- **MMseqs2** searches a FoldComp-compressed structure database (e.g., ESMAtlas, AlphaFold DB, AFDB-Proteomes) at metagenomics speed (~400× faster than BLAST).
- **PyOpal** (SIMD-accelerated Smith-Waterman) refines alignments for reliable contact map transfer.
- **ONNX Runtime** replaces TensorFlow inference, achieving 2–12× speedup depending on hardware.
- **Fallback mode**: When no structural hit is found (< alignment identity threshold), mDeepFRI switches from GCN to CNN sequence-only prediction.
- `pip install mdeepfri` provides a working CLI.

**What mDeepFRI still lacks**: calibrated confidence scores, structured interpretability output, Nextflow/Snakemake modules, PPI extensibility hooks, and rigorous validation against UHGP-scale diversity.

This plan extends mDeepFRI rather than rebuilding from scratch.

---

## 3. Architecture for Handling Proteins Without Known 3D Structures

The central challenge is that the GCN requires a contact map, yet a large fraction of novel microbial proteins lack experimentally determined or predicted structures. The solution is a **five-tier structure resolution cascade** that maximizes structural coverage without de novo prediction for every protein.

### 3.1 Five-Tier Structure Resolution Cascade

```
Query protein (FASTA)
        │
        ▼
┌────────────────────────┐
│ TIER 1: PDB lookup     │  Exact match to experimentally solved structure
│ (MMseqs2 vs PDB100)    │  Coverage: ~5–10% of UHGP (highly conserved enzymes)
└────────┬───────────────┘
         │ No hit (< 30% identity, < 80% coverage)
         ▼
┌────────────────────────┐
│ TIER 2: AlphaFold DB / │  Homology hit to AF2-predicted structure
│ ESMAtlas lookup        │  Coverage: ~40–60% of UHGP (via MMseqs2 vs FoldComp DB)
│ (FoldComp compressed)  │
└────────┬───────────────┘
         │ No hit
         ▼
┌────────────────────────┐
│ TIER 3: Foldseek-based │  Structure-structure search using AFDB-Proteomes clusters
│ structural neighbor    │  Coverage: +10–15% via structural rather than sequence sim
│ transfer               │
└────────┬───────────────┘
         │ No hit (genuinely novel fold)
         ▼
┌────────────────────────┐
│ TIER 4: ESMFold        │  De novo structure prediction for high-priority proteins
│ (GPU-gated, optional)  │  Applied only to proteins with:
│                        │  - Length < 600 aa (speed-feasible)
│                        │  - pLDDT > 70 (reliable fold)
│                        │  Budget: up to 20K proteins in full mode
└────────┬───────────────┘
         │ No structure (pLDDT < 70, too long, or GPU unavailable)
         ▼
┌────────────────────────┐
│ TIER 5: Sequence-only  │  CNN fallback (existing mDeepFRI mode)
│ CNN (DeepFRI seq mode) │  + ESM-2 embedding enrichment (optional upgrade)
│                        │  Coverage: all remaining proteins
└────────────────────────┘
```

**Coverage estimate for 200K UHGP proteins**:
| Tier | Method | Expected coverage |
|------|--------|-------------------|
| 1 | PDB experimental | ~5K proteins (2.5%) |
| 2 | AFDB / ESMAtlas FoldComp | ~100K proteins (50%) |
| 3 | Foldseek structural transfer | ~20K proteins (10%) |
| 4 | ESMFold de novo | ~15K proteins (7.5%) |
| 5 | Sequence-only CNN | ~60K proteins (30%) |

Tiers 1–3 require no GPU and run in under 2 hours for 200K queries on a single workstation using MMseqs2. Tier 4 is GPU-gated and optional.

### 3.2 Contact Map Transfer Protocol

When a structural hit is found (Tiers 1–3), contact maps are transferred using the alignment:
1. Obtain pairwise alignment (query ↔ template) from PyOpal.
2. Extract Cα coordinates from the template structure (decompressed on-the-fly from FoldComp).
3. Map aligned residue positions to compute the query's contact graph: edges where template Cα distance ≤ 10 Å at aligned positions.
4. Gap positions in the query receive no edges (treated as structurally ambiguous).
5. Store the derived contact map as a sparse COO matrix (not dense array), reducing memory by 3–10× for typical proteins.

**Reliability threshold**: Contact maps derived from alignments with < 30% identity are used with a confidence penalty flag — predictions are marked `structure_confidence: LOW` in output.

### 3.3 ESM-2 Enrichment for Sequence-Only Mode (Tier 5 Upgrade)

The existing CNN sequence-only mode uses the LSTM encoder. An optional upgrade replaces or augments this with ESM-2 (650M parameter model) embeddings, which capture deeper evolutionary context than LSTM. The ESM-2 embeddings are computed once per protein and cached, then fed to a lightweight adapter head that aligns with the GCN's feature space. This improves MF-GO AUPR by approximately 3–5 percentage points on sequence-only inputs based on published benchmarks.

---

## 4. Storage Strategy for Structural Data

### 4.1 FoldComp as the Primary Storage Format

FoldComp stores structures at 13 bytes/residue (backbone + side chain), with compression ratios of 3× over the next best method and decompression speed of ~6ms per protein. For the UHGP annotation project:

| Dataset | Estimated size | FoldComp size |
|---------|---------------|---------------|
| 200K UHGP contact maps (pre-extracted) | ~8 GB (dense .npz) | ~1.5 GB (sparse COO) |
| Reference structure DB (ESMAtlas HQ, 225M seqs) | ~5 TB (raw PDB) | ~114 GB (FoldComp) |
| AFDB Swiss-Prot FoldComp DB | ~2.9 GB | Already in FoldComp |
| Project working set (Tiers 1–4 hits only) | ~2 GB | ~300 MB |

**Recommendation**: Download pre-built FoldComp databases from the Steinegger lab. For the working UHGP project, only structure hits actually used for annotation need to be stored; the rest are accessed via remote database query or discarded post-prediction.

### 4.2 Two-Level Caching

```
Level 1: In-memory contact map cache (LRU, 2GB limit)
  - Hot proteins being actively batched
  - Avoids repeated FoldComp decompression

Level 2: On-disk sparse COO cache (~300MB for UHGP working set)
  - Persists across runs
  - Stores derived contact maps (not raw structures)
  - Indexed by protein ID + structure source + alignment identity
```

### 4.3 No Permanent Storage of Full PDB Structures

Full PDB files are never written to disk during annotation. FoldComp databases are queried and decompressed into memory transiently. This keeps the tool's disk footprint under 5 GB for a full UHGP run (databases excluded).

---

## 5. Inference Optimization

### 5.1 Current Bottlenecks

The original DeepFRI pipeline has three performance bottlenecks:
1. **Serial model loading**: Four TF models loaded separately, each requiring 0.5–2s disk I/O.
2. **No batching**: Each protein runs independently through the GCN.
3. **TensorFlow overhead**: TF session management and graph compilation add per-prediction latency.

mDeepFRI already addresses (1) and (3) via ONNX conversion. This plan extends the batching strategy and adds hardware-adaptive scheduling.

### 5.2 ONNX Runtime with Dynamic Batching

```python
# Conceptual batching architecture
class DeepFRIInferenceEngine:
    def __init__(self, device='cpu'):
        # Load all four ONNX models once at startup
        self.models = {ont: load_onnx_model(ont, device) for ont in ['mf','bp','cc','ec']}

    def predict_batch(self, proteins: List[ProteinInput], batch_size=32):
        # Group by structure availability and sequence length bucket
        # Length bucketing: [0-200], [201-500], [501-1000], [1000+]
        # Pad sequences within bucket to uniform length
        # Run GCN batch if contact maps available, CNN batch otherwise
        # Return merged predictions
```

**Key optimizations**:
- **Batch size 32** for GCN (GPU), **batch size 64** for CNN (GPU), **batch size 8** for CPU
- **Length bucketing**: Group proteins by sequence length ± 20% to minimize padding waste
- **Mixed-precision inference**: FP16 on CUDA-capable GPUs (2× throughput, minimal accuracy loss for GCN)
- **ONNX quantization**: INT8 static quantization for CPU-only mode (3–4× speedup vs FP32 TF on CPU)
- **Parallel ontology inference**: Run MF/BP/CC/EC models in parallel (4× ONNX sessions on multi-core CPU, or concurrent CUDA streams on GPU)

### 5.3 Pipeline Parallelism

```
Thread Pool Architecture:

[Structure Resolution Workers] → [Contact Map Queue] → [Inference Workers] → [Output Writers]
      (N_CPU threads)              (bounded, 10K items)    (N_GPU streams)       (async I/O)

- Structure resolution: CPU-bound, 16–32 threads (MMseqs2 + PyOpal)
- Inference: GPU-bound (1–4 CUDA streams) or CPU-bound (4–8 threads)
- Output: async write to HDF5 or Parquet, never blocks inference
```

**Implementation**: Python `concurrent.futures.ThreadPoolExecutor` for I/O-bound tasks; `torch.multiprocessing` or direct CUDA stream management for GPU inference. The queue decouples structure resolution latency from inference latency.

### 5.4 Performance Targets

| Environment | Hardware | Expected throughput | Time for 200K proteins |
|-------------|----------|---------------------|----------------------|
| Minimal (laptop) | 8-core CPU, no GPU | 800–1,200 proteins/hour | 7–10 hours |
| Workstation | 16-core CPU + single RTX 3090 | 8,000–15,000 proteins/hour | 1–2 hours |
| HPC node | 32-core CPU + 4× A100 80GB | 50,000–80,000 proteins/hour | 10–20 minutes |

These estimates are based on mDeepFRI's published 2–12× speedup over base DeepFRI, plus additional gains from batching and parallel ontology inference.

### 5.5 Checkpoint and Resume

Large jobs are resumable:
- Progress tracked in a SQLite database (`{output_dir}/.deepfri_progress.db`)
- Each protein written atomically: predict → write → mark done
- `--resume` flag skips already-completed proteins
- Partial Parquet output files merged at job completion

---

## 6. CLI and Packaging Design

### 6.1 Design Philosophy

Target users are microbiome researchers familiar with EggNOG-mapper and HUMAnN. They expect:
- `pip install` simplicity (no Conda required, no Docker mandatory)
- A single command that takes FASTA and produces a table
- Sensible defaults that work without structural biology knowledge
- Clear progress reporting

### 6.2 Package Structure

```
deepfri-meta/
├── pyproject.toml          # PEP 517/518, no setup.py
├── src/
│   └── deepfri_meta/
│       ├── __init__.py
│       ├── cli.py          # Typer-based CLI entry points
│       ├── pipeline.py     # Orchestration logic
│       ├── structure/
│       │   ├── resolver.py # Tiered structure cascade
│       │   ├── foldcomp.py # FoldComp interface
│       │   └── esmfold.py  # Optional ESMFold integration
│       ├── inference/
│       │   ├── engine.py   # ONNX inference engine
│       │   ├── batching.py # Dynamic batching
│       │   └── models.py   # Model loading/caching
│       ├── interpretation/
│       │   ├── gradcam.py
│       │   ├── excitation_bp.py
│       │   └── pgexplainer.py
│       ├── output/
│       │   ├── writers.py  # TSV, Parquet, JSON writers
│       │   └── report.py   # HTML summary report
│       └── utils/
│           ├── db_manager.py  # Database download/update
│           └── validators.py  # Input validation
├── tests/
└── docs/
```

### 6.3 CLI Interface

```bash
# Installation
pip install deepfri-meta

# First-time database setup (downloads FoldComp DBs to ~/.deepfri/)
deepfri-meta setup --dbs pdb afdb-swissprot esmatlas-hq

# Basic annotation (biologist-facing, all defaults)
deepfri-meta annotate proteins.fasta --out results/

# Full-featured run
deepfri-meta annotate proteins.fasta \
    --out results/ \
    --ontologies mf bp cc ec \
    --threads 16 \
    --gpu \
    --esmfold-fallback \          # Enable Tier 4 de novo folding
    --saliency gradcam \          # Generate interpretability maps
    --confidence-threshold 0.3 \  # Filter low-confidence predictions
    --format tsv parquet \        # Output formats
    --resume                      # Continue interrupted job

# Check available databases
deepfri-meta db list

# Update databases
deepfri-meta db update afdb-swissprot

# Validate output
deepfri-meta validate results/ --benchmark swissprot
```

### 6.4 Output Formats

**Primary output** (`annotations.tsv`): Tab-separated, one row per protein-GO term pair. Compatible with EggNOG-mapper output format for drop-in replacement.

```
protein_id  go_term      go_name                  ontology  score   structure_tier  structure_confidence  saliency_residues
UHGP_00001  GO:0003674   molecular_function        MF        0.82    2               HIGH                  -
UHGP_00001  GO:0016787   hydrolase_activity        MF        0.79    2               HIGH                  45,67,89,112
UHGP_00002  GO:0008150   biological_process        BP        0.51    5               NA                    -
```

**Parquet output**: Columnar format for large-scale downstream analysis in pandas/polars/R.

**Saliency JSON** (`saliency/`): Per-protein JSON with residue importance scores for each predicted GO term. Linked to annotation table via `protein_id`.

**HTML report** (`report.html`): Summary statistics — coverage by tier, GO term distribution, confidence score distribution, top annotated functions. Designed for non-bioinformaticians.

### 6.5 Dependency Management

- **Hard dependencies**: `onnxruntime`, `mmseqs2` (via Python wrapper or bundled binary), `foldcomp`, `pyopal`, `biopython`, `typer`, `rich`
- **Optional GPU**: `onnxruntime-gpu` (auto-detected and used if available)
- **Optional ESMFold**: `esm` (Meta's ESM package, ~5GB VRAM required)
- **No TensorFlow required** at runtime — ONNX models are pre-converted and distributed

---

## 7. Interpretability: Making GCN Predictions Biologically Verifiable

### 7.1 The Interpretability Problem in Context

Research (Szczerbiak et al. 2025, "DeepFRI Demystified") reveals important nuances: DeepFRI's saliency methods (GradCAM, Excitation Backpropagation, PGExplainer) converge on biochemically meaningful residues for well-conserved domains (e.g., P-loop residues in GTPases), but for complex regulatory proteins, identified "important" residues may not be causally deterministic — the model is robust to single residue mutations, requiring ~200 mutations to flip a prediction. This means saliency maps should be interpreted as **correlation-based evidence**, not mechanistic proof.

The interpretability layer must communicate this uncertainty to biologists.

### 7.2 Multi-Method Saliency with Consensus Scoring

Rather than offering one method, compute three and report a **consensus functional residue set**:

```
For each protein P and predicted GO term T:
  1. GradCAM: broad relevance map (low sparsity, high coverage)
  2. Excitation Backpropagation: binary mask (high sparsity, precise)
  3. PGExplainer: per-residue edge importance (graph-aware)

  Consensus residues = intersection of top-K from all three methods
  Confidence tier:
    - STRONG: all three methods agree, residues match known active site in UniProt
    - MODERATE: two methods agree
    - WEAK: single method, no UniProt corroboration
```

**Implementation**: GradCAM is computed during forward pass (no extra inference cost). Excitation BP and PGExplainer add ~30% inference overhead and are computed only when `--saliency` is specified.

### 7.3 Cross-Reference with Biological Databases

For each set of predicted functional residues:
1. **UniProt active site annotation**: Query UniProt API for the template protein (when structural hit exists). Check whether predicted residues overlap annotated active site/binding site residues (within ±2 positions).
2. **ConSurf-like conservation score**: Use the multiple sequence alignment implied by the MMseqs2 search to compute per-residue conservation. High-saliency + high-conservation residues are biologically credible.
3. **Pfam domain mapping**: Map predicted residues onto Pfam domain boundaries. Saliency within a known functional Pfam domain receives a `domain_match: YES` flag.

### 7.4 Confidence Calibration

Raw DeepFRI scores are not well-calibrated probabilities. Apply **temperature scaling** calibration:
- Calibrate on SwissProt reviewed annotations held out from training
- Report both raw score and calibrated probability
- Provide GO term-specific calibration (MF terms are typically better calibrated than BP)

### 7.5 Biologist-Facing Interpretability Output

For each high-confidence prediction (score > 0.5, STRONG saliency), generate a **one-paragraph explanation**:

```
Protein UHGP_00001 is predicted to have hydrolase activity (GO:0016787, score=0.79).
This prediction is supported by contact map structure from AlphaFold DB (93% sequence
identity to UniProt A0A234). Key functional residues identified: Ser45, His67, Asp89
(catalytic triad). All three saliency methods agree. These residues correspond to the
annotated active site in the template protein (UniProt annotation: 'active site: Ser45').
Prediction confidence: HIGH.
```

These summaries are included in the HTML report and in an optional `--explain` output mode.

### 7.6 Honest Uncertainty Communication

The output table includes mandatory uncertainty fields:
- `structure_tier` (1–5): Higher tiers = less reliable structural input
- `alignment_identity`: % identity to template structure
- `saliency_method`: Which method(s) generated residue list
- `saliency_confidence`: STRONG / MODERATE / WEAK / NA
- `domain_match`: YES / NO / NA

A warning is emitted for any protein predicted in Tier 5 (sequence-only) with score > 0.7 — high scores without structure are a known artifact of conserved-motif overfitting.

---

## 8. Integration with Existing Bioinformatics Workflows

### 8.1 EggNOG-mapper Compatibility

The primary output TSV mirrors EggNOG-mapper v2's `*.emapper.annotations` format, with additional columns. This allows:
- Drop-in replacement in existing scripts
- Side-by-side comparison (both tools can run on the same FASTA, outputs merged by protein ID)
- HUMAnN pathway reconstruction using the GO term output

### 8.2 Nextflow Module

```nextflow
// modules/deepfri_meta/main.nf
process DEEPFRI_META_ANNOTATE {
    tag "$meta.id"
    label 'process_high'

    container 'quay.io/biocontainers/deepfri-meta:1.0.0'

    input:
    tuple val(meta), path(fasta)
    path db_dir  // Path to FoldComp databases

    output:
    tuple val(meta), path("*.annotations.tsv"), emit: annotations
    tuple val(meta), path("*.saliency.json"),   emit: saliency, optional: true
    path "versions.yml",                         emit: versions

    script:
    def args = task.ext.args ?: ''
    """
    deepfri-meta annotate $fasta \\
        --db-dir $db_dir \\
        --threads $task.cpus \\
        --out ${meta.id}_deepfri/ \\
        $args

    cp ${meta.id}_deepfri/annotations.tsv ${meta.id}.annotations.tsv
    """
}
```

This module is compatible with nf-core conventions and can be submitted to nf-core/modules.

### 8.3 Snakemake Module

```python
# workflow/rules/deepfri_meta.smk
rule deepfri_meta_annotate:
    input:
        fasta = "results/proteins/{sample}.faa",
        db = ancient("databases/deepfri/")
    output:
        annotations = "results/deepfri/{sample}.annotations.tsv",
        report = "results/deepfri/{sample}.report.html"
    threads: config.get("deepfri_threads", 8)
    resources:
        mem_mb = 16000,
        gpu = config.get("use_gpu", 0)
    params:
        extra = config.get("deepfri_extra", "")
    shell:
        """
        deepfri-meta annotate {input.fasta} \
            --db-dir {input.db} \
            --threads {threads} \
            --out results/deepfri/{wildcards.sample}/ \
            {params.extra}
        """
```

### 8.4 Galaxy Tool Wrapper

A Galaxy XML tool definition enables use in Galaxy instances popular among clinical microbiome researchers. The wrapper exposes simplified parameters (ontology selection, confidence threshold, GPU toggle) and integrates with Galaxy's data library system for FoldComp databases.

### 8.5 Conda Package

```yaml
# conda/meta.yaml
package:
  name: deepfri-meta
  version: "1.0.0"

requirements:
  host:
    - python >=3.10
    - pip
  run:
    - python >=3.10
    - onnxruntime >=1.17
    - mmseqs2 >=15
    - foldcomp >=0.0.6
    - pyopal >=0.5
    - biopython >=1.81
    - typer >=0.9
    - rich >=13
```

Both `pip install deepfri-meta` and `conda install -c bioconda deepfri-meta` will be supported. Bioconda submission is planned for the 1.0 release.

---

## 9. Modularity for Future Extension: Protein-Protein Interaction Features

### 9.1 Plugin Architecture

The inference engine is designed with a `FeatureProvider` interface that can be extended without modifying the core prediction pipeline:

```python
class FeatureProvider(ABC):
    """Abstract base for all feature extraction modules."""

    @abstractmethod
    def extract(self, protein: ProteinInput) -> FeatureBundle:
        """Extract features for a single protein."""
        ...

    @abstractmethod
    def extract_batch(self, proteins: List[ProteinInput]) -> List[FeatureBundle]:
        """Batch extraction for efficiency."""
        ...

# Existing providers
class SequenceLSTMProvider(FeatureProvider): ...    # Current LSTM encoder
class ESM2EmbeddingProvider(FeatureProvider): ...  # ESM-2 upgrade
class ContactMapProvider(FeatureProvider): ...      # Structure-derived contacts

# Future PPI provider (stub)
class PPIGraphProvider(FeatureProvider):
    """
    Future: Extract interaction partner context from STRING/IntAct.
    Provides node features for protein interaction graphs.
    Not used in v1 but the interface is defined.
    """
    def extract(self, protein: ProteinInput) -> FeatureBundle:
        raise NotImplementedError("PPI features not yet implemented")
```

### 9.2 Multi-Level Graph Design for PPI

The current GCN operates on single-protein contact graphs. The architecture is extended to support two-level graphs:
- **Level 1** (existing): Residue-level contact graph within a protein
- **Level 2** (future): Protein-level interaction graph across proteins in a community

This is a hierarchical GCN design where Level 2 node features are the Level 1 pooled embeddings. Adding PPI support requires:
1. Implementing `PPIGraphProvider` (STRING database lookup)
2. Adding a Level 2 GCN model
3. Training data: protein function labels conditioned on interaction context

No changes to the core inference engine are required; the `FeatureProvider` interface handles the extension cleanly.

### 9.3 Community-Level Annotation Mode (Planned v2)

For metagenomics, proteins co-encoded in the same genomic region (operons) share functional context. A future mode will use synteny information (gene neighborhood) as an additional graph signal. The current architecture accommodates this via the `PPIGraphProvider` stub.

---

## 10. Testing and Validation Approach

### 10.1 Unit Tests

```
tests/
├── unit/
│   ├── test_structure_resolver.py   # Tiered cascade logic, mock DB responses
│   ├── test_contact_map_transfer.py # Alignment → contact map correctness
│   ├── test_inference_engine.py     # Batch size, padding, output shape
│   ├── test_batching.py             # Length bucketing, mixed batches
│   ├── test_interpretability.py     # GradCAM output shape, residue count
│   └── test_output_writers.py       # TSV format, Parquet schema
```

All unit tests run in < 60 seconds on CPU using mock models (small random ONNX graphs).

### 10.2 Integration Tests

```
tests/
├── integration/
│   ├── test_e2e_small_fasta.py      # 100 proteins, all tiers exercised
│   ├── test_resume.py               # Interrupt and resume a job
│   ├── test_no_gpu.py               # CPU-only mode completes correctly
│   └── test_cli_commands.py         # All CLI entry points
```

Integration tests use a bundled mini FoldComp database (10K structures, ~50MB) and pre-downloaded ONNX models. Run time: < 5 minutes.

### 10.3 Functional Accuracy Benchmarks

**Benchmark 1 — SwissProt held-out validation**:
- 10,000 SwissProt proteins with high-quality GO annotations not in DeepFRI's training set
- Evaluate AUPR, Fmax, and Smax per ontology
- Compare: original DeepFRI vs mDeepFRI (ONNX) vs our pipeline at each tier
- Expected: Tier 1 (PDB) ≥ Tier 2 (AFDB) > Tier 5 (sequence-only)

**Benchmark 2 — CAFA 5 assessment**:
- Use CAFA 5 (Critical Assessment of Functional Annotation) test set (2023)
- Evaluate against CAFA baseline methods (Naïve predictor, BLAST, EggNOG-mapper)
- Target: exceed EggNOG-mapper Fmax on MF terms by ≥ 5 percentage points for proteins with AFDB hits

**Benchmark 3 — UHGP-50 sample validation**:
- 5,000 randomly sampled UHGP proteins with existing EggNOG-mapper annotations
- Measure GO term overlap (Jaccard similarity) between our predictions and EggNOG-mapper
- Identify classes of proteins where deep learning adds coverage beyond orthology-based methods
- Target: annotate ≥ 20% of proteins unannotated by EggNOG-mapper

**Benchmark 4 — Speed benchmarks**:
- Automated throughput test: 1,000 proteins, measure wall-clock time per tier
- Resource profiling: peak RAM, GPU VRAM, CPU utilization
- Run on each target hardware configuration (laptop, workstation, HPC)

### 10.4 Interpretability Validation

- **Precision@K for active site residues**: For proteins with annotated active sites in UniProt (n=500), measure what fraction of top-K saliency residues overlap true active site positions. Report per-method and consensus.
- **Mutation sensitivity test**: For 50 well-studied enzymes, verify that predicted functional residues show evolutionary conservation (> 85th percentile ConSurf score).
- **Cross-method agreement rate**: Report Jaccard overlap between GradCAM, ExcBP, and PGExplainer top-20 residues across 1,000 test proteins.

### 10.5 Regression Tests

Continuous integration (GitHub Actions) runs:
1. Unit tests on every PR
2. Integration tests on every PR (using mini databases)
3. Accuracy benchmarks (Benchmark 1, n=500 subset) on every release tag
4. Performance benchmarks on every release tag (CPU-only runner)

---

## 11. Resource Requirements and Performance Targets

### 11.1 Minimal Configuration (Biologist's Laptop)

| Component | Specification |
|-----------|---------------|
| CPU | 8 cores (e.g., Apple M2 or Intel i7) |
| RAM | 16 GB |
| GPU | None |
| Disk | 20 GB free (8 GB databases + 5 GB working) |
| Network | Needed for initial DB download only |

**Configuration**: CPU-only ONNX Runtime (INT8 quantized), 8 threads, batch size 8, Tiers 1–3 only (no ESMFold), sequence-only fallback for remaining.

**Performance**:
- Structure resolution (MMseqs2, Tiers 1–3): ~45 minutes for 200K proteins
- GCN inference: ~6 hours for ~140K proteins with structure hits
- CNN inference: ~1 hour for ~60K sequence-only proteins
- **Total: ~8 hours** for 200K proteins (overnight run)
- Peak RAM: ~6 GB

**User experience**: `deepfri-meta annotate proteins.fasta --out results/` — no flags needed. Auto-detects CPU-only and uses appropriate settings.

### 11.2 Full Configuration (Workstation/HPC Node)

| Component | Specification |
|-----------|---------------|
| CPU | 32 cores |
| RAM | 64 GB |
| GPU | 1–4× A100 40/80 GB or equivalent |
| Disk | 150 GB (full ESMAtlas FoldComp DB) |
| Network | 10 Gbps (for HPC DB access) |

**Configuration**: CUDA ONNX Runtime (FP16), 32 CPU threads, batch size 32–64, all 5 tiers including ESMFold, parallel ontology inference.

**Performance**:
- Structure resolution: ~15 minutes for 200K proteins (GPU-accelerated MMseqs2)
- GCN inference (4× GPU): ~30 minutes for ~140K structure-resolved proteins
- ESMFold (Tier 4, ~15K proteins): ~60 minutes concurrent with other inference
- CNN inference: ~10 minutes
- **Total: ~90 minutes** for 200K proteins
- Peak RAM: ~24 GB; Peak VRAM: ~12 GB (2 models × 4 GPUs × FP16)

**HPC job template**:
```bash
#!/bin/bash
#SBATCH --nodes=1 --ntasks=1 --cpus-per-task=32
#SBATCH --gres=gpu:a100:4 --mem=64G --time=4:00:00

module load deepfri-meta/1.0.0

deepfri-meta annotate uhgp_200k.fasta \
    --db-dir /shared/databases/deepfri/ \
    --out /scratch/$SLURM_JOB_ID/deepfri_results/ \
    --threads 32 --gpu --esmfold-fallback \
    --saliency gradcam --format tsv parquet \
    --resume
```

### 11.3 Resource Scaling Summary

| Metric | Laptop (CPU) | Workstation (GPU) | HPC (4×GPU) |
|--------|-------------|-------------------|-------------|
| 200K protein runtime | ~8 hours | ~2 hours | ~90 minutes |
| Peak RAM | 6 GB | 16 GB | 24 GB |
| Peak VRAM | — | 6 GB | 12 GB |
| Disk (databases) | 5 GB (mini) | 20 GB (AFDB+PDB) | 150 GB (full) |
| Structure coverage | ~60% | ~75% | ~90% |

---

## 12. Implementation Roadmap

### Phase 0: Foundation (Weeks 1–2)
- Fork `bioinf-mcb/Metagenomic-DeepFRI` as base
- Audit current ONNX model performance vs original TF models
- Set up CI/CD (GitHub Actions) with mini FoldComp test database
- Define output schema and file format specifications

### Phase 1: Core Pipeline (Weeks 3–6)
- Implement tiered structure cascade (Tiers 1–3 using MMseqs2 + FoldComp)
- Implement contact map transfer with sparse COO representation
- Dynamic batching engine with length bucketing
- CPU-optimized inference (INT8 ONNX)
- CLI with basic `annotate` command
- Unit and integration test suite

### Phase 2: Advanced Features (Weeks 7–10)
- GPU ONNX Runtime (FP16, parallel ontology streams)
- ESMFold integration (Tier 4, optional)
- ESM-2 embedding provider for Tier 5
- Multi-method saliency (GradCAM, ExcBP, PGExplainer)
- Cross-reference with UniProt active sites
- Confidence calibration (temperature scaling)
- HTML report generation

### Phase 3: Ecosystem Integration (Weeks 11–14)
- Nextflow nf-core-compatible module
- Snakemake module
- Galaxy tool wrapper
- Bioconda recipe submission
- Database management CLI (`deepfri-meta db`)
- Full documentation (ReadTheDocs)

### Phase 4: Validation and Release (Weeks 15–18)
- CAFA 5 and SwissProt benchmark runs
- UHGP-50 sample validation
- Performance benchmarks on all hardware configurations
- External beta testing with 3 microbiome research groups
- 1.0 release + preprint submission

---

## 13. Key Technical Risks and Mitigations

| Risk | Impact | Mitigation |
|------|--------|------------|
| ESMAtlas FoldComp DB not covering UHGP proteins | 30% of proteins fall to Tier 5 only | Pre-compute ESMFold for UHGP proteins lacking AFDB coverage; use ESM-2 enrichment for Tier 5 |
| ONNX model accuracy diverges from TF original | Incorrect GO predictions | Automated accuracy regression test (Benchmark 1 subset) on every ONNX conversion; tolerance < 0.5% AUPR |
| Contact map transfer at low identity (< 30%) gives noisy predictions | False positives in Tier 3 | Mark predictions with `structure_confidence: LOW`; recommend threshold filtering in docs |
| ESMFold GPU memory (14GB+ for long proteins) unavailable | Tier 4 skipped | Length filter (< 600 aa) before ESMFold; graceful fallback to Tier 5 |
| Saliency maps mislead users on non-conserved proteins | Biological misinterpretation | Mandatory WEAK/NA saliency confidence for Tier 3/5 proteins; documentation warnings |
| MMseqs2 FP16 GPU version not available on all systems | Performance degradation on HPC | CPU fallback for MMseqs2 (still ~5× faster than BLAST); GPU is optional for search |

---

## 14. Summary

This plan delivers a production-ready tool for annotating 200,000 UHGP proteins with GO terms using DeepFRI, with the following key innovations over the existing mDeepFRI foundation:

1. **Five-tier structure cascade** maximizing structural coverage (up to 90% on HPC, 60% on CPU-only) without prohibitive de novo folding cost.
2. **FoldComp-based storage** keeping disk footprint under 5 GB for working data; full databases remain shared infrastructure.
3. **ONNX+INT8/FP16 batched inference** with parallel ontology streams and length bucketing, achieving 8 hours on a laptop and 90 minutes on 4×A100.
4. **Biologist-grade CLI** modeled on EggNOG-mapper, with `pip install deepfri-meta` simplicity and a single `annotate` command.
5. **Multi-method interpretability** (GradCAM + ExcBP + PGExplainer) with UniProt cross-reference and honest uncertainty tiers, addressing the fundamental limitation that saliency identifies correlates not causes.
6. **Nextflow and Snakemake modules** for drop-in integration into existing metagenomics annotation workflows.
7. **PPI extensibility** via a `FeatureProvider` plugin architecture requiring no core changes to add interaction-graph features in v2.
8. **Rigorous validation** on CAFA 5, SwissProt held-out, and UHGP-50 sample benchmarks.

---

## References

- Gligorijević et al. (2021). Structure-based protein function prediction using graph convolutional networks. *Nature Communications*. https://www.nature.com/articles/s41467-021-23303-9
- Szczerbiak et al. (2023). Comprehensive Functional Annotation of Metagenomes and Microbial Genomes Using a Deep Learning-Based Method. *mSystems*. https://journals.asm.org/doi/10.1128/msystems.01178-22
- Metagenomic-DeepFRI GitHub. https://github.com/bioinf-mcb/Metagenomic-DeepFRI
- Lin et al. (2023). Evolutionary-scale prediction of atomic-level protein structure with a language model. *Science*. https://www.science.org/doi/10.1126/science.ade2574
- Kim & Steinegger (2023). Foldcomp: a library and format for compressing and indexing large protein structure sets. *Bioinformatics*. https://academic.oup.com/bioinformatics/article/39/4/btad153/7085592
- van Kempen et al. (2024). Fast and accurate protein structure search with Foldseek. *Nature Biotechnology*. https://www.nature.com/articles/s41587-023-01773-0
- Szczerbiak et al. (2025). DeepFRI Demystified: Interpretability vs. Accuracy in AI Protein Function Prediction. *arXiv*. https://arxiv.org/html/2512.00642
- Cantalapiedra et al. (2021). eggNOG-mapper v2: Functional Annotation, Orthology Assignments, and Domain Prediction at the Metagenomic Scale. *MBE*. https://academic.oup.com/mbe/article/38/12/5825/6379734
- Hernandez et al. (2023). Protein family annotation for the Unified Human Gastrointestinal Proteome by DPCfam clustering. *Scientific Data*. https://www.nature.com/articles/s41597-024-03131-4
