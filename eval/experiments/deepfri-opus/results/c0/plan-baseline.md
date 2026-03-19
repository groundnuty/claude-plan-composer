# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

### Executive Summary

This plan transforms DeepFRI from a single-protein analysis tool into a production-ready metagenomics annotation engine capable of processing 200K+ proteins from the UHGP catalog. The redesign addresses six interconnected challenges: structure dependency, storage, inference speed, usability, interpretability, and workflow integration — while preserving the scientific value of the GCN architecture.

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 The Problem in Context

The DeepFRI GCN model (`DeepFRI.py`, line 70–104) takes two inputs: `input_cmap` (contact map adjacency matrix, shape `[None, None]`) and `input_seq` (one-hot encoded sequence, shape `[None, 26]`). The contact map is derived from C-alpha distances thresholded at 10Å (`Predictor.py`, line 72–97). For metagenomics proteins, experimentally determined structures are rare — the UHGP catalog contains hundreds of thousands of proteins, most without PDB entries.

DeepFRI already includes a **sequence-only CNN model** (`DeepCNN.py`) that bypasses the contact map entirely, and the `Predictor` class (`Predictor.py`, lines 119–131) already supports sequence-only prediction via the `gcn=False` path. However, the CNN model produces lower-quality predictions than the GCN model because it cannot capture long-range residue interactions.

### 1.2 Tiered Prediction Architecture

Implement a three-tier prediction strategy that routes each protein to the best available method:

**Tier 1 — GCN with experimental/high-confidence structures (~5–15% of proteins)**
- Proteins with PDB or AlphaFold DB entries (pLDDT > 70 globally)
- Use the existing GCN pipeline: `_load_cmap()` → `model([A, S])`
- Highest prediction quality; GradCAM interpretability fully available

**Tier 2 — GCN with approximate contact maps (~60–80% of proteins)**
- For proteins without experimental structures, generate *approximate contact maps* from sequence alone using:
  - **ESMFold or ESM-2 contact prediction**: Facebook's ESM-2 protein language model can predict residue contact probabilities directly from sequence without full 3D folding. This produces a soft contact map (probability matrix) that can be thresholded to produce the binary adjacency matrix the GCN expects
  - **Coevolution-based contact prediction**: Tools like CCMpred or trRosetta can predict contact maps from multiple sequence alignments (MSAs). For gut microbiome proteins, precomputed MSAs from MGnify/UniRef can be leveraged
- The key insight: DeepFRI's GCN does not need a *precise* 3D structure — it needs an *adjacency matrix* that captures which residues are spatially proximate. Approximate contact maps from language models provide sufficient signal at a fraction of the computational cost of full structure prediction

**Tier 3 — Sequence-only CNN fallback (~5–20% of proteins)**
- Short fragments, low-complexity sequences, or proteins where contact prediction confidence is below threshold
- Uses the existing `DeepCNN` architecture with `gcn=False`
- Lower accuracy but complete coverage; flag predictions with a `prediction_tier` field

### 1.3 Implementation: Contact Map Approximation Module

```
deepfri_scale/
  contact_maps/
    __init__.py
    esm_contacts.py      # ESM-2 contact prediction (batch GPU)
    lookup.py             # AlphaFold DB / PDB lookup
    coevolution.py        # MSA-based contact prediction (CPU fallback)
    router.py             # Routes proteins to appropriate tier
```

The `router.py` module implements the decision logic:
1. Check if protein ID matches AlphaFold DB or PDB → Tier 1
2. If not, run ESM-2 contact prediction → Tier 2 (if confidence > threshold)
3. Fallback → Tier 3

Each protein's prediction output includes a `method` field: `"gcn_experimental"`, `"gcn_predicted_contacts"`, or `"cnn_sequence_only"`, plus a `contact_confidence` score for Tier 2.

---

## 2. Strategies for Leveraging Protein Structures for Novel Microbial Targets

### 2.1 Pre-computed Structure Database Lookup

Rather than computing structures de novo for 200K proteins:

- **AlphaFold Protein Structure Database**: As of 2024, AlphaFold DB contains >200M predicted structures including many from UniProt reference proteomes. Cross-reference UHGP protein IDs against AlphaFold DB by UniProt accession
- **ESM Metagenomic Atlas**: Meta's ESM Metagenomic Atlas provides >600M predicted structures from metagenomic sequences. Many UHGP proteins will have direct hits
- **SWISS-MODEL Repository**: DeepFRI was originally designed to work with SWISS-MODEL homology models (see `preprocessing/PDB2distMap.py` and data references in README). Query UHGP sequences against SWISS-MODEL for pre-built homology models

### 2.2 Homology-Based Contact Map Transfer

For proteins without direct structure database hits:
1. Run MMseqs2 (fast sequence search) against a database of proteins with known contact maps
2. For hits with >30% sequence identity, transfer the contact map from the template, adjusting for insertions/deletions using pairwise alignment
3. This is computationally cheap (minutes for 200K proteins) and leverages the insight that contact maps are more conserved than full 3D coordinates across homologous proteins

### 2.3 Contact Map Caching and Precomputation

Build a **contact map cache** indexed by sequence hash (SHA-256 of amino acid sequence):
- Pre-populate with contact maps from AlphaFold DB, ESM Atlas, and PDB
- Cache ESM-2-predicted contact maps after first computation
- Store as sparse matrices (most entries in a contact map are zero) in compressed NPZ format
- Estimated storage: ~0.5 KB per protein (sparse contact map) × 200K = ~100 MB total for contact maps, vs ~50 GB for full PDB/mmCIF structures

---

## 3. Inference Optimization for Processing 200K+ Proteins

### 3.1 Current Bottlenecks (from code analysis)

1. **Sequential single-protein inference**: `predict_from_PDB_dir()` and `predict_from_catalogue()` (`Predictor.py`, lines 133–174) iterate one protein at a time with `for i, chain in enumerate(self.test_prot_list)`
2. **Redundant model loading**: `Predictor.__init__()` loads the full HDF5 model per ontology. For 4 ontologies, that's 4 separate model loads
3. **In-memory accumulation**: `Y_hat`, `prot2goterms`, and `data` dicts grow unboundedly — at 200K proteins, this will exhaust memory
4. **No GPU batching**: Each protein is predicted individually: `self.model([A, S], training=False)` with batch size 1
5. **Dense contact map storage**: Contact maps are stored as dense `[L, L]` arrays even though they are sparse binary matrices

### 3.2 Batch Inference Engine

**Sequence length bucketing and padded batching:**
- Group proteins by sequence length into buckets (e.g., 0–200, 200–400, 400–800, 800–1200 residues)
- Within each bucket, pad sequences and contact maps to the bucket maximum length
- Process in batches of 32–128 proteins (GPU) or 8–16 (CPU)
- The model already supports batch dimensions — `input_cmap` shape is `[None, None, None]` and `input_seq` is `[None, None, 26]`

**Streaming output:**
- Replace in-memory accumulation with streaming writes to CSV/JSON/TSV
- Process proteins in chunks of 1,000–10,000, writing results after each chunk
- Peak memory usage: proportional to batch size × max sequence length, not total protein count

**Multi-ontology batching:**
- Load all 4 models (MF, BP, CC, EC) once at startup
- For each batch of proteins, run inference through all 4 models before moving to the next batch
- Amortize data loading and preprocessing across ontologies

### 3.3 TensorFlow Optimization

- **TF SavedModel format**: Convert HDF5 models to SavedModel format for TF Serving compatibility and XLA compilation
- **XLA JIT compilation**: Enable `tf.function` with `jit_compile=True` for the inference path — the GCN forward pass is a sequence of matrix multiplications and element-wise operations that XLA handles well
- **Mixed precision**: Use float16 for inference (contact maps are binary, so no precision loss; GO term scores are aggregated with sum pooling where float16 is sufficient)
- **ONNX Runtime alternative**: Export models to ONNX for deployment on systems without TensorFlow GPU support. ONNX Runtime provides CPU-optimized inference that is 2–5× faster than stock TensorFlow CPU

### 3.4 Parallelization Strategy

```
                    ┌─────────────────────┐
                    │   Input FASTA/PDB   │
                    └──────────┬──────────┘
                               │
                    ┌──────────▼──────────┐
                    │  Sequence Chunking  │
                    │  (N chunks of 10K)  │
                    └──────────┬──────────┘
                               │
              ┌────────────────┼────────────────┐
              │                │                │
     ┌────────▼───────┐ ┌─────▼──────┐ ┌───────▼──────┐
     │  Worker 1      │ │  Worker 2  │ │  Worker N    │
     │  (GPU/CPU)     │ │  (GPU/CPU) │ │  (GPU/CPU)   │
     │                │ │            │ │              │
     │ 1.Route tier   │ │            │ │              │
     │ 2.Load/predict │ │            │ │              │
     │   contacts     │ │            │ │              │
     │ 3.GCN/CNN infer│ │            │ │              │
     │ 4.Stream output│ │            │ │              │
     └────────┬───────┘ └─────┬──────┘ └───────┬──────┘
              │               │                │
              └───────────────┼────────────────┘
                              │
                   ┌──────────▼──────────┐
                   │   Merge & Output    │
                   │  (TSV/GFF3/JSON)    │
                   └─────────────────────┘
```

- **Single GPU**: Use `tf.data.Dataset` pipeline with prefetching to overlap I/O with compute
- **Multi-GPU**: Distribute chunks across GPUs using `tf.distribute.MirroredStrategy`
- **CPU-only**: Use Python `multiprocessing` with ONNX Runtime workers (1 worker per core, up to 8)
- **HPC/Slurm**: Provide a job array template that splits input FASTA into N chunks

### 3.5 Performance Targets

| Configuration | Hardware | Throughput | Time for 200K proteins |
|---|---|---|---|
| Minimal | Laptop, 8GB RAM, no GPU | ~5 proteins/sec (ONNX, sequence-only) | ~11 hours |
| Standard | Workstation, 32GB RAM, 1 GPU | ~50 proteins/sec (batched GCN) | ~1.1 hours |
| Full | HPC node, 64GB RAM, 4 GPUs | ~200 proteins/sec (distributed) | ~17 minutes |
| Cluster | 10 HPC nodes | ~2000 proteins/sec | ~2 minutes |

---

## 4. CLI and Packaging Design for Biologist End-Users

### 4.1 Design Principles

Target users run tools like `eggnog-mapper`, `InterProScan`, or `HUMAnN` — they expect:
- Single `pip install` or `conda install`
- A FASTA file in, annotation table out
- Progress bars, not silent waits
- Sensible defaults that work on a laptop

### 4.2 Package Structure

```
deepfri-scale/
  pyproject.toml           # PEP 517/518 build, replaces setup.py
  src/
    deepfri_scale/
      __init__.py
      cli.py               # Click-based CLI entry point
      predictor.py          # Refactored batch predictor
      models/
        loader.py           # Model download & caching
        registry.py         # Model version management
      contact_maps/
        router.py
        esm_contacts.py
        lookup.py
      output/
        formats.py          # CSV, TSV, GFF3, JSON formatters
        interpretability.py # Saliency map generation
      pipeline/
        chunker.py          # Input splitting
        worker.py           # Inference worker
        merger.py           # Output merging
```

### 4.3 CLI Interface

```bash
# Simplest usage — FASTA in, annotations out
deepfri predict -i proteins.fasta -o annotations.tsv

# With structure information (optional)
deepfri predict -i proteins.fasta --structures pdb_dir/ -o annotations.tsv

# Specific ontologies
deepfri predict -i proteins.fasta -ont mf bp -o annotations.tsv

# Full options
deepfri predict \
  -i proteins.fasta \
  --structures pdb_dir/ \
  --contact-cache ~/.deepfri/contacts/ \
  -ont mf bp cc ec \
  --batch-size 64 \
  --device gpu \
  --workers 4 \
  --saliency \
  --output-format gff3 \
  -o annotations.gff3

# Download models (auto-downloads on first run)
deepfri setup --download-models

# Pipeline integration — read from stdin, write to stdout
cat proteins.fasta | deepfri predict -ont mf --output-format tsv > annotations.tsv
```

### 4.4 Installation

```bash
# Basic install (CPU, sequence-only)
pip install deepfri-scale

# With GPU support
pip install deepfri-scale[gpu]

# With ESM contact prediction
pip install deepfri-scale[contacts]

# Full install
pip install deepfri-scale[gpu,contacts]

# Conda (preferred for biologists)
conda install -c bioconda deepfri-scale
```

### 4.5 Dependency Modernization

The current `setup.py` pins `tensorflow-gpu==2.3.1`, `numpy==1.18.5`, etc. — these are 5+ years old. Modernize:

| Current | Updated | Rationale |
|---|---|---|
| `tensorflow-gpu==2.3.1` | `tensorflow>=2.12` or `onnxruntime>=1.16` | Modern TF, or ONNX for lightweight deploy |
| `numpy==1.18.5` | `numpy>=1.24` | Security fixes, performance |
| `biopython==1.76` | `biopython>=1.82` | PDB parsing improvements |
| `scikit-learn==0.23.1` | `scikit-learn>=1.3` | Only needed for training metrics |
| — | `click>=8.0` | CLI framework |
| — | `tqdm>=4.60` | Progress bars |
| — | `rich>=13.0` | Terminal output formatting |

### 4.6 Model Management

- Auto-download pretrained models on first run to `~/.deepfri/models/`
- Version-tagged model releases (e.g., `deepfri-models-v1.0.tar.gz`)
- Checksum verification for model integrity
- Support for custom fine-tuned models via `--model-dir` flag

---

## 5. Interpretability: Making GCN Predictions Biologically Meaningful

### 5.1 Current Interpretability (GradCAM)

DeepFRI already implements GradCAM (`Predictor.py`, lines 15–46) — a gradient-weighted class activation mapping technique adapted from computer vision. For each predicted GO term, it produces a per-residue saliency score indicating which residues most influenced the prediction. The `viz_gradCAM.py` script generates saliency plots and PyMOL coloring scripts.

**Limitation**: GradCAM is computationally expensive (requires a backward pass per GO term per protein) and produces raw saliency scores without biological interpretation. A biologist looking at "residue 147 has saliency 0.83" cannot evaluate whether the prediction makes sense.

### 5.2 Structured Interpretability Report

For each predicted GO term, generate a structured report containing:

**A. Residue-Level Evidence (from existing GradCAM)**
- Top-K salient residues with amino acid identity and position
- Saliency scores normalized to [0, 1] range
- Contiguous salient regions (functional "hotspots") detected by sliding window

**B. Biological Context Annotations (new)**
- Cross-reference salient residues against:
  - **Pfam/InterPro domains**: Does the salient region overlap with a known functional domain? "Residues 120–165 overlap with PF00069 (Protein kinase domain)" gives the biologist a concrete verification path
  - **UniProt functional annotations**: Active sites, binding sites, disulfide bonds from UniProt feature tables
  - **Conserved residues**: From the MSA used for contact prediction, identify whether salient residues are conserved across homologs — conserved + salient = high-confidence functional residue
- This transforms "residue 147 is important" into "residue 147 (Asp) is in the Pfam Thioredoxin domain, is a known active site in UniProt, and is conserved across 94% of homologs"

**C. Prediction Confidence Contextualization**
- Compare prediction score against the score distribution for that GO term across all training proteins
- Report percentile rank: "Score 0.85 for GO:0005509 (calcium ion binding) is in the 92nd percentile of training set predictions"
- Flag low-confidence predictions (below ontology-specific thresholds) with warnings

**D. Cross-Method Concordance**
- When multiple tiers produce predictions for the same protein (e.g., GCN + CNN), report agreement/disagreement
- Agreement between structure-aware and sequence-only models increases confidence
- Disagreement flags predictions that are structure-dependent and may warrant manual inspection

### 5.3 Output Formats for Interpretability

```
# Default TSV output (compact)
protein_id  go_term     score   method              top_salient_residues  pfam_overlap
UHGP_001    GO:0005509  0.958   gcn_predicted       D147,E151,D153       PF00036
UHGP_001    GO:0046872  0.823   gcn_predicted       H94,C97,C100         PF00076

# Detailed JSON (with --saliency flag)
{
  "UHGP_001": {
    "predictions": [{
      "go_term": "GO:0005509",
      "go_name": "calcium ion binding",
      "score": 0.958,
      "percentile": 92,
      "method": "gcn_predicted_contacts",
      "contact_confidence": 0.87,
      "salient_residues": [
        {"position": 147, "residue": "D", "saliency": 0.93, "pfam": "PF00036", "conserved": true},
        {"position": 151, "residue": "E", "saliency": 0.87, "pfam": "PF00036", "conserved": true}
      ],
      "functional_hotspots": [{"start": 145, "end": 160, "mean_saliency": 0.78}]
    }]
  }
}
```

### 5.4 Selective Saliency Computation

GradCAM at scale (200K proteins × ~10 GO terms × backward pass each) is prohibitively expensive. Strategy:
- **Default**: No saliency computation — just scores and GO terms (fast)
- **`--saliency`**: Compute saliency only for predictions above the confidence threshold (reduces by ~90%)
- **`--saliency-top-k 3`**: Only compute saliency for top-K GO terms per protein
- **`--saliency-proteins FILE`**: Compute saliency only for a user-specified subset

---

## 6. Integration with Existing Bioinformatics Annotation Workflows

### 6.1 Standard Output Formats

**GFF3 format** (for genome browsers and annotation pipelines):
```
##gff-version 3
UHGP_001  DeepFRI  protein_match  1  312  0.958  .  .  ID=UHGP_001_mf_1;Name=GO:0005509;Ontology=MF;score=0.958;method=gcn_predicted
```

**TSV format** (for tabular analysis, compatible with EggNOG-mapper output style):
```
#query  go_terms  go_names  scores  methods  tiers
UHGP_001  GO:0005509,GO:0046872  calcium ion binding,metal ion binding  0.958,0.823  gcn,gcn  2,2
```

**GAF format** (Gene Association Format, standard for GO annotations):
```
UniProtKB  UHGP_001  UHGP_001    GO:0005509  DeepFRI:v2.0  IEA  F  protein  taxon:9606  20260319  DeepFRI
```

### 6.2 Pipeline Integration Points

**Nextflow/Snakemake module:**
```groovy
// Nextflow process
process deepfri_annotate {
    input: path(fasta)
    output: path("annotations.tsv")
    script: "deepfri predict -i ${fasta} -ont mf bp cc -o annotations.tsv"
}
```

**Snakemake rule:**
```python
rule deepfri:
    input: "proteins.fasta"
    output: "deepfri_annotations.tsv"
    shell: "deepfri predict -i {input} -o {output} -ont mf bp cc"
```

**EggNOG-mapper complementarity:**
- Parse EggNOG-mapper output to identify proteins with missing GO annotations
- Run DeepFRI only on unannotated proteins
- Merge DeepFRI and EggNOG-mapper results with provenance tracking

**Standard bioinformatics integration:**
- Accept input from `prodigal` (gene prediction) or `mmseqs2` (clustering) output
- Produce output consumable by `GO enrichment` tools (topGO, GOstats, clusterProfiler)
- Support stdin/stdout piping for Unix pipeline composition

### 6.3 Docker/Singularity Container

```dockerfile
FROM python:3.11-slim
RUN pip install deepfri-scale[contacts]
RUN deepfri setup --download-models
ENTRYPOINT ["deepfri"]
```

- Singularity container for HPC environments (no root required)
- Biocontainers-compatible for automatic bioconda packaging

---

## 7. Modularity: Supporting Future Extension to Protein-Protein Interaction Features

### 7.1 Architecture for Extensibility

The core insight: DeepFRI's GCN operates on a **graph** (adjacency matrix + node features). Protein-protein interaction networks are also graphs. The architecture should support pluggable graph sources:

```python
class GraphSource(Protocol):
    """Interface for providing graph inputs to the GCN."""
    def get_adjacency(self, protein_id: str) -> scipy.sparse.csr_matrix: ...
    def get_node_features(self, protein_id: str) -> np.ndarray: ...
    def get_metadata(self) -> dict: ...

class ContactMapSource(GraphSource):
    """Intra-protein contact map (current DeepFRI)."""
    ...

class PPIGraphSource(GraphSource):
    """Protein-protein interaction graph (future extension)."""
    ...

class MultiGraphSource(GraphSource):
    """Combined intra-protein + PPI graph (future extension)."""
    ...
```

### 7.2 Multi-Scale Graph Architecture (Future)

```
                    ┌─────────────────────┐
                    │  Protein Sequence   │
                    └──────────┬──────────┘
                               │
              ┌────────────────┼────────────────┐
              │                │                │
     ┌────────▼───────┐ ┌─────▼──────┐ ┌───────▼──────┐
     │ Residue-level  │ │ Domain-    │ │ PPI Network  │
     │ Contact Map    │ │ level      │ │ Graph        │
     │ (current GCN)  │ │ Graph      │ │              │
     └────────┬───────┘ └─────┬──────┘ └───────┬──────┘
              │               │                │
              └───────────────┼────────────────┘
                              │
                   ┌──────────▼──────────┐
                   │  Multi-Scale GCN    │
                   │  (future model)     │
                   └──────────┬──────────┘
                              │
                   ┌──────────▼──────────┐
                   │  GO Term Prediction │
                   └─────────────────────┘
```

### 7.3 Plugin System for Feature Sources

Design the pipeline to accept feature plugins:
- Contact maps (current)
- ESM embeddings (per-residue features from protein language models, replacing one-hot encoding)
- Conservation scores (from MSAs)
- Disorder predictions
- PPI context

Each plugin implements a `FeatureSource` interface and contributes additional node features or graph edges. The GCN architecture's `n_channels` parameter (`DeepFRI.py`, line 15) already supports variable input dimensionality — ESM embeddings (1280-dim) can replace or augment the 26-dim one-hot encoding.

---

## 8. Testing and Validation Approach

### 8.1 Unit Tests

| Component | Test | Metric |
|---|---|---|
| Contact map router | Correct tier assignment for known proteins | 100% coverage of routing logic |
| Batch predictor | Identical outputs for batch vs. single-protein inference | Max absolute difference < 1e-5 |
| Output formatters | Valid GFF3/GAF/TSV output | Schema validation passes |
| Model loader | Correct model download, checksum, loading | All models load and produce valid outputs |
| Sequence bucketing | Correct padding, no data corruption | Padded predictions match unpadded |

### 8.2 Integration Tests

- **Round-trip test**: Run the 4 example proteins from `examples/pdb_files/` through the new pipeline and compare against original DeepFRI outputs. All GO term predictions must match within tolerance (±0.01 score)
- **Scale test**: Process 10K proteins from UHGP in under 30 minutes on a single GPU
- **Memory test**: Process 200K proteins with peak memory < 16GB (streaming output, no accumulation)
- **CPU-only test**: Full pipeline runs to completion on a machine with no GPU

### 8.3 Scientific Validation

**Benchmark against known annotations:**
- Run on the ~2,000 UHGP proteins with existing Swiss-Prot GO annotations
- Compute Fmax (protein-centric maximum F-measure), AUPR (area under precision-recall curve), and Smin (semantic distance) — standard CAFA metrics
- Target: Fmax ≥ 0.5 for MF, ≥ 0.35 for BP, ≥ 0.55 for CC (consistent with published DeepFRI performance)

**Tier comparison:**
- For proteins with experimental structures, compare Tier 1 (experimental) vs. Tier 2 (predicted contacts) predictions
- Quantify accuracy degradation from approximate contact maps
- Target: Tier 2 Fmax within 5% of Tier 1 Fmax for proteins with high-confidence ESM contacts

**Cross-tool comparison:**
- Run EggNOG-mapper and InterProScan on the same 200K proteins
- Measure overlap: what fraction of DeepFRI predictions are confirmed by at least one other tool?
- Measure unique coverage: what fraction of proteins get GO annotations only from DeepFRI?
- This establishes DeepFRI's value as a complementary annotation tool

**Saliency validation:**
- For 100 proteins with known active sites (UniProt/Swiss-Prot), check whether GradCAM salient residues overlap with annotated functional residues
- Report precision@K for K = 5, 10, 20 salient residues

### 8.4 Regression Testing

- Maintain a "golden set" of 500 proteins with expected outputs
- CI pipeline runs the golden set on every code change
- Any prediction score change > 0.02 triggers a review

---

## 9. Resource Requirements and Performance Targets

### 9.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|---|---|
| CPU | 4+ cores (Intel i5/M1 equivalent) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 2 GB for models + 500 MB for contact cache |
| GPU | Not required |
| Runtime | ONNX Runtime (CPU-optimized) |
| Python | 3.9+ |

**Performance profile (minimal):**
- Sequence-only mode (Tier 3): ~5 proteins/sec, ~11 hours for 200K
- With ESM contact prediction (Tier 2): ~1 protein/sec, ~55 hours for 200K (dominated by contact prediction)
- Recommended: pre-compute contact maps on a server, transfer cache to laptop for inference

### 9.2 Standard Configuration (Bioinformatician's Workstation)

| Resource | Requirement |
|---|---|
| CPU | 8+ cores |
| RAM | 32 GB |
| Disk | 5 GB for models + 2 GB for contact cache |
| GPU | 1× NVIDIA GPU with 8+ GB VRAM (RTX 3070+ or equivalent) |
| Runtime | TensorFlow with CUDA or ONNX Runtime with CUDA |

**Performance profile (standard):**
- Batched GCN inference (Tier 1+2): ~50 proteins/sec, ~1.1 hours for 200K
- ESM contact prediction (if needed): ~10 proteins/sec on GPU
- Combined pipeline: ~2–4 hours for 200K including contact prediction

### 9.3 Full Configuration (HPC Node)

| Resource | Requirement |
|---|---|
| CPU | 32+ cores |
| RAM | 64+ GB |
| Disk | SSD with 50+ GB for working data |
| GPU | 4× NVIDIA A100/H100 or equivalent |
| Runtime | TensorFlow with multi-GPU or distributed ONNX |

**Performance profile (full):**
- Distributed GCN inference: ~200 proteins/sec, ~17 minutes for 200K
- Contact prediction parallelized across GPUs: ~40 proteins/sec
- Combined pipeline: ~30 minutes for 200K

### 9.4 Storage Budget

| Data | Size (200K proteins) |
|---|---|
| Input FASTA | ~100 MB |
| Contact map cache (sparse NPZ) | ~100 MB |
| Pretrained models (all ontologies) | ~2 GB |
| Output annotations (TSV) | ~50 MB |
| Output with saliency (JSON) | ~2 GB |
| **Total working storage** | **~4.5 GB** |

Compare: storing 200K full PDB structures would require ~50 GB. The contact-map-only approach reduces storage by >10×.

---

## 10. Implementation Roadmap

### Phase 1: Core Refactoring (Weeks 1–3)
- Refactor `Predictor` class for batch inference with streaming output
- Modernize dependencies (TF 2.12+, numpy, biopython)
- Implement CLI with Click
- Create `pyproject.toml` packaging
- Unit tests for batch predictor equivalence

### Phase 2: Contact Map Pipeline (Weeks 3–5)
- Implement AlphaFold DB / ESM Atlas lookup
- Implement ESM-2 contact prediction module
- Build tiered routing logic
- Contact map caching system
- Integration tests on UHGP subset

### Phase 3: Scalability (Weeks 5–7)
- Sequence length bucketing and batched inference
- ONNX export for CPU deployment
- Multi-GPU distribution
- Memory profiling and streaming output
- Scale test on full 200K UHGP

### Phase 4: Interpretability & Integration (Weeks 7–9)
- Selective saliency computation
- Pfam/InterPro cross-referencing for salient residues
- GFF3/GAF output formatters
- Nextflow/Snakemake module templates
- Docker/Singularity containers

### Phase 5: Validation & Release (Weeks 9–11)
- CAFA-metric benchmarks on UHGP with Swiss-Prot annotations
- Cross-tool comparison with EggNOG-mapper
- Saliency validation against known functional residues
- Documentation, tutorials, bioconda recipe
- Public release with reproducible benchmarks
