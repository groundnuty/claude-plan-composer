# Plan

## DeepFRI Scalability Plan: Metagenomics-Scale Protein Function Prediction

### Executive Summary

This plan transforms DeepFRI from a single-protein research tool into a production-grade metagenomics annotation system capable of processing 200K+ proteins from the UHGP catalog. The design addresses six core limitations: structure dependency, storage, inference speed, usability, interpretability, and workflow integration — while maintaining interoperability with the broader bioinformatics ecosystem.

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 The Problem in the Codebase

DeepFRI has two distinct model paths (see `predict.py` lines 26-30):
- **GCN path** (`gcn=True`): Requires a contact map (adjacency matrix `A`) + one-hot sequence (`S`). The model takes `[A, S]` as input. Contact maps are derived from PDB files or pre-computed `.npz` files (`Predictor._load_cmap`).
- **CNN path** (`gcn=False`): Sequence-only mode. Takes only `S` (one-hot encoded sequence). Uses `DeepCNN` with 1D convolutions instead of graph convolutions.

The GCN model is significantly more accurate than the CNN model (the paper reports ~10-15% improvement in Fmax for MF-GO terms). At metagenomics scale, the vast majority of proteins will lack experimental structures.

### 1.2 Tiered Prediction Strategy

Implement a three-tier architecture that automatically selects the best available evidence level:

| Tier | Input | Model | Expected Accuracy | Coverage |
|------|-------|-------|-------------------|----------|
| **Tier 1** | Experimental/AlphaFold structure | GCN (original) | Highest | ~5-15% of UHGP |
| **Tier 2** | Contact map from ESMFold or predicted contact | GCN (with predicted contact maps) | High | ~60-80% of UHGP |
| **Tier 3** | Sequence only | CNN (sequence-only) | Moderate | 100% fallback |

**Tier 1: Structure lookup.** Query the AlphaFold Protein Structure Database (AFDB) and PDB by sequence identity (MMseqs2, ≥90% identity, ≥80% coverage). For UHGP proteins with close homologs in AFDB, download the predicted structure and extract the contact map using the existing `_load_cmap` method in `Predictor`. AFDB now covers >200M UniProt entries; many gut microbiome proteins will have homologs.

**Tier 2: Predicted contact maps.** For proteins without structure matches, use ESM-2 or ESMFold contact prediction to generate distance matrices. The key insight: DeepFRI's GCN only needs a binary contact map (thresholded at 10Å from the C-alpha distance matrix — see `_load_cmap` line 75: `A = np.double(D < cmap_thresh)`). A predicted contact map, even if imperfect, provides useful structural signal. ESM-2's contact prediction head can produce these maps from sequence alone in ~0.1-0.5s per protein on GPU, far cheaper than full 3D structure prediction.

**Tier 3: Sequence-only fallback.** The existing `DeepCNN` model (`predict_from_fasta`) handles this. The CNN uses 1D convolutions over the one-hot encoded sequence. Already functional in the codebase.

### 1.3 Implementation: Contact Map Generation Module

```
deepfri_scale/
  structure_resolver.py    # Tier selection logic
  contact_predictors/
    afdb_lookup.py         # AlphaFold DB API client
    pdb_lookup.py          # PDB structure matching via MMseqs2
    esm_contact.py         # ESM-2 contact prediction
    identity_map.py        # Identity matrix fallback (Tier 3 / NoGraphConv)
```

The `StructureResolver` class routes each protein to the highest available tier:

1. Run MMseqs2 `easy-search` against a local AFDB/PDB sequence database
2. For hits ≥90% identity: download structure, extract contact map → Tier 1
3. For proteins without structure hits: batch through ESM-2 contact predictor → Tier 2
4. Remaining proteins: fall through to CNN sequence-only → Tier 3

Each protein gets a `structure_source` metadata tag (`experimental`, `afdb_homolog`, `esm_predicted`, `sequence_only`) that propagates through to output files for transparency.

### 1.4 Strategies for Leveraging Structures for Novel Microbial Targets

For the UHGP catalog specifically:

- **Homology-based structure transfer**: Use MMseqs2 to cluster UHGP proteins against UniRef90 + AFDB sequences. At 30-50% sequence identity, the contact map topology is largely conserved. Transfer contact maps from the closest structural homolog with appropriate confidence flags.
- **Cluster representatives**: Many UHGP proteins cluster at high identity. Predict structure for cluster representatives only, then transfer contact maps to cluster members. For 200K proteins, clustering at 90% identity typically reduces to ~50-80K representatives.
- **SWISS-MODEL repository**: The original DeepFRI training data includes SWISS-MODEL homology models (see `README.md` data section). Leverage the existing SWISS-MODEL API for automated homology modeling of high-priority targets.
- **Domain-level decomposition**: For multi-domain proteins, predict contact maps at the domain level using Pfam domain boundaries. Individual domains are more likely to have structural templates.

---

## 2. Storage Strategy

### 2.1 Current Storage Model

The existing code stores contact maps as `.npz` files containing `C_alpha` (full N×N distance matrix, float64) and `seqres` (sequence string). For a 300-residue protein: 300 × 300 × 8 bytes = 720KB per protein. At 200K proteins: ~144GB uncompressed.

### 2.2 Optimized Storage Architecture

**Binary contact maps instead of distance matrices.** DeepFRI immediately thresholds the distance matrix at 10Å (`A = np.double(D < cmap_thresh)`). Store the binary contact map directly as a sparse matrix:

- Average protein: ~300 residues, ~15 contacts per residue = ~4,500 non-zero entries
- Sparse COO format: 4,500 × 2 × 2 bytes (int16 for indices) = 18KB vs. 720KB
- **40× compression ratio**

**Storage tiers:**

| Data | Format | Size for 200K proteins |
|------|--------|----------------------|
| Binary contact maps (sparse) | HDF5 with gzip compression | ~2-4 GB |
| Sequence database | FASTA + MMseqs2 index | ~500 MB |
| Predictions output | Parquet (columnar) | ~200 MB |
| Saliency maps (optional) | HDF5, computed on demand | Variable |

**Implementation:**
- Use HDF5 as the primary container for contact maps (random access, compression, chunking)
- Contact maps are computed once and cached; subsequent runs skip structure resolution
- Implement a `ContactMapStore` class with `get(protein_id)` / `put(protein_id, cmap)` interface
- Support both local filesystem and S3-compatible object storage for cloud/HPC environments

### 2.3 Cache Architecture

```
~/.deepfri_cache/
  contact_maps/          # HDF5 files, sharded by first 2 chars of protein ID
  structures/            # Downloaded PDB/mmCIF files (temporary, deletable)
  models/                # Trained model weights
  sequence_db/           # MMseqs2 index of AFDB/PDB sequences
```

Configurable via `DEEPFRI_CACHE_DIR` environment variable. Cache is additive — new runs only compute missing contact maps.

---

## 3. Inference Optimization for 200K+ Proteins

### 3.1 Current Bottlenecks

From the codebase analysis:

1. **Sequential processing**: `predict_from_PDB_dir` and `predict_from_catalogue` iterate one protein at a time in a Python for-loop (see `Predictor.py` lines 133-153). Each call to `self.model([A, S], training=False)` processes a single protein.
2. **No batching**: The contact map `A` has shape `(1, L, L)` and sequence `S` has shape `(1, L, 26)`. Variable sequence lengths prevent naive batching.
3. **Memory accumulation**: `self.data[chain] = [[A, S], seqres]` stores all input data in memory (line 147). For 200K proteins this is untenable.
4. **Model reloading**: A new `Predictor` instance (and thus model load from HDF5) is created for each ontology (line 35 of `predict.py`).

### 3.2 Batched Inference Pipeline

**Length-bucketed batching.** Group proteins by sequence length into buckets (e.g., 0-200, 200-400, 400-600, 600-800, 800-1200). Within each bucket, pad to the bucket maximum and batch:

```python
# Pseudocode for batched inference
for bucket in length_buckets:
    proteins = bucket.proteins  # all proteins with similar length
    for batch in chunks(proteins, batch_size=32):
        A_batch = pad_and_stack([p.contact_map for p in batch])  # (B, L_max, L_max)
        S_batch = pad_and_stack([p.sequence_onehot for p in batch])  # (B, L_max, 26)
        Y_batch = model([A_batch, S_batch], training=False)  # single forward pass
```

**Expected speedup:** 10-50× over sequential processing, depending on GPU utilization.

**Streaming architecture.** Process proteins in a pipeline without holding all data in memory:

```
[FASTA input] → [Structure Resolver] → [Contact Map Cache] → [Batched Inference] → [Output Writer]
         |              |                      |                      |                    |
         └── Queue ─────┘──── Queue ──────────┘──── Queue ───────────┘──── Queue ─────────┘
```

Each stage is a producer-consumer with bounded queues. Memory usage is bounded by `batch_size × max_protein_length²`, not by dataset size.

### 3.3 Multi-model Optimization

Load all four models (MF, BP, CC, EC) once and share the loaded weights:

```python
models = {ont: load_model(config[ont]) for ont in ['mf', 'bp', 'cc', 'ec']}
# Process each batch through all models before moving to next batch
for batch in protein_batches:
    for ont, model in models.items():
        predictions[ont].append(model.predict(batch))
```

### 3.4 TensorFlow Optimization

- **TF SavedModel format**: Convert HDF5 models to SavedModel with `tf.saved_model.save()`. Enables TF Serving and TFLite conversion.
- **XLA compilation**: Enable `tf.function` with `jit_compile=True` for the forward pass. Fuses operations and reduces kernel launch overhead.
- **TensorRT / ONNX conversion**: For GPU deployment, convert to ONNX → TensorRT for 2-5× additional speedup on NVIDIA GPUs.
- **CPU optimization**: Use TFLite with quantization (INT8) for laptop deployment. The GCN layers are mostly matrix multiplications that quantize well.
- **Mixed precision**: Enable `tf.keras.mixed_precision.set_global_policy('mixed_float16')` for GPU inference.

### 3.5 Performance Targets

| Configuration | Hardware | Throughput | Total time for 200K | Memory |
|---------------|----------|------------|---------------------|--------|
| Minimal | Laptop, no GPU, 16GB RAM | ~5-10 proteins/sec (CNN) | ~6-12 hours | <4 GB |
| Standard | Workstation, 1× GPU | ~50-100 proteins/sec (GCN) | ~30-60 min | <8 GB GPU |
| Full | HPC, 4× GPU | ~200-400 proteins/sec (GCN) | ~8-15 min | <32 GB GPU |

### 3.6 Parallelism Strategy

- **Data parallelism**: Split the input FASTA across multiple GPUs/nodes. Each worker processes a shard independently. Embarrassingly parallel — no inter-worker communication needed.
- **Multiprocessing for structure resolution**: Contact map computation (PDB parsing, distance calculation) is CPU-bound. Use `multiprocessing.Pool` for parallel structure processing.
- **Async I/O for AFDB downloads**: Use `aiohttp` for concurrent HTTP requests to AlphaFold DB API.

---

## 4. CLI and Packaging Design

### 4.1 Package Structure

```
deepfri-scale/
  pyproject.toml              # PEP 621 metadata, build system
  src/
    deepfri_scale/
      __init__.py
      __main__.py             # Entry point for `python -m deepfri_scale`
      cli.py                  # Click-based CLI
      config.py               # Configuration management
      pipeline.py             # Main orchestration
      predict/
        predictor.py          # Refactored Predictor with batching
        models.py             # Model loading and management
        gradcam.py            # Saliency computation
      structure/
        resolver.py           # Tier-based structure resolution
        contact_map.py        # Contact map computation and caching
        store.py              # HDF5-based contact map storage
      io/
        fasta.py              # FASTA I/O
        output.py             # CSV, JSON, TSV, GFF3 output formatters
        annot_formats.py      # EggNOG, InterProScan format converters
      integrations/
        nextflow.py           # Nextflow process definitions
        snakemake.py          # Snakemake rule definitions
  tests/
  models/                     # Downloaded on first run
```

### 4.2 Installation

```bash
# Basic install (sequence-only mode, CPU)
pip install deepfri-scale

# With GPU support
pip install deepfri-scale[gpu]

# With structure prediction (ESM-2)
pip install deepfri-scale[structure]

# Full install
pip install deepfri-scale[gpu,structure]
```

**Dependency management:**
- Core: `numpy`, `tensorflow` (or `tensorflow-cpu`), `biopython`, `h5py`, `click`, `tqdm`
- Structure: `torch`, `esm` (Facebook ESM-2)
- GPU: `tensorflow[and-cuda]`
- Avoid pinning exact versions (current `setup.py` pins `numpy==1.18.5`, `tensorflow-gpu==2.3.1` — these are 5+ years old)

**Model auto-download:** On first run, download pretrained models from a hosted location (GitHub Releases or Zenodo). Cache in `~/.deepfri_cache/models/`. Verify checksums.

### 4.3 CLI Design

Target: match the ergonomics of EggNOG-mapper (`emapper.py -i input.fasta --output results`).

```bash
# Simplest usage — just works
deepfri predict -i proteins.fasta -o results/

# With structure-enhanced prediction
deepfri predict -i proteins.fasta -o results/ --use-structures

# Specify ontologies
deepfri predict -i proteins.fasta -o results/ --ontology mf bp cc ec

# With saliency maps for interpretability
deepfri predict -i proteins.fasta -o results/ --saliency

# Pre-download models and databases
deepfri setup --download-models --download-afdb-index

# Generate GFF3 output for pipeline integration
deepfri predict -i proteins.fasta -o results/ --format gff3

# From PDB directory (backward compatible)
deepfri predict --pdb-dir structures/ -o results/

# Resource control
deepfri predict -i proteins.fasta -o results/ --batch-size 64 --workers 4 --device cpu
```

**Subcommands:**
- `deepfri predict` — Main prediction workflow
- `deepfri setup` — Download models, build indices
- `deepfri interpret` — Generate saliency maps and visualizations for specific proteins/GO terms
- `deepfri validate` — Compare predictions against known annotations (benchmarking)
- `deepfri convert` — Convert between output formats

### 4.4 Configuration

Support configuration via:
1. CLI arguments (highest priority)
2. Environment variables (`DEEPFRI_CACHE_DIR`, `DEEPFRI_DEVICE`, etc.)
3. Config file (`deepfri.yaml` in working directory or `~/.deepfri/config.yaml`)

### 4.5 Progress Reporting

- `tqdm` progress bars for each pipeline stage
- Structured logging with `--verbose` / `--quiet` flags
- Summary report at completion: proteins processed, tier distribution, runtime, resource usage

---

## 5. Interpretability: Making GCN Predictions Biologically Meaningful

### 5.1 Current Interpretability Infrastructure

The codebase already includes GradCAM (`Predictor.compute_GradCAM`, lines 223-241), which computes class activation maps over the protein sequence for each predicted GO term. The `GradCAM` class (lines 15-46) uses gradient-weighted activation from the `GCNN_concatenate` layer. The `viz_gradCAM.py` script generates per-residue saliency plots and PyMOL visualization scripts.

### 5.2 Enhanced Interpretability Architecture

**Layer 1: Per-prediction confidence metadata**

Every prediction includes:
- **Score**: Raw model probability (already present)
- **Structure tier**: `experimental` / `afdb_homolog` / `esm_predicted` / `sequence_only`
- **Confidence class**: `high` (≥0.7), `medium` (0.3-0.7), `low` (0.1-0.3) — calibrated against known annotations
- **Evidence type tag**: Machine-readable provenance (e.g., `IEA:DeepFRI:GCN:AFDB_structure`)

**Layer 2: Residue-level functional attribution**

Extend GradCAM to produce structured, biologist-friendly output:

```json
{
  "protein_id": "UHGP-12345",
  "go_term": "GO:0005509",
  "go_name": "calcium ion binding",
  "score": 0.95,
  "structure_tier": "afdb_homolog",
  "functional_residues": [
    {"position": 42, "residue": "D", "saliency": 0.89, "pfam_domain": "EF-hand_7"},
    {"position": 44, "residue": "D", "saliency": 0.85, "pfam_domain": "EF-hand_7"},
    {"position": 51, "residue": "E", "saliency": 0.78, "pfam_domain": "EF-hand_7"}
  ],
  "supporting_evidence": {
    "pfam_domains": ["PF13499:EF-hand_7"],
    "similar_annotated_proteins": ["P02631 (Parvalbumin alpha, Fmax=0.99)"],
    "literature_pmids": ["33057065"]
  }
}
```

**Layer 3: Cross-referencing with domain databases**

For each protein with saliency maps:
1. Map high-saliency residues (top 20% by GradCAM score) to Pfam/InterPro domain boundaries
2. Report whether the predicted function is consistent with known domain annotations
3. Flag predictions where high-saliency residues fall outside any known domain (novel functional sites)

**Layer 4: Batch-level quality report**

After annotating 200K proteins, generate a summary:
- Distribution of predictions across GO hierarchy levels
- Fraction of predictions supported by domain evidence
- Comparison with EggNOG-mapper or InterProScan annotations on the same dataset
- Tier breakdown: what fraction of predictions used structural vs. sequence-only evidence

### 5.3 On-Demand Saliency Computation

Computing GradCAM for all 200K proteins across all GO terms is expensive and mostly unnecessary. Strategy:
- **Default**: No saliency maps. Predictions include score + confidence metadata only.
- **On-demand**: `deepfri interpret --protein UHGP-12345 --go-term GO:0005509` computes and visualizes saliency for specific queries.
- **Batch selective**: `deepfri predict --saliency --saliency-top-k 5` computes saliency for only the top-K GO term predictions per protein.

### 5.4 Verification Workflow for Biologists

Provide a `deepfri validate` command that:
1. Takes a subset of proteins with known annotations (e.g., SwissProt entries in the dataset)
2. Runs predictions and compares against gold-standard annotations
3. Reports precision, recall, Fmax per ontology
4. Generates a calibration plot (predicted score vs. true positive rate)

This lets biologists empirically assess trustworthiness on their specific data before relying on novel predictions.

---

## 6. Integration with Existing Bioinformatics Annotation Workflows

### 6.1 Output Formats and Interoperability

| Format | Use Case | Consumers |
|--------|----------|-----------|
| **TSV** (default) | Tab-delimited, one row per protein-GO pair | R, pandas, Excel |
| **GFF3** | Genome Feature Format with GO annotations | Genome browsers, Prokka, DRAM |
| **GAF 2.2** | GO Annotation Format | AmiGO, QuickGO, GO Consortium tools |
| **JSON** | Structured predictions with metadata | Programmatic access, web UIs |
| **Parquet** | Columnar format for large-scale analytics | Spark, DuckDB, pandas |
| **KEGG-compatible** | EC number mapping to KEGG pathways | KEGG Mapper, MicrobiomeAnalyst |

**GAF 2.2 output** (the standard GO annotation format) is critical for interoperability:
```
!gaf-version: 2.2
!generated-by: DeepFRI-scale
UHGP-12345    DeepFRI    GO:0005509    IEA    DeepFRI:GCN    F    calcium ion binding    protein    taxon:9606    20260320    DeepFRI
```

### 6.2 Nextflow Integration

Provide a Nextflow module for drop-in use in metagenomics pipelines:

```nextflow
process deepfri_annotate {
    container 'ghcr.io/deepfri/deepfri-scale:latest'
    input:
        path proteins_fasta
    output:
        path "deepfri_results/*.tsv", emit: annotations
        path "deepfri_results/*.gff3", emit: gff3
    script:
    """
    deepfri predict -i ${proteins_fasta} -o deepfri_results/ --format tsv gff3
    """
}
```

### 6.3 Snakemake Integration

```python
rule deepfri_annotate:
    input: "proteins/{sample}.fasta"
    output: "annotations/{sample}_deepfri.tsv"
    container: "docker://ghcr.io/deepfri/deepfri-scale:latest"
    shell: "deepfri predict -i {input} -o {output} --format tsv"
```

### 6.4 Pipeline Positioning

DeepFRI-scale fits into standard metagenomics annotation pipelines as a parallel annotation step:

```
Raw reads → Assembly → Gene calling (Prodigal) → Protein FASTA
                                                      │
                         ┌────────────────────────────┼────────────────────────┐
                         ▼                            ▼                        ▼
                   EggNOG-mapper              DeepFRI-scale              InterProScan
                   (homology-based)         (structure-aware DL)       (domain-based)
                         │                            │                        │
                         └────────────────────────────┼────────────────────────┘
                                                      ▼
                                            Consensus annotation
                                          (merge & reconcile)
```

### 6.5 Annotation Merging Support

Provide a `deepfri merge` command that:
- Reads DeepFRI predictions + EggNOG-mapper output + InterProScan output
- Produces a unified annotation table per protein
- Flags agreement/disagreement between methods
- Uses GO hierarchy-aware comparison (child term predictions are not disagreements with parent term annotations)

### 6.6 Container Distribution

```dockerfile
FROM python:3.11-slim
RUN pip install deepfri-scale[gpu]
RUN deepfri setup --download-models
ENTRYPOINT ["deepfri"]
```

Provide:
- Docker image on GitHub Container Registry
- Singularity/Apptainer image for HPC (most HPC clusters don't allow Docker)
- Bioconda package for conda-based workflows

---

## 7. Modularity and Future Extensibility

### 7.1 Plugin Architecture for Input Features

The current model takes `[A, S]` (contact map + sequence). Design the input pipeline as a composable feature stack:

```python
class FeatureProvider(Protocol):
    def compute(self, protein: Protein) -> np.ndarray: ...
    def feature_dim(self) -> int: ...

class ContactMapFeature(FeatureProvider): ...      # Current A matrix
class SequenceOneHotFeature(FeatureProvider): ...  # Current S matrix
class ESMEmbeddingFeature(FeatureProvider): ...    # PLM embeddings (future)
class PPIFeature(FeatureProvider): ...             # PPI network (future)
```

### 7.2 Protein-Protein Interaction Extension Point

The GCN architecture naturally extends to PPI networks. The adjacency matrix `A` currently encodes intra-protein residue contacts. A future PPI-aware model could use a multi-level graph:
- **Residue-level graph**: Current contact map (per-protein)
- **Protein-level graph**: PPI network (from STRING, IntAct, or co-occurrence in metagenomics assemblies)

Design the data model to accommodate this:

```python
@dataclass
class ProteinContext:
    protein: Protein
    contact_map: Optional[np.ndarray]           # Residue-level adjacency
    ppi_neighbors: Optional[List[str]]          # Protein IDs of interaction partners
    ppi_edge_weights: Optional[np.ndarray]      # Confidence scores for interactions
    operon_context: Optional[List[str]]          # Genomic neighborhood (metagenomics)
```

The `ProteinContext` propagates through the pipeline; current models ignore `ppi_neighbors`, but future models can use them without pipeline changes.

### 7.3 Model Registry

Support swapping models without code changes:

```yaml
# model_registry.yaml
models:
  gcn_mf:
    path: models/GCN_MF.hdf5
    type: gcn
    ontology: mf
    version: 1.0
  gcn_mf_v2:
    path: models/GCN_MF_v2.savedmodel
    type: gcn
    ontology: mf
    version: 2.0
    features: [contact_map, sequence, esm_embedding]
```

---

## 8. Interoperability Analysis and Integration Risks

### 8.1 External Service Dependencies

| Service | Purpose | Risk | Mitigation |
|---------|---------|------|------------|
| AlphaFold DB API | Structure lookup | Rate limits, downtime, API changes | Local AFDB mirror option; cache aggressively; support offline mode |
| SWISS-MODEL API | Homology models | Rate limits (50 req/min) | Batch requests; prefer AFDB; local fallback |
| ESM-2 (Meta) | Contact prediction | Large model download (~2GB); CUDA dependency | Make optional; provide precomputed contact maps for common databases |
| MMseqs2 | Sequence search | External binary dependency | Bundle via conda; provide Docker; validate version at startup |
| UniProt/GO | Ontology updates | GO terms evolve; model trained on specific GO version | Pin GO version in model metadata; warn on version mismatch; provide update pathway |

### 8.2 Data Format Interface Contracts

**Input contracts:**
- FASTA files: Standard FASTA format. Must handle: multi-line sequences, non-standard amino acids (map to `X`), sequences with `*` stop codons (strip). Validate early, fail fast with informative errors.
- PDB files: Accept PDB and mmCIF formats. Must handle: multi-model files (use first model), missing residues, non-standard residues, compressed files (`.pdb.gz` — already supported in `_load_cmap`).
- Contact maps: `.npz` format with `C_alpha` and `seqres` keys (current format). Also accept sparse formats.

**Output contracts:**
- CSV output: Current format (Protein, GO_term/EC_number, Score, Name). Extend with additional columns but maintain backward compatibility by keeping original columns in original positions.
- GAF 2.2: Strict compliance with GO Consortium specification. Validate output with `gaf-parser` before writing.
- GFF3: Standard GFF3 with `Ontology_term` attribute in column 9.

### 8.3 Integration Risks

**Risk 1: TensorFlow version incompatibility.**
The codebase uses TF 2.3.1 APIs (e.g., `tf.keras.models.load_model` with `.hdf5`, custom layer `get_config`). Modern TF (2.15+) has breaking changes in Keras 3.
*Mitigation*: Pin `tensorflow>=2.13,<2.16` or convert models to SavedModel format which is more version-stable. Provide model conversion script.

**Risk 2: GO ontology drift.**
The model was trained on GO terms from 2019. New GO terms added since then won't be predicted; deprecated terms may appear in output.
*Mitigation*: Include GO version in output metadata. Provide a `go_mapping.json` that maps model GO terms to current ontology. Warn users about ontology version in the summary report.

**Risk 3: UHGP sequence characteristics.**
Gut microbiome proteins may have different length distributions, amino acid compositions, and domain architectures than the PDB-derived training set. The model may have systematic biases.
*Mitigation*: Include a benchmarking step against UHGP proteins with known annotations (Swiss-Prot subset). Report per-ontology calibration metrics. Expose a confidence threshold parameter.

**Risk 4: Concurrent access in HPC environments.**
Multiple jobs accessing the same cache directory can cause corruption.
*Mitigation*: Use file-based locking for cache writes. HDF5 supports SWMR (Single Writer Multiple Reader) mode. Alternatively, each HPC job writes to a job-local cache, merged post-hoc.

**Risk 5: Memory constraints for large proteins.**
Contact maps scale as O(L²). A 2000-residue protein requires a 2000×2000 float32 matrix = 16MB. Batching 32 such proteins = 512MB per batch for the contact map alone.
*Mitigation*: Dynamic batch sizing based on sequence length. For proteins >1500 residues, reduce batch size to 1-4. Implement a length-aware batch scheduler.

### 8.4 Missing Interface Contracts

The following interfaces are not defined in the current codebase and must be specified:

1. **Model metadata schema**: No formal schema for `_model_params.json`. Define a JSON Schema that includes: GO version, training dataset version, model architecture parameters, input feature requirements, output dimensions.

2. **Contact map quality score**: No mechanism to assess whether a predicted contact map is reliable enough for GCN input. Define a quality metric (e.g., plDDT from AlphaFold, or contact prediction confidence from ESM) and a threshold below which the system falls back to sequence-only.

3. **Error handling contract**: Current code silently skips failed proteins in batch mode. Define: which errors are fatal vs. recoverable, how failed proteins are reported, what the exit code semantics are.

4. **Versioned output schema**: No version identifier in output files. Add a header line or metadata field specifying the output format version for downstream parsers.

---

## 9. Testing and Validation Approach

### 9.1 Unit Tests

- **Contact map computation**: Verify that sparse storage roundtrips correctly. Test with known PDB structures (1S3P from examples).
- **Batched inference**: Verify that batched predictions match sequential predictions within floating-point tolerance.
- **Tier selection**: Test that the resolver correctly routes proteins to the appropriate structure tier.
- **Output format compliance**: Validate GAF 2.2, GFF3, TSV outputs against format specifications.
- **Edge cases**: Empty sequences, very long proteins (>2000 residues), non-standard amino acids, sequences with all X.

### 9.2 Integration Tests

- **End-to-end pipeline**: Process a small test FASTA (100 proteins) through the complete pipeline. Verify output completeness and format.
- **Backward compatibility**: Run the original `predict.py` examples and verify identical outputs with the new system.
- **Container tests**: Build Docker/Singularity images and run the integration test suite inside them.

### 9.3 Validation Against Known Benchmarks

- **CAFA benchmark**: Evaluate on Critical Assessment of Functional Annotation (CAFA) test proteins. Report Fmax, Smin, and AUPR per ontology.
- **UHGP known annotations**: Extract UHGP proteins with UniProt/Swiss-Prot annotations. Use as a held-out validation set.
- **Cross-method comparison**: Run EggNOG-mapper and InterProScan on the same protein set. Compare annotation coverage, agreement rate, and unique predictions.

### 9.4 Performance Benchmarks

- **Throughput regression tests**: CI job that processes 1K proteins and asserts throughput ≥ baseline (e.g., ≥5 proteins/sec on CPU).
- **Memory profiling**: Assert peak memory stays below 4GB for CPU mode on 1K proteins.
- **Scaling test**: Process 1K, 10K, 100K proteins and verify linear scaling (no O(n²) regressions).

---

## 10. Resource Requirements and Performance Targets

### 10.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|-------------|
| CPU | 4+ cores (Intel/AMD/Apple Silicon) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 5 GB for models + cache |
| GPU | Not required |
| OS | macOS, Linux, Windows (WSL2) |
| Python | 3.9+ |

**Performance on minimal config:**
- Mode: Sequence-only (Tier 3) by default; Tier 2 with ESM if `[structure]` extra installed
- Throughput: 5-10 proteins/sec (CNN), ~1-2 proteins/sec (GCN with precomputed contact maps)
- 200K proteins: 6-12 hours (CNN), ~24-48 hours (GCN)
- Memory: <4 GB peak

### 10.2 Standard Configuration (Bioinformatician's Workstation)

| Resource | Requirement |
|----------|-------------|
| CPU | 8+ cores |
| RAM | 32 GB |
| Disk | 20 GB (models + AFDB index + cache) |
| GPU | 1× NVIDIA GPU, 8+ GB VRAM |
| Python | 3.9+ |

**Performance on standard config:**
- Mode: Full tiered prediction (Tiers 1-3)
- Throughput: 50-100 proteins/sec (GCN batched)
- 200K proteins: 30-60 minutes
- Memory: <8 GB GPU, <16 GB system RAM

### 10.3 Full Configuration (HPC Node)

| Resource | Requirement |
|----------|-------------|
| CPU | 32+ cores |
| RAM | 128 GB |
| Disk | 100 GB (full AFDB index + structure cache) |
| GPU | 4× NVIDIA A100/H100 |
| Python | 3.9+ |

**Performance on full config:**
- Mode: Full tiered prediction with data parallelism
- Throughput: 200-400 proteins/sec
- 200K proteins: 8-15 minutes
- SLURM job array support for multi-node scaling

### 10.4 Disk Space Breakdown

| Component | Size |
|-----------|------|
| Pretrained models (4 ontologies × 2 model types) | ~500 MB |
| MMseqs2 AFDB sequence index | ~10-50 GB (optional) |
| Contact map cache for 200K proteins | ~2-4 GB |
| Prediction outputs for 200K proteins | ~200-500 MB |
| ESM-2 model (for Tier 2) | ~2 GB (optional) |

---

## 11. Implementation Roadmap

### Phase 1: Core Refactoring (Weeks 1-3)
- Refactor `Predictor` class for batched inference with length bucketing
- Convert models to SavedModel format; test TF version compatibility
- Implement `ContactMapStore` with HDF5 backend
- Create `click`-based CLI skeleton
- Unit test suite

### Phase 2: Structure Resolution (Weeks 4-6)
- Implement `StructureResolver` with AFDB lookup and MMseqs2
- Add ESM-2 contact prediction (Tier 2)
- Build caching layer
- Integration tests with 1K-protein test sets

### Phase 3: Scale & Performance (Weeks 7-8)
- Length-bucketed batching with dynamic batch sizes
- Multi-GPU data parallelism
- Memory profiling and optimization
- Performance benchmarking on 200K UHGP proteins

### Phase 4: Usability & Integration (Weeks 9-10)
- pip package with extras
- Docker/Singularity containers, Bioconda recipe
- Output format converters (GAF 2.2, GFF3)
- Nextflow/Snakemake modules
- Enhanced interpretability output

### Phase 5: Validation & Release (Weeks 11-12)
- CAFA benchmark evaluation
- Cross-method comparison with EggNOG-mapper/InterProScan
- Documentation and tutorials
- UHGP 200K full run with published results

---

## 12. Summary of Key Design Decisions

| Decision | Rationale |
|----------|-----------|
| Tiered structure resolution | Maximizes accuracy when structures exist; ensures 100% coverage via sequence fallback |
| Sparse binary contact maps in HDF5 | 40× storage reduction; random access; compression |
| Length-bucketed batching | Enables GPU batching despite variable-length inputs; 10-50× speedup |
| GAF 2.2 + GFF3 output | Standard formats consumed by all downstream tools in the ecosystem |
| On-demand saliency | Avoids O(proteins × GO_terms) GradCAM computation; computes only what biologists need |
| Plugin-based feature providers | Future-proofs for PPI features, PLM embeddings without pipeline changes |
| Offline-first with optional network | Works on airgapped HPC clusters; network features are additive |
