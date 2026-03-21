# Merged Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

### Executive Summary

This plan transforms DeepFRI from a single-protein analysis tool into a production-grade metagenomics annotation pipeline capable of processing 200K+ proteins from the UHGP catalog. The design addresses six core limitations: structure dependency, inference speed, memory management, usability, interpretability, and workflow integration. The architecture is grounded in the actual DeepFRI codebase — its TensorFlow GCN model accepting adjacency matrices and 26-dimensional one-hot sequence encodings, its sequential prediction loops, and its existing GradCAM interpretability machinery. Every architectural decision is evaluated for both laptop (no GPU, 8 GB RAM) and HPC (multi-GPU, 128+ GB RAM) deployment targets.

---

## 1. Codebase Analysis and Bottleneck Identification

### 1.1 Current Architecture

From examining the DeepFRI source code:

**Model architecture** (`deepfrier/DeepFRI.py`):
- Two input branches: `input_cmap` (adjacency matrix, shape `[None, None]`) and `input_seq` (one-hot encoded sequence, shape `[None, 26]`)
- Optional LSTM language model embeddings concatenated with amino acid embeddings
- Graph convolution layers (6 variants: `GraphConv`, `MultiGraphConv`, `SAGEConv`, `ChebConv`, `GAT`, `NoGraphConv`) operating on contact map + features
- `SumPooling` → Dense → `FuncPredictor` (2-class softmax per GO term)
- Separate CNN model (`DeepCNN.py`) for sequence-only prediction using 1D convolutions

**Prediction pipeline** (`deepfrier/Predictor.py`):
- Proteins processed **one at a time** in a Python for-loop (lines 142-153, 163-174, 184-196)
- Each prediction calls `self.model([A, S], training=False)` individually — no batching
- Contact maps loaded from PDB files via BioPython's `PDBParser`, computing full pairwise C-alpha distances with nested Python loops (`utils.py:load_predicted_PDB`, lines 22-26) — O(n²) in pure Python
- All results accumulated in memory (`self.Y_hat`, `self.data`, `self.prot2goterms`)
- GradCAM saliency computed per-protein, per-GO-term — also unbatched

### 1.2 Quantified Bottlenecks

| Bottleneck | Location | Impact at 200K scale |
|---|---|---|
| Sequential prediction loop | `Predictor.py:142-153` | 200K individual TF session calls |
| PDB parsing with nested Python loops | `utils.py:22-26` | O(n²) per protein in pure Python |
| Full adjacency matrix in memory | `Predictor.py:_load_cmap` | 1200×1200 float64 = ~11.5 MB per protein |
| All results held in memory | `Predictor.Y_hat` | 200K × ~1500 GO terms × float64 = ~2.4 GB |
| All inputs stored for GradCAM | `Predictor.data[chain]` | Stores contact maps + sequences for all proteins — infeasible at scale |
| Pinned TF 2.3 GPU requirement | `setup.py` | Prevents CPU-only / modern GPU usage |
| Flat 0.1 threshold | `Predictor.py:70` | `self.thresh = 0.1*np.ones(len(self.goterms))` produces many low-confidence predictions |

**Rationale for addressing these**: The sequential loop and in-memory accumulation are the primary blockers. A 200K protein run would require ~50 GB RAM just for `self.data` storage and take weeks of wall time without batching.

---

## 2. Architecture for Handling Proteins Without Known 3D Structures

### 2.1 The Structure Gap Problem

The GCN model requires a contact map (adjacency matrix from 3D structure). For 200K metagenomic proteins, most lack experimental structures. Computing AlphaFold2/ESMFold structures for all 200K is prohibitively expensive (~2-5 min per protein on GPU = ~280-700 GPU-hours).

### 2.2 Three-Tier Structure Resolution Strategy

**Tier 1: Direct structure lookup (~15-25% of UHGP proteins)**
- Search query sequences against AFDB (~215M entries) and PDB using MMseqs2 with ≥90% sequence identity and ≥80% coverage.
- For hits: retrieve the pre-computed contact map and feed to GCN model.
- Why MMseqs2 over BLAST: 100-1000x faster, critical at 200K scale.

**Tier 2: Homology-based contact map transfer (~40-50% of proteins)**
- For proteins with moderate sequence identity hits (30-90%) in AFDB/PDB/SWISS-MODEL Repository: use the homolog's structure as a template.
- Generate contact map from the template structure, aligned to the query sequence using the MMseqs2 alignment.
- Residues in the query with no template coverage receive zero entries in the contact map (treated as isolated nodes in the graph).
- **Key insight**: The GCN architecture is robust to imperfect contact maps because (a) the model has an LSTM language model branch that encodes sequence information independently, and (b) graph convolution layers propagate information from connected residues, so partial maps still provide useful structural context.
- Filter alignments by E-value (<1e-10) and alignment quality metrics. For multi-domain proteins, consider per-domain alignment using Pfam domain boundaries. [Source: critical-review]

**Tier 3: Sequence-only CNN fallback (~25-35% of proteins)**
- The codebase already supports a CNN model (`DeepCNN.py`) that operates on sequence alone.
- The `predict.py` script routes to CNN when `--seq` or `--fasta_fn` is used.
- Predictions are flagged with `structure_source: "sequence_only"` so users know the evidence basis.

### 2.3 Contact Map Transfer Algorithm

```
Input FASTA (200K sequences)
    │
    ▼
MMseqs2 search against AFDB + PDB (clustered DB)
    │
    ├── ≥90% identity → Tier 1: Direct structure fetch
    ├── 30-90% identity → Tier 2: Homology contact map transfer
    └── <30% identity → Tier 3: Sequence-only CNN
    │
    ▼
Contact map computation (batch, parallel)
    │
    ▼
DeepFRI GCN/CNN inference (batched)
```

**MMseqs2 search performance target**: 200K queries against 1.2M structure DB targets should complete in <30 minutes on 8 CPU cores. Contact map transfer adds ~0.05 sec/protein = ~2.8 hours single-threaded, ~21 minutes on 8 cores. [Source: performance]

**Contact map alignment correction:**
1. Perform pairwise sequence alignment (query → template) from MMseqs2 output
2. For aligned positions: copy distance values from template distance matrix
3. For insertions in query: set distances to neighboring residues to 3.8Å (typical Cα-Cα peptide bond distance) and all others to the incomparable pair sentinel value
4. Apply the existing thresholding: `A = np.double(D < cmap_thresh)` with `cmap_thresh=10.0`
5. Store as `.npz` with `C_alpha` and `seqres` keys matching the expected format

### 2.4 Tier 2 Calibration Requirement

**The 30% identity threshold must be empirically validated.** Contact map accuracy degrades non-linearly with sequence divergence. At 30% identity, loop regions and domain orientations can differ dramatically.

**Mandatory validation step**: For 1000 proteins with known structures, compute predictions using both the true structure (Tier 1) and a homolog's structure (Tier 2). Measure GCN prediction AUPR as a function of template sequence identity. Publish the calibration curve. If accuracy drops sharply below a specific identity threshold, raise it and route more proteins to Tier 3. [Source: critical-review]

### 2.5 Ensemble Scoring at Tier Boundaries

When a protein falls at the Tier 2/3 boundary (weak homology, e.g., 25-35% identity):
- Run both the GCN (with transferred contact map) and the CNN (sequence-only)
- If predictions agree, confidence is high; if they disagree, flag for user review
- Provide a combined score: weighted average where the weight depends on template quality metrics (identity, coverage, pLDDT) [Source: security]

### 2.6 Risks and Mitigations

| Risk | Mitigation |
|---|---|
| AFDB coverage of gut microbial proteins may be <20% | Run the actual MMseqs2 search early in the project to measure empirical hit rates before committing. System still works — more proteins route to Tier 2/3. |
| Homology transfer assumes correct alignment | Filter by E-value and alignment quality. For multi-domain proteins, use Pfam domain boundaries. |
| Sequence-only CNN is ~5-15% lower AUPR than GCN | Flag Tier 3 predictions with lower confidence. Consider ESM-2 embedding replacement (see Section 10). |
| Contact map transfer at low identity produces noise | Calibration curve (Section 2.4) determines safe threshold empirically. |

---

## 3. Structure Database Design

### 3.1 Pre-built Structure Database

Rather than predicting structures de novo, build a searchable index of all existing structures. This transforms the problem from "predict structures" to "search structures" — a database lookup that scales linearly.

**Database components:**
1. **AFDB clustered at 50% identity** (~2.3M representative structures). Extract C-alpha distance matrices.
2. **PDB structures** (~200K chains) with pre-computed distance matrices.
3. **SWISS-MODEL Repository** homology models (~1M models).
4. **MMseqs2 sequence database** built from all indexed structures for sub-second searches.

### 3.2 Storage Format: LMDB

Use LMDB for the contact map database. **Rationale**: LMDB provides fast random-access reads, memory-mapped I/O, concurrent readers, and is well-suited for the access pattern (many random reads during Tier 1/2 resolution). [Source: security]

**Storage optimization:**
- Store contact maps as **sparse binary matrices** (thresholded at 10Å). A typical 300-residue protein has ~5% non-zero entries. Sparse storage: ~0.5-2 KB per protein compressed (vs. 720 KB dense).
- Use `scipy.sparse` CSR format serialized with zstd compression.
- Storage estimate: 200K contact maps ≈ 0.5-2 GB. Full AFDB representatives ≈ 5-50 GB depending on subset.

**Database format versioning**: Include a version header in the LMDB metadata. The resolver reads the format version and adapts. **Rationale**: Changing this format after release requires migration scripts and user action — this is a decision with disproportionate future cost that must be designed carefully upfront. [Source: maintainability]

### 3.3 Tiered Database Sizes

| Tier | Contents | Size | Target User |
|---|---|---|---|
| `lite` | PDB structures only | ~5 GB | Quick start, laptop users |
| `standard` | AFDB representatives (contact maps only) | ~50 GB | Default for workstations |
| `uhgp` | UHGP-specific pre-computed structure index | ~10 GB | UHGP-specific analysis |
| `full` | Complete AFDB + PDB + SWISS-MODEL | ~500 GB | HPC, comprehensive analysis |

**Rationale for tiered approach**: The 50-500 GB download is a major barrier for biologists. The `lite` tier should be the default and prominently documented. The `uhgp` tier provides a focused, reasonably-sized option for the primary use case. [Source: critical-review]

### 3.4 Risks

| Risk | Mitigation |
|---|---|
| 500 GB full database too large for laptops | Tiered sizes; `lite` as default; `--remote` mode queries AFDB REST API per-protein (slower, suitable for small batches) |
| Pre-computing duplicates Foldseek effort | Foldseek requires query structures (chicken-and-egg). Sequence-based MMseqs2 search is the correct first step. |
| Database becomes stale as new structures appear | Versioned DB with `deepfri db update` command. Quarterly update schedule. |

---

## 4. Inference Optimization for 200K+ Proteins

### 4.1 Batched Inference with Length Bucketing

**Strategy**: Group proteins by sequence length into buckets, pad within each bucket, and process as true batches.

**Bucket boundaries with memory budgets:**

| Bucket (residues) | Batch Size | Contact Map/Protein | Batch Memory |
|---|---|---|---|
| 0-200 | 64 | 200×200×4 = 160 KB | ~10 MB |
| 200-400 | 32 | 400×400×4 = 640 KB | ~20 MB |
| 400-600 | 16 | 600×600×4 = 1.4 MB | ~23 MB |
| 600-800 | 8 | 800×800×4 = 2.5 MB | ~20 MB |
| 800-1000 | 4 | 1000×1000×4 = 4 MB | ~16 MB |
| 1000-1200 | 2 | 1200×1200×4 = 5.8 MB | ~12 MB |

**GPU memory budget**: Keep total batch memory under 4 GB alongside the model (~200 MB). Any GPU with ≥4 GB VRAM is sufficient. [Source: performance]

**Load balancing**: Use round-robin assignment to workers after sorting by length, so each worker gets a mix of lengths and runtimes are balanced. [Source: critical-review]

**Implementation pseudocode** — replaces the sequential loop in `Predictor.py:142-153`: [Source: performance]

```python
BUCKET_BOUNDARIES = [200, 400, 600, 800, 1000, 1200]

def create_length_buckets(proteins):
    buckets = defaultdict(list)
    for p in proteins:
        bucket = next(b for b in BUCKET_BOUNDARIES if p.length <= b)
        buckets[bucket].append(p)
    return buckets

def batched_predict(model, buckets, batch_sizes, output_writer):
    for pad_len, proteins in buckets.items():
        batch_size = batch_sizes[pad_len]
        for batch in chunked(proteins, batch_size):
            # Pad and stack contact maps and sequences
            A_batch = np.zeros((len(batch), pad_len, pad_len))
            S_batch = np.zeros((len(batch), pad_len, 26))
            for i, p in enumerate(batch):
                A_batch[i, :p.L, :p.L] = p.contact_map
                S_batch[i, :p.L, :] = seq2onehot(p.sequence)
            # Single batched forward pass (replaces per-protein loop)
            Y_batch = model([A_batch, S_batch], training=False).numpy()[:, :, 0]
            # Stream results to disk — never accumulate
            output_writer.write_batch(batch, Y_batch)
```

**Alternative: tf.data pipeline** for async data loading with prefetch: [Source: critical-review]

```python
dataset = tf.data.Dataset.from_generator(
    contact_map_generator,  # yields (A_sparse, S, metadata)
    output_signature=...
)
dataset = dataset.map(preprocess_fn, num_parallel_calls=tf.data.AUTOTUNE)
dataset = dataset.padded_batch(batch_size, padded_shapes=...)
dataset = dataset.prefetch(tf.data.AUTOTUNE)
```

### 4.2 Memory-Efficient Streaming Output

Replace the current approach of accumulating all results in `self.Y_hat`, `self.prot2goterms`, and `self.data`:

1. **Stream predictions to disk** as each batch completes (CSV/TSV append). Never accumulate all results.
2. **Only retain `self.data`** for proteins needing GradCAM (typically a small subset).
3. **Memory budget target**: <4 GB RAM for CPU mode, <8 GB GPU memory for GPU mode.
4. **Checkpoint/resume**: Write a checkpoint file after every N proteins (default: 1000). On restart with `--resume`, skip already-processed proteins. Each protein's result is written atomically.

**Memory reduction**: From ~50 GB (200K proteins × full state) to <2 GB working memory.

### 4.3 Multi-Process Pipeline Architecture

```
Stage 1: Data Loading     Stage 2: Inference      Stage 3: Output
(CPU, N workers)          (GPU or CPU)            (CPU, 1 writer)
    │                         │                        │
    ├─ Load/transfer cmap ┐   │                        │
    ├─ Build contact map ─┤   │                        │
    ├─ One-hot encode ────┘   │                        │
    │                    ▼    │                        │
    │              Padded batch                        │
    │                    │    │                        │
    │                    ▼    │                        │
    │              Model inference ──────────────► Write TSV/JSON
```

- Use `multiprocessing.Queue` with 2-4 data loading workers (not threading — GIL avoidance)
- Pre-fetch 2 batches ahead to keep GPU saturated
- I/O-bound stages run on CPU while inference runs on GPU

### 4.4 Hardware Auto-Detection and Runtime Configuration [Source: performance]

```python
import tensorflow as tf

def configure_runtime() -> RuntimeConfig:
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

**Disk I/O throughput requirements** [Source: performance]:
- Loading 200K `.npz` files (average 150 KB each) = ~30 GB total reads
- On SSD (500 MB/s read): ~60 seconds for sequential reads
- On HDD (100 MB/s read): ~5 minutes — acceptable since inference is slower
- **Conclusion**: Disk I/O is not the bottleneck; inference is. SSD is recommended but not required.

**Memory utilization profile**:
- Base: TensorFlow + model weights = ~1.5 GB
- Per-batch working memory: 10-23 MB depending on bucket (see table above)
- MMseqs2 index in memory: ~2 GB
- Contact map cache (if enabled): up to 10 GB for frequently accessed templates
- **Total recommended**: 8 GB minimum, 16 GB comfortable, 32 GB+ for full caching

### 4.5 TensorFlow Modernization

| Optimization | Benefit | Applicability |
|---|---|---|
| Convert `.hdf5` → SavedModel format | Faster loading, TF-Serving compatible | All deployments |
| XLA compilation (`jit_compile=True`) | 2-3× speedup on GPU | GPU deployments |
| Mixed precision (`mixed_float16`) | ~1.5-2× throughput on Tensor Core GPUs | RTX 3000+, A100, V100 |
| ONNX Runtime conversion | 2-5× CPU speedup, smaller footprint (~50 MB vs ~500 MB) | CPU-only deployments |
| TFLite INT8 quantization | 3-5× CPU speedup | CPU-only, if ONNX fails |

**Backend selection strategy:**
1. Test ONNX conversion of the actual trained model in Week 1 (custom GCN layers `MultiGraphConv`, `GAT`, `ChebConv` may not convert cleanly).
2. If ONNX works: use as default CPU backend. Validate numerical equivalence (max absolute difference < 1e-5) on 100+ test proteins.
3. If ONNX fails: fall back to TFLite, then to TensorFlow CPU inference.
4. GPU path: keep TensorFlow (updated to 2.15+) with XLA and mixed precision.

Abstract behind a `ModelBackend` interface: [Source: maintainability]

```python
class ModelBackend(Protocol):
    def predict_batch(self, contact_maps: np.ndarray, sequences: np.ndarray) -> np.ndarray:
        ...

class ONNXBackend(ModelBackend): ...
class TensorFlowBackend(ModelBackend): ...
```

**Rationale for Protocol abstraction**: Decouples pipeline logic from inference framework. Allows testing pipeline with a mock backend. Costs almost nothing to implement.

### 4.6 Performance Targets

| Configuration | Hardware | Throughput | Total Time (200K) |
|---|---|---|---|
| Minimal | Laptop, 4-8 cores, no GPU, 8-16 GB RAM | ~5 proteins/sec (CNN), ~2/sec (GCN) | ~14-28 hours |
| Standard | Workstation, 8-16 cores, 1 GPU (RTX 3080), 32-64 GB RAM | ~50-100 proteins/sec | ~33-60 minutes |
| Full | HPC node, 32-64 cores, 1-4 GPUs (A100), 128+ GB RAM | ~200-800 proteins/sec | ~4-15 minutes |

**Breakdown for "Minimal" estimate** (validation required in Week 1):
- Contact map loading + preprocessing: ~50 ms/protein (sparse format)
- Model forward pass (CPU, ONNX/TFLite, batch=8-32): ~5-150 ms/protein depending on backend
- Bottleneck: GCN inference on CPU (dense matrix multiplications on L×L adjacency matrices)
- Total per-protein: ~55-200 ms
- With 4-8 cores at ~30% efficiency (memory bandwidth limited): ~5 proteins/sec aggregate

**Critical caveat**: The "Minimal" throughput of 14-28 hours assumes ONNX/TFLite achieves significant speedup. If custom GCN ops fail to convert, TF-native CPU inference could be ~2× slower (28-56 hours). Test this in Week 1 before committing to public claims. [Source: critical-review]

### 4.7 Scalability Ceiling Analysis [Source: performance]

| Component | Ceiling | Mitigation |
|---|---|---|
| MMseqs2 search | ~10M queries/hour on 32 cores; index must fit in RAM | Shard database for >100M targets |
| Contact map storage | 200K × 150KB avg = 30GB | Compress with zstd; compute on-the-fly for Tier 2 |
| TF model loading | ~5 sec per model (up to 8 models) | Load all models once at startup |
| GradCAM memory | ~100MB per computation for 1200-residue protein | Process saliency in separate pass; limit concurrent computations |
| Python GIL | Limits CPU parallelism for data loading | Use `multiprocessing` (not `threading`) |
| Single-GPU throughput | ~200 proteins/sec ceiling | Multi-GPU or partition input across GPU jobs |
| Output file size | 200K × 1500 GO terms = very large files | Stream output; only write predictions above threshold |

### 4.8 Degradation Scenarios [Source: performance]

**Under peak load (1M+ proteins on minimal hardware):**
- MMseqs2 index may exceed RAM → fall back to disk-based search (10× slower)
- Contact map cache fills disk → implement LRU eviction policy
- Checkpoint file becomes large → use SQLite instead of flat file

**Failure modes with automatic recovery:**
- GPU out-of-memory → automatic batch size reduction (halve and retry, down to batch_size=1)
- Corrupted PDB file → skip with warning, continue processing
- Disk full → check available space before starting; fail early with actionable message

---

## 5. CLI and Packaging Design

### 5.1 Design Philosophy

Target user: a microbiome researcher who uses `conda install` and expects a single command to annotate a FASTA file. The tool must work like EggNOG-mapper or Prokka — minimal configuration, sensible defaults, clear output.

### 5.2 CLI Interface

```bash
# Install
pip install deepfri-scale

# One-time setup: download models + structure database
deepfri setup --db lite        # "lite" (5 GB, default), "standard" (50 GB), "uhgp" (10 GB), "full" (500 GB)

# Basic usage — biologist-friendly (zero config beyond setup)
deepfri predict -i proteins.fasta -o results/ --ontology mf bp cc

# Advanced usage — bioinformatician
deepfri predict -i proteins.fasta -o results/ \
    --ontology mf \
    --structure-db /path/to/custom/db \
    --min-identity 0.3 \
    --batch-size auto \
    --workers 8 \
    --device gpu \
    --saliency --saliency-top 5 \
    --output-format tsv gff3 \
    --resume

# Sequence-only mode (no external dependencies needed)
deepfri predict -i proteins.fasta -o results/ --no-structure

# Database management
deepfri db update          # Update structure DB
deepfri db info            # Show database stats

# Inspect/explain results
deepfri explain --predictions results/predictions.tsv --protein UHGP-12345
deepfri report results/    # Generate HTML summary

# Self-test
deepfri validate           # Run on bundled test proteins
```

**Subcommands:**

| Command | Purpose |
|---|---|
| `predict` | Main annotation pipeline |
| `setup` | Download models and databases |
| `db` | Database management (update, info, build) |
| `explain` | Detailed interpretability report for specific proteins |
| `report` | HTML summary with interactive plots |
| `validate` | Self-test on bundled test proteins |
| `convert` | Convert between output formats |

### 5.3 Key UX Decisions with Rationale

1. **Auto-detect hardware**: Probe for GPU, available RAM, and CPU count at startup. Set batch size and worker count automatically. User can override. **Rationale**: Biologists should never need to tune ML parameters.

2. **Progress bar**: Use `rich` for formatted progress showing: proteins processed, current tier breakdown, throughput, ETA. **Rationale**: Multi-hour runs need feedback.

3. **Resumability**: Checkpoint after each batch. `--resume` picks up where it left off. **Rationale**: Essential for overnight laptop runs.

4. **Default output format**: TSV (not CSV or JSON). Columns: `protein_id`, `go_term`, `go_name`, `score`, `ontology`, `structure_source`, `confidence_tier`. **Rationale**: Compatible with Unix pipelines and bioinformatics tools.

5. **Model download**: On first run, download from GitHub Release or Zenodo via HTTPS with certificate validation. Cache in `~/.deepfri-scale/models/`. Verify SHA256 checksum on every load (not just download). **Rationale**: Integrity verification on every load catches corruption or tampering. HTTPS with cert validation prevents MITM during download. [Source: security]

6. **`--no-structure` mode**: Skips Tier 1/2 entirely, runs purely sequence-based CNN. Works with zero external dependencies. **Rationale**: Guarantees the tool works out-of-the-box even if MMseqs2 install fails. [Source: critical-review]

7. **`--private` flag**: Sets 0600 permissions on all output files. **Rationale**: Clinical metagenomics may involve patient-derived data. [Source: security]

### 5.4 Configuration Management

Use Pydantic `BaseSettings` for multi-source configuration: [Source: maintainability]

```
Priority: CLI flags > Environment variables > Project config (deepfri.yaml) > User config (~/.deepfri-scale/config.yaml) > Defaults
```

```python
class DeepFRIConfig(BaseSettings):
    model_dir: Path = Path("~/.deepfri-scale/models")
    structure_db: Optional[Path] = None
    min_identity: float = 0.3
    min_coverage: float = 0.8
    batch_size: Union[int, Literal["auto"]] = "auto"
    workers: int = Field(default_factory=lambda: os.cpu_count() // 2)
    device: Literal["cpu", "gpu", "auto"] = "auto"
    memory_limit: Optional[str] = None  # e.g., "8G"
```

**Rationale**: Pydantic provides type-safe, validating config with multi-source support and auto-generated documentation.

### 5.5 Packaging and Dependencies

```toml
[project]
name = "deepfri-scale"
requires-python = ">=3.9"
dependencies = [
    "numpy>=1.24",
    "biopython>=1.81",
    "click>=8.0",
    "pydantic>=2.0",
    "rich>=12.0",
    "tqdm>=4.60",
    "onnxruntime>=1.15",
]

[project.optional-dependencies]
gpu = ["tensorflow>=2.15", "onnxruntime-gpu>=1.15"]
esm = ["fair-esm>=2.0"]
full = ["deepfri-scale[gpu,esm]"]

[project.scripts]
deepfri = "deepfri_scale.cli:main"
```

**External tool dependency**: MMseqs2 must be on `$PATH`. Strategy:
- Detect system MMseqs2 at runtime; if missing, provide installation instructions.
- Available via conda (`conda install -c bioconda mmseqs2`) or as a static binary.
- `--no-structure` mode works without MMseqs2.
- Docker/Singularity images bundle everything.

**Distribution channels:**
- PyPI: `pip install deepfri-scale`
- Bioconda: `conda install -c bioconda deepfri-scale` (with MMseqs2 as auto-dependency — primary for target users)
- Docker: `ghcr.io/org/deepfri-scale:latest`
- Singularity/Apptainer: `.sif` image for HPC

### 5.6 Error Handling and Graceful Degradation

- **Input validation**: Check FASTA format before starting. Reject sequences >10,000 residues (would create 100M-element contact maps). Warn on non-standard amino acids. [Source: security]
- **Graceful degradation**: GPU requested but unavailable → fall back to CPU with warning. MMseqs2 missing → skip Tier 1/2, use CNN-only with warning.
- **Logging**: Structured logging via `logging` module (not `print`). `--quiet` (errors only), default (progress + summary), `--verbose` (per-protein details), `--debug` (full trace).
- **Failed proteins**: Logged to `failed_proteins.tsv` with failure reason. Never silently drop proteins. [Source: security]

---

## 6. Package Structure

```
deepfri-scale/
├── pyproject.toml
├── src/
│   └── deepfri_scale/
│       ├── __init__.py
│       ├── cli.py                   # Click-based CLI entry points
│       ├── config.py                # Pydantic BaseSettings
│       ├── pipeline/
│       │   ├── __init__.py
│       │   ├── orchestrator.py      # Main pipeline coordinator
│       │   ├── parallel.py          # Multi-process producer-consumer
│       │   └── progress.py          # Progress reporting
│       ├── structure/
│       │   ├── __init__.py
│       │   ├── resolver.py          # Three-tier routing logic
│       │   ├── mmseqs.py            # MMseqs2 wrapper
│       │   ├── contact_transfer.py  # Alignment-based contact map transfer
│       │   └── contact_db.py        # LMDB contact map database I/O
│       ├── inference/
│       │   ├── __init__.py
│       │   ├── batch_predictor.py   # Batched prediction engine (reusable for any variable-length model)
│       │   ├── length_bucketing.py  # Group proteins by length (generic ML utility)
│       │   └── backends/
│       │       ├── __init__.py
│       │       ├── onnx_backend.py
│       │       └── tf_backend.py
│       ├── interpretability/
│       │   ├── __init__.py
│       │   ├── gradcam.py           # Batched GradCAM (requires TF)
│       │   ├── residue_annotation.py # Map saliency to domains/sites
│       │   └── report.py           # Human-readable + HTML reports
│       ├── io/
│       │   ├── __init__.py
│       │   ├── fasta.py            # FASTA I/O
│       │   ├── writers.py          # Streaming CSV/TSV/JSON/GFF3
│       │   └── contact_map.py      # Contact map serialization
│       └── models/
│           ├── __init__.py
│           ├── loader.py           # Model loading + conversion
│           └── registry.py         # Model version management + SHA256 verification
├── tests/
│   ├── unit/
│   ├── integration/
│   ├── validation/
│   └── fixtures/
└── models/                         # Downloaded model artifacts (not in repo)
```

---

## 7. Typed Interface Contracts [Source: maintainability]

Modules communicate via typed dataclasses with clear API boundaries:

```python
# Structure Resolver → Inference Engine
@dataclass
class ResolvedProtein:
    protein_id: str
    sequence: str
    contact_map: Optional[np.ndarray]   # sparse or dense adjacency matrix
    resolution_tier: Literal["direct", "homology_transfer", "sequence_only"]
    resolution_metadata: dict            # template_id, identity, coverage, pLDDT, etc.

# Inference Engine → Output Formatter
@dataclass
class Prediction:
    protein_id: str
    go_term: str
    go_name: str
    score: float
    ontology: str
    model_type: str                     # "gcn" or "cnn"
    resolution_tier: str
    resolution_metadata: dict
```

**Plugin interfaces for extensibility:**

```python
class ContactMapProvider(Protocol):
    """Interface for contact map generation strategies."""
    def get_contact_map(self, sequence: str, protein_id: str) -> Optional[np.ndarray]: ...
    def get_metadata(self) -> dict: ...

class FeatureAugmenter(Protocol):
    """Interface for adding features to graph representation (future PPI support)."""
    def augment(self, adjacency: np.ndarray, features: np.ndarray,
                context: ResolvedProtein) -> tuple[np.ndarray, np.ndarray]: ...
```

**Rationale**: Protocols cost almost nothing to implement and prevent architecture lock-in. The `FeatureAugmenter` interface enables future PPI features without restructuring.

### 7.1 Coupling Analysis [Source: maintainability]

| Component pair | Coupling type | Risk | Mitigation |
|---|---|---|---|
| StructureResolver ↔ ContactDB | Data format coupling | DB format change breaks resolver | Version the DB format; resolver reads version and adapts |
| InferenceEngine ↔ TensorFlow | Framework coupling | TF API changes break inference | ModelBackend abstraction; ONNX reduces TF surface area |
| GradCAM ↔ TensorFlow | Deep coupling | GradCAM requires TF gradient tape; cannot work with ONNX | Lazy-load TF only when saliency requested; document TF requirement for saliency |
| CLI ↔ Orchestrator | Thin (good) | Minimal | Config is a plain Pydantic model |
| OutputFormatter ↔ Prediction | Data structure coupling | Adding fields breaks formatters | Formatters ignore unknown fields |

**Highest-risk coupling**: GradCAM requires TensorFlow's gradient tape. If ONNX is the default backend, GradCAM needs a separate TF model loaded lazily. **Decision**: Lazy TF loading for saliency; saliency requires `pip install deepfri-scale[gpu]` for TF dependency.

---

## 8. Interpretability: Making GCN Predictions Biologically Meaningful

### 8.1 Multi-Level Interpretability Architecture

**Level 1: Prediction confidence with evidence tracking (always computed, zero overhead)**
- Every prediction includes: GO term, score, ontology, `structure_source` tier, template identity/coverage (Tier 2), and number of training examples for that GO term.
- Rare GO terms with few training examples flagged as lower confidence even with high model scores.
- Per-term calibrated thresholds (via Platt scaling on held-out validation set) replace the flat 0.1 threshold.

**Level 2: Domain-level attribution (computed by default for top predictions, ~10% overhead)**
- Run Pfam domain annotation on input sequences using `pyhmmer` (Python HMMER bindings, pip-installable, ~10 min for 200K proteins).
- For each predicted GO term, report which Pfam domains are present in the protein and their known functional associations: "Protein contains Pfam domain PF00069 (Protein kinase domain) at residues 45-290, which is associated with kinase activity."
- **When TF is installed and `--saliency` is requested**: overlay GradCAM residue-level saliency scores onto Pfam domain boundaries to quantify per-domain attribution: "72% of saliency signal comes from PF00069."
- **Without TF (ONNX-only default)**: domain presence and GO term correlation are still reported, providing biologically meaningful context without requiring gradient computation.
- Cross-reference with UniProt feature annotations (active sites, binding sites, catalytic residues) when available. [Source: security]
- **Rationale**: Transforms opaque scores into domain-level explanations that biologists can independently verify. Works in both ONNX-default and TF modes.

**Level 3: Comparative evidence (computed on request via `--saliency`)**
- For each prediction, find the nearest neighbor in the training set (by sequence identity).
- Report: "Prediction based on structural similarity to PDB:3E7G (67% identity), which is experimentally annotated with GO:0004672."
- Requires distributing training set PDB chain IDs and GO annotations (~5 MB compressed TSV).

**Level 4: Full residue-level GradCAM with visualization (on request via `--saliency`, requires TF)**
- Compute for top-K GO terms per protein only (default K=5).
- Output in JSON format compatible with existing `viz_gradCAM.py` script.
- Generate HTML report with interactive per-residue heatmap.
- Include PyMOL/ChimeraX scripts for 3D visualization when structure is available.

### 8.2 Confidence Calibration and Tier-Aware Scoring

| Tier | Confidence Adjustment |
|---|---|
| Tier 1 (experimental/AFDB direct) | Report raw score |
| Tier 2 (homology transfer) | Adjust by template quality: score × identity_weight |
| Tier 3 (sequence-only) | Flag as "sequence-based prediction" with lower expected precision |

- Label predictions as **High** (>0.8), **Medium** (0.5-0.8), **Low** (0.1-0.5) with clear guidance on reliability.
- GCN vs CNN agreement reported when both are available (ensemble at tier boundaries).

### 8.3 Practical Interpretability Output

```tsv
# Output: results/predictions.tsv
protein_id  go_term     score   ontology  structure_source    confidence  top_domain          domain_coverage  nearest_training_hit  training_hit_identity
UHGP_001    GO:0004672  0.92    MF        afdb_direct         high        PF00069 (Pkinase)   0.72             3E7G-A                0.67
UHGP_001    GO:0005524  0.88    MF        afdb_direct         high        PF00069 (Pkinase)   0.65             3E7G-A                0.67
UHGP_002    GO:0016787  0.45    MF        sequence_only       medium      PF00561 (Abhydro)   0.81             —                     —
```

### 8.4 Narrative Report (via `deepfri explain`)

```
Protein: UHGP-12345
Length: 342 residues
Structure source: AlphaFold DB (AF-A0A1B2C3D4, identity=67%, coverage=95%)
Model: GCN (MultiGraphConv)

Predicted Functions:
  1. GO:0005509 "calcium ion binding" (score: 0.98, HIGH confidence)
     Salient residues: 89-95, 120-128, 156-162
     Domain overlap: EF-hand domain (IPR002048) at positions 85-130
     Known homolog annotation: UniProt A0A1B2C3D4 annotated with GO:0005509 ✓

  2. GO:0046872 "metal ion binding" (score: 0.72, MEDIUM confidence)
     Salient residues: 89-95, 120-128
     Domain overlap: EF-hand domain (IPR002048)
     Note: Parent term of GO:0005509 — consistent prediction
```

### 8.5 Saliency Performance Constraints

| Mode | Proteins Processed | Overhead | TF Required? |
|---|---|---|---|
| Default (Level 1-2, domain presence only) | All 200K | ~10% (Pfam search) | No |
| Selective saliency (`--saliency`) | High-confidence predictions, top-5 GO terms | ~100 min on GPU; ~17 hours on CPU | Yes |
| On-demand (`deepfri explain`) | Specific proteins post-hoc | Per-protein, interactive | Yes |

### 8.6 Risks

| Risk | Mitigation |
|---|---|
| GradCAM may be unfaithful for GCN architecture (designed for CNNs) | Validate by perturbation analysis — mask top-K salient residues, measure prediction drop. If unfaithful, consider integrated gradients. [Source: critical-review] |
| pyhmmer/InterProScan is another dependency | `pyhmmer` is pip-installable and fast (~10 min for 200K). Only fall back to InterProScan for comprehensive annotation. [Source: critical-review] |
| Training set must be distributed for Level 3 | Store training PDB chain IDs + GO annotations as ~5 MB compressed TSV. |
| Biologists may not read interpretability output | Level 1-2 are automatic and appear in the default TSV. Level 3-4 are opt-in. [Source: critical-review] |

---

## 9. Integration with Bioinformatics Workflows

### 9.1 Output Formats

| Format | Use Case | Details |
|---|---|---|
| **TSV** (default) | Unix pipelines, bioinformatics tools | One row per (protein, GO_term) pair |
| **GFF3** | Genome annotation pipelines | Requires Prodigal GFF alongside FASTA for coordinate mapping |
| **GAF** | GO enrichment analysis (topGO, clusterProfiler, GOATOOLS) | Standard GO annotation exchange format |
| **JSON** | Programmatic consumption | Full detail including saliency maps |

**Output CSV column order**: Define the schema formally and maintain backward compatibility. Downstream tools may parse by column index — this is a decision with disproportionate future cost. [Source: maintainability]

### 9.2 Pipeline Position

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

### 9.3 Snakemake/Nextflow Integration

**Snakemake rule:**
```python
rule deepfri_predict:
    input:
        fasta="results/proteins.fasta",
        db="databases/alphafold-gut"
    output:
        tsv="results/deepfri_predictions.tsv",
        gff="results/deepfri_annotations.gff3"
    threads: 8
    resources: mem_mb=16000, gpu=1
    shell:
        "deepfri predict -i {input.fasta} -o results/ "
        "--structure-db {input.db} --workers {threads} "
        "--ontology mf bp cc --output-format tsv gff3"
```

**Nextflow DSL2 module:**
```nextflow
process DEEPFRI_PREDICT {
    container 'ghcr.io/org/deepfri-scale:latest'
    cpus params.deepfri_cpus
    memory params.deepfri_memory

    input:
    path fasta
    path structure_db

    output:
    path "*.tsv", emit: predictions
    path "*.gff3", emit: gff

    script:
    """
    deepfri predict -i ${fasta} -o . \
        --ontology mf bp cc ec \
        --structure-db ${structure_db} \
        --workers ${task.cpus} \
        --output-format tsv gff3
    """
}
```

**Recommendation**: Provide these as examples in documentation, not as maintained pipeline modules. Most bioinformaticians write their own wrappers, and maintaining official modules adds burden. [Source: critical-review]

### 9.4 Python API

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

### 9.5 Compatibility with Existing Tools

- **EggNOG-mapper**: Output columns designed to be `paste`-compatible. Consider `deepfri merge-annotations` command but keep it low-priority — most users handle merging in R/Python.
- **ProDigal/Prokka**: Accept and preserve protein IDs from gene callers.
- **InterProScan**: Accept `.tsv` output as optional input for enriched interpretability.

---

## 10. Modularity and Future Extension

### 10.1 PPI Feature Extension Path

The GCN architecture naturally extends to PPI features. **Key decision**: Intra-protein contacts and PPI features are separate inputs. Do NOT merge them into a single graph, as this would require re-training the model. Instead, PPI features should be handled by a separate model head or the `FeatureAugmenter` interface. [Source: maintainability]

Concrete extension:
1. `PPIAugmenter` extends the adjacency matrix with inter-protein edges (from STRING, IntAct)
2. The GCN input layer accepts `(None, None)` — it handles larger graphs naturally
3. PPI data is sparse for novel metagenomics proteins — most useful for model organisms

### 10.2 ESM-2 Language Model Upgrade Path

The current LSTM language model is outdated. Extension paths:

1. **Near-term (no retraining)**: Use ESM-2 embeddings as features for an improved Tier 3 sequence-only model. Train a lightweight MLP on ESM-2 embeddings to predict GO terms, replacing the CNN.
2. **Long-term (requires retraining)**: Replace the LSTM embedding branch with ESM-2 (dimension 1280 for 650M model). Improves both GCN and sequence-only accuracy.
3. **Practical constraint**: ESM-2 650M requires ~2.5 GB model weights and significant GPU memory. Use ESM-2 8M for CPU-only mode. [Source: critical-review]

### 10.3 ESM-based Contact Map Prediction (Optional Tier 2.5)

For proteins where MMseqs2 finds no structural homologs but GPU is available:
- ESM-2 can predict contact maps from single sequences in ~0.5 seconds per protein
- Only for sequences < 1000 residues (ESM memory scales quadratically)
- This is an optional enhancement — the baseline pipeline works without it via CNN fallback [Source: performance]

---

## 11. Security, Integrity, and Accountability [Source: security]

### 11.1 Threat Model

The tool processes potentially sensitive data (patient-derived metagenomics, pre-publication research) and fetches external resources.

### 11.2 Key Security Measures

| Concern | Mitigation |
|---|---|
| **Data confidentiality** | No external API calls during inference. All structure lookups against local DB. `predict` is fully offline. No telemetry. |
| **Model integrity** | SHA256 checksum verification on every model load (not just download). Checksums stored in the package. HTTPS with certificate validation for all downloads. |
| **Structure DB integrity** | Validate contact map dimensions match sequence length. Verify adjacency matrix properties (symmetric, binary after threshold). Reject maps failing sanity checks. `--db-readonly` flag for shared filesystem deployments (HPC). |
| **Dependency supply chain** | Pin dependency versions with hashes in lockfile. `pip install --require-hashes`. |
| **Safe deserialization** | Never use `pickle.load` on untrusted input. Verify model architecture matches expected layer types before loading (TF `load_model` can execute arbitrary code via Lambda layers). |
| **Temporary files** | Use `tempfile.mkdtemp()` with restrictive permissions (0700). Clean up in `finally` blocks. |
| **Clinical compliance** | `--private` flag (0600 permissions). `--audit-log` for detailed processing logs suitable for regulatory review. `--no-cache` flag prevents intermediate data persistence. Fully local processing supports GDPR compliance. |
| **Export control** | The tool uses only publicly available algorithms and data. No export-controlled components. |

### 11.3 Prediction Provenance and Accountability

Every run produces a `run_metadata.json`:
- Input file hash, parameters, software version, model checksums
- Wall time, protein count per tier, failed protein count
- Sufficient for reproducibility audit

**Failed proteins**: Always logged to `failed_proteins.tsv` with failure reason. Never silently dropped.

---

## 12. Testing and Validation

### 12.1 Test Pyramid

**Unit tests** (fast, no external dependencies):
- `seq2onehot` correctness for all amino acid characters + edge cases (unknown chars, empty string)
- Contact map transfer from alignment: known template → known query → verify transferred map
- Length bucketing: verify correct bin assignment and padding
- Output format generation: TSV/JSON/GFF3/GAF against format specifications
- Config parsing: CLI args + env vars + file merging
- Sparse contact map I/O roundtrip

**Integration tests** (require model files, ~30 sec each):
- End-to-end prediction for 100 proteins with known GO annotations
- Tier 1 → Tier 2 → Tier 3 fallback chain with proteins designed to exercise each tier
- Batch prediction correctness: compare batched vs sequential for 50 proteins (must match within tolerance)
- Checkpoint/resume: interrupt mid-run, resume, verify same output
- ONNX vs TF backend: predictions within 1e-5 absolute difference
- GradCAM: compare against original DeepFRI output on test proteins

**Validation tests** (require data, run on-demand):
- CAFA benchmark: Fmax, Smin, AUPR per ontology
- Tier 2 calibration: accuracy vs template identity for 1000 proteins
- UHGP full-scale 200K validation run with comparison to EggNOG-mapper/InterProScan
- TFLite/ONNX quantization accuracy loss measurement

**Performance tests**:
- Throughput on 1K, 10K, 100K proteins: verify linear scaling
- Memory profiling: peak RSS for batch sizes [8, 16, 32, 64, 128] and protein lengths [100, 500, 1000, 2000]. Ensure no OOM on 8 GB machines.
- Resumability: kill mid-run, verify `--resume` recovers

**User journey test** [Source: critical-review]:
- Simulate biologist workflow in clean Docker container: `pip install && deepfri setup --db lite && deepfri predict -i test.fasta -o out/`
- Run as part of CI to catch packaging/setup regressions

### 12.2 Regression Testing

Store predictions for a fixed set of 100 proteins as reference. Every code change must reproduce these predictions within numerical tolerance (±0.001). Model weights updates automatically trigger the validation benchmark.

### 12.3 Test Fixtures

- `small_proteins.fasta`: 100 proteins sampled to cover edge cases — very short (<50 aa), very long (>2000 aa), multi-domain, disordered regions, non-standard amino acids [Source: critical-review]
- `reference_predictions.json`: expected outputs for regression
- `mock_contact_db/`: minimal LMDB for testing

### 12.4 CI Strategy

- GitHub Actions: unit + integration tests on every PR
- Nightly: scale test on 10K proteins
- Weekly: CAFA benchmark regression

---

## 13. Resource Requirements Summary

### 13.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|---|---|
| CPU | 4+ cores (8 recommended) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 10 GB (lite DB) — 60 GB (standard DB) |
| GPU | Not required |
| OS | Linux, macOS, Windows (via WSL2) |
| Python | ≥3.9 |
| Network | Required for initial setup only |
| **200K runtime** | **14-28 hours** |
| **Peak memory** | **4-6 GB** |

### 13.2 Full Configuration (HPC Node)

| Resource | Requirement |
|---|---|
| CPU | 32+ cores |
| RAM | 64-128 GB |
| Disk | 100 GB+ SSD |
| GPU | 1+ NVIDIA GPU, 8+ GB VRAM |
| CUDA | 11.8+ |
| **200K runtime** | **4-45 minutes** |
| **Peak memory** | **16-32 GB RAM, 4-6 GB VRAM** |

### 13.3 Storage Budget for UHGP 200K Run

| Component | Size |
|---|---|
| Input FASTA | ~200 MB |
| Structure DB (standard) | ~50 GB |
| Pre-trained models (4 ontologies × 2 modes) | ~500 MB |
| Contact maps (sparse, 200K proteins) | ~0.5-2 GB |
| Output predictions (TSV) | ~200-500 MB |
| GradCAM saliency maps (if requested) | ~20 GB |
| **Total working space** | **~55-75 GB** |

### 13.4 Windows Support Note

WSL2 has performance penalties for disk I/O on NTFS mounts that could significantly slow processing. **Recommendation**: Store the structure DB on the ext4 filesystem inside WSL2, not on a Windows mount. [Source: critical-review]

---

## 14. Implementation Sequencing

### Phase 1: Core Pipeline (Weeks 1-4)

**Goal**: Working batched prediction from FASTA + ONNX/TF backend validation.

1. **Week 1**: Set up project structure with `pyproject.toml`. **Critical first task**: prototype batched inference and benchmark on 1K proteins to validate performance assumptions. Test ONNX conversion of GCN custom layers. Share CLI design doc with 2-3 target users for feedback. [Source: critical-review]
2. **Week 2**: Implement length-bucketed batched inference with streaming output. Implement ONNX backend (or TFLite if ONNX fails). Refactor `Predictor` class for streaming.
3. **Week 3**: Implement CLI with Click. Auto-hardware detection. Pydantic config. TSV output.
4. **Week 4**: End-to-end test on 10K proteins. Checkpoint/resume. Unit tests for all components.

**Deliverable**: `pip install && deepfri predict -i proteins.fasta -o results/` works for sequence-only (CNN) prediction at batch speed.

### Phase 2: Structure Resolution (Weeks 5-7)

**Goal**: Three-tier structure resolution pipeline.

5. **Week 5**: Implement MMseqs2 wrapper and LMDB contact map database. Build structure database (`deepfri setup`).
6. **Week 6**: Implement contact map transfer algorithm. Three-tier routing logic.
7. **Week 7**: Tier 2 calibration curve on 1000 proteins. Empirical UHGP hit rate measurement. Integration tests.

**Deliverable**: Full three-tier pipeline processing UHGP proteins with automatic structure lookup.

### Phase 3: Interpretability and Quality (Weeks 8-9)

**Goal**: Multi-level interpretability, confidence calibration.

8. **Week 8**: Level 1-2 interpretability (confidence tracking, Pfam domain attribution via pyhmmer). Per-term confidence calibration.
9. **Week 9**: Selective batched GradCAM. `explain` subcommand. HTML report generation.

### Phase 4: Integration and Polish (Weeks 10-12)

**Goal**: Production-ready release.

10. **Week 10**: GFF3/GAF output. Snakemake/Nextflow examples. Python API.
11. **Week 11**: Docker/Singularity images. Bioconda recipe. Security hardening (SHA256, input validation, safe deserialization).
12. **Week 12**: UHGP 200K validation run. Performance benchmarking on all hardware tiers. Documentation. Beta testing with 2-3 microbiome researchers.

### Phase 5: Extensions (Post-release)

- ESM-2 language model integration (Tier 2.5 contact prediction, improved Tier 3)
- PPI feature augmenter
- Galaxy wrapper

### Dependency Graph

```
Phase 1 (batch inference + CLI) ──────────► Sequence-only predictions work
    │
    ▼
Phase 2 (structure resolution) ────────────► Three-tier pipeline works
    │
    ├──► Phase 3 (interpretability) ───────► Full pipeline with explanations
    │
    └──► Phase 4 (integration + polish) ──► Production release
                                                │
                                                ▼
                                           Phase 5 (extensions)
```

Phase 1 is the critical path. Phases 3 and 4 can proceed in parallel if two developers are available.

---

## 15. Critical Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| ONNX conversion fails for custom GCN layers | Medium | High (CPU perf) | Test in Week 1; fallback to TFLite then TF-CPU |
| AFDB coverage of gut microbiome proteins <20% | Medium | Medium (more Tier 3) | Measure empirically in Week 5; system still works |
| Memory OOM on laptops with 8 GB RAM | High | High (unusable) | Streaming output, per-batch processing, auto batch size reduction |
| GradCAM unfaithful for GCN architecture | Medium | Medium (trust) | Perturbation validation; consider integrated gradients |
| MMseqs2 binary unavailable on some platforms | Medium | High (broken Tier 1/2) | `--no-structure` fallback; Docker images |
| 12-week timeline slips | High | Medium (delayed) | Phase 1 MVP is self-contained and useful |
| Tier 2 homology transfer noisy at low identity | Medium | Medium (accuracy) | Calibration curve determines safe threshold |
| TF version conflicts with user environment | High | High (blocks install) | ONNX as default; Docker as escape hatch |
| Contact map DB format needs changing post-release | Low | High (migration pain) | Design carefully with version headers in Phase 2 |

---

## 16. Honest Gaps (What This Plan Does NOT Address) [Source: critical-review]

1. **Model retraining**: This plan uses existing pre-trained DeepFRI weights. A better model (e.g., ESM-2 embeddings, larger dataset, CAFA5 benchmarks) would improve all predictions — but retraining is a research project, not an engineering project.

2. **Protein-level confidence calibration**: DeepFRI scores are not calibrated probabilities. Platt scaling is proposed for per-term thresholds but full protein-level calibration is out of scope.

3. **Handling protein fragments**: Metagenomic proteins are often truncated by assembly errors. The GCN model has never been evaluated on fragments. Prediction accuracy on fragments is unknown and could be poor.

4. **Taxonomic context**: Function prediction benefits from knowing the organism of origin. DeepFRI ignores taxonomy. A future extension could weight predictions by taxonomic priors from GTDB-Tk.

5. **Numerical reproducibility across hardware**: GPU floating-point ordering is non-deterministic. Cross-platform tolerance is documented (±0.001) but exact reproducibility is not guaranteed across GPU/CPU.

---

## Appendix A: Key Code Modifications Summary

| Original File | Issue | Change |
|---|---|---|
| `Predictor.py` lines 99-131 | Sequential single-protein inference | Replace with batched inference engine |
| `Predictor.py` line 70 | Flat 0.1 threshold | Per-term calibrated thresholds |
| `Predictor.py` lines 138-174 | All results accumulated in memory | Stream to disk after each batch |
| `Predictor.py` lines 223-241 | GradCAM for all proteins × all terms | Selective: top-K terms, high-confidence only |
| `DeepFRI.py` lines 70-104 | Model built with raw Keras API | Wrap in `tf.function` with XLA for inference |
| `utils.py` line 123-138 | `seq2onehot` called per-protein | Vectorize for batch encoding |
| `setup.py` | Pinned old dependency versions | Modern `pyproject.toml` with flexible ranges |
| `predict.py` | Script-based CLI with argparse | Click-based CLI with subcommands |

## Appendix B: Comparison Analysis Summary

### Dimension Winners and Scoring

| Dimension | Weight | Winner | Justification |
|---|---|---|---|
| Architecture and Scalability | 3 | performance | Most detailed bottleneck analysis with actual memory calculations per bucket |
| Usability and Biologist Experience | 3 | critical-review | Most honest about UX barriers (50GB download) with concrete tiered mitigations |
| ML Pipeline Optimization | 2 | performance | Significantly more detailed optimization strategy with mixed precision, TFLite, multi-stage pipeline |
| Integration and Extensibility | 1 | maintainability | Best coupling analysis table and Protocol-based plugin architecture |
| Testing and Validation | 1 | critical-review | Most comprehensive including biologist user journey test and accuracy calibration curve |

**Weighted scores**: performance=5, critical-review=4, maintainability=1, security=0.

### Unique Insights Incorporated

- **From critical-review**: Devil's advocate critiques for every section, honest gaps section, calibration curve requirement, beta-testing in Week 1, ESM-2 upgrade path, Windows WSL2 warning, protein fragment gap acknowledgment
- **From maintainability**: Typed dataclass interfaces (ResolvedProtein/Prediction), coupling analysis table, Pydantic BaseSettings, "decisions with disproportionate future cost" principle, ModelBackend Protocol
- **From performance**: Memory budgets per bucket, producer-consumer pipeline, scalability ceiling table, degradation scenarios, detailed throughput breakdowns, GPU/CPU auto-detection code, disk I/O analysis, MMseqs2 timing targets
- **From security**: Threat model, SHA256 on every load, --private flag, audit logging, safe deserialization, GDPR note, input validation limits, no-telemetry guarantee, failed proteins never silently dropped, --db-readonly, --no-cache, HTTPS cert validation, export control

### Excluded Items with Rationale

- **critical-review's `--remote` AFDB REST API mode**: Excluded as impractical at 200K scale (28 hours of API calls). Mentioned only briefly as small-batch option.
- **maintainability's custom indexed binary format**: Replaced by LMDB which provides equivalent performance with less custom code.
- **performance's `tf.distribute.MirroredStrategy` details**: Excluded as too implementation-specific for a plan. Multi-GPU support mentioned but not prescribed.
- **security's EMBL output format**: Excluded as very niche. GFF3 + GAF cover the annotation submission use case.
- **maintainability's trRosetta coevolution contact prediction**: Excluded as adding significant complexity for marginal benefit over CNN fallback; ESM-2 covers the GPU-available case.
