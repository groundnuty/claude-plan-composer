# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

### Executive Summary

This plan transforms DeepFRI from a single-protein analysis tool into a metagenomics-scale annotation engine capable of processing 200K+ proteins from the UHGP catalog. The core challenges are: (1) the GCN model requires protein 3D contact maps that most metagenomic proteins lack, (2) the inference pipeline processes proteins one-at-a-time with no batching, (3) the tool has no usable packaging or CLI, and (4) predictions lack biological interpretability. The plan addresses each with concrete architectural decisions grounded in the actual codebase.

---

## 1. Architecture for Proteins Without Known 3D Structures

### 1.1 The Problem in the Code

The `DeepFRI` model (`DeepFRI.py` line 70-104) takes two inputs: `input_cmap` (contact map adjacency matrix, shape `[None, None]`) and `input_seq` (one-hot encoded sequence, shape `[None, 26]`). The `Predictor.predict()` method (`Predictor.py` line 99-131) requires either a PDB file or NPZ contact map. For 200K metagenomic proteins, the vast majority will have no experimental structure and computing AlphaFold2/ESMFold structures for all of them is prohibitively expensive.

### 1.2 Tiered Structure Resolution Strategy

Implement a three-tier system that maximizes GCN usage while gracefully degrading:

**Tier 1: Homology-based contact map transfer (target: 60-70% of proteins)**

- Pre-compute a structure database by downloading all AlphaFold DB structures for gut-related organisms plus the ESM Metagenomic Atlas structures. Extract contact maps (C-alpha distance < 10A threshold, matching `_load_cmap` in `Predictor.py` line 72-97) and store as sparse matrices in a lookup index.
- For each query protein, run MMseqs2 (not BLAST — 100x faster) to find the closest structural homolog above 30% sequence identity. Transfer the contact map from the template using pairwise sequence alignment to map residue positions.
- This leverages the fact that contact maps are conserved at much lower sequence identity than structures — a 30% identity homolog typically preserves the fold topology.
- Store the mapping as: `{query_protein_id: template_structure_id, alignment_mapping}` to avoid duplicating contact map data.

**Tier 2: Predicted contact maps from protein language models (target: 20-30%)**

- For proteins without homologs, use ESMFold's contact prediction head (not full structure prediction) to generate predicted contact maps. This is ~100x faster than full structure prediction and runs on CPU.
- Alternatively, use the co-evolutionary contact prediction from MSA-based methods (trRosetta contact predictor) where MSAs are available.
- The key insight: DeepFRI's GCN only needs the binary contact map (thresholded at 10A), not the full 3D coordinates. Predicted contacts at >0.5 probability are sufficient.

**Tier 3: Sequence-only CNN fallback (remaining ~10%)**

- The codebase already contains `DeepCNN` (`DeepCNN.py`) — a 1D CNN model that takes only sequence input (no contact map). The `predict.py` script already routes to CNN vs GCN based on input type (lines 26-30).
- For proteins where no contact map can be obtained, automatically fall back to the CNN model. This produces lower-confidence predictions but ensures 100% coverage.
- Tag outputs with the tier used so downstream users know prediction confidence provenance.

### 1.3 Contact Map Database Design

```
contact_db/
  index.mmseqs2db          # MMseqs2 sequence database for fast lookup
  structures/
    afdb/                   # AlphaFold DB contact maps (sparse npz)
    esmatlas/               # ESM Atlas contact maps
    pdb/                    # Experimental PDB contact maps
  metadata.sqlite           # protein_id -> source, resolution, confidence
```

- Store contact maps as scipy sparse matrices (CSR format) in compressed NPZ files. A typical 300-residue protein's contact map compresses from 720KB (dense float64) to ~15KB (sparse binary).
- For 200K proteins with ~140K unique template structures: ~2.1 GB total storage (vs ~144 GB dense).

---

## 2. Strategies for Leveraging Structures for Novel Microbial Targets

### 2.1 Exploiting the ESM Metagenomic Atlas

The ESM Metagenomic Atlas contains >600M predicted structures from metagenomic sequences. For gut microbiome proteins:
- Pre-filter the atlas for proteins from gut-associated taxa (using UHGP taxonomy metadata).
- Build a focused MMseqs2 database (~10-50M sequences) enabling sub-second homolog searches.
- Cache the contact maps for atlas structures that match UHGP queries.

### 2.2 Cluster-Representative Strategy

- Cluster all 200K UHGP proteins at 50% sequence identity using MMseqs2 `linclust` (runs in minutes).
- Obtain structures (via homology or ESMFold) only for cluster representatives (~30-50K proteins).
- Transfer contact maps from representatives to cluster members using alignment mapping.
- This reduces the structure prediction burden by 4-7x while covering the same sequence space.

### 2.3 AlphaFold DB Cross-referencing

- Cross-reference UHGP protein sequences against AlphaFold DB UniProt entries using precomputed mappings.
- Many UHGP proteins derive from species with AlphaFold predictions available — this is a zero-compute source of structures.

---

## 3. Inference Optimization for 200K+ Proteins

### 3.1 Current Bottlenecks

Examining the prediction loop in `Predictor.py`:

1. **No batching**: `predict_from_PDB_dir` (line 133-153) and `predict_from_catalogue` (line 155-174) iterate one protein at a time with `self.model([A, S], training=False)`.
2. **Memory accumulation**: `self.data[chain] = [[A, S], seqres]` (line 147) stores all input data in memory — at 200K proteins this would require >1TB RAM.
3. **No GPU utilization**: Single-protein inference cannot saturate GPU compute.
4. **Dense contact maps**: Contact maps are stored as dense `[L, L]` matrices even though they are sparse (~5% non-zero).

### 3.2 Batched Inference Pipeline

```python
class BatchPredictor:
    """Replaces Predictor for large-scale inference."""

    def predict_batch(self, proteins: List[ProteinInput], batch_size=64):
        # Group proteins by sequence length (within 10% tolerance)
        # to minimize padding waste
        length_groups = bucket_by_length(proteins, tolerance=0.1)

        for group in length_groups:
            for batch in chunks(group, batch_size):
                # Pad to max length in batch (not global max)
                A_batch, S_batch = pad_and_stack(batch)
                # Single batched forward pass
                Y_hat = self.model([A_batch, S_batch], training=False)
                yield from zip(batch, Y_hat.numpy())
```

Key optimizations:
- **Length-bucketed batching**: Group proteins by sequence length to minimize padding. The current code pads to `pad_len=1200` globally — for a 100-residue protein, this wastes 99.3% of the contact map tensor.
- **Streaming output**: Write predictions to disk incrementally instead of accumulating `self.Y_hat` in memory.
- **Sparse-to-dense on GPU**: Transfer contact maps as sparse tensors, convert to dense only within the computation graph using `tf.sparse.to_dense`.

### 3.3 TensorFlow Optimization

- **SavedModel format**: Convert the `.hdf5` model to TF SavedModel with `tf.saved_model.save()`. This enables TF-TRT optimization and XLA compilation.
- **XLA JIT compilation**: Enable with `tf.config.optimizer.set_jit(True)`. The GCN layers (batch dot products in `GraphConv.call()`, `MultiGraphConv.call()`) benefit significantly from XLA fusion.
- **TF-Lite for CPU-only**: Export a TF-Lite model for laptop deployments. The model architecture (Dense + batch_dot operations) is fully compatible with TF-Lite.
- **Mixed precision**: Enable `tf.keras.mixed_precision.set_global_policy('mixed_float16')` for GPU inference. The GCN's matrix multiplications in `layers.py` are compute-bound and benefit from FP16 Tensor Cores.

### 3.4 Parallelism Strategy

```
Input FASTA (200K proteins)
    |
    v
[Chunker] --> chunk_001.fasta ... chunk_N.fasta
    |
    v (parallel)
[Structure Resolution Worker Pool]  # CPU-bound: MMseqs2 + contact map extraction
    |
    v
[Contact Map Queue]  # disk-backed queue (avoid OOM)
    |
    v (parallel, GPU if available)
[Inference Worker(s)]  # batched model inference
    |
    v
[Result Aggregator] --> output.tsv
```

- Use Python `multiprocessing` for structure resolution (CPU-bound).
- Use a single GPU process with large batches for inference (GPU memory-bound).
- On CPU-only systems, use multiple inference processes with TF-Lite models.

### 3.5 Performance Targets

| Configuration | Hardware | Throughput | 200K Time |
|---|---|---|---|
| Minimal (CPU) | Laptop, 8GB RAM, 4 cores | ~5 proteins/sec (CNN), ~1 prot/sec (GCN) | ~12-56 hours |
| Standard (GPU) | Workstation, 1x RTX 3090 | ~200 proteins/sec (GCN batched) | ~17 minutes |
| Full (HPC) | 4x A100, 64 cores | ~2000 proteins/sec | ~2 minutes |

---

## 4. CLI and Packaging Design

### 4.1 Package Structure

```
deepfri-scale/
  pyproject.toml           # Modern Python packaging (PEP 621)
  src/
    deepfri_scale/
      __init__.py
      cli.py               # Click-based CLI
      predictor.py          # Refactored BatchPredictor
      structure/
        resolver.py         # Tiered structure resolution
        mmseqs.py           # MMseqs2 wrapper
        contact_db.py       # Contact map database
      models/
        gcn.py              # GCN model (ported from DeepFRI.py)
        cnn.py              # CNN fallback (ported from DeepCNN.py)
        layers.py           # Custom layers (from layers.py)
      interpretability/
        gradcam.py          # Refactored from Predictor.py GradCAM
        report.py           # Human-readable reports
      io/
        formats.py          # FASTA, GFF3, TSV I/O
        streaming.py        # Memory-efficient iteration
      pipeline/
        runner.py           # Orchestration
        parallel.py         # Multi-process management
  models/                   # Pre-trained model weights (downloaded on first run)
  tests/
```

### 4.2 CLI Design

Target user experience comparable to EggNOG-mapper:

```bash
# Install
pip install deepfri-scale

# Basic usage — just needs a FASTA file
deepfri annotate proteins.fasta -o results/

# With pre-computed structures (PDB directory)
deepfri annotate proteins.fasta --structures pdb_dir/ -o results/

# Specific ontologies
deepfri annotate proteins.fasta --ontology mf bp cc -o results/

# Control resource usage
deepfri annotate proteins.fasta --threads 8 --batch-size 32 --device cpu -o results/

# Generate interpretability reports
deepfri annotate proteins.fasta --explain --explain-top 5 -o results/

# Pre-download models and databases
deepfri setup --download-models --download-structures gut

# Pipeline integration: read from stdin, write to stdout
cat proteins.fasta | deepfri annotate --stdin --format gff3 > annotations.gff3
```

### 4.3 Configuration and Defaults

- Auto-detect GPU availability and set batch size accordingly.
- Download pre-trained models on first run (~500MB) with progress bar and checksum verification.
- Store models in `~/.deepfri/models/` (XDG-compliant path).
- Accept `DEEPFRI_MODEL_DIR` and `DEEPFRI_DB_DIR` environment variables for HPC shared installations.

### 4.4 Dependency Management

Replace the pinned `tensorflow-gpu==2.3.1` from `setup.py`:

```toml
[project]
dependencies = [
    "tensorflow>=2.10,<3.0",    # or tensorflow-cpu for minimal
    "numpy>=1.21",
    "biopython>=1.79",
    "click>=8.0",
    "tqdm>=4.60",
    "scipy>=1.7",
]

[project.optional-dependencies]
gpu = ["tensorflow[and-cuda]>=2.10"]
full = ["mmseqs2", "matplotlib", "seaborn"]

[project.scripts]
deepfri = "deepfri_scale.cli:main"
```

### 4.5 Docker/Container Support

```dockerfile
FROM tensorflow/tensorflow:2.15.0-gpu
RUN pip install deepfri-scale[full]
ENTRYPOINT ["deepfri"]
```

Provide both GPU and CPU container variants. Support Singularity/Apptainer for HPC environments.

---

## 5. Interpretability

### 5.1 Existing GradCAM Infrastructure

The codebase already implements GradCAM (`Predictor.py` lines 15-46): it computes gradient-weighted class activation maps over GCN features, producing per-residue saliency scores for each predicted GO term. This is a strong foundation but needs contextualization for biologists.

### 5.2 Enhanced Interpretability Pipeline

**Layer 1: Residue-level saliency (existing GradCAM, enhanced)**

- Compute GradCAM for each predicted GO term (existing functionality).
- Map high-saliency residues (top 10%) to known functional annotations: UniProt active sites, binding sites, conserved domains (Pfam/InterPro).
- Output: "Residues 45-52, 103-108 drive the prediction of GO:0004674 (protein kinase activity). These overlap with the Pfam PF00069 kinase domain (residues 38-120)."

**Layer 2: Domain-level explanation**

- Run InterProScan or Pfam hmmsearch on the query sequence.
- Cross-reference predicted GO terms with the GO terms associated with detected domains.
- Report concordance: "3/5 predicted GO terms are independently supported by detected Pfam domains."
- Flag discordant predictions: predictions not supported by any known domain may represent novel function or false positives.

**Layer 3: Comparative confidence**

- For each prediction, report:
  - DeepFRI score (existing).
  - Structure tier used (Tier 1/2/3) and template identity if applicable.
  - Whether the same GO term is predicted by sequence-only (CNN) and structure-aware (GCN) models — concordant predictions are higher confidence.
  - Number of training proteins with this GO term (rarity indicator).

**Layer 4: Structured output report**

```json
{
  "protein_id": "UHGP_00001",
  "predictions": [
    {
      "go_term": "GO:0004674",
      "go_name": "protein serine/threonine kinase activity",
      "score": 0.87,
      "confidence_tier": "high",
      "evidence": {
        "structure_source": "afdb_homolog",
        "template_identity": 0.45,
        "gcn_cnn_concordance": true,
        "domain_support": ["PF00069"],
        "key_residues": [45, 46, 47, 48, 49, 50, 51, 52],
        "residue_annotations": "Overlaps UniProt active site (S48)"
      }
    }
  ]
}
```

### 5.3 Verification Hooks

- Generate PyMOL scripts that color the template structure by GradCAM saliency, allowing biologists to visually inspect which regions drive predictions.
- Produce a summary HTML report with per-protein cards showing: predicted functions, saliency heatmap aligned to sequence, domain architecture diagram, and confidence metrics.

---

## 6. Integration with Bioinformatics Annotation Workflows

### 6.1 Standard Output Formats

- **GFF3**: Primary output for genome annotation pipelines. Each prediction becomes a feature entry:
  ```
  protein_001  DeepFRI  protein_match  1  300  0.87  .  .  Name=GO:0004674;Ontology=MF;score=0.87;source=gcn_tier1
  ```
- **TSV**: Tab-separated values compatible with EggNOG-mapper, InterProScan, and custom scripts.
- **JSON**: Machine-readable structured output with full interpretability data.

### 6.2 Pipeline Integration Points

**Nextflow/Snakemake modules:**

```nextflow
process deepfri_annotate {
    input: path(fasta)
    output: path("*.gff3"), path("*.tsv")

    script:
    """
    deepfri annotate ${fasta} --format gff3 tsv --threads ${task.cpus} -o .
    """
}
```

**Integration with common workflows:**

- **Prokka/Bakta**: Accept their protein FASTA output as input. Merge DeepFRI GO annotations with Prokka's functional annotations.
- **EggNOG-mapper**: Produce output in EggNOG-compatible TSV format. Provide a merge script that combines EggNOG orthology-based and DeepFRI structure-based annotations.
- **HUMAnN**: Accept HUMAnN gene family tables, extract protein sequences, annotate with DeepFRI, and produce updated functional profiles.
- **antiSMASH**: Flag proteins with GO terms related to secondary metabolism for follow-up with antiSMASH.

### 6.3 API for Programmatic Use

```python
from deepfri_scale import DeepFRIAnnotator

annotator = DeepFRIAnnotator(
    ontology=["mf", "bp", "cc"],
    device="auto",
    structure_db="~/.deepfri/structures/gut"
)

# Streaming annotation
for result in annotator.annotate_fasta("proteins.fasta"):
    print(result.protein_id, result.top_predictions(n=5))

# Single protein
result = annotator.annotate_sequence("MKTLLILAVFCL...")
```

---

## 7. Modularity for Future Extension

### 7.1 Plugin Architecture for Feature Sources

The current model takes two inputs: contact map (structure) and sequence one-hot encoding. Design the feature pipeline as pluggable:

```python
class FeatureSource(Protocol):
    """Interface for protein feature providers."""
    def get_features(self, protein_id: str, sequence: str) -> np.ndarray:
        ...

    @property
    def feature_dim(self) -> int:
        ...

class ContactMapFeature(FeatureSource): ...
class SequenceOneHot(FeatureSource): ...
class PPIContextFeature(FeatureSource): ...  # Future
class ConservationFeature(FeatureSource): ...  # Future
```

### 7.2 PPI Integration Path

For future protein-protein interaction features:
- Design the GCN input to accept an optional third adjacency matrix representing PPI context (interaction partners as additional graph nodes).
- The `MultiGraphConv` layer (`layers.py` line 140-203) already supports multiple graph signals — extend it to incorporate PPI edges alongside intra-protein contact edges.
- Data source: STRING database PPI networks filtered for the organism/metagenome of interest.

### 7.3 Model Registry

```python
class ModelRegistry:
    """Supports multiple model versions and custom fine-tuned models."""
    def register(self, name: str, model_path: str, metadata: dict): ...
    def get(self, name: str) -> Model: ...

# Usage: users can fine-tune on their domain and register
registry.register("gut_specialized", "path/to/model", {"trained_on": "UHGP"})
```

---

## 8. Testing and Validation

### 8.1 Unit Tests

- **Layer tests**: Verify each GCN layer (`GraphConv`, `MultiGraphConv`, `SAGEConv`, `ChebConv`, `GAT`) produces correct output shapes and gradient flow with synthetic inputs.
- **Contact map loading**: Test `_load_cmap` with PDB, NPZ, and gzipped PDB formats.
- **Sequence encoding**: Test `seq2onehot` with standard amino acids, non-standard characters, and edge cases (empty, single residue).
- **Batching**: Verify length-bucketed batching produces identical predictions to single-protein inference.

### 8.2 Integration Tests

- **End-to-end pipeline**: Run 100 proteins from UHGP through the full pipeline (structure resolution -> inference -> output). Verify output format correctness.
- **Tier fallback**: Ensure proteins without structural homologs correctly fall back through Tier 1 -> 2 -> 3.
- **Reproducibility**: Same input produces identical output across runs (set random seeds, deterministic ops).

### 8.3 Validation Against Known Annotations

- **UHGP benchmark set**: Select ~5K UHGP proteins with existing GO annotations (from UniProt/SwissProt). Compare DeepFRI predictions against known annotations.
- **Metrics**: Protein-centric Fmax, term-centric AUPR (micro and macro), and semantic similarity (using GO graph structure).
- **Cross-validation with EggNOG-mapper**: Run EggNOG-mapper on the same 200K proteins. Report:
  - Overlap: GO terms predicted by both methods (high confidence).
  - DeepFRI-unique: Structural predictions not captured by homology (potential novel annotations).
  - EggNOG-unique: Homology annotations missed by DeepFRI (coverage gap analysis).

### 8.4 Performance Benchmarks

- Measure throughput (proteins/second) at batch sizes 1, 16, 64, 256 on CPU and GPU.
- Profile memory usage to ensure 200K proteins can be processed with <16GB RAM (streaming).
- Benchmark structure resolution: time for MMseqs2 search + contact map extraction per protein.

### 8.5 Regression Tests

- Maintain a set of 50 curated proteins with known-good predictions. Run on every code change.
- Compare predictions against the original DeepFRI code to ensure refactoring preserves accuracy.

---

## 9. Resource Requirements and Performance Targets

### 9.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|---|---|
| CPU | 4+ cores (Intel i5/M1 equivalent) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | ~5 GB (models: 500MB, contact map DB: 2-4GB) |
| GPU | Not required (TF-Lite CPU inference) |
| OS | macOS, Linux, Windows (WSL2) |

**Performance on minimal:**
- Structure resolution: ~500 proteins/minute (MMseqs2 is fast even single-threaded)
- CNN inference: ~5 proteins/second
- GCN inference: ~1 protein/second (CPU, single)
- Total 200K: 12-56 hours (can be left running overnight/weekend)
- Memory footprint: <4 GB during inference (streaming mode)

**Operational constraints:**
- No GradCAM computation by default (compute-intensive); available as optional post-hoc analysis.
- Contact map DB subsets: download only gut-relevant structures (~2 GB) instead of full database.

### 9.2 Full Configuration (HPC/Workstation)

| Resource | Requirement |
|---|---|
| CPU | 16+ cores |
| RAM | 32-64 GB |
| Disk | ~50 GB (full structure DB + working space) |
| GPU | 1x NVIDIA GPU with 12+ GB VRAM (RTX 3090, A100) |

**Performance on full:**
- Structure resolution: ~10K proteins/minute (parallel MMseqs2)
- GCN batch inference: ~200 proteins/second (GPU, batch_size=64)
- Total 200K including structure resolution and full GradCAM: ~30-45 minutes
- Memory footprint: <16 GB RAM, ~8 GB VRAM

### 9.3 Storage Budget for 200K UHGP Annotation

| Component | Size |
|---|---|
| Input FASTA | ~100 MB |
| Contact map database (gut subset) | ~2-4 GB |
| Pre-trained models (all ontologies) | ~500 MB |
| Intermediate contact maps (sparse) | ~3 GB |
| Output predictions (TSV + JSON) | ~500 MB |
| GradCAM saliency maps (optional) | ~2-5 GB |
| **Total** | **~8-13 GB** |

---

## 10. Implementation Roadmap

### Phase 1: Core Refactoring (Weeks 1-3)
- Port TF model code to modern TensorFlow (2.15+), replace deprecated APIs.
- Implement `BatchPredictor` with length-bucketed batching and streaming output.
- Build CLI skeleton with Click.
- Unit tests for all model layers and data loading.

### Phase 2: Structure Resolution (Weeks 3-5)
- Implement MMseqs2-based homology search and contact map transfer.
- Build contact map database from AlphaFold DB + ESM Atlas.
- Implement cluster-representative strategy.
- Integration tests for tiered resolution.

### Phase 3: Packaging and Usability (Weeks 5-7)
- PyPI package with `pyproject.toml`.
- Auto-download for models and databases.
- Docker/Singularity containers.
- Documentation and tutorials.

### Phase 4: Interpretability and Integration (Weeks 7-9)
- Enhanced GradCAM with domain cross-referencing.
- GFF3/TSV output formats.
- EggNOG-mapper merge utility.
- Nextflow/Snakemake module templates.

### Phase 5: Validation and Release (Weeks 9-11)
- Full 200K UHGP benchmark run.
- Cross-validation with EggNOG-mapper.
- Performance benchmarking on minimal and full configurations.
- Public release with preprint describing the scalability approach.
