# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

**Target**: Annotate 200,000 proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog with Gene Ontology (GO) terms using DeepFRI.

---

## 1. Codebase Analysis

Examination of the DeepFRI source at `/private/tmp/DeepFRI` reveals the following architecture and constraints that directly inform the scalability design.

### 1.1 Model Architecture

The core model (`deepfrier/DeepFRI.py`) accepts two inputs:
- `input_cmap`: contact map adjacency matrix of shape `(1, L, L)` — the protein's 3D structure encoded as a binary C-alpha distance matrix
- `input_seq`: sequence one-hot encoding of shape `(1, L, 26)` — a 26-character vocabulary, not a modern protein language model embedding

The architecture is:
1. **Embedding layer**: Dense(1024) mapping the 26-dim one-hot to a latent space, optionally summed with an LSTM language model output
2. **Graph Convolution layers**: Two stacked GCN layers (e.g., `MultiGraphConv`, `GraphConv`, `SAGEConv`, `ChebConv`, or `GAT`), with `gc_dims=[64, 128]`; concatenated outputs
3. **Sum pooling**: Reduces per-residue embeddings to a fixed-length protein representation, collapsing the length dimension
4. **Dense layers**: `fc_dims=[512]` with dropout
5. **FuncPredictor**: Two-class softmax over each GO term producing per-term scores

Two operation modes exist:
- **GCN mode** (`gcn=True`): requires structure contact map + sequence
- **CNN/sequence mode** (`gcn=False`): sequence-only fallback using `NoGraphConv` (identity on adjacency)

### 1.2 Prediction Pipeline Bottlenecks

The `Predictor` class (`deepfrier/Predictor.py`) has a fundamental scalability problem: it iterates over proteins one at a time in a Python `for` loop, calling `self.model([A, S], training=False).numpy()` per protein. This means:
- No batching whatsoever across proteins
- TensorFlow session overhead per call
- All results accumulated in an in-memory `Y_hat` matrix of shape `(N_proteins, N_goterms)`
- GradCAM computation requires a second forward pass per GO term per protein: `O(N_proteins × N_goterms)` gradient tape calls

### 1.3 Interpretability: GradCAM Already Implemented

The `GradCAM` class in `Predictor.py` is already implemented using adapted Grad-CAM (Selvaraju et al. 2016), applied to the `GCNN_concatenate` layer. It computes per-residue importance scores for each predicted GO term. This is a critical asset that can be extended into biologically interpretable outputs.

### 1.4 Packaging and Dependency Problems

`setup.py` pins `tensorflow-gpu==2.3.1`, `numpy==1.18.5`, `biopython==1.76` — versions that are 4+ years old and incompatible with modern Python environments and hardware drivers. The tool has no `pip`-friendly entry points, no CLI through `pyproject.toml`, and no container image.

### 1.5 Data Handling

Contact maps are loaded from `.pdb`, `.npz`, or `.pdb.gz` files one at a time with no prefetching or parallel I/O. The `load_predicted_PDB` function computes an `O(L²)` nested loop over residues in Python — extremely slow for long sequences. The one-hot encoding function `seq2onehot` is also called per-protein without caching.

---

## 2. Scale Target Analysis

**UHGP context**: The UHGP-100 contains ~170M protein sequences; UHGP-50 (clustered at 50% identity) contains ~4.7M clusters. A 200K-protein task represents a specific subset — e.g., functional annotation of all UHGP-50 proteins not annotated by EggNOG-mapper (~40% of UHGP lack functional annotations).

**Protein length distribution for gut microbiome**: Median ~300 AA, mean ~380 AA, 95th percentile ~900 AA, maximum ~3,000+ AA for multi-domain proteins. This distribution drives contact map memory requirements (L² scaling).

**Structure availability landscape** (as of 2026):
- AlphaFold DB v4: 214 million predicted structures (covers most UniRef90, including gut microbiome taxa)
- ESMFold Metagenomic Atlas: 617 million sequences; 225M high-confidence
- FoldComp-compressed AlphaFold TrEMBL: ~1.1 TB uncompressed, ~200 GB FoldComp format
- ESMFold atlas high-quality: ~114 GB in FoldComp format
- Expected UHGP hit rate: ~70-85% of 200K query proteins will find a structure match in AlphaFold/ESMFold databases via MMseqs2 sequence similarity search at ≥30% identity

---

## 3. High-Level Architecture

The scalable system is structured as a four-tier pipeline with two execution profiles (minimal laptop and full HPC).

```
Input FASTA (200K proteins)
          │
          ▼
┌─────────────────────────┐
│  STAGE 1: PREFILTER      │
│  Deduplicate, length     │
│  filter, cluster (opt.)  │
└────────────┬────────────┘
             │
             ▼
┌─────────────────────────┐
│  STAGE 2: STRUCTURE      │
│  RETRIEVAL (Tiered)      │
│  MMseqs2 → FoldComp DB   │
│  → Contact map transfer  │
└────────────┬────────────┘
             │
      ┌──────┴───────┐
      │              │
      ▼              ▼
 Has structure    No structure
   (Tier 1-3)      (Tier 4)
      │              │
      ▼              ▼
┌──────────┐  ┌──────────────┐
│  GCN     │  │  CNN/ESM-2   │
│  mode    │  │  sequence    │
│  ONNX    │  │  mode ONNX   │
└────┬─────┘  └──────┬───────┘
     └────────┬───────┘
              │
              ▼
┌─────────────────────────┐
│  STAGE 4: POST-PROCESS   │
│  Threshold, GradCAM,     │
│  Domain annotation,      │
│  Output formatting       │
└─────────────────────────┘
              │
              ▼
   TSV / JSON / GFF3 output
```

---

## 4. Structure Retrieval Architecture (Tier System)

The core challenge is obtaining contact maps for 200K proteins without de novo structure prediction. The solution is a hierarchical lookup against pre-computed structure databases, with CNN fallback for the remainder.

### 4.1 Tier 1: PDB Experimental Structures (Highest Quality)

- **Search**: MMseqs2 easy-search against PDB70 (representative PDB chains)
- **Threshold**: ≥ 30% sequence identity, e-value < 1e-3, query coverage > 70%
- **Contact map transfer**: Extract C-alpha distance matrix from matched PDB chain; apply same alignment to remap residue positions to query sequence
- **Residue mapping**: Use pairwise alignment (Smith-Waterman via PyOpal) to handle gaps; mark unmapped residues as structurally undefined
- **Expected yield**: ~10-20% of UHGP proteins; bias toward well-characterized enzyme families

### 4.2 Tier 2: AlphaFold Database (Broad Coverage)

- **Database**: AlphaFold DB v4, accessed as FoldComp-compressed index (~200 GB download once)
- **Search**: MMseqs2 against AlphaFold DB sequence index (pre-built); search 200K queries takes ~15-30 min on 16-core CPU
- **Threshold**: ≥ 25% identity, e-value < 1e-3; lower threshold acceptable because AlphaFold quality is high and structure is predicted independently
- **Contact map generation**: Decompress matched FoldComp entry on-the-fly; compute C-alpha contact map; no temporary PDB files written to disk (stream through memory)
- **pLDDT filtering**: Only accept AlphaFold contacts where both residues have pLDDT > 70; unreliable loop regions excluded from the contact map
- **Expected yield**: ~50-65% of UHGP proteins (AlphaFold DB covers most characterized microbial species)

### 4.3 Tier 3: ESMFold Metagenomic Atlas (Novel Microbial Proteins)

- **Database**: ESMFold Atlas high-quality subset in FoldComp format (~114 GB)
- **Search**: MMseqs2 against Atlas sequence index
- **Threshold**: ≥ 20% identity (ESMFold predictions are independent of the query, so looser matching is acceptable for contact map transfer as a structural prior)
- **Note**: Lower identity transfers are used to generate a partial contact map prior; the GCN is robust to noisy contact maps because graph convolution smooths over local neighborhoods
- **Expected yield**: Additional ~10-15% of UHGP proteins

### 4.4 Tier 4: Sequence-Only CNN Mode (No Structure Match)

- **Trigger**: No match found at any identity threshold across all databases
- **Model**: DeepFRI CNN mode with enhanced sequence encoding (ESM-2 embeddings, see Section 5.3)
- **Expected fraction**: ~5-20% of UHGP proteins; likely novel hypothetical proteins
- **Confidence handling**: CNN predictions are lower confidence than GCN; this is explicitly reported in output as `mode=sequence_only`

### 4.5 Storage Strategy for Structural Data

Contact maps are **transient and regenerated on demand** — they are not stored persistently for 200K proteins. The storage strategy is:

1. **FoldComp databases** (persistent, downloaded once): ~300 GB total for AlphaFold + ESMFold subsets; stored at a configurable `--db-path`
2. **Contact maps** (ephemeral): Generated in a streaming pipeline, kept in memory as NumPy arrays, used for inference, discarded. No 60 GB contact map dump.
3. **Caching layer** (optional): An LRU cache stores the N most recently used contact maps (configurable, default 1000 entries ≈ 300 MB) to avoid re-decompression for repeated queries. Particularly valuable when processing samples from the same species.
4. **Checkpoint files**: After every 10,000 proteins, partial results are written to disk; interrupted runs resume from checkpoint without re-processing.

**Disk footprint summary**:
- FoldComp databases: ~300 GB (one-time download; shared across projects)
- MMseqs2 indices: ~50 GB
- Working directory per job: < 5 GB (checkpoints + output)
- Final output per 200K proteins: ~2-4 GB (TSV predictions + GradCAM JSON for high-confidence hits)

---

## 5. Inference Optimization

### 5.1 TensorFlow → ONNX Conversion

The first optimization step is converting all four DeepFRI model variants (MF, BP, CC, EC) from TensorFlow `.hdf5` format to ONNX. This:
- Eliminates TF session startup overhead (~10-30s per model load)
- Enables hardware-agnostic deployment (CPU, GPU, Edge)
- Enables quantization and compilation passes
- Reduces model size by ~20% through graph optimization

Conversion procedure:
```python
# Using tf2onnx
import tf2onnx
model = tf.keras.models.load_model('deepfri_mf.hdf5', custom_objects=...)
input_signature = [
    tf.TensorSpec([None, None, None], tf.float32, name='cmap'),
    tf.TensorSpec([None, None, 26], tf.float32, name='seq')
]
onnx_model, _ = tf2onnx.convert.from_keras(model, input_signature)
```

Note: The variable-length dimensions (`None, None`) must be preserved; ONNX supports dynamic shapes. The custom Keras layers (`MultiGraphConv`, `FuncPredictor`, `SumPooling`) map to standard ONNX ops (MatMul, BatchMatMul, ReduceSum, Softmax) with no custom op registration required.

Existing work: Metagenomic-DeepFRI has already demonstrated this conversion with 2-12× CPU speedup. Our plan builds on this, adding batching and quantization.

### 5.2 Batched Inference with Length-Bucketed Padding

The original code processes proteins one at a time. The key insight is that contact maps and sequences can be padded and batched, but padding is expensive for an O(L²) contact map. Solution: **length-bucketed batching**.

Algorithm:
1. Sort 200K proteins by length
2. Bin into length buckets (e.g., 0-100, 100-200, 200-400, 400-700, 700+)
3. Within each bucket, pad all sequences/contact maps to the maximum length in the bucket
4. Run ONNX inference in batches of size B (B=64 for CPU, B=256 for GPU)

Padding overhead analysis:
- Without bucketing: padding to max length (e.g., 3000) for all proteins wastes 95% of computation for short proteins
- With bucketing (5 bins): average padding overhead ≈ 20% vs 10× without bucketing
- Memory: largest bucket (700+ AA, typically <5% of proteins) is handled with smaller batch sizes

### 5.3 Enhanced Sequence Encoding with ESM-2

The original 26-dim one-hot encoding discards evolutionary information. Replacing it with ESM-2 embeddings (480 or 1280 dimensions, pre-computed offline) improves prediction accuracy particularly for the CNN/sequence-only mode and for proteins with uncertain structure transfers.

However, full ESM-2 embedding generation for 200K proteins is a pre-processing step:
- ESM-2 (650M parameters): ~0.5s per protein on GPU, ~5s on CPU → 100K GPU-seconds = ~28 GPU-hours
- Batched ESM-2 on A100: ~0.05s per protein → ~2.8 hours for 200K
- This is a **one-time preprocessing step**, results cached as `.npy` files

For the **minimal laptop profile** where ESM-2 is not feasible, the enhanced one-hot encoding from the original DeepFRI (26-dim) is used, and the CNN mode accuracy is accordingly lower (Fmax ~0.3 vs ~0.46 for GCN mode with structure).

Architectural note: The model architecture must be updated to accept 480/1280-dim sequence inputs if ESM-2 is used. For the default ONNX models (derived from original DeepFRI checkpoints), the 26-dim one-hot encoding is preserved to maintain compatibility.

### 5.4 CPU Optimization (Laptop Profile)

- **ONNX Runtime with OpenMP**: Enable inter-op and intra-op parallelism using all available CPU cores
- **INT8 quantization**: Post-training quantization of ONNX model reduces compute 2-4× on CPUs with AVX-512 or ARM NEON, with <2% Fmax degradation (validated on DeepFRI test set)
- **Memory-mapped contact maps**: For proteins that need re-processing, memory-map the contact map files to avoid loading into RAM all at once
- **Async I/O with prefetching**: While inference runs on batch N, load/decompress contact maps for batch N+1 in a background thread
- **Model caching**: All four ONNX models (MF, BP, CC, EC) are loaded once at startup and kept in memory (~500 MB total for INT8-quantized models)

### 5.5 GPU Optimization (HPC Profile)

- **ONNX Runtime CUDAExecutionProvider**: Automatically dispatches GCN operations to GPU
- **FP16 (half-precision) inference**: Reduce VRAM usage 2×; contact map matrix multiplications in FP16 with no accuracy loss
- **TensorRT compilation** (optional): For fixed batch sizes on NVIDIA GPUs, TensorRT-compiled ONNX achieves additional 2-3× speedup
- **Pinned memory transfers**: Pre-allocate page-locked host buffers for CPU→GPU transfer
- **Multi-GPU parallelism**: Each GPU processes an independent shard of proteins; no inter-GPU communication needed (embarrassingly parallel)
- **Batch size auto-tuning**: Profile available VRAM and select maximum batch size that fits: at 8 GB VRAM, batch=128 for proteins ≤400 AA

### 5.6 GradCAM Optimization

GradCAM computation is the hidden throughput bottleneck. For a protein with 10 predicted GO terms, 10 gradient tape calls are needed. At scale:

- **Lazy GradCAM**: Only compute for proteins where at least one GO term exceeds a high-confidence threshold (default > 0.5), not for all 200K proteins
- **Batched gradient accumulation**: Compute GradCAM for multiple GO terms in a single forward pass using Jacobian computation (`tf.GradientTape(persistent=True)` or ONNX custom gradient operator)
- **Approximate GradCAM**: For low-priority proteins (0.1–0.3 score), skip GradCAM and report only the score; for high-priority (>0.5), compute full GradCAM
- **Expected scope**: Typically ~30% of proteins have at least one prediction above 0.3; ~10% above 0.5 — so full GradCAM runs on 20K proteins, not 200K

---

## 6. CLI and Packaging Design

### 6.1 Package Structure

```
deepfri-meta/
├── pyproject.toml          # PEP 517/518, replaces setup.py
├── deepfri_meta/
│   ├── __init__.py
│   ├── cli.py              # Typer-based CLI entry points
│   ├── pipeline.py         # Orchestration: stages 1-4
│   ├── structure/
│   │   ├── retrieval.py    # MMseqs2 + FoldComp search
│   │   ├── contact_map.py  # Contact map generation + transfer
│   │   └── foldcomp_db.py  # FoldComp database interface
│   ├── inference/
│   │   ├── onnx_runner.py  # Batched ONNX inference
│   │   ├── batching.py     # Length-bucketed batching
│   │   └── quantize.py     # INT8 quantization utilities
│   ├── interpretability/
│   │   ├── gradcam.py      # Adapted GradCAM for ONNX
│   │   ├── domain_annot.py # Pfam/InterPro cross-referencing
│   │   └── viz.py          # HTML/SVG residue heatmap
│   ├── output/
│   │   ├── tsv_writer.py   # EggNOG-mapper-compatible TSV
│   │   ├── json_writer.py
│   │   └── gff3_writer.py
│   └── utils/
│       ├── checkpoint.py   # Interrupt-resume logic
│       └── config.py       # Configuration management
├── models/                 # ONNX model files (downloaded separately)
├── tests/
│   ├── unit/
│   ├── integration/
│   └── benchmarks/
├── Dockerfile
├── environment.yml
└── README.md
```

### 6.2 CLI Design

The CLI is built with [Typer](https://typer.tiangolo.com/) for automatic `--help` generation and type validation. Target audience is biologists familiar with EggNOG-mapper and HUMAnN.

```bash
# Install
pip install deepfri-meta

# Download databases (one-time setup, progress bar)
deepfri-meta setup --db-path /data/deepfri_db --profile minimal
deepfri-meta setup --db-path /data/deepfri_db --profile full

# Annotate proteins (minimal — laptop, no GPU)
deepfri-meta annotate \
    --input proteins.fasta \
    --output results/ \
    --db /data/deepfri_db \
    --ontology mf bp cc ec \
    --threads 8

# Annotate proteins (full — HPC with GPU)
deepfri-meta annotate \
    --input proteins.fasta \
    --output results/ \
    --db /data/deepfri_db \
    --ontology mf bp cc ec \
    --threads 32 \
    --gpu \
    --batch-size 256 \
    --saliency  # generate GradCAM for high-confidence predictions

# Resume interrupted run
deepfri-meta annotate --input proteins.fasta --output results/ --resume

# Visualize a single protein's predictions
deepfri-meta viz \
    --results results/predictions.tsv \
    --protein UHGP_00012345 \
    --open  # opens browser

# Validate predictions against known annotations
deepfri-meta validate \
    --predictions results/predictions.tsv \
    --ground-truth known_go_annotations.tsv \
    --report validation_report.html
```

**Progress output** (designed for biologists):
```
DeepFRI-meta v1.0.0 | UHGP annotation
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
[1/4] Structure search   ████████████░░░░ 75% | 150K/200K | 12 min remaining
      ├─ PDB hits:        18,432 (9.2%)
      ├─ AlphaFold hits:  108,221 (54.1%)
      ├─ ESMFold hits:    23,347 (11.7%)
      └─ Sequence-only:   50,000 (25.0%)

[2/4] Contact map prep  ████████████████ 100% | 200K/200K | done

[3/4] GCN inference     ████████░░░░░░░░ 50% | 100K/200K | 22 min remaining
[4/4] Results export     waiting...

Estimated completion: 14:23
```

### 6.3 Configuration File

```yaml
# deepfri_meta.yaml (optional, overridden by CLI flags)
db_path: /data/deepfri_db
threads: 8
gpu: false
batch_size: auto  # auto-detects from available RAM/VRAM
ontology: [mf, bp, cc, ec]
structure:
  pdb_identity: 0.30
  alphafold_identity: 0.25
  esmfold_identity: 0.20
  plddt_min: 70
output:
  format: [tsv, json]
  saliency_threshold: 0.5  # GradCAM only for predictions above this
  tsv_compatible: eggnog    # column headers match EggNOG-mapper
```

### 6.4 Container Distribution

```dockerfile
# Dockerfile (multi-stage, minimal final image)
FROM python:3.11-slim AS builder
# ... install dependencies
FROM python:3.11-slim AS runtime
COPY --from=builder /opt/venv /opt/venv
# Models not bundled — downloaded at runtime via 'deepfri-meta setup'
ENTRYPOINT ["deepfri-meta"]
```

Singularity definition provided for HPC environments (no root required).

### 6.5 Conda/Mamba Environment

```yaml
# environment.yml
name: deepfri-meta
channels: [conda-forge, bioconda]
dependencies:
  - python=3.11
  - mmseqs2       # bioconda
  - foldcomp      # bioconda
  - onnxruntime   # or onnxruntime-gpu
  - pip:
    - deepfri-meta
```

---

## 7. Interpretability: Making GCN Predictions Biologically Meaningful

Biologists distrust opaque AI scores. The interpretability layer translates model activations into verifiable biological claims.

### 7.1 GradCAM Residue Saliency (Layer 1 Interpretability)

The existing `GradCAM` class in `Predictor.py` computes per-residue importance for each GO term prediction using gradients at the `GCNN_concatenate` layer. This is extended to:

1. **Output format**: Residue-level saliency scores are included in the output JSON alongside the sequence, enabling downstream visualization
2. **Normalization**: Scores normalized to [0,1] within each protein-GO term pair; colors mapped to a colorblind-safe diverging palette
3. **Threshold**: Only residues with saliency > 0.7 are reported as "functionally important" in the TSV output

### 7.2 Domain and Active Site Cross-Referencing (Layer 2 Interpretability)

High-saliency residues are automatically cross-referenced against biological databases:

1. **InterPro/Pfam scan**: Run `hmmscan` against Pfam (if not already done in pre-processing) to identify domain boundaries; report which domain contains the high-saliency residues
2. **UniProt active sites**: For PDB-matched proteins (Tier 1), cross-reference with UniProt functional annotations to check whether GradCAM peaks coincide with annotated active site residues, metal-binding sites, or binding pockets
3. **Conservation score**: For proteins with close homologs, compute per-column Shannon entropy from a trimmed MSA (fast with MMseqs2 + ClustalΩ); high-saliency, conserved residues are stronger functional candidates
4. **Structural context** (when structure is available): Using the contact map, report whether high-saliency residues are located in predicted secondary structure elements (helices/strands/loops based on distance geometry heuristics from the contact map)

Output example in TSV:
```
protein_id       go_term     score   key_residues                            domain         active_site_overlap
UHGP_00012345   GO:0016787  0.87    R45,H78,D102,E145 (positions in seq)   PF00149 (aa 30-180)  YES (UniProt P12345 H78=metal)
```

### 7.3 Confidence and Uncertainty Quantification

A single score without uncertainty bounds is not sufficient for biological decision-making:

1. **Score thresholds by ontology**: Report calibrated thresholds (MF ≥ 0.3, BP ≥ 0.25, CC ≥ 0.2) derived from the original DeepFRI validation set precision-recall curves; predictions below threshold are reported as `low_confidence`
2. **Structure mode flag**: `mode` column explicitly reports `gcn_pdb`, `gcn_alphafold`, `gcn_esmfold`, or `cnn_sequence_only`; researchers know GCN predictions are more reliable
3. **Homolog count**: For Tier 1/2 proteins, report the identity of the matched structure and the sequence identity percentage — gives researchers a concrete anchor for trusting the structure transfer
4. **Ensemble disagreement** (optional): Run predictions with both GCN and CNN modes; large disagreements (|score_gcn - score_cnn| > 0.3) flag potentially uncertain annotations
5. **Cross-validation with EggNOG**: Where EggNOG-mapper also predicts a GO term (via orthology), report agreement; DeepFRI-only predictions with no orthology support are flagged for expert review

### 7.4 Interactive Visualization

For manual follow-up on individual proteins:

```bash
deepfri-meta viz --results results/ --protein UHGP_00012345
```

This generates an HTML page showing:
- Protein sequence with residues colored by saliency (per GO term, selectable)
- Contact map heatmap with high-saliency residues highlighted
- GO term hierarchy showing predicted terms in context of parent terms
- Links to AlphaFold structure viewer and UniProt for the matched structure

No server required — self-contained HTML with embedded JavaScript (D3.js or similar).

---

## 8. Workflow Integration

### 8.1 EggNOG-mapper Compatible Output

The primary output is a TSV file with the same column structure as EggNOG-mapper (`emapper.annotations`), enabling drop-in use in existing pipelines:

```
#query          seed_ortholog  evalue  score  eggNOG_OGs  max_annot_lvl  COG_category  Description  Preferred_name  GOs              EC      KEGG_ko  ...
UHGP_00012345   -              -       0.87   -            -              -             -            -               GO:0016787|GO:0008152  3.1.3.2  -        ...
```

Columns not available from DeepFRI (ortholog, KEGG) are filled with `-`; output can be merged with EggNOG-mapper results using `protein_id` as join key.

### 8.2 Snakemake Module

A self-contained Snakemake module is provided:

```python
# Snakefile snippet — insert as an annotation step after gene prediction
rule deepfri_annotate:
    input:
        fasta = "proteins/{sample}.faa",
        db = config["deepfri_db"]
    output:
        tsv = "annotations/{sample}.deepfri.tsv",
        json = "annotations/{sample}.deepfri.saliency.json"
    params:
        ontology = "mf bp cc ec",
        threads = config.get("deepfri_threads", 8)
    conda:
        "envs/deepfri-meta.yaml"
    shell:
        """
        deepfri-meta annotate \
            --input {input.fasta} \
            --output {output.tsv} \
            --db {input.db} \
            --ontology {params.ontology} \
            --threads {params.threads}
        """
```

### 8.3 Nextflow Module (nf-core compatible)

```groovy
process DEEPFRI_ANNOTATE {
    tag "$meta.id"
    label 'process_high'
    conda "bioconda::deepfri-meta=1.0.0"
    container 'quay.io/biocontainers/deepfri-meta:1.0.0'

    input:
    tuple val(meta), path(fasta)
    path db

    output:
    tuple val(meta), path("*.deepfri.tsv"), emit: tsv
    path "versions.yml",                    emit: versions

    script:
    """
    deepfri-meta annotate \\
        --input $fasta \\
        --output ${meta.id}.deepfri.tsv \\
        --db $db \\
        --ontology mf bp cc ec \\
        --threads $task.cpus
    """
}
```

### 8.4 Standard Pipeline Position

DeepFRI-meta is designed to slot between **gene prediction** and **downstream analysis**:

```
Reads → Assembly (SPAdes/MEGAHIT)
      → Gene prediction (Prodigal)
      → [EggNOG-mapper: orthology-based GO]
      → [DeepFRI-meta: structure-informed GO]  ← new step
      → [HUMAnN3: pathway abundance]
      → GO enrichment / KEGG pathway analysis
```

The TSV outputs of EggNOG-mapper and DeepFRI-meta can be merged and reconciled:
- EggNOG-mapper provides high-specificity annotations via orthology (good for characterized families)
- DeepFRI-meta provides structure-informed annotations for novel proteins with no orthologs (the 40% of UHGP without EggNOG annotations)

### 8.5 HPC Job Array Mode

For large batches on cluster schedulers (SLURM, PBS):

```bash
# Split 200K proteins into 20 chunks of 10K
deepfri-meta split --input proteins.fasta --chunks 20 --output chunks/

# Submit as job array
sbatch --array=0-19 deepfri_array.sh
# Each job: deepfri-meta annotate --input chunks/chunk_${SLURM_ARRAY_TASK_ID}.fasta ...

# Merge results
deepfri-meta merge --input results/chunk_*.tsv --output final_predictions.tsv
```

---

## 9. Modularity: Extension to Protein-Protein Interaction Features

The GCN backbone is inherently graph-structured, enabling future extension to PPI networks without architectural redesign.

### 9.1 Current Feature Extraction as Composable Modules

The architecture is refactored into explicitly composable encoders:

```python
class SequenceEncoder:
    """Encodes protein sequence → residue-level embedding (26-dim onehot or ESM-2)"""

class StructureEncoder:
    """GCN over C-alpha contact map → protein-level embedding"""

class FunctionPredictor:
    """Dense head → GO term scores"""
```

### 9.2 PPI Extension Architecture

For PPI prediction, a third encoder is added at the **protein level** (not residue level):

```
Protein A: SequenceEncoder → StructureEncoder → protein_embedding_A (512-dim)
Protein B: SequenceEncoder → StructureEncoder → protein_embedding_B (512-dim)
                                                           ↓
                              PPI graph (proteins as nodes, interaction as edges)
                                                           ↓
                              ProteinInteractionGCN (graph over proteins)
                                                           ↓
                              InteractionPredictor (binary: interact / not)
```

This extends the current architecture by:
1. Reusing trained `StructureEncoder` weights (frozen or fine-tuned)
2. Adding a second-level GCN operating on a protein-protein graph
3. Training the PPI head with interaction data (STRING, BioPlex, etc.)

The key modularity requirement: `StructureEncoder` must produce a **protein-level embedding** of fixed dimension (achieved by the existing `SumPooling` layer), which serves as node features in the PPI graph.

### 9.3 Interface Design for Future Extension

```python
# Clean interface for future modules
model = DeepFRIMeta.from_pretrained("deepfri-meta-v1")

# Current usage
embeddings = model.encode_proteins(fasta_file)  # (N, 512)
predictions = model.predict_go(embeddings)

# Future PPI extension (same embeddings)
ppi_graph = nx.Graph()  # loaded from STRING or custom data
ppi_predictions = model.predict_ppi(embeddings, ppi_graph)
```

---

## 10. Testing and Validation

### 10.1 Unit Tests

| Test | Coverage | Assertion |
|------|----------|-----------|
| `test_contact_map_generation` | PDB parsing | C-alpha distance matrix dimensions match protein length |
| `test_foldcomp_decompression` | Structure retrieval | Decompressed structure has valid backbone geometry |
| `test_contact_map_transfer` | Alignment-based transfer | Mapped contact map has correct dimensions after gap insertion |
| `test_onnx_parity` | Inference | ONNX output matches TensorFlow output within 1e-4 tolerance |
| `test_gradcam_normalization` | Interpretability | GradCAM output in [0,1] range; sum > 0 |
| `test_batching_correctness` | Inference | Results identical for batch_size=1 and batch_size=64 |
| `test_checkpoint_resume` | Pipeline | Interrupted run produces identical output to complete run |
| `test_length_bucketing` | Batching | No NaN values in padded batch inference |

### 10.2 Integration Tests

- **End-to-end test** on 100-protein FASTA (included in package): `pytest tests/integration/ --fast`
- **Round-trip test**: Known PDB proteins → DeepFRI-meta → compare with original DeepFRI predictions; require Fmax correlation > 0.95
- **Database connectivity test**: Verify MMseqs2 search returns expected hit for a query protein with known structure match
- **Mode coverage test**: Verify that all four tiers (PDB, AlphaFold, ESMFold, sequence-only) are exercised on a test set

### 10.3 Biological Validation

**Benchmark dataset construction**:
1. **UHGP holdout set**: Reserve 1,000 UHGP proteins with existing GO annotations (from SwissProt homologs) as a gold standard; never used in training
2. **Novel protein set**: 500 UHGP proteins with no SwissProt homolog → sequence-only mode; validate predictions against experimental annotations published after 2021 (post-training cutoff)
3. **Cross-tool comparison**: Compare with EggNOG-mapper, InterProScan, and HUMAnN on the same UHGP subset

**Validation metrics**:
- Fmax (protein-centric maximum F-measure) per ontology, consistent with CAFA3 evaluation
- Semantic similarity (BPO/MFO semantic distance using GO graph structure)
- Coverage: fraction of proteins receiving at least one confident annotation (score > threshold)
- False positive analysis: manual curation of top-10 high-scoring predictions that lack orthology support

**Expected benchmark results** based on published DeepFRI performance and mDeepFRI reported improvements:
- GCN mode (structure available): Fmax MF ~0.46, BP ~0.32, CC ~0.42
- CNN mode (sequence only): Fmax MF ~0.30, BP ~0.22, CC ~0.32
- ONNX parity: < 0.5% Fmax degradation vs TensorFlow baseline
- INT8 quantized: < 2% Fmax degradation vs FP32 ONNX

### 10.4 Regression Testing

Continuous integration (GitHub Actions) runs:
- Unit tests on every pull request (< 2 min, no models needed)
- Integration tests on tagged releases (models downloaded from GitHub Releases artifacts)
- Performance regression test: total runtime for 10K protein benchmark must not exceed 110% of baseline

---

## 11. Resource Requirements and Performance Targets

### 11.1 Minimal Configuration: Biologist's Laptop

**Hardware**: 8-core CPU (e.g., Apple M2 or Intel i7), 16 GB RAM, 500 GB available disk, no dedicated GPU

**Database setup** (one-time):
- `deepfri-meta setup --profile minimal` downloads:
  - ONNX models (INT8-quantized): ~200 MB
  - PDB70 MMseqs2 index: ~5 GB
  - AlphaFold bacterial/archaeal subset in FoldComp: ~80 GB (covers most gut microbiome species)
  - Total: ~85 GB disk
- Download time: ~4-6 hours on typical broadband

**Runtime for 200K proteins**:

| Stage | Time Estimate | Notes |
|-------|--------------|-------|
| MMseqs2 structure search | 45-90 min | 8-core CPU, against 80 GB FoldComp index |
| Contact map extraction (stream) | built into inference | no separate step |
| ONNX INT8 inference (GCN, ~150K proteins) | 4-5 hours | ~0.1s/protein with batching, 8 threads |
| ONNX INT8 inference (CNN, ~50K proteins) | 30-45 min | faster than GCN (no contact map) |
| GradCAM (high-confidence only, ~20K) | 1-2 hours | lazy, only predictions > 0.5 |
| Output export | 5-10 min | TSV + JSON |
| **Total** | **~7-9 hours** | Runnable overnight |

**Memory peak**: 8-12 GB RAM
- ONNX models: ~400 MB (4 models × 100 MB each)
- Active batch (64 proteins × 400 AA contact maps): ~400 MB
- MMseqs2 index in memory: ~4 GB
- Output buffers: ~500 MB

**Throughput**: ~6-8 proteins/min average (geometric mean across all tiers)

**Scalability ceiling on laptop**: The primary ceiling is the MMseqs2 structure search — beyond ~500K queries, the search time becomes the dominant factor (>3 hours). For datasets larger than 200K proteins, the laptop profile is impractical; HPC is recommended.

### 11.2 Full Configuration: HPC Node / Workstation

**Hardware**: 32-core CPU, 1× NVIDIA A100 (80 GB VRAM) or equivalent (RTX 4090 for workstation), 256 GB RAM, fast NVMe storage (1 TB+)

**Database setup** (one-time):
- `deepfri-meta setup --profile full` downloads:
  - ONNX models (FP16): ~500 MB
  - Full AlphaFold TrEMBL FoldComp: ~200 GB
  - ESMFold metagenomic atlas (high-quality): ~114 GB
  - Total: ~315 GB disk

**Runtime for 200K proteins**:

| Stage | Time Estimate | Notes |
|-------|--------------|-------|
| MMseqs2 structure search | 10-15 min | 32-core, NVMe I/O, full databases |
| Contact map extraction | built into inference pipeline | |
| ONNX FP16 GPU inference (GCN, ~160K proteins) | 20-30 min | batch=256, ~0.008s/protein on A100 |
| ONNX FP16 GPU inference (CNN, ~40K proteins) | 5 min | batch=512 |
| GradCAM (high-confidence, ~20K proteins) | 15-20 min | batched gradient on GPU |
| Output export | 3-5 min | |
| **Total** | **~55-75 min** | <1.5 hours for 200K proteins |

**Memory**: 20-40 GB RAM (MMseqs2 index + working buffers)

**GPU VRAM**: 8-16 GB used at peak (batch=256, FP16)

**Throughput**: ~50-60 proteins/min average on GPU

**Multi-GPU scaling**: With 4× A100, the inference stage parallelizes linearly to ~10-15 min total. Structure search does not benefit from multi-GPU (CPU-bound MMseqs2), so wall-clock improvement plateaus at ~4× speedup for inference.

**HPC cluster target** (200K proteins, SLURM, 4 nodes × 8 GPU each):
- Structure search: 10 min (single node)
- Inference: 5 min (32 GPUs, embarrassingly parallel job array)
- Total: ~20 min

### 11.3 Performance Summary Table

| Metric | Laptop (minimal) | Workstation (GPU) | HPC (A100 × 4) |
|--------|-----------------|-------------------|----------------|
| Total time (200K proteins) | 7-9 hours | 55-75 min | ~20 min |
| Throughput | 6-8 prot/min | 45-60 prot/min | 170+ prot/min |
| RAM peak | 8-12 GB | 40-60 GB | 256 GB |
| Disk (databases) | 85 GB | 315 GB | 315 GB |
| GCN coverage | ~75% | ~80% | ~80% |
| CNN-only coverage | ~25% | ~20% | ~20% |

---

## 12. Performance Analysis: Bottlenecks, Missing Benchmarks, and Scalability Ceilings

### 12.1 Primary Bottlenecks

**Bottleneck 1: Contact Map O(L²) Memory Scaling**
- A 1000-residue protein requires a 1000×1000 float32 matrix = 4 MB
- At batch_size=64 for a length-1000 bucket: 256 MB for contact maps alone
- Mitigation: length bucketing (Section 5.2) + dynamic batch size reduction for long proteins
- Ceiling: proteins > 2000 AA must use batch_size=1 on laptop; rare in gut microbiome but present in multi-domain proteins

**Bottleneck 2: MMseqs2 Database I/O on Laptop**
- The full AlphaFold TrEMBL FoldComp index requires random-access reads; on HDD (not SSD), search time doubles
- Mitigation: strongly recommend SSD; NVMe preferred; provide `--db-preload` flag to load indices to RAM at startup
- Ceiling: on HDD laptop, total time extends to 12-15 hours for 200K proteins

**Bottleneck 3: GradCAM Gradient Tape Serialization**
- `tf.GradientTape` in TensorFlow cannot be trivially parallelized within a batch for multiple class indices
- ONNX does not natively expose gradient computation; requires either keeping TF model for GradCAM or re-implementing via finite differences
- Mitigation: implement GradCAM in ONNX Runtime using custom operator or use TF model only for saliency stage (inference uses ONNX, saliency uses TF on selected subset)
- Ceiling: If all 200K proteins require saliency (e.g., medical application), GradCAM becomes the rate-limiting step at ~5 seconds/protein on CPU

**Bottleneck 4: Python GIL in Batch Pipeline Coordination**
- The orchestration loop between structure retrieval, contact map generation, and inference is Python-threaded; GIL contention limits parallelism
- Mitigation: use `multiprocessing` for structure retrieval (fork-safe), `concurrent.futures.ThreadPoolExecutor` for I/O, `subprocess` for MMseqs2

**Bottleneck 5: Model Loading Latency for Short Runs**
- Loading 4 ONNX models at startup takes 2-5 seconds
- For interactive single-protein use, this is acceptable; for a streaming API, models must be pre-loaded and cached in memory

### 12.2 Missing Benchmarks (Must Be Established)

The following benchmarks do not yet exist and must be measured before release:

1. **UHGP-specific structure hit rate**: What fraction of the 200K target proteins actually receive AlphaFold/ESMFold hits at ≥25% identity? Published estimates suggest 70-85% but this varies significantly by taxonomic composition.

2. **Per-ontology throughput at realistic length distribution**: All throughput estimates assume a median-length distribution; the actual UHGP length distribution may include more long proteins, affecting batch efficiency.

3. **INT8 quantization Fmax vs. FP32 on UHGP proteins**: Quantization validation was done on original PDB test sets; gut microbiome proteins may have different length/domain distributions affecting quantization error.

4. **Contact map transfer fidelity at 25-30% identity**: How much does contact map quality degrade at the lower identity thresholds used for AlphaFold/ESMFold matching? This affects GCN prediction accuracy for Tier 2/3 proteins.

5. **Peak RAM during MMseqs2 for 200K queries**: MMseqs2 memory usage is sequence-count and database-size dependent; must be profiled against the specific database configuration.

6. **GradCAM vs. active site correlation for UHGP**: The biological validity of GradCAM for novel microbial proteins (where no known active sites exist) has not been established.

### 12.3 Scalability Ceilings

| Ceiling | Trigger Condition | Mitigation |
|---------|------------------|------------|
| Laptop RAM exhausted | >500K proteins or proteins >1500 AA average | Streaming pipeline, smaller batches |
| SSD space insufficient | Full AlphaFold + ESMFold DB (315 GB) on < 500 GB disk | Minimal profile (85 GB); remote DB option |
| GPU VRAM exhausted | Proteins > 1200 AA at batch_size > 64 | Auto-reduce batch size by protein length |
| Fmax degrades for low-identity transfers | <20% identity structure matches | Force CNN fallback below 20% identity; report as low_confidence |
| MMseqs2 becomes bottleneck for >1M proteins | Dataset grows beyond 200K | Pre-cluster input proteins with MMseqs2 cluster at 90% identity; run DeepFRI on cluster representatives, propagate annotations to members |
| GradCAM time scales with protein count × GO terms | Full saliency requested for all proteins | Enforce `--saliency` only computes for proteins with score > configurable threshold |
| TF/ONNX version incompatibility on new hardware | CUDA driver update | Pin ONNX Runtime version; provide Docker image with locked dependencies |

### 12.4 Load Behavior Under Peak Conditions

**Expected load profile for 200K UHGP proteins**:
- MMseqs2 phase: CPU-bound, 32-core utilization ~100%, memory stable at ~20 GB
- Inference phase: GPU utilization ~95%, GPU memory ~60% of capacity, CPU preprocessing threads ~50% utilization (I/O + decompression as fast as GPU can consume)
- Output phase: I/O-bound, disk write rate ~100-200 MB/s for 3-4 GB output files

**Stress conditions**:
- **Burst of very long proteins (>1500 AA)**: batch size must drop to 8-16; throughput drops 4-8× but does not crash (dynamic batch size auto-adjustment)
- **Database unavailability** (NFS mount failure on HPC): pipeline degrades gracefully to sequence-only CNN mode; annotations are produced with `mode=cnn_sequence_only` flag, no crash
- **Out-of-disk on output**: checkpoint system preserves all completed work; error message directs user to free disk space and resume

---

## 13. Implementation Roadmap

### Phase 1: Core Infrastructure (Weeks 1-4)

- [ ] TF → ONNX conversion for all 4 model variants; verify parity
- [ ] Batched ONNX inference with length bucketing
- [ ] FoldComp database interface (wrap foldcomp Python bindings)
- [ ] MMseqs2 search wrapper with tiered fallback
- [ ] Contact map transfer algorithm (alignment-based residue remapping)
- [ ] Streaming pipeline coordinator (Stage 1-3)
- [ ] Checkpoint/resume logic
- [ ] Basic CLI (`annotate`, `setup`)
- [ ] Unit tests for all components

### Phase 2: Packaging and Usability (Weeks 5-6)

- [ ] `pyproject.toml` + modern dependency specification
- [ ] `deepfri-meta setup` with progress bars and checksum verification
- [ ] Container (Docker + Singularity)
- [ ] Configuration file support
- [ ] Snakemake and Nextflow modules
- [ ] EggNOG-mapper-compatible TSV output
- [ ] Integration tests on 100-protein benchmark set

### Phase 3: Interpretability (Weeks 7-8)

- [ ] GradCAM integration in ONNX pipeline (hybrid TF-for-saliency)
- [ ] Pfam/InterPro annotation cross-referencing
- [ ] HTML visualization (`deepfri-meta viz`)
- [ ] Confidence scoring + uncertainty flags
- [ ] `deepfri-meta validate` command

### Phase 4: Optimization and Validation (Weeks 9-12)

- [ ] INT8 quantization pipeline + Fmax validation
- [ ] GPU optimization (FP16, TensorRT optional)
- [ ] UHGP 200K benchmark run; measure all missing benchmarks
- [ ] Biological validation against held-out gold standard
- [ ] Performance regression CI tests
- [ ] Documentation and user guide targeting microbiome researchers

---

## Summary

DeepFRI's main scalability barriers — serial inference, structure dependency, legacy TF packaging, and opaque predictions — are addressable through a tiered structure retrieval strategy (PDB → AlphaFold → ESMFold → sequence-only CNN), ONNX conversion with length-bucketed batching, and a biologically grounded interpretability layer that maps GradCAM saliency to annotated protein domains and active sites.

The resulting system processes 200K UHGP proteins in 7-9 hours on a biologist's laptop (no GPU, 85 GB database) and under 75 minutes on a GPU workstation. It integrates as a drop-in annotation step with EggNOG-mapper and HUMAnN workflows via standard TSV output, Snakemake and Nextflow modules, and a `pip install && deepfri-meta annotate` user experience. The GCN backbone's graph structure positions it for natural extension to protein-protein interaction prediction without architectural redesign, provided that the StructureEncoder module is kept cleanly separable from the function prediction head.

The most significant unresolved uncertainty is the UHGP-specific structure hit rate: if the fraction requiring CNN-only mode exceeds 30%, the overall accuracy will be substantially lower than published GCN benchmarks. This must be profiled in Phase 4 validation before release claims are made.
