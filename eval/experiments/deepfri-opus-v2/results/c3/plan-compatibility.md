# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

### 1. Executive Summary

This plan addresses scaling DeepFRI — a GCN-based protein function predictor — from single-protein analysis to 200K+ proteins from the UHGP catalog. The core challenges are: (1) the GCN model requires protein 3D contact maps that most metagenomic proteins lack, (2) inference is sequential and unoptimized, (3) the tool lacks packaging and workflow integration, and (4) predictions are opaque. The plan defines a tiered architecture that falls back gracefully from structure-aware GCN to sequence-only CNN prediction, integrates with the AlphaFold Protein Structure Database for pre-computed structures, optimizes batch inference, and wraps everything in a `pip install`-able CLI with standard bioinformatics output formats.

---

### 2. Architecture Overview

#### 2.1 Tiered Prediction Pipeline

The central architectural decision is a three-tier prediction strategy that handles proteins with and without structures:

```
Input FASTA (200K proteins)
    │
    ├─► Tier 1: Structure Lookup (AlphaFold DB, ESM Atlas, PDB)
    │   └─► Contact map extraction → GCN model (highest accuracy)
    │
    ├─► Tier 2: Homology-based Structure Transfer
    │   └─► MMseqs2 search against structurally-characterized proteins
    │       └─► Transfer contact map from best hit → GCN model
    │
    └─► Tier 3: Sequence-only Prediction
        └─► CNN/NoGraphConv model (no structure needed)
```

**Rationale grounded in codebase:** The existing code already supports both modes. `DeepFRI.py` instantiates a GCN model taking `[input_cmap, input_seq]` as inputs, while `DeepCNN.py` takes only `input_seq`. The `Predictor` class has both `predict()` (structure-based) and `predict_from_fasta()` (sequence-only) paths. The `NoGraphConv` layer in `layers.py` replaces the adjacency matrix with an identity matrix, effectively ignoring structure. This tiered approach leverages all existing model variants without retraining.

#### 2.2 Component Architecture

```
deepfri-scale/
├── deepfri_scale/
│   ├── cli.py                  # Click-based CLI entry point
│   ├── pipeline.py             # Orchestration: tier routing, chunking
│   ├── structure_resolver.py   # Tier 1+2: structure lookup & homology
│   ├── contact_map.py          # Contact map extraction from PDB/mmCIF
│   ├── batch_predictor.py      # Optimized batch inference engine
│   ├── interpreter.py          # GradCAM + biological annotation
│   ├── output_formatters.py    # TSV, GFF3, JSON output writers
│   ├── cache.py                # Disk-backed LRU cache for contact maps
│   └── models/                 # Pre-trained model weights (downloaded on first run)
├── tests/
├── pyproject.toml
└── Snakefile                   # Snakemake workflow integration
```

---

### 3. Structure Resolution for Novel Microbial Targets

#### 3.1 Tier 1: Pre-computed Structure Databases

**AlphaFold Protein Structure Database (AFDB):** As of 2024, AFDB contains >200M predicted structures. For UHGP proteins, many will have direct matches or UniProt accession mappings. The pipeline queries the AFDB bulk download (not the API, to avoid rate limits) using accession mapping files.

**ESM Metagenomic Atlas:** Meta's ESM Atlas provides 617M metagenomic structure predictions. This is the most relevant source for gut microbiome proteins specifically.

**Strategy:**
- Download AFDB and ESM Atlas index files (accession → structure file mappings) once during setup
- For each input protein, attempt direct accession lookup
- Extract Cα distance matrix from the matched structure file and threshold at 10Å (consistent with `_load_cmap` in `Predictor.py` which uses `cmap_thresh=10.0`)
- Store extracted contact maps as compressed `.npz` files (matching the existing format: `C_alpha` key, as expected by `_load_cmap`)

**Storage estimate:** A contact map for a 300-residue protein is ~90K entries × 4 bytes = 360KB uncompressed; ~30KB compressed. For 200K proteins: ~6GB of compressed `.npz` files — manageable on any workstation.

#### 3.2 Tier 2: Homology-based Structure Transfer

For proteins without direct structure database hits:

1. **Build a structural reference database:** All proteins from AFDB/ESM Atlas/PDB with extracted contact maps, indexed by sequence using MMseqs2
2. **Search:** Run MMseqs2 `easy-search` for unresolved proteins against this reference (fast: ~10K queries/min on a single core)
3. **Transfer logic:**
   - Sequence identity ≥ 30% and alignment coverage ≥ 70% → transfer contact map from the hit
   - Apply alignment-based residue mapping to transform the contact map to the query sequence coordinates
   - Flag transferred contact maps with a confidence indicator based on sequence identity

**Why MMseqs2 over BLAST:** MMseqs2 is 100–1000× faster, critical for 200K queries. It is already standard in metagenomic pipelines (used by EggNOG-mapper).

#### 3.3 Tier 3: Sequence-only Fallback

Proteins with no structure match fall back to the CNN model (`DeepCNN.py`). The existing `predict_from_fasta()` path in `Predictor.py` already handles this — it uses `seq2onehot()` to encode the sequence and feeds it through the sequence-only model.

**Expected tier distribution for UHGP (estimated):**
- Tier 1 (direct structure match): ~40–60% (AFDB + ESM Atlas coverage of gut microbiome)
- Tier 2 (homology transfer): ~20–30%
- Tier 3 (sequence-only): ~10–30%

---

### 4. Inference Optimization

#### 4.1 Current Bottlenecks (from code analysis)

1. **Sequential single-protein processing:** `predict_from_PDB_dir` and `predict_from_catalogue` iterate over proteins in a Python for-loop, calling `self.model([A, S], training=False)` one at a time (lines 142–153 of `Predictor.py`)
2. **No padding/batching strategy:** Contact maps have variable dimensions (L×L for protein length L), but no dynamic batching by length
3. **Full contact map materialization:** Each protein loads and holds its complete contact map + features in `self.data[chain]`, consuming ~O(L²) memory per protein
4. **GradCAM computed for all predictions:** `compute_GradCAM` iterates over all GO terms × all proteins, which is O(n_proteins × n_GO_terms) forward passes

#### 4.2 Batch Inference Engine

```python
class BatchPredictor:
    """Processes proteins in length-sorted, padded batches."""

    def __init__(self, model_prefix, batch_size=32, max_pad_len=1200):
        self.model = load_model(model_prefix)
        self.batch_size = batch_size
        self.max_pad_len = max_pad_len

    def predict_batch(self, proteins: List[ProteinInput]) -> List[Prediction]:
        # 1. Sort by sequence length to minimize padding waste
        # 2. Group into batches of similar length
        # 3. Pad contact maps and sequences to batch max length
        # 4. Run model on padded batch tensors
        # 5. Unpad and collect results
```

**Key optimizations:**

| Optimization | Impact | Implementation |
|---|---|---|
| Length-sorted batching | 3–5× throughput (less padding waste) | Sort proteins by length, batch adjacent ones |
| TF SavedModel format | 1.5–2× on GPU (XLA compilation) | Export `.hdf5` → SavedModel with `tf.function` tracing |
| Contact map sparsification | 2–3× memory reduction | Contact maps are sparse (~5% non-zero); use `tf.SparseTensor` for storage, densify only at batch time |
| Streaming I/O | Eliminates memory ceiling | Load contact maps lazily via generator, don't hold `self.data` for all proteins |
| ONNX Runtime conversion | 2–4× CPU inference speedup | Convert TF model → ONNX → use ONNX Runtime for CPU-optimized inference |
| Multi-worker data loading | Saturate GPU utilization | `tf.data` pipeline with prefetching and parallel map |

#### 4.3 Chunked Processing with Checkpointing

For 200K proteins, the pipeline processes in configurable chunks (default: 5000 proteins):

```
Chunk 1: proteins[0:5000]     → results_chunk_001.tsv  ✓ checkpoint
Chunk 2: proteins[5000:10000] → results_chunk_002.tsv  ✓ checkpoint
...
```

- Each chunk writes results to disk immediately
- A checkpoint file tracks completed chunks
- On restart, completed chunks are skipped
- Final step: merge all chunk results

This prevents loss of work on interruption and bounds peak memory.

#### 4.4 Performance Targets

| Configuration | Hardware | Throughput Target | Time for 200K |
|---|---|---|---|
| Minimal (CPU) | Laptop, 16GB RAM, no GPU | ~5 proteins/sec (seq-only), ~1 prot/sec (GCN) | 6–55 hours |
| Standard (GPU) | Workstation, 1× RTX 3090 | ~50 proteins/sec (GCN batched) | ~1.1 hours |
| Full (HPC) | 4× A100 GPUs | ~400 proteins/sec | ~8 minutes |

---

### 5. CLI and Packaging Design

#### 5.1 Installation

```bash
pip install deepfri-scale
# OR
conda install -c bioconda deepfri-scale
```

**Dependencies (modernized from `setup.py`):**
- Current `setup.py` pins `tensorflow-gpu==2.3.1`, `numpy==1.18.5` — these are severely outdated
- New package: `tensorflow>=2.12` (or `tensorflow-cpu` for minimal installs), `numpy>=1.24`, `biopython>=1.80`, `mmseqs2` (via bioconda), `click`, `tqdm`
- Optional: `onnxruntime` for optimized CPU inference

Model weights are downloaded on first run via a `deepfri-scale download-models` command (not bundled in the package to keep install size small).

#### 5.2 CLI Interface

```bash
# Basic usage — just a FASTA file
deepfri-scale predict -i proteins.fasta -o results/ --ontology mf bp cc

# With pre-computed structures directory
deepfri-scale predict -i proteins.fasta --structures pdb_dir/ -o results/

# With AlphaFold DB bulk download
deepfri-scale predict -i proteins.fasta --afdb-dir /data/alphafold/ -o results/

# CPU-only mode (auto-detected, but can be forced)
deepfri-scale predict -i proteins.fasta -o results/ --device cpu --batch-size 8

# Download models and structure databases
deepfri-scale setup --download-models --download-afdb-index

# Resume interrupted run
deepfri-scale predict -i proteins.fasta -o results/ --resume
```

**Design principles:**
- Sensible defaults: auto-detect GPU, auto-select batch size, auto-download models
- FASTA in, annotated TSV out — matches the mental model of EggNOG-mapper users
- Progress bars via `tqdm` with ETA
- Logging to stderr, results to stdout/file

#### 5.3 Configuration File

```yaml
# ~/.deepfri-scale/config.yaml
models_dir: ~/.deepfri-scale/models/
cache_dir: ~/.deepfri-scale/cache/
afdb_index: /data/alphafold/accession_ids.csv
esm_atlas_index: /data/esm_atlas/index.tsv
mmseqs_db: ~/.deepfri-scale/mmseqs_structdb/
default_ontology: [mf, bp, cc]
batch_size: auto
device: auto
max_sequence_length: 1200  # matches pad_len in original code
cmap_threshold: 10.0       # matches cmap_thresh default
```

---

### 6. Interpretability

#### 6.1 GradCAM Saliency Maps (existing capability)

The codebase already implements `GradCAM` in `Predictor.py` (lines 15–46). It computes per-residue importance scores for each predicted GO term. The current implementation:
- Builds a gradient model from inputs to the `GCNN_concatenate` layer output + final predictions
- Computes gradients of the predicted class score w.r.t. the GCN feature maps
- Produces a per-residue heatmap

**Scaling issue:** Computing GradCAM for all 200K proteins × all predicted GO terms is prohibitively expensive. The plan:
- Compute GradCAM only on-demand or for high-confidence predictions (score > 0.5)
- Limit to top-N GO terms per protein (default N=5)
- Offer `--saliency` flag to opt-in (matching existing CLI flag)

#### 6.2 Enhanced Interpretability Features

**a) Functional residue mapping:**
- Map GradCAM high-attention residues to known functional annotations (UniProt features, Pfam domains, active site residues)
- Output: "Residues 45–52 (predicted active site) drive the prediction of GO:0004553 (hydrolase activity)"
- Implementation: Download UniProt feature annotations for reference proteins; for query proteins, transfer annotations via alignment

**b) Prediction confidence stratification:**
- Report predictions in confidence tiers: High (>0.7), Medium (0.3–0.7), Low (0.1–0.3)
- Include the prediction tier source: GCN-with-structure, GCN-with-transferred-structure, CNN-sequence-only
- Structure-based predictions are inherently higher confidence — flag this explicitly

**c) GO term hierarchy context:**
- For each predicted GO term, include parent terms and the depth in the GO DAG
- Biologists can verify: if "ATP binding" is predicted, is "nucleotide binding" also predicted? Inconsistencies flag potential errors
- Implementation: Use the `goatools` Python package to traverse the GO DAG

**d) Comparison with homology-based methods:**
- Run InterProScan or EggNOG-mapper in parallel
- Report concordance: "DeepFRI predicts GO:0004553 (hydrolase activity) — CONFIRMED by Pfam PF00150 (Cellulase)"
- Discordant predictions are flagged for manual review

**e) Output format for saliency:**
```json
{
  "protein_id": "UHGP_00001",
  "sequence": "MKTL...",
  "prediction_tier": "GCN-structure",
  "predictions": [
    {
      "go_term": "GO:0004553",
      "go_name": "hydrolase activity, hydrolyzing O-glycosyl compounds",
      "score": 0.87,
      "confidence": "high",
      "key_residues": [45, 46, 47, 48, 49, 50, 51, 52],
      "key_residue_annotations": ["Pfam: Cellulase (PF00150)", "UniProt: Active site"],
      "concordant_with": ["InterProScan: IPR000254"]
    }
  ]
}
```

---

### 7. Workflow Integration

#### 7.1 Standard Output Formats

| Format | Use Case | Specification |
|---|---|---|
| TSV | Primary results, Excel/pandas import | `protein_id\tGO_term\tscore\tGO_name\tontology\ttier\tconfidence` |
| GFF3 | Genome browser integration | GO annotations as feature annotations on protein coordinates |
| JSON | Programmatic access, web services | Structured output with saliency maps |
| GAF 2.2 | GO Consortium standard format | For submission to GO databases and use with GO enrichment tools |

**Current output (from code):** CSV with columns `[Protein, GO_term/EC_number, Score, GO_term/EC_number name]`. The new formats are supersets of this.

#### 7.2 Pipeline Integration Points

**a) Snakemake workflow:**
```python
rule deepfri_annotate:
    input: "proteins.fasta"
    output: "annotations/deepfri_{ontology}.tsv"
    params: ontology="{ontology}"
    shell: "deepfri-scale predict -i {input} -o annotations/ --ontology {params.ontology}"
```

**b) Nextflow module:**
```groovy
process DEEPFRI {
    container 'ghcr.io/deepfri-scale:latest'
    input: path(fasta)
    output: path("*.tsv")
    script: "deepfri-scale predict -i ${fasta} -o ./ --ontology mf bp cc"
}
```

**c) Galaxy tool wrapper:** XML tool definition for Galaxy platform integration.

**d) Integration with common metagenomics pipelines:**
- **Prodigal → DeepFRI-scale:** Accept Prodigal protein prediction FASTA output directly
- **EggNOG-mapper parallel run:** Provide a merge script that combines EggNOG-mapper and DeepFRI-scale annotations per protein
- **HUMAnN integration:** Output format compatible with HUMAnN's gene family abundance tables

#### 7.3 Docker/Singularity Container

```dockerfile
FROM tensorflow/tensorflow:2.15.0-gpu
RUN pip install deepfri-scale
RUN deepfri-scale setup --download-models
ENTRYPOINT ["deepfri-scale"]
```

Singularity `.sif` image for HPC environments where Docker is not available.

---

### 8. Interoperability Analysis and Integration Risks

#### 8.1 External Service Dependencies

| Dependency | Interface | Risk | Mitigation |
|---|---|---|---|
| AlphaFold DB | Bulk FTP download + REST API | API rate limits; bulk download is ~23TB for full DB | Download only index + on-demand fetch; cache aggressively |
| ESM Atlas | Bulk download | Large download (~1TB); format may change | Pin to a specific release; validate schema on load |
| UniProt | REST API + bulk FTP | API versioning changes | Use `requests` with retry logic; pin API version in URL |
| MMseqs2 | CLI binary | Version incompatibility | Pin version in conda env; test against specific releases |
| GO OBO file | HTTP download from GO Consortium | Ontology structure updates | Download versioned OBO; cache locally; validate DAG integrity |

#### 8.2 Data Format Contracts

**Input contracts:**
- FASTA: Standard NCBI FASTA format. Validate: no empty sequences, valid amino acid alphabet (20 standard + BJOUXZ), sequence length ≤ `max_sequence_length` (1200 residues default; longer sequences are truncated with a warning, matching the `pad_len` parameter in the original training)
- PDB/mmCIF: Standard PDB format with Cα atoms. Validate: parseable by BioPython `PDBParser` (used in `utils.py` line 12)
- Contact map `.npz`: Must contain `C_alpha` key (validated in `_load_cmap`, line 78–79 of `Predictor.py`) and `seqres` key

**Output contracts:**
- TSV: Header line, tab-separated, UTF-8 encoded
- GFF3: Strictly GFF3 spec compliant (validated with `genometools` `gff3validator`)
- GAF 2.2: Columns per GO Annotation File format specification
- JSON: Schema published in package docs; versioned

**Missing interface contracts to define:**
- No formal schema for the model config JSON (`model_config.json`) — must be documented
- No versioning for model weights — predictions may differ across versions without tracking
- Contact map threshold (10.0Å) is hardcoded in multiple places — should be a single configuration constant
- The `seq2onehot` encoding uses a 26-character alphabet that is undocumented — must be formally specified

#### 8.3 Co-existence Risks

| Risk | Severity | Description | Mitigation |
|---|---|---|---|
| TensorFlow version conflicts | High | Users may have other TF-dependent tools pinned to different versions | Provide ONNX Runtime backend as alternative; containerize |
| GPU memory contention | Medium | Running alongside other GPU workloads | Configurable `tf.config.experimental.set_memory_growth(True)`; expose `--gpu-memory-limit` flag |
| Disk space for structure cache | Medium | AFDB index + cached contact maps may consume 10–50GB | Configurable cache size limit with LRU eviction; `--cache-dir` and `--max-cache-size` flags |
| Port/socket conflicts | Low | No network services in default mode | N/A for CLI; for future server mode, use configurable port |
| Python environment pollution | Medium | Heavy dependency tree | Recommend conda environment; provide `environment.yml` |

#### 8.4 Interoperability with Existing Annotation Systems

**EggNOG-mapper:** Both tools predict GO terms. Key differences:
- EggNOG-mapper uses homology transfer; DeepFRI uses learned structural features
- Output formats differ (EggNOG uses custom TSV with `#` headers)
- **Integration contract:** Provide `deepfri-scale merge-eggnog` command that joins results by protein ID, flags agreements/disagreements

**InterProScan:** Predicts domains and GO terms via domain-to-GO mapping.
- InterProScan outputs GFF3 and TSV
- **Integration contract:** Both output GFF3; can be concatenated with source column distinguishing provenance

**DIAMOND/BLAST:** Upstream homology search often precedes annotation.
- **Integration contract:** Accept DIAMOND output as input for Tier 2 structure transfer (reuse alignment instead of running MMseqs2 separately)

---

### 9. Modularity and Future Extension

#### 9.1 Plugin Architecture for Feature Sources

```python
class FeatureSource(Protocol):
    """Interface for providing additional per-protein features."""
    def get_features(self, protein_id: str, sequence: str) -> np.ndarray: ...
    def feature_dim(self) -> int: ...
    def feature_name(self) -> str: ...
```

**Current:** The GCN takes two inputs: contact map `A` (L×L) and sequence encoding `S` (L×26). The embedding layer (`AA_embedding` and optional `LM_embedding` in `DeepFRI.py` lines 75–78) projects these to a shared space before graph convolution.

**Future extension for PPI features:**
- Add a `PPIFeatureSource` that provides protein-protein interaction context embeddings
- These feed into an additional embedding branch, concatenated before the GCN layers
- The `MultiGraphConv` layer already supports multiple adjacency matrices (lines 140–203 of `layers.py`) — a PPI network adjacency could be added as a second graph

#### 9.2 Model Backend Abstraction

```python
class ModelBackend(Protocol):
    def load(self, model_path: str) -> None: ...
    def predict_batch(self, inputs: Dict[str, np.ndarray]) -> np.ndarray: ...

class TensorFlowBackend(ModelBackend): ...
class ONNXBackend(ModelBackend): ...
class TorchBackend(ModelBackend): ...  # future
```

This abstraction allows swapping TensorFlow for ONNX Runtime (CPU optimization) or future PyTorch-based models without changing the pipeline.

#### 9.3 Language Model Integration

The existing code supports an LSTM-based language model (`lm_model_name` parameter in `DeepFRI.py`). Modern protein language models (ESM-2, ProtTrans) produce superior embeddings. The architecture should support:

- **ESM-2 embeddings as a drop-in replacement** for the LSTM embeddings
- Pre-compute ESM-2 embeddings for all input proteins (one-time cost)
- Feed embeddings through the existing `LM_embedding` dense layer

This is a natural extension point but requires retraining the `LM_embedding` projection layer.

---

### 10. Testing and Validation

#### 10.1 Unit Tests

| Component | Test Strategy |
|---|---|
| `contact_map.py` | Golden test: known PDB → known contact map; edge cases (missing atoms, multiple chains) |
| `structure_resolver.py` | Mock AFDB/MMseqs2 responses; test tier routing logic |
| `batch_predictor.py` | Compare batched vs. single-protein predictions (must match within float32 tolerance) |
| `output_formatters.py` | Validate output against format specs (GFF3 validator, GAF parser) |
| `interpreter.py` | GradCAM output shape and range [0, 1]; known protein functional residues |

#### 10.2 Integration Tests

- **End-to-end:** 100-protein FASTA → full pipeline → validate output contains expected columns and GO terms
- **Tier fallback:** Mix of proteins with/without structures → verify correct tier assignment
- **Resume:** Interrupt mid-run → resume → verify completeness matches uninterrupted run
- **Cross-platform:** Test on Linux (HPC), macOS (laptop), and Docker container

#### 10.3 Validation Against Known Benchmarks

- **CAFA benchmark proteins:** Run on CAFA challenge test set, compare Fmax scores against published DeepFRI results
- **UHGP subset with known annotations:** Select UHGP proteins with existing GO annotations in UniProt; measure precision/recall
- **Tier comparison:** For proteins where all three tiers produce predictions, compare accuracy: Tier 1 ≥ Tier 2 ≥ Tier 3 (expected)

#### 10.4 Performance Benchmarks

- **Throughput test:** 10K protein benchmark on CPU and GPU; measure proteins/second
- **Memory profiling:** Peak RSS during 200K protein run; must stay under 16GB for "minimal" configuration
- **Disk I/O:** Measure cache hit rate during UHGP processing

---

### 11. Resource Requirements

#### 11.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|---|---|
| CPU | Any modern x86_64 or ARM64 (M1/M2 Mac supported) |
| RAM | 8GB minimum, 16GB recommended |
| Disk | 5GB for models + 10GB for structure cache |
| GPU | Not required (ONNX Runtime CPU backend) |
| OS | Linux, macOS, Windows (via WSL2) |
| Time for 200K proteins | 6–55 hours (depends on tier distribution) |

#### 11.2 Full Configuration (HPC Node)

| Resource | Requirement |
|---|---|
| CPU | 16+ cores (for MMseqs2 and data loading) |
| RAM | 64GB+ |
| Disk | 50GB for models + structure cache; SSD recommended |
| GPU | 1× NVIDIA GPU with 16GB+ VRAM (A100/V100/RTX 3090) |
| Time for 200K proteins | 1–2 hours |

#### 11.3 Network Requirements

- **Initial setup:** ~3GB download (models + AFDB index)
- **Runtime:** Optional — AFDB structure fetches can be done offline with pre-downloaded data
- **Air-gapped operation:** Fully supported with pre-downloaded models and structure databases

---

### 12. Implementation Roadmap

| Phase | Duration | Deliverables |
|---|---|---|
| **Phase 1: Core Pipeline** | 4 weeks | Batch predictor, length-sorted batching, FASTA→TSV pipeline, basic CLI |
| **Phase 2: Structure Resolution** | 3 weeks | AFDB integration, MMseqs2 homology transfer, tier routing |
| **Phase 3: Optimization** | 2 weeks | ONNX export, sparse contact maps, checkpointing, memory optimization |
| **Phase 4: Interpretability** | 2 weeks | Scaled GradCAM, functional residue mapping, GO hierarchy context |
| **Phase 5: Packaging & Integration** | 2 weeks | PyPI/bioconda packaging, Docker, Snakemake/Nextflow modules, output formats |
| **Phase 6: Validation** | 2 weeks | CAFA benchmarks, UHGP pilot run, performance benchmarks, documentation |

---

### 13. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| TF 2.3 → 2.15 model compatibility | Medium | Model weights may not load in newer TF | Test weight loading early; if incompatible, re-export weights in TF 2.15 format |
| AFDB coverage of gut microbiome proteins < 40% | Medium | More proteins fall to lower-accuracy Tier 3 | ESM Atlas specifically targets metagenomic proteins; combine both databases |
| Contact map padding to 1200×1200 exhausts GPU memory for large batches | High | OOM on consumer GPUs | Dynamic batch sizing based on max sequence length in batch; fall back to smaller batches |
| MMseqs2 false positive homology matches | Low | Incorrect contact map transfer → wrong predictions | Strict thresholds (30% identity, 70% coverage); flag transferred structures in output |
| GO ontology updates invalidate model predictions | Low | Predicted GO terms become obsolete | Map obsolete terms to current terms using GO OBO alt_id fields |
