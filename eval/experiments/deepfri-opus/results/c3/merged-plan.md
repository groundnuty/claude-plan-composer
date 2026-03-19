# Merged Plan

## Scalable DeepFRI for Metagenomics-Scale Protein Function Prediction

### Executive Summary

This plan transforms DeepFRI from a single-protein analysis tool into a production-grade metagenomics annotation engine capable of processing 200K+ proteins from the UHGP catalog. The architecture implements a tiered structure resolution strategy (maximizing GCN usage while gracefully degrading to CNN), batched ONNX inference with hardware-aware tuning, a modular pipeline with protocol-based interfaces, and multi-layer interpretability with honest confidence reporting. The design targets two primary hardware profiles — biologist's laptop (CPU-only) and HPC/GPU workstation — with concrete performance targets and bottleneck analysis for each.

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 The Structure Gap Problem

DeepFRI's GCN requires a protein contact map (adjacency matrix `A` derived from 3D structure at 10A distance threshold) and one-hot encoded sequence (`S`) as inputs. The UHGP catalog contains ~200K proteins, most from uncultured gut microbes with no experimental structures. Even AlphaFold DB covers only a fraction of gut microbial proteomes.

### 1.2 Tiered Structure Resolution Strategy

Implement a priority cascade, halting at the first successful match:

| Tier | Source | Method | Expected Coverage | Quality Gate |
|------|--------|--------|-------------------|-------------|
| 1 | AlphaFold DB / PDB (via FoldComp) | Direct lookup by UniProt/PDB ID | ~30% of UHGP-50 | pLDDT >= 70 |
| 2 | ESMAtlas (via FoldComp) | Direct lookup by MGnify ID | ~15% additional | pLDDT >= 70 |
| 3 | Homology search | MMseqs2 → PyOpal alignment → transfer contact map from best hit | ~40% additional | Identity >= 30%, coverage >= 70% |
| 2.5 | ESM-2 contact prediction | Attention-based contact maps (no full 3D folding) | Gap between Tier 3 and CNN | GPU available |
| 4 | Sequence-only fallback | CNN branch of DeepFRI (no structure needed) | 100% remainder | Always available |

**Quality-based sub-thresholds for Tier 3:**
- >= 50% identity: high-confidence GCN prediction
- 30-50% identity: GCN prediction with lower confidence flag
- < 30% identity: fall back to CNN (sequence-only)

[Source: security] **pLDDT-based gating**: Reject predicted structures with pLDDT < 70 (AlphaFold) or pTM < 0.5 (ESMFold) rather than feeding low-quality contact maps to the GCN. This prevents the model from making confident predictions based on unreliable structural input.

### 1.3 Tier Assignment Pipeline

```
Input FASTA (200K sequences)
    |
    +-> MMseqs2 search against FoldComp databases (AFDB + ESMAtlas + PDB)
    |       |
    |       +-> Direct hit with pLDDT >= 70        -> Tier 1/2 (use structure directly)
    |       +-> Hit at >= 30% identity, >= 70% cov -> Tier 3 (transfer contact map)
    |       +-> No usable hit + GPU available       -> Tier 2.5 (ESM-2 contacts)
    |       +-> No usable hit, no GPU               -> Tier 4 (sequence-only CNN)
    |
    +-> Output: per-protein tier assignment + input data for each tier
```

### 1.4 Contact Map Transfer (Tier 3) Implementation

1. Align query to template using MMseqs2 alignment coordinates
2. Load template contact map (C_alpha distance matrix from FoldComp)
3. Extract aligned columns from the template distance matrix
4. For inserted residues (gaps in template), interpolate from neighboring contacts
5. Threshold at 10.0 A (matching DeepFRI default)
6. Return adjacency matrix A and one-hot sequence S

[Source: performance] **Domain-level structure assembly**: For multi-domain proteins where no full-length homolog exists, split query into domains using Pfam HMM boundary prediction, search for structural homologs per domain, and assemble contact maps with inter-domain contacts set to zero. This captures intra-domain functional features that drive most GO predictions.

### 1.5 ESM-2 as Enhanced Fallback

[Source: critical-review] **Missing alternative worth evaluating**: Rather than the original DeepFRI CNN as the final fallback, a lightweight MLP trained on ESM-2 (650M parameter) embeddings could potentially outperform the CNN while being faster than full structure prediction. ESM-2 per-residue embeddings have shown >10% Fmax improvement over LSTM-based approaches. This should be benchmarked during Phase 2.

### 1.6 FoldComp Database Storage

| Database | Size (FoldComp) | Coverage | Recommended |
|----------|-----------------|----------|-------------|
| AlphaFold SwissProt | 2.9 GB | 542K proteins | Minimal config |
| ESMAtlas High-Quality | 114 GB | 37M metagenomic proteins | Standard config |
| AlphaFold TrEMBL | 1.1 TB | 214M proteins | HPC only |
| PDB Experimental | ~5 GB | 200K+ chains | Always included |

### 1.7 Bottleneck Analysis — Structure Resolution

- **MMseqs2 search** (200K queries against ESMAtlas HQ): 15-30 minutes on 16 cores with NVMe; 1-2 hours on HDD
- **Memory**: MMseqs2 requires ~8 GB RAM for ESMAtlas HQ indexing; peaks at ~16 GB during search
- **I/O bottleneck**: On HDD systems, database loading can 3-5x total time. Mitigation: support `--preload-db` flag for memory-mapping
- **Scaling ceiling**: At 1M+ queries, MMseqs2 grows linearly but remains tractable (~2 hours on 16 cores)
- **PyOpal alignment**: ~0.5 ms per pair; selecting from 10-100 MMseqs2 hits takes 5-50 ms per protein
- **Contact map construction**: ~2 ms per protein from aligned FoldComp structure

### 1.8 Honest Assessment of Limitations

[Source: critical-review] The 30% identity threshold is a pragmatic choice, not a validated cutoff. Below ~30%, contact map alignment quality degrades sharply, but the exact threshold is protein-family-dependent. The plan should validate this threshold empirically (see Section 8).

The CNN fallback (Fmax ~0.525 vs GCN ~0.657) represents a 25% relative accuracy drop. For the primary target audience (biologists on laptops without GPU), 50-70% of proteins may use this path. Every prediction must clearly report its evidence tier so users can calibrate trust.

---

## 2. Inference Optimization for 200K+ Proteins

### 2.1 Current Bottleneck Analysis

Sequential processing with batch dimension 1, per-protein GradCAM, and full Y_hat matrix in memory. At 200ms x 200K proteins x 4 ontologies = ~44 hours sequential on CPU.

### 2.2 ONNX Runtime Conversion

Convert TensorFlow/Keras models to ONNX format:
- **CPU speedup**: 2-5x over TensorFlow via graph optimizations, kernel fusion, quantization
- **GPU acceleration**: ONNX Runtime CUDA execution provider, ~10x over CPU
- **INT8 quantization**: Dynamic quantization for CPU with <1% accuracy loss
- **Model size**: ~40 MB per ontology (down from ~50 MB TF)

[Source: security] **Mixed precision**: Use float16 for GCN inference on GPU — the model weights are standard dense operations, safe for FP16, yielding ~2x throughput improvement.

### 2.3 Dynamic Batching Strategy

**Length-bucketed batching** (critical for minimizing padding waste):

1. Sort proteins by sequence length
2. Group into length buckets: [0-200], [200-500], [500-1000], [1000+]
3. Pad contact maps and sequences to batch max length within each bucket
4. Process batch as single ONNX inference call

**Batch sizes tuned per hardware:**

| Hardware | Batch Size (<500 aa) | Batch Size (500-1000) | Batch Size (>1000) |
|----------|---------------------|----------------------|-------------------|
| CPU laptop (16 GB) | 8-16 | 2-4 | 1 |
| CPU workstation (64 GB) | 32 | 8 | 2 |
| GPU 8 GB VRAM | 64 | 16 | 1-4 |
| GPU A100 40 GB | 256 | 64 | 8-16 |

**GPU VRAM calculation** (batch=32, proteins up to 500 residues):
- Adjacency matrices: 32 x 500 x 500 x 4 bytes = 32 MB
- Feature matrices: 32 x 500 x 1024 x 4 bytes = 64 MB
- Model weights + activations: ~200 MB
- Total: ~300 MB per ontology — well within modern GPU capacity

For proteins >1000 residues: batch_size must drop to 1-4 to stay within 8 GB VRAM. Proteins >2000 residues fall back to CPU processing.

### 2.4 Parallel Ontology Prediction

DeepFRI runs separate models for MF, BP, CC, and EC (independent):
- **Multi-GPU**: one ontology per GPU
- **Single GPU**: sequential with overlapped data loading
- **CPU**: all four ontologies per protein before moving to next (cache-friendly)

### 2.5 Async Data Loading

[Source: performance] Use a producer-consumer pattern: one thread prepares contact maps (I/O bound) while another runs inference (compute bound). This hides I/O latency behind computation.

### 2.6 Memory-Mapped Contact Maps

Store aligned contact maps as memory-mapped sparse matrices (CSR format):
- Typical 300-residue protein: ~18 KB sparse vs ~360 KB dense
- 200K proteins x 18 KB = ~3.6 GB sparse storage
- Eliminates redundant re-computation during multi-ontology prediction

[Source: maintainability] **Lazy loading with LRU eviction**:
```python
class ContactMapStore:
    """Memory-mapped contact map store with LRU eviction."""
    def __init__(self, cache_dir: Path, max_memory_gb: float = 2.0): ...
    def get(self, protein_id: str) -> Optional[np.ndarray]: ...
    def put(self, protein_id: str, cmap: np.ndarray) -> None: ...
```

Contact maps computed during structure resolution are persisted to disk. Subsequent runs skip resolution entirely — the most expensive step becomes a one-time cost.

### 2.7 Checkpoint and Resume

The batch orchestrator writes progress after each batch:
```json
{"completed": 45000, "total": 200000, "last_batch_id": 562, "elapsed_sec": 12400}
```
On restart, already-predicted proteins are skipped. Critical for laptop users who may need to pause and resume.

### 2.8 Streaming Output

Replace accumulating all results in memory with incremental writes in batches of 1000 proteins. Use TSV for streaming (not JSON, which requires complete structure). This bounds memory usage regardless of input size.

### 2.9 Performance Targets

| Configuration | Hardware | Throughput (GCN) | 200K Proteins | Peak Memory |
|---------------|----------|-----------------|---------------|-------------|
| Minimal (CPU) | 8-core laptop, 16 GB RAM | ~50 proteins/min | ~67 hours | 8 GB |
| Standard (CPU) | 32-core workstation, 64 GB | ~200 proteins/min | ~17 hours | 16 GB |
| Full (GPU) | 1x A100, 32+ GB RAM | ~1,500 proteins/min | ~2.2 hours | 4 GB VRAM + 16 GB RAM |
| HPC (multi-GPU) | 4x A100 | ~5,000 proteins/min | ~40 minutes | 16 GB VRAM + 64 GB RAM |

CNN-only (sequence fallback) is ~3-5x faster than GCN across all configurations.

**Laptop-specific mitigation**: Provide `--representatives-only` mode that annotates UHGP-50 cluster representatives and propagates annotations to cluster members, reducing 200K to ~10-20K proteins (completing in ~8-16 hours on laptop).

### 2.10 Scalability Ceilings

| Ceiling | Threshold | Impact | Mitigation |
|---------|-----------|--------|------------|
| RAM for MMseqs2 | >10M queries | OOM during search | Chunk queries into 1M batches |
| Disk for contact maps | >500K proteins | >10 GB intermediate | Stream processing, don't materialize all |
| GPU VRAM for long proteins | >2000 residues | Exceeds 8 GB VRAM | CPU fallback for ultra-long proteins |
| FoldComp DB download | 1.1 TB TrEMBL | Impractical for most | Default to SwissProt + ESMAtlas (~120 GB) |
| Output file size | >1M proteins with `--interpret` | 50+ GB JSON | Streaming output, optional compression |

---

## 3. CLI and Packaging Design

### 3.1 Design Philosophy

Target mental model: "I have a FASTA file. I want GO annotations. One command."

### 3.2 Package Structure

```
deepfri-meta/
├── pyproject.toml              # PEP 621, build via hatchling
├── src/
│   └── deepfri_meta/
│       ├── __init__.py
│       ├── cli.py              # Click-based CLI
│       ├── config.py           # Runtime configuration dataclass (hierarchical YAML)
│       ├── resolve/            # Structure resolution module
│       │   ├── __init__.py
│       │   ├── protocols.py    # StructureResolver protocol
│       │   ├── foldcomp.py     # FoldComp DB lookup
│       │   ├── homology.py     # MMseqs2 + PyOpal search
│       │   └── cache.py        # Contact map cache (memory-mapped, LRU)
│       ├── inference/          # Prediction engine module
│       │   ├── __init__.py
│       │   ├── protocols.py    # InferenceEngine protocol
│       │   ├── onnx_engine.py  # ONNX Runtime backend (primary)
│       │   ├── tf_engine.py    # TensorFlow fallback (legacy, for saliency)
│       │   └── batch.py        # Dynamic length-bucketed batching
│       ├── interpret/          # Interpretability module
│       │   ├── __init__.py
│       │   ├── gradcam.py      # GradCAM saliency
│       │   ├── consensus.py    # Multi-method consensus
│       │   └── report.py       # Human-readable reports
│       ├── output/             # Output formatting module
│       │   ├── __init__.py
│       │   ├── writers.py      # TSV, JSON, GFF3, GAF writers
│       │   └── integration.py  # EggNOG merge, pipeline hooks
│       ├── orchestrator.py     # Batch pipeline coordinator + checkpoint
│       └── models/             # Model management
│           ├── __init__.py
│           └── registry.py     # Model download, versioning, checksum verification
├── tests/
│   ├── unit/
│   ├── integration/
│   └── benchmarks/
└── configs/
    └── default.yaml
```

**Key design principle**: Each module has a defined interface (protocol/abstract class). No module imports another module's internals. Data flows between modules as typed dataclasses.

### 3.3 Installation

```bash
# Basic install (CPU, sequence-only capable)
pip install deepfri-meta

# With GPU support
pip install deepfri-meta[gpu]

# With full structure resolution
pip install deepfri-meta[structures]

# Everything
pip install deepfri-meta[all]
```

Optional extras isolate heavy dependencies:
- **Base**: onnxruntime, biopython, numpy, click, tqdm
- **[gpu]**: onnxruntime-gpu (replaces onnxruntime)
- **[structures]**: mmseqs2 (binary detection), foldcomp (Python bindings)
- **[interpret]**: matplotlib (for saliency visualization)

### 3.4 CLI Interface

```bash
# One-time setup: download models + default structure database
deepfri-meta setup --install-models --install-db afdb_swissprot

# Minimal usage — just works
deepfri-meta predict -i proteins.fasta -o results/

# With structure databases for better accuracy
deepfri-meta predict -i proteins.fasta \
    -d ~/databases/afdb_swissprot.fcz \
    -d ~/databases/esmatlas_hq.fcz \
    -o results/ --threads 8

# Laptop-friendly mode
deepfri-meta predict -i proteins.fasta -o results/ \
    --no-esmfold --threads 4 --max-memory 8G

# GPU mode with interpretability
deepfri-meta predict -i proteins.fasta -o results/ \
    --device cuda --interpret --threads 16

# Specific ontologies
deepfri-meta predict -i proteins.fasta -o results/ --ontology mf,bp

# Resume interrupted run
deepfri-meta predict -i proteins.fasta -o results/ --resume

# Representatives-only mode for faster laptop processing
deepfri-meta predict -i proteins.fasta -o results/ --representatives-only

# Interpretability for specific proteins of interest
deepfri-meta interpret results/ --proteins prot42,prot107 --saliency

# Merge with EggNOG-mapper results
deepfri-meta merge --deepfri results/predictions.tsv \
    --eggnog eggnog.emapper.annotations -o merged.tsv

# Air-gapped installation
deepfri-meta setup --from-archive models.tar.gz

# HPC: split into array job chunks
deepfri-meta split -i uhgp_200k.fasta -n 20 -o chunks/
deepfri-meta merge -i results/chunk_*/predictions.tsv -o final.tsv
```

### 3.5 First-Run Experience

```
$ deepfri-meta predict -i my_proteins.fasta -o results/
[INFO] No models found. Downloading DeepFRI ONNX models (v1.1, 450 MB)...
[INFO] Download complete. Models cached at ~/.deepfri-meta/models/
[WARN] No structure database configured. Using sequence-only mode (CNN).
[WARN] Accuracy is significantly lower without structure databases.
[INFO] Tip: Install a structure DB for higher accuracy:
       deepfri-meta setup --install-db afdb_swissprot
[INFO] Processing 200,000 proteins across 4 ontologies...
[████████████████████░░░░░░░░░░] 67% | 134K/200K | ETA: 4h 12m | batch 1675/2500
```

The CLI prominently warns when no structure database is configured, so biologists understand they are getting lower-accuracy results.

### 3.6 Output Formats

**Primary output: TSV** (tab-delimited, compatible with downstream tools)

```
#protein_id  ontology  go_term      go_name                    score  method  struct_source  identity  coverage  ic_score
UHGP_00001   MF        GO:0004553   hydrolase activity         0.92   GCN     alphafold_sp   0.78      0.95      7.2
UHGP_00001   BP        GO:0005975   carbohydrate metabolism    0.87   GCN     alphafold_sp   0.78      0.95      5.1
UHGP_00002   MF        GO:0003824   catalytic activity         0.65   CNN     sequence_only  -         -         2.1
```

**Additional outputs:**
- `results/summary.json` — run statistics, method breakdown, timing, tier counts
- `results/predictions.gaf` — GAF 2.2 format for GO enrichment tools (topGO, GOATOOLS)
- `results/predictions.gff` — GFF3 for genome browser integration
- `results/interpretability/` — per-protein saliency (optional, with `--interpret`)

### 3.7 Model Distribution

- Host on Zenodo or Hugging Face Hub (with DOI for reproducibility)
- `deepfri-meta setup` downloads and verifies via SHA-256 checksums
- Support air-gapped installation: `deepfri-meta setup --from-archive models.tar.gz`
- `model_registry.json` maps version strings to URLs and expected checksums
- Never embed model weights in the package

[Source: security] **Model integrity**: Verify SHA-256 checksums at both download and load time. Pin the set of allowed custom objects (MultiGraphConv, GraphConv, FuncPredictor, SumPooling). Reject models containing Lambda layers or unknown custom objects to prevent arbitrary code execution.

---

## 4. Interpretability: Making GCN Predictions Biologically Meaningful

### 4.1 The Trust Problem

[Source: critical-review] The "DeepFRI Demystified" analysis (arXiv:2512.00642) demonstrates that GradCAM saliency maps often highlight structurally important residues rather than functionally important ones. In >50% of tested proteins, the model prioritized structural conservation over functional determinants. This is not just an explanation problem — it may be a model accuracy problem. Better saliency methods more accurately reveal the model's actual reasoning, but cannot fix wrong predictions.

### 4.2 Multi-Layer Interpretability Strategy

**Layer 1: Prediction Confidence Metadata** (always included, zero cost)
- Raw prediction score per GO term
- Resolution tier (Tier 1-4) and model type (GCN vs CNN)
- Template identity and coverage (for homology-derived structures)
- Calibrated probability via isotonic regression on held-out validation set

**Layer 2: GO Term Context** (always included, negligible cost)
- Information content (IC) of the predicted term — IC > 8 is much more informative than IC < 3
- GO term depth in ontology hierarchy
- Flag generic/shallow terms (e.g., "protein binding" GO:0005515) vs. specific
- Concordance flag: whether EggNOG/InterProScan predicts the same or parent/child term

**Layer 3: Residue-Level Saliency** (optional, via `--interpret` or `deepfri-meta interpret`)
- GradCAM with top-k filtering: report only residues with saliency > 2 sigma from mean
- Cross-reference highlighted residues with known functional annotations:
  - UniProt feature annotations (active sites, binding sites, PTM sites)
  - Pfam domain boundaries
- Residues overlapping known catalytic sites flagged as "structurally corroborated"
- Residues outside any known domain flagged as "novel — requires experimental validation"
- Saliency entropy as trust signal: low entropy (concentrated) = higher trust; high entropy (diffuse) = flag for review

**Layer 4: Comparative Evidence** (post-processing)
- Structural template information: "Based on homology to [template] (62% identity), which has experimentally verified [GO term]"
- Pfam domain evidence: "Contains PF00071 (Ras family) associated with [GO term] in X% of annotated members"
- Cross-reference with EggNOG/InterProScan when available: concordant = high confidence; DeepFRI-only = novel; discordant = investigate

### 4.3 Output Format for Interpretability

```
Protein: UHGP_00001 (356 aa)
Prediction: GO:0005524 - ATP binding (MF)
  Score: 0.89 (calibrated: 0.82)
  Evidence: Structure-based (template: AF-Q9Y2I7, identity: 67%)
  Key residues: G12, K14, S15, T16 (Walker A motif, saliency > 0.8)
  GO depth: 6 (specific, IC: 7.2)
  Domain evidence: PF00027 (P-loop NTPase) overlaps salient region
  eggNOG concordance: Yes (K01509)
  Interpretation: High-confidence prediction supported by structural
                  homology, known ATP-binding motif, and orthology.
```

### 4.4 Performance Impact

- GradCAM adds ~30% overhead to inference time
- Cross-referencing with UniProt/Pfam requires ~2 GB RAM for lookup tables
- **Default**: Layers 1-2 only (zero overhead) for bulk runs
- **Opt-in**: `--interpret` enables Layer 3 for high-confidence predictions (score > threshold)
- **On-demand**: `deepfri-meta interpret` computes Layer 3-4 for specific proteins post-hoc
- For 200K proteins with `--interpret`: adds ~0.5-1 hour on GPU, ~20 hours on CPU

### 4.5 Calibration Caveat

[Source: critical-review] Confidence calibration requires a high-quality validation set. Calibrating on well-annotated PDB proteins may not transfer to metagenomic proteins with different sequence characteristics. Report calibration source and domain in output metadata so users understand the calibration context.

---

## 5. Integration with Existing Bioinformatics Workflows

### 5.1 Pipeline Position

```
Raw reads -> Assembly (MEGAHIT) -> ORF prediction (Prodigal) ->
  +-> EggNOG-mapper (orthology-based annotation)
  +-> InterProScan (domain-based annotation)
  +-> deepfri-meta (structure-aware AI annotation)    <- NEW
  +-> AMRFinderPlus (resistance genes)
-> Merge annotations -> Functional profiling
```

### 5.2 Nextflow Module

```nextflow
process DEEPFRI_PREDICT {
    container 'quay.io/biocontainers/deepfri-meta:1.0.0'
    cpus 8
    memory '16 GB'

    input:
    path proteins_fasta
    path structure_db

    output:
    path "results/predictions.tsv", emit: annotations
    path "results/summary.json",    emit: stats

    script:
    """
    deepfri-meta predict \
      -i ${proteins_fasta} \
      -d ${structure_db} \
      -o results/ \
      --ontology mf,bp,cc,ec \
      --threads ${task.cpus}
    """
}
```

### 5.3 Snakemake Rule

```python
rule deepfri_predict:
    input:
        fasta="proteins/{sample}.faa",
        db="databases/esmatlas_hq"
    output:
        tsv="annotations/{sample}.deepfri.tsv"
    threads: 8
    resources:
        mem_mb=16000
    shell:
        """
        deepfri-meta predict \
          -i {input.fasta} \
          -d {input.db} \
          -o annotations/{wildcards.sample}_tmp/ \
          --ontology mf,bp,cc,ec \
          --threads {threads} && \
        mv annotations/{wildcards.sample}_tmp/predictions.tsv {output.tsv}
        """
```

### 5.4 Container Support

- Docker and Singularity/Apptainer images with all dependencies pre-installed
- Include MMseqs2 and FoldComp binaries in containers
- GPU-enabled container variant with CUDA runtime
- Bioconda recipe as secondary distribution (pip + Docker prioritized due to TensorFlow/ONNX packaging complexity)

**Container size concern**: TensorFlow/ONNX + models + FoldComp = 5-10 GB. This is large by bioinformatics standards. Provide a minimal container (~2 GB, CPU + sequence-only) and full container (~10 GB, GPU + structure DBs).

### 5.5 Python API

```python
from deepfri_meta import DeepFRIPipeline

pipeline = DeepFRIPipeline(data_dir="~/.deepfri-meta", device="auto")
results = pipeline.predict("proteins.fasta", ontology=["mf", "bp"], threads=8)

for prediction in results:
    print(prediction.protein_id, prediction.top_terms(n=5))
```

### 5.6 stdin/stdout Streaming

```bash
prodigal -i contigs.fasta -a - | deepfri-meta predict --stdin --format tsv > annotations.tsv
```

### 5.7 EggNOG Concordance Merge

```bash
deepfri-meta merge --deepfri results/predictions.tsv \
    --eggnog eggnog.emapper.annotations -o merged.tsv
```

Produces unified table with concordance flags:
- `agree`: both tools predict same GO term or parent/child
- `deepfri_only`: potential novel annotation
- `eggnog_only`: DeepFRI may have missed
- `conflict`: contradictory predictions (different GO branches)

### 5.8 HPC Cluster Support

```bash
# Split input for array jobs
deepfri-meta split -i uhgp_200k.fasta -n 20 -o chunks/

# SLURM array job
#SBATCH --array=0-19
#SBATCH --cpus-per-task=8
#SBATCH --gpus=1
#SBATCH --mem=32G
deepfri-meta predict \
  -i chunks/chunk_${SLURM_ARRAY_TASK_ID}.fasta \
  -o results/chunk_${SLURM_ARRAY_TASK_ID}/ \
  --device cuda

# Merge results
deepfri-meta merge -i results/chunk_*/predictions.tsv -o final.tsv
```

Also support `--shard 3/10` syntax for scheduler-agnostic chunking (works with SLURM, SGE, PBS, LSF).

### 5.9 Chunked Processing

Support `--chunk-size N` to process FASTA in chunks (default: 10,000 proteins). Each chunk produces partial output, merged at end. Enables scatter-gather parallelism. Exit codes: 0 (success), 1 (error), 2 (partial completion — some proteins failed, results available).

---

## 6. Modularity and Future Extension

### 6.1 Protocol-Based Interfaces

```python
@dataclass
class StructureResult:
    protein_id: str
    contact_map: Optional[np.ndarray]
    sequence: str
    resolution_tier: int
    source_db: str
    template_id: Optional[str]
    sequence_identity: Optional[float]
    alignment_coverage: Optional[float]
    plddt_score: Optional[float]

class StructureResolver(Protocol):
    def resolve(self, protein_id: str, sequence: str) -> StructureResult: ...
    def resolve_batch(self, proteins: List[Tuple[str, str]]) -> Iterator[StructureResult]: ...

class InferenceEngine(Protocol):
    def predict_batch(
        self,
        contact_maps: List[np.ndarray],
        sequences: List[str],
        ontology: str,
    ) -> np.ndarray: ...

class ResultWriter(Protocol):
    def write(self, predictions: Iterator[Prediction], output_path: Path) -> None: ...
```

### 6.2 Plugin System for Structure Backends

```toml
# Entry point in pyproject.toml
[project.entry-points."deepfri_meta.structure_backends"]
foldcomp = "deepfri_meta.resolve.foldcomp:FoldCompResolver"
local_pdb = "deepfri_meta.resolve.local:LocalPDBResolver"
# Third-party:
# colabfold = "colabfold_plugin:ColabFoldResolver"
```

### 6.3 PPI Extension Point (Architecture-Ready, Not Built)

The architecture supports future PPI features without premature abstraction:
- The `ContactMap` dataclass does not hardcode single-protein assumptions
- GCN layers already operate on generic `[features, adjacency]` pairs
- After GCN inference, 192-dim pooled embeddings per protein can serve as node features in a protein interaction graph (150 MB for 200K proteins)

**Decision**: Do not build PPI infrastructure now. Keep the codebase simple. When PPI features are needed, refactor. YAGNI applies. The protocols ensure the refactor will be tractable.

### 6.4 Configurable Ontologies

The pipeline iterates over a configured list of ontologies, not hardcoded MF/BP/CC/EC. Future GO slims or custom ontologies require only configuration changes.

### 6.5 Reusable Components

The following have value beyond this project and should be implemented with no pipeline-specific imports:
- **ContactMapStore**: General-purpose sparse matrix cache with LRU eviction
- **Dynamic batcher**: Sequence-length-aware batching for any variable-length protein model
- **GO ontology utilities**: IC computation, term ancestry, concordance checking
- **FoldComp wrapper**: Python interface for structure database queries

---

## 7. Testing and Validation

### 7.1 Test Pyramid

| Level | Scope | Count | Runtime |
|-------|-------|-------|---------|
| Unit | Individual functions (encoding, normalization, batching) | 150+ | <30 sec |
| Integration | Module interactions (resolver -> cache -> engine) | 30+ | <5 min |
| End-to-end | Full pipeline on 100-protein FASTA | 5+ | <10 min |
| Benchmark | Performance regression on 10K proteins | 3 | <2 hours |
| Validation | Accuracy against known annotations | 2 | <4 hours |

### 7.2 Accuracy Validation

**Validation Set 1: Swiss-Prot benchmark**
- 1,000 proteins with experimentally validated GO annotations
- Metric: Fmax, AUPR per ontology
- Threshold: match original DeepFRI paper (+-2%)

**Validation Set 2: EggNOG concordance on UHGP subset**
- 10,000 UHGP proteins with existing EggNOG annotations
- Metric: concordance rate at different GO depth levels
- Target: >= 65% concordance

**Validation Set 3: Contact map transfer quality**
- 500 proteins with known experimental structures
- Compare transferred contact maps vs true structures
- Metric: contact map F1 at 10A threshold
- Establish minimum identity threshold where GCN still outperforms CNN

**Validation Set 4: Interpretability**
- 50 proteins with experimentally characterized functional residues (UniProt)
- Compare GradCAM residues with known functional sites
- Metric: precision, recall, F1 for functional residue identification

### 7.3 Missing Benchmarks to Establish

[Source: performance] These do not exist in published literature and must be created:

| Benchmark | Metric | Test Set |
|-----------|--------|----------|
| ONNX vs TensorFlow parity | Max score difference | 1K proteins |
| Contact map transfer accuracy vs identity | Fmax at 30/40/50/60%+ identity | 5K protein pairs |
| GCN vs CNN on metagenomic proteins | Fmax per ontology | UHGP subset with EggNOG |
| ESM-2 vs LSTM embedding impact | Fmax improvement per ontology | DeepFRI benchmark set |
| Throughput scaling with threads | Proteins/min at 1-32 threads | 10K proteins |
| GPU memory vs batch size | Peak VRAM at batch 1-32 | Varying length proteins |

### 7.4 Regression Testing

- 50 diverse proteins with pinned expected predictions; fail if any changes by > 0.01
- Performance gate: 100-protein benchmark must not regress >10% in throughput
- Prediction determinism: same FASTA -> identical TSV (bit-exact for ONNX CPU, tolerance for GPU)

### 7.5 CI Pipeline

```yaml
# GitHub Actions matrix
test:
  strategy:
    matrix:
      os: [ubuntu-latest, macos-latest]
      python: ["3.10", "3.11", "3.12"]
      backend: [onnx]  # TF as nightly-only
```

Store tiny test models (random weights, correct architecture) in repo for fast tests. Download real models only in nightly CI.

### 7.6 Validation Caveats

[Source: critical-review] **CAFA benchmarks may not represent metagenomic proteins.** CAFA uses well-studied proteins from model organisms. Performance on novel microbial proteins with no experimental annotation cannot be directly measured. The 65% EggNOG concordance target is concordance, not accuracy — if both tools are wrong in the same way (generic predictions), concordance is meaningless. The plan must be transparent about this fundamental limitation.

---

## 8. Security, Integrity, and Reproducibility

[Source: security]

### 8.1 Model File Integrity

- SHA-256 checksums verified at download and load time
- Pin allowed custom objects; reject models with Lambda layers or unknown objects
- Never use pickle for distribution or caching — JSON or Parquet only

### 8.2 Input Validation

- Validate matrix dimensions against sequence length
- Reject inputs where L > 5000 (no known protein exceeds this)
- Set memory limits per protein to prevent malformed inputs causing OOM
- Sequence validation at CLI entry point: invalid characters, empty sequences, excessive length fail fast

### 8.3 Data Confidentiality

For clinical metagenomics use:
- All inference runs locally — no network calls during prediction
- `deepfri-meta setup` is the only network step and transmits no user data
- Temp files cleaned after use
- `--no-cache` flag disables contact map caching for sensitive data
- Document HIPAA/GDPR compliance considerations

### 8.4 Reproducibility

- Deterministic predictions documented: CPU is deterministic; GPU requires `--deterministic` flag (slower)
- Run manifest produced for every execution:

```json
{
  "run_id": "uuid",
  "timestamp": "ISO-8601",
  "deepfri_version": "2.0.0",
  "model_checksums": {"mf": "sha256:abc...", "bp": "sha256:def..."},
  "input_file": "proteins.fasta",
  "input_checksum": "md5:123...",
  "parameters": {"ontology": ["mf", "bp"], "cmap_thresh": 10.0},
  "tier_counts": {"tier1": 10000, "tier2": 5000, "tier3": 150000, "tier4": 35000},
  "output_checksum": "sha256:xyz...",
  "runtime_seconds": 7200,
  "hardware": {"gpu": "NVIDIA A100", "cpu_cores": 8, "ram_gb": 32}
}
```

### 8.5 Supply Chain Security

- Pin dependencies with hash verification
- Provide lockfile (pip-tools or uv.lock)
- CI: linting, type checking, tests, `pip audit`
- Container images scanned with Trivy
- Upgrade from TF 2.3 (EOL with known CVEs) to TF 2.12+

---

## 9. Resource Requirements Summary

### 9.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|-------------|
| CPU | 4+ cores (8 recommended) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 10 GB (models 2 GB + SwissProt FoldComp 3 GB + MMseqs2 index 5 GB) |
| GPU | Not required |
| OS | macOS 12+, Linux, WSL2 |
| 200K proteins | ~67 hours (GCN + CNN mixed), or ~8-16 hours with --representatives-only |
| Peak memory | <8 GB (with sequential ontology processing) |

**8 GB RAM support**: Process ontologies sequentially (one model loaded at a time) instead of parallel. Reduces peak memory from ~16 GB to ~4 GB at cost of longer runtime.

### 9.2 Standard Configuration (Workstation)

| Resource | Requirement |
|----------|-------------|
| CPU | 16-32 cores |
| RAM | 64 GB |
| Disk | 130 GB (models + ESMAtlas FoldComp) |
| GPU | Optional (RTX 3080+) |
| 200K proteins | 17 hours (CPU) or 2-3 hours (GPU) |

### 9.3 HPC Configuration

| Resource | Requirement |
|----------|-------------|
| CPU | 64+ cores per node |
| RAM | 128+ GB per node |
| GPU | 4x A100 |
| Disk | 1.5 TB (optional AlphaFold TrEMBL) |
| 200K proteins | 40 minutes (single node) or 10-15 minutes (20 nodes) |

### 9.4 Scaling Table

| Proteins | Laptop (CPU) | Workstation (GPU) | HPC (20 nodes) |
|----------|-------------|-------------------|-----------------|
| 1K | 15 min | 2 min | <1 min |
| 10K | 3.5 hr | 15 min | 2 min |
| 200K | 67 hr (or 8-16 hr repr.) | 2-3 hr | 10-15 min |
| 1M | ~14 days | 15-25 hr | 1-2 hr |

### 9.5 Storage Budget

| Item | Size | Notes |
|------|------|-------|
| Pre-trained models (4 ontologies x 2 modes) | ~2 GB | Download once |
| MMseqs2 structure index | ~5-8 GB | AFDB clustered |
| Contact map cache (200K proteins) | ~4-10 GB | Compressed sparse |
| Intermediate results | ~2 GB | Predictions + embeddings |
| Output files | ~500 MB | TSV + GAF + JSON |
| **Total (minimal)** | **~15 GB** | |
| **Total (with ESMAtlas)** | **~130 GB** | |

---

## 10. Implementation Roadmap

### Phase 1: Core Pipeline (Weeks 1-4)
- ONNX model conversion and validation against TensorFlow outputs
- Dynamic batching engine with checkpoint/resume
- Sequence-only (CNN) prediction path at scale
- CLI with `predict` and `setup` commands
- TSV output writer
- Unit and integration test suite
- Benchmark on 10K UHGP proteins

**Deliverable**: `deepfri-meta predict -i proteins.fasta -o results/` works end-to-end on CPU with sequence-only mode.

### Phase 2: Structure Resolution and Optimization (Weeks 5-8)
- FoldComp database integration
- MMseqs2 + PyOpal homology search pipeline
- Contact map transfer and caching (memory-mapped)
- Tiered resolution strategy with quality gating
- GCN prediction path through ONNX
- ESM-2 embedding evaluation as CNN replacement
- Docker/Singularity containers
- Benchmark on full 200K UHGP proteins

**Deliverable**: Structure-aware annotation with automatic fallback to CNN.

### Phase 3: Interpretability and Integration (Weeks 9-12)
- Confidence metadata and IC scoring (Layers 1-2)
- GradCAM saliency with domain cross-referencing (Layer 3)
- EggNOG merge command
- GAF and GFF3 output writers
- Nextflow and Snakemake modules
- GPU optimization and profiling

**Deliverable**: Full annotation pipeline with interpretability and workflow integration.

### Phase 4: Polish and Validation (Weeks 13-16)
- Confidence calibration on held-out set
- UHGP-200K benchmark run with accuracy analysis
- Contact map transfer accuracy benchmarking by identity threshold
- Security audit (dependency scanning, model checksums)
- PyPI publication, Bioconda recipe
- Documentation, tutorials, example datasets
- User testing with 3-5 microbiome researchers

**Deliverable**: Production-ready release with validated performance.

### Roadmap Risks

[Source: critical-review] 16 weeks is optimistic for a 1-2 person team. The plan spans model conversion, CLI design, container packaging, workflow integration, interpretability, benchmarking, and user testing. Realistic estimate is 20-24 weeks. Phase 3 interpretability is most likely to slip. The fork-from-mDeepFRI approach risks divergence if upstream continues development — contributing upstream is preferable if maintainers are receptive.

---

## 11. Critical Risks Summary

| Risk | Severity | Likelihood | Mitigation |
|------|----------|------------|------------|
| CNN fallback accuracy too low for biologists | High | High | Evaluate ESM-2 MLP alternative; transparent evidence_type reporting |
| Laptop runtime unacceptable (67+ hours) | High | High | --representatives-only mode; ESM-2 CNN optimization |
| GradCAM interpretability highlights structure not function | High | Confirmed | Multi-method consensus; document limitation honestly |
| No ground truth for metagenomic proteins | High | Certain | Honest about concordance != accuracy; invest in comparative evaluation |
| FoldComp database storage exceeds disk | Medium | Medium | Tiered downloads; minimal with SwissProt only (3 GB) |
| ONNX GCN batching engineering complexity | Medium | High | Start sequential, optimize later; don't block launch |
| Bioconda packaging fragility | Medium | High | Prioritize pip + Docker; Bioconda as secondary |
| ESMFold Tier 2 unavailable on laptops | Medium | Certain | Optional; never promise structure-based quality without GPU |
| Memory exceeds 8 GB on constrained laptops | Medium | Medium | Sequential ontology processing; configurable --max-memory |
| Model file tampering | Low | Low | SHA-256 at download and load; pinned custom objects |

---

## 12. Conclusion

This plan is fundamentally a packaging and engineering effort around an existing model with known accuracy limitations, applied to a domain (novel metagenomic proteins) where those limitations are hardest to detect because ground truth does not exist.

The plan will succeed at delivering a usable tool that provides GO annotations for 200K proteins with clear evidence tiers, honest confidence reporting, and integration with standard bioinformatics workflows. Whether those annotations are biologically meaningful depends on factors outside scope — primarily whether DeepFRI's learned representations generalize to proteins from uncultured gut microbes distant from its PDB-based training data.

**The strongest recommendation**: Invest early in comparative evaluation. Run the pipeline on the subset of UHGP proteins that DO have EggNOG/InterProScan annotations, quantify agreement, characterize the disagreements, and use this to calibrate expectations before scaling to the full catalog. This establishes an empirical foundation for the accuracy claims that must accompany any publication or tool release.

---

## Appendix: Comparison Notes

### Dimension Analysis Summary

| Dimension | Weight | Winner | Rationale |
|-----------|--------|--------|-----------|
| Architecture & Scalability | 3 | performance | Most thorough bottleneck analysis, domain-level assembly, capacity ceilings |
| ML Pipeline Optimization | 2 | performance | Specific batch sizes per hardware, VRAM calculations, async data loading |
| Usability & Packaging | 1 | maintainability | Best package structure, first-run UX, model versioning |
| Testing & Validation | 1 | performance | Identifies 6 critical missing benchmarks |
| Integration & Extensibility | 1 | maintainability | Protocol-based plugin architecture via entry points |

### Disagreement Classifications

| Topic | Classification | Resolution |
|-------|---------------|------------|
| Tier structure (3 vs 4 tiers) | COMPLEMENTARY | Merged: 4 tiers with Tier 2.5 from performance |
| Batching approach | ARBITRARY DIVERGENCE | Used performance's more detailed version |
| Plugin architecture | GENUINE TRADE-OFF | Protocols from maintainability, YAGNI from critical-review: define interfaces but don't build speculative features |
| Output formats | COMPLEMENTARY | TSV primary + GAF from security + GFF3 from others |
| Security model | COMPLEMENTARY | Security plan's contributions unique and valuable for clinical use |
| ESM-2 MLP alternative | COMPLEMENTARY | From critical-review, included as evaluation target |
| Galaxy integration | ARBITRARY DIVERGENCE | Excluded per critical-review's low-ROI assessment |

### Unique Insights Incorporated

- [Source: critical-review] ESM-2 MLP as enhanced CNN fallback alternative
- [Source: critical-review] Honest conclusion about model limitations and ground truth gap
- [Source: critical-review] "DeepFRI Demystified" findings as fundamental interpretability caveat
- [Source: maintainability] ContactMapStore with LRU eviction
- [Source: maintainability] Reusable component identification (4 standalone modules)
- [Source: maintainability] Hierarchical config with per-module sections
- [Source: performance] Domain-level structure assembly for multi-domain proteins
- [Source: performance] Async producer-consumer data loading pattern
- [Source: performance] Tier 2.5 ESM-2 attention-based contact prediction
- [Source: performance] 6 missing benchmarks table
- [Source: security] Model integrity verification (SHA-256 + pinned custom objects)
- [Source: security] Clinical data confidentiality (HIPAA/GDPR, --no-cache)
- [Source: security] Run manifest for reproducibility audit trail
- [Source: security] Supply chain security (pip audit, Trivy, dependency pinning)

### Unique Insights Excluded

- [security] Cosign/Sigstore container signing — premature for initial release; adds complexity without clear user demand
- [maintainability] Supporting both ONNX and TF backends with full testing — ONNX primary, TF only for saliency (legacy path)
- [critical-review] Galaxy integration — low ROI per critical-review assessment
- [performance] TF-TRT optimization — conflicts with ONNX-first strategy; ONNX CUDA provider achieves similar gains with simpler toolchain
