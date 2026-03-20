# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

### Executive Summary

This plan transforms DeepFRI from a single-protein analysis tool into a production-grade metagenomics annotation pipeline capable of processing 200K+ proteins from the UHGP catalog. The design prioritizes three user-experience pillars: **learnability** (a biologist can start annotating in under 10 minutes), **operability** (the tool runs reliably from laptop to HPC), and **error-protection** (the system prevents, detects, and recovers from common mistakes automatically).

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 The Structure Gap Problem

DeepFRI's GCN requires a protein contact map (Cα distance matrix, 10Å cutoff, shape `(1, L, L)`) and sequence features (shape `(1, L, 26)`). At metagenomics scale, the vast majority of query proteins lack experimentally determined or AlphaFold-predicted structures. Of the ~170M proteins in UHGP-100, fewer than 5% have structures in any database.

### 1.2 Three-Tier Structure Resolution Strategy

The pipeline resolves structures through a tiered approach, ordered by cost and latency:

**Tier 1: Pre-computed Structure Lookup (target: ~30% of queries)**

- Build a local index of AlphaFold Database (AFDB) structures mapped to UniProt accessions. The AFDB contains >200M predicted structures. Download only the UHGP-relevant subset by cross-referencing UHGP protein accessions against UniProt mappings.
- Store contact maps as sparse matrices in HDF5 format (typical compression: 20:1 vs dense NPZ). A 500-residue protein's contact map compresses from ~1MB dense to ~50KB sparse.
- **Lookup time**: <1ms per protein via in-memory hash index of UniProt → HDF5 offset.

**Tier 2: Homology-Based Contact Map Transfer via MMseqs2 (target: ~60% of queries)**

- For proteins without direct structure matches, use MMseqs2 to find the closest homolog with a known structure.
- **Database**: Build an MMseqs2 sequence database from all proteins with structures in AFDB + PDB. This is a one-time index build (~2 hours for 200M sequences on 16 cores).
- **Search**: MMseqs2 `easy-search` with `--sensitivity 7.5 -e 1e-3 --min-seq-id 0.3` to find homologs above 30% sequence identity (the twilight zone threshold for reliable contact transfer).
- **Contact map transfer**: For each hit above threshold, extract the known structure's contact map and align it to the query sequence using the MMseqs2 alignment. Residue positions are mapped via the pairwise alignment; unaligned positions get no contacts (conservative approach).
- **Confidence scoring**: Assign a structure confidence score based on: (a) sequence identity to template, (b) alignment coverage, (c) template's pLDDT score if from AFDB. This score is propagated to the final output so users can filter by structural reliability.
- **Performance**: MMseqs2 searches 200K queries against 200M targets in ~30 minutes on 16 CPU cores.

**Tier 3: Sequence-Only Fallback via Predicted Contact Maps (target: ~10% of queries)**

- For proteins with no detectable homolog (remote orphans common in environmental metagenomes), use ESM-2 attention-based contact prediction.
- ESM-2's attention maps encode residue-residue contact information. The `esm.pretrained.esm2_t33_650M_UR50D()` model's attention heads can be symmetrized and APC-corrected to produce contact probability maps with ~0.52 long-range precision.
- **Implementation**: Extract attention maps from ESM-2 (650M parameter variant), apply the contact prediction head, threshold at 0.5 probability, and convert to binary contact maps in DeepFRI's expected format.
- **Batch processing**: ESM-2 inference on GPU processes ~500 proteins/minute for average-length sequences (~300 residues). For 20K orphan proteins, this takes ~40 minutes on a single GPU.
- **CPU fallback**: Use ESM-2 8M variant for laptop users — 50× faster, contact precision drops from 0.52 to 0.17, but still provides signal for the GCN.
- **Flagging**: All Tier 3 predictions carry a `structure_source: predicted_contacts` label and reduced confidence multiplier (0.7×) in the output.

### 1.3 Tier Selection Logic

```
for each protein:
    if UniProt accession in AFDB index → Tier 1
    else:
        mmseqs_hit = search(protein, structure_db)
        if mmseqs_hit.evalue < 1e-3 and mmseqs_hit.seq_id > 0.3 → Tier 2
        else → Tier 3
```

This logic is deterministic and reproducible. The tier used is recorded per-protein in the output for full provenance.

---

## 2. Strategies for Leveraging Protein Structures for Novel Microbial Targets

### 2.1 Structure Database Construction

Build a curated "structure universe" database combining:

| Source | Approximate Size | Contents |
|--------|-----------------|----------|
| PDB (experimental) | ~220K structures | High-confidence, curated |
| AFDB (Swiss-Prot) | ~550K structures | High-quality predictions |
| AFDB (reference proteomes) | ~48M structures | Broad coverage |
| ESMFold predictions | ~600M structures | Metagenomic coverage |

For the UHGP use case, prioritize gut microbiome-relevant organisms: download AFDB proteomes for the ~4,600 species-level genome bins in the UHGG catalog.

### 2.2 Clustered Structure Representatives

To avoid redundant structure storage:

1. Cluster the structure database at 50% sequence identity using MMseqs2 `easy-cluster`.
2. For each cluster, retain the structure with the highest confidence (pLDDT for AFDB, resolution for PDB).
3. Store only cluster representative contact maps (~4.7M representatives at 50% identity from UHGP-50 scale).
4. At query time, MMseqs2 search maps to cluster representatives, then transfers the representative's contact map.

**Storage estimate**: 4.7M contact maps × 50KB average (sparse HDF5) = ~235 GB. Compressed with zstd: ~60 GB. This fits on a workstation SSD.

### 2.3 Incremental Database Updates

- Provide a `deepfri-db update` command that fetches new AFDB releases and incrementally adds new structures to the local index.
- Version the database with a manifest file (JSON) recording: source URLs, download dates, number of structures, MMseqs2 index version.
- Users can pin database versions for reproducibility.

---

## 3. Inference Optimization for 200K+ Proteins

### 3.1 Model Conversion: TensorFlow → ONNX Runtime

DeepFRI's models are TensorFlow/Keras models loaded via `tf.keras.models.load_model()`. Convert to ONNX for cross-platform optimized inference:

1. **Conversion**: Use `tf2onnx` to convert the four DeepFRI model variants (MF, BP, CC, EC) to ONNX format.
2. **Graph optimization**: Apply ONNX Runtime's level-3 optimizations (constant folding, node fusion, dead-node elimination).
3. **Quantization**: Apply INT8 dynamic quantization for CPU inference — typically yields 2-3× speedup with <1% accuracy loss for classification tasks.
4. **Dynamic batching**: Set `dynamic_axes` on the ONNX model's input dimensions to enable variable batch sizes.

**Expected speedup**: TensorFlow → ONNX typically yields 2-4× on CPU, with INT8 quantization adding another 2×. Net: ~4-8× faster inference.

### 3.2 Batch Processing Pipeline

Replace the current single-protein prediction loop with a batched pipeline:

```
Input FASTA → Chunk (N proteins) → Structure Resolution → Batch Assembly → GCN Inference → Output Merge
```

**Chunking strategy**:
- Group proteins by sequence length (buckets: 0-200, 200-500, 500-1000, 1000+ residues).
- Within each bucket, batch into groups of 32 (GPU) or 8 (CPU).
- Length bucketing minimizes padding waste — padding a 100-residue protein to match a 1000-residue protein wastes 99% of the contact map tensor.

**Memory management**:
- For a batch of 32 proteins of length 500: contact maps = 32 × 500 × 500 × 4 bytes = 32 GB. This is too large for GPU memory.
- Solution: Use sparse contact map representation during batching. Convert to dense only within the GCN forward pass, one protein at a time, with a pre-allocated buffer.
- Set a maximum sequence length of 1500 residues (covers >99% of proteins). Longer proteins are split into overlapping windows of 1000 residues with 200-residue overlap, predictions merged by averaging overlap regions.

### 3.3 Parallelism Architecture

```
                    ┌─────────────────┐
                    │  Input FASTA    │
                    └────────┬────────┘
                             │
                    ┌────────▼────────┐
                    │  Length Sorter   │
                    └────────┬────────┘
                             │
              ┌──────────────┼──────────────┐
              │              │              │
     ┌────────▼──────┐ ┌────▼──────┐ ┌─────▼─────┐
     │ Tier 1 Lookup │ │ Tier 2    │ │ Tier 3    │
     │ (AFDB index)  │ │ MMseqs2   │ │ ESM-2     │
     └────────┬──────┘ └────┬──────┘ └─────┬─────┘
              │              │              │
              └──────────────┼──────────────┘
                             │
                    ┌────────▼────────┐
                    │ Contact Map     │
                    │ Assembly        │
                    └────────┬────────┘
                             │
                    ┌────────▼────────┐
                    │ GCN Inference   │
                    │ (ONNX batched)  │
                    └────────┬────────┘
                             │
                    ┌────────▼────────┐
                    │ Output (CSV/TSV)│
                    └─────────────────┘
```

- Structure resolution (Tiers 1-3) runs in parallel using Python `multiprocessing` (CPU-bound MMseqs2) or `concurrent.futures.ThreadPoolExecutor` (I/O-bound AFDB lookup).
- GCN inference uses ONNX Runtime's built-in thread parallelism (`intra_op_num_threads=4, inter_op_num_threads=2` on CPU; CUDA execution provider on GPU).
- The pipeline uses a producer-consumer queue: structure resolution produces contact maps, GCN inference consumes them. Queue depth = 2× batch size to keep the GPU saturated.

### 3.4 Checkpointing and Resume

- Write a checkpoint file (`.deepfri_checkpoint.json`) every 1000 proteins recording the last processed FASTA index.
- On restart, detect the checkpoint and resume from the last completed position.
- Output files are written in append mode with atomic writes (write to temp, rename) to prevent corruption.
- **User experience**: If a run is interrupted, the user simply re-runs the same command. The tool prints: `Resuming from protein 45,000 of 200,000 (checkpoint found)`.

### 3.5 Performance Targets

| Configuration | Hardware | 200K proteins | Throughput |
|---------------|----------|---------------|------------|
| Minimal | Laptop, 4-core CPU, 16GB RAM | ~48 hours | ~70 proteins/min |
| Standard | Workstation, 16-core CPU, 64GB RAM | ~12 hours | ~280 proteins/min |
| Full | HPC node, 16-core + 1 GPU (A100), 128GB RAM | ~3 hours | ~1,100 proteins/min |

**Bottleneck analysis**: On CPU, the bottleneck is GCN inference (~60% of time). On GPU, the bottleneck shifts to Tier 2 MMseqs2 search (~50% of time). Tier 3 ESM-2 contact prediction is the slowest per-protein step but applies to few proteins.

---

## 4. CLI and Packaging Design

### 4.1 Design Principles for Biologist Users

The CLI must satisfy three usability criteria:

1. **Learnability**: A new user reads `deepfri --help` and runs their first annotation within 5 minutes. No configuration files needed for basic use.
2. **Operability**: Sensible defaults that work on any hardware. The tool auto-detects GPU availability, available RAM, and adjusts batch sizes accordingly.
3. **Error-protection**: Validate all inputs before starting expensive computation. Provide clear, actionable error messages. Never silently produce wrong results.

### 4.2 CLI Interface

```bash
# Minimal usage — just works
deepfri annotate -i proteins.fasta -o results/

# Full options
deepfri annotate \
  -i proteins.fasta \
  -o results/ \
  --ontology mf,bp,cc \
  --confidence-threshold 0.5 \
  --threads 8 \
  --batch-size 32 \
  --device auto \          # auto | cpu | cuda
  --saliency \             # compute GradCAM interpretability maps
  --format tsv,gff \       # output format(s)
  --resume                 # resume from checkpoint

# Database management
deepfri db download          # download structure database (~60 GB)
deepfri db download --lite   # download minimal database (~5 GB, AFDB Swiss-Prot only)
deepfri db update            # update to latest AFDB release
deepfri db info              # show database version, size, coverage stats

# Validation
deepfri validate -i proteins.fasta    # check input format, estimate runtime

# Version and diagnostics
deepfri --version
deepfri doctor               # check dependencies, GPU, database, disk space
```

### 4.3 Subcommand Details

**`deepfri annotate`** — main annotation pipeline:
- `-i / --input`: FASTA file (required). Validates: file exists, valid FASTA format, sequences are amino acids. On error: `Error: Input file contains nucleotide sequences. DeepFRI requires protein sequences. Use prodigal or pyrodigal to translate ORFs first.`
- `-o / --output`: Output directory (required). Created if not exists.
- `--ontology`: Comma-separated list from {mf, bp, cc, ec}. Default: all four.
- `--confidence-threshold`: Minimum prediction confidence to report. Default: 0.3. Range: 0.0-1.0. On invalid: `Error: --confidence-threshold must be between 0.0 and 1.0, got 1.5`
- `--threads`: Number of CPU threads. Default: `min(os.cpu_count(), 8)`. Auto-capped to avoid OOM.
- `--batch-size`: Proteins per inference batch. Default: auto (chosen based on available RAM and device).
- `--device`: Inference device. `auto` detects CUDA availability. Fallback message: `GPU not available, using CPU (expected ~4x slower). Install onnxruntime-gpu for GPU support.`
- `--max-length`: Maximum protein length to process. Default: 1500. Proteins above this are windowed.
- `--saliency`: Compute GradCAM maps. Adds ~30% runtime overhead. Output: per-protein JSON with residue-level scores.
- `--format`: Output formats. `tsv` (default), `gff` (for genome browsers), `json` (for programmatic use).
- `--resume`: Resume from checkpoint if available.

**`deepfri db download`** — database setup:
- Downloads structure database, MMseqs2 indices, and ONNX models.
- Shows progress bar with ETA.
- Verifies checksums after download.
- `--lite` option for laptops: downloads only Swiss-Prot structures (~550K) instead of full AFDB subset.
- Stores in `~/.deepfri/` by default. Override with `--db-dir` or `DEEPFRI_DB` environment variable.
- **Error protection**: If disk space < required, prints: `Error: Need 60 GB free space, only 23 GB available. Use --lite for a 5 GB database (reduced coverage).`

**`deepfri doctor`** — diagnostic check:
- Verifies: Python version, ONNX Runtime installation, GPU detection, database presence and integrity, disk space, RAM.
- Outputs a checklist with ✓/✗ for each component.
- Suggests fixes for each failed check.

### 4.4 Input Validation and Error Protection

**Pre-flight validation** (runs before any computation):

1. **FASTA format check**: Verify file parses correctly. Report line number of first error. Common mistake: FASTQ instead of FASTA → `Error: Input appears to be FASTQ format (lines starting with @). Convert to FASTA first.`
2. **Sequence alphabet check**: Detect nucleotide vs amino acid sequences. Common mistake: providing CDS instead of protein → `Error: >90% of characters are nucleotides (ACGT). DeepFRI requires protein sequences.`
3. **Duplicate ID check**: Warn (not error) on duplicate sequence IDs. `Warning: 47 duplicate sequence IDs found. Only the first occurrence of each will be processed.`
4. **Sequence length distribution**: Report statistics and warn about very long sequences. `Info: 200,000 sequences, median length 312 aa, max 4,521 aa. 23 sequences exceed --max-length (1500) and will be processed in windows.`
5. **Database check**: Verify structure database is downloaded and not corrupted. `Error: Structure database not found. Run 'deepfri db download' first.`
6. **Resource estimate**: Before starting, print: `Estimated runtime: ~12 hours on 16 CPU cores. Estimated disk usage: ~2.4 GB for output files. Press Ctrl+C within 5 seconds to cancel.` (The 5-second delay is skippable with `--yes`.)

**Runtime error handling**:

- **OOM protection**: Monitor RSS memory. If approaching system limits, reduce batch size dynamically and log: `Warning: Reducing batch size from 32 to 16 due to memory pressure.`
- **Corrupted structure files**: Skip protein with warning, don't crash: `Warning: Contact map for UniProt:Q9BXL7 is corrupted. Falling back to Tier 2 for this protein.`
- **Network errors during database download**: Retry 3× with exponential backoff. Resume partial downloads.

### 4.5 Progress Reporting

```
deepfri annotate -i uhgp_200k.fasta -o results/

[deepfri] Validating input... ✓ 200,000 protein sequences
[deepfri] Structure database: v2024.1 (48M structures)
[deepfri] Device: CUDA (NVIDIA A100, 40GB)
[deepfri] Estimated runtime: ~3 hours

[deepfri] Stage 1/3: Structure resolution
  Tier 1 (AFDB lookup):  ████████████████████ 100% │ 58,402 proteins │ 2m 14s
  Tier 2 (MMseqs2):      ████████████████████ 100% │ 124,831 proteins │ 28m 41s
  Tier 3 (ESM-2):        ████████████████████ 100% │ 16,767 proteins │ 33m 12s

[deepfri] Stage 2/3: Function prediction (GCN inference)
  Processing:            ████████████░░░░░░░░  62% │ 124,000/200,000 │ ETA 38m

[deepfri] Stage 3/3: Writing output
  results/annotations.tsv         (GO term predictions)
  results/annotations.gff         (genome browser format)
  results/saliency/               (per-protein interpretability maps)
  results/run_metadata.json       (provenance and statistics)

[deepfri] Done! 200,000 proteins annotated in 2h 47m
  Summary: 156,230 proteins with ≥1 GO term (78.1% annotation rate)
  Structure sources: 29.2% AFDB, 62.4% homology, 8.4% predicted
```

### 4.6 Packaging and Distribution

**Primary**: PyPI package

```bash
pip install deepfri-scale
```

**Dependencies** (minimal install):
- `onnxruntime` (CPU inference) — ~150MB
- `mmseqs2` (bundled via `pymmseqs`) — ~20MB
- `biopython` — ~15MB
- `h5py` — ~5MB
- `numpy`, `scipy`, `tqdm`, `click` — standard

**Optional dependencies** (GPU):
```bash
pip install deepfri-scale[gpu]   # adds onnxruntime-gpu, torch (for ESM-2)
```

**Alternative**: Conda package for users who prefer conda environments:
```bash
conda install -c bioconda deepfri-scale
```

**Container**: Docker image for maximum reproducibility:
```bash
docker run -v ./data:/data deepfri/deepfri-scale annotate -i /data/proteins.fasta -o /data/results/
```

### 4.7 Learnability Design

**First-run experience**: When a user runs `deepfri annotate` without a database, the tool offers to download it:

```
[deepfri] Structure database not found.
Would you like to download it now?
  [1] Full database (60 GB) — recommended for >10K proteins
  [2] Lite database (5 GB) — sufficient for <10K proteins
  [q] Quit
Choice [1/2/q]:
```

**Help text quality**: Every `--help` message includes one concrete example:

```
$ deepfri annotate --help
Usage: deepfri annotate [OPTIONS]

  Predict protein functions using Gene Ontology terms.

  Example:
    deepfri annotate -i my_proteins.fasta -o results/

Options:
  -i, --input PATH        Input FASTA file with protein sequences [required]
  -o, --output PATH       Output directory for results [required]
  ...
```

**Guided error recovery**: Every error message includes what to do next. No bare tracebacks reach the user. Unhandled exceptions are caught and wrapped: `Unexpected error. Please report this at https://github.com/.../issues with the log file at results/.deepfri.log`

---

## 5. Interpretability: Making GCN Predictions Biologically Meaningful

### 5.1 Multi-Level Interpretability Framework

Biologists need to answer: "Why did the model predict this function, and should I believe it?"

**Level 1: Prediction Provenance (always included)**

Every prediction row includes metadata explaining its origin:

| Field | Description | Example |
|-------|-------------|---------|
| `go_term` | Predicted GO term | GO:0004252 |
| `go_name` | Human-readable name | serine-type endopeptidase activity |
| `confidence` | Model confidence score | 0.82 |
| `structure_source` | How the contact map was obtained | `afdb_direct`, `homology_transfer`, `esm2_predicted` |
| `template_id` | Template protein (Tier 2 only) | UniProt:P07477 |
| `template_identity` | Sequence identity to template | 0.67 |
| `template_plddt` | Template structure confidence | 92.3 |

This allows biologists to immediately assess: "This prediction used a real structure from a 67%-identical homolog with high structural confidence — I trust it more than a sequence-only prediction."

**Level 2: Residue-Level GradCAM Saliency (opt-in with `--saliency`)**

DeepFRI already implements GradCAM for residue-level function attribution. The scalable pipeline exposes this as:

- Per-protein JSON files mapping each residue position to a saliency score (0.0-1.0) for each predicted GO term.
- The output identifies "functional residue clusters" — contiguous or spatially proximal residues with high saliency scores.
- **Biological verification**: The output cross-references high-saliency residues against known catalytic sites from UniProt annotations (when available). Example output:

```json
{
  "protein_id": "UHGP_001234",
  "go_term": "GO:0004252",
  "saliency_residues": [
    {"pos": 57, "aa": "H", "score": 0.94, "known_annotation": "catalytic triad His"},
    {"pos": 102, "aa": "D", "score": 0.87, "known_annotation": "catalytic triad Asp"},
    {"pos": 195, "aa": "S", "score": 0.91, "known_annotation": "catalytic triad Ser"}
  ],
  "interpretation": "High-saliency residues match known serine protease catalytic triad (H57-D102-S195)"
}
```

When saliency residues overlap with known functional sites, this is noted explicitly — giving biologists concrete validation.

**Level 3: Comparative Context (always included)**

For each predicted GO term, report:
- How many training proteins had this GO term and what was the model's validation performance (F-max) for this specific term.
- The closest annotated protein in the training set and its sequence identity to the query.
- A "novelty score": if the query is very distant from any training protein with this GO term, flag it as a potentially novel assignment (exciting but less reliable).

```
GO:0004252 (serine-type endopeptidase activity)
  Confidence: 0.82
  Model performance on this term: F-max 0.89 (well-learned)
  Nearest training protein: UniProt:P07477 (67% identity)
  Novelty: LOW (close homolog in training set)
```

vs.

```
GO:0016491 (oxidoreductase activity)
  Confidence: 0.61
  Model performance on this term: F-max 0.54 (moderately learned)
  Nearest training protein: UniProt:Q9NRD8 (22% identity)
  Novelty: HIGH (no close homolog in training set — verify experimentally)
```

### 5.2 Interpretability Output Formats

- **TSV summary**: Main annotations with confidence and source metadata. Compatible with spreadsheet tools for quick browsing.
- **JSON detail**: Full saliency maps, residue annotations, and comparative context. For programmatic analysis.
- **GFF3**: Functional residues as genome browser tracks. Biologists can visualize saliency maps in IGV or JBrowse alongside genomic context.
- **HTML report** (`--report`): A self-contained HTML summary with interactive plots of annotation statistics, confidence distributions, and top functional categories. Uses Plotly.js for interactivity, no server needed.

### 5.3 Confidence Calibration

Raw GCN output scores are not calibrated probabilities. Apply post-hoc calibration:

1. Use Platt scaling (logistic regression on validation set) to map raw scores to calibrated probabilities.
2. Store calibration parameters per GO term in the model package.
3. Report both raw score and calibrated probability in output.
4. This allows biologists to set meaningful thresholds: "I want predictions with >80% true positive probability" rather than arbitrary score cutoffs.

---

## 6. Integration with Existing Bioinformatics Workflows

### 6.1 Standard Bioinformatics Pipeline Position

DeepFRI-scale fits into the standard metagenomics workflow:

```
Raw reads → Assembly → Gene calling → Protein sequences → ANNOTATION → Downstream analysis
                        (prodigal)       (FASTA)          ↑
                                                    ┌─────┴──────────┐
                                                    │ EggNOG-mapper  │
                                                    │ InterProScan   │
                                                    │ deepfri-scale  │  ← NEW
                                                    │ HUMAnN         │
                                                    └────────────────┘
```

### 6.2 Input/Output Compatibility

**Input**: Standard FASTA protein sequences — the same file that goes into EggNOG-mapper.

**Output formats designed for integration**:

| Format | Use case | Compatible with |
|--------|----------|----------------|
| TSV | Annotation tables | R, pandas, Excel, custom scripts |
| GFF3 | Genome annotation | Prokka, PGAP, genome browsers |
| JSON | Programmatic access | Any language |
| GAF (GO Annotation Format) | GO enrichment analysis | GOEnrichment, topGO, GOATOOLS |

### 6.3 Nextflow / Snakemake Module

Provide ready-made workflow modules:

**Nextflow DSL2 module** (`modules/deepfri.nf`):

```groovy
process DEEPFRI_ANNOTATE {
    container 'deepfri/deepfri-scale:latest'
    cpus params.deepfri_cpus ?: 8
    memory params.deepfri_memory ?: '32 GB'

    input:
    path fasta

    output:
    path "results/annotations.tsv", emit: annotations
    path "results/annotations.gff", emit: gff

    script:
    """
    deepfri annotate -i ${fasta} -o results/ --threads ${task.cpus} --format tsv,gff
    """
}
```

**Snakemake rule** (`rules/deepfri.smk`):

```python
rule deepfri_annotate:
    input: "proteins/{sample}.fasta"
    output: "annotations/{sample}.tsv"
    threads: 8
    shell: "deepfri annotate -i {input} -o annotations/{wildcards.sample}/ --threads {threads}"
```

### 6.4 Programmatic Python API

For users who want to integrate DeepFRI into custom scripts:

```python
from deepfri_scale import DeepFRIAnnotator

annotator = DeepFRIAnnotator(db_path="~/.deepfri/", device="auto")
results = annotator.annotate("proteins.fasta", ontology=["mf", "bp"])

# DataFrame-like access
for protein in results:
    print(protein.id, protein.go_terms, protein.confidence_scores)

# Or batch iterator for memory efficiency
for batch in annotator.annotate_iter("huge_file.fasta", batch_size=1000):
    process(batch)
```

### 6.5 Complementary Tool Interop

- **EggNOG-mapper merger**: Provide a `deepfri merge` command that joins DeepFRI annotations with EggNOG-mapper output on protein ID, producing a unified annotation table. This helps users compare and reconcile orthology-based vs structure-based predictions.
- **InterProScan cross-reference**: When Pfam domains are available from InterProScan, include them in the interpretability output alongside GradCAM residues — do functional residues fall within known domains?

---

## 7. Modularity: Architecture for Future Extension

### 7.1 Plugin Architecture

Design the pipeline as a directed acyclic graph (DAG) of processing stages, each with a defined interface:

```python
class Stage(Protocol):
    name: str
    def input_schema(self) -> dict: ...
    def output_schema(self) -> dict: ...
    def run(self, inputs: dict) -> dict: ...
```

Core stages:
1. `InputParser` — FASTA → protein records
2. `StructureResolver` — protein records → contact maps (with tier metadata)
3. `FeatureEncoder` — sequences → feature tensors (LSTM-LM or ESM-2 embeddings)
4. `GCNPredictor` — (contact maps, features) → GO term predictions
5. `Interpreter` — predictions → saliency maps, provenance
6. `OutputFormatter` — all results → TSV/GFF/JSON files

### 7.2 Extension Points for Protein-Protein Interactions

The `StructureResolver` stage can be extended to accept multi-protein complexes:

```python
class ComplexStructureResolver(StructureResolver):
    """Resolves contact maps for protein complexes, including inter-chain contacts."""
    def resolve(self, protein_pair: tuple[Protein, Protein]) -> ContactMap:
        # Inter-chain contact map from complex structure (PDB biological assemblies)
        # or predicted from docking (e.g., AlphaFold-Multimer)
        ...
```

The GCN architecture naturally extends to multi-chain graphs: the contact map becomes a block matrix with intra-chain and inter-chain contact sub-matrices. This requires re-training the GCN but no architectural changes to the pipeline.

### 7.3 Feature Extension Interface

New feature types (e.g., post-translational modification predictions, conservation scores, disorder predictions) can be added as `FeatureEncoder` plugins:

```python
class ConservationFeatureEncoder(FeatureEncoder):
    """Adds per-residue conservation scores from MSA as additional GCN node features."""
    def encode(self, protein: Protein, msa: MSA) -> np.ndarray:
        # Returns (L, 1) conservation scores to concatenate with existing features
        ...
```

The GCN's input feature dimension is configurable in the model config, so new features can be added by retraining with expanded input.

---

## 8. Testing and Validation Approach

### 8.1 Unit Tests

| Component | Test | Verification |
|-----------|------|-------------|
| FASTA parser | Valid/invalid inputs, edge cases (empty sequences, special characters) | Correct parsing, clear error messages |
| Contact map transfer | Known alignment → expected contact map | Pixel-level match against reference |
| Length bucketing | Various sequence length distributions | Correct bucket assignment, minimal padding |
| ONNX model | Single protein inference matches TensorFlow output | max(abs(onnx_output - tf_output)) < 1e-5 |
| Checkpoint/resume | Kill and restart mid-run | Output identical to uninterrupted run |
| Input validation | Nucleotide seqs, FASTQ, empty file, binary file | Appropriate error messages |

### 8.2 Integration Tests

1. **End-to-end on known proteins**: Run the full pipeline on 100 well-characterized proteins from Swiss-Prot with experimentally validated GO annotations. Measure F-max against ground truth. Acceptance criterion: F-max ≥ 0.5 for MF, ≥ 0.4 for BP (matching published DeepFRI performance).

2. **Tier consistency**: For proteins with known structures, verify that Tier 1 (direct) and Tier 2 (homology transfer from close homolog) produce similar predictions. Acceptance: Pearson r ≥ 0.9 between direct and transferred predictions for pairs with >90% sequence identity.

3. **Scale test**: Run on 10K randomly sampled UHGP proteins. Verify: no crashes, all proteins produce output, runtime scales linearly, memory stays within bounds.

4. **Cross-platform test**: Run the same 1000-protein test set on Linux (CPU), Linux (GPU), and macOS (CPU). Verify output consistency (ONNX determinism across platforms).

### 8.3 Validation Against Existing Annotations

- Compare DeepFRI-scale annotations on UHGP-50 against existing Pfam/eggNOG annotations from the UHGP publication.
- For proteins with existing annotations, measure agreement rate (expected: >70% overlap for broad GO categories).
- For proteins without existing annotations (the 40% of UHGP that lacks functional annotation), this is where DeepFRI-scale adds the most value — report these as novel predictions with appropriate confidence flags.

### 8.4 Regression Tests

- Maintain a "golden set" of 500 proteins with expected outputs.
- Every code change triggers comparison against golden set.
- Flag any prediction change >0.05 in confidence score.
- CI pipeline: GitHub Actions with CPU-only tests (~10 minutes), GPU tests on self-hosted runner (weekly).

### 8.5 User Acceptance Testing

- Recruit 3-5 microbiome researchers to test the CLI on their own data.
- Measure: time to first successful annotation, number of errors encountered, clarity of error messages.
- Target: first successful run within 10 minutes of `pip install`.

---

## 9. Resource Requirements and Performance Targets

### 9.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|------------|
| CPU | 4 cores (modern x86_64 or Apple Silicon) |
| RAM | 16 GB minimum |
| Disk | 10 GB (lite database) + 3 GB (output for 200K proteins) |
| GPU | Not required |
| OS | macOS 12+, Ubuntu 20.04+, Windows 10+ (WSL2) |
| Python | 3.9-3.12 |
| Network | Required for initial database download only |

**Performance on laptop (200K proteins)**:
- Structure resolution: ~8 hours (MMseqs2 on 4 cores)
- GCN inference: ~36 hours (ONNX INT8 on CPU)
- Total: ~48 hours
- Peak RAM: ~10 GB
- Recommendation: For >50K proteins on a laptop, suggest running overnight. For >500K, suggest using a workstation or HPC.

**Laptop-specific optimizations**:
- Use `--lite` database (Swiss-Prot only, 550K structures, 5 GB)
- Automatic batch size reduction based on available RAM
- ESM-2 8M variant for Tier 3 (instead of 650M)
- Disable saliency by default (30% overhead)

### 9.2 Standard Configuration (Bioinformatician's Workstation)

| Resource | Requirement |
|----------|------------|
| CPU | 16 cores |
| RAM | 64 GB |
| Disk | 80 GB (full database) + 5 GB (output) |
| GPU | Optional (NVIDIA with ≥8 GB VRAM) |

**Performance (200K proteins)**:
- With GPU: ~3-4 hours
- CPU only: ~12 hours
- Peak RAM: ~24 GB

### 9.3 Full Configuration (HPC Node)

| Resource | Requirement |
|----------|------------|
| CPU | 32+ cores |
| RAM | 128 GB+ |
| Disk | 100 GB+ (shared filesystem acceptable) |
| GPU | 1-4× NVIDIA A100/H100 |

**Performance (200K proteins)**:
- Single GPU: ~2-3 hours
- Multi-GPU (4×): ~1 hour (with data-parallel inference)
- Peak RAM: ~32 GB

**HPC-specific features**:
- SLURM job script templates in documentation
- Support for `--distributed` mode: split input FASTA across multiple nodes, merge results
- Shared database on network filesystem (NFS/Lustre) with file locking for concurrent access

### 9.4 Storage Budget

| Component | Size |
|-----------|------|
| ONNX models (4 ontologies) | ~200 MB |
| Structure database (full) | ~60 GB |
| Structure database (lite) | ~5 GB |
| MMseqs2 index | ~15 GB |
| ESM-2 650M model (optional) | ~2.5 GB |
| ESM-2 8M model (fallback) | ~35 MB |
| Output per 200K proteins | ~2-5 GB |

---

## 10. Implementation Sequencing

### Phase 1: Core Pipeline (Weeks 1-4)

**Dependencies**: None (foundation)

1. **Week 1**: ONNX model conversion and validation
   - Convert TF models to ONNX
   - Validate numerical equivalence (max diff < 1e-5)
   - Benchmark: measure speedup vs TensorFlow baseline
   - Deliverable: ONNX models + conversion script

2. **Week 2**: Structure database and Tier 1 lookup
   - Build AFDB contact map extraction pipeline
   - Implement HDF5 sparse storage format
   - Build UniProt → contact map index
   - Deliverable: `deepfri db download` command works

3. **Week 3**: MMseqs2 integration (Tier 2)
   - Implement MMseqs2 search wrapper
   - Build contact map transfer from alignment
   - Confidence scoring for transferred structures
   - Deliverable: Tier 1+2 structure resolution end-to-end

4. **Week 4**: Batched inference pipeline
   - Length bucketing and batch assembly
   - Producer-consumer queue architecture
   - Checkpointing and resume
   - Deliverable: End-to-end pipeline processes 10K proteins

### Phase 2: Usability and Interpretability (Weeks 5-8)

**Dependencies**: Phase 1 complete

5. **Week 5**: CLI implementation
   - Click-based CLI with all subcommands
   - Input validation and error protection
   - Progress reporting
   - Deliverable: `deepfri annotate` works end-to-end

6. **Week 6**: Interpretability
   - GradCAM saliency integration in batched pipeline
   - Prediction provenance metadata
   - Comparative context (nearest training protein, per-term F-max)
   - Deliverable: `--saliency` flag produces interpretable output

7. **Week 7**: ESM-2 integration (Tier 3) and confidence calibration
   - ESM-2 contact prediction for orphan proteins
   - Platt scaling calibration
   - Hardware auto-detection and adaptive batch sizing
   - Deliverable: All three tiers functional, calibrated confidence scores

8. **Week 8**: Packaging and testing
   - PyPI package, conda recipe, Docker image
   - Unit + integration test suite
   - Golden set regression tests
   - Deliverable: `pip install deepfri-scale` works

### Phase 3: Integration and Validation (Weeks 9-12)

**Dependencies**: Phase 2 complete

9. **Week 9-10**: Workflow integration
   - Nextflow and Snakemake modules
   - Output format implementations (GFF3, GAF)
   - EggNOG-mapper merge utility
   - Python API
   - Deliverable: Drop-in workflow modules

10. **Week 11-12**: Validation at scale
    - Run on full UHGP 200K target
    - Compare against existing annotations
    - Performance profiling and optimization
    - User acceptance testing with 3-5 researchers
    - Documentation and tutorials
    - Deliverable: Validated, documented v1.0 release

### Phase 4: Extensions (Post-launch)

- Multi-GPU distributed inference
- Protein-protein interaction features
- Web interface for small-scale use
- Integration with Galaxy Project
- Model retraining pipeline with user-provided data

---

## 11. Risk Mitigation

| Risk | Impact | Mitigation |
|------|--------|------------|
| ONNX conversion fails for GCN layers | Blocks Phase 1 | Fallback: use TF Lite or keep TF with `tf.function` optimization. Test conversion in Week 1, Day 1. |
| MMseqs2 homology coverage too low for gut microbiome | Reduces annotation rate | Pre-analyze UHGP-50 coverage against AFDB before committing to architecture. If <50%, increase Tier 3 capacity. |
| ESM-2 contact maps too noisy for GCN | Degrades Tier 3 predictions | Validate on test set first. If F-max drops >20% vs real contacts, consider: (a) training a sequence-only DeepFRI variant, (b) using ESM-2 embeddings directly as node features. |
| 60 GB database too large for some users | Limits adoption | Lite database (5 GB) covers ~30% of queries. Cloud-hosted API for occasional users. |
| ONNX Runtime not available on all platforms | Installation failures | CPU-only ONNX Runtime has broad platform support. Provide platform-specific install instructions. Docker as universal fallback. |

---

## 12. Success Criteria

1. **Functional**: 200K UHGP proteins annotated with ≥70% receiving at least one GO term prediction above the confidence threshold.
2. **Performance**: Full run completes in <4 hours on a workstation with GPU.
3. **Accuracy**: F-max on Swiss-Prot test set matches or exceeds published DeepFRI performance (MF: 0.54, BP: 0.42, CC: 0.61).
4. **Usability**: New user achieves first successful annotation within 10 minutes of installation.
5. **Reliability**: Zero silent failures — every error produces an actionable message. Checkpoint/resume works correctly.
6. **Interpretability**: Every prediction includes provenance metadata. GradCAM saliency maps available for all proteins. Biologists can assess prediction reliability without ML expertise.
