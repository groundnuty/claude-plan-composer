# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

### Executive Summary

This plan transforms DeepFRI from a single-protein analysis tool into a metagenomics-scale annotation pipeline capable of processing 200K+ proteins from the UHGP catalog. The design prioritizes learnability (biologists can adopt it in minutes), operability (robust batch processing with checkpointing), and error protection (graceful fallbacks, input validation, and clear diagnostics). The architecture introduces a tiered structure resolution strategy, batch-optimized inference, an intuitive CLI, biologically meaningful interpretability reports, and seamless integration with existing annotation workflows.

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 The Core Problem

DeepFRI's GCN requires a protein contact map (adjacency matrix derived from Cα-Cα distances < 10 Å). For metagenomic proteins, experimentally determined structures are rare — the UHGP catalog contains millions of protein sequences, the vast majority without PDB entries. Computing AlphaFold2 structures for 200K proteins is feasible but expensive (~30 GPU-hours per protein for full AF2).

### 1.2 Tiered Structure Resolution Strategy

Implement a four-tier cascade that maximizes structural coverage while minimizing compute cost:

**Tier 1: Known Structure Lookup (seconds per protein)**
- Query each protein sequence against PDB and AlphaFold Database (AFDB) using MMseqs2 sequence search
- Accept hits at ≥90% sequence identity and ≥80% coverage
- Extract contact maps from matched structures
- Expected coverage: ~15-25% of UHGP proteins have close AFDB homologs

**Tier 2: Structural Homology via Foldseek (seconds per protein)**
- For proteins without direct sequence matches, use Foldseek's 3Di structural alphabet to search AFDB/PDB for structural analogs
- This captures remote homologs undetectable by sequence search
- Transfer contact maps from the best structural alignment
- Foldseek processes ~1M queries/hour on a single CPU, making it viable for 200K proteins
- Expected additional coverage: ~20-30%

**Tier 3: Fast Structure Prediction via ESMFold (seconds per protein)**
- For remaining proteins, use ESMFold — a single-sequence structure predictor
- ESMFold requires no MSA computation, producing structures in ~1-3 seconds per protein on GPU
- Filter predictions by pLDDT confidence (accept ≥70 mean pLDDT)
- On a single A100 GPU: ~200K proteins in ~2-7 days
- On CPU: ~10-30 seconds per protein, feasible for smaller batches
- Expected additional coverage: ~40-50%

**Tier 4: Sequence-Only CNN Fallback (milliseconds per protein)**
- DeepFRI already includes a CNN-only mode that uses LSTM language model embeddings without contact maps
- For proteins where no structure can be obtained or predicted with sufficient confidence
- Lower accuracy than GCN mode, but provides predictions for every input protein
- Expected usage: ~5-15% of proteins

### 1.3 Tier Selection Logic

```
for each protein:
    if found_in_structure_db(seq, identity≥90%, coverage≥80%):
        use Tier 1 → GCN mode with transferred contact map
    elif foldseek_hit(seq, TMscore≥0.5):
        use Tier 2 → GCN mode with aligned contact map
    elif esmfold_predict(seq, pLDDT≥70):
        use Tier 3 → GCN mode with predicted contact map
    else:
        use Tier 4 → CNN sequence-only mode
```

### 1.4 Error Protection in Tier Selection

- **Confidence tracking**: Each prediction is tagged with the tier used and corresponding confidence metric (sequence identity, TM-score, pLDDT, or "sequence-only")
- **User override**: CLI flags allow forcing a specific tier (e.g., `--structure-source esmfold-only` for consistency)
- **Automatic validation**: Contact maps are sanity-checked (matrix symmetry, reasonable density, sequence length match) before GCN inference
- **Fallback guarantee**: If any tier fails (e.g., ESMFold OOM), the pipeline automatically falls back to the next tier rather than crashing

---

## 2. Strategies for Leveraging Protein Structures for Novel Microbial Targets

### 2.1 Pre-built Structure Database

Build and distribute a curated structure database optimized for gut microbiome proteins:

- **Source**: AFDB clusters representative of known gut microbial species (from UHGG catalog species)
- **Format**: Pre-computed contact maps stored as sparse matrices in compressed HDF5
- **Index**: MMseqs2 sequence database + Foldseek 3Di index for rapid lookup
- **Size estimate**: ~50-100 GB for representative structures covering UHGG species

### 2.2 Alignment-Based Contact Map Transfer

For Tier 2, implement a robust contact map transfer pipeline:

1. Align query to template using Foldseek structural alignment
2. Map residue correspondence from the alignment
3. Extract the contact map submatrix for aligned regions
4. Fill gaps with predicted contacts from the LSTM embedding (hybrid approach)
5. Validate transferred map density against expected values for the protein length

### 2.3 Community-Contributed Structure Databases

Design the database system to be pluggable:
- Standard database format specification (HDF5 schema + MMseqs2/Foldseek index)
- CLI command to register additional structure databases: `deepfri-scale db add /path/to/custom_db`
- Support for environment-specific databases (ocean, soil, clinical isolates)

---

## 3. Inference Optimization for Processing 200K+ Proteins

### 3.1 Current Bottlenecks (from codebase analysis)

The original `Predictor` class processes proteins one at a time:
- Model is loaded per-ontology, per-protein-set (4 models × N batches)
- Contact maps are computed on-the-fly from PDB files via BioPython
- No GPU batching — each protein is a separate `model.predict()` call
- TensorFlow 2.3 with eager execution overhead

### 3.2 Batch Processing Architecture

**Pre-computation phase** (parallelizable):
- Stage 1: Structure resolution for all proteins (Tiers 1-4) — store contact maps in shared HDF5
- Stage 2: Sequence encoding via LSTM language model — batch encode all sequences
- These stages run in parallel across CPU cores using Python multiprocessing

**Inference phase** (GPU-optimized):
- Load all 4 ontology models once into GPU memory
- Dynamic batching: group proteins by sequence length (±10% buckets) to minimize padding
- Batch size auto-tuning: start at 32, increase until GPU memory is 80% utilized
- Use `tf.data.Dataset` pipeline with prefetching for continuous GPU utilization

### 3.3 Checkpointing and Resume

- Write completed predictions to output file incrementally (every N proteins or every M minutes)
- Maintain a checkpoint file listing processed protein IDs
- On restart, skip already-processed proteins: `deepfri-scale predict --resume`
- This is critical for 200K protein runs that may take hours/days

### 3.4 Parallelism Strategy

**CPU-only mode (laptop)**:
- Process proteins sequentially with structure lookup parallelized across cores
- Estimate: ~500-1000 proteins/hour (CNN mode), ~100-200 proteins/hour (with ESMFold)

**GPU mode (workstation/HPC)**:
- Structure resolution on CPU threads while GPU runs inference
- Multiple GPU support via simple data-parallel splitting (chunk input, merge output)
- Estimate: ~5,000-10,000 proteins/hour on single A100

**HPC/cluster mode**:
- SLURM job array support: `deepfri-scale predict --array-index $SLURM_ARRAY_TASK_ID --array-total 100`
- Each job processes 1/N of the input; final merge step combines outputs
- No shared filesystem required beyond input/output directories

### 3.5 Memory Management

- Lazy loading of contact maps (memory-map HDF5 files)
- Protein length limit with clear error message (default: 1500 residues, configurable)
- Automatic garbage collection between batches
- GPU memory monitoring with automatic batch size reduction on OOM

### 3.6 Performance Targets

| Configuration | Hardware | 200K Proteins | Per-protein |
|---|---|---|---|
| Minimal (CPU, seq-only) | Laptop, 8GB RAM | ~8-16 hours | ~200-400ms |
| Minimal (CPU, with structures) | Laptop, 16GB RAM | ~2-4 days | ~1-2s |
| Standard (GPU, with ESMFold) | 1× A100, 64GB RAM | ~20-40 hours | ~400-700ms |
| Full (multi-GPU) | 4× A100, 256GB RAM | ~5-10 hours | ~100-200ms |

---

## 4. CLI and Packaging Design

### 4.1 Design Principles

Target user persona: a microbiome researcher who uses EggNOG-mapper and is comfortable with `conda install && emapper.py -i proteins.faa`. The tool must feel immediately familiar.

### 4.2 Installation

```bash
# Primary installation — single command, all dependencies resolved
pip install deepfri-scale

# For GPU acceleration
pip install deepfri-scale[gpu]

# For structure prediction (includes ESMFold)
pip install deepfri-scale[structures]

# Everything
pip install deepfri-scale[all]

# Conda alternative (preferred for biologists)
conda install -c bioconda deepfri-scale
```

**Post-install setup** — download models and databases:
```bash
# Guided setup with interactive prompts and progress bars
deepfri-scale setup

# Non-interactive for scripting
deepfri-scale setup --db-path /data/deepfri_db --accept-license
```

### 4.3 Core CLI Commands

**The 80% use case — a single command:**
```bash
# Annotate proteins from a FASTA file
deepfri-scale predict -i proteins.faa -o results/

# That's it. Sensible defaults handle everything else.
```

**Common options:**
```bash
deepfri-scale predict \
    -i proteins.faa \              # Input FASTA (required)
    -o results/ \                  # Output directory (required)
    --ontology mf,bp,cc,ec \       # Which ontologies (default: all)
    --threads 8 \                  # CPU threads (default: auto)
    --device gpu \                 # gpu/cpu (default: auto-detect)
    --structure-source auto \      # auto/lookup/esmfold/sequence-only
    --confidence-threshold 0.5 \   # Min prediction score (default: 0.3)
    --resume                       # Resume interrupted run
```

**Database management:**
```bash
deepfri-scale db status           # Show installed databases and models
deepfri-scale db update           # Update to latest databases
deepfri-scale db add /path/to/db  # Register custom structure database
```

**Diagnostics:**
```bash
deepfri-scale doctor              # Check installation, GPU, databases
deepfri-scale benchmark           # Run quick benchmark on test proteins
```

### 4.4 Learnability Features

- **`deepfri-scale --help`**: Concise help with the most common usage at the top, advanced options below
- **`deepfri-scale doctor`**: Pre-flight check that validates GPU drivers, database paths, model files, and available memory — run this first
- **`deepfri-scale predict --dry-run`**: Show what would happen without executing — protein count, estimated time, disk space needed
- **Progressive disclosure**: Simple defaults for beginners; expert flags for power users (e.g., `--batch-size`, `--max-length`, `--foldseek-evalue`)
- **Colored terminal output**: Green = success, yellow = warning (e.g., "falling back to sequence-only mode"), red = error
- **Progress bar**: Shows proteins processed, current tier, ETA, and throughput (proteins/min)

### 4.5 Error Protection

- **Input validation**: Check FASTA format, detect non-standard amino acids, warn about sequences >1500 residues
- **Clear error messages**: Not "ValueError: shape mismatch" but "Error: Protein 'seq_42391' has 2847 residues, which exceeds the maximum length of 1500. Use --max-length 3000 to override, but this requires >16GB GPU memory."
- **Graceful degradation**: If GPU fails mid-run, offer to continue on CPU; if ESMFold fails, fall back to sequence-only
- **Output validation**: Warn if >50% of predictions are low-confidence (may indicate input quality issues)

### 4.6 Output Format

```
results/
├── predictions.tsv                    # Main results (EggNOG-mapper compatible format)
├── predictions_detailed.json          # Full results with all scores
├── saliency_maps/                     # Per-protein interpretability (optional)
│   ├── protein_001_saliency.json
│   └── ...
├── summary.html                       # Visual summary report
├── run_log.txt                        # Reproducibility log (command, versions, parameters)
└── checkpoint.json                    # For resume capability
```

**TSV output format** (familiar to biologists):
```
#protein_id    GO_term    GO_name    score    tier    confidence_metric    ontology
UHGP_001       GO:0003824 catalytic  0.92     tier1   seq_id=0.97         MF
UHGP_001       GO:0016787 hydrolase  0.87     tier1   seq_id=0.97         MF
UHGP_002       GO:0005524 ATP_bind   0.71     tier3   pLDDT=82.3          MF
```

---

## 5. Interpretability: Making GCN Predictions Biologically Meaningful

### 5.1 The Trust Problem

Biologists rightfully distrust opaque AI predictions. A GO term with a score of 0.85 is meaningless without context. The interpretability strategy must answer: *"Why does the model think this protein is a hydrolase, and how can I verify that?"*

### 5.2 Multi-Level Interpretability

**Level 1: Prediction Confidence Context (always provided)**
- Raw prediction score + calibrated confidence (map raw scores to empirical precision/recall)
- Structure resolution tier and associated quality metric
- Comparison: "This prediction is based on a structure with pLDDT=85, comparable to X-ray quality"
- Number of training proteins with the same GO term (rare terms get a warning)

**Level 2: Residue-Level Saliency Maps (on request, via `--saliency`)**

DeepFRI already implements GradCAM for generating residue-level importance scores. Extend this:

- **Functional residue identification**: Highlight top-N residues driving each GO term prediction
- **Domain mapping**: Cross-reference salient residues with Pfam/InterPro domain annotations
- **Active site alignment**: For enzyme predictions (EC numbers), align salient residues against known catalytic residues from the Catalytic Site Atlas
- **Conservation context**: Show whether salient residues are evolutionarily conserved (from LSTM language model attention patterns)

**Level 3: Visual Interpretability Report (via `--report`)**
- HTML report with interactive visualizations per protein
- Saliency heatmap overlaid on the protein sequence (like a genome browser track)
- 3D structure viewer (NGL/Mol*) with salient residues highlighted, if structure is available
- GO term hierarchy showing which parent/child terms were also predicted
- Comparison panel: nearest annotated protein in training set and their shared features

### 5.3 Biological Verification Hooks

Each prediction includes actionable verification suggestions:

```
Prediction: GO:0016787 (hydrolase activity), score=0.87
Key residues: D45, H67, S123 (catalytic triad pattern)
Verification:
  - These residues match the Ser-His-Asp catalytic triad common in serine hydrolases
  - Pfam domain PF00135 (carboxylesterase) detected at positions 20-180
  - Closest characterized homolog: UniProt P23141 (liver carboxylesterase), 43% identity
  - Suggested experiment: Site-directed mutagenesis of S123 should abolish activity
```

### 5.4 Batch Interpretability Summary

For 200K proteins, per-protein reports are impractical. Provide aggregate interpretability:

- **GO term enrichment**: Which functions are overrepresented in this metagenome vs. background?
- **Confidence distribution**: Histogram of prediction scores per ontology
- **Tier breakdown**: What fraction used structures vs. sequence-only?
- **Novel function candidates**: Proteins with high-confidence predictions but no detectable homologs — potential novel enzymes
- **Functional diversity metrics**: Shannon diversity of GO terms across the sample

---

## 6. Integration with Existing Bioinformatics Annotation Workflows

### 6.1 Compatibility with Standard Formats

**Input compatibility:**
- Standard FASTA files (same as EggNOG-mapper, InterProScan, HUMAnN)
- Optional: pre-computed structures in PDB/mmCIF format
- Optional: pre-computed MSAs (for future AlphaFold2 integration)

**Output compatibility:**
- TSV output with GO terms in the same column format as EggNOG-mapper
- GFF3 output for genome browser integration
- GAF (GO Annotation Format) for compatibility with GO enrichment tools (GOATOOLS, topGO)
- JSON output for programmatic access

### 6.2 Workflow Engine Integration

**Nextflow module:**
```nextflow
process deepfri_annotate {
    container 'quay.io/biocontainers/deepfri-scale:latest'

    input:
    path proteins_fasta

    output:
    path "predictions.tsv", emit: annotations
    path "predictions_detailed.json", emit: detailed

    script:
    """
    deepfri-scale predict -i ${proteins_fasta} -o . --threads ${task.cpus}
    """
}
```

**Snakemake rule:**
```python
rule deepfri_annotate:
    input: "proteins/{sample}.faa"
    output: "annotations/{sample}_predictions.tsv"
    threads: 8
    shell: "deepfri-scale predict -i {input} -o annotations/{wildcards.sample} --threads {threads}"
```

### 6.3 Docker/Singularity Containers

- Docker image with all dependencies (CPU and GPU variants)
- Singularity/Apptainer image for HPC environments where Docker is unavailable
- Container includes models but not databases (mount external volume for databases)
- `deepfri-scale` command available directly in container without activation steps

### 6.4 Pipeline Integration Patterns

**Pattern 1: Post-gene-prediction annotation**
```
Prodigal → proteins.faa → deepfri-scale → predictions.tsv
                        → eggnog-mapper → annotations.tsv
                                        → merge_annotations.py → combined.tsv
```

**Pattern 2: Complementary to sequence-based methods**
```
Input proteins → EggNOG-mapper (fast, broad)
              → deepfri-scale  (structure-aware, deep)
              → Merge: use deepfri-scale for "hypothetical proteins" that EggNOG couldn't annotate
```

**Pattern 3: Quality-tiered annotation**
```
deepfri-scale predict → high-confidence (>0.7): accept
                      → medium-confidence (0.3-0.7): cross-validate with EggNOG
                      → low-confidence (<0.3): flag for manual review
```

### 6.5 Python API for Programmatic Use

```python
from deepfri_scale import Predictor

predictor = Predictor(device="auto", ontology=["mf", "bp"])
results = predictor.predict_fasta("proteins.faa")

for protein_id, predictions in results.items():
    for pred in predictions:
        print(f"{protein_id}\t{pred.go_term}\t{pred.score}\t{pred.tier}")
```

---

## 7. Modularity: Supporting Future Extensions

### 7.1 Plugin Architecture

Design the system as composable components:

```
┌─────────────────────────────────────────────────┐
│                    CLI Layer                      │
├─────────────────────────────────────────────────┤
│               Pipeline Orchestrator              │
├──────────┬──────────┬──────────┬────────────────┤
│ Structure│ Sequence │ Inference│ Interpretability│
│ Resolver │ Encoder  │ Engine   │ Engine          │
├──────────┴──────────┴──────────┴────────────────┤
│              Data Layer (HDF5/SQLite)            │
└─────────────────────────────────────────────────┘
```

**Structure Resolver** — pluggable backends:
- `StructureLookup` (Tier 1: database search)
- `FoldseekResolver` (Tier 2: structural homology)
- `ESMFoldResolver` (Tier 3: de novo prediction)
- Future: `AlphaFold3Resolver`, `RosettaFoldResolver`

**Sequence Encoder** — swappable language models:
- `LSTMEncoder` (original DeepFRI LSTM)
- Future: `ESM2Encoder` (replace LSTM with ESM-2 embeddings for higher accuracy)
- Future: `ProtTransEncoder`

**Inference Engine** — backend-agnostic:
- `TensorFlowEngine` (original)
- Future: `ONNXEngine` (for portability and optimization)
- Future: `PyTorchEngine` (if model is retrained)

### 7.2 Protein-Protein Interaction Extension Point

The architecture explicitly supports future PPI features:

- **Graph construction**: Contact maps are already adjacency matrices; PPI networks are graphs of the same type
- **Multi-protein graphs**: Extend the adjacency matrix to include inter-protein contacts from complex structures
- **Input format**: Accept paired FASTA entries or complex PDB files
- **Extension interface**:
  ```python
  class PPIGraphBuilder(GraphBuilder):
      def build_graph(self, protein_a, protein_b, complex_structure=None):
          # Build combined contact graph with inter-chain edges
          ...
  ```

### 7.3 Model Versioning

- Models stored in versioned directories (`models/v1.0/`, `models/v2.0/`)
- Model metadata includes training data version, GO ontology version, performance metrics
- CLI reports model version in output for reproducibility
- `deepfri-scale model list` shows available models; `deepfri-scale model use v2.0` switches

---

## 8. Testing and Validation Approach

### 8.1 Correctness Validation

**Regression tests against original DeepFRI:**
- Run original DeepFRI on 100 well-characterized proteins with known structures
- Run the scaled pipeline on the same proteins
- Assert: GCN predictions match within ε=0.01 (numerical precision of batching)
- This validates that batching and optimization don't alter model behavior

**Tier equivalence testing:**
- For proteins with known structures: compare Tier 1 (lookup) vs. Tier 3 (ESMFold) predictions
- Quantify prediction degradation from approximate structures
- Establish and document acceptable degradation thresholds

### 8.2 Biological Validation

**Benchmark against curated datasets:**
- CAFA (Critical Assessment of Functional Annotation) benchmark proteins
- SwissProt proteins with experimental GO annotations (GOA database)
- Metrics: Fmax, Smin, AUPR per ontology — standard CAFA metrics

**Cross-validation with EggNOG-mapper:**
- Run both tools on UHGP subset
- Compare agreement rates on proteins annotated by both
- Analyze proteins where predictions diverge — these are biologically interesting

**Wet-lab validation candidates:**
- Identify top-10 novel function predictions with highest confidence
- Cross-reference with published experimental data if available
- Document as case studies in tool documentation

### 8.3 Performance Testing

- **Throughput benchmark**: Process 1K, 10K, 100K, 200K proteins — measure linear scaling
- **Memory profiling**: Track peak memory per batch size across hardware configurations
- **Checkpoint/resume test**: Kill process at 50% completion, verify clean resume
- **Adversarial inputs**: Sequences with non-standard characters, extreme lengths (1 residue, 5000 residues), corrupt FASTA

### 8.4 Usability Testing

- **First-use test**: Give the tool to 3 microbiome researchers unfamiliar with it. Measure time from `pip install` to first successful 100-protein annotation. Target: <15 minutes
- **Error recovery test**: Introduce common mistakes (wrong file format, missing database, no GPU) — verify error messages are actionable
- **Documentation review**: Every error message links to a troubleshooting section

### 8.5 Continuous Integration

```
CI Pipeline:
├── Unit tests (model loading, contact map parsing, CLI argument validation)
├── Integration tests (end-to-end 10-protein runs for each tier)
├── Regression tests (compare against reference outputs)
├── Memory tests (ensure no leaks in batch processing)
└── Container build tests (Docker/Singularity builds successfully)
```

---

## 9. Resource Requirements and Performance Targets

### 9.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|---|---|
| CPU | Any modern x86_64 or ARM64 (M1/M2) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 5 GB (models) + 50 GB (structure database, optional) |
| GPU | Not required |
| OS | Linux, macOS, Windows (WSL2) |
| Python | 3.9+ |

**Performance on minimal hardware:**
- Sequence-only mode: ~500-1K proteins/hour
- With structure lookup (database pre-downloaded): ~200-500 proteins/hour
- 200K proteins: 8-40 hours depending on mode
- ESMFold on CPU is slow (~30s/protein) — recommend structure lookup instead

**Operational guidance for laptop users:**
- Default to `--structure-source lookup` (skip ESMFold on CPU)
- Use `--threads auto` (leaves 2 cores for system responsiveness)
- `--dry-run` shows estimated time and disk usage before committing
- Background-friendly: low CPU priority option (`--nice`)

### 9.2 Full Configuration (Workstation/HPC)

| Resource | Requirement |
|---|---|
| CPU | 16+ cores |
| RAM | 64 GB+ |
| Disk | 200 GB (models + databases + intermediate structures) |
| GPU | 1-4× NVIDIA A100/V100/A6000 (16+ GB VRAM) |
| Network | Optional, for database downloads |

**Performance on full hardware:**
- Batch GCN inference: ~5,000-10,000 proteins/hour per GPU
- ESMFold structure prediction: ~1,000-3,000 proteins/hour per GPU
- 200K proteins end-to-end: ~5-10 hours (4× A100)
- Peak GPU memory: ~8-12 GB per model at batch_size=32

### 9.3 HPC/Cloud Configuration

| Resource | Recommendation |
|---|---|
| Job scheduler | SLURM, PBS, LSF |
| Container runtime | Singularity/Apptainer |
| Storage | Shared filesystem (Lustre/GPFS) for databases; local SSD for intermediates |
| GPU partition | Request 1 GPU per job, scale via job arrays |

**SLURM integration:**
```bash
# Submit as job array — each task handles a chunk
sbatch --array=0-99 --gres=gpu:1 --mem=32G --time=4:00:00 \
    deepfri-scale predict -i proteins.faa -o results/ \
    --array-index $SLURM_ARRAY_TASK_ID --array-total 100
```

### 9.4 Cost Estimates (Cloud)

| Provider | Instance | 200K Proteins | Approx. Cost |
|---|---|---|---|
| AWS | g5.xlarge (A10G) | ~20 hours | ~$25 |
| AWS | p4d.24xlarge (8×A100) | ~3 hours | ~$100 |
| GCP | a2-highgpu-1g (A100) | ~10 hours | ~$40 |
| CPU-only | c5.4xlarge | ~3 days | ~$35 |

---

## 10. Implementation Roadmap

### Phase 1: Core Pipeline (Weeks 1-4)
- Batch inference engine with dynamic batching and checkpointing
- Tier 1 (structure lookup) and Tier 4 (sequence-only) modes
- Basic CLI with `predict` command
- TSV/JSON output formats
- Unit and regression tests

### Phase 2: Structure Resolution (Weeks 5-8)
- Tier 2 (Foldseek) integration with contact map transfer
- Tier 3 (ESMFold) integration
- Structure database builder and manager
- `setup` and `db` CLI commands
- Pre-built UHGG/gut microbiome structure database

### Phase 3: Usability and Interpretability (Weeks 9-12)
- `doctor` diagnostic command
- Saliency map generation (GradCAM extension)
- HTML interpretability reports
- Progress bars, colored output, actionable error messages
- Dry-run mode, resume capability
- Documentation and tutorials

### Phase 4: Integration and Distribution (Weeks 13-16)
- Docker/Singularity containers
- Nextflow/Snakemake modules
- Conda/BioConda package
- Python API
- SLURM job array support
- UHGP 200K benchmark publication-ready results
- Usability testing with target users

### Phase 5: Extensions (Post-launch)
- ESM-2 encoder integration (replace LSTM)
- ONNX model export for inference optimization
- PPI graph extension
- Community structure database contributions
- CAFA benchmark submission

---

## 11. Learnability, Operability, and Error Protection Assessment

### 11.1 Learnability

| Aspect | Design Decision | Rationale |
|---|---|---|
| First command | `deepfri-scale predict -i proteins.faa -o results/` | Mirrors EggNOG-mapper's `-i`/`-o` pattern |
| Defaults | All optional flags have sensible defaults | User doesn't need to understand tiers, batch sizes, or thresholds |
| Discovery | `--help` shows common usage first | Progressive disclosure: simple → advanced |
| Onboarding | `deepfri-scale doctor` verifies setup | Catches 90% of first-run problems |
| Dry run | `--dry-run` shows plan before execution | Builds confidence without commitment |
| Examples | Built-in test data: `deepfri-scale benchmark` | Immediate success experience |

**Learning curve target**: A researcher who has used EggNOG-mapper should be able to produce their first results within 15 minutes of installation.

### 11.2 Operability

| Aspect | Design Decision | Rationale |
|---|---|---|
| Progress | Real-time progress bar with ETA | Long runs (hours) need feedback |
| Logging | Structured log file with timestamps | Post-hoc debugging |
| Checkpointing | Automatic, every 1000 proteins | Recover from crashes without re-running |
| Resume | `--resume` flag | Essential for multi-day runs |
| Resource monitoring | Memory/GPU utilization in log | Diagnose performance issues |
| Reproducibility | `run_log.txt` captures full configuration | Exact reproduction of any run |

### 11.3 Error Protection

| Error Class | Protection | Recovery |
|---|---|---|
| Invalid FASTA | Validate on load, report line numbers | "Line 4523: sequence contains invalid character 'X'. Use --allow-nonstandard to include." |
| Missing database | Check at startup, not mid-run | `deepfri-scale setup` with download instructions |
| GPU OOM | Catch OOM, halve batch size, retry | Automatic — logged as warning |
| Corrupt structure | Validate contact map geometry | Skip protein, log warning, continue |
| Disk full | Check available space in `--dry-run` | "Error: predicted output size is 2.3 GB but only 500 MB available in /results/" |
| Network failure | All operations work offline after setup | Database/models are local; no runtime network calls |
| Process killed | Checkpoint enables clean resume | `--resume` picks up from last checkpoint |
| Wrong ontology | Validate `--ontology` flag values | "Invalid ontology 'molecular_function'. Did you mean 'mf'?" |

### 11.4 Defensive Defaults

- `--max-length 1500`: Prevents OOM from unusually long proteins (user can override)
- `--threads auto`: Uses N-2 cores (leaves system responsive)
- `--batch-size auto`: Starts conservative, scales up if GPU memory allows
- `--confidence-threshold 0.3`: Filters noise by default (adjustable)
- Output directory must not contain previous results unless `--overwrite` or `--resume` is specified (prevents accidental data loss)
