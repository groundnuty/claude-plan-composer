# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

---

## 1. Executive Summary

This plan transforms DeepFRI from a single-protein prediction tool into a scalable metagenomics annotation pipeline capable of processing 200K+ proteins from the UHGP catalog. The design addresses six core limitations: structure dependency, storage, inference speed, usability, interpretability, and workflow integration. The architecture is modular, with clearly separated concerns to support future extension (e.g., protein-protein interaction features) and independent testability.

---

## 2. Codebase Analysis and Key Findings

### 2.1 Current Architecture

From examining the source code, the critical observations are:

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

**Data formats**:
- Contact maps stored as `.npz` files (C_alpha distance matrix + sequence) or parsed from `.pdb`/`.pdb.gz` files
- One-hot encoding: 26-character amino acid alphabet (`seq2onehot`)
- Adjacency matrix created by thresholding distance matrix at 10Å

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
| All results held in memory | `Predictor.Y_hat` | 200K × ~500 GO terms × float64 = ~800 MB |
| GradCAM per-protein per-term | `Predictor.py:228-241` | Potentially millions of gradient computations |
| Pinned TF 2.3 GPU requirement | `setup.py` | Prevents CPU-only / modern GPU usage |

---

## 3. Architecture for Structure-Free Prediction at Scale

### 3.1 The Structure Gap Problem

The GCN model requires a contact map (adjacency matrix from 3D structure). For 200K metagenomic proteins, most will lack experimental structures. Computing AlphaFold2/ESMFold structures for all 200K is prohibitively expensive (~2-5 min per protein on GPU).

### 3.2 Three-Tier Structure Resolution Strategy

The pipeline resolves structures through a tiered approach, from cheapest to most expensive:

**Tier 1: Sequence Alignment to Structure Databases (target: ~70-80% of proteins)**

Use MMseqs2 to search query sequences against a pre-built database of proteins with known structures:
- PDB (experimentally determined structures)
- AlphaFold DB (predicted structures for UniProt, ~200M entries)
- ESM Metagenomic Atlas (~600M predicted structures)

For each query protein, find the closest structural homolog above a configurable identity threshold (default: 30% sequence identity, 80% query coverage). Transfer the contact map from the homolog, adjusting for insertions/deletions via alignment.

**Implementation detail**: Pre-compute and store contact maps for structure database entries as sparse matrices in a binary format indexed by database ID. At runtime, MMseqs2 alignment → retrieve contact map → adjust via alignment coordinates. This avoids re-parsing PDB files entirely.

```
Module: structure_resolver/alignment_resolver.py
Input:  FASTA file of query proteins
Output: {protein_id: contact_map} or {protein_id: None} for unresolved
```

**Tier 2: Contact Map Prediction from Sequence (target: ~15-25% of proteins)**

For proteins without structural homologs, predict contact maps directly from sequence. Options, ordered by speed:

1. **trRosetta-style coevolution** (fast, CPU-friendly): Generate MSA via MMseqs2 profile search → extract coevolutionary couplings → predict contact probabilities. This is much faster than full structure prediction and provides sufficient accuracy for the GCN.

2. **ESM-2 contact prediction** (GPU, higher quality): Facebook's ESM-2 protein language model can predict contact maps from single sequences without MSA. The `esm.pretrained.esm2_t33_650M_UR50D` model outputs attention maps that correlate with contacts. This is a good choice for GPU-equipped environments.

**Selection logic**: Use ESM-2 when GPU is available; fall back to coevolution-based prediction on CPU-only systems. Make the choice configurable.

```
Module: structure_resolver/contact_predictor.py
Input:  Sequences without structural homologs
Output: Predicted contact maps (sparse binary matrices)
```

**Tier 3: Sequence-Only CNN Fallback (remaining proteins)**

DeepFRI already includes a CNN model (`DeepCNN.py`) that operates on sequence alone (no contact map). For proteins where neither structural homolog nor reliable contact prediction is available:
- Use the existing CNN model as a fallback
- Flag these predictions with lower confidence in the output
- The CNN model uses the same `FuncPredictor` output layer, so results are format-compatible

```
Module: structure_resolver/fallback.py
Input:  Sequences that failed Tiers 1-2
Output: Predictions via CNN model (flagged as sequence-only)
```

### 3.3 Contact Map Database Design

**Pre-built database format**:
- Index file: `{db_id} → {offset, length}` in a flat binary file
- Data file: sparse contact maps stored as coordinate lists `(i, j)` where distance < 10Å, compressed with zstd
- Metadata: sequence length, source (PDB/AlphaFold/ESM Atlas), resolution/confidence

**Storage estimate** for AlphaFold DB subset (human gut-relevant organisms):
- Average protein: 350 residues → ~5,000 contacts → ~40 KB compressed per protein
- 10M relevant structures → ~400 GB total
- Users can download organism-specific subsets (e.g., UHGP-relevant: ~50 GB)

**Boundary decision**: The contact map database is a separate, versioned artifact. The pipeline references it by path but does not manage its lifecycle. This prevents tight coupling between model updates and structure database updates.

### 3.4 Alignment-Based Contact Map Transfer

When a query protein aligns to a template with known structure:

1. Run pairwise alignment (from MMseqs2 output) to get query-template residue mapping
2. Build query contact map from template contact map:
   - Aligned positions: copy contact from template
   - Inserted residues in query: interpolate from nearest aligned neighbors
   - Deleted residues: skip
3. Threshold at 10Å to produce binary adjacency matrix

This is the critical algorithmic component. Testing priority is high — incorrect contact transfer degrades GCN performance.

```python
# Pseudocode for contact map transfer
def transfer_contact_map(template_cmap, alignment):
    query_len = alignment.query_length
    query_cmap = np.zeros((query_len, query_len))
    for (qi, ti) in alignment.pairs:
        for (qj, tj) in alignment.pairs:
            query_cmap[qi, qj] = template_cmap[ti, tj]
    return query_cmap
```

---

## 4. Inference Optimization

### 4.1 Batched Prediction Engine

The current `Predictor` runs inference one protein at a time. The redesign:

**Batch accumulator**: Group proteins by sequence length (bucketed into ranges: 0-200, 200-400, 400-800, 800-1200, 1200+). Within each bucket, pad sequences and contact maps to the bucket's max length and run inference in batches.

**Batch size selection**:
- GPU (8GB VRAM): batch_size=32 for proteins ≤400 residues, batch_size=8 for 400-800, batch_size=2 for 800-1200
- GPU (16GB+ VRAM): double the above
- CPU: batch_size=16 for ≤400, batch_size=4 for larger proteins

**Memory management**: The current code stores all predictions in `self.Y_hat` (a dense array of shape `[N_proteins, N_goterms]`). At 200K proteins × 500 GO terms, this is ~800 MB. Instead:
- Stream predictions to disk as they are computed (CSV/Parquet append)
- Only keep the current batch in memory
- Use memory-mapped files for the output if random access is needed later

```
Module: inference/batch_predictor.py
Input:  Iterator of (protein_id, contact_map, sequence) tuples
Output: Streaming predictions to output file
Config: batch_size, device, length_buckets
```

### 4.2 TensorFlow Modernization

The model uses TF 2.3 (2020). Upgrade path:

1. **Convert saved models to SavedModel format** from HDF5 (`.hdf5` → SavedModel directory). Register custom layers (`MultiGraphConv`, `GraphConv`, `FuncPredictor`, `SumPooling`) in the conversion script.

2. **TF-Lite / ONNX conversion for CPU inference**: Convert the frozen graph to ONNX via `tf2onnx`, then run inference with ONNX Runtime. ONNX Runtime provides:
   - 2-5× speedup over TF on CPU via operator fusion and threading
   - No GPU driver requirement
   - Smaller binary footprint

3. **GPU path**: Keep TensorFlow (updated to 2.15+) for GPU inference. Use `tf.function` with `input_signature` to enable XLA compilation for the batched prediction path.

**Decision**: Make ONNX the default runtime for CPU, TensorFlow for GPU. Abstract behind a `ModelBackend` interface.

```python
# Interface
class ModelBackend(Protocol):
    def predict_batch(self, contact_maps: np.ndarray, sequences: np.ndarray) -> np.ndarray:
        ...

class ONNXBackend(ModelBackend): ...
class TensorFlowBackend(ModelBackend): ...
```

### 4.3 Parallelism Strategy

**Structure resolution** (Tier 1 alignment): Embarrassingly parallel. Use Python `multiprocessing.Pool` or `concurrent.futures.ProcessPoolExecutor` with configurable worker count.

**Contact map prediction** (Tier 2): GPU-bound for ESM-2, CPU-bound for coevolution. Run on available hardware, one protein at a time on GPU (ESM-2 is large), or batched on CPU.

**GCN inference**: Batched as described above. For multi-GPU setups, split batches across GPUs using `tf.distribute.MirroredStrategy` or simply round-robin batch assignment.

**Pipeline-level parallelism**: Structure resolution and inference are sequential per-protein but can be pipelined across batches. While batch N runs inference, batch N+1 resolves structures.

```
Module: pipeline/parallel.py
- Uses concurrent.futures for CPU tasks
- Configurable: --workers N (default: cpu_count // 2)
- GPU inference: single-process, batched
```

### 4.4 Performance Targets

| Configuration | Hardware | Target throughput | 200K completion |
|---|---|---|---|
| Minimal | Laptop, 4-core CPU, 16GB RAM, no GPU | 5-10 proteins/sec (ONNX) | ~6-12 hours |
| Standard | Workstation, 8-core, 32GB RAM, 1× GPU | 50-100 proteins/sec | ~30-60 min |
| Full | HPC node, 32-core, 128GB RAM, 4× GPU | 200-500 proteins/sec | ~7-15 min |

*Assumes Tier 1 (alignment-based) structure resolution dominates; Tier 2 adds significant time per protein.*

**Resource requirements**:
- Minimal: 8 GB RAM minimum (4 GB for model + 4 GB working set), 10 GB disk for models + contact DB subset
- Standard: 16 GB RAM, 8 GB VRAM, 50 GB disk
- Full: 64 GB RAM, 4× 16 GB VRAM, 500 GB disk for full contact DB

---

## 5. CLI and Packaging Design

### 5.1 Package Structure

```
deepfri-scale/
├── pyproject.toml           # PEP 621 metadata, build config
├── src/
│   └── deepfri_scale/
│       ├── __init__.py
│       ├── cli.py           # Click-based CLI entry point
│       ├── config.py        # Pydantic settings model
│       ├── pipeline/
│       │   ├── __init__.py
│       │   ├── orchestrator.py   # Main pipeline coordinator
│       │   ├── parallel.py       # Parallelism utilities
│       │   └── progress.py       # Progress reporting
│       ├── structure_resolver/
│       │   ├── __init__.py
│       │   ├── alignment_resolver.py  # Tier 1: MMseqs2 homology
│       │   ├── contact_predictor.py   # Tier 2: predict contacts
│       │   ├── fallback.py            # Tier 3: CNN sequence-only
│       │   └── contact_db.py          # Contact map database I/O
│       ├── inference/
│       │   ├── __init__.py
│       │   ├── batch_predictor.py     # Batched prediction engine
│       │   ├── backends/
│       │   │   ├── __init__.py
│       │   │   ├── onnx_backend.py
│       │   │   └── tf_backend.py
│       │   └── length_bucketing.py    # Group proteins by length
│       ├── interpretability/
│       │   ├── __init__.py
│       │   ├── gradcam.py             # Batched GradCAM
│       │   ├── residue_annotation.py  # Map saliency to domains/sites
│       │   └── report.py              # Human-readable reports
│       ├── integration/
│       │   ├── __init__.py
│       │   ├── eggnog_compat.py       # EggNOG-mapper output format
│       │   ├── gff_writer.py          # GFF3 annotation output
│       │   └── nextflow_module.py     # Nextflow process definitions
│       ├── models/
│       │   ├── __init__.py
│       │   ├── loader.py              # Model loading + conversion
│       │   └── registry.py            # Model version management
│       └── io/
│           ├── __init__.py
│           ├── fasta.py               # FASTA I/O
│           ├── output.py              # Streaming output writers
│           └── contact_map.py         # Contact map serialization
├── tests/
│   ├── unit/
│   ├── integration/
│   └── fixtures/
└── models/                  # Downloaded model artifacts (not in repo)
```

### 5.2 CLI Design

Target user experience:

```bash
# Install
pip install deepfri-scale

# First-time setup: download models + contact DB
deepfri setup --database uhgp  # downloads UHGP-relevant contact DB subset (~10 GB)

# Basic run (biologist-friendly)
deepfri predict -i proteins.fasta -o results/ --ontology mf bp cc

# Advanced options (bioinformatician)
deepfri predict \
  -i proteins.fasta \
  -o results/ \
  --ontology mf bp cc ec \
  --structure-db /path/to/contact_db \
  --min-identity 0.3 \
  --batch-size 32 \
  --workers 8 \
  --device gpu \
  --saliency \
  --output-format csv gff3 \
  --resume  # resume from checkpoint

# Integration mode
deepfri predict -i proteins.fasta -o results/ --output-format eggnog-compatible
```

**CLI framework**: Use `click` (preferred over `argparse` for composability and help generation). Entry point registered in `pyproject.toml`:

```toml
[project.scripts]
deepfri = "deepfri_scale.cli:main"
```

**Subcommands**:
- `deepfri setup` — Download models and databases
- `deepfri predict` — Run predictions
- `deepfri explain` — Generate interpretability reports for existing predictions
- `deepfri validate` — Run validation suite against known annotations
- `deepfri convert` — Convert between output formats

### 5.3 Configuration Management

Use Pydantic `BaseSettings` to allow configuration via:
1. CLI arguments (highest priority)
2. Environment variables (`DEEPFRI_DEVICE=gpu`)
3. Config file (`~/.deepfri/config.yaml`)
4. Defaults (lowest priority)

```python
class DeepFRIConfig(BaseSettings):
    model_dir: Path = Path("~/.deepfri/models")
    structure_db: Optional[Path] = None
    min_identity: float = 0.3
    min_coverage: float = 0.8
    batch_size: int = 32
    workers: int = Field(default_factory=lambda: os.cpu_count() // 2)
    device: Literal["cpu", "gpu", "auto"] = "auto"
    contact_prediction_method: Literal["esm2", "coevolution", "auto"] = "auto"
```

### 5.4 Dependency Management

**Core dependencies** (always installed):
- `numpy>=1.24`
- `biopython>=1.81`
- `click>=8.0`
- `pydantic>=2.0`
- `tqdm`
- `onnxruntime>=1.15` (CPU inference default)

**Optional dependency groups**:
```toml
[project.optional-dependencies]
gpu = ["tensorflow>=2.15", "onnxruntime-gpu>=1.15"]
esm = ["fair-esm>=2.0"]  # for Tier 2 contact prediction
full = ["deepfri-scale[gpu,esm]"]
```

**External tool**: MMseqs2 must be on `$PATH`. The `deepfri setup` command checks for it and provides installation instructions if missing. MMseqs2 is available via conda (`conda install -c bioconda mmseqs2`) or as a static binary.

### 5.5 Packaging and Distribution

- **PyPI**: `pip install deepfri-scale` for core package
- **Bioconda**: Recipe for conda installation with MMseqs2 auto-dependency
- **Docker**: `ghcr.io/org/deepfri-scale:latest` with all dependencies pre-installed
- **Singularity/Apptainer**: `.sif` image for HPC environments where Docker is unavailable

---

## 6. Interpretability

### 6.1 Problem Statement

The current GradCAM implementation (`Predictor.py:223-241`) computes per-residue saliency for each predicted GO term. This tells a biologist *which residues drive the prediction*, but it does not explain *why* those residues matter biologically. A residue highlighted by GradCAM means nothing without biological context.

### 6.2 Multi-Layer Interpretability Architecture

**Layer 1: Residue-Level Saliency (existing GradCAM, optimized)**

Optimize the existing implementation:
- Batch GradCAM across proteins (current code processes one protein, one GO term at a time)
- Only compute saliency for high-confidence predictions (score > configurable threshold, default 0.5)
- Use ONNX Runtime's gradient support or retain TF for saliency-specific computations

**Layer 2: Domain and Motif Mapping**

Map salient residues to known biological features:
- Cross-reference GradCAM peaks with InterPro domain boundaries (downloaded annotations)
- Identify if salient residues overlap with known catalytic sites, binding sites, or conserved motifs from UniProt feature annotations
- Report: "Prediction of 'kinase activity' (GO:0016301) is driven by residues 45-62, which overlap with the Protein Kinase domain (IPR000719)"

This transforms an opaque neural network score into a biologically verifiable statement.

```
Module: interpretability/residue_annotation.py
Input:  GradCAM saliency maps + InterPro/UniProt annotations
Output: Annotated saliency reports
```

**Layer 3: Confidence Calibration and Provenance**

Each prediction includes:
- **Score**: Raw model output (0-1)
- **Structure source**: "PDB:1ABC-A" / "AlphaFold:AF-P12345" / "predicted_contact" / "sequence_only"
- **Structure confidence**: Alignment identity/coverage (Tier 1), pLDDT (AlphaFold), or "N/A" (sequence-only)
- **Model type**: "GCN" or "CNN_fallback"
- **Salient residues**: Top residues driving the prediction (when saliency is computed)
- **Supporting evidence**: InterPro domains overlapping salient regions

This metadata allows biologists to prioritize high-confidence, structure-supported predictions and understand the basis for each annotation.

**Layer 4: Comparative Context**

For each predicted GO term, provide:
- How many other proteins in the same batch received this annotation
- What is the typical confidence range for this GO term across the training set
- Are there known homologs (from the alignment step) with this annotation in UniProt?

### 6.3 Report Format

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

### 6.4 Saliency at Scale — Performance Constraints

Full saliency computation for 200K proteins × multiple GO terms is expensive. Strategy:
- **Default**: No saliency (prediction only) — achieves target throughput
- **Selective saliency**: Compute for top-N predictions per protein (configurable, default N=3)
- **On-demand saliency**: After batch run, user can request saliency for specific proteins: `deepfri explain --predictions results.csv --protein UHGP-12345`

---

## 7. Workflow Integration

### 7.1 Output Formats

**CSV** (default): Compatible with the original DeepFRI format, extended with provenance columns:
```
Protein,GO_term,Score,GO_name,Structure_source,Model_type,Confidence_tier
```

**GFF3**: Standard genome annotation format for integration with genome browsers and downstream analysis:
```
UHGP-12345  DeepFRI  protein_function  1  342  0.98  .  .  Ontology=GO:0005509;Name=calcium ion binding
```

**EggNOG-compatible TSV**: Match the column format of EggNOG-mapper output so results can be merged:
```
#query  GOs  EC  Description  ...
```

**JSON**: Full detail including saliency maps (for programmatic consumption)

### 7.2 Nextflow Module

Provide a Nextflow DSL2 module for integration into existing pipelines:

```nextflow
process DEEPFRI_PREDICT {
    container 'ghcr.io/org/deepfri-scale:latest'

    input:
    path fasta
    path structure_db

    output:
    path "*.csv", emit: predictions
    path "*.gff3", emit: gff

    script:
    """
    deepfri predict -i ${fasta} -o . --structure-db ${structure_db} --ontology mf bp cc
    """
}
```

### 7.3 Snakemake Rule

```python
rule deepfri_predict:
    input: fasta="proteins.fasta", db="contact_db/"
    output: "results/predictions.csv"
    shell: "deepfri predict -i {input.fasta} -o results/ --structure-db {input.db}"
```

### 7.4 Pipeline Position

DeepFRI-scale fits into a standard metagenomics annotation workflow:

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

The key integration point is that DeepFRI-scale consumes the same protein FASTA as other tools and produces compatible output that can be merged in the final step.

### 7.5 Checkpoint and Resume

For 200K protein runs, failures are inevitable (OOM, timeouts, disk full). Implement checkpoint/resume:
- Write a checkpoint file after every N proteins (default: 1000)
- Checkpoint contains: last processed protein index, completed output file offsets
- `--resume` flag reads checkpoint and skips already-processed proteins
- Idempotent output: each protein's result is written atomically

---

## 8. Modularity and Extensibility

### 8.1 Component Boundaries

The architecture separates five independent concerns:

```
┌─────────────────┐    ┌──────────────────┐    ┌─────────────────┐
│ Structure        │───▶│ Inference        │───▶│ Output          │
│ Resolver         │    │ Engine           │    │ Formatter       │
│                  │    │                  │    │                 │
│ - Alignment      │    │ - Batching       │    │ - CSV/GFF3/JSON │
│ - Contact pred   │    │ - Model backend  │    │ - Streaming     │
│ - Fallback       │    │ - Length buckets  │    │ - Checkpointing │
└─────────────────┘    └──────────────────┘    └─────────────────┘
         │                       │
         │              ┌────────┴────────┐
         │              │ Interpretability │
         │              │ Engine           │
         │              │ - GradCAM        │
         │              │ - Domain mapping │
         │              │ - Reports        │
         │              └─────────────────┘
         │
┌────────┴────────┐
│ Contact Map      │
│ Database         │
│ - Index + data   │
│ - Version mgmt   │
└─────────────────┘
```

**Interface contracts** between modules:

```python
# Structure Resolver → Inference Engine
@dataclass
class ResolvedProtein:
    protein_id: str
    sequence: str
    contact_map: Optional[np.ndarray]  # sparse or dense adjacency matrix
    resolution_tier: Literal["alignment", "predicted_contact", "sequence_only"]
    resolution_metadata: dict  # template_id, identity, coverage, etc.

# Inference Engine → Output Formatter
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

### 8.2 Extension Point: Protein-Protein Interaction Features

The architecture must support future addition of PPI features without restructuring. Design for this:

- The `ResolvedProtein` dataclass can be extended with an optional `interaction_features` field
- The `ModelBackend` interface accepts a generic `features: dict[str, np.ndarray]` alongside the required `contact_maps` and `sequences`
- The GCN model's input layer already accepts variable-size inputs; PPI features could be added as an additional input branch
- The `StructureResolver` could be extended with a `PPIResolver` that queries interaction databases (STRING, IntAct) and adds interaction edges to the graph

**Key decision**: The contact map (intra-protein graph) and PPI features (inter-protein graph) are separate inputs. Do NOT merge them into a single graph, as this would require re-training the model. Instead, PPI features should be handled by a separate model head or a downstream aggregation step.

### 8.3 Coupling Analysis and Risks

| Component pair | Coupling type | Risk | Mitigation |
|---|---|---|---|
| StructureResolver ↔ ContactDB | Data format coupling | DB format change breaks resolver | Version the DB format; resolver reads format version and adapts |
| InferenceEngine ↔ TensorFlow | Framework coupling | TF API changes break inference | ModelBackend abstraction; ONNX as default reduces TF surface area |
| GradCAM ↔ TensorFlow | Deep framework coupling | GradCAM requires TF gradient tape; cannot work with ONNX | Accept this coupling; GradCAM is optional and only used when TF is available |
| CLI ↔ Orchestrator | Thin coupling (good) | CLI passes config to orchestrator | Config is a plain Pydantic model, easily testable |
| OutputFormatter ↔ Prediction | Data structure coupling | Adding fields to Prediction breaks formatters | Use a dict/protocol approach; formatters ignore unknown fields |

**Highest-risk tight coupling**: GradCAM requires TensorFlow's gradient tape. If we use ONNX for inference, we cannot compute GradCAM. Solutions:
1. Maintain a TF model specifically for saliency computation (lazy-loaded only when saliency is requested)
2. Implement a model-agnostic saliency method (e.g., perturbation-based — mask residues and measure prediction change). Slower but framework-independent.
3. Accept the coupling: saliency requires TF installation. Document this clearly.

**Recommendation**: Option 1 (lazy TF loading) for correctness, with Option 2 as a future alternative for fully TF-free environments.

---

## 9. Testing and Validation

### 9.1 Test Pyramid

**Unit tests** (fast, no external dependencies):
- `seq2onehot` correctness for all amino acid characters + edge cases (unknown chars, empty string)
- Contact map transfer from alignment: known template → known query → verify transferred map
- Length bucketing: verify correct bin assignment and padding
- Output format generation: CSV, GFF3, JSON serialization
- Config parsing: CLI args + env vars + file merging

**Integration tests** (require model files, ~30 sec each):
- End-to-end prediction for a small set of known proteins (5-10) against known GO annotations
- Tier 1 → Tier 2 → Tier 3 fallback chain with proteins designed to exercise each tier
- Batch prediction correctness: compare batched results to sequential results for 50 proteins
- Checkpoint/resume: interrupt a run, resume, verify same output
- ONNX vs TF backend: predictions should be numerically close (within tolerance)

**Validation tests** (require UHGP data, ~hours):
- Run on the full 200K UHGP dataset; compare annotations to existing GO annotations in UniProt for proteins that have them
- Measure precision/recall against known annotations
- Benchmark throughput against performance targets

### 9.2 Validation Strategy

**Gold standard comparison**: For proteins in UHGP that have UniProt GO annotations:
1. Compute F_max (maximum F-score across thresholds) per ontology
2. Compare GCN (Tier 1) vs CNN (Tier 3) performance to quantify structure contribution
3. Compare against EggNOG-mapper predictions on the same set

**Expected performance** (based on DeepFRI paper):
- GCN with contact map: F_max ~0.55-0.65 (MF), ~0.35-0.45 (BP), ~0.55-0.65 (CC)
- CNN sequence-only: F_max ~0.45-0.55 (MF), ~0.30-0.40 (BP), ~0.45-0.55 (CC)

**Regression testing**: Store predictions for a fixed set of 100 proteins as reference. Every code change must reproduce these predictions within numerical tolerance.

### 9.3 Test Infrastructure

```
tests/
├── unit/
│   ├── test_seq2onehot.py
│   ├── test_contact_transfer.py
│   ├── test_length_bucketing.py
│   ├── test_output_formats.py
│   └── test_config.py
├── integration/
│   ├── test_prediction_pipeline.py
│   ├── test_fallback_chain.py
│   ├── test_checkpoint_resume.py
│   └── test_backend_parity.py
├── validation/
│   ├── test_uhgp_benchmark.py
│   └── test_regression.py
├── fixtures/
│   ├── small_proteins.fasta       # 10 proteins with known GO terms
│   ├── reference_predictions.json # Expected outputs for regression
│   └── mock_contact_db/           # Minimal contact DB for testing
└── conftest.py
```

Use `pytest` with markers: `@pytest.mark.unit`, `@pytest.mark.integration`, `@pytest.mark.validation`. CI runs unit + integration; validation runs on-demand.

---

## 10. Implementation Sequence

### Phase 1: Foundation (Weeks 1-3)

**Goal**: Working batched prediction from FASTA, sequence-only (CNN model).

1. Set up project structure with `pyproject.toml`, `src/` layout
2. Implement `cli.py` with `predict` subcommand (Click)
3. Port FASTA loading from `utils.py:load_FASTA` (replace `open(filename, 'rU')` — deprecated mode)
4. Implement `batch_predictor.py` with length bucketing
5. Implement ONNX backend (convert existing CNN model to ONNX)
6. Implement streaming CSV output writer
7. Unit tests for all above

**Deliverable**: `deepfri predict -i proteins.fasta -o results/ --ontology mf` works for sequence-only prediction at batch speed.

### Phase 2: Structure Resolution (Weeks 4-6)

**Goal**: Tier 1 alignment-based contact map resolution.

1. Design and implement contact map database format
2. Implement `alignment_resolver.py` (wraps MMseqs2)
3. Implement contact map transfer algorithm
4. Implement `contact_db.py` for reading/writing contact databases
5. Implement `deepfri setup` command (download models + DB)
6. Integration tests for alignment → contact map → GCN prediction chain

**Deliverable**: `deepfri predict` uses structural homologs when available, falls back to CNN.

### Phase 3: Complete Pipeline (Weeks 7-9)

**Goal**: All three tiers, interpretability, full output formats.

1. Implement Tier 2 contact prediction (ESM-2 and/or coevolution-based)
2. Implement TF backend for GPU inference
3. Implement GradCAM (batched, optimized)
4. Implement `residue_annotation.py` (InterPro/UniProt mapping)
5. Implement GFF3 and EggNOG-compatible output formats
6. Implement checkpoint/resume
7. Integration tests for full pipeline

**Deliverable**: Full pipeline with all tiers, interpretability, and multiple output formats.

### Phase 4: Packaging and Validation (Weeks 10-12)

**Goal**: Production-ready release.

1. Docker and Singularity images
2. Bioconda recipe
3. Nextflow and Snakemake modules
4. UHGP 200K validation run
5. Performance benchmarking on minimal/standard/full hardware
6. Documentation: installation, quickstart, advanced usage
7. Regression test suite

**Deliverable**: Released package on PyPI and Bioconda, validated on UHGP.

### Dependency Graph

```
Phase 1 ─────────────────────────────────────────────────▶ Sequence-only predictions
   │
   ▼
Phase 2 ─────────────────────────────────────────────────▶ Structure-aware predictions
   │
   ▼
Phase 3 ─────────────────────────────────────────────────▶ Full pipeline
   │
   ▼
Phase 4 ─────────────────────────────────────────────────▶ Release
```

Phase 1 is the critical path. All other phases depend on the batched prediction infrastructure. Phase 2 and Phase 3's interpretability work could proceed in parallel if two developers are available.

---

## 11. Maintainability Assessment

### 11.1 Modularity

**Strengths**:
- Clear separation between structure resolution, inference, interpretability, and output — each can be developed, tested, and modified independently
- `ModelBackend` abstraction allows swapping inference frameworks without touching pipeline logic
- Contact map database is a separate artifact with versioned format — decoupled from code releases

**Risks**:
- The `ResolvedProtein` dataclass is a shared data type across module boundaries. Adding fields (e.g., for PPI features) requires updating all consumers. Mitigation: use optional fields with defaults; formatters should tolerate unknown fields.
- MMseqs2 is an external binary dependency. Version changes or API differences across platforms could cause silent behavior changes. Mitigation: pin supported MMseqs2 version range; validate output format in integration tests.

### 11.2 Reusability

- `batch_predictor.py` and `length_bucketing.py` are generic ML inference utilities — reusable for any variable-length sequence model
- `contact_db.py` implements a general-purpose indexed binary store — reusable for any bioinformatics data
- `alignment_resolver.py` wraps MMseqs2 in a Pythonic interface — reusable in other structural bioinformatics tools

### 11.3 Analyzability

- Pydantic config makes all parameters explicit and documented — no hidden state
- Structured logging with `logging` module (not `print` statements, replacing the `print()` calls throughout the original code)
- Prediction provenance (tier, template, identity) makes it straightforward to diagnose why a specific prediction was made

### 11.4 Testability

- Each module has a clear interface defined by dataclasses/protocols — easy to mock
- The `ModelBackend` protocol allows injecting a mock backend for testing pipeline logic without loading actual models
- Contact map transfer is a pure function (alignment + template map → query map) — trivially unit-testable
- The only hard-to-test component is GradCAM, which requires actual model weights and TF runtime

### 11.5 Decisions with Disproportionate Future Cost

1. **Contact map database format**: Changing this after release requires migration scripts and user action. Design it carefully upfront with version headers and extensibility.

2. **Output CSV column order**: Downstream tools may parse by column index. Define the schema formally and maintain backward compatibility.

3. **MMseqs2 search parameters**: Different parameters (sensitivity, coverage thresholds) produce different homolog sets, which change predictions. Document default parameters as part of the reproducibility contract.

4. **ONNX model conversion**: Custom TF layers (`MultiGraphConv`, `FuncPredictor`, `SumPooling`) must be correctly converted. A conversion bug produces silently wrong predictions. Invest heavily in conversion validation tests (compare TF vs ONNX outputs for 100+ proteins).

---

## 12. Summary of Key Technical Decisions

| Decision | Choice | Rationale |
|---|---|---|
| Default inference runtime | ONNX Runtime | No GPU dependency, faster CPU inference, smaller install |
| Structure resolution primary | MMseqs2 → contact DB | Fast, scalable, works on CPU, 70-80% coverage |
| Contact prediction fallback | ESM-2 (GPU) or coevolution (CPU) | Adaptable to hardware; ESM-2 is state-of-art |
| CLI framework | Click | Composable subcommands, auto-generated help, widely used |
| Config management | Pydantic BaseSettings | Type-safe, multi-source (CLI/env/file), validating |
| Build system | pyproject.toml (PEP 621) | Modern Python standard, works with pip/build/setuptools |
| Test framework | pytest with markers | Standard, fast, good fixture support |
| Contact DB format | Custom indexed binary + zstd | Fast random access, compact, no external DB dependency |
| Checkpoint format | JSON file with progress state | Simple, human-readable, debuggable |
| Workflow integration | Nextflow DSL2 + Snakemake | Covers the two most common bioinformatics workflow managers |
