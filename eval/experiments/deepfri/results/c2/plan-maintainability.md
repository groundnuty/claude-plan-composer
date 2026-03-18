# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

**Target**: Annotate 200K proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog
**Date**: 2026-03-18
**Lens**: Maintainability — modularity, reusability, analyzability, testability

---

## 1. Codebase Analysis: Current Limitations

### 1.1 Architecture Inventory

The DeepFRI codebase has two prediction pathways:

- **GCN mode** (`gcn=True`): Takes a contact map (adjacency matrix `A`, shape `[1, L, L]`) and one-hot sequence (`S`, shape `[1, L, 26]`). Uses MultiGraphConv → SumPooling → Dense → FuncPredictor.
- **CNN mode** (`gcn=False`): Takes only the one-hot sequence. Used when no structure is available. Lower accuracy.

The GCN architecture concatenates intermediate GConv layer outputs (`GCNN_concatenate`) and applies sum pooling over residues. GradCAM operates on this concatenation layer to produce per-residue saliency.

### 1.2 Structural Bottlenecks

**No batching at inference**: `predict_from_PDB_dir` and `predict_from_catalogue` loop one protein at a time — `self.model([A, S], training=False).numpy()` — with no batching. Each call is a separate TF forward pass. At 200K proteins, this is the single largest throughput bottleneck.

**Variable-length sequences**: Proteins have different lengths, making naive batching impossible. The GCN's contact map is `[L, L]` — padding is required. The training code shows `padded_batch` is used during training but not inference.

**In-memory accumulation**: `self.data[chain]` stores raw tensors (contact maps) for every protein. At scale, this causes OOM before GradCAM can be computed.

**Tight coupling in `Predictor`**: The class mixes I/O (file loading), inference, state accumulation, and output formatting. This makes it impossible to test components in isolation or replace any one piece.

**TF model loading**: The `.hdf5` model with custom layer objects is loaded once per `Predictor` instance per ontology. Four ontologies × two model types (GCN/CNN) = up to 8 model loads per run.

**No streaming**: All results are held in RAM before writing. `save_predictions` dumps a monolithic JSON.

**Contact map generation**: `load_predicted_PDB` computes an `O(L²)` distance matrix using a Python double loop — extremely slow for proteins > 500 residues.

### 1.3 Dependency Risks

- Python 3.7 target; TensorFlow version unspecified — likely TF 2.x but the `tf.py_func` in `utils.py` is a TF 1.x API.
- `open(filename, 'rU')` in `load_FASTA` uses a deprecated mode (removed in Python 3.11).
- Hardcoded file paths in `load_catalogue` default argument (Flatiron Institute cluster path).
- `secrets.token_hex` used to generate a temp filename for `.pdb.gz` — non-deterministic, leaves state on disk if interrupted.

---

## 2. Design Principles

All new components should follow these invariants:

1. **Single responsibility per module**: I/O, structure retrieval, inference, scoring, and output are separate components with explicit interfaces.
2. **Testable at unit level**: Every component operates on in-memory Python objects with no file system side effects by default.
3. **Replaceable backends**: Structure source, model backend, and output sink are pluggable via interfaces (protocols/abstract base classes).
4. **Idempotent pipelines**: Re-running on a partially completed batch should skip already-annotated proteins without corruption.
5. **Fail-soft per protein**: One malformed input should not abort the entire batch.
6. **Explicit configuration over implicit defaults**: All thresholds, model paths, and batch parameters are passed explicitly, not read from global state.

---

## 3. Overall Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│                        deepfri-scale CLI                            │
│  deepfri-scale annotate --input proteins.fasta --ontology mf,bp,cc │
└─────────────┬───────────────────────────────────────────────────────┘
              │
              ▼
┌─────────────────────────────┐
│     Pipeline Orchestrator   │  ← coordinates stages, handles
│  (pipeline/orchestrator.py) │    checkpointing, progress reporting
└──────┬──────────────────────┘
       │
       ├──► Stage 1: Partition & Prioritize
       │    (pipeline/partitioner.py)
       │    - Cluster sequences by length buckets
       │    - Check structure availability (AlphaFold DB, PDB)
       │    - Assign each protein a route: GCN or CNN
       │
       ├──► Stage 2: Structure Resolution
       │    (structure/resolver.py)
       │    - AlphaFoldDB lookup by UniRef90 cluster representative
       │    - PDB BLAST for close homologs (>70% identity)
       │    - Precomputed contact maps from existing databases (CATH, SCOPe)
       │    - Fallback: CNN-only mode
       │
       ├──► Stage 3: Contact Map Preparation
       │    (structure/cmap_builder.py)
       │    - Vectorized C-alpha distance matrix computation (NumPy, not Python loop)
       │    - Store as compressed .npz; skip if cache hit
       │    - Threshold to binary adjacency at 10Å
       │
       ├──► Stage 4: Batched Inference
       │    (inference/engine.py)
       │    - Length-bucketed batching
       │    - Pad within bucket; run batched model forward pass
       │    - Support both TF (original) and ONNX backends
       │    - Streaming output — write results per batch, never accumulate all
       │
       ├──► Stage 5: Interpretability
       │    (interpret/gradcam.py)
       │    - Compute GradCAM only for high-confidence predictions (score > 0.5)
       │    - Map to known functional motifs (Pfam/InterPro)
       │    - PyMOL script generation for structure-available proteins
       │
       └──► Stage 6: Output Formatting
            (output/writer.py)
            - TSV/CSV compatible with EggNOG-mapper output format
            - Optional: GFF3, JSON-L streaming
            - Summary statistics report
```

---

## 4. Module Decomposition

### 4.1 Module Boundaries and Interfaces

```
deepfri_scale/
├── __init__.py
├── cli.py                      # Typer-based CLI; thin wrapper only
├── config.py                   # Pydantic settings; all defaults here
├── pipeline/
│   ├── orchestrator.py         # Top-level pipeline; composes stages
│   ├── partitioner.py          # Route proteins to GCN or CNN
│   └── checkpoint.py           # SQLite-backed progress tracking
├── structure/
│   ├── resolver.py             # Abstract StructureSource + concrete impls
│   ├── alphafold_db.py         # AlphaFold DB HTTP/FTP client
│   ├── pdb_blast.py            # BLAST-based homolog search
│   ├── cmap_builder.py         # Contact map computation
│   └── cmap_cache.py           # File-system cache with LRU eviction
├── inference/
│   ├── engine.py               # Abstract InferenceEngine protocol
│   ├── tf_engine.py            # TensorFlow backend (original weights)
│   ├── onnx_engine.py          # ONNX backend (CPU-optimized)
│   ├── batcher.py              # Length-bucket batching logic
│   └── model_registry.py       # Model path resolution and loading
├── interpret/
│   ├── gradcam.py              # GradCAM computation (decoupled from Predictor)
│   ├── motif_mapper.py         # Map saliency peaks to Pfam domains
│   └── confidence.py           # Calibration and score thresholding
├── output/
│   ├── writer.py               # Abstract OutputWriter protocol
│   ├── tsv_writer.py           # EggNOG-compatible TSV
│   ├── jsonl_writer.py         # Streaming JSON-L
│   └── report.py               # HTML/text summary report
└── tests/
    ├── conftest.py
    ├── fixtures/               # Minimal synthetic proteins, contact maps
    ├── unit/
    │   ├── test_partitioner.py
    │   ├── test_cmap_builder.py
    │   ├── test_batcher.py
    │   ├── test_gradcam.py
    │   └── test_output_writers.py
    ├── integration/
    │   ├── test_tf_engine.py
    │   ├── test_pipeline_small.py
    │   └── test_checkpoint_resume.py
    └── benchmark/
        ├── bench_inference.py
        └── bench_structure_resolve.py
```

### 4.2 Key Interface Contracts

**`StructureSource` protocol** (`structure/resolver.py`):
```python
class StructureSource(Protocol):
    def fetch(self, protein_id: str, sequence: str) -> Optional[ContactMap]:
        """Return a ContactMap or None if structure unavailable."""
        ...

    @property
    def priority(self) -> int:
        """Higher priority sources are tried first."""
        ...
```

Concrete implementations: `AlphaFoldDBSource`, `PDBBlastSource`, `LocalNpzSource`. Each is independently testable with mocked HTTP responses.

**`InferenceEngine` protocol** (`inference/engine.py`):
```python
class InferenceEngine(Protocol):
    def predict_batch(
        self,
        sequences: list[str],
        contact_maps: list[Optional[np.ndarray]],
        ontology: Ontology,
    ) -> list[PredictionResult]:
        """Return predictions for a batch. contact_maps entry is None → CNN mode."""
        ...

    def load(self, model_path: Path, params_path: Path) -> None: ...
```

**`OutputWriter` protocol** (`output/writer.py`):
```python
class OutputWriter(Protocol):
    def write_batch(self, results: Iterable[PredictionResult]) -> None: ...
    def finalize(self) -> None: ...
    def __enter__(self) -> OutputWriter: ...
    def __exit__(self, *args) -> None: ...
```

**`PredictionResult` dataclass** (shared data contract):
```python
@dataclass
class PredictionResult:
    protein_id: str
    ontology: Ontology
    go_terms: list[tuple[str, str, float]]  # (go_id, go_name, score)
    model_mode: Literal["gcn", "cnn"]       # which mode was used
    structure_source: Optional[str]          # provenance
    saliency_map: Optional[np.ndarray]      # per-residue, only if computed
    sequence: str
    error: Optional[str]                    # populated on per-protein failure
```

This shared type is the single coupling point between inference and output. Every output format receives the same object.

---

## 5. Structure Resolution Without De Novo Prediction

### 5.1 The Problem

For 200K gut microbiome proteins, experimental structures are rare. ESMFold/AlphaFold2 de novo prediction for 200K proteins requires ~200K GPU-hours — not feasible without HPC access.

### 5.2 Resolution Cascade (implemented as priority-ordered `StructureSource` chain)

**Tier 1 — AlphaFold Database (AFDB)**: The AFDB currently covers >200 million protein sequences via UniRef90 clusters. For gut microbiome proteins, ~60–70% of UHGP proteins have a cluster representative with a precomputed AlphaFold structure. The client fetches the `.cif` or `.pdb` file directly from `https://alphafold.ebi.ac.uk/files/AF-{uniprot_id}-F1-model_v4.pdb`.

- **Implementation**: First run MMseqs2 or DIAMOND to map UHGP proteins to UniRef90 cluster representatives at ≥70% identity. Store mapping in a SQLite lookup table. Fetch structures lazily (on demand) or in bulk pre-fetch mode.
- **Cache**: Store fetched contact maps as `.npz` files. A 200-residue protein contact map in float32 is ~160KB; as uint8 binary adjacency matrix it is ~5KB. At 200K proteins, binary storage requires ~1GB.

**Tier 2 — PDB Homolog BLAST**: For proteins with no AFDB hit, run BLASTp against PDB sequences (downloadable as `pdb_seqres.txt`, ~2M sequences). If a hit at ≥40% identity / ≥80% coverage is found, transfer the contact map from the PDB structure. This is structure-based homology annotation — well-established for functional transfer.

**Tier 3 — Precomputed Contact Map Databases**: CATH-Gene3D and SCOPe provide structural domain classifications. For proteins matching a known domain, use the domain's consensus contact map. This is approximate but retains more information than sequence-only.

**Tier 4 — Sequence-only CNN fallback**: When all structural tiers fail, route to the CNN-only DeepFRI model. This uses the same trained weights but without graph convolution — it operates purely on 1-hot sequence encoding. Score this mode's predictions with a lower confidence flag in output.

**Expected coverage for UHGP-200K** (estimate based on published UHGP analysis):
- Tier 1 (AFDB): ~55–65% of proteins
- Tier 2 (PDB homologs): ~10–15%
- Tier 3 (domain databases): ~5%
- Tier 4 (CNN-only): ~15–25%

### 5.3 Storage Strategy

Contact maps are computed once and cached. Cache layout:
```
~/.deepfri_scale/cmaps/
  {sha256_of_sequence[:2]}/
    {sha256_of_sequence}.npz   # binary adjacency matrix + seqres
```

Use SHA256 of the sequence as the key — this deduplicates identical proteins across samples. The cache is content-addressed and LRU-evictable (`cmap_cache.py`).

**Compression**: Binary adjacency matrices stored as `numpy.packbits` (1 bit per contact). A 500×500 contact map compresses from 2MB (float32) to 31KB (packed bits). At 200K proteins average 350 residues: total cache size ≈ 200K × 15KB ≈ 3GB.

---

## 6. Inference Optimization

### 6.1 Length-Bucketed Batching

The core inference problem: proteins have variable lengths. The GCN's contact map is `[L, L]`, making batching require padding to the longest protein in the batch.

**Solution — bucket batching**:
```python
BUCKETS = [(0, 256), (256, 512), (512, 1024), (1024, 2048)]
```

Proteins within the same bucket are padded to the bucket's upper bound. Buckets are processed independently. This limits wasted computation from padding.

Implementation (`inference/batcher.py`): Takes an iterator of `(protein_id, sequence, cmap_or_None)` tuples. Yields batches of uniform-padded tensors. Batch size is dynamically adjusted to fit GPU memory (larger batches for small proteins, smaller for large ones).

**Expected speedup**: Current code runs ~1 protein/second on CPU. Batched inference on GPU: ~50–200 proteins/second (depending on length distribution).

### 6.2 ONNX Export for CPU Inference

The original TF model can be exported to ONNX via `tf2onnx`. The ONNX model runs with `onnxruntime` on CPU with no TensorFlow dependency, making it viable on a laptop. Key advantages:
- No TF installation (large, version-sensitive)
- ORT CPU inference is ~2–5× faster than TF CPU for inference
- Model can be quantized to INT8 for further speedup (~2× on AVX2 hardware)

The `OnnxEngine` in `inference/onnx_engine.py` implements the same `InferenceEngine` protocol. Switching backends requires only changing the engine object passed to the orchestrator.

**Custom layer compatibility**: The GCN layers (`MultiGraphConv`, `GraphConv`, etc.) use standard TF ops (matmul, batch_dot, activation). These are supported by `tf2onnx`. `FuncPredictor` uses reshape + softmax — also supported. Export needs testing per layer type.

### 6.3 GradCAM Streaming

The current code stores all raw data (`self.data[chain]`) in memory and computes GradCAM in a second pass. At 200K proteins this causes OOM.

**Streaming GradCAM** (`interpret/gradcam.py`):
- Compute GradCAM immediately after each batch, for predictions above `saliency_threshold` (default 0.5)
- Write saliency maps to a streaming JSON-L file
- Do not retain tensors after GradCAM computation

This requires that `GradCAM` operate on passed-in tensors rather than instance state.

### 6.4 Parallelism Strategy

**Structure resolution** is I/O-bound (network + disk). Use `asyncio` with a semaphore-limited HTTP client (`alphafold_db.py`) for concurrent AFDB fetches. Separate thread pool for disk-based contact map computation.

**Inference** is compute-bound. Run one inference process per GPU (multi-GPU via subprocess, not TF's distributed training — the latter is for training, not inference).

**Pipeline overlap**: Structure resolution and inference run as overlapping stages using a producer-consumer queue. The structure resolver fills a queue; the inference engine drains it. This eliminates idle GPU time while structures are being fetched.

---

## 7. CLI and Packaging Design

### 7.1 User-Facing Interface

Target users: microbiome researchers accustomed to EggNOG-mapper (`emapper.py -i proteins.fasta -o output`).

```bash
# Minimal usage — sequence-only, CPU, no GPU needed
pip install deepfri-scale
deepfri-scale annotate -i proteins.fasta -o results/

# Full usage — with structure lookup, GPU, all ontologies
deepfri-scale annotate \
    -i proteins.fasta \
    -o results/ \
    --ontology mf bp cc ec \
    --use-structures \          # enable AlphaFold DB lookup
    --threads 16 \
    --gpu 0 \
    --output-format tsv         # EggNOG-compatible

# Resume interrupted run
deepfri-scale annotate -i proteins.fasta -o results/ --resume

# Inspect saliency for a specific protein
deepfri-scale inspect --results results/ --protein UHGG000123_1 --go GO:0016491
```

### 7.2 Packaging

`pyproject.toml` with `[project.scripts]` entry points:
```toml
[project.scripts]
deepfri-scale = "deepfri_scale.cli:app"

[project.optional-dependencies]
gpu = ["tensorflow[and-cuda]>=2.12"]
cpu = ["onnxruntime>=1.16", "onnxruntime-extensions"]
full = ["deepfri-scale[gpu]", "mmseqs2", "diamond"]
```

This allows:
- `pip install deepfri-scale[cpu]` — laptop with no GPU (ONNX backend)
- `pip install deepfri-scale[gpu]` — workstation/HPC with GPU (TF backend)
- `pip install deepfri-scale[full]` — all features including structure search tools

Model weights download is lazy on first run, with a progress bar:
```bash
deepfri-scale models download  # explicit download
# OR auto-download on first annotate run with user confirmation
```

### 7.3 Configuration

All configuration via Pydantic `Settings` class (`config.py`), supporting:
- Environment variables (`DEEPFRI_MODEL_DIR`, `DEEPFRI_CACHE_DIR`)
- Config file (`~/.deepfri_scale/config.toml`)
- CLI flags (highest priority)

No hardcoded paths anywhere. This eliminates the current hardcoded Flatiron Institute path in `load_catalogue`.

---

## 8. Interpretability

### 8.1 GradCAM — Current Mechanism

The existing `GradCAM` class in `Predictor.py` is well-designed for a single protein but has scaling issues (in-memory data retention). It computes the weighted combination of `GCNN_concatenate` layer activations with respect to a class index gradient.

The output is a per-residue importance score, normalized 0–1. This is biologically meaningful: high-scoring residues are predicted functional residues.

### 8.2 Making Saliency Biologically Verifiable

**Problem**: A saliency profile over a sequence is opaque without biological context. A biologist needs to know *what* the important residues correspond to functionally.

**Solution — Pfam/InterPro domain overlay** (`interpret/motif_mapper.py`):
1. Run `hmmscan` against Pfam-A to annotate domains in each protein
2. Overlay GradCAM scores with domain boundaries
3. Report: "Residues 45–98 (PF00072, Response regulator receiver domain) have mean saliency 0.73 for GO:0000156"
4. If a saliency peak falls in an annotated catalytic site (from UniProt active site annotations), flag it as "supported by known functional annotation"

This creates a chain of evidence: DeepFRI predicts kinase activity → saliency peaks at residues 120–135 → Pfam identifies this as PF00069 (Protein kinase domain) → two active-site residues (Lys143, Asp166) are among the top-5 salient residues.

**Output format** (`output/tsv_writer.py`): A dedicated column `EVIDENCE` in the output TSV:
```
UHGG000123_1  GO:0016491  0.87  oxidoreductase activity  GCN  PF00067:Cytochrome_P450,res_247-260_saliency=0.91
```

### 8.3 Confidence Calibration (`interpret/confidence.py`)

DeepFRI's raw output is a softmax probability, not a calibrated confidence. A score of 0.87 does not mean 87% precision at that threshold. The tool should:

1. Provide pre-computed precision-recall tables (from the original DeepFRI validation sets) as JSON lookup files
2. Report estimated precision at the observed score: "At score 0.87 for MF predictions, expected precision is ~72%"
3. Flag CNN-mode predictions with a `LOW_CONFIDENCE` marker since the CNN model has ~15% lower F1 than GCN

### 8.4 PyMOL Integration

For proteins with resolved structures, generate a PyMOL script (`interpret/pymol_viz.py`, refactored from `viz_gradCAM.py`):
```python
def generate_pymol_script(
    protein_id: str,
    structure_path: Path,
    saliency: np.ndarray,
    go_term: str,
    output_path: Path,
) -> None: ...
```

The script colors residues by saliency (blue→red) and highlights the top-10 salient residues. This is the existing functionality, refactored as a standalone function callable from both CLI and Python API.

---

## 9. Workflow Integration

### 9.1 EggNOG-mapper Compatibility

The default output TSV format mirrors EggNOG-mapper's `*.emapper.annotations` format:
```
#query  seed_ortholog  evalue  score  eggNOG_OGs  max_annot_lvl  COG_category  ...  GOs  EC  ...
```

This allows downstream tools (Anvi'o, MicrobeAnnotator, DRAM) to consume DeepFRI output without format conversion. An explicit `--output-format eggnog` flag triggers this mode.

### 9.2 Snakemake Integration

Provide a Snakemake wrapper (`workflow/deepfri_scale.smk`):
```python
rule deepfri_annotate:
    input: "proteins/{sample}.faa"
    output: "annotations/{sample}.deepfri.tsv"
    params:
        ontology = config.get("deepfri_ontology", "mf bp cc"),
        threads = config.get("deepfri_threads", 8)
    shell:
        "deepfri-scale annotate -i {input} -o {output} "
        "--ontology {params.ontology} --threads {params.threads}"
```

### 9.3 Nextflow Integration

A Nextflow module (`modules/deepfri_scale.nf`) follows nf-core conventions, allowing drop-in integration into nf-core pipelines like `nf-core/funcscan`.

### 9.4 Pipeline Position

DeepFRI-scale should be positioned as a post-Prodigal / post-Prokka annotation step:
```
Raw reads → Assembly (Megahit/SPAdes) → ORF calling (Prodigal) →
→ Clustering (MMseqs2 UHGG) → [EggNOG-mapper, HUMAnN, DeepFRI-scale] →
→ Functional profile table
```

---

## 10. Maintainability Analysis

### 10.1 Tightly Coupled Components in Original Code

| Component | Problem | Solution |
|-----------|---------|----------|
| `Predictor` mixes I/O, inference, state | Cannot test inference without files | Separate into `FileLoader`, `InferenceEngine`, `ResultStore` |
| `load_predicted_PDB` O(L²) Python loop | Performance bug embedded in parsing | Extract to `cmap_builder.py` with vectorized NumPy |
| `GradCAM` tied to `Predictor.data` dict | Cannot compute saliency without running predict first | Decouple: `GradCAM.heatmap` takes explicit tensors |
| Hardcoded layer name `'GCNN_concatenate'` | Breaks if model architecture changes | Read from `model_params.json`; add `gradcam_layer` field |
| CSV/JSON output inline in `Predictor` | Cannot change output format without touching inference code | `OutputWriter` protocol |
| Model loading in `__init__` | Cannot mock for unit tests | Constructor injection of model object |

### 10.2 Unclear Boundaries

**`seq2onehot` is duplicated** — defined in both `deepfrier/utils.py` and `preprocessing/PDB2TFRecord.py`. A shared `encoding.py` module eliminates this.

**Ontology handling is implicit**: the string `'mf'` is passed around with no type safety. A `Ontology` enum prevents invalid values and enables IDE support.

**The `thresh` array** (0.1 for all terms) is hardcoded in `_load_model`. This should be a parameter — different ontologies and use cases may warrant different thresholds.

### 10.3 Decisions That Will Make Future Changes Expensive

**TF `.hdf5` format**: Custom layer objects (`MultiGraphConv`, etc.) must be registered every time the model is loaded. If a layer is refactored, old `.hdf5` files become unloadable. Mitigation: export to SavedModel format (stable, no custom object registration needed) and to ONNX for portability.

**Storing raw contact maps in `self.data`**: Any future feature (PPI prediction, domain annotation) that needs per-protein data will perpetuate this pattern. Switch to a streaming/generator model where data is not retained after inference.

**One `Predictor` per ontology**: The current design instantiates a `Predictor` per ontology (4 instantiations). Each loads a model. Batching predictions across ontologies in a single forward pass is impossible without architectural change. This is acceptable for now but should be documented as a future optimization point.

### 10.4 Modularity for PPI Extension

The architecture is designed to accommodate protein-protein interaction (PPI) prediction as a future module:

- The `InferenceEngine` protocol can be implemented by a `PPIEngine` that takes pairs of `PredictionResult` objects as input
- Shared embeddings (the GCN's `GCNN_concatenate` output) should be extractable and cacheable — add `embed_batch()` method to `InferenceEngine` protocol returning residue-level embeddings before sum pooling
- The `Pipeline Orchestrator` accepts a list of stages — a PPI stage can be inserted after function prediction

The `PredictionResult.saliency_map` field is already designed as optional, so function prediction results are valid without saliency. PPI results would use a different result type that references two `PredictionResult` objects.

---

## 11. Testing Strategy

### 11.1 Unit Tests

Each module is tested independently with synthetic fixtures (no real model weights required for most tests):

| Module | Test approach |
|--------|--------------|
| `partitioner.py` | Mock `StructureSource`; verify routing logic for each tier |
| `cmap_builder.py` | Synthetic PDB file with known distances; verify O(L²) matrix values |
| `batcher.py` | Lists of sequences of varying lengths; verify bucket assignment and padding |
| `gradcam.py` | Synthetic model (small dense network); verify gradient computation |
| `tsv_writer.py` | Write to `io.StringIO`; assert column names and delimiter |
| `checkpoint.py` | In-memory SQLite; verify resume logic |

Test fixtures (`tests/fixtures/`): a 50-residue synthetic protein, a 200×200 random contact map, a minimal pre-trained model with 5 GO terms (stored as SavedModel, ~1MB).

### 11.2 Integration Tests

- `test_tf_engine.py`: Load the real pre-trained MF-GCN model; predict on 3 example proteins from `DeepFRI/examples/`; assert known GO terms are predicted with expected scores (regression test)
- `test_pipeline_small.py`: Run end-to-end on a 10-protein FASTA with mocked structure resolution; assert output TSV has correct format and all proteins appear
- `test_checkpoint_resume.py`: Run pipeline on 20 proteins; interrupt after 10; resume; assert no duplicates and all 20 proteins appear in final output

### 11.3 Benchmark Tests

```bash
# Run benchmarks (excluded from CI by default, run with pytest -m benchmark)
pytest tests/benchmark/ -m benchmark --benchmark-autosave
```

- `bench_inference.py`: Time per-protein throughput for batch sizes 1, 8, 32; for lengths 100, 300, 600, 1200
- `bench_structure_resolve.py`: AFDB fetch latency; cache hit rate simulation

### 11.4 Validation Against Known Annotations

The UHGP catalog has known annotations from EggNOG-mapper for many proteins. Use these as a validation set:
- Take 1000 UHGP proteins with known GO terms from EggNOG-mapper
- Run DeepFRI-scale on them
- Report precision/recall/F1 per ontology
- Compare GCN vs CNN mode for proteins with/without structures

This validation should be run as a scheduled CI job on a GPU node when model weights are updated.

---

## 12. Resource Requirements and Performance Targets

### 12.1 Minimal Configuration (Laptop, No GPU)

**Hardware**: MacBook Pro M-series or equivalent, 16GB RAM, no GPU
**Backend**: ONNX runtime on CPU
**Features**: CNN-only mode (no structure lookup by default); can optionally enable AFDB lookup if internet available

| Metric | Target |
|--------|--------|
| Throughput (CNN mode) | ~200 proteins/min (1 ontology) |
| Time for 200K proteins (4 ontologies) | ~67 hours (not recommended — use subsample) |
| RAM usage | < 4GB peak |
| Disk (models + cache) | < 5GB |
| Recommended use case | <5K proteins, single ontology |

For exploratory analysis on a laptop, recommend running on a 10K random subsample and projecting. Document this clearly in the CLI help.

### 12.2 Full Configuration (Workstation/HPC Node with GPU)

**Hardware**: 8-core CPU, 32GB RAM, 1× NVIDIA A100 40GB (or equivalent)
**Backend**: TensorFlow GPU or ONNX-CUDA
**Features**: All tiers, all ontologies, GradCAM enabled

| Metric | Target |
|--------|--------|
| Throughput (GCN mode, batched) | ~2,000–5,000 proteins/min |
| Throughput (CNN mode, batched) | ~5,000–10,000 proteins/min |
| Time for 200K proteins (4 ontologies) | 3–8 hours total |
| Structure resolution (AFDB) | ~1K fetches/min (async, cached) |
| RAM usage | < 16GB peak |
| GPU VRAM usage | < 20GB (adjustable via `--batch-size`) |
| Disk (models + contact map cache) | < 10GB |

### 12.3 HPC Cluster (Multi-Node, Snakemake/Nextflow)

Partition the 200K proteins into 20 chunks of 10K. Run each chunk as an independent job. Merge output TSVs. Total wall time: < 2 hours with 20 parallel GPU jobs.

The checkpoint system (`checkpoint.py`) uses SQLite which is not safe for concurrent multi-process writes. For HPC, use file-based locking or split the input and merge outputs post-hoc (simpler and more robust).

---

## 13. Implementation Roadmap

### Phase 1 — Foundation (Weeks 1–3)
- [ ] Extract `encoding.py`, `cmap_builder.py` from original code (vectorized NumPy)
- [ ] Define `Ontology` enum, `PredictionResult`, `InferenceEngine` protocol, `OutputWriter` protocol
- [ ] Implement `TfEngine` wrapping original `Predictor` logic, with batching
- [ ] Implement `batcher.py` with bucket logic
- [ ] Implement streaming TSV writer
- [ ] Write unit tests for all above (no model weights needed)
- [ ] `pyproject.toml` with `deepfri-scale` entry point; `pip install deepfri-scale[cpu]` works

### Phase 2 — Structure Resolution (Weeks 4–6)
- [ ] `AlphaFoldDBSource`: async HTTP client, rate-limited, with retry
- [ ] `PDBBlastSource`: BLASTp wrapper (requires local BLAST + PDB seqres)
- [ ] `cmap_cache.py`: content-addressed cache with stats reporting
- [ ] `partitioner.py`: sequence-to-tier routing
- [ ] Integration test: 10-protein pipeline with AFDB mock
- [ ] ONNX export of GCN and CNN models

### Phase 3 — Interpretability and Output (Weeks 7–8)
- [ ] Refactor `GradCAM` to stateless function
- [ ] `motif_mapper.py`: `hmmscan` wrapper + domain overlay
- [ ] `confidence.py`: calibration table lookup
- [ ] `pymol_viz.py`: standalone PyMOL script generator
- [ ] EggNOG-mapper output format flag
- [ ] HTML summary report (protein count, tier breakdown, top GO terms)

### Phase 4 — Scaling and Validation (Weeks 9–11)
- [ ] `checkpoint.py`: SQLite-backed resume
- [ ] End-to-end benchmark on 1K proteins (GPU and CPU)
- [ ] Validation against UHGP EggNOG annotations (1K subset)
- [ ] Snakemake and Nextflow wrappers
- [ ] Documentation: `--help` text, README with quick-start

### Phase 5 — Release Hardening (Week 12)
- [ ] Full 200K UHGP run benchmark on HPC node
- [ ] CI pipeline: linting (ruff), type checking (mypy), unit tests, integration tests with minimal model
- [ ] PyPI release with semantic versioning

---

## 14. Critical Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|-----------|
| ONNX export fails for custom GCN layers | Medium | High | Test early in Phase 1; fallback to TF SavedModel if needed |
| AlphaFold DB API rate limits | Medium | Medium | Implement exponential backoff; support local AFDB mirror |
| GradCAM incompatible with ONNX backend | High | Low | GradCAM always runs on TF backend; ONNX used for inference only |
| UHGP proteins at sequence boundaries of training set | Low | Medium | Report sequence identity to nearest training protein as provenance |
| TF 1.x/2.x compatibility in original code | High | Medium | Pin TF version in dependencies; test both major versions |
| Contact map cache disk exhaustion | Low | High | Implement LRU eviction with configurable size limit |

---

## 15. Summary of Maintainability Improvements Over Original

| Concern | Original Code | This Plan |
|---------|--------------|-----------|
| Testability | Predictor requires real files and model weights | All components unit-testable with mocks and synthetic fixtures |
| Coupling | I/O, inference, output mixed in Predictor class | Three separate protocol-based components |
| Extensibility | Adding PPI requires touching Predictor | PPI implemented as new InferenceEngine + new stage |
| Reproducibility | Random temp filenames; global model state | Deterministic cache keys; explicit configuration; checkpoint/resume |
| Portability | TF 2.x + Python 3.7 only | ONNX backend enables TF-free CPU execution; pyproject.toml dependencies |
| Scalability | One protein at a time, all in memory | Batched inference, streaming output, async structure resolution |
| Observability | print() statements | Structured logging (structlog); progress bar (rich); benchmark markers |
| User experience | Manual script invocation | `pip install && deepfri-scale annotate` |
