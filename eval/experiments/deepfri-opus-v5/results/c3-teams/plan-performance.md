# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

### Executive Summary

This plan transforms DeepFRI from a single-protein analysis tool into a production-grade metagenomics annotation pipeline capable of processing 200K+ proteins from the UHGP catalog. The design addresses six core limitations: structure dependency, storage, inference speed, usability, interpretability, and workflow integration. The architecture is grounded in the actual DeepFRI codebase — its TensorFlow GCN model accepting adjacency matrices (contact maps) and 26-dimensional one-hot sequence encodings, its sequential prediction loops, and its existing GradCAM interpretability machinery.

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 The Core Problem

DeepFRI's GCN model (`DeepFRI.py` lines 70–104) takes two inputs: `input_cmap` (shape `[None, None]` — the adjacency/contact map) and `input_seq` (shape `[None, 26]` — one-hot encoded sequence). For the 200K UHGP proteins, the vast majority will lack experimental structures or pre-computed AlphaFold models. Computing structures de novo for all 200K is prohibitively expensive.

### 1.2 Tiered Prediction Strategy

Implement a three-tier approach that routes each protein to the best available prediction path:

**Tier 1: Structure-available (GCN mode)**
- Proteins with existing PDB or AlphaFold DB structures
- Uses the full GCN pipeline with real contact maps
- Expected coverage: ~15–25% of UHGP proteins (those with AlphaFold models or close PDB homologs)
- Highest accuracy; this is the original DeepFRI operating mode

**Tier 2: Structure-by-homology (GCN mode with transferred contact maps)**
- For proteins without direct structures but with detectable homologs (sequence identity ≥30%) to structurally characterized proteins
- Use MMseqs2 to search the query set against a prebuilt database of proteins with known structures (PDB + AlphaFold DB)
- Transfer the contact map from the closest structural homolog, adjusting for insertions/deletions via pairwise alignment
- Expected coverage: ~40–50% of UHGP proteins
- The `_load_cmap` method in `Predictor.py` (lines 72–97) already handles contact map loading from `.npz` files — the transferred maps slot directly into this interface

**Tier 3: Sequence-only (CNN mode)**
- Proteins with no detectable structural homologs
- Uses DeepFRI's existing CNN pathway (the `else` branch in `predict()` at `Predictor.py` lines 119–131), which takes only the one-hot encoded sequence without a contact map
- The `model_config.json` already distinguishes `gcn` vs `cnn` model paths (`predict.py` lines 26–30)
- Expected coverage: remaining ~25–35%
- Lower accuracy than GCN but still produces GO term predictions with calibrated confidence scores

### 1.3 Contact Map Transfer Pipeline

```
Input FASTA (200K proteins)
    │
    ▼
MMseqs2 search against structure DB (PDB + AlphaFold)
    │
    ├─ Hit with identity ≥ 90%  → Tier 1: use homolog's contact map directly
    ├─ Hit with identity 30-90% → Tier 2: transfer contact map with alignment correction
    └─ No hit above 30%         → Tier 3: sequence-only CNN prediction
```

**Contact map alignment correction algorithm:**
1. Perform pairwise sequence alignment (query vs. template) using BioPython's `Align.PairwiseAligner` (already a dependency)
2. For aligned positions: copy distance values from template distance matrix
3. For insertions in query (no template residue): set distances to neighboring residues to 3.8Å (typical Cα–Cα peptide bond distance) and all others to `INCOMPARABLE_PAIR` (10000.0, per `contact_map_builder.py` line 9)
4. Apply the existing thresholding logic: `A = np.double(D < cmap_thresh)` with `cmap_thresh=10.0` (from `Predictor.py` line 75)
5. Store as `.npz` with `C_alpha` and `seqres` keys matching the expected format

### 1.4 Structure Database Construction

Pre-build a searchable database containing:
- All PDB structures (~200K chains) with pre-computed distance matrices
- AlphaFold DB representative structures (~1M entries from UniProt reference proteomes)
- Index with MMseqs2 for sub-second searches

Storage: ~50GB for distance matrices in compressed `.npz` format (average 300 residues × 300 residues × 4 bytes × 1.2M structures, with sparse compression)

**Performance target:** MMseqs2 search of 200K queries against 1.2M targets completes in <30 minutes on 8 CPU cores.

---

## 2. Strategies for Leveraging Protein Structures for Novel Microbial Targets

### 2.1 AlphaFold DB as Primary Structure Source

The AlphaFold Database covers >200M predicted structures. For UHGP proteins:
1. Download the UHGP-to-UniProt mapping from MGnify
2. Retrieve AlphaFold structures for all mapped UniProt accessions
3. Pre-compute and cache distance matrices in `.npz` format

### 2.2 ESM-based Contact Map Prediction (Lightweight Alternative)

For proteins where MMseqs2 finds no structural homologs, use ESMFold or ESM-2 contact prediction as a faster alternative to full structure prediction:
- ESM-2 (650M parameter model) can predict contact maps directly from sequence in ~0.5 seconds per protein on GPU
- This provides approximate contact maps without the full AlphaFold2 pipeline (which takes ~10 minutes per protein on GPU)
- These predicted contact maps can be thresholded and fed directly into DeepFRI's GCN pathway

**Decision logic for ESM contact prediction:**
- Only invoke for proteins in Tier 3 (no structural homolog) where sequence length < 1000 residues
- For sequences > 1000 residues, fall back to CNN mode (ESM memory usage scales quadratically with length)
- This is an optional enhancement — the baseline pipeline works without it using the CNN fallback

### 2.3 Pre-computed Structure Libraries for Common Microbial Lineages

Build curated structure libraries for common gut microbiome phyla:
- Bacteroidota, Bacillota (Firmicutes), Proteobacteria, Actinobacteriota, Verrucomicrobiota
- Source: AlphaFold DB filtered by taxonomy
- Pre-compute contact maps and cluster at 50% sequence identity to reduce redundancy
- Ship as downloadable database packages (~5–10GB per phylum)

---

## 3. Inference Optimization for Processing 200K+ Proteins

### 3.1 Current Bottleneck Analysis

The existing prediction loop in `Predictor.py` has critical performance issues:

1. **Sequential processing:** `predict_from_PDB_dir` (lines 133–153) and `predict_from_catalogue` (lines 155–174) iterate one protein at a time with `for i, chain in enumerate(self.test_prot_list)`
2. **Per-protein model invocation:** Each call to `self.model([A, S], training=False)` has TensorFlow session overhead
3. **Unbatched inference:** Input shapes `[1, L, L]` and `[1, L, 26]` mean batch size is always 1
4. **Full Y_hat allocation:** `np.zeros((len(self.test_prot_list), len(self.goterms)))` pre-allocates a matrix of size `200K × ~1500 GO terms` = ~2.4GB in float64
5. **In-memory data retention:** `self.data[chain] = [[A, S], seqres]` stores all inputs in memory for potential GradCAM computation

### 3.2 Batched Inference Engine

**Padding and batching strategy:**

Since proteins have variable lengths, the contact map (L×L) and sequence (L×26) must be padded. The training code already handles this with `padded_batch` in `utils.py` line 229, padding to `pad_len`.

Implementation:
1. **Length-sorted batching:** Sort proteins by sequence length, then form batches of proteins with similar lengths to minimize padding waste
2. **Bucket boundaries:** Define length buckets: [0-200], [200-400], [400-600], [600-800], [800-1000], [1000-1200]
3. **Batch sizes per bucket:**
   - [0-200]: batch_size=64 (contact map per protein: 200×200×4 = 160KB; batch memory: ~10MB)
   - [200-400]: batch_size=32 (contact map: 400×400×4 = 640KB; batch: ~20MB)
   - [400-600]: batch_size=16 (contact map: 600×600×4 = 1.4MB; batch: ~23MB)
   - [600-800]: batch_size=8 (contact map: 800×800×4 = 2.5MB; batch: ~20MB)
   - [800-1000]: batch_size=4 (contact map: 1000×1000×4 = 4MB; batch: ~16MB)
   - [1000-1200]: batch_size=2 (contact map: 1200×1200×4 = 5.8MB; batch: ~12MB)
4. **GPU memory budget:** Keep total batch memory under 4GB to fit on a standard GPU alongside the model (~200MB)

**Code change:** Replace the sequential loop with:
```python
# Pseudocode for batched inference
for bucket in length_buckets:
    proteins_in_bucket = sort_by_length(proteins, bucket)
    for batch in chunk(proteins_in_bucket, bucket.batch_size):
        A_batch = pad_and_stack([load_cmap(p) for p in batch], max_len=bucket.pad_len)
        S_batch = pad_and_stack([seq2onehot(p.seq) for p in batch], max_len=bucket.pad_len)
        Y_batch = model([A_batch, S_batch], training=False).numpy()[:, :, 0]
        write_results(batch, Y_batch)  # Stream to disk, don't accumulate
```

### 3.3 Memory-Efficient Streaming Output

Replace the current approach of accumulating all results in `self.Y_hat`, `self.prot2goterms`, and `self.data` dictionaries with streaming output:

1. Write predictions to CSV/JSON incrementally after each batch
2. Only retain `self.data` for proteins that need GradCAM computation (typically a small subset)
3. Use memory-mapped files for intermediate results when processing >50K proteins

**Memory reduction:** From ~50GB (200K proteins × full state retention) to <2GB working memory.

### 3.4 Parallelization Strategy

**Multi-process pipeline with three stages:**

```
Stage 1: Data Loading     Stage 2: Inference      Stage 3: Output
(CPU, N workers)          (GPU or CPU)            (CPU, 1 writer)
    │                         │                        │
    ├─ Load PDB/NPZ ─────┐   │                        │
    ├─ Build contact map ─┤   │                        │
    ├─ One-hot encode ────┘   │                        │
    │                    ▼    │                        │
    │              Padded batch                        │
    │                    │    │                        │
    │                    ▼    │                        │
    │              Model inference ──────────────► Write CSV/JSON
    │                         │                        │
```

- Use Python `multiprocessing.Queue` with 2–4 data loading workers
- Pre-fetch 2 batches ahead to keep GPU saturated
- I/O-bound stages (loading, writing) run on CPU while inference runs on GPU

### 3.5 TensorFlow Optimization

1. **TF SavedModel format:** Convert `.hdf5` models to SavedModel format for faster loading and TF-Serving compatibility
2. **XLA compilation:** Enable `tf.function` with `jit_compile=True` for the inference path — expected 2–3× speedup on GPU
3. **Mixed precision:** Use `tf.keras.mixed_precision.set_global_policy('mixed_float16')` for ~1.5× speedup on GPUs with Tensor Cores (RTX 3000+, A100, V100)
4. **TFLite conversion (CPU path):** For laptop/CPU inference, convert models to TFLite format with INT8 quantization — expected 3–5× speedup over standard TF CPU inference with minimal accuracy loss (<0.5% AUPR)
5. **ONNX Runtime alternative:** Convert to ONNX for broader hardware support and optimized CPU inference

### 3.6 Performance Targets

| Configuration | Hardware | Throughput | Time for 200K proteins |
|---|---|---|---|
| Minimal (laptop) | 4-core CPU, 16GB RAM | ~5 proteins/sec (CNN), ~2/sec (GCN) | ~14–28 hours |
| Standard (workstation) | 8-core CPU, 32GB RAM, RTX 3080 | ~50 proteins/sec (CNN), ~20/sec (GCN) | ~1.5–3 hours |
| Full (HPC node) | 32-core CPU, 128GB RAM, A100 GPU | ~200 proteins/sec (CNN), ~80/sec (GCN) | ~20–45 minutes |
| Cluster (multi-node) | 4× above nodes | ~800/sec (CNN), ~320/sec (GCN) | ~5–12 minutes |

**Bottleneck analysis:**
- **CPU-only (minimal):** The bottleneck is TensorFlow inference on CPU, particularly the matrix multiplications in GConv layers. For a 500-residue protein, the contact map is 500×500 and the GConv operations involve batch matrix products. TFLite quantization is essential here.
- **GPU (standard/full):** The bottleneck shifts to data loading and contact map construction. The pre-fetch pipeline (Section 3.4) addresses this. GPU utilization should be >80% with proper batching.
- **Scalability ceiling:** At ~200K proteins, the MMseqs2 search (Section 1.3) is the gating step before inference begins. With 8 cores, this takes ~30 minutes. The total pipeline time is dominated by whichever is slower: structure lookup or inference.
- **Peak load:** If all 200K proteins fall into Tier 2 (requiring contact map transfer), the alignment and transfer step adds ~0.05 seconds per protein = ~2.8 hours on a single core. Parallelize across 8 cores = ~21 minutes.

### 3.7 Capacity Planning and Resource Utilization

**Disk I/O throughput requirements:**
- Loading 200K `.npz` files (average 150KB each) = ~30GB total reads
- On SSD (500MB/s read): ~60 seconds for sequential reads
- On HDD (100MB/s read): ~5 minutes — acceptable since inference is slower

**Memory utilization profile:**
- Base: TensorFlow + model weights = ~1.5GB
- Per-batch working memory: 50–200MB depending on bucket
- MMseqs2 index in memory: ~2GB
- Contact map cache (if enabled): up to 10GB for frequently accessed templates
- **Total recommended:** 8GB minimum, 16GB comfortable, 32GB+ for full caching

**GPU memory utilization:**
- Model: ~200MB
- Batch data (largest bucket, batch_size=2, pad_len=1200): 2 × (1200×1200 + 1200×26) × 4 bytes = ~11.5MB
- TF overhead: ~500MB
- **Total GPU memory:** ~1GB active use — any GPU with ≥4GB VRAM is sufficient
- This means the GPU is memory-underutilized but compute-bound on the GConv operations

---

## 4. CLI and Packaging Design

### 4.1 Package Name and Structure

```
deepfri-scale/
├── pyproject.toml          # Modern Python packaging (PEP 621)
├── src/
│   └── deepfri_scale/
│       ├── __init__.py
│       ├── cli.py           # Click-based CLI entry point
│       ├── config.py        # Configuration management
│       ├── predict.py       # Main prediction orchestrator
│       ├── batch.py         # Batched inference engine
│       ├── contact_maps/
│       │   ├── loader.py    # Load from PDB, NPZ, AlphaFold
│       │   ├── transfer.py  # Contact map transfer by homology
│       │   └── cache.py     # Disk-based contact map cache
│       ├── search/
│       │   ├── mmseqs.py    # MMseqs2 wrapper
│       │   └── database.py  # Structure database management
│       ├── models/
│       │   ├── loader.py    # Model loading (HDF5, SavedModel, TFLite, ONNX)
│       │   ├── layers.py    # Custom layers (from original DeepFRI)
│       │   └── optimize.py  # Model conversion utilities
│       ├── interpret/
│       │   ├── gradcam.py   # GradCAM computation
│       │   ├── residue.py   # Residue-level annotation
│       │   └── report.py    # Human-readable reports
│       ├── output/
│       │   ├── writers.py   # CSV, JSON, TSV, GFF3 writers
│       │   └── formats.py   # Output format definitions
│       └── integration/
│           ├── nextflow.py  # Nextflow process definitions
│           └── snakemake.py # Snakemake rule definitions
├── tests/
├── models/                  # Downloaded pre-trained models
└── databases/               # Downloaded structure databases
```

### 4.2 CLI Design

```bash
# Installation (one command)
pip install deepfri-scale

# First-time setup: download models and databases
deepfri setup --models all --database alphafold-gut
# Downloads: ~2GB models, ~10GB structure database
# Shows progress bar, estimated time, disk space check

# Basic usage (biologist-friendly)
deepfri predict -i proteins.fasta -o results/ --ontology mf bp cc ec

# With pre-computed structures
deepfri predict -i proteins.fasta -o results/ --structures structures_dir/ --ontology mf

# Control tier behavior
deepfri predict -i proteins.fasta -o results/ \
    --ontology mf \
    --min-identity 0.3 \          # Minimum identity for contact map transfer
    --sequence-fallback \          # Use CNN for proteins without structures (default: on)
    --no-esm-contacts             # Disable ESM contact prediction (for speed)

# Resource control
deepfri predict -i proteins.fasta -o results/ \
    --ontology mf \
    --cpus 8 \                    # Number of data loading workers
    --gpu 0 \                     # GPU device ID (omit for CPU-only)
    --batch-size auto \           # Auto-select based on available memory
    --memory-limit 8G             # Cap memory usage

# Interpretability
deepfri predict -i proteins.fasta -o results/ \
    --ontology mf \
    --saliency \                  # Compute GradCAM saliency maps
    --saliency-top 5 \            # Only for top 5 GO terms per protein
    --report html                 # Generate HTML interpretability report

# Database management
deepfri database download alphafold-gut    # UHGP-relevant structures
deepfri database download alphafold-human  # Human proteome structures
deepfri database build --pdb-dir custom_pdbs/ --name my-structures
deepfri database list
deepfri database info alphafold-gut

# Resumable processing
deepfri predict -i proteins.fasta -o results/ --ontology mf --resume
# Detects already-processed proteins in results/ and skips them
```

### 4.3 Configuration Hierarchy

```
1. CLI flags (highest priority)
2. Project config file (deepfri.yaml in working directory)
3. User config file (~/.config/deepfri/config.yaml)
4. Built-in defaults (lowest priority)
```

Example `deepfri.yaml`:
```yaml
ontology: [mf, bp, cc]
min_identity: 0.3
sequence_fallback: true
cpus: 4
output_format: [csv, gff3]
saliency: false
database: alphafold-gut
```

### 4.4 Packaging Requirements

- **Python version:** ≥3.9 (drop Python 3.7 requirement from original)
- **Core dependencies:** tensorflow≥2.10 (or tensorflow-cpu for minimal installs), numpy, biopython, click, pyyaml, tqdm
- **Optional dependencies:**
  - `deepfri-scale[gpu]`: tensorflow with GPU support
  - `deepfri-scale[esm]`: ESM-2 for contact prediction
  - `deepfri-scale[full]`: all optional dependencies
- **External tool:** MMseqs2 (detected at runtime, with instructions if missing)
- **Model/database downloads:** Lazy — downloaded on first use or via `deepfri setup`, not bundled in the pip package

### 4.5 Error Handling and User Experience

- **Progress bars:** `tqdm` for all long-running operations (search, inference, contact map transfer)
- **Logging levels:** `--quiet` (errors only), default (progress + summary), `--verbose` (per-protein details), `--debug` (full trace)
- **Validation:** Check input FASTA for format issues before starting pipeline; report problematic sequences (too short, non-standard amino acids) with warnings rather than failures
- **Graceful degradation:** If GPU is requested but unavailable, fall back to CPU with a warning. If MMseqs2 is missing, skip Tier 1/2 and use CNN-only mode with a warning.
- **Resume capability:** Track processed protein IDs in a checkpoint file. On restart with `--resume`, skip already-processed proteins. Critical for multi-day laptop runs.

---

## 5. Interpretability: Making GCN Predictions Biologically Meaningful

### 5.1 Existing GradCAM Infrastructure

DeepFRI already includes GradCAM (`Predictor.py` lines 15–46) that computes per-residue saliency maps for each predicted GO term. The `GradCAM` class creates a gradient model from `model.inputs` to `[model.get_layer(layer_name).output, model.output]`, then uses `tf.GradientTape` to compute class-specific activation maps.

**Current limitations:**
- GradCAM is computed for ALL predicted GO terms for ALL proteins (`compute_GradCAM`, lines 223–241), which is O(proteins × GO_terms) — prohibitive at scale
- Output is raw per-residue heatmaps in JSON — not actionable for biologists
- No mapping to known functional domains or motifs

### 5.2 Scalable Interpretability Pipeline

**Selective GradCAM computation:**
1. Only compute saliency for high-confidence predictions (score > 0.5, configurable)
2. Limit to top-K GO terms per protein (default K=5)
3. Batch GradCAM computation by GO term (the existing `goidx2chains` grouping in lines 228–231) to reuse gradient computations

**Estimated cost:** For 200K proteins with average 3 high-confidence GO terms and top-5 cap: ~600K GradCAM computations. At ~10ms each on GPU: ~100 minutes. On CPU: ~17 hours — only feasible on GPU or for subsets.

### 5.3 Residue-Level Functional Annotation

Transform raw saliency maps into biologically meaningful annotations:

1. **Peak detection:** Identify contiguous regions of high saliency (>2 standard deviations above mean) as "functional residue clusters"
2. **Domain mapping:** Cross-reference saliency peaks with InterPro/Pfam domain annotations:
   - Run InterProScan on the protein sequence (or use pre-computed annotations if available)
   - Report which domains overlap with high-saliency regions
   - Example output: "Prediction: GO:0005509 (calcium ion binding), Score: 0.99. Key residues: 45-52, 78-85 (overlapping with EF-hand domain PF00036)"
3. **Conserved residue highlighting:** Cross-reference with multiple sequence alignment of homologs to identify which high-saliency residues are conserved
4. **Known active site matching:** For EC number predictions, compare high-saliency residues against M-CSA (Mechanism and Catalytic Site Atlas) entries

### 5.4 Confidence Calibration

The current threshold is a flat `0.1` for all GO terms (`Predictor.py` line 70: `self.thresh = 0.1*np.ones(len(self.goterms))`). This produces many low-confidence predictions.

Implement:
1. **Per-term calibration:** Learn per-GO-term thresholds from validation data using F-max optimization
2. **Confidence categorization:** Label predictions as High (>0.8), Medium (0.5-0.8), Low (0.1-0.5) with clear guidance on reliability
3. **Tier-aware confidence:** Adjust confidence based on prediction tier:
   - Tier 1 (real structure): report as-is
   - Tier 2 (transferred contact map): multiply by alignment identity (e.g., 0.95 score × 0.7 identity = effective 0.665)
   - Tier 3 (sequence-only): flag as "sequence-based prediction" with lower expected precision

### 5.5 Interpretability Report Format

Generate a per-protein HTML report (optional) with:
- Predicted GO terms with confidence bars
- Saliency map visualization (sequence heatmap, similar to existing `viz_gradCAM.py`)
- Domain architecture diagram with saliency overlay
- Prediction tier indicator
- Links to relevant UniProt, InterPro, and GO database entries

For batch results, generate a summary TSV with columns:
```
protein_id | go_term | go_name | score | confidence_level | tier |
key_residues | overlapping_domains | saliency_summary
```

---

## 6. Integration with Existing Bioinformatics Workflows

### 6.1 Output Format Compatibility

Support standard bioinformatics output formats:

1. **GFF3:** Standard genome/proteome annotation format. Map GO predictions to GFF3 features:
   ```
   protein_001  DeepFRI  protein_match  1  350  0.95  .  .  ID=match001;Name=GO:0005509;Ontology_term=GO:0005509;score=0.95
   ```
2. **GAF (GO Annotation Format):** Standard GO annotation exchange format, directly loadable by GO enrichment tools (topGO, clusterProfiler, GOATOOLS)
3. **TSV:** Tab-separated with headers for easy parsing by downstream tools
4. **JSON:** Structured output preserving all metadata (same as current, but streaming)

### 6.2 Nextflow Integration

Provide a Nextflow module for drop-in pipeline integration:

```nextflow
process deepfri_annotate {
    container 'ghcr.io/deepfri-scale:latest'
    cpus params.deepfri_cpus
    memory params.deepfri_memory
    accelerator params.deepfri_gpu ? 1 : 0

    input:
    path fasta
    path structure_db

    output:
    path "*.gff3", emit: annotations
    path "*.tsv", emit: predictions
    path "*_saliency.json", emit: saliency, optional: true

    script:
    """
    deepfri predict -i ${fasta} -o . \
        --ontology mf bp cc ec \
        --database ${structure_db} \
        --cpus ${task.cpus} \
        ${params.deepfri_gpu ? '--gpu 0' : ''} \
        --output-format gff3 tsv
    """
}
```

### 6.3 Snakemake Integration

```python
rule deepfri_predict:
    input:
        fasta="results/proteins.fasta",
        db="databases/alphafold-gut"
    output:
        gff="results/deepfri_annotations.gff3",
        tsv="results/deepfri_predictions.tsv"
    threads: 8
    resources:
        mem_mb=16000,
        gpu=1
    shell:
        "deepfri predict -i {input.fasta} -o results/ "
        "--database {input.db} --cpus {threads} --output-format gff3 tsv"
```

### 6.4 Compatibility with Common Annotation Pipelines

**EggNOG-mapper integration:**
- Accept EggNOG-mapper `.annotations` files to extract protein sequences and complement with DeepFRI GO predictions
- Merge DeepFRI predictions with EggNOG orthology-based annotations, flagging agreements and novel predictions
- CLI: `deepfri merge --deepfri results.tsv --eggnog eggnog_annotations.tsv -o merged.tsv`

**InterProScan integration:**
- Use InterProScan domain annotations to enrich interpretability (Section 5.3)
- Accept InterProScan `.tsv` output as optional input: `--interpro interproscan_results.tsv`

**ProDigal/Prokka integration:**
- Accept protein FASTA files produced by Prodigal (gene prediction) or Prokka (genome annotation)
- Preserve Prodigal/Prokka protein IDs in output for seamless joining

### 6.5 Docker/Singularity Container

```dockerfile
FROM tensorflow/tensorflow:2.13.0-gpu
RUN apt-get update && apt-get install -y mmseqs2
RUN pip install deepfri-scale[gpu]
RUN deepfri setup --models all --database none  # Models only, databases mounted at runtime
ENTRYPOINT ["deepfri"]
```

Provide both Docker and Singularity (Apptainer) images for HPC environments where Docker is not available.

---

## 7. Modularity: Supporting Future Extension to PPI Features

### 7.1 Plugin Architecture

Design the contact map input as an abstract interface that can be extended:

```python
class ContactMapProvider(ABC):
    """Abstract base class for contact map providers."""

    @abstractmethod
    def get_contact_map(self, protein_id: str, sequence: str) -> Optional[np.ndarray]:
        """Return adjacency matrix or None if unavailable."""
        pass

    @abstractmethod
    def get_metadata(self) -> dict:
        """Return provider metadata (name, version, tier)."""
        pass

class PDBContactMapProvider(ContactMapProvider):
    """Load contact maps from PDB/NPZ files."""
    ...

class HomologyContactMapProvider(ContactMapProvider):
    """Transfer contact maps from homologous structures."""
    ...

class PPIContactMapProvider(ContactMapProvider):
    """Future: Generate contact maps from PPI network context."""
    ...
```

### 7.2 Feature Augmentation Layer

The DeepFRI model's `input_seq` accepts `[None, 26]` (26 amino acid one-hot channels). To support additional features (PPI embeddings, conservation scores, etc.) without retraining:

1. **Concatenation approach:** Add a pre-processing step that concatenates extra features to the 26-dim one-hot encoding, then projects back to 26 dimensions via a learned linear layer
2. **Separate embedding approach:** Add a parallel input branch for PPI features that merges at the GConv layer level (similar to how the LSTM language model embeddings are added in `DeepFRI.py` lines 76–78)
3. **Post-hoc integration:** Combine DeepFRI predictions with PPI-based predictions in a meta-learner (logistic regression or gradient boosting over combined features)

### 7.3 Extension Points

The architecture supports future additions:
- **New structure prediction backends:** Plug in ESMFold, OmegaFold, or future structure predictors as new `ContactMapProvider` implementations
- **New output formats:** Add writers by implementing a simple `OutputWriter` interface
- **New search backends:** Replace MMseqs2 with Diamond, BLAST, or Foldseek as the homology search engine
- **New model architectures:** The prediction engine is decoupled from the model — swap in newer GNN architectures (e.g., equivariant GNNs, graph transformers) without changing the pipeline

---

## 8. Testing and Validation Approach

### 8.1 Unit Tests

| Component | Test | Target |
|---|---|---|
| `contact_maps/loader.py` | Load PDB, NPZ, gzipped PDB | 100% format coverage |
| `contact_maps/transfer.py` | Transfer with insertions, deletions, mismatches | Edge cases: 0% identity, 100% identity, single residue insertions |
| `batch.py` | Batch construction with variable lengths | Verify padding correctness, batch sizes per bucket |
| `search/mmseqs.py` | MMseqs2 wrapper | Mock-based + integration with small DB |
| `models/loader.py` | Load HDF5, SavedModel, TFLite, ONNX | All format conversions preserve predictions within tolerance |
| `output/writers.py` | CSV, TSV, GFF3, GAF format correctness | Validate against format specifications |
| `interpret/gradcam.py` | Saliency computation | Compare against original DeepFRI output on test proteins |

### 8.2 Integration Tests

1. **End-to-end small set:** Run full pipeline on 100 proteins from UHGP with known annotations. Verify:
   - All proteins receive predictions
   - Tier assignment is correct (check against known structure availability)
   - Output formats are parseable by downstream tools
   - Resume correctly skips completed proteins

2. **Accuracy regression:** Compare predictions against original DeepFRI on a set of 500 proteins with PDB structures:
   - GCN predictions must match within floating-point tolerance (≤0.001 absolute difference)
   - CNN predictions must match exactly
   - GradCAM saliency maps must match within tolerance

3. **Scale test:** Process 10K proteins and verify:
   - Linear scaling of throughput
   - Memory usage stays within bounds
   - No file descriptor leaks
   - Checkpoint/resume works after simulated interruption

### 8.3 Validation Against Known Annotations

**Benchmark dataset:** Use CAFA (Critical Assessment of Functional Annotation) benchmark proteins:
1. Compute Fmax, Smin, and AUPR on CAFA3/CAFA4 targets
2. Compare Tier 1 vs Tier 2 vs Tier 3 accuracy
3. Establish expected accuracy ranges:
   - Tier 1 (real structure): Fmax ~0.55-0.65 for MF (from original DeepFRI paper)
   - Tier 2 (transferred contact map): Fmax ~0.45-0.60 depending on identity cutoff
   - Tier 3 (sequence-only CNN): Fmax ~0.40-0.50

**UHGP-specific validation:**
1. Compare DeepFRI predictions against existing UHGP functional annotations (from EggNOG/InterPro)
2. Measure agreement rate and identify novel predictions
3. Spot-check novel predictions manually for biological plausibility

### 8.4 Performance Benchmarks

Run on each hardware tier with 1K, 10K, 100K, 200K proteins:
- Measure wall-clock time, peak memory, GPU utilization, disk I/O
- Identify the scaling curve: is it linear, sub-linear, or super-linear?
- Expected: near-linear scaling for inference; sub-linear for MMseqs2 search (benefits from larger query sets)

**Missing benchmarks to establish:**
1. Contact map transfer accuracy vs. sequence identity: Run on protein pairs with known structures at 30%, 50%, 70%, 90% identity and measure contact map F1 score
2. TFLite quantization accuracy loss: Benchmark INT8 quantized model against float32 on 1K proteins
3. ESM contact prediction quality: Compare ESM-predicted contacts against AlphaFold/PDB contacts on 1K proteins to validate the Tier 2.5 approach

---

## 9. Resource Requirements and Performance Targets

### 9.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|---|---|
| CPU | 4 cores (any modern x86_64 or ARM64) |
| RAM | 8GB minimum, 16GB recommended |
| Disk | 15GB (models: 2GB, structure DB: 10GB, working space: 3GB) |
| GPU | Not required |
| OS | Linux, macOS, Windows (via WSL2) |
| Network | Required for initial setup only |

**Performance on minimal hardware:**
- MMseqs2 search (200K queries): ~2 hours on 4 cores
- Contact map transfer: ~4 hours (single-threaded, ~0.07 sec/protein)
- CNN inference (Tier 3, TFLite): ~11 hours at 5 proteins/sec
- GCN inference (Tier 1+2, TFLite): ~28 hours at 2 proteins/sec
- **Total estimated time (200K proteins):** 24–48 hours
- **Recommendation:** Run overnight with `--resume` for safety. Limit to CNN-only (`--no-structures`) for ~14 hours total.

**Bottleneck on minimal hardware:** GCN inference on CPU is the clear bottleneck. The GConv layers perform dense matrix multiplications on L×L adjacency matrices. For 500-residue proteins, each GConv layer does a 500×500 × 500×D matrix multiply — expensive without GPU. TFLite INT8 quantization reduces this by ~4× but it's still the limiting factor.

### 9.2 Standard Configuration (Bioinformatician's Workstation)

| Resource | Requirement |
|---|---|
| CPU | 8+ cores |
| RAM | 32GB |
| Disk | 50GB (includes larger structure DB cache) |
| GPU | NVIDIA GPU with ≥8GB VRAM (RTX 3070+) |

**Performance on standard hardware:**
- MMseqs2 search: ~30 minutes
- Contact map transfer: ~30 minutes (8 parallel workers)
- Inference (mixed GCN+CNN): ~2–3 hours at 20–50 proteins/sec
- GradCAM (optional, top-5 terms): ~2 hours
- **Total estimated time (200K proteins):** 3–6 hours

### 9.3 Full Configuration (HPC Node)

| Resource | Requirement |
|---|---|
| CPU | 32+ cores |
| RAM | 128GB+ |
| Disk | 100GB+ SSD |
| GPU | NVIDIA A100 (40GB+) or equivalent |

**Performance on full hardware:**
- MMseqs2 search: ~10 minutes
- Contact map transfer: ~10 minutes (32 parallel workers)
- Inference: ~30–45 minutes at 80–200 proteins/sec
- GradCAM: ~45 minutes
- **Total estimated time (200K proteins):** 45 minutes – 2 hours

### 9.4 Multi-Node / Cluster Configuration

For datasets larger than UHGP (e.g., full UniRef50, 50M+ sequences):
- Split input FASTA into chunks (e.g., 50K proteins per chunk)
- Submit each chunk as an independent job via SLURM/PBS
- Merge outputs with `deepfri merge --input-dir chunks_output/ -o final_results/`
- Linear scaling: 4 nodes = 4× throughput

### 9.5 Scalability Ceiling Analysis

| Component | Ceiling | Mitigation |
|---|---|---|
| MMseqs2 search | ~10M queries/hour on 32 cores; index must fit in RAM | Shard database for >100M targets |
| Contact map storage | 200K × 150KB average = 30GB | Compress with zlib; use on-the-fly computation for Tier 2 instead of caching |
| TensorFlow model loading | ~5 seconds per model (4 ontologies × 2 modes = up to 8 models) | Load all models once at startup; keep in memory |
| GradCAM memory | Requires storing model intermediate activations; for 1200-residue protein: ~100MB per computation | Process saliency in separate pass; limit concurrent GradCAM computations |
| Python GIL | Limits CPU parallelism for data loading | Use `multiprocessing` (not `threading`); consider C extensions for contact map transfer |
| Single-GPU throughput | ~200 proteins/sec ceiling due to batch size limits on large proteins | Multi-GPU with `tf.distribute.MirroredStrategy` or simply partition input across GPU jobs |
| Output file size | 200K proteins × ~1500 GO terms × 3 ontologies = potential for very large result files | Stream output; split by ontology; use compressed formats; only write predictions above threshold |

### 9.6 Degradation Scenarios

**Under expected load (200K proteins):**
- All components perform within targets above
- Memory usage stays under limits with streaming output

**Under peak load (1M+ proteins on minimal hardware):**
- MMseqs2 index may exceed available RAM → fall back to disk-based search (10× slower)
- Contact map cache fills disk → implement LRU eviction policy
- Checkpoint file becomes large → use SQLite instead of flat file for resume tracking
- Output files exceed filesystem limits → auto-split at 500K lines per file

**Failure modes:**
- GPU out-of-memory → automatic batch size reduction (halve and retry, down to batch_size=1)
- Corrupted PDB file → skip with warning, continue processing (already partially handled by `try/except` in original code)
- Network timeout during database download → retry with exponential backoff
- Disk full → check available space before starting; fail early with actionable message

---

## 10. Implementation Sequencing

### Phase 1: Core Pipeline (Weeks 1–3)
**Dependencies: None**
1. Refactor `Predictor.py` into modular components (loader, batch engine, writer)
2. Implement length-sorted batched inference with streaming output
3. Implement CNN-only fast path for sequence-only prediction
4. Create CLI with `click` and basic `predict` command
5. Set up `pyproject.toml` packaging with pip installability
6. Unit tests for all new components

**Deliverable:** `deepfri predict -i proteins.fasta -o results/ --ontology mf` works end-to-end with CNN mode at 5× throughput improvement over original.

### Phase 2: Structure Integration (Weeks 3–5)
**Dependencies: Phase 1**
1. Build MMseqs2 search wrapper and structure database management
2. Implement contact map transfer pipeline with alignment correction
3. Implement tiered routing (Tier 1/2/3 classification)
4. Add `deepfri setup` and `deepfri database` commands
5. Integration tests with real UHGP proteins

**Deliverable:** Full three-tier pipeline processing UHGP proteins with automatic structure lookup.

### Phase 3: Performance Optimization (Weeks 5–7)
**Dependencies: Phase 2**
1. TFLite/ONNX model conversion for CPU optimization
2. XLA compilation and mixed precision for GPU
3. Multi-process data loading pipeline
4. Resume/checkpoint capability
5. Performance benchmarking on all hardware tiers

**Deliverable:** Meets all throughput targets from Section 9.

### Phase 4: Interpretability and Integration (Weeks 7–9)
**Dependencies: Phase 2 (interpretability), Phase 1 (integration)**
1. Selective batched GradCAM computation
2. Domain overlay with InterPro annotations
3. Confidence calibration with per-term thresholds
4. GFF3, GAF output formats
5. Nextflow and Snakemake modules
6. Docker/Singularity containers

**Deliverable:** Full-featured pipeline with interpretable outputs and workflow integration.

### Phase 5: Validation and Release (Weeks 9–10)
**Dependencies: All phases**
1. CAFA benchmark validation
2. UHGP full-scale (200K) validation run
3. Comparison with EggNOG-mapper annotations
4. Documentation (CLI help, tutorial, API docs)
5. PyPI release

**Deliverable:** Production-ready v1.0 release.

---

## Appendix A: Key Code Modifications Summary

| Original File | Issue | Change |
|---|---|---|
| `Predictor.py` lines 99–131 | Sequential single-protein inference | Replace with batched inference engine |
| `Predictor.py` line 70 | Flat 0.1 threshold for all GO terms | Per-term calibrated thresholds |
| `Predictor.py` lines 138–174 | All results accumulated in memory | Stream to disk after each batch |
| `Predictor.py` lines 223–241 | GradCAM for all proteins × all terms | Selective: top-K terms, high-confidence only |
| `DeepFRI.py` lines 70–104 | Model built with raw Keras API | Wrap in `tf.function` with XLA for inference |
| `utils.py` line 123–138 | `seq2onehot` called per-protein | Vectorize for batch encoding |
| `setup.py` | Pinned old dependency versions | Modern `pyproject.toml` with flexible ranges |
| `predict.py` | Script-based CLI with argparse | Click-based CLI with subcommands |

## Appendix B: Risk Assessment

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Contact map transfer produces inaccurate maps at low identity | Medium | Medium (reduced accuracy for Tier 2) | Validate on benchmark set; set conservative identity threshold (40% instead of 30%) |
| TFLite quantization causes unacceptable accuracy loss | Low | High (defeats purpose of CPU optimization) | Benchmark early in Phase 3; fall back to float16 if needed |
| MMseqs2 not available on target systems | Medium | Medium (blocks Tier 1/2) | Provide static binary in pip package; fall back to DIAMOND; CNN-only mode always works |
| TensorFlow version conflicts with user environment | High | High (blocks installation) | Support ONNX Runtime as alternative; provide Docker container as escape hatch |
| GPU memory exceeded on large proteins (>1000 residues) | Medium | Low (automatic fallback) | Dynamic batch size reduction; route large proteins to CPU |
