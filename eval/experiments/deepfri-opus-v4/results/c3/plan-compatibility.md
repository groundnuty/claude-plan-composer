# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

### 1. Executive Summary

This plan describes a scalable wrapper system around the original DeepFRI codebase to support annotation of 200K+ proteins from the UHGP catalog. The design addresses six critical gaps: structure dependency at scale, storage efficiency, inference speed, usability for biologists, interpretability of predictions, and integration with existing bioinformatics workflows. The system is architected as a modular Python package (`deepfri-scale`) with a CLI that feels like EggNOG-mapper to end users.

---

### 2. Architecture Overview

```
┌─────────────────────────────────────────────────────────────┐
│                    deepfri-scale CLI                         │
│  deepfri-scale annotate --fasta input.faa --out results/    │
└─────────────┬───────────────────────────────────────────────┘
              │
  ┌───────────▼────────────┐
  │   Pipeline Orchestrator │  (chunking, parallelism, resume)
  └───────────┬────────────┘
              │
  ┌───────────▼───────────────────────────────────────────────┐
  │  Stage 1: Structure Resolution                             │
  │  ┌──────────────┐  ┌────────────────┐  ┌───────────────┐ │
  │  │ Foldseek DB  │  │ AlphaFold DB   │  │ ESM-2 Contact │ │
  │  │ Lookup       │  │ Fetch          │  │ Prediction    │ │
  │  └──────┬───────┘  └───────┬────────┘  └──────┬────────┘ │
  │         └──────────────────┼───────────────────┘          │
  │                            ▼                               │
  │              Contact Map Cache (FoldComp + NPZ)            │
  └───────────────────────────┬───────────────────────────────┘
              │
  ┌───────────▼───────────────────────────────────────────────┐
  │  Stage 2: Batch Inference                                  │
  │  ┌─────────────┐  ┌──────────────┐  ┌──────────────────┐ │
  │  │ GCN (struct) │  │ CNN (seq-only)│  │ ONNX Runtime    │ │
  │  │ w/ contact   │  │ fallback     │  │ batch engine     │ │
  │  └──────┬───────┘  └──────┬───────┘  └──────┬──────────┘ │
  │         └──────────────────┼─────────────────┘            │
  └───────────────────────────┬───────────────────────────────┘
              │
  ┌───────────▼───────────────────────────────────────────────┐
  │  Stage 3: Post-Processing & Interpretability               │
  │  ┌──────────────┐  ┌──────────────┐  ┌──────────────────┐│
  │  │ GradCAM      │  │ GO enrichment│  │ Output formatters ││
  │  │ saliency     │  │ context      │  │ GAF/TSV/JSON     ││
  │  └──────────────┘  └──────────────┘  └──────────────────┘│
  └───────────────────────────────────────────────────────────┘
```

---

### 3. Structure Resolution for Proteins Without Known 3D Structures

#### 3.1 Three-Tier Structure Acquisition Strategy

The original DeepFRI GCN model takes two inputs: an adjacency matrix `A` (contact map from 3D structure, thresholded at 10 Å on C-alpha distances) and a one-hot encoded sequence `S`. The CNN fallback takes only `S`. For 200K UHGP proteins where most lack experimental structures:

**Tier 1: Structure database lookup via Foldseek (fastest, ~5s for full AlphaFoldDB)**
- Build a local Foldseek database from AlphaFold Database v4 proteomes (specifically gut microbiome-relevant species from UHGG species list).
- For each query protein, run `foldseek easy-search` against this database using sequence-based search mode (Foldseek accepts FASTA input).
- Accept hits with TM-score ≥ 0.7 and sequence identity ≥ 30%. Extract the matched structure and compute the C-alpha distance matrix → contact map.
- **Expected coverage**: ~40-60% of UHGP proteins, based on the observation that ~60% of UHGP-50 clusters have some functional annotation, suggesting structural homologs exist.
- **Storage**: Use FoldComp format (13 bytes/residue) for the local structure database. A 200K protein database at average 300 residues ≈ 780 MB compressed, versus ~15 GB in PDB format.

**Tier 2: ESM-2 contact map prediction from sequence (moderate cost, no structure needed)**
- For proteins without structural homologs, use ESM-2 (650M parameter model) to predict contact maps directly from sequence.
- ESM-2 attention maps can be converted to contact maps via a logistic regression head (shipped with the `esm` package). Long-range contact precision at L is ~0.52 for ESM-2-650M.
- This provides a pseudo-contact map that can be fed into the DeepFRI GCN as the adjacency matrix `A`. The DeepFRI paper notes the model has "significant de-noising capability" and tolerates noisy structure inputs (e.g., from Rosetta/DMPFold models).
- **Batch processing**: ESM-2-650M requires ~2.5 GB GPU VRAM. Process sequences in batches of 8 (max length 2048). On a single A100, throughput is ~100-200 sequences/minute for contact extraction.
- **CPU fallback**: ESM-2-8M (much smaller) can run on CPU in ~2s/protein. Lower accuracy (~0.30 long-range P@L) but still informative for DeepFRI GCN.

**Tier 3: Sequence-only CNN fallback (no structure required)**
- The original DeepFRI ships both GCN and CNN models. The CNN takes only one-hot encoded sequence `S` (no contact map). From `predict.py`, when `--seq` or `--fasta_fn` is provided, the CNN model is used automatically.
- This is the fallback for proteins where neither Tier 1 nor Tier 2 is feasible (e.g., on CPU-only hardware or when ESM-2 is unavailable).
- **Performance trade-off**: CNN-only predictions have lower F-max scores (typically 0.3-0.4 for MF) compared to GCN (0.5-0.6 for MF), but are still useful for exploratory annotation.

#### 3.2 Structure Acquisition Decision Logic

```python
def resolve_structure(protein_id, sequence, config):
    # Tier 1: Foldseek lookup
    if config.enable_foldseek:
        hit = foldseek_search(sequence, config.foldseek_db)
        if hit and hit.tm_score >= 0.7 and hit.seq_id >= 0.3:
            return load_contact_map_from_structure(hit.structure_path), "foldseek"

    # Tier 2: ESM-2 predicted contact map
    if config.enable_esm and config.has_gpu:
        contact_map = esm2_predict_contacts(sequence, model=config.esm_model)
        return contact_map, "esm2"

    # Tier 3: Sequence-only (CNN path)
    return None, "sequence_only"
```

Each protein's resolution tier is recorded in output metadata so users know the provenance of each prediction.

#### 3.3 Integration Risks: Structure Resolution

| Risk | Mitigation |
|------|-----------|
| Foldseek database version mismatch (AlphaFold v4 vs v5) | Pin database version in config; validate checksums; provide `deepfri-scale db update` command |
| ESM-2 model weights unavailable (network issues) | Bundle ESM-2-8M weights (~30 MB) in the package; larger models downloaded on first use with retry logic |
| FoldComp format changes breaking decompression | Pin `foldcomp` version in requirements; test decompression in CI |
| Foldseek index incompatible across Foldseek versions | Pin Foldseek binary version; provide pre-built database downloads |
| Contact map quality varies by tier (GCN accuracy degrades) | Tag each prediction with structure source; report per-tier confidence calibration |

---

### 4. Storage Strategy

#### 4.1 Structure Data Management

| Component | Format | Size Estimate (200K proteins) | Notes |
|-----------|--------|-------------------------------|-------|
| FoldComp structure DB | `.fcz` | ~780 MB | 13 bytes/residue × 300 avg residues × 200K |
| Precomputed contact maps | `.npz` (sparse) | ~2 GB | Sparse adjacency matrices, ~40 non-zero entries per row |
| ESM-2 contact maps (cached) | `.npz` (sparse) | ~1.5 GB | Only for Tier 2 proteins |
| Foldseek index | Binary | ~500 MB | For the gut microbiome subset |
| **Total** | | **~5 GB** | Fits on a laptop SSD |

#### 4.2 Caching Architecture

```
~/.deepfri-scale/
├── config.yaml                    # User configuration
├── models/
│   ├── deepfri/                   # Original DeepFRI trained models (.hdf5)
│   ├── deepfri-onnx/             # Converted ONNX models
│   └── esm2/                     # ESM-2 weights (downloaded on first use)
├── databases/
│   ├── foldseek/                 # Foldseek structure DB
│   └── foldcomp/                 # FoldComp compressed structures
└── cache/
    ├── contact_maps/             # Precomputed contact maps keyed by sequence hash
    └── predictions/              # Cached prediction results
```

- Contact maps are keyed by SHA-256 hash of the protein sequence, enabling deduplication.
- Cache is append-only with an SQLite index for O(1) lookup by sequence hash or protein ID.
- `deepfri-scale db build` pre-populates the cache for a given FASTA file.

#### 4.3 Interface Contracts: Storage

- **Contact map format**: NumPy `.npz` with keys `C_alpha` (distance matrix, float32) and `seqres` (string). This matches the original DeepFRI expected format in `Predictor._load_cmap()`.
- **Structure format**: PDB files are accepted as input but immediately converted to FoldComp `.fcz` for storage. Decompressed on-the-fly when needed.
- **Cache invalidation**: Contact maps are immutable (keyed by sequence hash). Model version changes require cache clear via `deepfri-scale cache clear`.

---

### 5. Inference Optimization

#### 5.1 Model Conversion: TensorFlow → ONNX

The original DeepFRI uses TensorFlow 2.3.1 with custom Keras layers (`GraphConv`, `MultiGraphConv`, `FuncPredictor`, `SumPooling`). The conversion path:

1. **Export custom layers**: Register `GraphConv`, `MultiGraphConv`, `FuncPredictor`, `SumPooling` as ONNX custom ops using `tf2onnx` with custom op handlers.
2. **Convert**: `python -m tf2onnx.convert --saved-model deepfri_model --output deepfri.onnx --opset 13`
3. **Validate**: Compare ONNX output against TensorFlow output on 100 test proteins; max absolute difference must be < 1e-5.
4. **Optimize**: Apply ONNX Runtime graph optimizations (constant folding, node fusion).

**Expected speedup**: Based on published benchmarks, ONNX Runtime provides ~2-5x speedup over TensorFlow on CPU and ~1.5-2x on GPU for GCN-style models.

**Fallback**: If ONNX conversion fails for any model variant (e.g., due to dynamic shapes in `GraphConv`), keep TensorFlow as the backend with `tf.function` JIT compilation and XLA optimization enabled.

#### 5.2 Batch Processing Pipeline

The original `Predictor` processes proteins sequentially in a for-loop (`predict_from_PDB_dir`, `predict_from_catalogue`). Key optimization:

```python
class BatchPredictor:
    def __init__(self, model_path, backend="onnx", batch_size=64, device="cpu"):
        self.backend = backend
        self.batch_size = batch_size
        if backend == "onnx":
            import onnxruntime as ort
            providers = ['CUDAExecutionProvider', 'CPUExecutionProvider'] if device == 'gpu' else ['CPUExecutionProvider']
            self.session = ort.InferenceSession(model_path, providers=providers)
        else:
            self.model = tf.keras.models.load_model(model_path, custom_objects=CUSTOM_OBJECTS)

    def predict_batch(self, adjacency_matrices, sequences_onehot):
        """Process a batch of proteins simultaneously."""
        # Pad to max length in batch
        A_padded, S_padded, masks = pad_batch(adjacency_matrices, sequences_onehot)
        if self.backend == "onnx":
            outputs = self.session.run(None, {"adjacency": A_padded, "sequence": S_padded})
        else:
            outputs = self.model([A_padded, S_padded], training=False).numpy()
        return outputs, masks
```

**Padding strategy**: Proteins in a batch are padded to the maximum sequence length within that batch (not globally). Sort proteins by length before batching to minimize padding waste. For 200K UHGP proteins (typical lengths 100-1000 residues), sort into length bins of width 100, then batch within bins.

**Memory management for adjacency matrices**: Contact maps are NxN where N is sequence length. For a batch of 64 proteins of length 500, the adjacency tensor is 64×500×500 floats = ~6.1 GB. This is too large.

**Solution**: Use sparse adjacency representation. Contact maps are typically ~10% dense (average ~10 contacts per residue at 10 Å threshold). Store as sparse COO tensors. For ONNX, precompute the dense matrix per-batch only for the current batch in memory. Reduce batch size for long proteins:

| Sequence length | Batch size | Memory per batch (adjacency) |
|----------------|------------|------------------------------|
| < 200          | 128        | ~1.2 GB                      |
| 200-500        | 32         | ~3.1 GB                      |
| 500-1000       | 8          | ~3.8 GB                      |
| > 1000         | 1          | Variable                     |

#### 5.3 Parallelism Strategy

```
Input FASTA (200K proteins)
    │
    ▼
Chunker (splits into N chunks of ~5000 proteins)
    │
    ├──► Worker 1 (GPU 0 or CPU core set 1)
    ├──► Worker 2 (GPU 1 or CPU core set 2)
    ├──► ...
    └──► Worker N
    │
    ▼
Result Aggregator (merge, deduplicate, format)
```

- **GPU mode**: Use Python `multiprocessing` with one worker per GPU. Each worker runs Foldseek lookup → ESM-2 contact prediction → DeepFRI batch inference as a pipeline.
- **CPU mode**: Use `concurrent.futures.ProcessPoolExecutor` with `num_workers = min(cpu_count // 2, 8)`. Reduce batch sizes.
- **Checkpoint/resume**: After each chunk completes, write results to a chunk-level output file. A manifest tracks completed chunks. On restart, skip completed chunks.

#### 5.4 Performance Targets

| Configuration | Hardware | Throughput | Total Time (200K) |
|--------------|----------|------------|-------------------|
| Full (GPU) | 1× A100, 32 GB VRAM, 16 CPU cores | ~500 proteins/min | ~7 hours |
| Full (GPU) | 1× RTX 3090, 24 GB VRAM, 8 cores | ~300 proteins/min | ~11 hours |
| Workstation | 8 CPU cores, 32 GB RAM, no GPU | ~30 proteins/min | ~4.5 days |
| Laptop | 4 CPU cores, 16 GB RAM, no GPU | ~10 proteins/min | ~14 days |

**Bottleneck analysis**:
- GPU path: ESM-2 contact prediction (~60% of time), DeepFRI inference (~25%), I/O + Foldseek (~15%)
- CPU path: ESM-2 contact prediction (~75% of time), DeepFRI inference (~20%), I/O (~5%)
- On CPU, recommending Tier 3 (CNN fallback) for most proteins drops total time to ~2 days on workstation.

#### 5.5 Integration Risks: Inference

| Risk | Mitigation |
|------|-----------|
| ONNX conversion fails for custom GCN layers | Provide both ONNX and TF backends; auto-detect at runtime |
| ONNX Runtime version incompatible with exported model | Pin `onnxruntime>=1.14,<2.0` in requirements |
| CUDA version mismatch on user systems | Use `onnxruntime-gpu` which bundles CUDA; document supported CUDA versions |
| OOM on large proteins (>1000 residues) | Dynamic batch size reduction; fall back to single-protein processing |
| TensorFlow 2.3.1 incompatible with modern Python | Migrate to TF 2.13+ or PyTorch (see Section 10) |

---

### 6. CLI and Packaging Design

#### 6.1 Package Structure

```
deepfri-scale/
├── pyproject.toml              # PEP 621 metadata, build config
├── src/
│   └── deepfri_scale/
│       ├── __init__.py
│       ├── cli.py              # Click-based CLI entry point
│       ├── pipeline.py         # Orchestrator
│       ├── structure/
│       │   ├── foldseek.py     # Foldseek wrapper
│       │   ├── esm_contacts.py # ESM-2 contact prediction
│       │   ├── foldcomp.py     # FoldComp compression/decompression
│       │   └── cache.py        # Contact map cache
│       ├── inference/
│       │   ├── predictor.py    # Batch predictor (wraps original DeepFRI)
│       │   ├── onnx_backend.py # ONNX Runtime backend
│       │   └── tf_backend.py   # TensorFlow backend (fallback)
│       ├── interpret/
│       │   ├── gradcam.py      # GradCAM saliency (wraps original)
│       │   ├── enrichment.py   # GO enrichment context
│       │   └── report.py       # HTML/text report generation
│       ├── output/
│       │   ├── formatters.py   # GAF, TSV, JSON, GFF3 formatters
│       │   └── merge.py        # Chunk result aggregation
│       └── extensions/
│           └── ppi.py          # Future: protein-protein interaction features
├── tests/
│   ├── test_structure.py
│   ├── test_inference.py
│   ├── test_output_formats.py
│   └── fixtures/
│       ├── sample_10.fasta
│       └── expected_outputs/
└── configs/
    └── default.yaml
```

#### 6.2 Installation

```bash
# Minimal install (CPU only, CNN fallback)
pip install deepfri-scale

# With GPU support
pip install deepfri-scale[gpu]

# With ESM-2 contact prediction
pip install deepfri-scale[esm]

# Full install
pip install deepfri-scale[gpu,esm]

# First-time setup (downloads models and databases)
deepfri-scale setup --preset minimal   # ~500 MB: DeepFRI models only
deepfri-scale setup --preset standard  # ~2 GB: + Foldseek gut microbiome DB
deepfri-scale setup --preset full      # ~5 GB: + ESM-2-650M weights
```

**Dependency management**: The original DeepFRI pins `tensorflow-gpu==2.3.1`, `numpy==1.18.5`, etc. These are incompatible with modern Python (3.10+). The wrapper must:
1. Vendor the DeepFRI model weights (`.hdf5` files) but NOT the original code.
2. Re-implement the forward pass using ONNX (preferred) or TF 2.13+.
3. Keep `biopython` and `scikit-learn` as dependencies (widely compatible).

```toml
# pyproject.toml
[project]
name = "deepfri-scale"
requires-python = ">=3.9"
dependencies = [
    "numpy>=1.22,<2.0",
    "biopython>=1.79",
    "scikit-learn>=1.0",
    "onnxruntime>=1.14",
    "click>=8.0",
    "pyyaml>=6.0",
    "tqdm>=4.60",
    "requests>=2.28",
]

[project.optional-dependencies]
gpu = ["onnxruntime-gpu>=1.14"]
esm = ["fair-esm>=2.0", "torch>=2.0"]
```

#### 6.3 CLI Interface

```bash
# Basic usage (like EggNOG-mapper simplicity)
deepfri-scale annotate -i proteins.fasta -o results/ --ontology mf bp cc ec

# Specify structure strategy
deepfri-scale annotate -i proteins.fasta -o results/ \
    --structure-mode tiered \           # tiered (default) | foldseek-only | esm-only | sequence-only
    --foldseek-db ~/databases/afdb_gut/ \
    --batch-size 32 \
    --num-workers 4 \
    --device cpu                        # cpu | gpu | auto

# Pre-build structure cache for a FASTA file
deepfri-scale precompute -i proteins.fasta --foldseek-db ~/databases/afdb_gut/

# Database management
deepfri-scale db download --preset gut-microbiome  # AlphaFold gut proteomes via FoldComp
deepfri-scale db build --structures-dir my_pdbs/   # Build custom Foldseek DB
deepfri-scale db info                               # Show DB versions and sizes

# Resume interrupted run
deepfri-scale annotate -i proteins.fasta -o results/ --resume

# Generate interpretability report
deepfri-scale interpret -i results/predictions.json -o report/ --top-n 10 --saliency
```

**Output directory structure**:
```
results/
├── predictions.tsv              # Tab-separated, one row per protein-GO pair
├── predictions.gaf              # GAF 2.1 format for GO integration
├── predictions.json             # Full results with scores and metadata
├── per_protein/                 # Per-protein detail files (optional)
│   ├── PROT001_saliency.json
│   └── ...
├── summary.html                 # Human-readable summary report
├── run_metadata.json            # Pipeline config, versions, timing
└── chunks/                      # Intermediate chunk files (for resume)
```

#### 6.4 Interface Contracts: CLI

| Interface | Format | Contract |
|-----------|--------|----------|
| Input | FASTA (`.fasta`, `.faa`, `.fa`, `.gz`) | Standard FASTA; headers become protein IDs; sequences must be amino acid single-letter codes |
| Input (optional) | PDB directory or CSV catalogue | Matches original DeepFRI `--pdb_dir` and `--cmap_csv` formats |
| Output TSV | Tab-separated values | Columns: `protein_id`, `go_term`, `go_name`, `score`, `ontology`, `structure_source`, `confidence_tier` |
| Output GAF | GAF 2.1 | Standard GO consortium format; `DB` = "DeepFRI-Scale"; evidence code = "IEA" (Inferred from Electronic Annotation) |
| Output JSON | JSON | Schema documented; includes `Y_hat` matrix, `goterms`, `gonames` (backward-compatible with original DeepFRI output) |
| Config | YAML | `~/.deepfri-scale/config.yaml` with documented keys; CLI args override config file |

---

### 7. Interpretability

#### 7.1 Multi-Level Interpretability Architecture

**Level 1: Prediction Confidence Calibration**
- Report calibrated confidence scores, not raw sigmoid outputs. The original DeepFRI uses a flat threshold of 0.1 (`self.thresh = 0.1 * np.ones(len(self.goterms))`). This is not term-specific.
- Compute per-GO-term precision-recall curves on a validation set. Report predictions with three tiers:
  - **High confidence**: score ≥ term-specific threshold at 50% precision
  - **Medium confidence**: score ≥ term-specific threshold at 30% precision
  - **Low confidence**: score ≥ 0.1 (original threshold)
- Include the structure source tier (Foldseek/ESM-2/sequence-only) as an explicit confidence modifier.

**Level 2: GradCAM Saliency Maps (Per-Residue Attribution)**
- The original DeepFRI already implements GradCAM via `compute_GradCAM()` in `Predictor`. This identifies which residues contribute most to each GO term prediction.
- **Enhancement**: Batch saliency computation. The original computes GradCAM per-protein per-GO-term sequentially. Batch across proteins sharing the same predicted GO term.
- **Output**: For each predicted GO term, provide a per-residue saliency vector. Map hot residues to:
  - Known catalytic sites (cross-reference with UniProt feature annotations)
  - Known domain boundaries (cross-reference with Pfam/InterPro)
  - Conserved positions (if MSA is available)

**Level 3: Biological Context Report**
- For each predicted GO term, generate a context block:
  ```
  Protein: UHGP_001234
  Predicted: GO:0004553 (hydrolase activity, hydrolyzing O-glycosyl compounds)
  Score: 0.82 (High confidence)
  Structure source: Foldseek match (TM-score: 0.85, to UniProt A0A1X7...)
  Key residues: D137 (saliency: 0.95), E221 (saliency: 0.88), H275 (saliency: 0.72)
  Domain context: Residues 120-290 overlap with Pfam PF00232 (Glyco_hydro_1)
  Verification: Check if D137/E221 align with known catalytic dyad in GH1 family
  ```
- This gives biologists a concrete verification path: look at specific residues, check against known domains, verify in literature.

**Level 4: Summary Statistics for Sample-Level Interpretation**
- GO term enrichment analysis across the full 200K protein set.
- Compare predicted functional profile against known gut microbiome functional profiles.
- Flag novel predictions (GO terms predicted with high confidence but absent from existing UHGP annotations).

#### 7.2 Interpretability Limitations (Transparency)

- GradCAM saliency is available only for MF and EC ontologies (original DeepFRI limitation in `predict.py`: `if args.saliency and ont in ['mf', 'ec']`).
- Saliency maps from CNN-only (Tier 3) predictions reflect sequence features only, not structural context.
- ESM-2-predicted contact maps introduce noise; saliency on these proteins should be flagged as "structure-approximate."

---

### 8. Workflow Integration

#### 8.1 Interoperability with Existing Tools

**EggNOG-mapper integration**:
- EggNOG-mapper outputs a TSV with columns including `GOs` (comma-separated GO terms). `deepfri-scale` can:
  1. Accept EggNOG-mapper output as supplementary evidence to merge with DeepFRI predictions.
  2. Output in the same TSV format with compatible column names.
  3. Provide a `merge` command: `deepfri-scale merge --deepfri results/ --eggnog eggnog.emapper.annotations --out merged.tsv`

**HUMAnN integration**:
- HUMAnN uses UniRef clusters and MetaCyc pathways. `deepfri-scale` outputs GO terms, which map to MetaCyc via GO-to-MetaCyc mappings.
- Provide a utility: `deepfri-scale convert --input results/predictions.gaf --to metacyc --mapping go2metacyc.tsv`

**Nextflow/Snakemake integration**:
- Provide a Nextflow module and Snakemake rule template:

```nextflow
process deepfri_annotate {
    container 'ghcr.io/org/deepfri-scale:latest'
    input:
    path fasta
    output:
    path "results/predictions.gaf"
    path "results/predictions.tsv"
    script:
    """
    deepfri-scale annotate -i ${fasta} -o results/ --ontology mf bp cc ec --device auto
    """
}
```

```yaml
# Snakemake rule
rule deepfri_annotate:
    input: "proteins/{sample}.fasta"
    output: "annotations/{sample}_predictions.tsv"
    shell: "deepfri-scale annotate -i {input} -o annotations/{wildcards.sample}_ --ontology mf bp cc ec"
```

**Docker/Singularity**:
```dockerfile
FROM python:3.10-slim
RUN pip install deepfri-scale[gpu,esm]
RUN deepfri-scale setup --preset standard
ENTRYPOINT ["deepfri-scale"]
```
- Singularity image for HPC: `singularity pull docker://ghcr.io/org/deepfri-scale:latest`

#### 8.2 Data Format Interoperability

| External System | Format | Direction | Interface Contract |
|----------------|--------|-----------|-------------------|
| EggNOG-mapper | TSV (`.emapper.annotations`) | Import + Export | Parse columns 6 (GOs), 7 (EC); merge on protein ID |
| InterProScan | TSV, GFF3 | Export | Map DeepFRI GO terms to InterPro entries via GO-to-IPR mapping |
| Prokka/Bakta | GFF3 | Export | Append GO annotations as `Dbxref=GO:XXXXXXX` attributes to CDS features |
| Gene Ontology tools | GAF 2.1 | Export | Full GAF compliance; `Evidence` = IEA; `With/From` = structure source |
| KEGG/MetaCyc | Custom TSV | Export via mapping | GO-to-KEGG and GO-to-MetaCyc mapping tables (from GO consortium) |
| UniProt | ID mapping | Lookup | Cross-reference Foldseek hits to UniProt accessions for domain context |
| MGnify | TSV | Export | Compatible with MGnify functional annotation import format |

#### 8.3 Integration Risks: Workflow

| Risk | Impact | Mitigation |
|------|--------|-----------|
| GAF 2.1 format validation failure (missing required fields) | Downstream GO tools reject output | Validate against GO consortium GAF validator in CI; include all 17 required columns |
| EggNOG-mapper column format changes between versions | Merge command fails | Version-detect EggNOG output; support v2.1.x format explicitly |
| Nextflow container image too large (GPU + ESM + Foldseek) | Slow pull, storage issues | Provide separate containers: `deepfri-scale:cpu-slim` (~500 MB), `deepfri-scale:gpu-full` (~5 GB) |
| Singularity GPU passthrough fails on some HPC schedulers | GPU not available in container | Document SLURM `--gres=gpu:1` and `singularity --nv` requirements; test on common HPC configs |
| FASTA parsing edge cases (special characters, gaps, non-standard amino acids) | Pipeline crash or silent data loss | Use Biopython SeqIO parser; filter sequences with >5% non-standard AAs; log warnings |
| Concurrent writes to shared cache on HPC (multiple jobs) | Cache corruption | Use file-level locking (fcntl) on SQLite cache; alternatively, per-job cache with post-merge |

---

### 9. Modularity and Future Extensions

#### 9.1 Plugin Architecture for Future Features

The `extensions/` module provides a hook system for adding new feature sources to the GCN input:

```python
class FeatureExtension(ABC):
    """Base class for extending DeepFRI input features."""
    @abstractmethod
    def name(self) -> str: ...

    @abstractmethod
    def compute_features(self, protein_id: str, sequence: str) -> Optional[np.ndarray]: ...

    @abstractmethod
    def feature_dimensions(self) -> int: ...

class PPIExtension(FeatureExtension):
    """Future: Add protein-protein interaction features."""
    def name(self) -> str:
        return "ppi"

    def compute_features(self, protein_id, sequence):
        # Query STRING-DB or IntAct for interaction partners
        # Return interaction features as node-level or graph-level features
        pass
```

To integrate PPI features into the GCN, the adjacency matrix can be augmented with inter-protein edges (multi-relational graph) or PPI features can be concatenated to node features before the first GCN layer. This requires model fine-tuning, so the extension system includes a `retrain` mode.

#### 9.2 Extension Points

| Extension | Input | Integration Point | Model Impact |
|-----------|-------|-------------------|-------------|
| PPI features (STRING-DB) | Protein ID → interaction partners | Node feature concatenation | Requires fine-tuning |
| Taxonomic context | Species ID → taxonomic embedding | Graph-level feature | Requires fine-tuning |
| Conservation scores | MSA → per-residue conservation | Node feature concatenation | Requires fine-tuning |
| Custom GO term sets | User-defined GO subset | Output filtering only | No model change |
| Alternative structure predictors | ESMFold, OmegaFold | Structure resolution tier | No model change |

---

### 10. Testing and Validation

#### 10.1 Unit Tests

| Component | Test | Validation Criteria |
|-----------|------|-------------------|
| Contact map loading | Load PDB, NPZ, PDB.gz | Output matches original DeepFRI `_load_cmap()` to <1e-6 |
| ONNX vs TF inference | Same input, both backends | Max absolute difference < 1e-5 for all GO term scores |
| Batch vs single inference | 10 proteins batched vs individually | Max absolute difference < 1e-5 |
| GAF output | Generated GAF file | Passes GO consortium GAF 2.1 validator |
| Foldseek wrapper | Known protein against DB | Returns expected hit with correct TM-score |
| ESM-2 contacts | Known protein with known structure | Contact map precision > 0.3 at L |
| Cache read/write | Store and retrieve contact map | Binary identical after round-trip |

#### 10.2 Integration Tests

- **End-to-end test**: Run full pipeline on 100 UHGP proteins across all three structure tiers. Compare GCN predictions against known Swiss-Prot annotations (F-max metric).
- **Resume test**: Kill pipeline mid-run, restart with `--resume`, verify output completeness and correctness.
- **Cross-platform test**: Run on Linux (Ubuntu 22.04), macOS (ARM64), Windows (WSL2) via CI matrix.

#### 10.3 Validation Against Known Annotations

- **Benchmark set**: Take 1000 UHGP proteins that have EggNOG-mapper annotations. Compare DeepFRI predictions against EggNOG GO assignments.
- **Expected**: Agreement rate > 60% for high-confidence predictions (biologically, methods use different evidence so perfect agreement is not expected).
- **Structure tier validation**: Compare GCN (with Foldseek structure) vs GCN (with ESM-2 contacts) vs CNN (sequence only) on the same proteins. Expect GCN-Foldseek > GCN-ESM2 > CNN in F-max.

#### 10.4 Performance Benchmarks (CI)

- Measure throughput on 100 proteins with CPU backend; fail if < 5 proteins/min.
- Measure memory usage; fail if peak RSS > 16 GB for batch of 32 proteins.
- Measure ONNX conversion accuracy; fail if any output differs from TF by > 1e-4.

---

### 11. Resource Requirements Summary

| Resource | Minimal (Laptop) | Standard (Workstation) | Full (HPC Node) |
|----------|-----------------|----------------------|----------------|
| CPU | 4 cores | 8-16 cores | 32+ cores |
| RAM | 16 GB | 32 GB | 64+ GB |
| GPU | None | 1× RTX 3090 (24 GB) | 1-4× A100 (40-80 GB) |
| Disk | 5 GB (models + cache) | 10 GB | 20 GB |
| Python | 3.9+ | 3.9+ | 3.9+ |
| Structure mode | Sequence-only (CNN) | Tiered (all three) | Tiered (all three) |
| ESM-2 model | 8M (CPU) or skip | 650M (GPU) | 650M or 3B (GPU) |
| Expected throughput (200K) | ~10 prot/min (~14 days) | ~300 prot/min (~11 hours) | ~1000+ prot/min (~3 hours) |

---

### 12. Implementation Sequencing

```
Phase 1: Core Infrastructure (Weeks 1-3)
├── 1.1 Project scaffolding (pyproject.toml, CLI skeleton, CI) [Week 1]
├── 1.2 ONNX model conversion and validation [Week 1-2]
├── 1.3 Batch inference engine (ONNX + TF backends) [Week 2-3]
└── 1.4 Output formatters (TSV, JSON, GAF) [Week 2]

Phase 2: Structure Resolution (Weeks 3-5)
├── 2.1 Foldseek wrapper and database builder [Week 3]
├── 2.2 FoldComp integration and cache system [Week 3-4]
├── 2.3 ESM-2 contact map prediction module [Week 4-5]
└── 2.4 Tiered structure resolution orchestrator [Week 5]

Phase 3: Scale & Robustness (Weeks 5-7)
├── 3.1 Chunked parallel processing with resume [Week 5-6]
├── 3.2 Dynamic batch sizing by sequence length [Week 6]
├── 3.3 Memory profiling and optimization [Week 6-7]
└── 3.4 Full 200K UHGP benchmark run [Week 7]

Phase 4: Interpretability & Integration (Weeks 7-9)
├── 4.1 Batch GradCAM saliency computation [Week 7-8]
├── 4.2 Confidence calibration per GO term [Week 8]
├── 4.3 Biological context report generator [Week 8-9]
├── 4.4 EggNOG-mapper merge utility [Week 9]
└── 4.5 Nextflow/Snakemake templates [Week 9]

Phase 5: Packaging & Release (Weeks 9-10)
├── 5.1 Docker/Singularity images [Week 9]
├── 5.2 PyPI release and `deepfri-scale setup` command [Week 10]
├── 5.3 Documentation and tutorial [Week 10]
└── 5.4 Cross-platform CI validation [Week 10]
```

**Dependencies**: Phase 2 depends on Phase 1 (needs inference engine). Phase 3 depends on Phases 1+2. Phase 4 depends on Phase 1 (inference) but can partially parallel Phase 3. Phase 5 depends on all.

---

### 13. Co-existence Analysis and External Service Interoperability

#### 13.1 Co-existence with Other Annotation Tools

`deepfri-scale` is designed as a complementary annotation tool, not a replacement. Key co-existence considerations:

| Tool | Relationship | Potential Conflict | Resolution |
|------|-------------|-------------------|-----------|
| EggNOG-mapper | Complementary (homology-based vs structure-based) | GO term disagreements | Merge utility with conflict resolution: prefer higher-evidence prediction; report both |
| InterProScan | Complementary (domain-based vs graph-based) | Overlapping GO annotations | Use InterPro domain hits to validate DeepFRI saliency maps |
| Prokka/Bakta | Upstream (gene calling → protein sequences) | None (different pipeline stage) | Accept standard FASTA output from gene callers |
| HUMAnN | Downstream (functional profiling) | Different functional vocabularies (GO vs UniRef/MetaCyc) | Provide GO-to-MetaCyc mapping utility |
| DIAMOND/MMseqs2 | Potentially overlapping (homology search) | Foldseek uses different homology criteria than sequence search | Document: Foldseek finds structural homologs missed by sequence search |

#### 13.2 External Service Dependencies

| Service | Usage | Availability Risk | Offline Fallback |
|---------|-------|-------------------|-----------------|
| AlphaFold DB (EBI) | FoldComp database download | Server downtime; bandwidth limits | Pre-downloaded database; mirror URLs |
| ESM model weights (Meta/HuggingFace) | ESM-2 model download | URL changes; access restrictions | Bundle ESM-2-8M in package; document manual download for larger models |
| Foldseek binaries (GitHub releases) | Structure search | Binary not available for platform | Compile from source; provide conda package |
| GO consortium (geneontology.org) | GAF validation; GO-to-X mappings | API rate limits | Bundle mapping files; update periodically |
| UniProt (uniprot.org) | Cross-reference for interpretability | API rate limits | Batch queries; cache responses; offline mode skips UniProt enrichment |
| STRING-DB (future PPI extension) | Protein interaction data | API limits (10 requests/sec) | Downloadable flat files; local database |

#### 13.3 Missing Interface Contracts (Identified Gaps)

1. **DeepFRI model version tracking**: No formal versioning of the `.hdf5` model weights. If DeepFRI releases updated models, the ONNX conversion must be re-done. **Mitigation**: Hash model weights; store hash in output metadata; alert if model changes.

2. **ESM-2 output format stability**: The `esm` Python package does not guarantee stable API across versions. Contact prediction API may change. **Mitigation**: Pin `fair-esm` version; wrap in adapter with version-specific logic.

3. **Foldseek output format**: Foldseek tabular output columns may change between versions. **Mitigation**: Use `--format-output` to explicitly specify columns; parse by column name, not position.

4. **FoldComp Python API**: FoldComp's Python bindings are relatively new. API may change. **Mitigation**: Pin version; wrap in thin adapter layer.

5. **UHGP protein ID namespace**: UHGP uses its own protein IDs (e.g., `UHGP-50_00001`). These must be preserved through the pipeline and in output files. **Mitigation**: Never modify protein IDs from FASTA headers; use as-is in all output formats.

6. **GO term obsolescence**: GO terms are periodically retired. Predictions may reference obsolete terms. **Mitigation**: Include GO version in output metadata; provide `deepfri-scale update-go` to remap obsolete terms.

#### 13.4 Data Flow Protocol Specification

```
External Input → deepfri-scale → External Output

Input protocols:
  - File: FASTA (RFC-compliant), PDB (PDB format v3.3), mmCIF
  - Network: HTTPS (for database downloads only; no runtime network dependency)

Output protocols:
  - File: TSV (RFC 4180 CSV with tab separator), GAF 2.1, JSON (RFC 8259), GFF3
  - Stdout: Progress bars (tqdm), log messages (Python logging, configurable level)
  - Stderr: Warnings and errors only

Internal protocols:
  - Cache: SQLite 3.x with WAL mode (concurrent read-safe)
  - IPC: Python multiprocessing.Queue (for parallel workers)
  - Temp files: System temp directory; cleaned on normal exit; preserved on crash for debugging
```

---

### 14. Risk Register

| # | Risk | Probability | Impact | Mitigation | Owner |
|---|------|------------|--------|-----------|-------|
| R1 | TF 2.3.1 → ONNX conversion fails for custom layers | Medium | High | Implement custom ONNX op handlers; fallback to TF 2.13 re-implementation | Inference team |
| R2 | ESM-2 contact maps too noisy for GCN | Low | Medium | Validate on benchmark; fall back to CNN if F-max drops > 0.1 | Structure team |
| R3 | 200K UHGP run exceeds memory on target hardware | Medium | High | Dynamic batch sizing; streaming processing; disk-backed intermediate results | Infrastructure |
| R4 | Foldseek/FoldComp binary compatibility across platforms | Medium | Medium | Provide conda packages; Docker as universal fallback | Packaging |
| R5 | GAF output rejected by downstream GO tools | Low | High | Validate in CI against GO consortium tools | Output team |
| R6 | Performance targets not met on CPU-only hardware | Medium | Medium | Optimize CNN-only path; accept longer runtimes; document expectations | Inference team |
| R7 | User confusion about prediction confidence across tiers | High | Medium | Clear tier labeling in output; confidence calibration; documentation | Interpretability |
| R8 | Package size too large for pip install | Low | Low | Lazy model download; minimal core package; optional extras | Packaging |
