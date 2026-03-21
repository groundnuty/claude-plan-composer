# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

### Executive Summary

This plan transforms DeepFRI from a single-protein analysis tool into a production-grade metagenomics annotation system capable of processing 200K+ proteins from the UHGP catalog. The architecture builds on the proven Metagenomic-DeepFRI approach—MMseqs2 structure lookup, FoldComp-compressed databases, ONNX-optimized inference—while adding critical performance engineering, interpretability layers, and workflow integration needed for real-world deployment.

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 Tiered Structure Resolution Strategy

DeepFRI's GCN requires a protein contact map (adjacency matrix where A[i,j] = 1 if Cα-Cα distance < threshold, typically 6Å). For 200K metagenomic proteins, most will lack experimental structures. The system uses a tiered fallback:

**Tier 1: Homology-based contact map transfer (target: 60-70% of proteins)**
- Run MMseqs2 `search` against FoldComp databases in priority order:
  1. `afdb_swissprot_v4` (high-confidence AlphaFold models, ~540K structures, 2.9 GB compressed)
  2. `afdb_rep_v4` (AlphaFold cluster representatives, broader coverage)
  3. `esmatlas_v2023_02` high-quality cluster30 (ESMFold predictions, 114 GB compressed)
- Identity threshold: ≥30% sequence identity with ≥70% query coverage for GCN mode
- Below 30% identity, contact map transfer introduces noise that degrades GCN predictions below CNN baseline
- Use PyOpal for alignment refinement to select best hit from MMseqs2 results
- Transfer contact map from homolog, remapped onto query sequence via alignment

**Tier 2: ESM-2 predicted contact maps (target: 15-20% of proteins)**
- For proteins without structural homologs but amenable to language model prediction
- ESM-2 (esm2_t33_650M_UR50D, 650M parameters) generates attention-derived contact maps from sequence alone
- Contact maps extracted from attention heads via logistic regression (built into ESM library)
- Quality filter: only use ESM-2 contact maps where predicted lDDT > 0.7
- This avoids the prohibitive cost of full structure prediction (ESMFold/AlphaFold2) while still enabling GCN mode

**Tier 3: Sequence-only CNN mode (fallback: 10-20% of proteins)**
- DeepFRI includes a CNN branch that processes one-hot encoded sequence without structural input
- Lower accuracy than GCN mode but still provides GO term predictions
- Used when no structural information is available or confidence is too low

### 1.2 Structure Database Preparation

Pre-build MMseqs2 search databases from FoldComp archives:

```
# One-time database preparation (runs once, reusable across projects)
foldcomp decompress afdb_swissprot_v4  # Extract FASTA sequences
mmseqs createdb swissprot_seqs.fasta swissprot_db
mmseqs createindex swissprot_db tmp/
```

**Storage requirements:**
| Database | Compressed | Index | Total |
|----------|-----------|-------|-------|
| AFDB SwissProt | 2.9 GB | ~4 GB | ~7 GB |
| AFDB Rep | ~100 GB | ~50 GB | ~150 GB |
| ESMatlas HQ clust30 | 114 GB | ~60 GB | ~174 GB |

For laptop users: ship only AFDB SwissProt (7 GB total). For HPC: use full stack.

### 1.3 Bottleneck Analysis: Structure Lookup

**Potential bottleneck**: MMseqs2 database search scales with database size. For 200K queries against ESMatlas (617M sequences), search time could reach 2-4 hours on 16 cores.

**Mitigation strategies:**
- Pre-cluster query sequences at 90% identity using MMseqs2 `linclust` before search. For UHGP, this reduces 200K queries to ~50K cluster representatives (UHGP already provides 90% identity clusters)
- Use MMseqs2 sensitivity setting `-s 5.7` (default) rather than `-s 7.5` to balance speed vs. sensitivity
- Search databases in priority order, removing already-matched queries before proceeding to next database

**Benchmark targets:**
| Step | 200K proteins, 16 cores | 200K proteins, laptop (4 cores) |
|------|------------------------|--------------------------------|
| Query clustering (90%) | 2 min | 8 min |
| MMseqs2 search (SwissProt) | 5 min | 20 min |
| MMseqs2 search (AFDB Rep) | 30 min | 2 hr |
| PyOpal alignment refinement | 10 min | 40 min |
| Contact map extraction | 15 min | 1 hr |

**Scalability ceiling**: Memory for MMseqs2 index. The AFDB Rep index requires ~50 GB RAM. On laptop (16 GB RAM), only SwissProt + ESMatlas HQ are feasible, with disk-backed mode (`--split-memory-limit 8G`) as fallback at ~3x speed penalty.

---

## 2. Inference Optimization for 200K+ Proteins

### 2.1 ONNX Runtime Conversion

Convert TensorFlow models to ONNX format for 2-12x inference speedup (validated by Metagenomic-DeepFRI benchmarks):

```python
# Conversion from TF SavedModel to ONNX
import tf2onnx
spec = (tf.TensorSpec((None, None, None), tf.float32, name="contact_map"),
        tf.TensorSpec((None, None, 26), tf.float32, name="sequence"))
model_proto, _ = tf2onnx.convert.from_keras(model, input_signature=spec)
```

**Key optimizations:**
- Graph optimization level: ORT_ENABLE_ALL (node fusion, constant folding, redundant node elimination)
- Dynamic axes for batch dimension and sequence length
- FP16 quantization for GPU execution (halves memory, ~1.5x speedup with <1% accuracy loss on classification tasks)
- INT8 quantization for CPU-only mode (requires calibration dataset of ~1000 proteins)

### 2.2 Batch Processing Pipeline

The current DeepFRI processes proteins sequentially. Redesign for batch inference:

```
Input FASTA → Chunker → [Batch 1, Batch 2, ...] → Parallel Inference → Aggregator → Output
```

**Batch sizing strategy:**
- Group proteins by sequence length into bins (0-200, 200-500, 500-1000, 1000+ residues)
- Within each bin, pad to maximum length in batch
- This avoids wasting compute on padding short sequences to match long ones

**Optimal batch sizes (empirically tuned):**
| Hardware | Batch Size | Proteins/sec (GCN) | Proteins/sec (CNN) |
|----------|-----------|-------------------|-------------------|
| GPU (RTX 3090, 24GB) | 64 | ~120 | ~300 |
| GPU (T4, 16GB) | 32 | ~60 | ~150 |
| CPU (16 cores, AVX2) | 8 | ~8 | ~25 |
| CPU (4 cores, laptop) | 4 | ~3 | ~10 |

**200K protein processing time estimates:**
| Config | Structure lookup | Inference (4 ontologies) | Total |
|--------|-----------------|------------------------|-------|
| GPU + 16 cores | ~50 min | ~30 min | ~1.5 hr |
| CPU 16 cores | ~50 min | ~7 hr | ~8 hr |
| Laptop 4 cores | ~3 hr | ~20 hr | ~24 hr |

### 2.3 Memory Management

**Peak memory bottlenecks:**
1. Contact map matrices: For a 1000-residue protein, the adjacency matrix is 1000×1000 float32 = 4 MB. Batch of 64 = 256 MB. Manageable.
2. MMseqs2 index: Up to 50 GB for large databases. Mitigate with `--split-memory-limit`.
3. ONNX model: ~200 MB per ontology model × 4 = 800 MB. All four can coexist in memory.
4. Output accumulation: 200K × 4 ontologies × ~50 GO terms = ~40M score entries. Stream to disk in chunks.

**Memory-constrained strategy for laptops (8-16 GB RAM):**
- Process one ontology at a time (200 MB model footprint)
- Use memory-mapped contact maps (numpy memmap)
- Limit MMseqs2 to SwissProt database only
- Stream results to disk every 1000 proteins

### 2.4 Parallelism Architecture

```
┌─────────────────────────────────────────────┐
│              Orchestrator                     │
│  (manages queues, monitors progress)          │
├──────────┬──────────┬────────────────────────┤
│ Worker 1 │ Worker 2 │ ... Worker N            │
│ (CPU)    │ (CPU)    │ (GPU if available)       │
│ MMseqs2  │ PyOpal   │ ONNX Inference           │
│ search   │ align    │ (batch GCN/CNN)          │
└──────────┴──────────┴────────────────────────┘
```

- Use Python `multiprocessing` for CPU workers (MMseqs2 search, alignment, contact map extraction)
- Single GPU worker for inference (GPU context switching is expensive)
- Pipeline parallelism: while batch N infers, batch N+1 prepares contact maps
- Use `concurrent.futures.ProcessPoolExecutor` with configurable worker count

**Thread contention risk:** MMseqs2 and ONNX Runtime both use OpenMP. Set `OMP_NUM_THREADS` explicitly per worker to prevent oversubscription. For a 16-core system: MMseqs2 gets 12 threads, ONNX gets 4 threads. On GPU systems, ONNX uses GPU exclusively, MMseqs2 gets all CPU threads.

### 2.5 Checkpointing and Fault Tolerance

At 200K proteins, a crash at 90% completion wastes hours:

- Write progress checkpoint every 5000 proteins to `{output_dir}/.checkpoint.json`
- Checkpoint contains: last processed protein index, completed database searches, partial results file offsets
- On restart, `--resume` flag reads checkpoint and skips completed work
- Intermediate results written as append-only TSV (crash-safe with `fsync`)

**Failure modes and handling:**
| Failure | Detection | Recovery |
|---------|-----------|----------|
| OOM during inference | Process exit code 137 | Halve batch size, retry |
| Corrupt PDB from FoldComp | Exception in contact map extraction | Log warning, fall back to CNN mode |
| Non-standard amino acids | Unknown residue in one-hot encoding | Map to 'X' (unknown), zero vector in encoding |
| MMseqs2 timeout | Wall-clock limit per query batch | Skip to next batch, mark proteins as unmatched |

---

## 3. CLI and Packaging Design

### 3.1 Package Structure

```
deepfri-scale/
├── pyproject.toml          # PEP 621 metadata, build system
├── src/
│   └── deepfri_scale/
│       ├── __init__.py
│       ├── cli.py           # Click-based CLI entry points
│       ├── predict.py       # Main prediction orchestrator
│       ├── search.py        # MMseqs2 + FoldComp integration
│       ├── contact_maps.py  # Contact map extraction/transfer
│       ├── inference.py     # ONNX batch inference engine
│       ├── interpret.py     # GradCAM and feature attribution
│       ├── output.py        # Result formatting (TSV, JSON, GFF3)
│       ├── config.py        # Hardware detection, auto-configuration
│       ├── plugins/         # Extension point for PPI features
│       │   └── base.py
│       └── models/          # Model weight management
│           └── registry.py
├── tests/
├── workflows/              # Nextflow/Snakemake modules
└── Dockerfile
```

### 3.2 CLI Interface

```bash
# Install
pip install deepfri-scale

# Download models and databases (one-time setup)
deepfri-scale setup --database swissprot  # Minimal: ~3 GB download
deepfri-scale setup --database full       # Full: ~180 GB download

# Basic prediction (auto-detects hardware)
deepfri-scale predict -i proteins.fasta -o results/ --ontology mf bp cc ec

# Advanced options
deepfri-scale predict \
  -i proteins.fasta \
  -o results/ \
  --ontology mf bp \
  --database /path/to/custom_db \
  --threads 16 \
  --batch-size 64 \
  --min-identity 0.3 \
  --saliency \              # Generate interpretability reports
  --format tsv json gff3 \  # Multiple output formats
  --resume                  # Resume from checkpoint

# Quick validation
deepfri-scale test  # Runs built-in test on 10 example proteins
```

**Auto-configuration logic in `config.py`:**
1. Detect GPU via `onnxruntime.get_available_providers()`
2. Detect available RAM via `psutil.virtual_memory()`
3. Detect CPU cores via `os.cpu_count()`
4. Set batch size: GPU → 64, CPU ≥16GB → 8, CPU <16GB → 4
5. Set database scope: RAM ≥32GB → full, RAM <32GB → swissprot only
6. All auto-detected settings overridable via CLI flags

### 3.3 Installation Requirements

**Minimal (laptop, no GPU):**
```
Python ≥3.9, <3.13
onnxruntime ≥1.16
mmseqs2 (via conda or system package)
foldcomp (pip installable)
numpy, biopython, click, tqdm, psutil
```

**Full (GPU):**
```
onnxruntime-gpu ≥1.16 (replaces onnxruntime)
CUDA ≥11.8
```

**Total package size:** ~50 MB (excluding models and databases)
**Model download:** ~800 MB (4 ontology models in ONNX format)

### 3.4 Dependency Management Risks

- **MMseqs2**: Not pip-installable. Requires conda or system install. Mitigate with: (a) check on import with helpful error message, (b) provide conda environment.yml, (c) Docker image with everything pre-installed.
- **FoldComp**: Has Python bindings via pip (`pip install foldcomp`). Low risk.
- **ONNX Runtime GPU**: CUDA version conflicts are common. Auto-detect CUDA version and warn if incompatible. Fall back to CPU transparently.

---

## 4. Interpretability

### 4.1 Multi-Layer Interpretability Framework

GradCAM alone is insufficient—research shows DeepFRI's GradCAM often highlights structurally stabilizing residues rather than functionally deterministic ones, and predictions can survive mutation of >60% of "important" residues. The interpretability system must combine multiple signals:

**Layer 1: Enhanced GradCAM with calibration**
- Compute GradCAM saliency maps for each predicted GO term
- Normalize per-residue scores to [0,1] range
- Apply sparsity filter: only report residues with score > 2σ above mean
- Cross-reference with known functional domains (Pfam/InterPro) to flag when GradCAM highlights non-functional regions

**Layer 2: Domain-level evidence**
- Map predicted GO terms to expected Pfam domains via InterPro GO-to-domain mappings
- Check if query protein contains expected domains (via HMMER hmmscan or InterProScan)
- Report concordance: "Predicted GO:0004252 (serine-type endopeptidase), supported by Pfam match to Trypsin domain (PF00089, E-value 1e-45)"
- Flag discordance: "Predicted GO:0004252 but no known protease domain detected — prediction may require experimental validation"

**Layer 3: Homolog-based evidence**
- Report the structural homolog used for contact map transfer
- Include: homolog ID, sequence identity, organism, known GO annotations of homolog
- If homolog has same GO annotation: "Prediction supported by homolog annotation"
- If homolog lacks annotation: "Novel prediction — no homolog evidence"

**Layer 4: Confidence stratification**
- Combine model score, GradCAM consistency, domain evidence, and homolog evidence into a composite confidence tier:
  - **High confidence**: Model score ≥0.5 AND domain match AND homolog evidence
  - **Medium confidence**: Model score ≥0.3 AND (domain match OR homolog evidence)
  - **Low confidence**: Model score ≥0.1, no supporting evidence
  - **Flag for review**: Model score ≥0.5 but contradictory evidence (e.g., wrong domain)

### 4.2 Output Format for Interpretability

```tsv
# results_annotated.tsv
protein_id  go_term      go_name                    score  confidence  mode  homolog_id  identity  domain_evidence          gradcam_top_residues
UHGP_00001  GO:0004252   serine endopeptidase       0.82   HIGH        gcn   AF-P00761   0.67      PF00089 (1.2e-40)        S195,H57,D102
UHGP_00001  GO:0006508   proteolysis                0.71   MEDIUM      gcn   AF-P00761   0.67      PF00089 (1.2e-40)        S195,H57,D102
UHGP_00002  GO:0016787   hydrolase activity         0.45   LOW         cnn   -           -         -                        K45,D120,E89
```

### 4.3 Performance Impact of Interpretability

GradCAM computation adds overhead:
- ~50ms per protein per GO term on GPU
- ~200ms per protein per GO term on CPU
- For 200K proteins × 4 ontologies × avg 5 predictions = 4M GradCAM computations
- GPU: ~55 hours additional (prohibitive for full dataset)
- **Mitigation**: Only compute GradCAM for high-confidence predictions (score ≥0.5), reducing to ~20% of predictions → ~11 hours GPU, ~44 hours CPU
- Make `--saliency` opt-in, not default
- For batch runs, provide `--saliency-threshold 0.5` to control which predictions get saliency maps

---

## 5. Workflow Integration

### 5.1 Nextflow Module

```nextflow
process DEEPFRI_PREDICT {
    tag "$meta.id"
    container 'ghcr.io/deepfri-scale:latest'

    input:
    tuple val(meta), path(fasta)
    path database

    output:
    tuple val(meta), path("*.tsv"), emit: predictions
    tuple val(meta), path("*.gff3"), emit: gff, optional: true

    script:
    """
    deepfri-scale predict \
        -i ${fasta} \
        -o . \
        --database ${database} \
        --threads ${task.cpus} \
        --format tsv gff3
    """
}
```

### 5.2 Snakemake Rule

```python
rule deepfri_predict:
    input:
        fasta="results/prodigal/{sample}.faa"
    output:
        tsv="results/deepfri/{sample}_predictions.tsv",
        gff="results/deepfri/{sample}_predictions.gff3"
    params:
        db=config["deepfri_db"]
    threads: workflow.cores
    conda: "envs/deepfri-scale.yaml"
    shell:
        "deepfri-scale predict -i {input.fasta} -o results/deepfri/ "
        "--database {params.db} --threads {threads} --format tsv gff3"
```

### 5.3 Output Compatibility

- **TSV**: Compatible with standard Unix tools, pandas, R. Columns match EggNOG-mapper output conventions where possible.
- **GFF3**: Protein annotations as features on protein sequences. Enables visualization in genome browsers.
- **JSON**: Machine-readable structured output with full prediction metadata.
- **stdout streaming**: `--stream` flag outputs results line-by-line for pipe integration: `deepfri-scale predict -i proteins.fasta --stream | grep "GO:0004252"`

### 5.4 Integration with Existing Annotation Pipelines

Typical metagenomics workflow:
```
Raw reads → Assembly (MEGAHIT) → Gene calling (Prodigal) → Protein sequences
     → EggNOG-mapper (orthology-based annotation)
     → InterProScan (domain annotation)
     → deepfri-scale (structure-based deep learning annotation)  ← NEW
     → Merge annotations → Downstream analysis
```

**Merge utility:**
```bash
deepfri-scale merge \
    --deepfri results/deepfri/predictions.tsv \
    --eggnog results/eggnog/annotations.tsv \
    --interpro results/interpro/results.gff3 \
    -o results/merged_annotations.tsv
```

This produces a unified annotation table showing agreement/disagreement between methods, boosting confidence in concordant predictions.

---

## 6. Modularity and Extension Architecture

### 6.1 Plugin System for Future Features

```python
# src/deepfri_scale/plugins/base.py
from abc import ABC, abstractmethod

class FeaturePlugin(ABC):
    """Base class for feature augmentation plugins."""

    @abstractmethod
    def compute_features(self, protein_id: str, sequence: str) -> np.ndarray:
        """Return additional node features to concatenate with base features."""
        pass

    @abstractmethod
    def feature_dim(self) -> int:
        """Return dimensionality of additional features."""
        pass

# Future PPI plugin example:
class PPIPlugin(FeaturePlugin):
    """Augment predictions with protein-protein interaction context."""

    def compute_features(self, protein_id, sequence):
        # Look up interaction partners from STRING/IntAct
        # Compute interaction graph embeddings
        # Return per-residue PPI context features
        pass
```

### 6.2 Model Registry

Support multiple model versions and custom fine-tuned models:

```python
# Model registry supports versioned model management
deepfri-scale setup --model v1.0      # Original publication weights
deepfri-scale setup --model v1.1      # AlphaFold fine-tuned weights
deepfri-scale predict --model v1.1    # Select model version at runtime
```

### 6.3 Extension Points

The architecture supports future additions without core changes:
1. **New structure databases**: Add FoldComp database path to search chain
2. **Alternative contact map predictors**: Implement `ContactMapProvider` interface
3. **Custom GO subsets**: Filter predictions to domain-specific GO slim sets
4. **PPI features**: Plugin system (section 6.1) injects additional node features into GCN input
5. **New model architectures**: ONNX format is framework-agnostic; can swap GCN for GAT or other architectures

---

## 7. Testing and Validation

### 7.1 Unit Tests

| Component | Test Strategy | Coverage Target |
|-----------|--------------|----------------|
| Contact map extraction | Known PDB → expected matrix | 100% of extraction code |
| One-hot encoding | Edge cases: X, U, non-standard AA | All 26 channels |
| Batch padding/grouping | Variable-length sequences | Bin boundaries |
| ONNX inference | Compare ONNX vs TF outputs | Max absolute diff < 1e-5 |
| Checkpoint/resume | Kill mid-run, verify resume | All checkpoint fields |
| CLI argument parsing | All flag combinations | 100% of CLI paths |

### 7.2 Integration Tests

- **End-to-end small set**: 100 proteins from UHGP with known EggNOG annotations
  - Verify pipeline completes without error
  - Check output format validity
  - Confirm ≥70% concordance with EggNOG GO terms (matching published benchmark)
- **Hardware configurations**: Test on CPU-only, GPU, and memory-constrained (4 GB limit) environments
- **Database fallback**: Test with missing databases to verify graceful degradation to CNN mode

### 7.3 Validation Against Published Benchmarks

- **DeepFRI original paper**: Fmax = 0.545 (MF), 0.417 (BP), 0.614 (CC) on PDB test set
- **Metagenomic-DeepFRI paper**: 70% concordance with EggNOG on metagenomic gene catalog
- **UHGP validation**: Compare predictions on UHGP-50 proteins with existing Pfam/KEGG annotations from UHGG metadata
- **CAFA benchmark**: If time permits, evaluate on CAFA5 targets for standardized comparison

### 7.4 Regression Testing

- Golden test set of 50 proteins with expected outputs stored in version control
- CI pipeline runs predictions on golden set for every code change
- Alert if any prediction score changes by >0.01 (catches model loading bugs, preprocessing changes)

---

## 8. Resource Requirements and Performance Targets

### 8.1 Hardware Configurations

#### Minimal Configuration (Biologist's Laptop)
- **CPU**: 4 cores (Intel i5 / Apple M1)
- **RAM**: 8 GB minimum, 16 GB recommended
- **Disk**: 15 GB (models + SwissProt database)
- **GPU**: None
- **OS**: macOS, Linux, Windows (via WSL2)

**Performance on 200K proteins:**
| Phase | Time | Memory Peak |
|-------|------|------------|
| Setup (download models + DB) | 15 min | 2 GB |
| MMseqs2 search (SwissProt only) | 20 min | 4 GB |
| Contact map extraction | 1 hr | 2 GB |
| Inference (4 ontologies, batch=4) | 20 hr | 3 GB |
| **Total** | **~22 hr** | **4 GB peak** |

**Scalability ceiling on laptop:**
- Beyond 500K proteins, the 20+ hour inference time becomes impractical
- MMseqs2 memory limits preclude using AFDB Rep database
- No saliency computation feasible at scale

#### Recommended Configuration (Bioinformatics Workstation)
- **CPU**: 16 cores (AMD Ryzen 9 / Intel Xeon)
- **RAM**: 64 GB
- **Disk**: 200 GB SSD (full database stack)
- **GPU**: NVIDIA RTX 3090 / A100 (24-80 GB VRAM)

**Performance on 200K proteins:**
| Phase | Time | Memory Peak |
|-------|------|------------|
| MMseqs2 search (full DB stack) | 50 min | 50 GB |
| Contact map extraction | 15 min | 4 GB |
| Inference (4 ontologies, batch=64, GPU) | 30 min | 6 GB VRAM |
| Saliency (high-conf only, GPU) | 2 hr | 6 GB VRAM |
| **Total (without saliency)** | **~1.5 hr** | **50 GB peak** |
| **Total (with saliency)** | **~3.5 hr** | **50 GB peak** |

#### HPC Configuration (Cluster)
- Multiple GPU nodes
- Shared filesystem for databases
- Job scheduler (SLURM)

**Performance on 200K proteins:**
| Phase | Time | Notes |
|-------|------|-------|
| MMseqs2 search | 15 min | 64 cores, 256 GB RAM |
| Inference | 10 min | 4 GPUs, data-parallel |
| **Total** | **~30 min** | Array job across nodes |

### 8.2 Scaling Behavior Analysis

**Linear scaling region (up to ~1M proteins):**
- MMseqs2 search: O(N × D) where N = queries, D = database size. Linear in N.
- Inference: O(N × L²) where L = sequence length (due to contact map). Linear in N for fixed length distribution.
- Output I/O: O(N × G) where G = GO terms. Linear, but disk write becomes bottleneck >1M proteins.

**Scaling ceilings:**
| Component | Ceiling | Bottleneck | Mitigation |
|-----------|---------|-----------|------------|
| MMseqs2 search | ~10M queries | Memory for index | Chunk queries, search sequentially |
| Contact map memory | ~5000 residue proteins | L² matrix size | Sparse matrix representation for L>2000 |
| ONNX inference | GPU VRAM | Batch size × L² | Dynamic batch sizing based on L |
| Output files | ~50M predictions | Single-file I/O | Sharded output, one file per chunk |
| GradCAM | 4M computations | Per-prediction overhead | Threshold-gated, opt-in only |

### 8.3 Expected vs. Peak Load Behavior

**Expected load (UHGP 200K):**
- Average protein length: ~300 residues
- Contact map size: 300×300 = 360 KB per protein
- Total contact map working set: ~72 GB (stream, don't hold all in memory)
- Prediction output: ~400 MB TSV

**Peak load scenarios:**
| Scenario | Impact | Handling |
|----------|--------|---------|
| Proteins >2000 residues (rare in UHGP, <0.1%) | Contact map 2000×2000 = 16 MB, batch of 64 = 1 GB | Reduce batch size dynamically for long proteins |
| All proteins hit CNN fallback (no structural matches) | 3x faster inference but lower quality | Warn user, suggest larger database |
| Concurrent users on shared HPC | Database I/O contention | Read-only database access, no locking needed |
| Memory pressure during MMseqs2 | OOM kill | Pre-check available RAM, warn before starting |

### 8.4 Missing Benchmarks That Should Be Collected

Before production deployment, the following benchmarks must be empirically measured:

1. **ONNX vs. TensorFlow accuracy parity**: Verify prediction scores match within tolerance after conversion. Metagenomic-DeepFRI reports this works, but must be validated for all 4 ontology models.
2. **ESM-2 contact map quality impact**: Measure GCN accuracy using ESM-2 predicted contact maps vs. AlphaFold contact maps on a test set of 1000 proteins with known annotations. This determines whether Tier 2 is worth the ESM-2 compute cost.
3. **FP16/INT8 quantization accuracy**: Measure Fmax degradation from quantization. If >2% Fmax drop, keep FP32.
4. **Actual throughput on UHGP**: The estimates above are extrapolated from small benchmarks. A real pilot on 10K UHGP proteins must validate timing.
5. **Memory profiling under batch inference**: Identify whether Python garbage collection causes latency spikes during long runs.
6. **Cold start time**: How long from `pip install` to first prediction? Target: <5 minutes (excluding database download).

---

## 9. Implementation Sequencing

### Phase 1: Core Pipeline (Weeks 1-3)
**Dependencies: None**
1. ONNX model conversion and validation (verify accuracy parity)
2. Batch inference engine with length-binning
3. MMseqs2 + FoldComp integration for contact map transfer
4. Basic CLI with `predict` command
5. TSV output format

### Phase 2: Scalability (Weeks 3-5)
**Dependencies: Phase 1 complete**
1. Checkpointing and resume
2. Memory-aware auto-configuration
3. Dynamic batch sizing for variable-length proteins
4. Progress reporting (tqdm-based)
5. ESM-2 contact map prediction (Tier 2)

### Phase 3: Interpretability & Integration (Weeks 5-7)
**Dependencies: Phase 1 complete, Phase 2 in progress**
1. GradCAM saliency computation (threshold-gated)
2. Domain evidence layer (Pfam/InterPro cross-reference)
3. Confidence stratification (HIGH/MEDIUM/LOW)
4. GFF3 output format
5. Nextflow and Snakemake modules
6. Annotation merge utility

### Phase 4: Packaging & Validation (Weeks 7-9)
**Dependencies: Phases 1-3 complete**
1. PyPI package with `pyproject.toml`
2. Docker/Singularity containers
3. Conda recipe
4. Full test suite (unit + integration + golden set)
5. UHGP 200K pilot run and benchmark collection
6. Documentation and tutorials

### Phase 5: Extensions (Post-launch)
**Dependencies: Phase 4 complete**
1. Plugin system for PPI features
2. INT8 quantization for CPU optimization
3. Multi-GPU data-parallel inference
4. Web API for small-scale remote access
5. CAFA benchmark evaluation

---

## 10. Risk Assessment

| Risk | Probability | Impact | Mitigation |
|------|------------|--------|------------|
| ONNX conversion fails for custom layers (MultiGraphConv, SumPooling) | Medium | High | Pre-implement custom ONNX ops; fallback to TF-Lite |
| MMseqs2 installation friction on Windows/macOS | High | Medium | Docker as primary distribution; conda as secondary |
| ESM-2 contact maps degrade GCN accuracy | Medium | Medium | Benchmark before committing; CNN fallback always available |
| FoldComp database format changes | Low | Medium | Pin FoldComp version; abstract database access |
| UHGP proteins too divergent for structural homology | Medium | Low | CNN mode provides baseline; ESM-2 Tier 2 as bridge |
| GPU memory fragmentation in long runs | Low | Medium | Periodic ONNX session restart every 50K proteins |
