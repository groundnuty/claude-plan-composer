# Plan

## DeepFRI Scalability Plan: Metagenomics-Scale Protein Function Prediction

### Executive Summary

This plan transforms DeepFRI from a single-protein research tool into a production-grade metagenomics annotation system capable of processing 200K+ proteins from the UHGP catalog. The architecture addresses six core challenges: structure dependency at scale, storage efficiency, inference throughput, end-user usability, prediction interpretability, and workflow integration. The plan is organized in four implementation phases with clear dependencies and milestones.

---

## 1. Architecture for Proteins Without Known 3D Structures

### 1.1 The Problem

DeepFRI's GCN path (`params['gcn']`) requires a protein contact map (adjacency matrix A) derived from 3D structure. At UHGP scale, >40% of proteins lack functional annotations and the vast majority lack experimentally determined structures. Running AlphaFold2/ESMFold on 200K proteins is computationally prohibitive for most users.

### 1.2 Dual-Path Architecture: Structure-Aware + Sequence-Only

DeepFRI already implements two paths in `predict.py`:

```python
if args.seq is not None or args.fasta_fn is not None:
    params = params['cnn']  # Sequence-only CNN path
elif args.cmap is not None or args.pdb_fn is not None or ...:
    params = params['gcn']  # Structure-aware GCN path
```

**Strategy: Tiered prediction with automatic routing.**

The system automatically assigns each protein to the best available prediction tier:

| Tier | Input Available | Model Used | Expected Quality |
|------|----------------|------------|-----------------|
| 1 | Experimental PDB structure | GCN (MultiGraphConv) | Highest |
| 2 | AlphaFold DB predicted structure | GCN (MultiGraphConv) | High |
| 3 | Contact map from ESM-2 embeddings | GCN (MultiGraphConv) | Medium-High |
| 4 | Sequence only | CNN (DeepCNN) | Baseline |

### 1.3 Tier 3: Contact Map Estimation from Language Model Embeddings

This is the key innovation for scaling. Instead of computing 3D structures, we estimate contact maps directly from protein language model (pLM) embeddings:

**Approach: ESM-2 attention-based contact prediction.**
- ESM-2 (esm2_t33_650M_UR50D, ~2.5 GB) produces attention maps whose top-L contacts achieve ~80% precision for long-range contacts
- Extract the attention symmetry matrix from the final layers
- Threshold at 10Å equivalent (calibrated against known structures) to produce binary adjacency matrix A, matching DeepFRI's `_load_cmap` expectation: `A = np.double(D < cmap_thresh)`
- This runs on CPU in ~0.5s per protein (batch-parallelized on GPU in ~0.01s/protein)

**Implementation:**
```python
class ContactMapEstimator:
    """Estimates contact maps from ESM-2 attention maps."""
    def __init__(self, model_name="esm2_t33_650M_UR50D", device="cpu"):
        self.model, self.alphabet = esm.pretrained.load(model_name)
        self.batch_converter = self.alphabet.get_batch_converter()

    def predict_contact_map(self, sequence: str, threshold: float = 0.5) -> np.ndarray:
        """Returns binary contact map compatible with DeepFRI adjacency matrix."""
        # Extract attention maps → contact probabilities
        # Apply threshold → binary adjacency matrix
        # Add self-loops (identity diagonal) to match DeepFRI convention
```

**Validation:** Compare GCN predictions using ESM-2-derived contact maps vs. AlphaFold structures on 1,000 proteins with known GO annotations. Acceptance criterion: micro-AUPR within 5% of structure-based predictions.

### 1.4 Pre-computed Structure Database Lookup

Before computing anything, check if a structure already exists:

1. **AlphaFold Protein Structure Database** — covers ~200M UniProt entries. Many UHGP proteins have UniProt cross-references.
2. **ESM Metagenomic Atlas** — 617M metagenomic protein structures predicted by ESMFold. Query by sequence identity using MMseqs2.
3. **PDB** — for the small fraction with experimental structures.

**Lookup pipeline:**
```
Input FASTA → MMseqs2 search against AFDB/ESM Atlas clusters (90% identity)
  ├─ Hit found → download/extract contact map → Tier 1/2
  └─ No hit → ESM-2 contact estimation → Tier 3
  └─ Fallback → Sequence-only CNN → Tier 4
```

**MMseqs2 parameters:** `--min-seq-id 0.3 -c 0.8 --cov-mode 0 -s 7.5` for sensitive homology detection. The search against a pre-built database of ~200M entries completes in minutes for 200K queries.

### 1.5 Confidence Calibration Across Tiers

Each prediction is tagged with its tier and a calibrated confidence score:

```json
{
  "protein_id": "UHGP_00001",
  "go_term": "GO:0004222",
  "score": 0.87,
  "tier": 2,
  "tier_label": "AlphaFold structure",
  "calibrated_confidence": 0.82,
  "structure_source": "AF-Q9Y6K1-F1"
}
```

Calibration is performed by isotonic regression on a held-out validation set, stratified by tier. This ensures that a score of 0.8 means roughly the same thing regardless of whether the prediction came from an experimental structure or an estimated contact map.

---

## 2. Storage Strategy

### 2.1 Contact Map Compression

DeepFRI contact maps are sparse binary matrices (typically <5% non-zero entries for the 10Å threshold). Current storage as dense `.npz` files is wasteful.

**Format: Compressed Sparse Row (CSR) in HDF5.**

| Metric | Dense NPZ (current) | CSR HDF5 (proposed) | Reduction |
|--------|---------------------|---------------------|-----------|
| 300-residue protein | ~360 KB | ~15 KB | 24× |
| 200K proteins total | ~72 GB | ~3 GB | 24× |

**Implementation:** Use `scipy.sparse.csr_matrix` for in-memory representation and `h5py` with gzip compression (level 4, balancing speed and size) for on-disk storage. A single HDF5 file per batch of 10K proteins, with an index mapping protein IDs to dataset paths.

### 2.2 Lazy Loading and Memory Management

For 200K proteins, loading all contact maps into memory simultaneously is infeasible on a laptop (requires ~3 GB compressed, ~72 GB uncompressed).

**Strategy: Memory-mapped HDF5 with LRU cache.**
- Contact maps are loaded on-demand from HDF5 files
- An LRU cache (default: 1,000 entries, ~150 MB) keeps recently accessed maps in memory
- For sequential batch processing, a prefetch queue loads the next batch's maps while the current batch is being processed

### 2.3 Tiered Storage for Different Environments

| Environment | Strategy |
|-------------|----------|
| Laptop (256 GB SSD) | Store only CSR contact maps (~3 GB). Download structure DB indexes on demand. |
| Workstation (1 TB+) | Cache AlphaFold structures locally. Pre-compute all ESM-2 contact maps. |
| HPC | Shared filesystem with full AFDB mirror. Parallel HDF5 for distributed access. |

### 2.4 Structure Cache Management

```python
class StructureCache:
    """Manages local cache of protein structures and contact maps."""
    def __init__(self, cache_dir="~/.deepfri/cache", max_size_gb=10):
        self.cache_dir = Path(cache_dir).expanduser()
        self.max_size_gb = max_size_gb
        self.index = self._load_index()  # SQLite-backed index

    def get_contact_map(self, protein_id: str, sequence: str) -> np.ndarray:
        """Tier-based retrieval with automatic fallback."""
        # 1. Check local cache
        # 2. Check AFDB/ESM Atlas via API
        # 3. Compute from ESM-2
        # 4. Return identity matrix (sequence-only fallback)
```

The cache uses a SQLite index (`~/.deepfri/cache/index.db`) for fast lookups and tracks provenance (which tier produced each contact map). An automatic eviction policy removes least-recently-used entries when the cache exceeds `max_size_gb`.

---

## 3. Inference Optimization

### 3.1 Current Bottlenecks

The existing `Predictor` class processes proteins sequentially:
```python
# Current: one protein at a time
def predict(self, test_prot):
    ...
    self.y_pred = self.model([A, S], training=False)
```

Each call to `self.model()` involves Python-to-TensorFlow overhead, GPU kernel launch latency, and underutilization of GPU parallelism.

### 3.2 Batched Inference Pipeline

**Strategy: Group proteins by sequence length, pad to uniform length within batch, process in batches.**

```python
class BatchPredictor:
    def __init__(self, model_path: str, batch_size: int = 64, device: str = "auto"):
        self.batch_size = batch_size
        self.device = self._detect_device(device)
        self.model = self._load_model(model_path)

    def predict_batch(self, proteins: List[ProteinInput]) -> List[Prediction]:
        # 1. Sort by sequence length (minimizes padding waste)
        # 2. Group into length-similar batches
        # 3. Pad sequences and contact maps within each batch
        # 4. Run batched inference
        # 5. Unpad and collect results
```

**Length-bucketed batching:** Group proteins into buckets (0-100, 100-200, 200-300, 300-500, 500-1000, 1000+ residues). Within each bucket, pad to the maximum length in the batch. This reduces wasted computation from padding by ~60% compared to naive padding to global maximum.

### 3.3 TensorFlow to ONNX Conversion

Convert DeepFRI's TensorFlow/Keras model to ONNX for faster inference and broader hardware support:

**Why ONNX:**
- ONNX Runtime supports CPU, GPU (CUDA), and Apple Silicon (CoreML) from one model file
- Typical 2-3× speedup over TensorFlow for inference
- Smaller deployment footprint (no full TensorFlow installation needed)
- Compatible with quantization for CPU-only deployment

**Conversion pipeline:**
```bash
python -m tf2onnx.convert \
    --saved-model ./trained_models/model \
    --output deepfri_mf.onnx \
    --opset 13
```

**Custom layer handling:** The MultiGraphConv, ChebConv, and other custom layers in `layers.py` require custom op registration or decomposition into standard ops. Strategy:
1. Re-export the model with `tf.function` tracing to capture the computation graph
2. Replace custom layer calls with equivalent `tf.linalg` and `tf.matmul` operations
3. Verify numerical equivalence (max absolute error < 1e-5) on 100 test proteins

### 3.4 Quantization for CPU Deployment

For laptop users without GPU:

**INT8 dynamic quantization** via ONNX Runtime:
```python
from onnxruntime.quantization import quantize_dynamic, QuantType
quantize_dynamic(
    "deepfri_mf.onnx",
    "deepfri_mf_int8.onnx",
    weight_type=QuantType.QInt8
)
```

Expected impact: ~2× speedup on CPU with <1% accuracy loss (validated on benchmark set).

### 3.5 Performance Targets

| Configuration | Throughput Target | Time for 200K proteins |
|---------------|-------------------|----------------------|
| Laptop CPU (8 cores, no GPU) | 10 proteins/sec | ~5.5 hours |
| Workstation GPU (RTX 3090) | 200 proteins/sec | ~17 minutes |
| HPC node (A100 GPU) | 500 proteins/sec | ~7 minutes |
| HPC 4×A100 | 2,000 proteins/sec | ~2 minutes |

These targets include contact map retrieval/estimation, sequence encoding, and GCN inference. Structure lookup via MMseqs2 is a separate preprocessing step (~10 minutes for 200K queries).

### 3.6 Multi-GPU and Distributed Processing

For HPC environments:
- **Data-parallel inference:** Shard the input FASTA across available GPUs. Each GPU loads the same model and processes a disjoint subset.
- **Implementation:** Use Python `multiprocessing` with one process per GPU. Each process reads from a shared input queue and writes to a shared output file.
- **No model parallelism needed:** DeepFRI models are small (~10-50 MB), easily fitting in single GPU memory.

### 3.7 Progress Reporting and Checkpointing

For long-running jobs (200K proteins on a laptop = ~5.5 hours):

```python
class CheckpointedRunner:
    """Resumes from last completed batch on failure or interruption."""
    def __init__(self, checkpoint_dir: str):
        self.checkpoint_file = Path(checkpoint_dir) / "progress.json"

    def run(self, proteins, predictor, output_file):
        completed = self._load_checkpoint()
        remaining = [p for p in proteins if p.id not in completed]
        for batch in tqdm(chunked(remaining, batch_size), desc="Predicting"):
            results = predictor.predict_batch(batch)
            self._append_results(output_file, results)
            self._save_checkpoint(batch)
```

This ensures that a 5-hour laptop job can survive interruptions (e.g., laptop sleep, accidental terminal close) without losing progress. The checkpoint file is a simple JSON with the set of completed protein IDs, written atomically after each batch.

---

## 4. CLI and Packaging Design

### 4.1 Design Principles

Target users are microbiome researchers who use tools like EggNOG-mapper (`emapper.py -i input.fasta -o output`), HUMAnN (`humann --input input.fastq --output output_dir`), and Prokka (`prokka --outdir output input.fasta`). They expect:

1. Single command to install
2. Single command to run
3. Sensible defaults that "just work"
4. Familiar output formats (TSV, GFF)

### 4.2 Package Structure

```
deepfri-scale/
├── pyproject.toml              # Modern Python packaging (PEP 517/518)
├── src/
│   └── deepfri/
│       ├── __init__.py
│       ├── cli.py              # Click-based CLI entry point
│       ├── predict.py          # Core prediction logic
│       ├── batch.py            # Batched inference engine
│       ├── contacts.py         # Contact map estimation (ESM-2)
│       ├── structures.py       # Structure lookup (AFDB, ESM Atlas)
│       ├── interpret.py        # GradCAM and interpretability
│       ├── export.py           # Output formatters (TSV, JSON, GFF3)
│       ├── cache.py            # Structure cache management
│       ├── models/
│       │   ├── loader.py       # Model loading and ONNX conversion
│       │   └── registry.py     # Model version management
│       ├── integrations/
│       │   ├── nextflow.py     # Nextflow module generator
│       │   └── snakemake.py    # Snakemake rule generator
│       └── validation/
│           ├── benchmark.py    # Benchmarking utilities
│           └── sanity.py       # Input validation
├── models/                     # Model weights (downloaded on first use)
├── tests/
└── configs/
    └── default.yaml            # Default configuration
```

### 4.3 Installation

```bash
# Basic install (CPU-only, sequence-only predictions)
pip install deepfri-scale

# With GPU support
pip install deepfri-scale[gpu]

# With structure prediction (includes ESM-2)
pip install deepfri-scale[structures]

# Full install
pip install deepfri-scale[all]
```

**Dependency management:**
- Core: `onnxruntime`, `numpy`, `scipy`, `h5py`, `click`, `tqdm`, `biopython`
- GPU extra: `onnxruntime-gpu` (replaces `onnxruntime`)
- Structures extra: `fair-esm`, `torch` (CPU-only by default)
- Full: all of the above

**Key decision: ONNX Runtime replaces TensorFlow.** This reduces install size from ~1.5 GB (TensorFlow) to ~50 MB (ONNX Runtime) and eliminates CUDA version conflicts that plague TensorFlow installations.

### 4.4 CLI Interface

```bash
# Minimal usage (just like EggNOG-mapper)
deepfri predict -i proteins.fasta -o results/

# With structure lookup
deepfri predict -i proteins.fasta -o results/ --use-structures

# Full pipeline with interpretability
deepfri predict -i proteins.fasta -o results/ \
    --use-structures \
    --saliency \
    --ontology mf bp cc ec \
    --threads 8

# Manage model downloads
deepfri setup              # Download default models
deepfri setup --list       # List available models
deepfri setup --update     # Check for model updates

# Cache management
deepfri cache info          # Show cache size and contents
deepfri cache clear         # Clear structure cache

# Benchmark on test set
deepfri benchmark --input test_proteins.fasta --known-annotations test_go.tsv
```

### 4.5 Learnability Features

**Progressive disclosure:** The CLI reveals complexity only when needed.

```bash
# Level 1: Bare minimum (biologist)
deepfri predict -i input.fasta -o output/

# Level 2: Customization (experienced user)
deepfri predict -i input.fasta -o output/ --ontology mf bp --batch-size 128

# Level 3: Advanced (bioinformatician)
deepfri predict -i input.fasta -o output/ \
    --structure-db /path/to/afdb \
    --contact-method esm2 \
    --device cuda:0 \
    --checkpoint-dir /tmp/deepfri_checkpoint
```

**First-run experience:**
```
$ deepfri predict -i proteins.fasta -o results/
[INFO] First run detected. Downloading default models (~200 MB)...
[INFO] Models saved to ~/.deepfri/models/
[INFO] Tip: Run 'deepfri predict --use-structures' for higher accuracy using protein structure information.
[INFO] Processing 200,000 proteins from proteins.fasta
[INFO] Using: CPU (8 cores), batch_size=32, sequence-only mode
[████████████████████████████████████████] 100% | 200,000/200,000 | ETA: 0:00:00
[INFO] Results written to results/deepfri_predictions.tsv
[INFO] Summary: 156,432 proteins annotated (78.2%), 43,568 below threshold
```

### 4.6 Error Protection and Recovery

**Input validation:**
```python
def validate_fasta(fasta_path: str) -> ValidationResult:
    """Validates input before processing begins."""
    issues = []
    for record in SeqIO.parse(fasta_path, "fasta"):
        if len(record.seq) > 10000:
            issues.append(Warning(f"{record.id}: sequence >10,000 residues, will be truncated"))
        if len(record.seq) < 10:
            issues.append(Warning(f"{record.id}: sequence <10 residues, skipping"))
        if set(str(record.seq)) - set("ACDEFGHIKLMNPQRSTVWYX"):
            issues.append(Warning(f"{record.id}: non-standard amino acids detected, will be masked"))
    return ValidationResult(issues)
```

**Graceful degradation:** If a protein fails at any tier, fall back to the next tier rather than crashing the entire batch. Collect failures in a separate log file for post-hoc review.

**Common mistake prevention:**
- Detect nucleotide sequences (>80% ATCG) and warn: "Input appears to be DNA, not protein. Did you mean to translate it first?"
- Detect duplicate sequence IDs and warn before processing
- Warn if input has >500K proteins: "Large input detected. Consider using --checkpoint-dir for resumable processing."
- Auto-detect available memory and adjust batch size accordingly

### 4.7 Configuration File Support

For reproducible analysis, support a YAML config file:

```yaml
# deepfri.yaml
input: proteins.fasta
output_dir: results/
ontology: [mf, bp, cc]
use_structures: true
contact_method: esm2
batch_size: 64
threads: 8
saliency: true
confidence_threshold: 0.5
```

```bash
deepfri predict --config deepfri.yaml
```

All CLI arguments can be specified in the config file. CLI arguments override config file values. The config file used for each run is copied to the output directory for reproducibility.

---

## 5. Interpretability

### 5.1 Existing GradCAM Implementation

DeepFRI already includes a GradCAM implementation (`viz_gradCAM.py`) that computes class activation maps highlighting residues important for each GO term prediction. The current implementation:

```python
predictor.compute_GradCAM(layer_name=layer_name, use_guided_grads=args.use_guided_grads)
predictor.save_GradCAM(args.output_fn_prefix + "_saliency_maps.json")
```

**Limitation:** Currently only works for MF and EC ontologies, processes one protein at a time, and outputs raw saliency scores without biological context.

### 5.2 Enhanced Interpretability System

#### 5.2.1 Residue-Level Attribution with Biological Context

Map GradCAM saliency scores to biologically meaningful features:

```python
class InterpretablePrediction:
    """Enriches GradCAM output with biological context."""

    def interpret(self, protein_id, sequence, saliency_map, go_term):
        # 1. Identify high-saliency regions (top 10% of residues)
        hot_residues = self._get_salient_residues(saliency_map, threshold=0.9)

        # 2. Map to known domains (Pfam/InterPro)
        domains = self._query_interpro(sequence)
        domain_overlaps = self._compute_overlap(hot_residues, domains)

        # 3. Map to known binding sites / active sites (UniProt features)
        sites = self._query_uniprot_features(protein_id)
        site_overlaps = self._compute_overlap(hot_residues, sites)

        # 4. Map to conserved motifs (PROSITE patterns)
        motifs = self._scan_prosite(sequence)
        motif_overlaps = self._compute_overlap(hot_residues, motifs)

        return InterpretationReport(
            go_term=go_term,
            salient_residues=hot_residues,
            supporting_domains=domain_overlaps,
            supporting_sites=site_overlaps,
            supporting_motifs=motif_overlaps,
            explanation=self._generate_explanation(...)
        )
```

#### 5.2.2 Human-Readable Explanation Generation

```
Prediction: GO:0004222 (metalloendopeptidase activity) — Score: 0.91 [Tier 2: AlphaFold structure]

Evidence supporting this prediction:
  • Residues 142-198 are highly salient (GradCAM score > 0.8) and overlap with
    Pfam domain PF01433 (Peptidase_M1, e-value: 2.3e-45)
  • Active site residues H388, E389, H392 (HEXXH motif) show peak saliency
  • 73% of salient residues fall within known metallopeptidase domains

Confidence assessment: HIGH
  - Structure source: AlphaFold (pLDDT > 80 for salient region)
  - Domain evidence: strong Pfam hit
  - Motif evidence: canonical HEXXH metalloprotease motif detected
```

#### 5.2.3 Batch-Compatible Saliency

For 200K proteins, computing full GradCAM for every protein and every GO term is expensive. Strategy:

1. **Selective saliency:** Only compute GradCAM for predictions above a configurable confidence threshold (default: 0.5)
2. **Top-k GO terms:** For each protein, compute saliency only for the top-k (default: 3) most confident predictions
3. **Cached computation:** GradCAM requires a forward+backward pass. Batch the saliency computation using the same length-bucketed batching as inference
4. **On-demand mode:** For interactive exploration, compute saliency for specific protein-GO term pairs on request

#### 5.2.4 Output Formats for Interpretability

**TSV summary** (one row per protein-GO pair):
```
protein_id    go_term    go_name    score    tier    salient_residues    top_domain    domain_overlap
UHGP_00001    GO:0004222    metalloendopeptidase activity    0.91    2    142-198,385-395    PF01433    0.73
```

**Interactive HTML report** (for individual proteins or small sets):
- Sequence viewer with saliency heatmap overlay
- Domain architecture diagram with salient regions highlighted
- 3D structure viewer (NGL Viewer) with saliency-colored residues (if structure available)
- GO term hierarchy showing predicted terms in context

**JSON** (machine-readable, for pipeline integration):
```json
{
  "protein_id": "UHGP_00001",
  "predictions": [
    {
      "go_term": "GO:0004222",
      "score": 0.91,
      "saliency": {
        "salient_residues": [[142, 198], [385, 395]],
        "domain_evidence": [{"pfam": "PF01433", "overlap": 0.73}],
        "motif_evidence": [{"prosite": "PS00142", "match": "HEXXH"}]
      }
    }
  ]
}
```

---

## 6. Workflow Integration

### 6.1 Standard Output Formats

**Primary output: TSV** (compatible with standard Unix tools and R/Python analysis):
```
#protein_id    go_term    go_name    ontology    score    tier    evidence_code
UHGP_00001    GO:0004222    metalloendopeptidase activity    MF    0.91    2    IEA_DeepFRI
UHGP_00001    GO:0006508    proteolysis    BP    0.88    2    IEA_DeepFRI
```

**GFF3 output** (compatible with genome browsers and annotation pipelines):
```gff3
##gff-version 3
UHGP_00001    DeepFRI    protein_match    1    456    0.91    .    .    Name=GO:0004222;Ontology_term=GO:0004222;score=0.91;evidence=IEA
```

**GAF format** (Gene Association File, standard for GO annotations):
```
UniProtKB    UHGP_00001    UHGP_00001        GO:0004222    PMID:33547475    IEA    DeepFRI:0.91    F    ...
```

### 6.2 Nextflow Module

```nextflow
process DEEPFRI_PREDICT {
    tag "$meta.id"
    label 'process_medium'
    container 'quay.io/biocontainers/deepfri-scale:1.0.0'

    input:
    tuple val(meta), path(fasta)

    output:
    tuple val(meta), path("*.tsv"), emit: predictions
    tuple val(meta), path("*.gff3"), emit: gff
    path "versions.yml", emit: versions

    script:
    def args = task.ext.args ?: ''
    """
    deepfri predict \\
        -i ${fasta} \\
        -o deepfri_out/ \\
        --threads ${task.cpus} \\
        --batch-size ${task.ext.batch_size ?: 64} \\
        ${args}

    cat <<-END_VERSIONS > versions.yml
    "${task.process}":
        deepfri: \$(deepfri --version)
    END_VERSIONS
    """
}
```

### 6.3 Snakemake Rule

```python
rule deepfri_predict:
    input:
        fasta="results/proteins/{sample}.fasta"
    output:
        tsv="results/deepfri/{sample}_predictions.tsv",
        gff="results/deepfri/{sample}_predictions.gff3"
    params:
        ontology="mf bp cc",
        batch_size=64
    threads: 8
    conda: "envs/deepfri.yaml"
    shell:
        """
        deepfri predict \
            -i {input.fasta} \
            -o results/deepfri/{wildcards.sample} \
            --ontology {params.ontology} \
            --threads {threads} \
            --batch-size {params.batch_size}
        """
```

### 6.4 Docker/Singularity Container

```dockerfile
FROM python:3.10-slim
RUN pip install --no-cache-dir deepfri-scale[all]
RUN deepfri setup  # Pre-download models into image
ENTRYPOINT ["deepfri"]
```

Singularity-compatible (important for HPC where Docker is often unavailable):
```bash
singularity pull deepfri.sif docker://quay.io/biocontainers/deepfri-scale:1.0.0
singularity exec deepfri.sif deepfri predict -i input.fasta -o output/
```

### 6.5 Integration with Existing Annotation Pipelines

**Complementary to EggNOG-mapper:** DeepFRI provides structure-based predictions that can complement homology-based EggNOG-mapper annotations, especially for novel proteins with no close homologs.

```bash
# Example: Combined annotation pipeline
# Step 1: Homology-based annotation
emapper.py -i proteins.fasta -o eggnog_results

# Step 2: Structure-based annotation (DeepFRI fills gaps)
deepfri predict -i proteins.fasta -o deepfri_results/ --use-structures

# Step 3: Merge annotations (consensus or union)
deepfri merge \
    --deepfri deepfri_results/predictions.tsv \
    --eggnog eggnog_results.emapper.annotations \
    -o merged_annotations.tsv
```

The `deepfri merge` command performs intelligent annotation merging:
- Where both tools agree, report with increased confidence
- Where only one tool has a prediction, include it with appropriate evidence code
- Where tools disagree, report both with evidence for user decision

### 6.6 Python API for Programmatic Use

```python
from deepfri import DeepFRIPredictor

predictor = DeepFRIPredictor(
    ontology=["mf", "bp"],
    use_structures=True,
    device="auto"
)

# Single protein
result = predictor.predict_sequence("MKFLILLFNILCLFPVLA...")

# Batch from FASTA
results = predictor.predict_fasta("proteins.fasta")

# Iterate results
for pred in results:
    print(f"{pred.protein_id}: {pred.top_terms(n=5)}")
```

---

## 7. Modularity and Future Extension

### 7.1 Plugin Architecture

The architecture supports future extension through a plugin system:

```python
class FeatureProvider(ABC):
    """Base class for protein feature providers."""
    @abstractmethod
    def name(self) -> str: ...

    @abstractmethod
    def compute_features(self, protein: ProteinInput) -> np.ndarray: ...

    @abstractmethod
    def feature_dim(self) -> int: ...

# Built-in providers
class SequenceOneHot(FeatureProvider): ...
class ContactMapProvider(FeatureProvider): ...
class ESM2Embeddings(FeatureProvider): ...

# Future: Protein-protein interaction features
class PPIFeatureProvider(FeatureProvider):
    """Provides PPI network context as additional node features."""
    def __init__(self, ppi_network: str):
        self.network = self._load_network(ppi_network)  # e.g., STRING DB

    def compute_features(self, protein: ProteinInput) -> np.ndarray:
        neighbors = self.network.get_neighbors(protein.id)
        return self._encode_neighborhood(neighbors)
```

### 7.2 Model Registry

Support multiple model versions and custom fine-tuned models:

```python
class ModelRegistry:
    """Manages model versions and custom models."""
    DEFAULT_MODELS = {
        "deepfri-v1.0-mf": "https://...",
        "deepfri-v1.0-bp": "https://...",
    }

    def register(self, name: str, model_path: str, metadata: dict): ...
    def load(self, name: str) -> Model: ...
    def list(self) -> List[ModelInfo]: ...
```

### 7.3 Extension Points for PPI Integration

The GCN architecture naturally supports multi-graph inputs. To add PPI features:

1. **Dual-graph input:** One adjacency matrix for intra-protein contacts (existing), one for inter-protein interactions (new)
2. **Node feature concatenation:** Append PPI-derived features to existing sequence/embedding features
3. **The MultiGraphConv layer in `layers.py` already processes multiple normalized adjacency matrices** — this can be extended to include a PPI-derived adjacency matrix

The plugin interface ensures PPI features can be developed and tested independently before integration.

---

## 8. Testing and Validation

### 8.1 Unit Tests

```python
# tests/test_contacts.py
def test_esm2_contact_map_shape():
    """Contact map should be square with size equal to sequence length."""
    estimator = ContactMapEstimator()
    cmap = estimator.predict_contact_map("MKFLILLFNILCLFPVLA")
    assert cmap.shape == (18, 18)
    assert cmap.dtype == np.float64
    assert np.allclose(cmap, cmap.T)  # Symmetric

def test_contact_map_self_loops():
    """Diagonal should be 1 (self-loops) to match DeepFRI convention."""
    cmap = estimator.predict_contact_map("MKFLILLFNILCLFPVLA")
    assert np.all(np.diag(cmap) == 1.0)

# tests/test_batch.py
def test_length_bucketing():
    """Proteins should be grouped by similar length."""
    proteins = [make_protein(length=l) for l in [50, 55, 200, 205, 500]]
    buckets = create_length_buckets(proteins)
    assert len(buckets) == 3  # [50,55], [200,205], [500]

def test_checkpoint_resume():
    """Processing should resume from checkpoint after interruption."""
    runner = CheckpointedRunner(checkpoint_dir=tmp_dir)
    # Process first half
    runner.run(proteins[:100], predictor, output)
    # Simulate restart
    runner2 = CheckpointedRunner(checkpoint_dir=tmp_dir)
    runner2.run(proteins, predictor, output)
    # Should only process remaining 100
    assert count_predictions(output) == 200
```

### 8.2 Integration Tests

```python
def test_end_to_end_fasta_to_tsv():
    """Full pipeline: FASTA input → TSV output."""
    result = subprocess.run([
        "deepfri", "predict",
        "-i", "tests/fixtures/test_10_proteins.fasta",
        "-o", str(tmp_dir),
        "--ontology", "mf"
    ], capture_output=True, text=True)
    assert result.returncode == 0
    assert (tmp_dir / "deepfri_MF_predictions.tsv").exists()
    df = pd.read_csv(tmp_dir / "deepfri_MF_predictions.tsv", sep="\t")
    assert len(df) > 0
    assert set(df.columns) >= {"protein_id", "go_term", "score"}

def test_graceful_degradation_invalid_sequences():
    """Invalid sequences should be skipped, not crash the pipeline."""
    # FASTA with one valid and one invalid sequence
    result = subprocess.run(["deepfri", "predict", "-i", "mixed.fasta", "-o", str(tmp_dir)])
    assert result.returncode == 0
    # Check warning log
    assert "skipped" in (tmp_dir / "deepfri.log").read_text().lower()
```

### 8.3 Validation Against Known Annotations

**Benchmark dataset:** Swiss-Prot proteins with experimentally validated GO annotations (evidence codes: EXP, IDA, IPI, IMP, IGI, IEP).

**Metrics:**
- **Protein-centric:** F-max, S-min (CAFA metrics)
- **Term-centric:** micro-AUPR, macro-AUPR
- **Per-tier comparison:** Measure each tier's accuracy independently to validate the tiered approach

**Validation protocol:**
1. Select 5,000 proteins from Swiss-Prot with experimental GO annotations
2. For each protein, predict GO terms using all four tiers
3. Compare predictions against experimental annotations
4. Report F-max stratified by tier, ontology, and protein family diversity

**Acceptance criteria:**
- Tier 1 (experimental structure): F-max ≥ 0.55 for MF (matching published DeepFRI results)
- Tier 2 (AlphaFold structure): F-max within 95% of Tier 1
- Tier 3 (ESM-2 contacts): F-max within 90% of Tier 1
- Tier 4 (sequence only): F-max ≥ 0.40 for MF (CNN baseline)

### 8.4 Performance Benchmarks

Automated benchmarks that run in CI:

```python
@pytest.mark.benchmark
def test_inference_throughput_cpu():
    """Minimum 5 proteins/sec on CPU."""
    proteins = load_benchmark_set(n=100)
    start = time.time()
    predictor.predict_batch(proteins)
    elapsed = time.time() - start
    throughput = 100 / elapsed
    assert throughput >= 5, f"CPU throughput {throughput:.1f} prot/s below minimum 5"

@pytest.mark.benchmark
@pytest.mark.gpu
def test_inference_throughput_gpu():
    """Minimum 100 proteins/sec on GPU."""
    proteins = load_benchmark_set(n=1000)
    start = time.time()
    predictor.predict_batch(proteins)
    elapsed = time.time() - start
    throughput = 1000 / elapsed
    assert throughput >= 100
```

### 8.5 Regression Testing

Each release includes a "golden set" of 100 proteins with expected predictions. Any change that causes >1% prediction difference on the golden set triggers a review.

---

## 9. Resource Requirements and Performance Targets

### 9.1 Minimal Configuration: Biologist's Laptop

| Resource | Requirement |
|----------|-------------|
| OS | macOS 12+, Ubuntu 20.04+, Windows 10+ (WSL2) |
| CPU | 4+ cores (8 recommended) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 2 GB for models + ~3 GB for 200K contact map cache |
| GPU | Not required |
| Python | 3.9 - 3.12 |

**Performance on laptop (M1 MacBook Air, 16 GB RAM):**
- Model loading: ~5 seconds (ONNX, INT8 quantized)
- Sequence-only prediction (200K proteins): ~5.5 hours
- With ESM-2 contact estimation: ~11 hours (ESM-2 inference dominates)
- Memory usage: ~2 GB peak (batched processing, batch_size=16)

**Recommended workflow for laptop users:**
1. Start with sequence-only mode for quick results
2. Optionally re-run high-value proteins with structure lookup for improved accuracy
3. Use `--checkpoint-dir` for resumable long runs

### 9.2 Full Configuration: HPC Node

| Resource | Requirement |
|----------|-------------|
| CPU | 16+ cores |
| RAM | 64 GB+ |
| GPU | NVIDIA A100 (40/80 GB), V100, or RTX 3090 |
| Disk | 50 GB for models + full AFDB index |
| Storage | Shared filesystem recommended (Lustre, GPFS) |

**Performance on HPC (single A100):**
- Model loading: ~2 seconds (ONNX, FP16)
- Full pipeline (200K proteins, all tiers): ~20 minutes
  - MMseqs2 structure lookup: ~10 minutes
  - ESM-2 contact estimation (remaining proteins): ~5 minutes
  - DeepFRI GCN inference: ~5 minutes
- With saliency (top-3 GO terms per protein): ~45 minutes
- Memory usage: ~8 GB GPU, ~16 GB CPU

### 9.3 Memory Budget Breakdown (Laptop, 200K proteins)

| Component | Memory |
|-----------|--------|
| ONNX model (4 ontologies) | ~200 MB |
| ESM-2 model (if using structures) | ~2.5 GB |
| Batch buffer (32 proteins × 500 residues) | ~50 MB |
| Contact map cache (1,000 entries) | ~150 MB |
| Output buffer | ~100 MB |
| Python overhead | ~200 MB |
| **Total** | **~700 MB (seq-only) / ~3.2 GB (with ESM-2)** |

### 9.4 Disk Space Budget

| Component | Size |
|-----------|------|
| DeepFRI ONNX models (4 ontologies × 2 variants) | ~400 MB |
| ESM-2 model weights | ~2.5 GB |
| Pre-computed contact maps (200K proteins, CSR) | ~3 GB |
| Output files (200K proteins, all ontologies) | ~500 MB |
| Checkpoint files | ~50 MB |
| **Total** | **~6.5 GB** |

---

## 10. Implementation Phases

### Phase 1: Core Infrastructure (Weeks 1-3)

**Goal:** Batched inference with ONNX on CPU, basic CLI, TSV output.

**Tasks:**
1. Convert DeepFRI TF models to ONNX with custom layer decomposition
2. Implement `BatchPredictor` with length-bucketed batching
3. Implement basic CLI (`deepfri predict -i input.fasta -o output/`)
4. Add input validation and error handling
5. Implement checkpointing for long runs
6. Package with pyproject.toml and publish to PyPI (test)

**Deliverable:** `deepfri predict` works end-to-end on FASTA input, CPU-only, sequence-only mode.

**Validation:** Process 10K UHGP proteins, verify output matches original DeepFRI within numerical tolerance.

### Phase 2: Structure Integration (Weeks 4-6)

**Goal:** Tiered prediction with structure lookup and ESM-2 contact estimation.

**Tasks:**
1. Implement MMseqs2-based structure lookup against AFDB/ESM Atlas
2. Implement ESM-2 contact map estimation
3. Implement `StructureCache` with SQLite index
4. Implement tier routing and confidence calibration
5. Add `--use-structures` CLI flag
6. Add GPU support via ONNX Runtime CUDA provider

**Deliverable:** Full tiered prediction pipeline. GPU inference works.

**Validation:** Benchmark all four tiers on 5K Swiss-Prot proteins. Verify tier accuracy hierarchy.

### Phase 3: Interpretability and Integration (Weeks 7-9)

**Goal:** GradCAM-based interpretability, workflow integration, output formats.

**Tasks:**
1. Port GradCAM to work with ONNX models (or maintain a lightweight TF path for saliency)
2. Implement `InterpretablePrediction` with Pfam/InterPro mapping
3. Implement GFF3 and GAF output formats
4. Create Nextflow module and Snakemake rule
5. Build Docker/Singularity container
6. Implement `deepfri merge` for EggNOG-mapper integration
7. Create HTML report generator for individual proteins

**Deliverable:** Full interpretability pipeline. Ready for workflow integration.

**Validation:** Generate interpretability reports for 100 well-characterized proteins. Expert review of biological plausibility.

### Phase 4: Optimization and Polish (Weeks 10-12)

**Goal:** Performance optimization, documentation, release.

**Tasks:**
1. INT8 quantization for CPU deployment
2. Multi-GPU support for HPC
3. FP16 inference for GPU
4. Memory profiling and optimization
5. Comprehensive documentation (quickstart, tutorial, API reference)
6. CI/CD pipeline with automated benchmarks
7. Publication of Bioconda package
8. Process full UHGP-50 (200K proteins) as demonstration

**Deliverable:** Production-ready v1.0 release.

**Validation:** Full UHGP-50 processing on both laptop and HPC. Performance targets met. User testing with 3 microbiome researchers.

---

## 11. Operability

### 11.1 Logging and Diagnostics

```
$ deepfri predict -i input.fasta -o output/ --verbose
[2026-03-20 10:00:01] INFO  | Starting DeepFRI v1.0.0
[2026-03-20 10:00:01] INFO  | Input: 200,000 proteins from input.fasta
[2026-03-20 10:00:01] INFO  | Device: CPU (Apple M1, 8 cores)
[2026-03-20 10:00:01] INFO  | Mode: sequence-only (use --use-structures for higher accuracy)
[2026-03-20 10:00:01] INFO  | Batch size: 32 (auto-selected for 16 GB RAM)
[2026-03-20 10:00:01] INFO  | Estimated time: ~5.5 hours
[2026-03-20 10:00:06] INFO  | Models loaded in 5.1s
[2026-03-20 10:00:06] WARN  | 23 sequences contain non-standard amino acids (will be masked)
[2026-03-20 10:00:06] WARN  | 2 sequences shorter than 10 residues (will be skipped)
[2026-03-20 10:05:00] INFO  | Progress: 2,500/200,000 (1.2%) | 8.3 prot/s | ETA: 6h 37m
```

A detailed log file is always written to `output/deepfri.log` regardless of verbosity level.

### 11.2 Exit Codes

| Code | Meaning |
|------|---------|
| 0 | Success |
| 1 | General error |
| 2 | Invalid input (bad FASTA, missing file) |
| 3 | Model loading error (corrupt model, missing files) |
| 4 | Insufficient resources (out of memory, disk full) |
| 10 | Partial success (some proteins failed, results written for others) |

Exit code 10 ensures pipeline tools (Nextflow, Snakemake) can distinguish between "everything worked" and "mostly worked but some proteins had issues" without treating the latter as a hard failure.

### 11.3 Monitoring for Long Runs

For 200K protein jobs:
- Progress bar with ETA (tqdm-based)
- Periodic throughput reporting
- JSON status file (`output/status.json`) that external monitoring tools can poll:

```json
{
  "state": "running",
  "started": "2026-03-20T10:00:01",
  "proteins_total": 200000,
  "proteins_completed": 50000,
  "proteins_failed": 12,
  "throughput_per_sec": 8.3,
  "eta_seconds": 18072,
  "memory_mb": 2100
}
```

### 11.4 Failure Recovery

- **OOM on GPU:** Automatically halve batch size and retry. If GPU OOM persists, fall back to CPU with a warning.
- **Network failure during structure lookup:** Cache partial results, continue with sequence-only for remaining proteins. Report which proteins could benefit from re-running with structure lookup.
- **Corrupt input sequences:** Skip and log. Never crash the entire batch.
- **Disk full:** Detect before writing, report clearly, and preserve checkpoint so the job can resume after freeing space.

---

## 12. Risk Analysis and Mitigations

| Risk | Impact | Likelihood | Mitigation |
|------|--------|------------|------------|
| TF→ONNX conversion fails for custom GCN layers | Blocks Phase 1 | Medium | Fallback: wrap TF model in ONNX-compatible shell; or maintain TF inference path alongside ONNX |
| ESM-2 contact maps significantly worse than structures | Degrades Tier 3 accuracy | Low | Validated in literature (>80% L/5 precision). Calibration ensures users know the confidence level |
| ONNX Runtime version conflicts with user's Python environment | Installation failures | Medium | Pin versions carefully. Provide Docker as escape hatch. Test across Python 3.9-3.12 |
| 200K proteins exceed laptop RAM during ESM-2 inference | OOM crashes | Medium | Process ESM-2 in micro-batches (1 protein at a time if needed). Auto-detect available memory |
| AlphaFold DB API rate limits during structure lookup | Slow structure retrieval | Low | Pre-download AFDB index. Use MMseqs2 for local search. Implement exponential backoff for API calls |
| Model accuracy on gut microbiome proteins (novel families) | Lower accuracy for novel proteins | Medium | Tier system + confidence calibration communicates uncertainty. Sequence-only CNN provides robust baseline for divergent sequences |

---

## 13. Success Criteria

1. **Functional:** Process 200K UHGP-50 proteins end-to-end, producing GO annotations for all four ontologies
2. **Performance:** Meet throughput targets (§9) on both laptop and HPC
3. **Accuracy:** Tier-stratified F-max meets acceptance criteria (§8.3) on Swiss-Prot benchmark
4. **Usability:** A microbiome researcher with no prior DeepFRI experience can install and run on their laptop in under 15 minutes (including model download)
5. **Interpretability:** For every prediction above confidence threshold, the system provides at least one supporting piece of biological evidence (domain, motif, or conserved site)
6. **Integration:** Nextflow and Snakemake modules work out-of-the-box with standard bioinformatics pipelines
7. **Reliability:** Graceful handling of edge cases (short sequences, non-standard amino acids, truncated structures) with zero crashes on the full UHGP-50 dataset
