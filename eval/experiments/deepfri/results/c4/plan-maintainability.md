# Plan

## DeepFRI at Metagenomics Scale: Scalability Plan with Maintainability Assessment

**Target**: Annotate 200,000 proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog using Gene Ontology (GO) terms and Enzyme Commission (EC) numbers via DeepFRI's GCN-based approach.

---

## 1. Codebase Diagnosis

### 1.1 What the current code actually does

DeepFRI consists of two model types sharing one `Predictor` class:

- **GCN mode** (`gcn=True`): takes a contact map adjacency matrix `A` (shape `[1, N, N]`) and one-hot sequence `S` (shape `[1, N, 26]`) as inputs. Applies two MultiGraphConv layers, sum-pooling, dense layers, and a softmax output of shape `[n_goterms, 2]` (positive/negative per term). Requires a protein structure (`.pdb` or `.npz` with C-alpha distance matrix).
- **CNN mode** (`gcn=False`): takes only the one-hot sequence through a pre-trained LSTM language model combined with a dense embedding. No structure required.

Both modes share the same output format and GradCAM interpretability machinery.

### 1.2 Scalability defects

| Defect | Location | Impact at 200K scale |
|--------|----------|----------------------|
| One-at-a-time inference loop | `predict_from_catalogue`, `predict_from_PDB_dir` | GPU utilization near 0%; effectively serial |
| O(N²) Python distance computation | `load_predicted_PDB` nested loop over residues | 10–30 seconds per protein for 300-residue proteins |
| Entire output held in memory | `self.Y_hat`, `self.data`, `self.prot2goterms` | OOM at ~10K+ proteins |
| No checkpointing | All prediction methods | Any failure discards all work |
| No structure retrieval automation | User must supply PDB or npz | Unusable for novel metagenomic proteins |
| Pinned ancient dependencies | `setup.py`: TF 2.3.1, numpy 1.18.5 | Incompatible with modern hardware/OS |
| Hardcoded HPC paths | `utils.py` line 238: `/mnt/home/dberenberg/...` | Fails everywhere outside Flatiron |
| GradCAM requires data in memory | `self.data[chain]` retains tensors | Prohibits streaming |
| Score threshold hardcoded at 0.1 | `Predictor._load_model` | No per-protein or per-class tuning |

### 1.3 Tight coupling and unclear boundaries

**Tightly coupled components (will make changes expensive):**
- `Predictor` owns model loading, file parsing, prediction, output formatting, AND GradCAM — all in one class. Any change to output format requires touching inference logic.
- `_load_cmap` is responsible for file format detection (`.pdb`, `.npz`, `.pdb.gz`), distance matrix computation, thresholding, and tensor shaping — four distinct concerns in ~30 lines.
- The `gcn` boolean flag controls what is effectively a different model contract, but this is resolved at the `predict.py` script level by reading a JSON config, not by the class hierarchy.
- `predict_from_catalogue` is structurally identical to `predict_from_PDB_dir` with the only difference being catalogue parsing — should be one method with an injected path resolver.

**Magic strings and implicit contracts:**
- `model_config.json` uses top-level keys `'cnn'` and `'gcn'` with nested `'models'`, `'gcn'`, `'layer_name'` — this schema is implicit and not validated.
- GradCAM layer name `'GCNN_concatenate'` is a hardcoded default that silently fails if the model was trained with different layer names.
- `FuncPredictor` uses `output[:, :, 0]` slice to extract scores — the positional indexing into the `[n_goterms, 2]` tensor is implicit and undocumented.

**Decisions that will become expensive:**
- TF-specific `custom_objects` in `load_model` tie the serialized `.hdf5` format to TensorFlow. Migrating to ONNX, PyTorch, or any other runtime requires rewriting the layer registration mechanism.
- Storing the entire prediction matrix `self.Y_hat` as a dense `[N_proteins, n_goterms]` float array in memory (347 GO terms × 200K proteins × 8 bytes = 555 MB just for MF; multiply by 4 ontologies) will OOM at scale.
- `seq2onehot` constructs and looks up from a full `(26×26)` identity matrix for every token — this works at small scale but is needlessly slow.

---

## 2. Architecture Overview

The solution is organized as a layered pipeline with four stages and strict interface contracts between them:

```
┌─────────────────────────────────────────────────────────────────┐
│                        CLI Entry Point                           │
│              deepfri-scale annotate <fasta> [options]            │
└────────────────────────┬────────────────────────────────────────┘
                         │
         ┌───────────────▼───────────────┐
         │      Pipeline Orchestrator     │
         │  (checkpoint-aware, streaming) │
         └───┬───────────────────────────┘
             │
   ┌─────────▼──────────┐    ┌──────────────────────────┐
   │  Structure Resolver │    │   Sequence Featurizer    │
   │  (tiered lookup)   │    │   (seq2onehot, ESM-2)    │
   └─────────┬──────────┘    └──────────┬───────────────┘
             │                          │
   ┌─────────▼──────────────────────────▼───────────────┐
   │              Batched Inference Engine                │
   │         (ONNX Runtime, length-bucketed)             │
   └─────────────────────────┬───────────────────────────┘
                             │
   ┌─────────────────────────▼───────────────────────────┐
   │          Post-processing & Interpretability          │
   │      (GradCAM, calibration, functional site map)    │
   └─────────────────────────┬───────────────────────────┘
                             │
   ┌─────────────────────────▼───────────────────────────┐
   │                  Output Writers                      │
   │       (TSV/CSV/JSON/Parquet, streaming)             │
   └─────────────────────────────────────────────────────┘
```

Each stage is a separate Python module with a typed interface, independently testable and replaceable.

---

## 3. Structure Resolution at Metagenomics Scale

### 3.1 The core challenge

DeepFRI's GCN requires a protein contact map — a binary adjacency matrix derived from 3D Cα distances. Computing structures de novo for 200K proteins is not feasible as a routine step. The solution is a tiered lookup strategy that avoids de novo prediction for the vast majority of proteins.

### 3.2 Tiered structure resolution

**Tier 1: Precomputed database lookup (expected coverage: 80–90% of UHGP)**

Use MMseqs2 to search all 200K UHGP sequences against FoldComp-compressed structure databases in priority order:

1. AlphaFold Protein Structure Database (214M proteins as of 2024, downloaded via FoldComp at 2.9 GB for Swiss-Prot or 1.1 TB for TrEMBL)
2. ESM Metagenomic Atlas High-Quality subset (114 GB in FoldComp format, 225M high-confidence metagenomic structures — directly relevant to gut microbiome)
3. PDB (structures with experimental validation — used when available for higher accuracy)

MMseqs2 parameters: `--min-seq-id 0.30 --coverage 0.70 -s 7.5`. A 30% sequence identity threshold is sufficient for contact map transfer because structural similarity is conserved at this level and the GCN's graph convolution is tolerant of minor adjacency differences.

FoldComp enables random-access retrieval of individual structures without decompressing the entire database. For a hit, contact maps are extracted via FoldComp's Python API and saved as `.npz` files (Cα distance matrix + sequence), matching the format expected by `Predictor._load_cmap`.

**Tier 2: On-demand ESMFold for remaining proteins (expected: 10–20% of UHGP)**

For proteins with no database hit, ESMFold (available via the `esm` PyPI package from Meta) predicts structures from sequence alone using a protein language model. It is 6× faster than AlphaFold2 and requires no MSA computation, making it practical for batch use.

- GPU performance: ~1–2 proteins/second for ~300-residue proteins → 20K orphan proteins in ~3–5 hours on one A100
- CPU performance: ~0.1–0.2 proteins/second → same set in 28–55 hours, parallelizable across cores
- Filter by pLDDT confidence score: only use ESMFold predictions with mean pLDDT ≥ 60 for GCN input; fall back to CNN for low-confidence predictions
- This is the critical gate: ESMFold is not run on all 200K proteins, only on those with no precomputed hit

**Tier 3: Sequence-only CNN fallback (for remaining proteins or no-GPU environments)**

DeepFRI already includes a CNN-mode predictor that uses only the sequence (via a pre-trained LSTM language model). This is the fallback for proteins where no structure exists and ESMFold cannot be run. On a laptop CPU, this is the primary prediction mode. CNN predictions have lower precision for some function classes but still outperform BLAST-based methods.

Each protein in the final output is annotated with which tier was used: `structure_source` field takes values `pdb`, `alphafold`, `esmatlas`, `esmfold`, or `sequence_only`. This allows downstream researchers to filter by confidence in the structural basis of predictions.

### 3.3 Contact map storage

Computed contact maps are cached to disk as compressed `.npz` files:
- Format: `{'C_alpha': distance_matrix, 'seqres': sequence_string}`
- Matches existing `Predictor._load_cmap` expectations — no downstream changes required
- Estimated storage: 200K proteins × 300 residues average → ~360 KB uncompressed per protein → ~60–100 KB per compressed `.npz` → **12–20 GB total for 200K proteins**
- This is entirely feasible on a laptop (with an SSD) or workstation
- Contact maps are content-addressed by a hash of the input sequence, enabling safe re-use across runs

For HPC environments, contact maps can be stored in a shared directory accessible across compute nodes, enabling parallelization across jobs without duplicate work.

---

## 4. Inference Optimization

### 4.1 ONNX conversion

The core optimization is converting the trained TensorFlow `.hdf5` model to ONNX format using `tf2onnx`. This has already been validated by the Metagenomic-DeepFRI project, which reports 2–12× speedup over standard TF inference. The custom Keras layers (`MultiGraphConv`, `GraphConv`, `FuncPredictor`, `SumPooling`) require explicit ONNX opset mapping, but their operations (batch matrix multiplication, dense projection, softmax) are all expressible in ONNX opset 13+.

ONNX Runtime benefits:
- **GPU**: Uses CUDA Execution Provider with memory-efficient graph execution
- **CPU**: Uses Intel OpenVINO or Microsoft MLAS backends for SIMD acceleration; ONNX Runtime CPU is typically 2–3× faster than TF CPU for inference-only workloads
- **Quantization**: INT8 quantization for CPU deployments reduces memory bandwidth and improves throughput by ~3× at minimal accuracy cost (≤1% AU-PRC drop on standard benchmarks)

Provide a one-time conversion utility:
```
deepfri-scale export-model --input trained_models/model_config.json --output models/onnx/
```

This is run once by the user or as part of the package installation post-step, not at inference time.

### 4.2 Length-bucketed batching

Variable-length proteins make naive batching inefficient — padding a 50-residue protein to a 1000-residue batch wastes 95% of computation. The solution is to sort proteins into length buckets and pad only within each bucket.

**Bucket boundaries** (based on UHGP length distribution, which peaks at 200–400 residues):
```
[0–64], [64–128], [128–256], [256–512], [512–1024], [1024+]
```

Within each bucket, proteins are sorted by length and batched with padding to the longest protein in the batch. Contact maps (N×N) are padded with zeros; sequence tensors (N×26) are padded with zeros.

Batching is implemented as a `BucketedBatcher` class that accepts an iterator of `(protein_id, contact_map, sequence)` tuples and yields batches. This class is independent of the model and testable in isolation.

**Batch size guidance**:
- GPU (≥8 GB VRAM): batch_size=32 for GCN, 128 for CNN
- GPU (2–4 GB VRAM): batch_size=8–16 for GCN, 32–64 for CNN
- CPU (8+ cores): batch_size=8 for GCN, 32 for CNN (ONNX Runtime handles thread parallelism internally)
- Laptop CPU (4 cores): batch_size=4 for GCN, 16 for CNN

### 4.3 Streaming and checkpointing

The current `Predictor` accumulates all results in memory — `self.Y_hat`, `self.data`, `self.prot2goterms` — before writing. At 200K proteins this will exhaust RAM on most systems.

**Replace with streaming writes**:
- Each batch of predictions is immediately written to an output file (TSV/Parquet) and flushed
- A checkpoint file records the last completed protein ID and batch number
- On restart, the pipeline skips already-processed proteins
- The checkpoint format is a simple JSON file: `{"completed": ["prot_1", "prot_2", ...], "last_batch": 42}`
- For large runs, completed IDs are stored in a SQLite database (O(1) lookup) rather than a growing list

**Memory footprint at 200K scale** (with streaming):
- Peak RAM: one batch × (batch_size × max_seq_len × 26 floats for sequence + batch_size × max_seq_len² floats for contact map) + model weights (~500 MB for GCN)
- Example: batch_size=32, max_seq_len=512 → 32×512×26×4 + 32×512×512×4 bytes ≈ 1.7 MB + 268 MB → ~270 MB per batch → well within 8 GB RAM

### 4.4 Parallelism strategy

The pipeline separates I/O-bound and compute-bound work:

```
Thread pool (I/O):           GPU/CPU (compute):
  Fetch contact maps     →     Batch inference
  Decode FoldComp             ONNX Runtime
  Load npz files        ←     Write results
```

Use Python's `concurrent.futures.ThreadPoolExecutor` for contact map loading (I/O-bound) while the main thread drives ONNX inference (compute-bound). For HPC environments, Snakemake or Nextflow rules distribute the 200K proteins across nodes, with each node processing a shard.

### 4.5 Performance targets

| Environment | Configuration | Estimated throughput | Time for 200K proteins |
|-------------|---------------|---------------------|------------------------|
| Laptop (no GPU) | CPU ONNX INT8, CNN mode | ~50 proteins/sec | ~1.1 hours |
| Laptop (no GPU) | CPU ONNX, GCN mode (if structures pre-fetched) | ~10 proteins/sec | ~5.5 hours |
| Workstation (GPU) | CUDA ONNX, GCN batched | ~200 proteins/sec | ~17 minutes |
| HPC node (A100) | CUDA ONNX, GCN batched | ~500 proteins/sec | ~7 minutes |
| HPC cluster (8 nodes) | Parallel shards | ~4000 proteins/sec | ~50 seconds |

These estimates assume structures are already resolved. Structure resolution (MMseqs2 search + FoldComp retrieval) is a one-time cost per catalog and runs separately.

---

## 5. CLI and Packaging

### 5.1 Packaging design

Replace the current `setup.py` (pinning TF 2.3.1, NumPy 1.18.5) with a `pyproject.toml` (PEP 517/518) that specifies:
- Minimum Python 3.9+
- TensorFlow ≥ 2.12 OR onnxruntime ≥ 1.16 (runtime is selectable)
- NumPy ≥ 1.23, Biopython ≥ 1.80, click ≥ 8.0, tqdm ≥ 4.0
- Optional `[gpu]` extra: `onnxruntime-gpu`, `torch` (for ESMFold)
- Optional `[full]` extra: `mmseqs2` wrapper, `esm` (Meta's library)
- Conda recipe published to bioconda for biologist-friendly installation

Model weights are downloaded on first use via a built-in `deepfri-scale download-models` command, not bundled in the package. Models are stored in `~/.deepfri_scale/models/` following XDG conventions.

### 5.2 CLI design

Target audience: microbiome researchers familiar with EggNOG-mapper and HUMAnN. The CLI mirrors their conventions.

**Primary command**:
```bash
deepfri-scale annotate \
  --input proteins.faa \
  --outdir results/ \
  --ontology mf bp cc ec \
  --threads 8 \
  [--gpu] \
  [--saliency] \
  [--structure-db alphafold esmatlas] \
  [--checkpoint results/checkpoint.json]
```

**Output** (in `results/`):
```
proteins_MF_predictions.tsv       # Tab-separated, EggNOG-compatible columns
proteins_BP_predictions.tsv
proteins_CC_predictions.tsv
proteins_EC_predictions.tsv
proteins_saliency.json             # GradCAM saliency (if --saliency)
proteins_structure_sources.tsv    # Which tier each protein used
run_summary.txt                   # Stats: N proteins, N with structure, runtime
```

**TSV output columns** (EggNOG-mapper-compatible):
```
#protein_id  go_term  score  go_name  ontology  structure_source  model_version
UHGP001234   GO:0005524  0.987  ATP binding  MF  alphafold  deepfri_gcn_v1.1
```

**Additional commands**:
```bash
deepfri-scale download-models          # Download pretrained ONNX models
deepfri-scale export-model --tf-dir    # Convert TF models to ONNX (one-time)
deepfri-scale resolve-structures \     # Run structure resolution independently
  --fasta proteins.faa \
  --outdir structures/ \
  --db alphafold esmatlas \
  --esmfold                            # Enable on-demand ESMFold for misses
deepfri-scale visualize \             # Post-hoc saliency visualization
  --saliency proteins_saliency.json \
  --protein UHGP001234 \
  --go-term GO:0005524
```

### 5.3 Hardware auto-detection

At startup, the tool detects available hardware and configures itself:
```
[INFO] Hardware: 4 CPU cores, no GPU detected
[INFO] Mode: CPU inference with ONNX Runtime (INT8)
[INFO] Estimated throughput: ~50 proteins/sec (CNN), ~10 proteins/sec (GCN)
[INFO] Tip: Run with --structure-db none to use CNN mode (faster on CPU)
```

Users who install the `[gpu]` extra automatically get CUDA-backed ONNX Runtime without any configuration.

---

## 6. Interpretability

### 6.1 Current state and limitations

DeepFRI already implements GradCAM (`Predictor.compute_GradCAM`, `viz_gradCAM.py`). The implementation backpropagates gradients through the `GCNN_concatenate` layer to produce per-residue saliency scores. Independent research has documented that GradCAM saliency in DeepFRI produces broad relevance regions rather than specific residue-level attribution, and that salient residues do not show strong statistical separation (see "DeepFRI Demystified" preprint, arXiv:2512.00642).

This is a genuine limitation of the underlying gradient-based method. The plan addresses it honestly rather than overstating interpretability.

### 6.2 Interpretability layer design

The interpretability module provides four complementary outputs, each with different trust levels communicated to the user:

**Output 1: GradCAM saliency map (existing, extended)**
- Per-residue attention weights for each predicted GO term
- Normalized to [0, 1] range
- Exported as JSON (existing) and optionally as BED-format files for genome browser visualization
- PyMOL script generated automatically when structure is available (already in `viz_gradCAM.py`, made automatic)
- **Trust level communicated**: "Shows which residues most influenced the prediction. Broad regions are expected; do not interpret individual residue weights as binary active/inactive."

**Output 2: Known functional site overlap**
- After computing saliency maps, cross-reference high-saliency residues (top 10%) against:
  - UniProt functional annotations (active sites, binding sites) — retrieved by sequence similarity to UniProt entries
  - InterPro domain boundaries for matched domains
- Report: "Predicted GO:0005524 (ATP binding) — saliency peak at residues 45–72 overlaps Walker-A motif (GxGxxG) annotated in 3 UniProt orthologs"
- This gives biologists a concrete functional hypothesis to follow up
- **Trust level**: "Cross-reference of model attention with known annotations from related proteins."

**Output 3: Confidence calibration**
- DeepFRI's raw scores (from the `[:,:,0]` slice of the softmax output) are not calibrated probabilities
- Apply temperature scaling using a held-out calibration set (from the DeepFRI test set) to produce calibrated confidence scores
- Report both raw score and calibrated confidence: `score=0.87, calibrated_confidence=0.73`
- **Trust level**: "Calibrated confidence approximates precision at this score threshold on held-out data."

**Output 4: Evidence summary column**
- Each prediction row includes an `evidence` column summarizing all available evidence:
  ```
  GO:0005524 | score=0.987 | calibrated=0.94 | structure_source=alphafold_pLDDT=85 | saliency_motif=Walker-A | similar_UniProt=P12345(ATP binding, 42% id)
  ```
- This single column gives a biologist enough information to judge whether to follow up a prediction without reading documentation

### 6.3 What interpretability cannot claim

The plan does not claim that saliency maps identify causal functional residues — current evidence suggests GradCAM-based attribution in GCNs is sensitive to graph topology and may highlight residues that are structurally important rather than functionally determining. The interpretation is: "the model attended to these regions when making this prediction," not "mutating these residues will abolish function." This distinction is documented in the tool's output and README.

---

## 7. Workflow Integration

### 7.1 EggNOG-mapper compatibility

The primary output format (TSV) is designed to be column-compatible with EggNOG-mapper v2's output. Columns present in both tools (`#query`, `GO_terms`, `EC`) use identical column names and formatting. This allows users to concatenate or join DeepFRI-scale results with EggNOG-mapper results using standard Unix tools or pandas.

Difference: DeepFRI-scale adds `score`, `structure_source`, and `evidence` columns not present in EggNOG. These are placed after the standard EggNOG columns so that existing downstream scripts that select by column index or name continue to work.

### 7.2 Snakemake integration

Provide a reusable Snakemake module (`workflows/snakemake/deepfri.smk`):

```python
# In user's Snakefile:
module deepfri:
    snakefile: "path/to/deepfri.smk"
    config: config["deepfri"]

use rule * from deepfri

# Or drop-in after prodigal + eggnog:
rule annotate_proteins:
    input:
        fasta="results/proteins.faa",
        eggnog="results/eggnog.tsv"
    output:
        deepfri="results/deepfri_MF_predictions.tsv"
    shell:
        "deepfri-scale annotate --input {input.fasta} --outdir results/ --ontology mf"
```

The Snakemake module handles:
- Splitting 200K proteins into N shards for cluster parallelism
- Gathering and merging shard outputs
- Structure resolution as a separate rule (run once per catalog, reused across analyses)

### 7.3 Nextflow module

A Nextflow DSL2 module (`workflows/nextflow/deepfri.nf`) for integration with nf-core pipelines. The module accepts a `Channel` of FASTA files and emits TSV annotation channels, following nf-core module conventions.

### 7.4 Bioconda recipe

Publish a Bioconda recipe so the tool is installable with:
```bash
conda install -c bioconda deepfri-scale
```

This is the most important distribution channel for the target audience (microbiome researchers who are accustomed to Bioconda for tools like HUMAnN3, QIIME2, Prokka).

---

## 8. Modular Architecture for Future Extension

### 8.1 Package structure

```
src/deepfri_scale/
├── cli.py                  # Click entry points; no business logic
├── pipeline.py             # Orchestration; calls stages in order
├── structure/
│   ├── resolver.py         # StructureResolver: tiered lookup, returns ContactMap objects
│   ├── databases.py        # AlphaFold/ESM/FoldComp database clients
│   ├── esmfold.py          # ESMFold on-demand (optional dependency)
│   ├── contact_map.py      # ContactMap dataclass + computation + caching
│   └── mmseqs.py           # MMseqs2 subprocess wrapper
├── model/
│   ├── loader.py           # ModelLoader: loads TF or ONNX model
│   ├── predictor.py        # BatchedPredictor: stateless, takes batch, returns scores
│   ├── batch.py            # BucketedBatcher: length-sorted batching
│   └── export.py           # TF→ONNX conversion utility
├── features/
│   ├── sequence.py         # seq2onehot (vectorized with numpy)
│   ├── esm_embeddings.py   # Optional ESM-2 residue embeddings (extension point)
│   └── ppi.py              # Placeholder: PPI edge features (future)
├── interpretability/
│   ├── gradcam.py          # GradCAM (extracted from Predictor)
│   ├── calibration.py      # Temperature scaling for score calibration
│   └── annotation.py       # Saliency → known functional site mapping
├── output/
│   ├── writers.py          # StreamingTSVWriter, StreamingParquetWriter
│   └── formats.py          # EggNOG-compatible column ordering
└── utils/
    ├── checkpoint.py       # Run state persistence and resume
    ├── hardware.py         # GPU/CPU detection and config selection
    └── models.py           # Model download and version management
```

### 8.2 Interface contracts

**ContactMap** (dataclass):
```python
@dataclass
class ContactMap:
    protein_id: str
    sequence: str
    distance_matrix: np.ndarray   # shape [N, N], Cα distances in Å
    source: str                   # "pdb" | "alphafold" | "esmatlas" | "esmfold"
    plddt: Optional[float]        # mean pLDDT if structure is predicted

    def to_adjacency(self, threshold: float = 10.0) -> np.ndarray:
        """Returns binary adjacency matrix for GCN input."""
        ...
```

**StructureResolver** (interface):
```python
class StructureResolver(Protocol):
    def resolve(self, protein_id: str, sequence: str) -> Optional[ContactMap]: ...
```

Implementations: `AlphaFoldResolver`, `ESMAtlasResolver`, `ESMFoldResolver`, `CachedResolver` (wraps any resolver with disk cache). The `TieredResolver` composes them in priority order. This is the Strategy pattern — adding a new structure source requires only implementing the `Protocol`, not modifying any existing code.

**BatchedPredictor** (stateless):
```python
class BatchedPredictor:
    def predict_batch(
        self,
        contact_maps: list[np.ndarray],  # padded to same shape
        sequences: list[np.ndarray],     # padded to same shape
        protein_ids: list[str]
    ) -> list[PredictionResult]: ...
```

The `BatchedPredictor` is stateless: it holds model weights but has no mutable state between calls. All of the original `Predictor`'s state (`self.Y_hat`, `self.prot2goterms`, `self.data`) moves to the pipeline orchestrator and is written to disk incrementally.

### 8.3 Protein-protein interaction extension point

The current GCN takes `[A, S]` as input: adjacency matrix (structure) and sequence. The architecture can be extended to include additional node or edge features without changing the core inference interface:

- **Node features** (currently: 26-dim one-hot sequence): extend to include ESM-2 embeddings (1280-dim), secondary structure predictions, conservation scores. The `features/sequence.py` module is the injection point — replacing `seq2onehot` with an `ESMFeaturizer` changes node features without touching the GCN or predictor.
- **Edge features** (not currently used): PPI interaction evidence could be represented as edge weights in the contact graph. The `MultiGraphConv` layer computes three normalized adjacency matrices; a modified version could incorporate additional edge weight channels. This is isolated in `layers.py`.
- **Separate PPI module** (`features/ppi.py`): encodes co-occurrence in operons, STRING database evidence, or co-expression graphs as additional input tensors. These can be concatenated with sequence features before the GCN or used in a separate branch merged at the pooling layer. The `pipeline.py` orchestrator controls which feature sources are active for a given run.

The key design principle: the `BatchedPredictor` accepts a dict of named input tensors (`{'cmap': A, 'seq': S}`), so adding a new input requires only adding a new key, not changing the prediction interface. The ONNX model's input signature is the authoritative spec; the featurizers produce tensors matching that spec.

---

## 9. Testing and Validation

### 9.1 Test pyramid

**Unit tests** (fast, isolated, no model required):
- `test_contact_map.py`: `ContactMap.to_adjacency()` with known PDB fragment; threshold behavior; edge cases (single-residue protein)
- `test_batch.py`: `BucketedBatcher` output shapes; correct bucket assignment; padding values
- `test_seq_features.py`: `seq2onehot` output matches original `utils.seq2onehot` for all 26 amino acid tokens; handles unknown characters
- `test_checkpoint.py`: resume correctly skips processed proteins; handles corrupt checkpoint file
- `test_tiered_resolver.py`: falls back to next tier when primary returns None; mock structure sources
- `test_writers.py`: streaming TSV writer produces valid headers; Parquet output round-trips correctly

**Integration tests** (with models, small fixtures):
- `test_gcn_prediction.py`: GCN prediction on the existing `examples/pdb_cmaps/1S3P-A.npz` fixture; scores for GO:0005509 ≥ 0.99 (regression test against published results)
- `test_cnn_prediction.py`: CNN prediction on `examples/pdb_chains.fasta`; top-1 GO term matches README expected output
- `test_onnx_parity.py`: ONNX model output matches TF model output within 1e-4 tolerance for 10 test proteins
- `test_gradcam.py`: GradCAM output shape is `[N_residues]`; values in [0, 1]; non-uniform (gradient actually flows)
- `test_pipeline_resume.py`: interrupt pipeline after 50 proteins; resume; verify total unique output is 100 proteins, not 150

**End-to-end tests** (200-protein FASTA, real models):
- `test_200_protein_run.py`: 200 random UHGP proteins; verify output TSV has correct columns; no crashes; runtime < 60 seconds on CPU
- `test_eggnog_compatibility.py`: output columns are a superset of EggNOG-mapper v2 columns; a mock downstream script that reads EggNOG format works unchanged

**Performance regression tests** (CI/CD with GPU runner):
- `test_throughput_gpu.py`: throughput on a standard GPU must be ≥ 100 proteins/sec for GCN batched mode; fails if a code change causes regression

### 9.2 Validation against known annotations

To validate prediction quality on UHGP-like proteins (not just the PDB-derived training set):

1. **Swiss-Prot holdout**: Run predictions on 1,000 Swiss-Prot gut microbiome proteins with known GO annotations (not in DeepFRI training set). Report AU-PRC for each ontology. This is the primary quality metric.
2. **Concordance with EggNOG-mapper**: Run both tools on the same 10,000 UHGP proteins; report GO term concordance rate. Published mSystems paper reports ~70% concordance; this should be reproduced and verified.
3. **Structure-source stratification**: Report AU-PRC separately for proteins predicted with AlphaFold structures, ESM Atlas structures, ESMFold, and sequence-only. This quantifies the accuracy cost of falling back to lower tiers.
4. **Calibration curve**: Plot calibrated confidence vs. empirical precision on the holdout set. A well-calibrated model should have precision ≈ confidence at each threshold.

### 9.3 Test data management

- Fixtures: `tests/fixtures/` contains the 4 example proteins from the DeepFRI `examples/` directory, plus a 200-protein UHGP subset (sanitized, no patient data) for integration tests
- Large model files are excluded from test fixtures; tests mock the model's `predict_batch` method for unit/integration tests that don't need real model output
- Snapshot testing: `test_prediction_snapshots.py` stores expected prediction scores for 10 reference proteins and fails if scores change by >0.01 (guards against accidental model changes)

---

## 10. Resource Requirements

### 10.1 Minimal configuration (biologist's laptop)

| Resource | Requirement |
|----------|-------------|
| CPU | 4+ cores (any x86-64 or Apple Silicon) |
| RAM | 8 GB (4 GB minimum with reduced batch size) |
| Disk | 20 GB (ONNX models: ~2 GB; FoldComp DBs not required; contact map cache: ~20 GB for 200K) |
| GPU | Not required |
| Network | Required once for model download; optional for FoldComp DB access |

**Laptop workflow**: Structure resolution is either skipped (CNN mode) or uses a pre-downloaded subset of AlphaFold DB for the organisms of interest. The `deepfri-scale resolve-structures --db local` mode looks up pre-downloaded FoldComp files. For a typical gut microbiome project, the AlphaFold Swiss-Prot database (2.9 GB) covers reference organisms well.

**Laptop runtime estimate for 200K proteins**:
- CNN mode: ~1.1 hours end-to-end
- GCN mode with pre-fetched contact maps: ~5.5 hours end-to-end
- GCN mode including structure resolution (MMseqs2 search against local DB): +2–4 hours

### 10.2 Full configuration (HPC node)

| Resource | Requirement |
|----------|-------------|
| CPU | 16+ cores |
| RAM | 64 GB |
| GPU | 1× A100 (40 GB) or equivalent |
| Disk | 200 GB NVMe (contact map cache + temp files) |
| Scratch (optional) | Access to shared filesystem for FoldComp databases (ESM Atlas HQ: 114 GB) |

**HPC workflow**: Structure resolution is a one-time job submitted separately (MMseqs2 against full ESM Atlas), resulting in a contact map cache directory. The annotation job then reads from the cache with no network access required at inference time.

**HPC runtime for 200K proteins**:
- Structure resolution: ~2 hours (MMseqs2 at 16 cores against ESM Atlas HQ)
- ESMFold for misses (~20K proteins): ~2–3 hours on 1 A100
- GCN inference: ~17 minutes on 1 A100
- Total: ~4–5 hours, dominated by structure resolution (one-time cost per catalog)

**HPC cluster (8 nodes, Snakemake)**:
- Parallel structure resolution: ~30 minutes
- Parallel inference (8 shards): ~3 minutes per shard
- Total: ~45–60 minutes

---

## 11. Maintainability Assessment

### 11.1 What the proposed architecture gets right

**Separation of concerns**: Each module has a single responsibility. `StructureResolver` does not know about batching; `BatchedPredictor` does not know about file formats; `StreamingTSVWriter` does not know about GO term semantics. Changes to one module do not propagate.

**Interface stability**: The `ContactMap` dataclass and `StructureResolver` Protocol are the stable API surfaces. Internal implementations can change (e.g., switching from FoldComp to a new format) without affecting downstream code.

**Stateless predictor**: Moving mutable state out of the `Predictor` class and into the pipeline orchestrator makes the predictor independently testable, safely parallelizable, and trivially restartable.

**Checkpoint-first design**: The checkpoint mechanism is a first-class concern, not an afterthought. Any run of 200K proteins on a shared cluster will encounter preemption; the tool is designed to tolerate it.

### 11.2 Remaining risks and mitigations

**Risk 1: ONNX layer coverage**

The custom TF Keras layers (`MultiGraphConv`, `ChebConv`, `GAT`) use `tf.keras.backend.batch_dot` and `tf.linalg.diag` operations. These are translatable to ONNX, but the conversion requires explicit testing of each layer variant. Mitigation: the integration test `test_onnx_parity.py` must pass for all four GCN layer types before any ONNX model is distributed.

**Risk 2: ESMFold dependency surface**

ESMFold requires PyTorch and the `esm` library (~4 GB download including weights). Making this a hard dependency would make the package heavy. Mitigation: the `[full]` optional dependency group isolates this. The `ESMFoldResolver` class raises a clear `ImportError` with installation instructions if `esm` is not installed, rather than silently falling back.

**Risk 3: FoldComp database staleness**

AlphaFold DB and ESM Atlas are not static — new versions are released. The tool must handle version mismatches between the database version used for structure retrieval and the version a user has cached. Mitigation: store the database version in the contact map cache metadata; warn (but do not fail) if a cached contact map was computed against an older database version.

**Risk 4: Calibration drift**

The calibration layer is fit on a specific set of proteins. If the tool is applied to very different sequence spaces (e.g., archaeal proteomes), calibration may be inaccurate. Mitigation: document the calibration training set; report raw scores alongside calibrated confidence; provide a `deepfri-scale calibrate --holdout proteins.fasta --annotations known.tsv` command for domain-specific recalibration.

**Risk 5: GradCAM interpretability overclaiming**

As documented in the literature, GradCAM saliency in this architecture provides broad residue-level relevance rather than precise functional site identification. The primary risk is that biologists will interpret saliency as identifying causal functional residues. Mitigation: the evidence summary output explicitly labels saliency output as "attention region" not "functional residue"; the README includes a "Limitations of Interpretability" section; the tool never outputs saliency without the accompanying calibrated confidence score.

### 11.3 Components most likely to require future changes

| Component | Expected change | Design provision |
|-----------|----------------|------------------|
| `AlphaFoldResolver` | New API version, new file format | Implements `StructureResolver` Protocol; only this class changes |
| Model weights | Retrained on updated GO ontology | `ModelLoader` handles versioned model directories; version stored in output metadata |
| GO term vocabulary | GO releases new terms, deprecates old ones | GO terms loaded from model metadata (not hardcoded); downstream users receive the GO term ID, not just an index |
| ESM-2 embeddings | New model version, different embedding dimensions | `ESMFeaturizer` is a feature plugin; changing it does not affect `BatchedPredictor` |
| Output format | New field requested by downstream pipeline | `formats.py` defines the column schema; adding a column requires adding it there and in the writer |

### 11.4 What should not be built yet

**Do not build**: A web service or REST API. The target users are bioinformaticians running pipelines; a local CLI is the right interface. A web service introduces deployment, authentication, rate limiting, and data privacy concerns that are not warranted until there is validated user demand.

**Do not build**: A custom training pipeline in the scalability tool. Retraining DeepFRI on updated GO annotations is a research task that belongs in a separate project. The scalability tool is an inference-time system.

**Do not build**: Automatic de novo structure prediction for all 200K proteins as a default step. ESMFold is available but should be opt-in (`--esmfold` flag) due to its compute cost. Most users will be well served by AlphaFold/ESM Atlas lookups covering 80–90% of their proteins.

**Do not build**: Protein-protein interaction features in v1. The architecture provisions for it (injection point in `features/ppi.py`, extensible node feature tensor), but the actual feature engineering, training data, and validation study for PPI-aware function prediction should be a future project with its own scope.

---

## 12. Implementation Phasing

### Phase 1: Core scalability (6–8 weeks)

Deliverables that unblock 200K-scale runs:
1. Replace `setup.py` with `pyproject.toml`; update dependencies to modern versions; confirm model loads
2. Implement `BucketedBatcher` and batched ONNX inference; validate parity with TF
3. Convert prediction loop to streaming + checkpoint (eliminates OOM)
4. Add CLI entry point (`deepfri-scale annotate`) with `--input`, `--outdir`, `--ontology`
5. Unit and integration tests for the above

**Success criterion**: Can annotate 200K proteins from FASTA in a single command without OOM or manual intervention.

### Phase 2: Structure resolution (4–6 weeks)

1. Implement `TieredResolver` with AlphaFold and ESM Atlas FoldComp lookup via MMseqs2
2. Implement contact map cache with content-addressed storage
3. Add `structure_source` column to output
4. Snakemake module for HPC deployment
5. Validate hit rate on a UHGP sample; confirm >80% coverage from precomputed databases

**Success criterion**: >80% of 200K UHGP proteins predicted with structure-based GCN, with structure resolution running in <4 hours on a 16-core node.

### Phase 3: Interpretability and packaging (3–4 weeks)

1. Calibration layer using DeepFRI test set holdout
2. Functional site cross-reference via UniProt API for top-scoring predictions
3. Evidence summary column in TSV output
4. Bioconda recipe submission
5. EggNOG-mapper compatibility validation

**Success criterion**: Tool installable via `conda install -c bioconda deepfri-scale`; evidence summary output passes review with domain biologist.

### Phase 4: Polish and documentation (2–3 weeks)

1. Hardware auto-detection and self-configuration messaging
2. Nextflow module
3. User-facing README and tutorial notebook (10 minutes to first result)
4. Performance regression test suite in CI

---

## Summary

DeepFRI's path to metagenomics scale is well-defined but requires systematic refactoring across five dimensions simultaneously. The biggest immediate wins are: batched ONNX inference (eliminates the serial prediction loop), streaming output (eliminates OOM), and tiered structure resolution from precomputed databases (eliminates de novo structure prediction for 80–90% of proteins). The architecture proposed here separates concerns clearly enough that each dimension can be developed and tested independently. The interpretability approach is honest about GradCAM's limitations while still providing actionable biological context through functional site cross-referencing. The phased delivery plan ensures that the tool is useful at each phase boundary, not only when complete.

---

*Sources consulted:*
- [Metagenomic-DeepFRI GitHub](https://github.com/bioinf-mcb/Metagenomic-DeepFRI)
- [DeepFRI Nature Communications (2021)](https://www.nature.com/articles/s41467-021-23303-9)
- [DeepFRI Demystified — arXiv:2512.00642](https://arxiv.org/html/2512.00642)
- [FoldComp — PMC10085514](https://pmc.ncbi.nlm.nih.gov/articles/PMC10085514/)
- [ESM Metagenomic Atlas](https://esmatlas.com/about)
- [AlphaFold DB 2024 — Nucleic Acids Research](https://academic.oup.com/nar/article/52/D1/D368/7337620)
- [eggNOG-mapper v2 — Molecular Biology and Evolution](https://academic.oup.com/mbe/article/38/12/5825/6379734)
- [Comprehensive Functional Annotation of Metagenomes using DeepFRI — mSystems (2023)](https://journals.asm.org/doi/10.1128/msystems.01178-22)
- [Foldseek — Nature Biotechnology](https://www.nature.com/articles/s41587-023-01773-0)
- [ONNX Runtime documentation](https://onnxruntime.ai/docs/)
