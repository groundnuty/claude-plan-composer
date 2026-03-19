# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

### Executive Summary

This plan transforms DeepFRI from a single-protein research tool into a production-grade metagenomics annotation pipeline capable of processing 200K+ proteins from the UHGP catalog. The architecture addresses six core challenges: structure dependency, storage, inference speed, usability, interpretability, and workflow integration — while maintaining security, integrity, and reproducibility throughout.

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 The Structure Gap Problem

The GCN model in DeepFRI requires a contact map (adjacency matrix `A`) and one-hot encoded sequence (`S`) as inputs (`model([A, S])`). The `_load_cmap` method in `Predictor.py` (lines 72–97) only accepts `.pdb`, `.pdb.gz`, or `.npz` files containing pre-computed C-alpha distance matrices. For 200K UHGP proteins, the majority will lack experimental structures.

### 1.2 Tiered Prediction Strategy

Implement a three-tier approach, each tier trading off accuracy for coverage:

**Tier 1 — Structure-aware GCN (highest accuracy, limited coverage)**
- Use when an experimental or high-confidence AlphaFold structure exists.
- Source structures from the AlphaFold Protein Structure Database (AFDB) and ESM Metagenomic Atlas, which together cover significant portions of known microbial protein space.
- Threshold: pLDDT >= 70 from AlphaFold or pTM >= 0.5 from ESMFold.

**Tier 2 — Homology-transferred contact maps (good accuracy, broad coverage)**
- For proteins without direct structures, search against PDB/AFDB using MMseqs2 (fast, scalable to millions of sequences).
- At >=30% sequence identity over >=70% coverage, transfer the contact map from the best hit, threading the query sequence onto the template's distance matrix using pairwise alignment.
- This directly produces the adjacency matrix `A` that the GCN expects, without running a structure predictor.
- Implementation: extend `_load_cmap` to accept a "transferred contact map" mode that takes a template `.npz` + alignment and produces `A` and `S` for the query.

**Tier 3 — Sequence-only CNN fallback (lower accuracy, universal coverage)**
- DeepFRI already ships a `DeepCNN` model (`DeepCNN.py`) and `predict_from_fasta` in `Predictor.py` (lines 176–196) that use `NoGraphConv` — effectively ignoring the contact map.
- For proteins with no structural homologs, fall back to this mode.
- The `predict.py` model config already supports switching between `gcn` and `cnn` model paths.

**Tier 2.5 — Language-model predicted contact maps (optional, GPU-dependent)**
- For the gap between Tier 2 and Tier 3, use ESM-2 attention-based contact prediction (no full 3D folding needed).
- ESM-2 contact prediction is ~100x cheaper than full ESMFold/AlphaFold2 inference.
- Produce a binary contact map from attention weights, threshold at 10 Å equivalent, and feed into the GCN.

### 1.3 Tier Assignment Pipeline

```
Input FASTA (200K sequences)
    │
    ├─► MMseqs2 search against AFDB + PDB (clustered at 30% identity)
    │       │
    │       ├─► Hit with pLDDT >= 70 and identity >= 95%  → Tier 1 (use structure directly)
    │       ├─► Hit with identity >= 30%, coverage >= 70%  → Tier 2 (transfer contact map)
    │       └─► No usable hit                              → Tier 3 (sequence-only CNN)
    │
    └─► Output: per-protein tier assignment + input data for each tier
```

### 1.4 Contact Map Transfer Implementation

The key algorithmic step for Tier 2:

1. Align query to template using MMseqs2 alignment coordinates.
2. Load template contact map (`C_alpha` from `.npz`).
3. Extract aligned columns from the template distance matrix.
4. For inserted residues in the query (gaps in template), interpolate from neighboring contacts (diagonal fill, matching the approach in `contact_map_builder.py` lines 262–277 where `INCOMPARABLE_PAIR` positions are filled with neighbor values).
5. Threshold at `cmap_thresh=10.0` (matching the default in `Predictor.py` line 99).
6. Return `A` (contact map) and `S` (one-hot from query sequence via `seq2onehot`).

---

## 2. Strategies for Leveraging Existing Structures for Novel Microbial Targets

### 2.1 Pre-built Structure Databases

- **AlphaFold DB**: ~200M predicted structures including many microbial proteomes. Download pre-computed for target organisms.
- **ESM Metagenomic Atlas**: 617M metagenomic protein structures — directly relevant for gut microbiome proteins in UHGP.
- **SWISS-MODEL Repository**: The original DeepFRI was trained with SWISS-MODEL homology models (see `preprocessing/swiss-model/`). These can serve as templates.
- **PDB**: Experimental structures for well-characterized families.

### 2.2 Offline Structure Index

Build a pre-computed MMseqs2 database of all available structures:

```bash
# One-time setup: ~2 hours, ~50GB disk
mmseqs createdb afdb_sequences.fasta afdb_seqdb
mmseqs createindex afdb_seqdb tmp/
# Store mapping: sequence_id → structure_file_path → precomputed_contact_map.npz
```

For the 200K UHGP target:
- MMseqs2 search against this index: ~10 minutes on 16 cores.
- Expected coverage: 60–80% of UHGP proteins will have a usable structural template.

### 2.3 Contact Map Caching Layer

Pre-compute and cache contact maps for all template structures in `.npz` format (matching the format `Predictor._load_cmap` already reads: `C_alpha` distance matrix + `seqres`).

Storage estimate:
- Mean protein length ~350 residues → distance matrix = 350×350 float32 = ~480 KB uncompressed, ~50 KB compressed.
- 200K proteins × 50 KB = ~10 GB total — feasible on laptop.

---

## 3. Inference Optimization for 200K+ Proteins

### 3.1 Current Bottlenecks (from code analysis)

1. **Sequential processing**: `predict_from_PDB_dir` (Predictor.py lines 133–153) and `predict_from_catalogue` (lines 155–174) iterate over proteins one-by-one with `for i, chain in enumerate(...)`.
2. **No batching**: Each protein is processed individually — `model([A, S])` with batch dimension 1.
3. **Full Y_hat matrix in memory**: `self.Y_hat = np.zeros((len(self.test_prot_list), len(self.goterms)))` — for 200K proteins × ~1500 GO terms = ~1.2 GB float64. Manageable but wasteful.
4. **GradCAM computed per-protein per-GO-term**: `compute_GradCAM` (lines 223–241) iterates over all predicted GO terms for all proteins. At scale this is prohibitive.

### 3.2 Batched Inference Pipeline

**Batch by protein length** (critical for efficient padding):

```python
# Group proteins into length bins: [0-200], [200-400], [400-600], [600-1000], [1000+]
# Within each bin, batch to maximize GPU utilization
# Pad contact maps to max length within batch (not global pad_len=1200)
```

This avoids the worst-case padding that the training code uses (`pad_len=1200` in `train_DeepFRI.py` line 25), which wastes memory on short proteins.

**Batch sizes by hardware tier:**

| Hardware | Batch Size (avg len 350) | Expected Throughput |
|---|---|---|
| CPU (laptop, 16GB RAM) | 8–16 | ~50 proteins/min |
| GPU (RTX 3090, 24GB) | 64–128 | ~2,000 proteins/min |
| Multi-GPU / HPC | 256+ per GPU | ~10,000 proteins/min |

**Time estimates for 200K proteins:**

| Hardware | Tier 1/2 (GCN) | Tier 3 (CNN) | Total (mixed) |
|---|---|---|---|
| Laptop (CPU) | ~67 hours | ~20 hours | ~40–60 hours |
| Workstation (1 GPU) | ~1.7 hours | ~0.5 hours | ~1–2 hours |
| HPC (4 GPUs) | ~25 min | ~8 min | ~15–30 min |

### 3.3 TensorFlow Optimization

1. **Convert to SavedModel + TF-TRT**: Export HDF5 models to SavedModel format; apply TensorRT optimization for GPU inference (2–4x speedup for batch inference).
2. **ONNX Runtime fallback**: For CPU-only environments, convert to ONNX and use ONNX Runtime (often 2x faster than vanilla TF on CPU).
3. **tf.function compilation**: Wrap the prediction path in `@tf.function` with fixed input signatures per length bin to enable XLA compilation.
4. **Mixed precision**: Use float16 for GCN inference on GPU (the model weights in `layers.py` are all standard dense operations — safe for FP16).

### 3.4 Streaming Output

Replace the current approach of accumulating all results in memory (`self.Y_hat`, `self.prot2goterms`, `self.data`) with streaming writes:

```python
# Write predictions incrementally in batches of 1000
# Use CSV for streaming (not JSON, which requires complete structure)
# Checkpoint progress for restartability
```

### 3.5 Selective GradCAM

GradCAM (Predictor.py lines 223–241) is too expensive to run on all 200K proteins. Strategy:
- **Default**: Skip GradCAM at scale. Provide a post-hoc subcommand to compute GradCAM for specific proteins of interest.
- **Top-K mode**: Optionally compute GradCAM only for the top K most confidently predicted proteins per GO term.
- **Batched GradCAM**: When requested, batch the gradient computation rather than running per-protein.

---

## 4. CLI and Packaging Design

### 4.1 Package Structure

```
deepfri-scale/
├── pyproject.toml          # PEP 621 metadata, build config
├── src/
│   └── deepfri_scale/
│       ├── __init__.py
│       ├── cli.py           # Click-based CLI entry point
│       ├── pipeline.py      # Orchestration: tier assignment → inference → output
│       ├── models/
│       │   ├── gcn.py       # Refactored GCN predictor (from Predictor.py)
│       │   ├── cnn.py       # Refactored CNN predictor (from DeepCNN.py)
│       │   └── loader.py    # Model loading, caching, format conversion
│       ├── structure/
│       │   ├── search.py    # MMseqs2 wrapper for structure search
│       │   ├── transfer.py  # Contact map transfer from templates
│       │   └── cache.py     # Contact map caching and retrieval
│       ├── interpret/
│       │   ├── gradcam.py   # GradCAM (from Predictor.py GradCAM class)
│       │   └── report.py    # Human-readable interpretation output
│       ├── io/
│       │   ├── fasta.py     # FASTA I/O
│       │   ├── output.py    # CSV/TSV/JSON output formatters
│       │   └── annot.py     # GO annotation file formats (GAF, etc.)
│       └── config.py        # Runtime configuration, hardware detection
├── tests/
│   ├── test_pipeline.py
│   ├── test_transfer.py
│   ├── test_inference.py
│   └── fixtures/            # Small test proteins
└── models/                  # Downloaded pre-trained models (gitignored)
```

### 4.2 CLI Design

```bash
# Install
pip install deepfri-scale

# One-time setup: download models + structure database
deepfri setup --data-dir ~/.deepfri

# Basic usage — the "one command" biologist experience
deepfri predict -i proteins.fasta -o results/ --ontology mf bp cc ec

# Advanced: specify structure sources
deepfri predict -i proteins.fasta -o results/ \
    --structures /path/to/pdb_dir/ \
    --structure-db /path/to/afdb_mmseqs/ \
    --ontology mf \
    --batch-size 64 \
    --device gpu

# Interpretability: compute saliency for specific proteins
deepfri explain -i results/ --proteins prot1,prot2 --go-terms GO:0005509

# Integration: output in standard annotation formats
deepfri predict -i proteins.fasta -o results/ --format gaf,tsv,csv

# Resume interrupted run
deepfri predict -i proteins.fasta -o results/ --resume
```

### 4.3 Dependency Management

Current `setup.py` pins ancient versions (`numpy==1.18.5`, `tensorflow-gpu==2.3.1`, `biopython==1.76`). The new package must:

- Support TensorFlow 2.12+ (or PyTorch via ONNX Runtime as alternative backend).
- Use `tensorflow` (not `tensorflow-gpu`) — GPU support is automatic in modern TF.
- Pin minimum versions, not exact versions: `numpy>=1.21`, `biopython>=1.79`.
- Make MMseqs2 an optional system dependency (detected at runtime, with clear error messages).
- Make heavy deps (matplotlib, seaborn) optional extras: `pip install deepfri-scale[viz]`.

### 4.4 Model Distribution

- Host pre-trained models on Zenodo or Hugging Face Hub (with DOI for reproducibility).
- `deepfri setup` downloads and verifies models via SHA-256 checksums.
- Support air-gapped installation: `deepfri setup --model-archive /path/to/models.tar.gz`.

---

## 5. Interpretability: Making GCN Predictions Biologically Meaningful

### 5.1 Current GradCAM Implementation

The existing `GradCAM` class (Predictor.py lines 15–46) computes per-residue saliency maps by:
1. Taking gradients of the predicted GO term score with respect to the concatenated GCN layer output.
2. Computing weighted sum to produce a per-residue activation heatmap.
3. Normalizing to [0, 1].

This produces a residue-level importance score for each predicted function — already a strong interpretability signal.

### 5.2 Enhanced Interpretability Pipeline

**Layer 1: Confidence scores with calibration**
- The raw softmax output from `FuncPredictor` (layers.py lines 389–409) is not well-calibrated. Apply Platt scaling or temperature scaling post-hoc to produce meaningful probability estimates.
- Report both raw score and calibrated probability.

**Layer 2: Evidence classification**
- For each predicted GO term, report the prediction tier (Tier 1/2/3) and the source of structural information.
- Report the template protein used (if Tier 2) and sequence identity — this lets biologists assess homology-based evidence.

**Layer 3: Residue-level functional annotation**
- Map GradCAM saliency peaks to known functional domains (Pfam/InterPro).
- Cross-reference high-saliency residues with known catalytic sites, binding sites, or conserved motifs.
- Output: "Residues 45–52 (saliency > 0.8) overlap with Pfam domain PF00069 (protein kinase domain), supporting the predicted GO:0004672 (protein kinase activity)."

**Layer 4: Comparative evidence**
- For each predicted GO term, report how many training proteins with this annotation have similar GradCAM patterns.
- Flag predictions where saliency is diffuse (no clear functional residues) — these are lower confidence.

**Layer 5: Visual reports**
- Generate per-protein HTML reports with:
  - Sequence with saliency heatmap overlay
  - GO term hierarchy showing predicted terms
  - Domain architecture diagram with saliency
  - 3D structure viewer (if structure available) with saliency mapped to B-factors (extending the existing `pymol_viz.py` approach)

### 5.3 Trust Signals for Biologists

Each prediction includes a machine-readable confidence breakdown:

```json
{
  "protein_id": "UHGP-001234",
  "go_term": "GO:0005509",
  "go_name": "calcium ion binding",
  "score": 0.95,
  "calibrated_probability": 0.87,
  "prediction_tier": "tier2_homology",
  "template_id": "1S3P-A",
  "template_identity": 0.45,
  "saliency_summary": {
    "peak_residues": [23, 24, 55, 57, 59],
    "overlapping_domains": ["PF13499 (EF-hand domain)"],
    "saliency_entropy": 2.1
  },
  "flags": []
}
```

Low-entropy saliency (concentrated on specific residues) = higher trust. High-entropy (diffuse) = flag for manual review.

---

## 6. Integration with Existing Bioinformatics Workflows

### 6.1 Standard Output Formats

- **GAF 2.2** (Gene Association Format): Standard GO annotation format accepted by all GO tools. Essential for downstream enrichment analysis.
- **TSV** (EggNOG-mapper compatible): Column format matching EggNOG-mapper output so results can be directly concatenated or compared.
- **GFF3**: For genome-level annotation pipelines that place functional annotations on gene models.

### 6.2 Pipeline Integration Points

**Snakemake/Nextflow module:**

```snakemake
rule deepfri_predict:
    input:
        fasta = "proteins/{sample}.faa"
    output:
        gaf = "annotations/{sample}.deepfri.gaf",
        tsv = "annotations/{sample}.deepfri.tsv"
    params:
        ontology = "mf bp cc ec"
    shell:
        "deepfri predict -i {input.fasta} -o {output.tsv} "
        "--format gaf,tsv --ontology {params.ontology}"
```

**Combined annotation workflow:**

```
prodigal → proteins.faa
    ├─► eggnog-mapper → eggnog.tsv
    ├─► deepfri predict → deepfri.gaf
    ├─► InterProScan → interpro.tsv
    └─► deepfri merge → combined_annotations.tsv
```

The `deepfri merge` subcommand merges DeepFRI predictions with other annotation sources, resolving conflicts by evidence strength.

### 6.3 Docker / Singularity Container

```dockerfile
FROM python:3.10-slim
RUN pip install deepfri-scale && deepfri setup
ENTRYPOINT ["deepfri"]
```

Singularity (for HPC):
```bash
singularity pull deepfri.sif docker://ghcr.io/org/deepfri-scale:latest
singularity exec deepfri.sif deepfri predict -i input.fasta -o output/
```

### 6.4 Python API for Programmatic Use

```python
from deepfri_scale import DeepFRIPipeline

pipeline = DeepFRIPipeline(data_dir="~/.deepfri", device="auto")
results = pipeline.predict("proteins.fasta", ontology=["mf", "bp"])

for protein in results:
    print(protein.id, protein.top_terms(n=5))
```

---

## 7. Modularity: Supporting Future Extension to PPI Features

### 7.1 Graph Abstraction Layer

The current GCN operates on a single protein's contact map (intra-protein graph). The architecture should abstract the graph input to support:

- **Intra-protein graph** (current): nodes = residues, edges = contacts.
- **Inter-protein graph** (future PPI): nodes = proteins, edges = interactions.
- **Multi-scale graph** (future): residue-level within proteins, protein-level between proteins.

Design:

```python
class ProteinGraph:
    """Abstraction over graph inputs to GCN."""
    adjacency: np.ndarray      # (N, N) contact/interaction matrix
    node_features: np.ndarray  # (N, D) per-node features
    graph_type: str            # "contact_map", "ppi", "multi_scale"
    metadata: dict             # template info, confidence, etc.
```

The `GraphConv`, `MultiGraphConv`, etc. layers in `layers.py` already operate on generic `[features, adjacency]` input pairs. The abstraction is at the data preparation level, not the model level.

### 7.2 Plugin Architecture for Feature Sources

```python
class FeatureProvider(Protocol):
    def get_graph(self, protein_id: str) -> ProteinGraph: ...
    def get_features(self, protein_id: str) -> np.ndarray: ...

# Built-in providers:
# - ContactMapProvider (Tier 1: from PDB/AlphaFold)
# - HomologyTransferProvider (Tier 2: from templates)
# - SequenceOnlyProvider (Tier 3: identity matrix / no graph)
# - PPIProvider (future: STRING/IntAct interaction graphs)
```

### 7.3 Embedding Cache for PPI

When PPI features are added, protein-level embeddings (from the SumPooling layer, `layers.py` line 418) become inputs to a protein-level GCN. The pipeline should cache these embeddings:

- After GCN inference, save the 192-dim (64+128, from default `gc_dims=[64, 128]`) pooled embedding per protein.
- These embeddings serve as node features in a protein interaction graph.
- Storage: 200K proteins × 192 floats × 4 bytes = ~150 MB.

---

## 8. Testing and Validation Approach

### 8.1 Unit Tests

| Component | Test Strategy |
|---|---|
| Contact map transfer | Known PDB pair at ~40% identity; compare transferred map to actual map (Jaccard > 0.7) |
| Tier assignment | Fixed set of sequences with known structure availability; verify correct tier |
| Batched inference | Compare batch output to single-protein output (numerical identity within FP tolerance) |
| Output formats | Validate GAF against GO consortium schema; validate TSV column structure |
| GradCAM | Reproduce published saliency for 1S3P-A / GO:0005509 from README |

### 8.2 Integration Tests

- **Round-trip test**: 100 proteins from UHGP subset through full pipeline (FASTA → tier assignment → inference → output).
- **Resume test**: Kill pipeline mid-run, restart with `--resume`, verify identical final output.
- **Reproducibility test**: Same input, same models, same output (bit-exact for CPU; within tolerance for GPU due to non-determinism).

### 8.3 Validation Against Known Annotations

- **UHGP benchmark**: ~30K UHGP proteins have existing EggNOG-mapper annotations. Compare DeepFRI predictions against these:
  - Measure F-max (maximum F1 over thresholds) per ontology.
  - Target: F-max >= 0.5 for MF, >= 0.3 for BP (consistent with published DeepFRI benchmarks).
- **CAFA-style evaluation**: Hold out proteins with experimentally validated GO annotations added after the model training date. Evaluate precision-recall.
- **Tier comparison**: Separately evaluate Tier 1, 2, and 3 predictions to quantify accuracy loss from structure approximation.

### 8.4 Regression Tests

- Pin a set of 50 diverse proteins with expected predictions.
- Run on every release; fail if any prediction changes by more than 0.01 (catches model loading bugs, preprocessing changes).

---

## 9. Resource Requirements and Performance Targets

### 9.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|---|---|
| CPU | 4+ cores (Intel i5/M1 or better) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 15 GB (models ~2 GB, structure index ~10 GB, workspace ~3 GB) |
| GPU | Not required |
| OS | macOS, Linux, WSL2 on Windows |

**Performance targets (200K proteins, CPU-only):**
- Tier assignment (MMseqs2 search): ~30 minutes
- Tier 3 CNN inference (est. 40K proteins): ~12 hours
- Tier 2 GCN inference (est. 150K proteins): ~50 hours
- Tier 1 GCN inference (est. 10K proteins): ~3 hours
- **Total: ~3 days** (acceptable for a one-time annotation of a major catalog; parallelizable across runs)

**Laptop-specific optimizations:**
- ONNX Runtime for CPU inference (~2x faster than TF on CPU).
- Process in chunks of 10K to limit peak memory to ~4 GB.
- Checkpoint every 1K proteins for restartability.

### 9.2 Full Configuration (Workstation/HPC with GPU)

| Resource | Requirement |
|---|---|
| CPU | 8+ cores |
| RAM | 32 GB+ |
| Disk | 50 GB (expanded structure cache) |
| GPU | 1+ NVIDIA GPU, 12+ GB VRAM (RTX 3080/A100) |

**Performance targets (200K proteins, single GPU):**
- Tier assignment: ~10 minutes
- All inference: ~2 hours
- GradCAM (top 1K proteins): ~30 minutes
- **Total: ~3 hours**

**HPC-specific features:**
- Multi-GPU via `tf.distribute.MirroredStrategy` or separate process per GPU.
- Array job support: `deepfri predict --shard 3/10` processes shard 3 of 10.
- Slurm/PBS job template included in docs.

### 9.3 Storage Budget

| Item | Size | Notes |
|---|---|---|
| Pre-trained models (4 ontologies × 2 modes) | ~2 GB | Download once |
| MMseqs2 structure index | ~8 GB | AFDB clustered at 30% |
| Contact map cache (200K proteins) | ~10 GB | Compressed `.npz` |
| Intermediate results (200K proteins) | ~2 GB | Predictions + embeddings |
| Output files | ~500 MB | GAF + TSV + JSON |
| **Total** | **~23 GB** | |

---

## 10. Security, Confidentiality, and Data Integrity Assessment

### 10.1 Attack Surface Analysis

**Model file integrity:**
- The current code loads models via `tf.keras.models.load_model(self.model_prefix + '.hdf5')` (Predictor.py line 59). HDF5 and TensorFlow SavedModel formats can contain arbitrary Python code (via Lambda layers or custom objects).
- **Risk**: A tampered model file could execute arbitrary code on load.
- **Mitigation**: Distribute models with SHA-256 checksums verified at download and load time. Pin the set of allowed custom objects (`MultiGraphConv`, `GraphConv`, `FuncPredictor`, `SumPooling` — already explicit in Predictor.py lines 60–63). Reject models containing Lambda layers or unknown custom objects.

**Input validation:**
- `_load_cmap` (Predictor.py lines 72–97) handles gzipped PDB files by writing to a temp file with `secrets.token_hex(10)` for the filename — good practice for avoiding predictable temp files.
- **Risk**: Malformed PDB/NPZ files could cause crashes or memory exhaustion (e.g., a `.npz` claiming a 100,000×100,000 distance matrix).
- **Mitigation**: Validate matrix dimensions against sequence length. Reject inputs where `L > 5000` (no known protein exceeds this). Set memory limits per protein.

**Dependency chain:**
- The current `setup.py` pins `tensorflow-gpu==2.3.1` — a version with known CVEs (TF 2.3 is end-of-life).
- **Mitigation**: Upgrade to TF 2.12+ (actively maintained). Pin minimum versions. Run `pip audit` in CI.

### 10.2 Data Confidentiality

**Clinical metagenomics context:**
- UHGP is public, but the tool will be used on clinical samples (patient microbiome data). Protein sequences from clinical samples are potentially identifiable (rare strain compositions can fingerprint individuals).
- **Risk**: Sequences sent to external services, logged to disk, or cached insecurely.
- **Mitigation**:
  - All inference runs locally — no network calls during prediction.
  - `deepfri setup` (model download) is the only network-requiring step and does not transmit user data.
  - Temp files are cleaned up after use (extend the existing pattern in `_load_cmap` line 89: `os.remove(rnd_fn)`).
  - Add `--no-cache` flag to disable contact map caching for sensitive data.
  - Document compliance with HIPAA/GDPR considerations for clinical users.

**Model weights as intellectual property:**
- Pre-trained models encode information about training data (protein structures + GO annotations).
- **Risk**: Model inversion attacks could theoretically extract training data properties.
- **Assessment**: Low risk — training data (PDB + GO) is entirely public. No confidentiality concern for model weights.

### 10.3 Integrity and Reproducibility

**Deterministic predictions:**
- TF GPU inference is non-deterministic by default (floating-point operation ordering).
- **Mitigation**: Document this. Provide `--deterministic` flag that sets `TF_DETERMINISTIC_OPS=1` (slower but bit-exact). CPU inference is deterministic by default.

**Checksum chain:**
- Model files → SHA-256 at download.
- Input FASTA → MD5 logged in output metadata.
- Output predictions → SHA-256 of output file logged in run manifest.
- This enables end-to-end reproducibility verification.

**Pickle security:**
- The current `train_DeepFRI.py` (line 104) uses `pickle.dump` for results. Pickle is an arbitrary code execution vector on load.
- **Mitigation**: Never use pickle for distribution or caching. Use JSON (already the default for predictions in Predictor.py line 206) or Parquet for structured data.

### 10.4 Authentication and Access Control

**No multi-user concerns for CLI tool.** However:

- **Container images**: Sign with cosign/Sigstore. Users can verify provenance.
- **Model provenance**: Include a signed manifest linking model files to their training data, code version, and training configuration.
- **API mode (future)**: If a web API is added, implement API key authentication, rate limiting, and input sanitization. Do not log input sequences.

### 10.5 Accountability and Audit Trail

Every run produces a manifest file:

```json
{
  "run_id": "uuid",
  "timestamp": "2026-03-19T00:44:30Z",
  "deepfri_version": "2.0.0",
  "model_checksums": {"mf": "sha256:abc...", "bp": "sha256:def..."},
  "input_file": "proteins.fasta",
  "input_checksum": "md5:123...",
  "parameters": {"ontology": ["mf", "bp"], "cmap_thresh": 10.0},
  "tier_counts": {"tier1": 10000, "tier2": 150000, "tier3": 40000},
  "output_checksum": "sha256:xyz...",
  "runtime_seconds": 7200,
  "hardware": {"gpu": "NVIDIA A100", "cpu_cores": 8, "ram_gb": 32}
}
```

### 10.6 Supply Chain Security

- Pin all dependencies with hash verification (`pip install --require-hashes`).
- Provide a lockfile (`pip-tools` or `uv.lock`).
- CI runs on every commit: linting, type checking, unit tests, `pip audit`.
- Container images built from pinned dependencies, scanned with Trivy.

---

## 11. Implementation Roadmap

### Phase 1: Core Pipeline (Weeks 1–4)
- Refactor `Predictor.py` into modular components.
- Implement batched inference with length-binned padding.
- Implement Tier 3 (sequence-only) at scale.
- CLI skeleton with `predict` subcommand.
- Unit tests + 100-protein integration test.

### Phase 2: Structure Integration (Weeks 5–8)
- MMseqs2 search integration for tier assignment.
- Contact map transfer (Tier 2) implementation.
- AFDB/ESM Atlas index builder.
- Contact map caching layer.
- Validate against UHGP subset with EggNOG-mapper annotations.

### Phase 3: Interpretability + Output (Weeks 9–10)
- Selective GradCAM with domain cross-referencing.
- GAF/TSV output formatters.
- Confidence calibration.
- HTML report generation.

### Phase 4: Packaging + Hardening (Weeks 11–12)
- `pyproject.toml` packaging, PyPI release.
- Docker/Singularity containers.
- Snakemake/Nextflow module templates.
- Security audit (dependency scanning, input fuzzing, model checksum verification).
- Full 200K UHGP benchmark run.
- Documentation and tutorials.
