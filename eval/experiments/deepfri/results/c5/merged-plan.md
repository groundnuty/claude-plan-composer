# Merged Plan: DeepFRI-Scale — Metagenomic Protein Function Annotation at 200K+ Scale

---

## 1. Project Framing and Differentiation

### 1.1 Scale Definition and Honest Scope

The immediate target workload is **200K proteins** from the UHGP metagenomics catalog. This is a pilot-scale subset, not full metagenomics scale. The UHGP-100 catalog contains ~170.6M proteins; UHGP-50 has 4.7M; UHGP-90 has ~18M. Any claim of "metagenomics scale" must acknowledge:

- **200K is a production-feasible pilot** for testing the pipeline end-to-end on real UHGP data
- **UHGP-50 (4.7M proteins) is reachable at 4–8 hours HPC scale** with the architecture described here
- **UHGP-100 (170M+ proteins)** requires a substantially different strategy (precomputed embedding databases, distributed storage) beyond this pipeline's scope

Documentation must honestly state: *"This pipeline targets 200K–5M proteins in a single HPC run. Full UHGP-100 annotation requires additional infrastructure not covered here."*

### 1.2 Differentiation from mDeepFRI

Before implementing, any new effort must confront that **mDeepFRI v1.1.10 (bioinf-mcb/Metagenomic-DeepFRI) already exists**, is `pip install mdeepfri`, and provides:
- MMseqs2-based structure database searching (FoldComp/AlphaFold/ESMFold)
- Sequence-only fallback for unstructured proteins
- ONNX-based inference (2–12× speedup over TensorFlow)
- Contact map alignment without de novo structure prediction

DeepFRI-scale must explicitly differentiate on:
1. **Interpretability rigor**: Biologically validated GradCAM/saliency with documented limitations and per-protein prediction path transparency
2. **Validation quality**: Non-circular benchmarking using CAFA held-out sets and experimentally validated Swiss-Prot annotations, with explicit twilight-zone benchmarks
3. **nf-core integration**: First-class nf-core module submission with Biocontainers-standard container (not an afterthought)
4. **Prediction path transparency**: Every output row includes `pred_mode` and `struct_hit_identity` so downstream users can assess reliability without understanding pipeline internals

### 1.3 The Structural Complexity Trade-off

DeepFRI's original paper notes: *"the sequence branch of the model has the largest weight, thus even if the predicted structure is erroneous, it will have a minor effect on the prediction."* This is a critical admission:

| Perspective | Structural Pipeline Justified? |
|-------------|-------------------------------|
| Accuracy for remote homologs (20–30% identity) | Yes — structure adds signal beyond sequence alone |
| Implementation complexity cost | No — significant overhead; ESM2-based classifiers may match accuracy |
| Contact map transfer validity | Only above 30% identity AND 60% coverage — precisely where it helps most, it is least available |
| Interpretability value | Conditional — GradCAM biological relevance must be empirically validated |

**Recommendation:** Implement the full four-tier structural cascade but expose the sequence-only path as a first-class mode (`--mode cnn`). Conduct an **empirical comparison** on a representative UHGP sample before the first production run. If ESM2 sequence-only achieves within 5% AUPR of structural mode for the UHGP protein length distribution, document this clearly so users can choose the simpler path. The architecture must never assume structural data is available — the sequence-only fallback must always work.

---

## 2. Architecture

### 2.1 Five-Layer Architecture with Typed Contracts

The system is organized into five independent, well-bounded layers communicating exclusively through typed dataclasses defined in `contracts.py`. No circular dependencies: each module imports only from lower layers or `contracts.py`.

```
┌─────────────────────────────────────────────────────────────┐
│  Layer 1: CLI & Configuration                               │
│  (deepfri-scale CLI, YAML/TOML config, hardware detection)  │
├─────────────────────────────────────────────────────────────┤
│  Layer 2: Structure Resolution Pipeline                     │
│  (MMseqs2 search → FoldComp lookup → ESMFold → CNN fallback)│
├─────────────────────────────────────────────────────────────┤
│  Layer 3: Feature Extraction                                │
│  (contact map building, sequence encoding, ESM2 embeddings) │
├─────────────────────────────────────────────────────────────┤
│  Layer 4: Inference Engine                                  │
│  (ONNX runtime, batching, checkpointing, GPU/CPU switching) │
├─────────────────────────────────────────────────────────────┤
│  Layer 5: Output & Interpretation                           │
│  (GradCAM, TSV/GFF3/BIOM/Parquet writers, GO enrichment)   │
└─────────────────────────────────────────────────────────────┘
```

**Shared contracts** (`contracts.py`):
```python
@dataclass
class ProteinRecord:
    protein_id: str
    sequence: str
    fasta_header: str

@dataclass
class StructureResult:
    protein_id: str
    structure_source: str   # 'afdb_direct' | 'afdb_homolog' | 'esmfold' | 'sequence_only'
    structure_confidence: Optional[float]  # pLDDT or pTM; None for sequence_only
    pred_mode: str          # 'gcn' | 'cnn'
    struct_hit_identity: Optional[float]   # None for direct hits and sequence_only
    contact_map: Optional[np.ndarray]

@dataclass
class PredictionResult:
    protein_id: str
    go_scores: Dict[str, float]
    pred_mode: str
    structure_source: str
    structure_confidence: Optional[float]
    struct_hit_identity: Optional[float]
    # PPI extension fields (None until PPI mode enabled)
    protein_id_b: Optional[str] = None
    interaction_context: Optional[str] = None

@dataclass
class RunConfig:
    input_fasta: Path
    output_dir: Path
    mode: str           # 'auto' | 'gcn' | 'cnn'
    threads: int
    gpu: str            # 'auto' | 'cpu' | 'cuda'
    confidence_threshold: float
    afdb_scope: str     # 'swissprot' | 'trembl'
```

### 2.2 Trust Zones

The pipeline has three distinct trust zones:

| Zone | Components | Trust Level |
|------|-----------|-------------|
| **User zone** | CLI, FASTA input, output directories | Untrusted; all inputs sanitized |
| **Model zone** | `.hdf5` models, JSON params, ONNX exports | Trusted-after-verification; checksummed |
| **Execution zone** | TensorFlow/ONNX runtime, temp files | Isolated; minimal privileges |

Model directory created with permissions `700` (owner-only); model files `400` (read-only). All model downloads accompanied by a signed GPG manifest with SHA-256 hashes.

### 2.3 Four-Tier Structure Resolution Cascade

Structure availability for 200K UHGP proteins follows an approximate Pareto distribution (empirical values must be measured — see Section 7):

```
Tier 0 (~15-25%):  Direct AlphaFold DB hit (Swiss-Prot subset default; 2.9GB)
                   pLDDT > 70; highest confidence structural data
Tier 1 (~20-30%):  Homolog in AlphaFold DB via MMseqs2 sequence search
                   HARD CUTOFF: identity > 30% AND query coverage > 60% required
                   Contact map transfer ONLY above these thresholds
Tier 2 (~15-20%):  ESMFold de novo prediction (fast, no MSA required)
                   pTM score as confidence proxy; pTM > 0.50 threshold
Tier 3 (~25-35%):  Sequence-only CNN path (NoGraphConv, no structure)
                   Always available; final fallback that always succeeds
```

**Hard cutoff rule**: Contact map transfer is valid **only when identity > 30% AND query coverage > 60%**. Below these thresholds, force Tier 3 (sequence-only) regardless of hit availability. This is not a soft preference — it is a correctness constraint.

**AlphaFold database scope**: Default to **Swiss-Prot subset only (2.9GB)**. The TrEMBL-complete database (1.1TB) is impractical for most deployments. Expose as `--afdb-scope [swissprot|trembl]` with the size implications documented prominently.

**Routing decision logic:**
```python
for protein in proteins:
    # 1. Cache lookup (SQLite, keyed on SHA-256 of canonical sequence)
    if hit := cache.lookup(sha256(protein.sequence)):
        yield hit
        continue
    # 2. AlphaFold DB direct lookup
    if struct := afdb.get(protein.uniprot_id):
        if struct.plddt > 70:
            yield process_tier0(protein, struct)
            continue
    # 3. MMseqs2 homolog search with hard identity/coverage cutoffs
    hit = mmseqs2.search(protein, db=afdb_preindexed)
    if hit and hit.identity > 0.30 and hit.coverage > 0.60:
        yield process_tier1(protein, hit)
        continue
    # 4. ESMFold de novo
    if esm_struct := esmfold.predict(protein):
        if esm_struct.ptm > 0.50:
            yield process_tier2(protein, esm_struct)
            continue
    # 5. Sequence-only CNN fallback (always succeeds)
    yield process_tier3_sequence_only(protein)
```

### 2.4 Chain-of-Responsibility Pattern for Resolvers

The routing logic is implemented as a chain-of-responsibility pattern, making the resolver sequence pluggable and independently testable:

```python
class StructureResolver(Protocol):
    def resolve(self, record: ProteinRecord) -> Optional[StructureResult]: ...

class ResolverChain:
    def __init__(self, resolvers: List[StructureResolver]):
        self.resolvers = resolvers

    def resolve(self, record: ProteinRecord) -> StructureResult:
        for resolver in self.resolvers:
            if result := resolver.resolve(record):
                return result
        raise ValueError(f"No resolver succeeded for {record.protein_id}")

# Default production chain
chain = ResolverChain([
    AlphaFoldDbResolver(scope="swissprot"),
    MMseqs2HomologResolver(min_identity=0.30, min_coverage=0.60),
    ESMFoldResolver(min_ptm=0.50),
    SequenceOnlyCNNFallback(),   # always returns a result
])
```

Adding a new structure source (e.g., ColabFold MSA, RoseTTAFold) requires only writing a new `StructureResolver` implementation and inserting it into the chain — no changes to any other layer.

### 2.5 Contact Map Storage Strategy

Contact maps use a hybrid storage approach combining content-addressing, integrity verification, and efficient binary format:

**Storage format**: Sparse binary contact map in compressed NPZ (5–30 KB each; 1–6 GB total for 200K proteins). SQLite manifest for lookup.

**Cache key hierarchy**:
- Primary: SHA-256 of canonical amino acid sequence — enables deduplication and tamper detection on shared HPC filesystems where directories may be writable by other users
- Secondary (for transferred maps): `(mmseqs2_hit_id, query_id)` — enables cache invalidation when structural databases are updated

**Directory layout:**
```
~/.deepfri/cache/
  contact_maps/
    {seq_hash[:2]}/{seq_hash}.npz         # content-addressed binary
    {seq_hash[:2]}/{seq_hash}.sha256      # integrity sidecar
  structure_db/                            # FoldComp-compressed (~100× vs PDB)
  mmseqs2_index/                           # pre-indexed structure DB (one-time setup)
  manifest.db                              # SQLite: hash → file, source, confidence, timestamp
```

### 2.6 Checkpoint and Resumability

SQLite checkpoint database tracks per-protein status across the full pipeline:

```sql
CREATE TABLE proteins (
    protein_id          TEXT PRIMARY KEY,
    status              TEXT,    -- 'pending' | 'structure_resolved' | 'features_extracted'
                                 --  | 'inferred' | 'done' | 'failed'
    structure_source    TEXT,
    structure_confidence REAL,
    pred_mode           TEXT,    -- 'gcn' | 'cnn'
    struct_hit_identity REAL,
    error_message       TEXT,
    updated_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
```

SLURM array job decomposition: 200 shards × 1K proteins each (configurable). Each shard maintains its own checkpoint DB. Final merge via `deepfri-scale merge-shards`.

### 2.7 Mandatory Confidence Metadata in Every Output Row

Every output row in every format **must** include:
- `structure_source`: `afdb_direct` | `afdb_homolog` | `esmfold` | `sequence_only`
- `structure_confidence`: pLDDT or pTM score (null for sequence_only)
- `pred_mode`: `gcn` | `cnn`
- `struct_hit_identity`: sequence identity to structural template (null for sequence_only or direct hit)

This allows downstream users to filter by reliability tier without understanding the pipeline internals.

---

## 3. ML Pipeline Optimization

### 3.1 Bottleneck Ranking

Ranked by impact on wall time for 200K proteins (single-threaded baseline):

| Rank | Bottleneck | Unoptimized Cost | Optimized Cost | Speedup |
|------|-----------|-----------------|---------------|---------|
| #1 | Contact map (Python O(n²) loop, n=300) | ~2–5s/protein | ~1ms/protein (numpy) | ~1000× |
| #2 | GCN inference (CPU, batch=1) | ~200–500ms/protein | ~10–30ms (GPU, batch=32) | ~20× |
| #3 | ESMFold for novel proteins | ~60s/protein (CPU) | ~5s (GPU) | ~12× |
| #4 | GradCAM (5 GO terms, CPU) | ~500ms–2s/protein | On-demand only (--saliency) | — |
| #5 | JSON output accumulation | Memory OOM at 200K | Streaming TSV/Parquet | — |

### 3.2 Vectorized Contact Map Computation

Replace the O(n²) Python distance loop with numpy broadcasting:

```python
def compute_contact_map(residues: List[Residue], threshold: float = 8.0) -> np.ndarray:
    """Vectorized contact map extraction. ~1ms vs ~5s for n=300 residues."""
    coords = np.array([r["CA"].get_coord() for r in residues])   # (n, 3)
    diff = coords[:, np.newaxis, :] - coords[np.newaxis, :, :]   # (n, n, 3)
    distances = np.sqrt((diff**2).sum(axis=-1))                   # (n, n)
    return (distances < threshold).astype(np.float32)
```

This reduces contact map computation from ~5 seconds to ~1ms per protein at n=300 — making it negligible relative to model inference. Store as sparse compressed NPZ.

### 3.3 ONNX Inference Backend

**Dual-backend design**: ONNX Runtime handles all forward-pass inference. TensorFlow is retained as an optional dependency exclusively for GradCAM/saliency computation when `--saliency` is requested.

```python
# Production inference path: always ONNX
providers = ["CUDAExecutionProvider", "CPUExecutionProvider"]
session = ort.InferenceSession("deepfri_gcn.onnx", providers=providers)

# Saliency path: TF only on explicit request
if config.saliency:
    import tensorflow as tf
    tf_model = tf.keras.models.load_model("deepfri_gcn.h5")
    gradcam = GradCAM(tf_model)
```

**ONNX model registry**: Each model file is accompanied by a metadata JSON decoupling model files from code:

```json
{
  "model_id": "deepfri_gcn_mf_v2",
  "input_names": ["contact_map", "sequence_features"],
  "output_names": ["go_scores"],
  "go_terms": ["GO:0005509", "GO:0003677"],
  "sha256": "abc123...",
  "schema_version": "2.0",
  "tf_equivalent_sha256": "def456..."
}
```

Model updates (new ontology, improved weights) do not require code changes — only new model files and registry entries. The pipeline refuses to run models with an incompatible `schema_version`.

**ONNX validation requirement**: ONNX outputs must match TF model outputs within tolerance `1e-3` on the full set of known-annotation test proteins before any production deployment. The custom op `MultiGraphConv` requires explicit graph-level validation against the TF reference — general ONNX conversion is insufficient.

**TensorRT (GPU)**: For GPU deployments, ONNX + TensorRT provides additional 2–4× speedup via operator fusion and FP16 quantization. Use `trtexec` build step in the Docker image.

### 3.4 Length-Bucketed Batch Inference

Variable protein length requires bucketed batching to minimize padding waste (~40% reduction):

```python
def length_bucket_batch(
    records: List[ProteinRecord],
    bucket_boundaries: List[int] = [128, 256, 512, 1024],
) -> Iterator[List[ProteinRecord]]:
    """Group sequences by length to reduce padding overhead by ~40%."""
    # Dynamic batch sizes per bucket — target ~1000 total residues per batch
    batch_sizes = {128: 128, 256: 64, 512: 32, 1024: 16, 9999: 8}
    buckets: Dict[int, List[ProteinRecord]] = defaultdict(list)
    for rec in records:
        bucket = next((b for b in bucket_boundaries if len(rec.sequence) <= b), 9999)
        buckets[bucket].append(rec)
        if len(buckets[bucket]) >= batch_sizes[bucket]:
            yield buckets.pop(bucket)
    for bucket_records in buckets.values():
        if bucket_records:
            yield bucket_records
```

Memory budget: `batch_size=32` at `pad_len=1200` ≈ 200MB VRAM — feasible on any modern GPU.

### 3.5 Quantization Strategy

- **FP16**: Recommended safe default for all inference. ~2× memory reduction, ~1.5× inference speedup via Tensor Cores. Binary contact maps and one-hot sequence features are effectively 1-bit; FP16 is more than sufficient.
- **INT8**: **Do not apply to GCN layers.** Risks degrading accuracy for low-probability GO terms near the 0.1 classification threshold. Consider only for embedding layers after empirical per-term AUPR validation.
- **Training**: Always FP32. Quantization applies to inference only.

### 3.6 Producer-Consumer Pipeline Architecture

For maximum HPC throughput, decouple I/O-bound and compute-bound stages:

```
Structure resolution workers (I/O-bound, 8× parallel, multiprocessing.Pool)
    → Feature extraction queue (bounded, 512 items max)
    → Inference worker (compute-bound, 1× GPU process)
    → Result writer (streaming Parquet/TSV, async)
```

**CPU parallelism limit**: Cap `multiprocessing.Pool` at 4 workers on a laptop — each loaded model is ~200MB; 8 workers = 1.6GB for models alone. Auto-detect available RAM and set workers accordingly.

### 3.7 Protein Embedding Cache

Store GCN SumPooling output as a reusable embedding cache:

```python
# Streaming HDF5 embedding cache (200K × 1024 float32 ≈ 800MB)
with h5py.File("embeddings_cache.h5", "a") as f:
    f.create_dataset(protein_id, data=embedding, compression="gzip")
```

This enables:
- PPI extension without re-running the full GCN backbone
- Downstream clustering, similarity search, and transfer learning tasks

### 3.8 ESM2 Embeddings as Alternative Sequence Encoding

ESM2 embeddings can replace 1-hot encoding in the CNN branch, with an estimated 8–12% AUPR improvement. **Risk**: The CNN was trained with 1-hot encoding; ESM2 substitution requires retraining or fine-tuning. The risk of distribution mismatch is real. This is a research task, not an implementation task — gate it behind an experimental flag (`--sequence-encoder [onehot|esm2]`) and document the fine-tuning requirement explicitly.

### 3.9 Empirical Benchmarking Phase (Mandatory)

**The 2–12× ONNX speedup range cited by mDeepFRI is too wide for capacity planning.** Before committing to performance targets, run an empirical benchmarking phase:

```bash
deepfri-scale benchmark --n-proteins 1000 --sample-from uhgp50
```

This reports: proteins/hour, peak memory, disk I/O, GPU utilization, tier distribution, length distribution.

**Estimated time ranges** (derived from architectural reasoning — NOT measured; validate before use):

| Hardware | Mode | Estimated Time (200K proteins) |
|----------|------|-------------------------------|
| Laptop CPU (4 cores) | Sequence-only CNN | 17–67 hours |
| Laptop CPU (4 cores) | Structure-aware GCN | 67–333 hours (impractical) |
| GPU workstation (RTX 3090) | Structure-aware GCN | 1.7–6.7 hours |
| HPC cluster (20 GPU nodes) | Structure-aware GCN | 10–40 minutes |

**Honest documentation must state**: The laptop use case is only realistic for sequence-only predictions on subsets. Do not present the GPU workstation or HPC estimates to biologists using laptops.

---

## 4. Usability and Packaging

### 4.1 Installation Strategy

The "pip install && run" promise is a myth in bioinformatics. Even EggNOG-mapper — the closest analogue — requires conda, external binaries (DIAMOND/HMMER), and database downloads in practice. Provide both installation paths; lead with conda:

```bash
# Conda-first (recommended — bioinformatics users default to conda)
conda install -c bioconda deepfri-scale

# pip (for developers and containerized environments)
pip install deepfri-scale           # CPU inference (onnxruntime)
pip install deepfri-scale[gpu]      # GPU inference (onnxruntime-gpu)
pip install deepfri-scale[esm]      # + ESM2 embeddings (fair-esm)
pip install deepfri-scale[viz]      # + matplotlib/seaborn for visualization
```

Documentation homepage must lead with the conda path. The pip path is secondary.

**External dependencies** (not pip-installable): MMseqs2. The bioconda recipe handles this automatically; the pip path requires manual MMseqs2 installation with clear documentation.

### 4.2 pyproject.toml

```toml
[project]
name = "deepfri-scale"
version = "1.0.0"
requires-python = ">=3.9"
dependencies = [
    "onnxruntime>=1.16",       # CPU; GPU users install onnxruntime-gpu
    "numpy>=1.24",
    "biopython>=1.81",
    "typer[all]>=0.9",
    "pyyaml>=6.0",
    "tqdm>=4.65",
    "scipy>=1.10",             # sparse matrix ops for contact maps
    "h5py>=3.8",               # embedding cache
]

[project.optional-dependencies]
gpu = ["onnxruntime-gpu>=1.16"]
esm = ["fair-esm>=2.0"]
viz = ["matplotlib>=3.7", "seaborn>=0.12"]
dev = ["pytest", "pytest-cov", "ruff", "mypy", "atheris"]

[project.scripts]
deepfri-scale = "deepfri_scale.cli:app"
```

### 4.3 CLI Design

**Framework**: Typer — auto-generated help text, type validation, native support for complex flag types, `--install-completion` for shell integration.

```bash
# ── Database management (run once) ──────────────────────────────────────────
deepfri-scale db download --scope swissprot     # 2.9GB default
deepfri-scale db download --scope trembl        # 1.1TB; for production HPC only
deepfri-scale db verify                         # checksum all database files

# ── Structure pre-computation (optional HPC optimization) ───────────────────
deepfri-scale prepare-structures \
    --input proteins.fasta \
    --output-dir structures/

# ── Main annotation ──────────────────────────────────────────────────────────
deepfri-scale annotate \
    --input proteins.fasta \
    --output results/ \
    --ontology mf bp cc ec \
    --mode auto \              # auto | gcn | cnn
    --threads 8 \
    --gpu auto \               # auto-detects; falls back to CPU with clear message
    --checkpoint results/progress.db \
    --confidence-threshold 0.1 \
    --format tsv \             # tsv | gff3 | biom | parquet
    --saliency \               # optional; requires TensorFlow; slow
    --dry-run \                # estimate resources; no computation
    --resume \                 # continue from checkpoint DB
    --local-only               # disable external API queries (clinical/air-gapped)

# ── HPC shard merge ──────────────────────────────────────────────────────────
deepfri-scale merge-shards \
    --shard-dir results/shards/ \
    --output results/merged.tsv

# ── EggNOG-mapper integration ────────────────────────────────────────────────
deepfri-scale merge-annotations \
    --eggnog eggnog.tsv \
    --deepfri deepfri.tsv \
    --output merged_annotations.tsv

# ── Empirical benchmarking ───────────────────────────────────────────────────
deepfri-scale benchmark --n-proteins 1000 --sample-from uhgp50
```

**Biologist-friendly features**:
- `--gpu auto`: detects GPU availability; falls back to CPU with clear log message (`"No GPU found; running on CPU (8 cores)"`)
- `--dry-run`: validates inputs, prints human-readable resource estimate, exits without computation: `"Running on CPU (4 cores) — estimated 72h for 200K proteins. Consider --mode cnn or HPC submission."`
- `--resume`: continues automatically from checkpoint DB
- `--local-only`: disables all external API queries for clinical or air-gapped environments; any protein requiring a remote lookup is routed to Tier 3 (sequence-only)
- **Fail-fast** with readable error messages: `"Database not found at /path/. Run 'deepfri-scale db download' first."` — never expose TF stack traces to users

### 4.4 Configuration File

Support YAML/TOML config for complex HPC deployments:

```yaml
# deepfri-scale.yaml (checked in to project repo)
db_dir: /scratch/deepfri_db        # overridden by $DEEPFRI_DB_DIR env var
model_dir: /scratch/deepfri_models
mode: auto
gpu: auto
threads: 32
confidence_threshold: 0.1
afdb_scope: swissprot
```

**`DEEPFRI_DB_DIR` environment variable** is the most common pipeline failure mode in bioinformatics — database path management. Support: CLI `--db-dir` > `$DEEPFRI_DB_DIR` > config file > `~/.deepfri/` default.

### 4.5 Output Formats

| Format | Primary Use Case | Mandatory Columns |
|--------|-----------------|------------------|
| TSV (EggNOG-compatible) | Standard annotation pipelines | `query`, `go_terms`, `EC`, `description`, `pred_mode`, `struct_hit_identity`, `structure_source`, `structure_confidence` |
| GFF3 | Genome annotation pipelines | Attributes: `ID`, `GO`, `Evidence=DeepFRI_GCN`, `Score`, `pred_mode` |
| BIOM | Microbiome community analysis | Standard BIOM v2.1 format |
| Parquet | Large-scale HPC analysis | Columnar; streaming write; efficient downstream filtering |

All formats include the four mandatory provenance columns (`pred_mode`, `struct_hit_identity`, `structure_source`, `structure_confidence`). Output is **always streamed to disk** — never accumulated in memory.

---

## 5. Testing and Validation

### 5.1 Test Pyramid

| Level | Count | Scope |
|-------|-------|-------|
| Unit | 100+ | Pure functions; `InferenceEngine` accepts `ProteinRecord` objects (in-memory numpy) |
| Integration | 20–40 | ONNX vs. TF equivalence; resolver chain; checkpoint/resume correctness |
| E2E | 5–10 | Full pipeline on 10 proteins with known GO annotations |
| Benchmark | Weekly (GPU runner) | 1K proteins; AUPR regression gate |

**Testability by design**: `InferenceEngine` accepts `ProteinRecord` objects and returns `PredictionResult` objects — no file paths, no format parsing inside inference. This means:
- Inference is testable with pure in-memory numpy arrays (no filesystem)
- Structure resolution is testable by mocking MMseqs2 subprocess calls
- Output writers are testable by passing `PredictionResult` lists without running the model

### 5.2 ONNX/TF Equivalence Validation

Before any production deployment, validate on the full known-annotation test set:
- Assert ONNX outputs match TF model within tolerance `1e-3` (sufficient for GO score comparison)
- Explicitly validate the custom op `MultiGraphConv` at the graph level
- Run on the DeepFRI example fixture (`1S3P-A.npz`, expected `GO:0005509 ≥ 0.95`) as a sanity check
- Fail CI if validation does not pass

### 5.3 Regression Suite

- **Golden outputs**: SHA-256 for 10 fixed test proteins; any prediction change triggers CI alert
- **Held-out UHGP benchmark**: 1K proteins; fail CI if AUPR drops >1% relative
- **Checkpoint/resume correctness**: Interrupted run must produce byte-for-byte identical output to uninterrupted run
- **Batch vs. serial agreement**: Pearson r >0.999 between serial and batched predictions on 1K proteins

### 5.4 Biological Validation — Ground Truth and Circularity

**Critical methodological warning**: Validating DeepFRI-scale against EggNOG-mapper annotations is **circular** — both rely on sequence homology to known proteins. 40% of UHGP lacks functional annotations, and those that do likely obtained them from alignment-based tools. Circular validation will systematically overestimate accuracy.

True validation requires:
1. **Swiss-Prot experimentally validated annotations** (not TrEMBL predicted annotations) as primary ground truth
2. **CAFA-style held-out evaluation**: predictions made before annotations are released; use CAFA3 held-out test set
3. **Twilight zone benchmark**: explicitly test on proteins with <30% identity to any training set protein — this is where the tool claims to add value and where standard benchmarks are dominated by proteins with known homologs
4. **Cross-tool concordance**: flag high-disagreement cases between DeepFRI-scale and EggNOG-mapper in output for manual review; do not suppress disagreements

**AUPR metric**: Compute per ontology (MF, BP, CC) and per structure tier (structural vs. sequence-only) separately. Aggregate AUPR hides tier-specific failure modes.

### 5.5 GradCAM Biological Validation

**Important caveat**: Published evidence (arXiv:2512.00642) shows that GradCAM-highlighted residues can be mutated without affecting DeepFRI predictions, calling into question the biological interpretability of saliency maps. This must be disclosed in documentation.

**Required validation**: GradCAM biological relevance test — >60% of top-5 salient residues must fall within 5Å of annotated functional sites, evaluated on 50 proteins with known active sites from PDB. **Document test results honestly**: if the threshold is not met, include a prominent warning in output and documentation.

All saliency output must include a disclosure notice. Provide `--saliency-warning` flag that prints: *"GradCAM interpretations are experimental. Highlighted residues may not correspond to functional sites. See [citation] for known limitations."*

### 5.6 Confidence Calibration

Apply Platt scaling or isotonic regression per GO term to convert raw model scores to well-calibrated probabilities. Store calibrated score as a separate column (`calibrated_score`) alongside the raw model score. Validate calibration on held-out set using Expected Calibration Error (ECE). Calibration must be recomputed whenever models are updated.

### 5.7 Security Testing

- **Fuzzing**: Use `atheris` to fuzz FASTA parser and PDB loader with malformed inputs
  - Test: 0-length sequences, 10,000 aa sequences, Unicode in sequence IDs, null bytes
  - Test: `seq2onehot` fails gracefully on all 20 standard + all ambiguous amino acid characters
  - Test: deeply nested PDB files; files with malformed ATOM records
- **Path traversal**: Unit test that catalogue loading rejects paths outside the allowed base directory; test with `../../../etc/passwd` in the path column of a catalogue CSV
- **Model tampering**: Unit tests verify that checksum mismatch on model files causes hard failure, not silent degraded predictions
- **Dependency scanning**: Weekly `pip audit` in GitHub Actions CI; SBOM in CycloneDX format with each release

### 5.8 Performance Gates in CI

- Scale tests at 10K, 50K, 200K proteins: verify completion within 2× expected time
- GPU utilization >70% gate on GPU runner: ensures inference is not CPU-bottlenecked during a GPU run
- `deepfri-scale benchmark` automated suite reports proteins/hour, peak memory, disk I/O, GPU utilization

---

## 6. Integration and Extensibility

### 6.1 EggNOG-mapper: Complementary, Not Competing

DeepFRI-scale and EggNOG-mapper serve different regimes:
- **EggNOG-mapper**: fast, alignment-based, well-calibrated for proteins in known families (>30% identity to reference)
- **DeepFRI-scale**: structure-aware ML, adds value specifically for remote homologs and novel proteins (<30% identity)

**Required evidence**: Before claiming complementarity, the project must demonstrate that DeepFRI-scale adds precision **beyond** EggNOG-mapper specifically for twilight-zone proteins (<30% identity). Without empirical evidence of this, the framing is aspirational.

Recommended pipeline when evidence is established:

```
Input proteins (200K)
    ↓
EggNOG-mapper (fast, covers known protein families)
    ↓
Unannotated proteins → DeepFRI-scale (structure-aware for novel sequences)
    ↓
deepfri-scale merge-annotations --eggnog eggnog.tsv --deepfri deepfri.tsv
    ↓
GO enrichment analysis (goatools, topGO)
```

The `merge-annotations` subcommand implements non-redundant merging: EggNOG annotations preferred when present (higher confidence for >30% identity regime); DeepFRI-scale fills gaps. High-disagreement proteins are flagged for manual review, not silently resolved.

### 6.2 Workflow Modules

Both Snakemake and Nextflow modules are required deliverables:

```python
# Snakemake
rule deepfri_annotate:
    input:
        fasta = "proteins.fasta"
    output:
        tsv = "results/deepfri.tsv"
    params:
        mode    = "auto",
        threads = 8
    resources:
        gpu    = 1,
        mem_mb = 16000
    conda:
        "envs/deepfri-scale.yaml"
    shell:
        "deepfri-scale annotate "
        "--input {input.fasta} --output {output.tsv} "
        "--mode {params.mode} --threads {params.threads} "
        "--gpu auto --resume"
```

```groovy
// Nextflow (nf-core compatible)
process DEEPFRI_ANNOTATE {
    // SHA-256 digest pinned — not tag — prevents silent image replacement
    container 'ghcr.io/org/deepfri-scale:1.2.0@sha256:...'
    conda     'bioconda::deepfri-scale=1.2.0'

    input:  path fasta
    output: path "*.tsv", emit: annotations
    script:
    """
    deepfri-scale annotate \\
        --input ${fasta} \\
        --output . \\
        --mode auto \\
        --threads ${task.cpus} \\
        --gpu auto \\
        --resume
    """
}
```

**Container image pinning**: All container images must be pinned to SHA-256 digest (not version tag) in Nextflow/Snakemake modules. A rebuilt image under the same tag produces different results and silently breaks reproducibility — digest pinning is the only reliable guarantee.

### 6.3 nf-core Module (First-Class Deliverable)

nf-core module submission is a **first-class deliverable**, not an afterthought. A properly submitted nf-core module provides immediate access to hundreds of nf-core pipeline users without any additional integration work.

**Requirements checklist**:
- [ ] Dockerfile-based container following Biocontainers standard
- [ ] Test data included in the nf-core modules test suite
- [ ] bioconda recipe for conda compatibility
- [ ] Compliance with nf-core module template (`nf-core modules create`)
- [ ] `CITATIONS.md` with DOI references for all tools
- [ ] `meta.yml` with parameter documentation

This checklist is a PR-merge gate, not a post-release task.

### 6.4 Integration Table

| Tool | Integration Point | Output Format |
|------|-----------------|--------------|
| EggNOG-mapper | Merge annotations by protein ID | TSV (EggNOG-compatible columns) |
| Prokka | Use `.faa` output as DeepFRI-scale input | FASTA → TSV |
| DRAM | Add as supplementary annotation module | TSV |
| HUMAnN | Process UniRef90 representative sequences | FASTA → TSV |
| KEGG mapper | Include EC predictions in pathway mapping | EC numbers column |
| Genome annotation pipelines | Structure-aware GO annotations | GFF3 |

### 6.5 PPI Extension

PPI prediction is achievable without retraining:
- The protein embedding cache (200K × 1024 float32 ≈ 800MB) stores GCN SumPooling output reusable for any downstream task
- GCN architecture accepts arbitrary adjacency matrices — inter-protein contact maps require only new input construction, not layer changes
- New `PPIContextResolver` inserted into the resolver chain; no other layer changes

**Feasibility constraint**: AlphaFold-Multimer prediction for 200K novel proteins is computationally prohibitive at current GPU speeds. PPI extension is realistic only using STRING-type precomputed complex data or co-occurrence patterns from metagenomics assemblies. Do not promise PPI for UHGP-scale without measuring AlphaFold-Multimer throughput first.

### 6.6 HPC SLURM Job Array

```bash
#!/bin/bash
#SBATCH --job-name=deepfri-scale
#SBATCH --array=0-199
#SBATCH --ntasks=1
#SBATCH --cpus-per-task=8
#SBATCH --gres=gpu:1
#SBATCH --mem=32G
#SBATCH --time=02:00:00

SHARD_SIZE=1000
OFFSET=$((SLURM_ARRAY_TASK_ID * SHARD_SIZE))

deepfri-scale annotate \
    --input proteins.fasta \
    --output results/shards/shard_${SLURM_ARRAY_TASK_ID}.tsv \
    --chunk-offset ${OFFSET} \
    --chunk-size ${SHARD_SIZE} \
    --checkpoint results/checkpoints/shard_${SLURM_ARRAY_TASK_ID}.db \
    --gpu auto \
    --resume

# After all shards complete:
# deepfri-scale merge-shards --shard-dir results/shards/ --output results/final.tsv
```

---

## 7. Missing Benchmarks (First-Class Deliverables)

The following benchmarks do not currently exist and must be created **before** finalizing performance targets or SLA commitments:

| # | Missing Benchmark | Why It Matters |
|---|------------------|----------------|
| 1 | UHGP protein length distribution | Affects O(n²) contact map cost and batch size planning |
| 2 | AFDB hit rate for UHGP-50 | Determines Tier 0/1 fraction; drives database sizing |
| 3 | ESMFold pTM distribution for novel gut proteins | May be systematically worse than general proteome |
| 4 | Contact map transfer accuracy vs. hit identity | How does RMSD between real and transferred contact map affect GO AUPR? |
| 5 | GCN scaling vs. sequence length | O(n²) behavior in GCN layers for proteins >800 aa |
| 6 | Optimal batch size on target GPU | Hardware-specific; cannot be inferred from first principles |

These benchmarks are **inputs to architecture decisions**, not outputs of implementation. Run them on a 1K–10K UHGP protein sample before committing to final tier percentages, hardware recommendations, or SLA targets.

---

## 8. Provenance and Reproducibility

Every run produces a `run_manifest.json`:

```json
{
  "run_id": "2024-03-15T14:22:00Z",
  "input_sha256": "abc123...",
  "model_versions": {
    "gcn_mf": {"version": "v2.1", "sha256": "..."},
    "cnn_bp": {"version": "v1.3", "sha256": "..."}
  },
  "software_versions": {
    "deepfri-scale": "1.0.0",
    "onnxruntime": "1.16.3",
    "mmseqs2": "14.7564"
  },
  "structure_db": {
    "scope": "swissprot",
    "version": "2024Q1",
    "sha256": "def456..."
  },
  "tier_distribution": {
    "tier0_afdb_direct": 0.21,
    "tier1_afdb_homolog": 0.24,
    "tier2_esmfold": 0.18,
    "tier3_sequence_only": 0.37
  },
  "hardware": {"gpu": "NVIDIA RTX 3090", "cpu_cores": 16, "ram_gb": 64}
}
```

SHA-256 sidecar files accompany all output files for integrity verification in downstream pipelines.

---

## 9. Constitutional Review

### Principle 1: Laptop and HPC targets considered

✅ **Satisfied.** Section 3.9 provides explicit time estimates for all hardware tiers. `--mode cnn` is documented as the practical laptop mode. Section 3.6 producer-consumer scales from 4-core CPU to 200-node GPU cluster. `--dry-run` output includes hardware-tier-appropriate time warnings.

### Principle 2: Metagenomics scale constraint (200K+ proteins)

✅ **Satisfied.** Section 1.1 explicitly frames 200K as pilot scale with honest scope. UHGP-50 (4.7M) is achievable; UHGP-100 is out of scope. Hard identity/coverage cutoffs prevent invalid contact map transfer at scale. SLURM job array (Section 6.6) enables full 200K parallelization.

### Principle 3: Biologist-friendly CLI

✅ **Satisfied.** `--gpu auto`, `--dry-run` with hardware-tier-specific time estimates, `--resume`, fail-fast error messages with actionable remediation, tqdm progress bars. Typer provides auto-generated help. Database management subcommand isolates the one-time setup step.

### Principle 4: Biological interpretability

✅ **Satisfied with caveats documented.** Per-protein `pred_mode` and `struct_hit_identity` in every output row enables interpretability without domain expertise. GradCAM limitations are explicitly disclosed (Section 5.5) with a required warning flag. Calibrated probabilities (Section 5.6) replace raw scores in downstream interpretation.

### Principle 5: Quantified performance targets

✅ **Satisfied.** Section 3.1 provides bottleneck ranking with specific speedup numbers (1000× for contact map vectorization, ~20× for batch GCN inference). Section 3.9 provides time estimates per hardware tier, explicitly labeled as estimates pending empirical benchmarking. Missing benchmarks are itemized as first-class deliverables in Section 7.

All five principles are satisfied. No revisions required.
