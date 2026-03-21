# Merged Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

---

## 1. Executive Summary

This plan transforms DeepFRI — a GCN-based protein function predictor — from single-protein analysis into a production-grade metagenomics annotation pipeline capable of processing 200K+ proteins from the UHGP catalog. The design addresses six core limitations of the current codebase: structure dependency, storage inefficiency, sequential inference, poor usability, limited interpretability, and lack of workflow integration. The architecture is modular, security-conscious, and designed for both laptop (no GPU) and HPC (multi-GPU) deployment targets.

The core strategy is: (1) avoid de novo structure prediction entirely by using a three-tier structure resolution pipeline (direct lookup → homology transfer → sequence-only CNN fallback); (2) rewrite the inference pipeline for batched processing with memory-efficient streaming; (3) wrap everything in a pip-installable CLI with sensible defaults for biologists; (4) add layered interpretability with biological context; and (5) ensure security and provenance for clinical/sensitive data contexts.

**Rationale**: DeepFRI's GCN architecture is already well-suited for function prediction, but its engineering limitations (no batching, serial inference, manual PDB handling) prevent use at metagenomics scale. This plan preserves the model's strengths while removing engineering bottlenecks. [Source: critical-review]

---

## 2. Codebase Analysis and Key Findings

### 2.1 Current Architecture

From examining the source code, the critical observations are:

**Model architecture** (`deepfrier/DeepFRI.py`):
- Two input branches: `input_cmap` (adjacency matrix, shape `[None, None]`) and `input_seq` (one-hot encoded sequence, shape `[None, 26]`)
- Optional LSTM language model embeddings concatenated with amino acid embeddings
- Graph convolution layers (6 variants: `GraphConv`, `MultiGraphConv`, `SAGEConv`, `ChebConv`, `GAT`, `NoGraphConv`) operating on contact map + features
- `SumPooling` → Dense → `FuncPredictor` (2-class softmax per GO term)
- Separate CNN model (`DeepCNN.py`) for sequence-only prediction using 1D convolutions [Source: maintainability]

**Prediction pipeline** (`deepfrier/Predictor.py`):
- Proteins processed **one at a time** in a Python for-loop (lines 142-153, 163-174, 184-196)
- Each prediction calls `self.model([A, S], training=False)` individually — no batching
- Contact maps loaded from PDB files via BioPython's `PDBParser`, computing full pairwise C-alpha distances with nested Python loops (`utils.py:load_predicted_PDB`, lines 22-26) — O(n²) in pure Python
- All results accumulated in memory (`self.Y_hat`, `self.data`, `self.prot2goterms`)
- GradCAM saliency computed per-protein, per-GO-term — also unbatched [Source: maintainability]

**Data formats**:
- Contact maps stored as `.npz` files (C_alpha distance matrix + sequence) or parsed from `.pdb`/`.pdb.gz` files
- One-hot encoding: 26-character amino acid alphabet (`seq2onehot`)
- Adjacency matrix created by thresholding distance matrix at 10Å (`cmap_thresh=10.0` in `Predictor.py` line 75)

**Dependencies** (`setup.py`):
- `tensorflow-gpu==2.3.1` (pinned, obsolete)
- `numpy==1.18.5`, `networkx==2.4`, `scikit-learn==0.23.1`, `biopython==1.76` (all pinned, outdated)
- No CLI entry points; prediction via `python predict.py`

### 2.2 Bottleneck Analysis

| Bottleneck | Location | Impact at 200K scale |
|---|---|---|
| Sequential prediction loop | `Predictor.py:142-153` | 200K individual TF session calls |
| PDB parsing with nested Python loops | `utils.py:22-26` | O(n²) per protein in pure Python |
| Full adjacency matrix in memory | `Predictor.py:_load_cmap` | 1200×1200 float64 = ~11.5 MB per protein |
| All results held in memory | `Predictor.Y_hat` | 200K × ~1500 GO terms × float64 = ~2.4 GB |
| GradCAM per-protein per-term | `Predictor.py:228-241` | Potentially millions of gradient computations |
| Pinned TF 2.3 GPU requirement | `setup.py` | Prevents CPU-only / modern GPU usage |
| Flat 0.1 threshold for all GO terms | `Predictor.py` line 70 | Many low-confidence predictions; no per-term calibration |

---

## 3. Architecture for Handling Proteins Without Known 3D Structures

### 3.1 The Structure Gap Problem

The GCN model requires a contact map (adjacency matrix from 3D structure). For 200K metagenomic proteins, most will lack experimental structures. Computing AlphaFold2/ESMFold structures for all 200K is prohibitively expensive (~2-5 min per protein on GPU = ~280-700 GPU-hours).

**Rationale**: The key insight is that DeepFRI needs *contact maps*, not full 3D structures. Contact maps can be obtained much more cheaply than structures — via database lookup or homology transfer. This avoids the de novo structure prediction bottleneck entirely. [Source: critical-review]

### 3.2 Three-Tier Structure Resolution Strategy

**Tier 1 — Direct structure lookup (expected: ~15-30% of UHGP)**
- Search query sequences against the AlphaFold Protein Structure Database (AFDB, ~215M entries), ESM Metagenomic Atlas (~600M structures), and PDB using MMseqs2 with high identity threshold (≥90% sequence identity, ≥80% coverage)
- For hits: retrieve the pre-computed structure, compute contact map using the 10.0 Å threshold (matching codebase's `cmap_thresh` default), feed to GCN model
- Store retrieved structures as compressed sparse `.npz` contact maps (not full PDB files) to minimize storage: ~0.5-2 KB per protein vs. ~50-500 KB per PDB file [Source: security]
- **Rationale for MMseqs2 over BLAST**: 100-1000x faster, critical at 200K scale. Searching AFDB takes seconds per query vs. minutes for BLAST. [Source: critical-review]

**Tier 2 — Homology-based contact map transfer (expected: ~40-55%)**
- For proteins with moderate sequence identity hits (30-90%) in AFDB/PDB/SWISS-MODEL Repository: use the homolog's structure as a template
- Run MMseqs2 to search query sequences against a pre-built database of proteins with known structures
- Transfer the contact map from the template structure, adjusted to the query via alignment coordinates:
  1. Perform pairwise sequence alignment (query → template) from MMseqs2 output
  2. For aligned positions: copy distance values from template distance matrix
  3. For insertions in query (no template residue): set distances to neighboring residues to 3.8Å (typical Cα–Cα peptide bond distance) and all others to large distance [Source: performance]
  4. Apply the existing thresholding logic: `A = np.double(D < cmap_thresh)` with `cmap_thresh=10.0`
  5. Store as `.npz` with `C_alpha` and `seqres` keys matching the expected format
- **Key scalability insight**: the GCN architecture is robust to imperfect contact maps because (a) the model has an LSTM language model branch encoding sequence independently, and (b) graph convolution layers propagate information from connected residues, so partial maps provide useful structural context [Source: critical-review]
- For multiple template hits, generate a consensus contact map weighted by sequence identity and template quality (pLDDT score) [Source: security]
- **Template selection heuristics for microbial proteins**: prefer templates from microbial organisms (taxonomic bias matching); weight by coverage more heavily than identity for novel proteins; for multi-domain proteins, detect domains via Pfam/InterPro HMMs, find templates per-domain, then assemble composite contact maps [Source: security]

**Tier 3 — Sequence-only CNN fallback (expected: ~25-35%)**
- DeepFRI already ships a CNN model (`DeepCNN.py`) that takes only the one-hot encoded sequence
- The `predict.py` script already routes to `params['cnn']` when only sequence is provided
- For proteins with no structural homologs (identity <30%), use the CNN model transparently
- Report a `structure_source` field in output: `"experimental"`, `"afdb_direct"`, `"homology_transfer"`, or `"sequence_only"` so users know prediction provenance

### 3.3 Ensemble Scoring at Tier Boundaries

When a protein falls at the Tier 2/3 boundary (weak homology, e.g., 25-35% identity):
- Run both the GCN (with transferred contact map) and the CNN (sequence-only)
- Report both scores; if they agree, confidence is high; if they disagree, flag for user review
- Provide a combined score: weighted average where the weight depends on template quality metrics (identity, coverage, pLDDT)
- **Rationale**: This reduces the risk of systematic errors from low-quality contact map transfers, giving users a way to assess prediction reliability at the boundary. [Source: security]

### 3.4 Contact Map Transfer Pipeline

```
Input FASTA (200K proteins)
    │
    ▼
MMseqs2 search against structure DB (AFDB + PDB + ESM Atlas, clustered)
    │
    ├── ≥90% identity, ≥80% coverage → Tier 1: Direct structure fetch
    ├── 30-90% identity → Tier 2: Homology contact map transfer
    └── <30% identity → Tier 3: Sequence-only CNN
    │
    ▼
Contact map computation (batch, parallel)
    │
    ▼
DeepFRI GCN/CNN inference (batched)
```

### 3.5 Identity Threshold Calibration

**The 30% identity threshold for Tier 2/3 boundary requires empirical validation.** Contact map accuracy degrades non-linearly with sequence divergence. At 30% identity, secondary structure is usually conserved but loop regions and domain orientations can differ dramatically.

**Validation approach**: Before committing to a threshold, run the actual pipeline on a benchmark set of proteins with known structures:
1. For 1000 proteins where both experimental and homology-transferred contact maps are available
2. Compute GCN prediction accuracy (AUPR, Fmax) as a function of template identity (at 30%, 40%, 50%, 60%, 70%, 80%, 90%)
3. Publish the calibration curve and set the threshold where accuracy drops below an acceptable level
4. If the curve shows sharp drops below 40%, raise the threshold and route more proteins to Tier 3

**Rationale**: An arbitrary threshold risks either wasting structural information (too high) or introducing noise (too low). Empirical calibration resolves this. [Source: critical-review]

### 3.6 Pre-built Structure Database

**Build once, use repeatedly**: create a local database of contact maps from AFDB + PDB + ESM Atlas, indexed by sequence hash.

**Database construction:**
1. Cluster all AFDB + PDB structures at 30% identity using MMseqs2 `cluster`
2. Select cluster representatives
3. Pre-compute and store contact maps for all representatives as sparse binary matrices
4. At query time, search against this clustered DB (fast — O(seconds) for 200K queries)

**Storage format**:
- Store contact maps as **sparse binary matrices** (threshold at 10Å during storage). A typical 300-residue protein has ~5% non-zero entries. Sparse storage: ~45 KB per protein [Source: critical-review]
- Use `scipy.sparse.save_npz` format (CSR compressed) or custom indexed binary with zstd compression [Source: maintainability]
- Index file: `{db_id} → {offset, length}` in a flat binary file for fast random access
- Metadata: sequence length, source (PDB/AlphaFold/ESM Atlas), resolution/confidence

**Tiered database sizes** (addressing laptop vs HPC needs):
| Tier | Contents | Size | Use Case |
|---|---|---|---|
| Lite | PDB structures only | ~5 GB | Quick testing, limited coverage |
| Standard | AFDB representatives + PDB (contact maps only) | ~50 GB | Recommended default |
| UHGP-specific | Pre-computed for UHGP cross-references | ~10 GB | UHGP-specific analysis |
| Full | AFDB + PDB + ESM Atlas (all contact maps) | ~200-400 GB | Maximum coverage, HPC |

**Rationale for tiered sizes**: The full 400 GB AFDB is a barrier for laptop users with 256-512 GB total storage. Tiered databases let users choose coverage vs. storage. [Source: critical-review]

**Boundary decision**: The contact map database is a separate, versioned artifact. The pipeline references it by path but does not manage its lifecycle. This prevents tight coupling between model updates and structure database updates. [Source: maintainability]

### 3.7 Future Extension: Learned Contact Map Prediction

- The architecture should accept a plugin for lightweight learned contact prediction (e.g., ESM-2 contact prediction from attention maps)
- ESM-2 can predict contact maps from single sequences in ~0.5 seconds per protein on GPU [Source: performance]
- This slots between Tier 2 and Tier 3 as a "Tier 2.5" — only invoke for proteins where MMseqs2 finds no structural homologs and sequence length < 1000 residues (ESM memory scales quadratically)
- Intentionally deferred for v1 — homology transfer covers the critical middle tier, and the CNN fallback handles the remainder
- **Decision logic**: Use ESM-2 when GPU is available; fall back to coevolution-based prediction on CPU-only systems. Make the choice configurable. [Source: maintainability]

---

## 4. Inference Optimization for 200K+ Proteins

### 4.1 Current Bottlenecks (from codebase analysis)

1. **No batching**: `predict_from_PDB_dir` (Predictor.py:133-153) and `predict_from_catalogue` (Predictor.py:155-174) iterate protein-by-protein, calling `self.model([A, S], training=False)` with batch dimension 1. GPU utilization is near zero due to kernel launch overhead.
2. **Variable-length sequences**: Contact maps are `(1, L, L)` and sequences are `(1, L, 26)` where L varies per protein — this prevents naive batching
3. **Full Y_hat allocation**: `np.zeros((len(test_prot_list), len(self.goterms)))` allocates the full prediction matrix upfront — for 200K proteins × ~1500 GO terms = ~2.4 GB in float64
4. **Data stored in memory**: `self.data[chain] = [[A, S], seqres]` stores all contact maps and sequences in memory — infeasible at scale
5. **Synchronous data loading**: `_load_cmap` reads from disk, decompresses, and processes in the main thread [Source: critical-review]

### 4.2 Batched Inference with Length Bucketing

**Strategy**: group proteins by sequence length into buckets, pad within each bucket, and process as true batches.

**Bucket boundaries and batch sizes** (optimized per hardware):

| Length Bucket | GPU Batch Size (8GB VRAM) | GPU Batch Size (16GB+) | CPU Batch Size | Contact Map Memory/Protein |
|---|---|---|---|---|
| 0-200 | 64 | 128 | 16 | 200×200×4 = 160 KB |
| 200-400 | 32 | 64 | 8 | 400×400×4 = 640 KB |
| 400-600 | 16 | 32 | 4 | 600×600×4 = 1.4 MB |
| 600-800 | 8 | 16 | 4 | 800×800×4 = 2.5 MB |
| 800-1000 | 4 | 8 | 2 | 1000×1000×4 = 4 MB |
| 1000-1200 | 2 | 4 | 2 | 1200×1200×4 = 5.8 MB |

**Rationale for length bucketing**: Reduces wasted computation from padding by ~60% compared to random batching. Without bucketing, a batch containing both 100-residue and 1000-residue proteins pads all to 1000, wasting 99% of compute for the small protein. [Source: performance]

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

**GPU memory budget**: Keep total batch memory under 4 GB to fit on a standard GPU alongside the model (~200 MB). [Source: performance]

### 4.3 Memory-Efficient Streaming Output

Replace the current approach of accumulating all results in `self.Y_hat`, `self.prot2goterms`, and `self.data`:
- **Stream results to disk**: write predictions to output file as each batch completes, do not accumulate `Y_hat` for all proteins
- **Lazy contact map loading**: load/generate contact maps per-batch, not all upfront
- **Memory budget**: target <4 GB RAM for CPU mode, <8 GB GPU memory for GPU mode
- **Memory-mapped files**: use for intermediate results when processing >50K proteins

**Memory reduction**: From ~50 GB (200K proteins × full state retention) to <2 GB working memory. [Source: performance]

### 4.4 Asynchronous Data Loading Pipeline

Use a producer-consumer pattern with pipeline-level parallelism:

```
Stage 1: Data Loading     Stage 2: Inference      Stage 3: Output
(CPU, N workers)          (GPU or CPU)            (CPU, 1 writer)
    │                         │                        │
    ├─ Load PDB/NPZ ────┐    │                        │
    ├─ Build contact map ┤    │                        │
    ├─ One-hot encode ───┘    │                        │
    │                    ▼    │                        │
    │              Padded batch                        │
    │                    │    │                        │
    │                    ▼    │                        │
    │              Model inference ──────────────► Write CSV/JSON
```

- Use `multiprocessing.Queue` with bounded size (2-4 batches) to control memory
- Pre-fetch 2 batches ahead to keep GPU saturated
- Structure lookup (Tier 1) and MMseqs2 alignment (Tier 2) are I/O-bound and CPU-bound respectively — pipeline them with inference [Source: security]

### 4.5 GPU/CPU Auto-Detection and Optimization

```python
import tensorflow as tf

def configure_runtime():
    gpus = tf.config.list_physical_devices('GPU')
    if gpus:
        for gpu in gpus:
            tf.config.experimental.set_memory_growth(gpu, True)
        return RuntimeConfig(device='gpu', batch_size=64, num_workers=4)
    else:
        tf.config.threading.set_inter_op_parallelism_threads(os.cpu_count())
        tf.config.threading.set_intra_op_parallelism_threads(os.cpu_count())
        return RuntimeConfig(device='cpu', batch_size=8, num_workers=2)
```

**Rationale**: Users should not need to configure hardware settings. Auto-detection with sensible defaults means biologists can run `deepfri predict` without knowing about GPUs, while power users can override with `--device`, `--batch-size`, `--workers`. [Source: security]

### 4.6 TensorFlow Model Optimization

1. **SavedModel format**: Convert `.hdf5` models to TF SavedModel format for faster loading. Register custom layers (`MultiGraphConv`, `GraphConv`, `FuncPredictor`, `SumPooling`) in the conversion script. [Source: maintainability]

2. **XLA JIT compilation**: Enable `tf.function` with `jit_compile=True` for the batched prediction path — expected 2-3× speedup on GPU. [Source: performance]

3. **Mixed precision**: Use `tf.keras.mixed_precision.set_global_policy('mixed_float16')` for ~1.5-2× speedup on GPUs with Tensor Cores (RTX 3000+, A100, V100). Validate with benchmark set first to ensure minimal accuracy loss. [Source: performance]

4. **TFLite conversion (CPU path)**: For laptop/CPU inference, convert models to TFLite format — expected 3-5× speedup over standard TF CPU inference. INT8 quantization provides additional gains but must be validated for accuracy loss (<0.5% AUPR). [Source: performance]

5. **ONNX Runtime alternative**: Convert to ONNX via `tf2onnx` for broader hardware support and optimized CPU inference (2-5× speedup over TF on CPU). Make ONNX the default runtime for CPU, TensorFlow for GPU. Abstract behind a `ModelBackend` interface. [Source: maintainability]

```python
class ModelBackend(Protocol):
    def predict_batch(self, contact_maps: np.ndarray, sequences: np.ndarray) -> np.ndarray:
        ...

class ONNXBackend(ModelBackend): ...
class TensorFlowBackend(ModelBackend): ...
```

**Critical risk**: Custom GCN layers (`MultiGraphConv`, `GAT`, `ChebConv`) involve operations (batch sparse-dense matmul, attention softmax) that may not convert cleanly to ONNX. **Mitigation**: Test ONNX conversion in Week 1 as part of the benchmarking prototype. If conversion fails, fall back to TFLite (better custom op support) or accept TF-native inference. [Source: critical-review]

### 4.7 Multi-GPU Strategy

For HPC environments with multiple GPUs:
- Split batches across GPUs using `tf.distribute.MirroredStrategy` or round-robin batch assignment
- Each GPU processes independent batches — no cross-GPU communication needed for inference
- For multi-node clusters: split input FASTA into chunks, submit as independent jobs via SLURM/PBS, merge outputs [Source: performance]

### 4.8 Checkpoint and Resume

For 200K protein runs, failures are inevitable (OOM, timeouts, disk full):
- Write a checkpoint file after every N proteins (default: 1000) with protein IDs completed
- On restart with `--resume`, skip already-processed proteins
- Idempotent output: each protein's result is written atomically
- **Rationale**: A 24-hour laptop run that crashes at hour 23 should not require starting over. [Source: performance]

### 4.9 Performance Targets

| Configuration | Hardware | Throughput (GCN/CNN) | Wall Time (200K proteins) |
|---|---|---|---|
| Minimal | Laptop, 4-core CPU, 8-16 GB RAM, no GPU | ~2-5 proteins/sec (GCN), ~5-10/sec (CNN) | ~14-28 hours |
| Standard | Workstation, 8-16 cores, 32 GB RAM, 1 GPU (RTX 3080) | ~20-100 proteins/sec | ~30-90 min |
| Full | HPC node, 32+ cores, 128 GB RAM, A100 GPU | ~80-500 proteins/sec | ~7-45 min |
| Cluster | 4× HPC nodes | ~320-2000 proteins/sec | ~2-12 min |

**Rationale for separate GCN/CNN numbers**: GCN inference involves L×L adjacency matrix operations, making it significantly slower than CNN (which uses only 1D sequence convolutions). Users should know that CNN-only mode (`--no-structures`) is faster but less accurate. [Source: performance]

**Throughput breakdown for "Minimal" estimate:**
- Contact map loading + preprocessing: ~50 ms/protein (with sparse format)
- Model forward pass (CPU, ONNX Runtime or TFLite, batch=16): ~150-500 ms/batch → ~10-30 ms/protein for GCN
- Total per-protein: ~60-80 ms → ~2-5 proteins/sec per core for GCN
- 200K / 3.5 = ~57,000 seconds ≈ ~16 hours (mixed GCN+CNN) [Source: critical-review]

### 4.9.1 Per-Stage Timing Breakdown

**Disk I/O throughput requirements:**
- Loading 200K `.npz` files (average 150KB each) = ~30 GB total reads
- On SSD (500 MB/s read): ~60 seconds for sequential reads
- On HDD (100 MB/s read): ~5 minutes — acceptable since inference is slower

**Per-stage timing (minimal hardware, 4-core laptop):**
| Stage | Per-Protein Time | 200K Total (1 core) | 200K Total (4 cores) |
|---|---|---|---|
| MMseqs2 search | batch operation | N/A | ~2 hours |
| Contact map transfer (Tier 2) | ~0.07 sec | ~2.8 hours | ~42 min |
| GCN inference (CPU, batched) | ~200-500 ms | ~14-28 hours | N/A (single-process) |
| CNN inference (CPU, batched) | ~30-50 ms | ~1.7-2.8 hours | N/A (single-process) |
| Output writing | ~1 ms | ~3 min | ~3 min |

**GPU utilization analysis**: The GPU is memory-underutilized but compute-bound on GConv operations. For a batch of 2 proteins at pad_len=1200: total GPU memory ~11.5 MB data + ~200 MB model + ~500 MB TF overhead = ~1 GB total. Any GPU with ≥4 GB VRAM is sufficient. The bottleneck on GPU systems shifts to data loading and contact map construction — the async pipeline (Section 4.4) addresses this. [Source: performance]

### 4.10 Scalability Ceiling Analysis

| Component | Ceiling | Mitigation |
|---|---|---|
| MMseqs2 search | ~10M queries/hour on 32 cores; index must fit in RAM | Shard database for >100M targets |
| Contact map storage | 200K × 150KB average = 30GB | Compress with zlib; use on-the-fly computation for Tier 2 |
| TensorFlow model loading | ~5 sec per model (up to 8 models) | Load all models once at startup |
| GradCAM memory | Requires storing model intermediate activations; ~100MB per computation for 1200-residue protein | Process saliency in separate pass |
| Python GIL | Limits CPU parallelism for data loading | Use `multiprocessing` (not `threading`) |
| Single-GPU throughput | ~200 proteins/sec ceiling due to batch size limits on large proteins | Multi-GPU or partition input |
| Output file size | 200K × ~1500 GO terms = very large result files | Stream output; split by ontology; only write predictions above threshold |

[Source: performance]

### 4.11 Degradation Scenarios

**Under peak load (1M+ proteins on minimal hardware):**
- MMseqs2 index may exceed available RAM → fall back to disk-based search (10× slower)
- Contact map cache fills disk → implement LRU eviction policy
- Checkpoint file becomes large → use SQLite instead of flat file

**Failure modes:**
- GPU out-of-memory → automatic batch size reduction (halve and retry, down to batch_size=1)
- Corrupted PDB file → skip with warning, continue processing (never silently drop proteins)
- Network timeout during database download → retry with exponential backoff
- Disk full → check available space before starting; fail early with actionable message

[Source: performance]

---

## 5. CLI and Packaging Design

### 5.1 Design Philosophy

Target user: a microbiome researcher who uses `conda install` and expects a single command to annotate a FASTA file. The tool must work like EggNOG-mapper or Prokka — minimal configuration, sensible defaults, clear output. **Rationale**: Most biologists are not ML engineers. Zero-config defaults with optional power-user overrides serve both audiences. [Source: security]

### 5.2 CLI Interface

```bash
# Install
pip install deepfri-scale

# One-time setup: download models + structure database
deepfri setup --db standard  # "lite" (5 GB), "standard" (50 GB), "full" (500 GB)

# Basic usage — biologist-friendly (zero config beyond input/output)
deepfri predict -i proteins.fasta -o results/ --ontology mf bp cc ec

# Advanced usage — bioinformatician
deepfri predict -i proteins.fasta -o results/ \
    --ontology mf \
    --structure-db /path/to/custom/afdb \
    --min-identity 0.3 \
    --batch-size 128 \
    --workers 16 \
    --device gpu \
    --saliency \
    --saliency-top 5 \
    --output-format tsv gff3 \
    --memory-limit 8G

# Resume interrupted run
deepfri predict -i proteins.fasta -o results/ --resume

# Sequence-only mode (no external dependencies, fastest)
deepfri predict -i proteins.fasta -o results/ --no-structures

# Database management
deepfri db info          # Show database stats, version
deepfri db update        # Update AFDB index

# Self-test
deepfri validate         # Run self-test on bundled test proteins

# Inspect results
deepfri report results/  # Generate HTML summary with interactive plots

# Generate detailed interpretability report for specific proteins
deepfri explain --predictions results/predictions.tsv --protein UHGP-12345

# Convert between output formats
deepfri convert results/predictions.tsv --format gff3 -o results/annotations.gff3

# Pipeline integration — output GFF3
deepfri predict -i proteins.fasta -o results/ --format gff3
```

### 5.3 Subcommands

| Command | Purpose |
|---|---|
| `predict` | Main annotation pipeline |
| `setup` | Download models and structure database (first-time) |
| `validate` | Run self-test on bundled test proteins |
| `explain` | Generate detailed interpretability report for specific proteins |
| `convert` | Convert between output formats (TSV, JSON, GFF3) |
| `report` | Generate HTML summary report from prediction results |
| `db` | Database management (info, update) |

### 5.4 Configuration Hierarchy

Use Pydantic `BaseSettings` for type-safe configuration from multiple sources: [Source: maintainability]

```
1. CLI flags (highest priority)
2. Environment variables (DEEPFRI_DEVICE, DEEPFRI_STRUCT_DB, DEEPFRI_THREADS)
3. Project config file (deepfri.yaml in working directory)
4. User config file (~/.config/deepfri/config.yaml or ~/.deepfri-scale/config.toml)
5. Built-in defaults (lowest priority)
```

```python
class DeepFRIConfig(BaseSettings):
    model_dir: Path = Path("~/.deepfri-scale/models")
    structure_db: Optional[Path] = None
    min_identity: float = 0.3
    min_coverage: float = 0.8
    batch_size: int = 32
    workers: int = Field(default_factory=lambda: os.cpu_count() // 2)
    device: Literal["cpu", "gpu", "auto"] = "auto"
    memory_limit: Optional[str] = None  # e.g., "8G"
    ontology: list[str] = ["mf", "bp", "cc", "ec"]
```

**Rationale for Pydantic over raw argparse**: Type-safe validation, multi-source configuration, automatic documentation, and easy testing. [Source: maintainability]

### 5.5 Package Structure

```
deepfri-scale/
├── pyproject.toml          # PEP 621 metadata, build config
├── src/
│   └── deepfri_scale/
│       ├── __init__.py
│       ├── cli.py           # Click-based CLI entry point
│       ├── config.py        # Pydantic settings model
│       ├── pipeline/
│       │   ├── orchestrator.py   # Main pipeline coordinator
│       │   ├── parallel.py       # Parallelism utilities
│       │   └── progress.py       # Progress reporting
│       ├── structure/
│       │   ├── resolver.py       # Three-tier structure resolution
│       │   ├── mmseqs.py         # MMseqs2 wrapper
│       │   ├── contactmap.py     # Contact map computation + sparse format
│       │   └── contact_db.py     # Contact map database I/O
│       ├── inference/
│       │   ├── batch_predictor.py # Batched prediction engine
│       │   ├── length_bucketing.py
│       │   ├── backends/
│       │   │   ├── onnx_backend.py
│       │   │   └── tf_backend.py
│       │   └── optimize.py       # Model conversion utilities
│       ├── interpret/
│       │   ├── gradcam.py        # Batched GradCAM
│       │   ├── residue_annotation.py  # Map saliency to domains/sites
│       │   └── report.py         # Human-readable reports
│       ├── io/
│       │   ├── fasta.py          # FASTA I/O
│       │   ├── output.py         # Streaming output writers (TSV/JSON/GFF3)
│       │   └── contact_map.py    # Contact map serialization
│       ├── integration/
│       │   ├── eggnog_compat.py  # EggNOG-mapper output format
│       │   └── gff_writer.py     # GFF3 annotation output
│       └── security/
│           ├── validation.py     # Input validation, resource limits
│           └── integrity.py      # Checksum verification, safe loading
├── tests/
│   ├── unit/
│   ├── integration/
│   └── fixtures/
└── models/                  # Downloaded model artifacts (not in repo)
```

### 5.6 Packaging and Distribution

```toml
# pyproject.toml
[project]
name = "deepfri-scale"
version = "1.0.0"
requires-python = ">=3.9"
dependencies = [
    "numpy>=1.22",
    "biopython>=1.80",
    "click>=8.0",
    "pydantic>=2.0",
    "tqdm>=4.60",
    "rich>=12.0",
    "onnxruntime>=1.14",
]

[project.optional-dependencies]
gpu = ["tensorflow>=2.10", "onnxruntime-gpu>=1.14"]
esm = ["fair-esm>=2.0"]
viz = ["matplotlib>=3.5", "seaborn>=0.12"]
full = ["deepfri-scale[gpu,esm,viz]"]

[project.scripts]
deepfri = "deepfri_scale.cli:main"
```

- **PyPI**: `pip install deepfri-scale` for core package
- **Bioconda**: recipe with MMseqs2 as a dependency (primary channel for target users)
- **Docker**: `ghcr.io/org/deepfri-scale:latest` with all dependencies pre-installed
- **Singularity/Apptainer**: `.sif` image for HPC environments where Docker is unavailable
- **Model weights**: not bundled in the package — downloaded on first run to `~/.deepfri-scale/models/` with SHA256 checksum integrity verification [Source: security]

### 5.7 External Dependencies

- **MMseqs2**: Required for structure search. Not pip-installable. Handling strategy:
  - Detect system MMseqs2 at runtime; if missing, provide installation instructions
  - Available via Bioconda: `conda install -c bioconda mmseqs2`
  - Bundle pre-compiled static binary for Linux/macOS as fallback
  - Provide `--no-structures` mode that skips Tier 1/2 and runs sequence-only with zero external dependencies [Source: critical-review]
- **TensorFlow**: Heavy (~500 MB). Use `tensorflow-cpu` as optional, ONNX Runtime as default for inference
- **ONNX Runtime**: Lighter alternative (~50 MB) for CPU inference — make this the default backend

### 5.8 Progress Reporting and Logging

- Use `rich` progress bars showing: proteins processed, current throughput, ETA, structure resolution tier breakdown [Source: security]
- Logging levels: `--quiet` (errors only), default (progress + summary), `--verbose` (per-protein details), `--debug` (full trace) [Source: performance]
- Structured JSON logs available with `--log-format json`
- Logging at INFO level to stderr; results to stdout/file

### 5.9 Error Handling and Graceful Degradation

- **Input validation**: Check FASTA for format issues before starting pipeline; report problematic sequences with warnings rather than failures [Source: performance]
- **Graceful degradation**: If GPU requested but unavailable, fall back to CPU with warning. If MMseqs2 missing, skip Tier 1/2 with warning. [Source: performance]
- **Resource limits**: configurable `--memory-limit` flag; abort if approaching limit rather than crashing [Source: security]

---

## 6. Interpretability: Making GCN Predictions Biologically Meaningful

### 6.1 Current GradCAM State (from codebase analysis)

The existing GradCAM implementation (Predictor.py:15-46) computes class activation maps by:
1. Extracting gradients of the predicted GO class w.r.t. the GCNN_concatenate layer
2. Computing weighted sum to produce a per-residue saliency score
3. Normalizing to [0, 1]

**Current limitations**:
- Only available for MF and EC ontologies
- Not scalable: computes for ALL (protein, GO_term) pairs
- Outputs raw per-residue scores without biological context
- A biologist cannot act on "residue 45 has saliency 0.87" without knowing what's at residue 45

### 6.2 Multi-Layer Interpretability Architecture

**Layer 1 — Prediction confidence with evidence tracking (always computed, zero overhead)**
- Every prediction includes: GO term, score, ontology, structure_source tier, template identity/coverage (for Tier 2), model type (GCN/CNN)
- Number of training examples for each GO term (rarity indicator) — rare GO terms with few training examples should be flagged as lower confidence even with high model scores [Source: critical-review]
- **Rationale**: This metadata costs nothing to compute and lets biologists immediately assess which predictions to trust.

**Layer 2 — Confidence calibration** [Source: performance]
- For each GO term prediction, report calibrated confidence via Platt scaling on a held-out validation set [Source: security]
- Per-term calibrated thresholds replacing the flat `0.1` threshold for all GO terms
- Confidence categorization: High (>0.8), Medium (0.5-0.8), Low (0.1-0.5) with clear guidance on reliability
- Tier-aware confidence adjustment:
  - Tier 1 (real structure): report as-is
  - Tier 2 (transferred contact map): multiply by alignment identity (e.g., 0.95 × 0.7 identity = effective 0.665) [Source: performance]
  - Tier 3 (sequence-only): flag as "sequence-based prediction" with lower expected precision

**Layer 3 — Domain-level attribution (computed by default for top predictions)**
- Map residue-level GradCAM scores to Pfam/InterPro domains
- For each predicted GO term, report: "72% of saliency signal comes from Pfam domain PF00069 (Protein kinase domain), residues 45-290" [Source: critical-review]
- Implementation: use `pyhmmer` (Python bindings for HMMER) with Pfam-A HMM database — pip-installable, ~10 min for 200K proteins, covers 80% of use cases. Only fall back to full InterProScan for comprehensive annotation. [Source: critical-review]
- Cross-reference high-saliency residues with UniProt feature annotations (active sites, binding sites, catalytic residues) [Source: security]
- For EC number predictions, compare high-saliency residues against M-CSA (Mechanism and Catalytic Site Atlas) entries [Source: performance]
- **Rationale**: This transforms opaque neural network scores into biologically verifiable statements that biologists can independently validate.

**Layer 4 — Comparative evidence (computed on request)**
- For each prediction, find the nearest neighbor in the training set (by sequence identity)
- Report: "Prediction based on structural similarity to PDB:3E7G (67% identity), which is experimentally annotated with GO:0004672 (protein kinase activity)" [Source: critical-review]
- Agreement between GCN and CNN predictions (if both available) [Source: security]
- Cross-reference links: QuickGO, UniProt, PDB entries for template structure [Source: security]

**Layer 5 — Full residue-level GradCAM with visualization (on request via `--saliency`)**
- Refactored batch GradCAM: compute for top-K GO terms per protein only (default K=5), not all [Source: critical-review]
- Only compute saliency for high-confidence predictions (score > configurable threshold, default 0.5) [Source: performance]
- Extend to BP and CC ontologies (currently only MF and EC)
- Output PyMOL scripts and ChimeraX command files for 3D visualization of functional residues [Source: security]
- HTML report generator producing interactive per-residue heatmaps

### 6.3 Biological Narrative Report

For the `explain` subcommand, generate a structured report per protein: [Source: security]

```
Protein: UHGP-12345
Length: 342 residues
Structure source: Homology transfer from PDB:2J9H (62% identity, 95% coverage)
Model: GCN (MultiGraphConv)

Predicted Functions:
  1. GO:0004364 (glutathione transferase activity) — Score: 0.85, Confidence: High
     Key residues: Y7, S65, R68 (overlapping with known GST active site in template)
     Domain overlap: Pfam PF00043 (GST_C) detected at positions 48-120
     Known homolog annotation: UniProt entry annotated with GO:0004364 ✓
     Agreement: GCN=0.85, CNN=0.47 — structural information significantly improves prediction

  2. GO:0016740 (transferase activity) — Score: 0.72, Confidence: Medium
     Key residues: Y7, S65
     Note: Parent term of GO:0004364 — consistent prediction
```

### 6.4 Saliency at Scale — Performance Constraints

Full saliency computation for 200K proteins × multiple GO terms is expensive. Strategy:
- **Default**: No saliency (prediction only with Layer 1-2 metadata) — achieves target throughput
- **Selective saliency**: `--saliency --saliency-top 5` computes for top-5 GO terms per protein. Estimated cost: ~600K GradCAM computations at ~10ms each on GPU ≈ ~100 min. On CPU: ~17 hours — only feasible on GPU or subsets. [Source: performance]
- **On-demand saliency**: After batch run, user can request saliency for specific proteins: `deepfri explain --predictions results/ --protein UHGP-12345`

### 6.5 GradCAM Fidelity Validation

**GradCAM was designed for CNNs, not GCNs.** The adaptation to GCNs may not accurately reflect which structural features drive predictions. Message-passing in GCNs means a residue's importance depends on its neighborhood. **Mitigation**: Validate GradCAM fidelity by perturbation analysis — mask top-K salient residues and measure prediction score drop. If saliency maps are unfaithful, consider alternative attribution methods: integrated gradients, or attention-based interpretation for the GAT model variant. [Source: critical-review]

### 6.6 Comparison Mode

`deepfri explain --compare PROTEIN_ID` compares DeepFRI predictions against EggNOG-mapper and InterProScan results for the same protein, highlighting agreements and novel predictions. [Source: security]

---

## 7. Integration with Existing Bioinformatics Annotation Workflows

### 7.1 Output Formats

| Format | Use Case | Details |
|---|---|---|
| TSV | Default, Unix-pipeline compatible | protein_id, go_term, go_name, score, ontology, structure_source, confidence_tier, model_type |
| JSON | Programmatic access, full detail | Full prediction details including saliency maps |
| GFF3 | Genome annotation pipelines | Feature annotations compatible with JBrowse, IGV. **Note**: Only generated when user provides Prodigal GFF alongside FASTA for coordinate mapping. [Source: critical-review] |
| GAF | GO enrichment analysis | Standard GO Annotation Format for GOATOOLS, topGO, clusterProfiler [Source: performance] |
| EggNOG-compatible TSV | Merging with EggNOG-mapper | Column format matching EggNOG-mapper output [Source: maintainability] |
| EMBL | ENA submission | For annotated metagenome submissions [Source: security] |

### 7.2 Pipeline Position

DeepFRI-scale fits into a standard metagenomics annotation workflow: [Source: maintainability]

```
Raw reads → Assembly → Gene calling (Prodigal/Pyrodigal)
         → Protein FASTA
         → [Parallel annotation steps]
            ├── EggNOG-mapper (orthology-based)
            ├── InterProScan (domain-based)
            ├── DeepFRI-scale (structure-based GCN)  ← this tool
            └── SignalP/TMHMM (signal peptides/TM)
         → Merge annotations → Functional profile
```

### 7.3 Snakemake/Nextflow Integration

**Snakemake rule:**
```python
rule deepfri_annotate:
    input:
        fasta="results/predicted_proteins.fasta",
        db="databases/contact_db"
    output:
        tsv="results/deepfri_predictions.tsv",
        gff="results/deepfri_annotations.gff3"
    threads: workflow.cores
    resources:
        mem_mb=16000,
        gpu=1
    shell:
        "deepfri predict -i {input.fasta} -o results/ "
        "--structure-db {input.db} --ontology mf bp cc "
        "--workers {threads} --output-format tsv gff3"
```

**Nextflow DSL2 module:**
```nextflow
process DEEPFRI_PREDICT {
    container 'ghcr.io/org/deepfri-scale:latest'
    cpus params.deepfri_cpus
    memory params.deepfri_memory
    accelerator params.deepfri_gpu ? 1 : 0

    input:
    path fasta
    path structure_db

    output:
    path "*.tsv", emit: predictions
    path "*.gff3", emit: gff, optional: true

    script:
    """
    deepfri predict -i ${fasta} -o . \
        --ontology mf bp cc ec \
        --structure-db ${structure_db} \
        --workers ${task.cpus} \
        ${params.deepfri_gpu ? '--device gpu' : ''} \
        --output-format tsv gff3
    """
}
```

**Rationale for providing examples rather than maintained modules**: Most bioinformaticians write their own pipeline wrappers. Providing well-documented examples in documentation is more valuable and maintainable than official Snakemake/Nextflow files. [Source: critical-review]

### 7.4 Integration with Common Tools

1. **After Prokka/Prodigal**: Take predicted ORFs, run DeepFRI for functional annotation of hypothetical proteins. Preserve Prodigal/Prokka protein IDs for seamless joining.
2. **Alongside EggNOG-mapper**: Run in parallel; provide `deepfri merge --deepfri results.tsv --eggnog eggnog_annotations.tsv -o merged.tsv` command [Source: performance]
3. **After MetaPhlAn/HUMAnN**: Take HUMAnN's UniRef90 protein families, run DeepFRI on representative sequences [Source: critical-review]
4. **InterProScan integration**: Accept InterProScan `.tsv` output to enrich interpretability [Source: performance]

### 7.5 Python API

```python
from deepfri_scale import DeepFRIPredictor

predictor = DeepFRIPredictor(
    db_path="~/.deepfri-scale/db/standard",
    device="auto",
    ontology=["mf", "bp"]
)

# Single protein
result = predictor.predict_sequence("MKTLLILAVL...")
print(result.go_terms)  # [(GO:0005509, 0.99, "calcium ion binding"), ...]

# Batch from FASTA
results = predictor.predict_fasta("proteins.fasta", output_path="results/")
for protein_id, annotations in results:
    print(protein_id, annotations.top_go_terms(n=5))
```

[Source: critical-review]

### 7.6 Docker/Singularity for HPC

```bash
# Docker
docker run -v /data:/data ghcr.io/org/deepfri-scale:latest \
    predict -i /data/proteins.fasta -o /data/results/

# Singularity (HPC)
singularity exec deepfri-scale.sif \
    deepfri predict -i proteins.fasta -o results/
```

### 7.7 UHGP-Specific Integration

For the 200K UHGP target:
1. Download UHGP FASTA from MGnify
2. Download UHGP-to-UniProt mapping for AlphaFold structure retrieval [Source: performance]
3. Run: `deepfri predict -i uhgp-200k.fasta -o uhgp_annotations/ --ontology mf bp cc ec`
4. Merge with existing UHGP metadata via protein accession IDs

---

## 8. Security, Integrity, and Accountability

### 8.1 Threat Model

The primary deployment context is academic/clinical bioinformatics. The tool processes potentially sensitive data (patient-derived metagenomics, pre-publication research) and fetches external resources (model weights, structure databases). [Source: security]

### 8.2 Confidentiality

| Concern | Mitigation |
|---|---|
| Protein sequences sent to external APIs | **Hard constraint: no external API calls during inference.** All structure lookups are against a local database. `setup` downloads once; `predict` is fully offline. |
| Telemetry/analytics | No telemetry. No network access during prediction. Document this guarantee. |
| Temporary files | Use `tempfile.mkdtemp()` with restrictive permissions (0700). Clean up in `finally` block. Use `secrets.token_hex` for temp filenames. |
| Output files with clinical data | Default output permissions to 0644. Add `--private` flag that sets 0600 on all output files. |

### 8.3 Integrity

| Concern | Mitigation |
|---|---|
| Model weight tampering | **SHA256 checksum verification** on all downloaded model files. Verify on every model load, not just download. |
| Structure database poisoning | Verify contact map dimensions match sequence length. Validate adjacency matrix properties (symmetric, binary after thresholding). |
| Dependency supply chain | Pin exact dependency versions with hashes in lockfile. Use `pip install --require-hashes`. |
| Numerical reproducibility | Set TF random seeds; document expected cross-platform tolerance (±0.001); include validation test. |

### 8.4 Input Validation and Resource Limits

- **Sequence length limit**: Reject FASTA sequences >10,000 residues (would create 100M-element contact maps). Configurable via `--max-sequence-length`.
- **Character validation**: Reject non-amino-acid characters. Validate FASTA format before processing.
- **Memory limits**: Configurable `--memory-limit` flag; abort if approaching limit rather than crashing.
- **Pathological input guards**: Detect all sequences of identical length (single oversized batch).
- **Safe deserialization**: Do NOT use `pickle.load` for any untrusted input. Verify TF model architecture matches expected layer types before loading (Lambda layer guard). [Source: security]

### 8.5 Accountability and Audit

| Concern | Mitigation |
|---|---|
| Prediction provenance | Every prediction traceable: model version, structure source tier, template ID (if homology), software version, timestamp. |
| Run logging | Structured log file (`run_metadata.json`): input file hash, parameters, software version, model checksums, wall time, protein count per tier. |
| Error accountability | Failed proteins logged to `failed_proteins.tsv` with failure reason. Never silently drop proteins. |
| Clinical data handling | `--audit-log` flag for clinical environments writes detailed processing logs for regulatory review. |

### 8.6 Data Protection and Compliance

| Requirement | Implementation |
|---|---|
| GDPR (human-derived metagenomics) | Tool processes locally — no data leaves the machine. Document for compliance officers. |
| Data retention | Temp files deleted immediately after use. `--no-cache` flag prevents intermediate data persistence. |
| Export control | Only publicly available algorithms and data. No export-controlled components. |

[Source: security]

---

## 9. Modularity and Future Extension

### 9.1 Plugin Architecture

Design structure resolution and inference components as pluggable backends: [Source: maintainability]

```python
class ContactMapProvider(Protocol):
    """Interface for contact map generation strategies."""
    def get_contact_map(self, sequence: str, protein_id: str) -> Optional[np.ndarray]:
        ...

class FeatureAugmenter(Protocol):
    """Interface for adding features to the graph representation."""
    def augment(self, adjacency: np.ndarray, features: np.ndarray,
                context: ProteinContext) -> Tuple[np.ndarray, np.ndarray]:
        ...

class StructureResolver(Protocol):
    def resolve(self, sequences: list[str]) -> list[ContactMap | None]:
        """Return contact maps for sequences, or None if unavailable."""
        ...
```

**Interface contracts** between modules: [Source: maintainability]

```python
@dataclass
class ResolvedProtein:
    protein_id: str
    sequence: str
    contact_map: Optional[np.ndarray]  # sparse or dense adjacency matrix
    resolution_tier: Literal["experimental", "afdb_direct", "homology_transfer", "sequence_only"]
    resolution_metadata: dict  # template_id, identity, coverage, pLDDT, etc.

@dataclass
class Prediction:
    protein_id: str
    go_term: str
    go_name: str
    score: float
    model_type: str  # "gcn" or "cnn"
    resolution_tier: str
    resolution_metadata: dict
```

### 9.2 Coupling Analysis

| Component Pair | Coupling Type | Risk | Mitigation |
|---|---|---|---|
| StructureResolver ↔ ContactDB | Data format coupling | DB format change breaks resolver | Version the DB format with headers |
| InferenceEngine ↔ TensorFlow | Framework coupling | TF API changes break inference | ModelBackend abstraction; ONNX as default |
| GradCAM ↔ TensorFlow | Deep framework coupling | Cannot work with ONNX | Lazy-load TF only for saliency; perturbation-based alternative for TF-free environments |
| CLI ↔ Orchestrator | Thin coupling (good) | Minimal risk | Config is a plain Pydantic model |
| OutputFormatter ↔ Prediction | Data structure coupling | Adding fields breaks formatters | Optional fields with defaults; formatters ignore unknown fields |

**Highest-risk coupling**: GradCAM requires TensorFlow's gradient tape and cannot work with ONNX. **Resolution**: Maintain a TF model specifically for saliency computation (lazy-loaded only when saliency is requested). For fully TF-free environments, offer perturbation-based saliency (slower but framework-independent). [Source: maintainability]

### 9.2.1 Maintainability Assessment

**Reusability**: Several components are generic ML/bioinformatics utilities reusable beyond this project:
- `batch_predictor.py` and `length_bucketing.py` — generic variable-length sequence batching, applicable to any sequence model
- `contact_db.py` — general-purpose indexed binary store for bioinformatics data
- `alignment_resolver.py` / `mmseqs.py` — Pythonic MMseqs2 wrapper reusable in structural bioinformatics tools

**Analyzability**: All parameters explicit via Pydantic config (no hidden state). Structured logging via Python `logging` module (replacing `print()` calls in original code). Prediction provenance metadata makes diagnosis of specific prediction issues straightforward.

**Testability**: Each module has a clear interface defined by dataclasses/protocols — easy to mock. The `ModelBackend` protocol allows injecting a mock backend for testing pipeline logic without loading actual models. Contact map transfer is a pure function (alignment + template map → query map) — trivially unit-testable. The only hard-to-test component is GradCAM, which requires actual model weights and TF runtime. [Source: maintainability]

### 9.3 PPI Feature Extension Path

When PPI features become available:
1. Implement a `PPIAugmenter` that extends the adjacency matrix to include inter-protein edges
2. The GCN architecture already supports variable-size adjacency matrices — no model changes needed for inference on augmented graphs
3. **Key decision**: The contact map (intra-protein graph) and PPI features (inter-protein graph) should be separate inputs. Do NOT merge into a single graph, as this would require re-training. Instead, PPI features should be handled by a separate model head or downstream aggregation. [Source: maintainability]
4. **Acknowledgment**: This is a research direction, not a v1 feature. The modularity ensures it's *possible* without a rewrite. [Source: critical-review]

### 9.4 ESM-2 Language Model Upgrade Path

The current LSTM language model in DeepFRI is outdated. ESM-2 produces dramatically better protein embeddings. Extension path:
1. Replace LSTM embedding branch with ESM-2 embeddings (dimension 1280 for 650M model)
2. Requires retraining the GCN — significant effort but would improve both GCN and sequence-only accuracy
3. For v1 (no retraining), ESM-2 can still be used for contact prediction (Tier 2.5) and as a feature for an improved sequence-only model
4. **Dependency concern**: ESM-2 650M requires ~2.5 GB model weights and significant GPU memory. Use ESM-2 8M for CPU-only mode, or pre-compute embeddings for common databases. [Source: critical-review]

### 9.5 Decisions with Disproportionate Future Cost

1. **Contact map database format**: Changing after release requires migration scripts and user action. Design carefully with version headers and extensibility. [Source: maintainability]
2. **Output TSV column order**: Downstream tools may parse by column index. Define schema formally and maintain backward compatibility. [Source: maintainability]
3. **MMseqs2 search parameters**: Different parameters produce different homolog sets, changing predictions. Document default parameters as part of reproducibility contract. [Source: maintainability]
4. **ONNX model conversion**: Custom TF layers must be correctly converted. Invest heavily in conversion validation tests. [Source: maintainability]

---

## 10. Testing and Validation

### 10.1 Unit Tests

| Component | Tests |
|---|---|
| `seq2onehot` | Correctness for all amino acid characters + edge cases (unknown chars, empty string) |
| Contact map I/O | Verify `.npz`, `.pdb`, `.pdb.gz` parsing matches original; sparse format roundtrip |
| Contact map transfer | Known template → known query → verify transferred map; edge cases (0% identity, 100% identity, single-residue insertions) |
| Length bucketing | Correct grouping, padding, and result reassembly |
| Batched inference | Output matches serial inference within tolerance (±0.001) |
| CLI argument parsing | All subcommands, defaults, error messages |
| Config parsing | CLI args + env vars + file merging via Pydantic |
| Output formatters | TSV/JSON/GFF3/GAF schema compliance |
| Input validation | Sequence length limits, character validation, FASTA format |
| Checksum verification | Model integrity verification on load |

### 10.2 Integration Tests

- **End-to-end round-trip**: Run full pipeline on 1000 proteins (sampled to cover edge cases: very short <50 aa, very long >2000 aa, multi-domain, disordered regions, non-standard amino acids) with known structures and GO annotations. Verify output matches original DeepFRI within tolerance (±0.001 score). [Source: critical-review]
- **Tier fallback chain**: Test proteins designed to exercise each tier (Tier 1 → Tier 2 → Tier 3), verifying correct routing
- **Scale test**: Process 10K-protein subset of UHGP end-to-end; verify completion, memory usage <16 GB, output integrity, and linear scaling [Source: performance]
- **Resume test**: Interrupt a run mid-batch, restart with `--resume`, verify complete output
- **Backend parity**: ONNX vs TF predictions should be numerically close (max absolute difference < 1e-5) [Source: maintainability]
- **Biologist workflow test**: Simulate `pip install && deepfri setup --db lite && deepfri predict -i test.fasta -o out/` in a clean Docker container as CI. [Source: critical-review]

### 10.3 Accuracy Validation

- **Reproduce original results**: Reproduce Table 1 from the DeepFRI Nature Communications paper (Fmax scores on test set)
- **CAFA benchmark**: Compute Fmax, Smin, and AUPR on CAFA3/CAFA4 targets per ontology
- **Tier 2 calibration**: For 1000 proteins with known structures, compute predictions using both true structure (Tier 1) and homolog's structure (Tier 2). Measure AUPR degradation as function of template identity. Establish minimum acceptable threshold. [Source: critical-review]
- **Cross-tool comparison**: Compare against EggNOG-mapper and InterProScan on same protein set — not for accuracy comparison but to verify coverage and identify systematic disagreements [Source: security]
- **Regression testing**: Store predictions for 100 fixed proteins as reference. Every code change must reproduce within numerical tolerance.
- **Expected performance** (from DeepFRI paper):
  - GCN with contact map: Fmax ~0.55-0.65 (MF), ~0.35-0.45 (BP), ~0.55-0.65 (CC)
  - CNN sequence-only: Fmax ~0.45-0.55 (MF), ~0.30-0.40 (BP), ~0.45-0.55 (CC)

### 10.4 Performance Tests

- **Throughput benchmarking**: Run on 1K, 10K, 100K protein sets. Verify linear scaling.
- **Memory profiling**: Track peak RSS for batch sizes [16, 32, 64, 128] and protein lengths [100, 500, 1000, 2000]. Ensure no OOM on 8 GB machines.
- **Contact map transfer accuracy**: Benchmark on protein pairs at 30%, 50%, 70%, 90% identity — measure contact map F1 score [Source: performance]
- **TFLite/ONNX quantization accuracy**: Benchmark against float32 on 1K proteins [Source: performance]

### 10.5 Continuous Integration

- GitHub Actions: run unit tests + integration tests on every PR
- Nightly: run scale test on 10K proteins (cloud runner)
- Model regression: if model weights are updated, automatically run validation benchmark and compare to baseline [Source: security]

---

## 11. Resource Requirements Summary

### 11.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|---|---|
| CPU | 4+ cores (any modern x86_64/ARM64) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 15-20 GB (models: ~500 MB-2 GB, lite structure DB: ~5-10 GB, working space: 3-5 GB) |
| GPU | Not required (CPU inference via ONNX Runtime or TFLite) |
| OS | Linux, macOS (Windows via WSL2) |
| Python | 3.9+ |
| Throughput | ~2-5 proteins/sec (GCN), ~5-10/sec (CNN) |
| 200K runtime | ~14-28 hours (suitable for overnight runs with `--resume`) |

### 11.2 Standard Configuration (Workstation)

| Resource | Requirement |
|---|---|
| CPU | 8-16 cores |
| RAM | 32 GB |
| Disk | 50-100 GB |
| GPU | NVIDIA GPU with 8+ GB VRAM (RTX 3080+) |
| Throughput | ~20-100 proteins/sec |
| 200K runtime | ~30-90 min |

### 11.3 Full Configuration (HPC Node)

| Resource | Requirement |
|---|---|
| CPU | 32+ cores |
| RAM | 64-128 GB |
| Disk | 100-500 GB SSD |
| GPU | 1-4× NVIDIA A100/V100 |
| Throughput | ~80-500 proteins/sec |
| 200K runtime | ~7-45 min |

### 11.4 Storage Budget for UHGP 200K

| Component | Size |
|---|---|
| Input FASTA | ~200 MB |
| Model weights (4 ontologies × 2 model types) | ~500 MB |
| Structure DB (standard, pre-computed contact maps) | ~50 GB |
| MMseqs2 sequence database (clustered) | ~50 GB |
| Contact maps (sparse, 200K proteins) | ~9 GB |
| Output predictions (TSV, all ontologies) | ~200-500 MB |
| GradCAM saliency maps (if requested) | ~20 GB |
| Working space | ~2-5 GB |
| **Total working space (standard DB)** | **~130 GB** |
| **Total working space (lite DB)** | **~35 GB** |

---

## 12. Implementation Roadmap

### Phase 1 — Core Pipeline (Weeks 1-3)

**Goal**: Working batched prediction from FASTA, sequence-only (CNN model).

1. Set up project structure with `pyproject.toml`, `src/` layout, CI
2. **Week 1 priority**: Prototype batched inference AND test ONNX conversion of actual GCN/CNN models — benchmark on 1K proteins to validate performance assumptions and conversion feasibility [Source: critical-review]
3. Implement `cli.py` with `predict` subcommand (Click)
4. Port FASTA loading from `utils.py:load_FASTA`
5. Implement `batch_predictor.py` with length bucketing
6. Implement ONNX backend for CPU inference
7. Implement streaming CSV/TSV output writer
8. GPU/CPU auto-configuration
9. Unit tests for all components

**Deliverable**: `deepfri predict -i proteins.fasta -o results/ --ontology mf` works for sequence-only prediction at >5× throughput improvement.

### Phase 2 — Structure Resolution (Weeks 3-5)

**Goal**: Three-tier structure resolution pipeline.

1. Build MMseqs2-based homology search pipeline
2. Implement contact map transfer algorithm with alignment correction
3. Create local structure database builder (`setup`)
4. Three-tier routing logic with fallback
5. **Run identity threshold calibration study** — measure empirical hit rates and accuracy as function of template identity [Source: critical-review]
6. **Run empirical AFDB hit rate measurement** — search UHGP sequences against AFDB/PDB with MMseqs2 to measure actual Tier 1/2/3 distribution before finalizing architecture assumptions. AFDB coverage of gut microbiome proteins may be lower than assumed (~15% rather than 30%) since UHGP contains many proteins from uncultured organisms not in UniProt. [Source: critical-review]
7. Sparse contact map format and database
8. Validation against known structures

**Deliverable**: `deepfri predict` uses structural homologs when available, falls back to CNN.

### Phase 3 — Performance Optimization (Weeks 5-7)

**Goal**: Meet all throughput targets.

1. XLA compilation and mixed precision for GPU
2. TFLite conversion for CPU optimization
3. Multi-process data loading pipeline
4. Checkpoint/resume capability
5. `--memory-limit` and resource guards
6. Performance benchmarking on minimal/standard/full hardware

**Deliverable**: Meets all throughput targets from Section 4.9.

### Phase 4 — Interpretability & Integration (Weeks 7-9)

**Goal**: Full-featured pipeline with interpretable outputs and workflow integration.

1. Selective batched GradCAM computation
2. Domain overlay with Pfam via pyhmmer
3. Confidence calibration (Platt scaling, per-term thresholds)
4. Biological narrative reports (`explain` subcommand)
5. GFF3, GAF output formats
6. EggNOG-mapper merge command
7. Nextflow/Snakemake example modules
8. Docker/Singularity containers
9. Security hardening (input validation, checksum verification, safe loading)

**Deliverable**: Full pipeline with interpretability, workflow integration, and security.

### Phase 5 — Validation & Release (Weeks 9-10)

**Goal**: Production-ready release.

1. CAFA benchmark validation
2. Full UHGP 200K benchmark
3. Cross-tool comparison (EggNOG-mapper, InterProScan)
4. **Beta testing with 2-3 microbiome researchers** — share CLI design doc in Week 1 for early feedback [Source: critical-review]
5. Documentation and tutorials
6. Bioconda recipe
7. PyPI release

**Deliverable**: Production-ready v1.0 with validated performance.

### Phase 6 — Extensions (Post-release)

- ESM-2 language model integration (Tier 2.5 contact prediction)
- Galaxy wrapper
- PPI extension research prototype
- Protein fragment handling evaluation

### Dependency Graph

```
Phase 1 (Core) ──────────────────────► Sequence-only predictions (MVP)
   │
   ▼
Phase 2 (Structure) ────────────────► Structure-aware predictions
   │
   ├──────────────────────────┐
   ▼                          ▼
Phase 3 (Performance)    Phase 4 (Interpret + Integrate)  [can run in parallel]
   │                          │
   └──────────┬───────────────┘
              ▼
Phase 5 (Validation + Release) ─────► v1.0
```

---

## 12.1 Summary of Key Technical Decisions

| Decision | Choice | Rationale |
|---|---|---|
| Default inference runtime | ONNX Runtime (CPU), TensorFlow (GPU) | No GPU dependency for default install; 2-5× faster CPU inference; smaller footprint |
| Structure resolution primary | MMseqs2 → pre-built contact DB | Fast, scalable, CPU-only, ~70-80% coverage of UHGP |
| Contact prediction fallback | CNN sequence-only (v1); ESM-2 (future) | Avoid heavy ESM dependency in v1; CNN already in codebase |
| Identity threshold (Tier 2/3) | 30% (configurable, empirically validated) | Conservative default; calibration study in Phase 2 |
| CLI framework | Click | Composable subcommands, auto-generated help, bioinformatics community standard |
| Config management | Pydantic BaseSettings | Type-safe, multi-source (CLI/env/file), self-documenting |
| Build system | pyproject.toml (PEP 621) | Modern Python standard, works with pip/build/setuptools |
| Test framework | pytest with markers | Standard, fast, good fixture/parametrize support |
| Contact DB format | Custom indexed binary + zstd (or scipy sparse) | Fast random access, compact, no external DB dependency |
| Checkpoint format | JSON file with progress state | Simple, human-readable, debuggable |
| Primary distribution | PyPI + Bioconda | Covers pip users and conda-native bioinformatics community |
| Saliency method | GradCAM (existing, optimized) | Already in codebase; validated with perturbation analysis |

[Source: maintainability]

---

## 13. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| ONNX conversion fails for custom GCN layers | Medium | High (CPU perf story) | Test in Week 1; fallback to TFLite or TF-CPU |
| AFDB coverage of gut microbiome proteins <20% | Medium | Medium (more Tier 3) | Measure empirically early; system still works |
| Memory OOM on laptops with 8 GB RAM | High | High (unusable) | Streaming output, per-batch processing, `--memory-limit` |
| GradCAM unfaithful for GCN architecture | Medium | Medium (trust) | Perturbation validation; consider integrated gradients |
| MMseqs2 binary unavailable on some platforms | Medium | High (broken install) | `--no-structures` fallback; Docker images; Bioconda |
| 10-week timeline slips | High | Medium (delayed) | Phase 1 MVP is self-contained and useful |
| Tier 2 homology transfer produces noisy predictions | Medium | Medium (accuracy) | Calibration curve; conservative identity threshold |
| TFLite quantization causes unacceptable accuracy loss | Low | High (CPU perf) | Benchmark early; fall back to float16 |
| TensorFlow version conflicts | High | High (blocks install) | ONNX Runtime as default; Docker as escape hatch |
| Contact map database format lock-in | Low | High (migration cost) | Version headers; extensible format; design carefully upfront |
| Model weights contain training data memorization | Low | Low (GCN compression) | Document training data sources (publicly available PDB/UniProt only) [Source: security] |

---

## 14. What This Plan Does NOT Address (Honest Gaps)

1. **Retraining the model**: This plan uses existing pre-trained DeepFRI weights. A better model (trained on ESM-2 embeddings, larger dataset, CAFA5 benchmarks) would improve all predictions. But retraining is a research project, not an engineering project. [Source: critical-review]

2. **Protein-level confidence calibration**: DeepFRI scores are not calibrated probabilities. A score of 0.8 does not mean 80% correctness. Platt scaling is included (Section 6.2) but requires a validation set that may not fully represent metagenomics diversity. [Source: critical-review]

3. **Handling protein fragments**: Metagenomic proteins are often incomplete (truncated by assembly errors or spanning contig boundaries). The GCN model has never been evaluated on fragments. Prediction accuracy on fragments is unknown and could be poor — partial contact maps from truncated sequences may confuse the GCN. **Mitigation path**: (a) Evaluate prediction accuracy on artificially truncated proteins from the test set (remove 10%, 20%, 50% of sequence) to characterize degradation. (b) Flag proteins below a minimum length threshold (e.g., <50 residues) as low-confidence. (c) For the CNN fallback, short fragments may still produce useful predictions since 1D convolution can operate on partial sequences. (d) Consider training a fragment-aware model variant in a future version. [Source: critical-review]

4. **Taxonomic context**: Function prediction benefits from knowing the organism of origin. DeepFRI ignores taxonomy entirely. A future extension could weight predictions by taxonomic priors from GTDB-Tk. [Source: critical-review]

5. **Real-time database updates**: As new structures appear in AFDB/PDB, the structure database becomes stale. A versioned update mechanism (`deepfri db update`) is sketched but not fully designed.

6. **Windows native support**: Windows via WSL2 is a second-class experience with I/O penalties. Native Windows build via conda-forge is low priority but not addressed. [Source: critical-review]
