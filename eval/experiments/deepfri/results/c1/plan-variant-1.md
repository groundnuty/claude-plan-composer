# Plan

## DeepFRI Scalability Plan: Metagenomics-Scale Protein Function Prediction for UHGP

---

## Executive Summary

This plan describes how to scale DeepFRI from single-protein analysis to annotating 200,000 proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog. The solution is grounded in a direct reading of the DeepFRI source code and addresses each bottleneck in the existing implementation. The architecture is tiered: a fast sequence-only path handles the majority of proteins, a structure-leveraging path improves accuracy where structural data is available, and a novel-protein path handles truly novel microbial sequences. The result is a `pip`-installable CLI tool that integrates naturally with EggNOG-mapper–style workflows and runs on hardware from a laptop to an HPC node.

---

## 1. Codebase Analysis: Current Bottlenecks

Reading the DeepFRI source code reveals six concrete bottlenecks that must be resolved before any scaling is possible.

### 1.1 Sequential Per-Protein Inference (Critical)

In `deepfrier/Predictor.py`, all multi-protein methods (`predict_from_PDB_dir`, `predict_from_catalogue`, `predict_from_fasta`) iterate over proteins one at a time in a Python `for` loop, calling `self.model([A, S], training=False)` with batch size 1 each time:

```python
for i, chain in enumerate(self.test_prot_list):
    A, S, seqres = self._load_cmap(self.chain2path[chain], cmap_thresh=cmap_thresh)
    y = self.model([A, S], training=False).numpy()[:, :, 0].reshape(-1)
```

This wastes GPU compute entirely and eliminates the advantage of neural network batching. Every model call carries fixed overhead (graph compilation, device transfer) that dwarfs actual computation for a single small protein.

### 1.2 Variable-Length Input Prevents Naive Batching

The model is defined with dynamic shapes:

```python
input_cmap = tf.keras.layers.Input(shape=(None, None), name='cmap')
input_seq  = tf.keras.layers.Input(shape=(None, n_channels), name='seq')
```

This is intentional — proteins have different lengths. However, the existing prediction code never groups same-length proteins or uses padded batching. The training code in `utils.py` already solves this correctly with `dataset.padded_batch(batch_size, padded_shapes=({'cmap': [pad_len, pad_len], 'seq': [pad_len, channels]}, ...))`, which is the pattern to adopt for inference.

### 1.3 Structure Dependency

The GCN branch requires a full N×N C-alpha distance matrix. The `_load_cmap` method accepts `.pdb`, `.pdb.gz`, or `.npz` files. For UHGP proteins, most lack experimentally determined structures, and computing de novo AlphaFold2 structures for 200K proteins is prohibitively expensive (~0.1–2 GPU-hours per protein). A parallel sequence-only CNN branch exists (`gcn=False` path in `predict_from_fasta`) but is currently separate and unexploited at scale.

### 1.4 Inefficient Contact Map Storage

The preprocessing code in `PDB2distMap.py` stores contact maps as full float64 N×N distance matrices in `.npz` files. For a 500-residue protein, this is 500×500×8 = 2 MB per protein. For 200K proteins, this is 400 GB. Since the model only uses a binary adjacency matrix (distances < 10 Å), storing float64 is wasteful by 64×.

### 1.5 Stale Dependencies and Packaging

`setup.py` pins `tensorflow-gpu==2.3.1` and `numpy==1.18.5`, which were released in 2020 and are incompatible with any modern Python environment. `tensorflow-gpu` as a separate package was deprecated in TF 2.4. There is no conda recipe, no Docker image, no `pyproject.toml`, no CLI entry point, and no progress reporting. The tool cannot be installed by a biologist.

### 1.6 GradCAM Not Integrated into Batch Pipeline

`GradCAM` is implemented correctly in `Predictor.py` (using `tf.GradientTape` over the `GCNN_concatenate` layer), but it is a separate post-hoc step, computed per GO term over all predicted proteins. At scale with 200K proteins and hundreds of predicted GO terms, this is not tractable without dedicated scheduling. It also produces raw JSON saliency scores that are not biologically interpreted.

---

## 2. Overall Architecture

The scaled system uses a **tiered input strategy** that routes each protein to the most appropriate prediction path based on structure availability, then passes all predictions through a unified output layer.

```
Input: 200K UHGP protein sequences (FASTA)
         │
         ▼
┌────────────────────────────────────────┐
│   STRUCTURE ROUTING (pre-processing)   │
│  MMseqs2 search vs. AlphaFold DB       │
│  + ESM Metagenomic Atlas lookup        │
└──────────────┬────────────────┬────────┘
               │                │
        Match found          No match
               │                │
               ▼                ▼
┌──────────────────┐  ┌──────────────────────┐
│  TIER 1/2: GCN   │  │  TIER 3: Seq-only    │
│  (structure path)│  │  CNN + ESM2 contact  │
│                  │  │  map prediction      │
└────────┬─────────┘  └──────────┬───────────┘
         │                       │
         └──────────┬────────────┘
                    ▼
         ┌──────────────────────┐
         │  UNIFIED PREDICTOR   │
         │  Batched inference   │
         │  with padding        │
         └──────────┬───────────┘
                    ▼
         ┌──────────────────────┐
         │  OUTPUT LAYER        │
         │  TSV + JSON + GradCAM│
         │  EggNOG-compatible   │
         └──────────────────────┘
```

### 2.1 Tiered Structure Strategy

**Tier 1 — AlphaFold DB coverage (majority of annotated proteins)**
Use MMseqs2 or Diamond to search UHGP sequences against the AlphaFold Protein Structure Database (>214 million structures as of 2025). At ≥80% sequence identity, the predicted structure is close enough for accurate contact map transfer. This covers sequences with close UniProt homologs (conserved gut microbiome proteins, many housekeeping genes). AlphaFold DB structures are pre-downloaded and contact maps extracted once per unique match — cached as compact `uint8` binary adjacency matrices.

**Tier 2 — ESM Metagenomic Atlas (novel microbial proteins)**
The ESM Metagenomic Atlas provides predicted structures for 617 million metagenomic proteins at structural alphabet resolution. UHGP proteins lacking AFDB hits can be searched against this atlas using Foldseek's sequence-based mode or MMseqs2. This covers the vast majority of novel gut microbial proteins that are absent from UniProt but present in metagenomic data.

**Tier 3 — ESMFold on-demand (truly novel sequences)**
For the residual set (~5–15% of UHGP) with no structural match at >70% identity, ESMFold provides de novo structure prediction at 60× the speed of AlphaFold2. ESMFold runs natively from the `esm` Python package and can process proteins in batches of 8–16 on a GPU. The resulting structures are stored as binary contact maps only (not full PDB files). On CPU, ESMFold is slower but can be used for high-priority proteins. If even ESMFold is unavailable (laptop with no GPU, <16 GB RAM), the system falls back to:

**Tier 4 — Sequence-only CNN (fallback, always available)**
The existing `gcn=False` CNN branch in DeepFRI uses the LSTM language model over sequence alone. Lower accuracy for GO biological process terms but adequate for many functional annotations. This path runs on CPU with minimal memory requirements and requires no structural data at all. ESM2 contact map logits (from the ESM2 attention heads, available as a lightweight 35M-parameter CPU model) can optionally augment this path by providing a predicted contact map without full structure prediction — bridging the gap between pure sequence and full GCN modes.

---

## 3. Inference Optimization

### 3.1 Batched Inference with Length-Based Bucketing

The training code in `utils.py` already implements padded batching. The same approach is applied to inference:

1. **Sort proteins by sequence length** before batching. This minimizes padding waste. A 100-residue protein batched with a 1000-residue protein wastes 90% of the contact map computation. Instead, bucket proteins into length bins (e.g., 0–200, 200–400, 400–600, 600–1000, 1000+).

2. **Batch size by hardware tier:**
   - Laptop CPU (16 GB RAM): batch_size=4, pad_len=512
   - Workstation CPU (64 GB RAM): batch_size=16, pad_len=1024
   - GPU (V100/A100, 16–40 GB VRAM): batch_size=32–64, pad_len=1024

3. **Contact map padding**: Zero-pad both the contact map (N×N → pad_len×pad_len) and the sequence (N×26 → pad_len×26). The GCN SumPooling layer sums over residues; the GCN output is insensitive to zero-padding because zero rows in A contribute nothing to the graph convolution output (D_hat normalization eliminates empty rows).

4. **tf.function compilation**: Wrap the model call in `@tf.function` with `input_signature` specifying the padded shape. This avoids graph retracing on every batch and yields 2–3× speedup on CPU.

### 3.2 ONNX Export for CPU Deployment

For laptop and workstation CPU deployment without TensorFlow overhead, convert the DeepFRI model to ONNX using `tf2onnx`:

```
python -m tf2onnx.convert --keras trained_model.hdf5 \
    --output deepfri.onnx --opset 17
```

Then run inference via ONNX Runtime, which provides 3× CPU speedup over native TensorFlow inference and supports cross-platform deployment without a TensorFlow installation. For GPU nodes, TensorRT compilation of the ONNX model provides 5× additional speedup.

Custom layers (`MultiGraphConv`, `GraphConv`, `SAGEConv`, `ChebConv`, `GAT`, `FuncPredictor`, `SumPooling`) need to be registered as ONNX custom ops or their graph convolution logic must be inlined before export. The recommended path is to use `tf2onnx` with `--custom-ops` for the graph convolution layers, or alternatively retrain an equivalent PyTorch Geometric model (see Section 7).

### 3.3 Parallel Structure Preprocessing

Contact map computation from PDB files is CPU-bound and parallelizable. The existing code in `PDB2distMap.py` already uses `multiprocessing.Pool`. Scale this to:
- Use all available CPU cores with `multiprocessing.cpu_count()`
- Stream PDB files from the AlphaFold DB FTP/API rather than downloading all 214M structures
- Cache extracted contact maps as compressed binary files (see Section 4)

### 3.4 Model Loading Optimization

Currently, a new model is loaded for each ontology (`mf`, `bp`, `cc`, `ec`). At inference time, all four models should be loaded once and predictions run in parallel (or sequentially on the same batch) to amortize the model loading overhead.

---

## 4. Storage Strategy

### 4.1 Binary Contact Map Cache

Replace the float64 distance matrix storage with a compact binary format:

| Format | Size per 500-aa protein | 200K proteins |
|--------|------------------------|---------------|
| float64 distance matrix (current) | 2.0 MB | 400 GB |
| float32 distance matrix | 1.0 MB | 200 GB |
| uint8 binary contact map (proposed) | 0.025 MB | 5 GB |
| uint8 sparse (scipy CSR + npz) | ~0.005 MB | 1 GB |

The key insight: the model only uses `A = np.double(D < cmap_thresh)` — a binary matrix. Store only the binary contact map (uint8) indexed by a content-addressable key (SHA256 of the amino acid sequence). For proteins shorter than ~600 residues (the majority in gut microbiomes), the contact map fits in a single 600×600 uint8 block (360 KB). Use `numpy.packbits` for further 8× compression.

### 4.2 Lazy Streaming with On-Disk Index

Build an SQLite index mapping sequence hash → contact map file path. This allows:
- Deduplication: two proteins with identical sequences share one contact map
- Lazy loading: contact maps are loaded only as needed during inference
- Incremental update: new proteins can be added without reprocessing existing ones

### 4.3 AlphaFold DB Coordinate Retrieval

Do not bulk-download the AlphaFold DB. Instead:
1. Run MMseqs2 search to identify UHGP→AFDB matches
2. For matched proteins, retrieve only the PDB coordinates via the EBI AlphaFold API (`https://alphafold.ebi.ac.uk/api/prediction/{uniprot_accession}`)
3. Extract contact maps immediately and discard raw PDB coordinates
4. Cache binary contact maps locally

Total download: ~200 KB per matched protein (compressed PDB) → ~10 GB for 50K matched proteins → stored as 0.5 GB of binary contact maps.

---

## 5. CLI and Packaging Design

### 5.1 Package Structure

```
deepfri-scale/
├── pyproject.toml              # Modern packaging (PEP 517/518)
├── src/
│   └── deepfri_scale/
│       ├── __init__.py
│       ├── cli.py              # Click-based CLI entry points
│       ├── predictor.py        # Batched Predictor (refactored from original)
│       ├── structure/
│       │   ├── router.py       # Tier routing logic
│       │   ├── afdb.py         # AlphaFold DB API client
│       │   ├── esmfold.py      # ESMFold wrapper
│       │   ├── esm_contacts.py # ESM2 contact map extraction
│       │   └── cmap_cache.py   # Binary contact map cache
│       ├── models/
│       │   ├── loader.py       # Model loading + ONNX export
│       │   └── gradcam.py      # GradCAM + biological annotation
│       ├── output/
│       │   ├── writers.py      # TSV, JSON, EggNOG-compatible formats
│       │   └── report.py       # HTML summary report
│       └── workflows/
│           ├── snakemake/      # Snakemake rules
│           └── nextflow/       # Nextflow modules
├── tests/
│   ├── unit/
│   ├── integration/
│   └── fixtures/               # 100-protein UHGP test set
├── conda/
│   └── meta.yaml               # conda-forge recipe
└── containers/
    ├── Dockerfile
    └── Singularity.def
```

### 5.2 CLI Design

Modeled on EggNOG-mapper's interface — a biologist accustomed to `emapper.py -i proteins.fasta -o results` should recognize the pattern immediately.

```bash
# Minimal invocation (sequence-only, CPU, no GPU required)
deepfri annotate -i proteins.fasta -o results/

# Full mode with structure resolution
deepfri annotate -i proteins.fasta -o results/ \
    --mode auto \
    --ontology mf bp cc ec \
    --threads 8

# Force sequence-only mode (laptop)
deepfri annotate -i proteins.fasta -o results/ --mode seq

# With GradCAM saliency
deepfri annotate -i proteins.fasta -o results/ --saliency --top-k 5

# Download trained models
deepfri download-models --models-dir ~/.deepfri/models/

# Show resource estimate before running
deepfri annotate -i proteins.fasta --dry-run
```

Key CLI design decisions:
- `--mode auto` (default): automatically detects GPU, selects best available strategy
- `--mode seq`: sequence-only, always available, runs on any hardware
- `--mode struct`: always attempt to obtain structures; fail if not possible
- Progress bars via `tqdm` with ETA estimation
- `--dry-run` prints estimated runtime, memory, and disk usage without running
- `--resume` skips already-processed proteins (checkpoint file)
- `--threads` controls CPU parallelism; `--gpu-memory` allows limiting VRAM use

### 5.3 Installation

```bash
# Via pip (minimal CPU dependencies)
pip install deepfri-scale

# Via conda (recommended, handles TensorFlow/ONNX runtime)
conda install -c conda-forge deepfri-scale

# With GPU support
pip install deepfri-scale[gpu]

# With ESMFold (GPU required, large download)
pip install deepfri-scale[esmfold]
```

### 5.4 Dependency Modernization

Replace the pinned 2020-era dependencies with current equivalents:

| Old dependency | Replacement |
|---------------|-------------|
| `tensorflow-gpu==2.3.1` | `tensorflow>=2.13` or `onnxruntime>=1.17` (CPU), `onnxruntime-gpu` (GPU) |
| `numpy==1.18.5` | `numpy>=1.24` |
| `scikit-learn==0.23.1` | `scikit-learn>=1.3` |
| `biopython==1.76` | `biopython>=1.83` |
| — | `click>=8.0` (CLI) |
| — | `tqdm>=4.65` (progress bars) |
| — | `mmseqs2` (via conda or subprocess) |

The model weights (`.hdf5`) remain compatible across TensorFlow versions, but custom layer classes need version-agnostic `get_config` serialization (already partially implemented in the existing `layers.py`).

---

## 6. Interpretability: Making GradCAM Biologically Meaningful

The GradCAM implementation in `Predictor.py` computes residue-level saliency scores over the `GCNN_concatenate` layer. These scores indicate which residues most influenced a given GO term prediction. This is already implemented but not made biologically useful. The following steps transform raw GradCAM scores into biologically verifiable evidence.

### 6.1 Mapping Saliency to Functional Sites

For each predicted GO term + protein pair, after computing the GradCAM heatmap:

1. **Active site annotation**: Cross-reference high-saliency residues (top 10% by score) with UniProt annotated active sites and binding sites for proteins with known structures. If the query protein was matched to an AFDB or PDB structure, retrieve UniProt feature annotations via the EBI proteins API.

2. **Conservation analysis**: High saliency + high evolutionary conservation = strong evidence. Compute per-residue conservation using a fast MSA against UniRef50 (via MMseqs2 search). Residues that are both highly salient and highly conserved across distant homologs are likely truly functional.

3. **Contact network centrality**: In the protein contact graph, residues with high GradCAM scores that are also high-degree nodes (many contacts) suggest structural hubs. For enzymes, these often correspond to active site or allosteric residues.

4. **Domain mapping**: Map high-saliency regions to Pfam domains (via HMMER3 `hmmscan` against Pfam-A). If the GCN predicts a GO:MF term for "ATP binding" and the saliency is concentrated in a Walker A motif region that matches PF00225 (kinase), this is independently verifiable.

### 6.2 Evidence Scoring and Confidence Tiers

Augment each GO prediction with a structured evidence object:

```json
{
  "protein_id": "UHGP_000001",
  "go_term": "GO:0016887",
  "go_name": "ATP hydrolysis activity",
  "score": 0.87,
  "confidence": "HIGH",
  "evidence": {
    "model_score": 0.87,
    "structure_source": "AlphaFold DB (UniProt P12345, 94% identity)",
    "top_saliency_residues": [45, 46, 47, 112, 115],
    "saliency_overlap_with_active_site": true,
    "active_site_annotation": "UniProt active site P12345: residues 45-47 (Walker A motif)",
    "pfam_match": "PF00225 (Kinesin motor domain, E=1e-45)",
    "conserved_saliency_residues": [45, 47],
    "supporting_homolog": "P12345 (experimentally verified ATPase)"
  }
}
```

Confidence tiers:
- **HIGH**: model_score > 0.7 AND saliency overlaps known functional residues AND Pfam match
- **MEDIUM**: model_score > 0.5 AND structure-based prediction (Tier 1/2)
- **LOW**: model_score > 0.1 (threshold) AND sequence-only prediction (Tier 3/4)

### 6.3 Visualization

Produce a per-protein HTML report (optional, via `--report`) showing:
- Protein structure colored by GradCAM saliency (3Dmol.js embedded viewer if structure is available)
- Sequence with saliency heatmap overlay
- GO term predictions sorted by score with evidence links
- Pfam domain map aligned to sequence

This addresses the biologist's trust problem directly: the HTML report lets a researcher click on a predicted GO term and see exactly which residues drove the prediction, why they are biologically plausible, and what independent evidence supports the annotation.

---

## 7. Integration with Existing Bioinformatics Workflows

### 7.1 EggNOG-mapper–Compatible Output

The primary output format mimics EggNOG-mapper's tabular output so that DeepFRI-Scale can be used as a drop-in complement:

```
# deepfri-scale output: results.annotations.tsv
# query_name  GO_terms  GO_names  EC_number  Score  Evidence_tier  Structure_source
UHGP_000001   GO:0016887,GO:0005524  ATP hydrolysis activity,...  -  0.87  HIGH  AlphaFold:P12345
UHGP_000002   GO:0003824  catalytic activity  1.1.1.1  0.72  MEDIUM  ESMFold:novel
```

This format can be merged with EggNOG-mapper output using a standard `join` or passed to downstream tools (e.g., HUMAnN, MetaCyc pathway mapping) expecting GO term annotations.

### 7.2 Snakemake Integration

```python
# rules/deepfri.smk
rule deepfri_annotate:
    input:
        fasta = "{sample}/proteins.fasta"
    output:
        annotations = "{sample}/deepfri/annotations.tsv",
        saliency    = "{sample}/deepfri/saliency.json"
    params:
        mode    = config.get("deepfri_mode", "auto"),
        threads = config.get("deepfri_threads", 8)
    shell:
        """
        deepfri annotate \
            -i {input.fasta} \
            -o {wildcards.sample}/deepfri/ \
            --ontology mf bp cc ec \
            --mode {params.mode} \
            --threads {params.threads} \
            --saliency
        """
```

### 7.3 Nextflow Module

```groovy
process DEEPFRI_ANNOTATE {
    tag "$meta.id"
    label 'process_high'
    container 'ghcr.io/your-org/deepfri-scale:latest'

    input:
    tuple val(meta), path(fasta)

    output:
    tuple val(meta), path("*.annotations.tsv"), emit: annotations
    tuple val(meta), path("*.saliency.json"),   emit: saliency, optional: true

    script:
    def args = task.ext.args ?: ''
    """
    deepfri annotate \\
        -i $fasta \\
        -o ${meta.id} \\
        --threads $task.cpus \\
        $args
    """
}
```

### 7.4 Standard Pipeline Position

DeepFRI-Scale slots in after gene prediction and initial annotation, complementing rather than replacing sequence-only tools:

```
Raw reads → Assembly (metaSPAdes) → Gene prediction (Prodigal) →
  ├── EggNOG-mapper (orthology + KEGG/COG/GO via homology)
  ├── DeepFRI-Scale (deep learning GO + EC, structure-aware)  ← NEW
  └── InterProScan (domain annotation)
      └── Merged annotation table → HUMAnN / Pathway analysis
```

DeepFRI-Scale adds value specifically for proteins that EggNOG-mapper cannot annotate (dark matter proteins with no homologs in eggNOG). The merged annotation table can be generated by a simple script that takes the union, flagging predictions unique to DeepFRI-Scale (no EggNOG hit).

---

## 8. Modular Architecture for Protein–Protein Interaction Extension

The GCN architecture in `DeepFRI.py` is naturally extensible to protein–protein interaction (PPI) features because the graph convolution operates over nodes (residues) and edges (contacts). The key architectural extension points are:

### 8.1 Interface Residue Layer

For proteins with known or predicted interaction partners, a binary interface mask can be added as an additional input channel alongside the sequence one-hot encoding:

```
Current GCN input: [cmap: N×N, seq: N×26]
Extended GCN input: [cmap: N×N, seq: N×26, interface_mask: N×1, partner_embedding: N×E]
```

The `n_channels` parameter in `DeepFRI.py` controls the sequence feature dimension (currently 26). Extending to 26+1+E requires only retraining or fine-tuning with the extended input — the graph convolution layers are parameter-efficient with respect to input channel count.

### 8.2 Complex-Level Graph Construction

For PPI-aware annotation, construct a combined graph where:
- Nodes = residues of both interacting proteins
- Intra-protein edges = contact maps (existing)
- Inter-protein edges = predicted interface contacts (from docking models or ESMFold-Multimer)

The `MultiGraphConv` layer already supports normalized adjacency matrices; extending to a block-structured adjacency matrix (protein A contacts | cross-protein contacts | protein B contacts) requires no layer changes.

### 8.3 Plugin Architecture

The `structure/router.py` module accepts a `FeatureExtractor` protocol. PPI features are added as a new extractor without modifying the core prediction pipeline:

```python
class PPIFeatureExtractor(FeatureExtractor):
    """Add predicted interface residue features via AlphaFold-Multimer."""
    def extract(self, protein_id: str, sequence: str) -> np.ndarray:
        ...
```

This ensures the base tool remains usable without PPI data, and PPI-aware annotation is opt-in.

---

## 9. Testing and Validation

### 9.1 Unit Tests

- **Contact map cache**: round-trip test (extract → store → load → compare) for `.pdb`, `.pdb.gz`, `.npz` inputs
- **Batched inference**: verify that batched predictions (batch_size=8) match sequential predictions (batch_size=1) within floating point tolerance (1e-5)
- **Sequence routing**: mock AFDB/ESM Atlas lookups, verify correct tier assignment for proteins with/without structural matches
- **GradCAM**: verify that saliency maps sum to approximately 1.0, are non-negative, and have the same length as the protein sequence
- **Output format**: parse generated TSV with standard tools; verify column count, header, and data types
- **CLI**: `click.testing.CliRunner` tests for all subcommands with edge cases (empty FASTA, single protein, very long protein >1500 aa)

### 9.2 Integration Tests

- **End-to-end on 100-protein UHGP fixture**: run full pipeline in `--mode seq` (fast, no structure) and verify output TSV contains predictions for all 100 proteins
- **Structure tier test**: mock AlphaFold API responses, verify Tier 1 routing and contact map extraction
- **Resume test**: run on 100 proteins, kill at protein 50, resume, verify no proteins are double-processed and results are identical to full run
- **EggNOG compatibility**: verify output TSV column names and types match EggNOG-mapper output spec

### 9.3 Validation Against Known Annotations

Use the CAFA5 benchmark dataset (released 2024) as ground truth for protein function prediction:

1. **Held-out set**: Extract 500 UHGP proteins with high-confidence GO annotations in UniProt/SwissProt (experimentally verified, EXP evidence codes)
2. **Metrics**: AUPR (area under precision-recall curve, per-ontology), Fmax (maximum F-score over thresholds), coverage (fraction of proteins with at least one prediction above threshold)
3. **Comparison**: Compare DeepFRI-Scale (all tiers) vs. DeepFRI sequence-only vs. EggNOG-mapper on the same held-out set
4. **Structural benefit quantification**: Compare Tier 1/2 predictions vs. Tier 4 (seq-only) on the same proteins to quantify the accuracy gain from structure

Target validation metrics (based on published DeepFRI results):
- MF-GO: AUPR > 0.50, Fmax > 0.55
- BP-GO: AUPR > 0.30, Fmax > 0.40
- CC-GO: AUPR > 0.45, Fmax > 0.50

### 9.4 Regression Testing

Before each release, run the 100-protein fixture and compare predictions (GO term + score, within 0.01 tolerance) against a frozen reference output file. This detects model loading regressions, batching bugs, or dependency-induced numerical drift.

---

## 10. Resource Requirements and Performance Targets

### 10.1 Minimal Configuration: Biologist's Laptop

| Parameter | Value |
|-----------|-------|
| CPU | 4–8 cores (Intel/AMD/Apple M-series) |
| RAM | 16 GB |
| GPU | None |
| Disk | 20 GB (models + cache) |
| Mode | `--mode seq` (sequence-only, Tier 4) |

**Performance:**
- Inference rate: ~2,000–5,000 proteins/hour (batched, 4 workers)
- 200K proteins: ~40–100 hours (feasible as overnight/weekend job)
- Memory footprint: <4 GB peak (model + batch buffer)
- Disk for 200K predictions: ~500 MB (TSV output)

**Optimizations active:**
- ONNX Runtime CPU inference
- Length-bucketed batching (batch_size=8, pad_len=512)
- 4-worker multiprocessing for sequence preprocessing
- Models loaded once for all ontologies

### 10.2 Workstation Configuration: Bioinformatician

| Parameter | Value |
|-----------|-------|
| CPU | 16–32 cores |
| RAM | 64–128 GB |
| GPU | NVIDIA RTX 3090/4090 or A100 (24–40 GB VRAM) |
| Disk | 100 GB SSD (contact map cache + models) |
| Mode | `--mode auto` (Tier 1/2/3/4 routing) |

**Performance:**
- Structure resolution: MMseqs2 vs. AFDB-clustered at 8 cores: ~1–2 hours for 200K proteins
- ESMFold (Tier 3, GPU): ~500–2,000 proteins/hour depending on protein length
- GCN inference (GPU, batch_size=32): ~20,000–50,000 proteins/hour
- Total wall time for 200K UHGP: 4–12 hours end-to-end
- Memory footprint: 8–16 GB GPU VRAM, 32 GB RAM
- Disk for contact map cache: ~10–30 GB

**Structure coverage estimate for UHGP:**
- Tier 1 (AFDB match ≥80% identity): ~40–50% of UHGP
- Tier 2 (ESM Metagenomic Atlas match): ~30–40% of UHGP
- Tier 3 (ESMFold de novo): ~10–15% of UHGP
- Tier 4 (sequence-only): ~5–10% of UHGP

### 10.3 HPC Node Configuration

| Parameter | Value |
|-----------|-------|
| CPU | 32–128 cores |
| RAM | 256–512 GB |
| GPU | 4–8× A100 80 GB |
| Disk | Shared NFS or Lustre (200 GB working space) |
| Mode | `--mode auto`, distributed across GPUs |

**Performance:**
- Target: complete 200K UHGP in <4 hours (with 4× A100)
- Data parallelism: split FASTA into 8 chunks, process on separate GPU workers, merge output
- Contact map cache shared on NFS, populated by parallel workers with file locking

**Batch submission (SLURM example):**
```bash
#!/bin/bash
#SBATCH --ntasks=8
#SBATCH --cpus-per-task=8
#SBATCH --gres=gpu:a100:1
#SBATCH --mem=64G
#SBATCH --array=0-7

deepfri annotate \
    -i uhgp_chunk_${SLURM_ARRAY_TASK_ID}.fasta \
    -o results/chunk_${SLURM_ARRAY_TASK_ID}/ \
    --mode auto \
    --threads 8 \
    --cache-dir /scratch/deepfri_cache/

# Merge step (runs after all array jobs complete)
deepfri merge-results results/chunk_*/annotations.tsv \
    -o results/uhgp_200k_annotations.tsv
```

### 10.4 Summary Performance Table

| Hardware | Mode | Throughput | 200K ETA | Disk Use |
|----------|------|-----------|----------|----------|
| Laptop (CPU only) | seq | 2–5K prot/h | 40–100h | 500 MB |
| Workstation (1× GPU) | auto | 10–50K prot/h | 4–20h | 30 GB |
| HPC (4× A100) | auto | 80–200K prot/h | 1–3h | 30 GB |

---

## 11. Implementation Roadmap

### Phase 1: Foundation (Weeks 1–4)
- Refactor `Predictor.py` to support padded batching in inference mode
- Modernize `setup.py` → `pyproject.toml` with updated dependencies
- Implement binary contact map cache (uint8, SQLite index)
- Add Click-based CLI with `annotate` and `download-models` subcommands
- Set up pytest suite with 100-protein UHGP fixture
- Docker container with ONNX Runtime CPU backend

### Phase 2: Structure Routing (Weeks 5–8)
- Implement MMseqs2 wrapper for AFDB sequence search (Tier 1)
- Implement ESM Metagenomic Atlas lookup (Tier 2)
- Implement ESMFold wrapper with GPU auto-detection (Tier 3)
- Implement ESM2 contact map extraction as Tier 3b (CPU-only alternative)
- Integration tests for structure routing with mocked APIs
- Validation run on 500-protein held-out set; publish baseline metrics

### Phase 3: Output and Interpretability (Weeks 9–12)
- GradCAM integration into batch pipeline (selective: run only for top-k proteins by score)
- UniProt active site cross-reference module
- Pfam annotation via `hmmscan` subprocess
- Structured evidence JSON output
- HTML report generator (3Dmol.js + saliency overlay)
- EggNOG-mapper–compatible TSV output with evidence tiers

### Phase 4: Scale Testing and Integration (Weeks 13–16)
- Full 200K UHGP annotation run (HPC node)
- Snakemake and Nextflow module packaging
- conda-forge recipe and Singularity container
- Performance benchmarking vs. targets in Section 10
- PyPI release (v1.0.0)
- Publication of UHGP annotation results as community resource

---

## 12. Key Design Decisions and Rationale

**Why keep TensorFlow?** The trained DeepFRI weights are `.hdf5` files with custom Keras layers. Rewriting in PyTorch would require retraining from scratch (months of compute). ONNX export preserves the weights while enabling hardware-agnostic deployment. If future fine-tuning or retraining is planned, PyTorch Geometric is recommended as a long-term migration target.

**Why not run AlphaFold2 de novo?** AlphaFold2 requires 1–10 GPU-hours per protein and 100–500 GB of sequence databases for MSA generation. For 200K proteins this is infeasible on any reasonable budget. ESMFold (60× faster, no MSA needed) and the AFDB (already computed for 214M proteins) make de novo folding unnecessary for the vast majority of UHGP proteins.

**Why sequence-only for the fallback?** The alternative (refusing to annotate proteins without structures) would leave up to 10–20% of UHGP unannotated. Sequence-only CNN predictions are imperfect but calibrated — the evidence tier system (HIGH/MEDIUM/LOW) communicates their reliability, and a biologist can decide how to use LOW-confidence annotations.

**Why GradCAM over attention weights?** The GCN in DeepFRI concatenates outputs from multiple graph convolution layers (`GCNN_concatenate`). GradCAM over this layer captures how much each residue's graph representation contributed to the final function prediction, which is semantically meaningful (active site residues have high local connectivity and high GradCAM scores). Attention weights (from the GAT layer variant) are interpretable differently and may not correlate with biological function.

**Why SQLite for the contact map index?** SQLite provides ACID-compliant concurrent reads, is available in the Python standard library, requires no server process, and handles 200K entries trivially. The alternative (a flat CSV catalogue, as in the existing `load_catalogue`) does not support concurrent access needed for parallel HPC jobs.

---

## References and Tools

- DeepFRI original paper: Gligorijevic et al., *Nature Communications* (2021)
- [ESMFold / ESM Metagenomic Atlas](https://ai.meta.com/blog/protein-folding-esmfold-metagenomics/) — Lin et al., *Science* (2023)
- [AlphaFold Protein Structure Database 2024](https://academic.oup.com/nar/article/52/D1/D368/7337620) — Varadi et al., *NAR* (2024)
- [AlphaFold DB 2025 update](https://academic.oup.com/nar/advance-article/doi/10.1093/nar/gkaf1226/8340156)
- [Foldseek](https://www.nature.com/articles/s41587-023-01773-0) — Van Kempen et al., *Nature Biotechnology* (2023)
- [EggNOG-mapper v2](https://academic.oup.com/mbe/article/38/12/5825/6379734) — Cantalapiedra et al., *MBE* (2021)
- [UHGP catalog](https://www.nature.com/articles/s41587-020-0603-3) — Almeida et al., *Nature Biotechnology* (2021)
- [tf2onnx](https://github.com/onnx/tensorflow-onnx) — TensorFlow to ONNX conversion
- [ONNX Runtime](https://onnxruntime.ai/docs/) — Cross-platform inference
- [ESM GitHub repository](https://github.com/facebookresearch/esm)
