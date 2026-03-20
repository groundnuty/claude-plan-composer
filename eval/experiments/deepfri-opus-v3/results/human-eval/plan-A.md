# Merged Plan

## DeepFRI Scalability Plan: Metagenomics-Scale Protein Function Prediction

### Executive Summary

This plan transforms DeepFRI from a single-protein research tool into a production-grade metagenomics annotation pipeline capable of processing 200K+ proteins from the UHGP catalog. The design builds on the existing Metagenomic-DeepFRI (mDeepFRI) pipeline — which already provides ONNX-based inference, MMseqs2 structure search, and FoldComp-compressed structure databases — while adding critical missing capabilities: robust batched inference, biologist-friendly CLI with comprehensive error protection, multi-level interpretability, and seamless workflow integration.

**Strategic decision**: Rather than re-engineering DeepFRI from scratch, we extend mDeepFRI's proven infrastructure and focus engineering effort on the genuine gaps: usability, interpretability at scale, hardware-adaptive batch processing, and ecosystem integration. [Source: critical-review]

**Three design pillars**: (1) **Learnability** — a biologist annotates proteins within 10 minutes of installation; (2) **Operability** — the tool runs reliably from laptop to HPC; (3) **Error-protection** — the system prevents, detects, and recovers from mistakes automatically. [Source: usability]

**Core engineering principles**:
- **Profile before optimizing**: Measure actual bottlenecks on a 10K-protein subset before committing to optimization priorities [Source: critical-review]
- **Honest confidence reporting**: Every prediction carries structure tier, calibrated confidence, and provenance
- **Offline-first**: Works on airgapped HPC clusters; network features are additive

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 The Structure Gap Problem

DeepFRI's GCN requires a protein contact map (Cα distance matrix thresholded at 10Å, shape `(1, L, L)`) and sequence features (shape `(1, L, 26)`). The GCN model is significantly more accurate than the CNN model (~5–15% Fmax improvement for MF-GO terms). At metagenomics scale, the vast majority of 200K+ UHGP query proteins lack experimentally determined structures. Of the ~170M proteins in UHGP-100, fewer than 5% have structures in any database.

The codebase has two model paths (see `predict.py` lines 26-30):
- **GCN path** (`gcn=True`): Requires contact map `A` + one-hot sequence `S`. Contact maps derived from PDB files or pre-computed `.npz` files (`Predictor._load_cmap`). Binary matrix: `A = np.double(D < cmap_thresh)` at 10Å cutoff.
- **CNN path** (`gcn=False`): Sequence-only mode using `DeepCNN` with 1D convolutions.

### 1.2 Building on mDeepFRI's Foundation

Metagenomic-DeepFRI already solves the structure-dependency problem through a four-stage pipeline:

1. **MMseqs2 search** against FoldComp-compressed structure databases (AlphaFold DB, ESMFold Atlas, PDB)
2. **PyOpal Smith-Waterman refinement** of top hits
3. **Contact map transfer** from homologous structures to query proteins
4. **Fallback to CNN** (sequence-only) when no structural homolog is found

We extend this with improved tier tracking, confidence metadata, and ESM-2 contact prediction for orphan proteins.

### 1.3 Three-Tier Structure Resolution Strategy

| Tier | Input Source | Model | Expected Coverage | Accuracy |
|------|-------------|-------|-------------------|----------|
| **Tier 1** | Pre-computed AFDB/PDB structure lookup | GCN (original) | ~30% of UHGP | Highest |
| **Tier 2** | Homology-based contact map transfer via MMseqs2 | GCN (transferred cmap) | ~60% of UHGP | High |
| **Tier 3** | ESM-2 predicted contacts OR sequence-only CNN | GCN (predicted cmap) / CNN | ~10% remainder | Moderate |

**Tier 1: Pre-computed Structure Lookup**

Build a local index of AlphaFold Database (AFDB) structures mapped to UniProt accessions. AFDB contains >200M predicted structures. Download the UHGP-relevant subset by cross-referencing UHGP protein accessions against UniProt mappings. Store contact maps as sparse matrices in HDF5 format (typical compression: 20:1 vs dense NPZ). Lookup time: <1ms per protein via in-memory hash index.

**Tier 2: Homology-Based Contact Map Transfer via MMseqs2**

For proteins without direct structure matches, use MMseqs2 to find the closest homolog with a known structure. This is mDeepFRI's core approach:

- **Database**: MMseqs2 sequence database from all proteins with structures in AFDB + PDB. One-time index build (~2 hours for 200M sequences on 16 cores).
- **Search**: MMseqs2 `easy-search` with `--sensitivity 7.5 -e 1e-3 --min-seq-id 0.3` to find homologs above 30% sequence identity (the twilight zone threshold).
- **Contact map transfer**: Extract the known structure's contact map and align to query sequence via pairwise alignment. Unaligned positions get no contacts (conservative approach).
- **Confidence scoring**: Based on (a) sequence identity to template, (b) alignment coverage, (c) template's pLDDT score if from AFDB. Propagated to output.
- **Performance**: MMseqs2 searches 200K queries against 200M targets in ~30 minutes on 16 CPU cores.

**Tier 3: Predicted Contacts / Sequence-Only Fallback**

For proteins with no detectable homolog:

- **Option A (GPU available)**: ESM-2 attention-based contact prediction. The `esm.pretrained.esm2_t33_650M_UR50D()` model's attention heads can be symmetrized and APC-corrected to produce contact probability maps. Threshold at 0.5 probability, convert to binary contact maps. ~500 proteins/minute on GPU for average-length sequences.
- **Option B (CPU / no ESM)**: Fall back to existing `DeepCNN` sequence-only model.
- **CPU variant**: ESM-2 8M variant for laptop users — 50× faster, lower precision but still provides GCN signal. [Source: usability]
- **All Tier 3 predictions carry `structure_source: predicted_contacts` or `sequence_only` label and reduced confidence multiplier (0.7×).**

**Tier selection logic:**
```python
for each protein:
    if UniProt accession in AFDB index → Tier 1
    else:
        mmseqs_hit = search(protein, structure_db)
        if mmseqs_hit.evalue < 1e-3 and mmseqs_hit.seq_id > 0.3 → Tier 2
        elif gpu_available and high_value → Tier 3a (ESM-2 contacts → GCN)
        else → Tier 3b (CNN sequence-only)
```

This logic is deterministic and reproducible. The tier used is recorded per-protein in output for full provenance.

### 1.4 Honest Assessment of Limitations [Source: critical-review]

**Weakness 1: Contact map transfer quality is unvalidated at scale.** The mDeepFRI paper reports ~70% concordance with eggNOG. But concordance is not accuracy — both tools may share biases. mDeepFRI annotations are "less specific" than eggNOG on well-characterized organisms.

**Weakness 2: The CNN fallback is significantly weaker.** For truly novel metagenomic proteins (the most interesting ones), the CNN fallback may produce near-random predictions. The GCN/CNN split must be tracked and reported honestly.

**Weakness 3: ESM-2 contact maps may not help.** ESMFold quality drops for proteins unlike the training set. Novel gut microbiome proteins from poorly characterized phyla may get poor predicted structures, producing worse predictions than CNN.

**Weakness 4: AlphaFold structures differ systematically from experimental structures** (no ligands, no conformational dynamics). The mDeepFRI v1.1 "AlphaFold-tuned" models partially address this, but improvement magnitude is unclear.

**Mitigation**: Use pLDDT confidence from structure predictions to filter: only use structural input when pLDDT > 70. Below that threshold, fall back to CNN. Report structure source and confidence in output. For UHGP, >80% of proteins should have AlphaFold DB homologs (gut microbes are reasonably well-covered), so the CNN fallback affects a minority.

---

## 2. Strategies for Leveraging Structures for Novel Microbial Targets

### 2.1 Structure Database Construction

Build a curated "structure universe" database:

| Source | Approximate Size | Contents | Quality |
|--------|-----------------|----------|---------|
| PDB (experimental) | ~220K structures | Gold standard, limited coverage | Highest |
| AFDB (Swiss-Prot) | ~550K structures | High-quality predictions | High |
| AFDB (reference proteomes) | ~48M structures | Broad coverage | Variable |
| ESMFold Atlas (HQ subset) | ~600M structures | Metagenomic coverage | Medium |

**Recommended for UHGP**: AFDB Swiss-Prot + gut microbiome-relevant AFDB proteomes (~4,600 species-level genome bins from UHGG catalog) + ESMFold high-quality subset. Total: ~200-400 GB depending on taxonomic filtering.

**Tiered database presets** to accommodate different hardware [Source: usability]:
- `--lite`: AlphaFold Swiss-Prot only (~3-5 GB) — sufficient for testing and small datasets
- Default: Swiss-Prot + gut microbiome TrEMBL subset (~60 GB)
- `--full`: All available databases (~200+ GB)

### 2.2 Clustered Structure Representatives

To avoid redundant structure storage:

1. Cluster structure database at 50% sequence identity using MMseqs2 `easy-cluster`.
2. For each cluster, retain the structure with highest confidence (pLDDT for AFDB, resolution for PDB).
3. Store only cluster representative contact maps (~4.7M representatives at 50% identity).
4. At query time, MMseqs2 maps to representatives, then transfers the representative's contact map.

**Storage estimate**: 4.7M contact maps × 50KB average (sparse HDF5) = ~235 GB. Compressed with zstd: ~60 GB. Fits on a workstation SSD.

### 2.3 Contact Map Transfer Protocol

```
1. Run MMseqs2: query_seqs vs. structure_db (e-value < 1e-3, seq_id > 0.3)
2. For each hit:
   a. Load template contact map (sparse HDF5)
   b. Extract pairwise alignment from MMseqs2
   c. Map template contacts to query coordinates via alignment
   d. For gapped query positions: no contacts (conservative)
   e. For inserted query positions: interpolate from neighbors
3. Validate: contact map density ~5-15 contacts/residue
   (flag anomalies for manual review or Tier 3 fallback)
```

**Domain-level decomposition** [Source: compatibility]: For multi-domain proteins where no full-length template exists, predict contact maps at the domain level using Pfam domain boundaries. Individual domains are more likely to have structural templates.

### 2.4 Storage Strategy

**Binary contact maps instead of distance matrices.** DeepFRI immediately thresholds the distance matrix at 10Å (`A = np.double(D < cmap_thresh)` in `Predictor.py`). Store the binary contact map directly as a sparse matrix:

| Data | Format | Size per protein (avg 300 residues) | 200K total |
|------|--------|-------------------------------------|------------|
| Dense float64 distance matrix | NPZ | ~720 KB | ~144 GB |
| Sparse binary contact map | HDF5 gzip | ~1-3 KB | ~200-600 MB |
| **Compression ratio** | | **200-700×** | |

Implementation: Use HDF5 as primary container (random access, compression, chunking). Contact maps computed once and cached; subsequent runs skip structure resolution.

**Cache architecture:**
```
~/.deepfri/
  models/              # ONNX model weights (~200 MB)
  structure_db/        # MMseqs2 index + FoldComp structures
  contact_map_cache/   # HDF5 files, sharded by protein ID prefix
  config.yaml          # Auto-generated configuration
```

Configurable via `DEEPFRI_DB` environment variable. Cache is additive — new runs only compute missing contact maps.

### 2.5 Incremental Database Updates [Source: usability]

- `deepfri db update` command fetches new AFDB releases and incrementally adds structures.
- Version the database with a manifest file (JSON): source URLs, download dates, number of structures, MMseqs2 index version.
- Users can pin database versions for reproducibility.

### 2.6 On-Demand Structure Prediction [Source: critical-review]

For proteins with no database hit, consider lightweight on-demand prediction:

- **ESMFold** (single-sequence, no MSA): ~1-5 seconds per protein on GPU. For 20K orphan proteins: ~6-28 GPU-hours. Feasible.
- **AlphaFold2**: ~minutes per protein with MSA. Prohibitive for >1K proteins. Not recommended.

Use pLDDT from ESMFold to filter: only use the predicted structure for GCN when pLDDT > 70. Below that, fall back to CNN.

---

## 3. Inference Optimization for 200K+ Proteins

### 3.1 Current Bottlenecks in the Code [Source: performance]

From codebase analysis:

1. **No batching**: Each protein predicted individually (`self.model([A, S], training=False)` in a for-loop). TensorFlow has high per-call overhead (~5-50ms).
2. **Memory accumulation**: `self.data[chain] = [[A, S], seqres]` stores all inputs in memory. 200K proteins = >100 GB.
3. **Sequential processing**: No parallelism. Four ontologies processed sequentially.
4. **Model reloading**: Separate model load for each ontology.

### 3.2 Model Conversion: TensorFlow → ONNX Runtime

Convert all four model variants (MF, BP, CC, EC) to ONNX format for cross-platform optimized inference:

1. **Conversion**: Use `tf2onnx` to convert Keras models to ONNX. Set `dynamic_axes` for variable batch sizes.
2. **Graph optimization**: Apply ONNX Runtime level-3 optimizations (constant folding, node fusion).
3. **INT8 quantization**: Dynamic quantization for CPU inference — typically 2-3× speedup with <1% accuracy loss.
4. **Execution providers**: `CUDAExecutionProvider` for GPU, `CPUExecutionProvider` for CPU.

**Rationale**: ONNX Runtime provides 2-4× speedup over TensorFlow on CPU, with INT8 adding another 2×. Net: ~4-8× faster inference. mDeepFRI already validates this approach with 2-12× speedup.

**Risk** [Source: critical-review]: ONNX conversion may fail for custom GCN layers (`GraphConv`, `MultiGraphConv`, `SAGEConv`, `GAT`, `ChebConv` in `layers.py`). Mitigation: test conversion in Week 1, Day 1; fallback to `tf.function` with `jit_compile=True` for XLA compilation (1.5-3× speedup).

### 3.3 Length-Bucketed Batch Inference [Source: performance]

Group proteins by sequence length to minimize padding waste:

```
Proteins sorted by length → buckets (0-200, 200-400, 400-600, 600-800, 800-1200)
Within each bucket: pad to bucket maximum, batch size 32 (GPU) or 8 (CPU)
```

**Padding overhead analysis**: Average gut microbial protein is ~300 residues. With length-sorted batching, padding overhead drops from ~70% (random batching with pad_len=1200) to ~10-15%. Expected speedup: 10-50× over sequential processing.

**Memory per batch**: A batch of 32 proteins at 500 residues: contact maps = 32 × 500 × 500 × 4 bytes = ~32 MB. Manageable on any hardware.

**Very long proteins (>1500 residues)**: Process individually or in small batches (1-4). Cover >99% of proteins with 1500 max length. Longer proteins split into overlapping windows of 1000 residues with 200-residue overlap, predictions merged by averaging. [Source: usability]

**GCN batching risk** [Source: critical-review]: GCN batching is non-trivial — variable graph sizes require padding strategies. Naive padding of a 100-residue protein to 2000 residues = 20× waste. The length-bucketed approach mitigates this, but if implementation proves too complex, fall back to sequential GCN inference with parallelism across ontologies (still 3-4× speedup).

### 3.4 Streaming Pipeline Architecture

Replace monolithic predict-and-store with a streaming pipeline:

```
Input FASTA → Chunk (1000 proteins) → Structure Resolution → Batch Assembly → ONNX Inference → Output
                                           ↓                      ↓                ↓
                                      (parallel CPU)        (length-sorted)   (all 4 ontologies)
```

Each stage is producer-consumer with bounded queues. Memory bounded by `chunk_size × avg_contact_map`, not dataset size. Peak memory: ~1-2 GB regardless of total proteins.

**Parallelism mechanisms** [Source: performance]: Structure resolution uses `multiprocessing.Pool` for CPU-bound contact map computation (extraction from FoldComp structures, alignment-based transfer). AFDB/database lookups use `concurrent.futures.ThreadPoolExecutor` for I/O-bound operations (HDF5 reads, index lookups). The streaming pipeline coordinates these via bounded `queue.Queue` instances between stages, with configurable worker counts per stage (default: `cpu_count // 2` for CPU-bound, `min(32, cpu_count * 4)` for I/O-bound).

**Multi-ontology optimization**: Load all four models (MF, BP, CC, EC) at startup. Process each batch through all four before moving to next batch. Eliminates per-ontology model loading overhead (~20 seconds × 4 saved).

### 3.5 Critical Pre-Optimization Step [Source: critical-review]

**Before implementing optimizations, run a baseline benchmark on 1K-10K UHGP proteins with unmodified code.** Measure:
- (a) MMseqs2 search time
- (b) PyOpal alignment time
- (c) Contact map construction time
- (d) ONNX/TF inference time
- (e) GradCAM saliency time

Optimize the actual bottleneck. On CPU, the bottleneck is likely inference (~60%). On GPU, it shifts to MMseqs2 search (~50%). Optimizing inference while ignoring search is a classic mistake.

### 3.6 Checkpointing and Resume [Source: usability]

- Write checkpoint file (`.deepfri_checkpoint.json`) every 1000 proteins with last processed FASTA index.
- On restart, detect checkpoint and resume: `Resuming from protein 45,000 of 200,000 (checkpoint found)`.
- Output files written in append mode with atomic writes (write to temp, rename).
- User re-runs the same command — tool handles the rest.

### 3.7 Hardware-Adaptive Scheduling

```python
# Pseudocode for hardware-adaptive batch sizing
if gpu_available():
    batch_size = auto_tune(gpu_memory)  # typically 32-128 for GCN
    execution_provider = "CUDAExecutionProvider"
else:
    batch_size = min(cpu_cores * 2, 64)
    execution_provider = "CPUExecutionProvider"
    enable_int8_quantization()
```

Dynamic batch size reduction on OOM: monitor RSS, reduce batch size if approaching system limits. [Source: usability]

### 3.8 Performance Targets

| Configuration | Hardware | Throughput | 200K proteins | Peak Memory |
|---------------|----------|------------|---------------|-------------|
| Minimal (CPU) | Laptop, 4-core, 16GB RAM | ~70 proteins/min (CNN), ~20/min (GCN) | ~48 hours | <4 GB system |
| Standard (GPU) | Workstation, 16-core, 1× RTX 3090 | ~50-100 prot/sec | ~3-4 hours | <8 GB GPU |
| Full (HPC) | 4× A100, 256GB RAM | ~200-400 prot/sec | ~1-2 hours | <32 GB GPU |

**Per-protein latency targets** [Source: performance]:

| Model | Device | Latency per protein | Notes |
|-------|--------|-------------------|-------|
| CNN | CPU | 100-200 ms | 1D convolution, lightweight |
| GCN | CPU | 300-1000 ms | Graph convolution, contact map required |
| CNN | GPU | 10-20 ms | Batched, ONNX-optimized |
| GCN | GPU | 25-50 ms | Batched, ONNX-optimized |

**GPU VRAM capacity proof** [Source: performance]: A single 1200-residue protein's contact map = 1200 × 1200 × 8 bytes ≈ 11.5 MB. A batch of 64 proteins (worst-case max-length bucket) = ~740 MB. With all 4 ontology models loaded simultaneously (~800 MB total), peak GPU memory usage is ~1.5 GB. This fits comfortably within any modern GPU (RTX 3060: 12 GB, A100: 40/80 GB), leaving ample headroom for ONNX Runtime workspace buffers.

**Bottleneck analysis for 200K UHGP proteins (estimated):**

| Stage | CPU (32-core) | GPU (A100) | Dominates? |
|-------|--------------|------------|------------|
| MMseqs2 search | 1-2 hours | 1-2 hours (CPU-bound) | Yes (CPU path) |
| Contact map construction | 0.5-1 hour | 0.5-1 hour | No |
| ONNX inference (all ontologies) | 3-8 hours | 0.5-1 hour | Yes (CPU) / No (GPU) |
| GradCAM saliency (optional) | 2-4 hours | 0.3-0.5 hours | Significant if enabled |

**Degradation points** [Source: performance]:
- At >500K proteins on laptop: runtime exceeds 24 hours. Guide users to `--ontology mf` or subsample.
- At >2M proteins on single GPU: disk I/O for contact maps may saturate SSD bandwidth. Mitigation: memory-mapped files.
- At >5M proteins: single-node impractical. Recommend distributed inference with task parallelism (each node handles a chunk).

### 3.9 Cost Estimates [Source: performance]

| Component | Academic (existing hardware) | Cloud (AWS) |
|-----------|---------------------------|-------------|
| 200K proteins, GPU | Free | ~$5-15 (p3.2xlarge, 3 hours) |
| 200K proteins, CPU | Free | ~$2-5 (c5.4xlarge, 10 hours) |
| Structure DB storage | Local disk | ~$1-5/month (S3) |
| ESMFold for 20K proteins | ~100 GPU-hours | ~$100-300 (A100 spot) |

---

## 4. CLI and Packaging Design

### 4.1 Design Principles [Source: usability]

Target user: microbiome researcher who currently runs `eggnog-mapper` or `humann`. They expect:

1. **Learnability**: New user runs `deepfri --help` and annotates within 10 minutes. No config files for basic use.
2. **Operability**: Sensible defaults on any hardware. Auto-detects GPU, RAM, adjusts batch sizes.
3. **Error-protection**: Validates all inputs before expensive computation. Clear, actionable error messages in biology language, not stack traces. Never silently produces wrong results.

### 4.2 CLI Interface

```bash
# Simplest usage — just works
deepfri annotate -i proteins.fasta -o results/

# Full options
deepfri annotate \
  -i proteins.fasta \
  -o results/ \
  --ontology mf,bp,cc,ec \
  --confidence-threshold 0.5 \
  --threads 8 \
  --batch-size 32 \
  --device auto \
  --saliency \
  --format tsv,gff \
  --resume

# Database management
deepfri db download          # full database (~60 GB)
deepfri db download --lite   # minimal database (~5 GB, AFDB Swiss-Prot only)
deepfri db update            # update to latest AFDB release
deepfri db info              # show version, size, coverage stats

# Diagnostics
deepfri doctor               # check dependencies, GPU, database, disk space

# Input validation
deepfri validate -i proteins.fasta    # check format, estimate runtime

# Interpretability (post-hoc)
deepfri interpret --protein UHGP-12345 --go-term GO:0005509

# Format conversion
deepfri convert -i results/predictions.tsv --format gaf,gff3

# Benchmarking
deepfri benchmark -i results/predictions.tsv --gold-standard swissprot_annotations.tsv
```

### 4.3 Subcommand Details

**`deepfri annotate`** — main annotation pipeline:
- `-i / --input`: FASTA file (required). Validates format, sequence alphabet, duplicates.
- `-o / --output`: Output directory (created if not exists).
- `--ontology`: Comma-separated from {mf, bp, cc, ec}. Default: all four.
- `--confidence-threshold`: Minimum prediction confidence. Default: 0.3. Range: 0.0-1.0. On invalid: `Error: --confidence-threshold must be between 0.0 and 1.0, got 1.5`
- `--threads`: CPU threads. Default: `min(os.cpu_count(), 8)`. Auto-capped to avoid OOM.
- `--batch-size`: Proteins per batch. Default: auto (based on RAM and device).
- `--device`: `auto` | `cpu` | `cuda`. Auto-detects CUDA. Fallback message: `GPU not available, using CPU (expected ~4x slower). Install onnxruntime-gpu for GPU support.`
- `--max-length`: Maximum protein length. Default: 1500. Proteins above windowed.
- `--saliency`: Compute GradCAM maps. Adds ~30% runtime. `--saliency-top-k 5` limits to top-K GO terms per protein.
- `--format`: Output formats: `tsv` (default), `gff`, `gaf`, `json`.
- `--resume`: Resume from checkpoint.
- `--yes`: Skip confirmation prompts (for scripts/pipelines).

**`deepfri doctor`** — diagnostic check [Source: usability]:
- Verifies: Python version, ONNX Runtime, GPU detection, database presence, disk space, RAM.
- Outputs checklist with ✓/✗ for each component.
- Suggests fixes for each failed check.

**`deepfri db download`** — database setup:
- Downloads structure database, MMseqs2 indices, ONNX models.
- Progress bar with ETA. Verifies checksums.
- `--lite` for laptops: Swiss-Prot only (~550K structures, 5 GB) vs full (~60 GB).
- Stores in `~/.deepfri/` by default. Override with `--db-dir` or `DEEPFRI_DB`.
- **Error protection**: If disk space insufficient: `Error: Need 60 GB free space, only 23 GB available. Use --lite for a 5 GB database (reduced coverage).`

**`deepfri convert`** — format conversion [Source: compatibility]:
- Convert between output formats (TSV → GAF 2.2, GFF3, JSON) without re-running predictions.

**`deepfri benchmark`** — validation against known annotations [Source: compatibility]:
- Compare predictions against gold-standard GO annotations.
- Reports precision, recall, Fmax per ontology, calibration plot.

### 4.4 Input Validation and Error Protection [Source: usability]

**Pre-flight validation** (runs before any computation):

1. **FASTA format check**: Verify parsing. Report line number of first error.
   - Common mistake: FASTQ → `Error: Input appears to be FASTQ format (lines starting with @). Convert to FASTA first.`
2. **Sequence alphabet check**: Detect nucleotide vs amino acid.
   - Common mistake: CDS → `Error: >90% of characters are nucleotides (ACGT). DeepFRI requires protein sequences. Use prodigal or pyrodigal to translate ORFs first.`
3. **Duplicate ID check**: Warn (not error): `Warning: 47 duplicate sequence IDs found. Only the first occurrence will be processed.`
4. **Length distribution**: `Info: 200,000 sequences, median length 312 aa, max 4,521 aa. 23 sequences exceed --max-length (1500) and will be processed in windows.`
5. **Database check**: `Error: Structure database not found. Run 'deepfri db download' first.`
6. **Resource estimate**: `Estimated runtime: ~12 hours on 16 CPU cores. Estimated disk: ~2.4 GB output. Press Ctrl+C within 5 seconds to cancel.` (Skippable with `--yes`.)

**Input format handling** [Source: compatibility]: Metagenomic datasets come in diverse formats with edge cases that must be handled robustly:
- **Multi-line FASTA**: Concatenate sequence lines between headers (do not treat each line as a separate sequence)
- **Non-standard amino acids**: Map B→D, Z→E, J→L, U→C (selenocysteine), O→K (pyrrolysine); all other non-standard characters → X
- **Stop codons**: Strip trailing `*` characters from sequences (common in Prodigal/Pyrodigal output)
- **Structure file formats**: Accept both PDB and mmCIF (.cif) formats for user-provided structures
- **Multi-model PDB files**: Use first MODEL only; warn if multiple models detected
- **Compressed inputs**: Transparently handle `.gz`, `.bz2`, and `.zst` compressed FASTA files via streaming decompression

**Runtime error handling**:
- **OOM protection**: Monitor RSS. If approaching limits, reduce batch size dynamically: `Warning: Reducing batch size from 32 to 16 due to memory pressure.`
- **Corrupted files**: Skip with warning, don't crash: `Warning: Contact map for UniProt:Q9BXL7 is corrupted. Falling back to Tier 3.`
- **Network errors**: Retry 3× with exponential backoff. Resume partial downloads.

**Error handling contract** [Source: compatibility]: Define which errors are fatal vs recoverable, how failed proteins are reported, and exit code semantics (0=success, 1=partial failure with warnings, 2=fatal error).

### 4.5 First-Run Experience [Source: usability]

When a user runs `deepfri annotate` without a database:
```
[deepfri] Structure database not found.
Would you like to download it now?
  [1] Full database (60 GB) — recommended for >10K proteins
  [2] Lite database (5 GB) — sufficient for <10K proteins
  [q] Quit
Choice [1/2/q]:
```

Every `--help` message includes a concrete example. Every error message includes what to do next. Unhandled exceptions are caught: `Unexpected error. Please report at https://github.com/.../issues with the log file at results/.deepfri.log`

### 4.6 Progress Reporting [Source: usability]

```
[deepfri] Validating input... ✓ 200,000 protein sequences
[deepfri] Structure database: v2024.1 (48M structures)
[deepfri] Device: CUDA (NVIDIA A100, 40GB)
[deepfri] Estimated runtime: ~3 hours

[deepfri] Stage 1/3: Structure resolution
  Tier 1 (AFDB lookup):  ████████████████████ 100% │ 58,402 proteins │ 2m 14s
  Tier 2 (MMseqs2):      ████████████████████ 100% │ 124,831 proteins │ 28m 41s
  Tier 3 (ESM-2/CNN):    ████████████████████ 100% │ 16,767 proteins │ 33m 12s

[deepfri] Stage 2/3: Function prediction (ONNX batched inference)
  Processing:            ████████████░░░░░░░░  62% │ 124,000/200,000 │ ETA 38m

[deepfri] Stage 3/3: Writing output
  results/annotations.tsv         (GO term predictions)
  results/annotations.gff         (genome browser format)
  results/run_metadata.json       (provenance and statistics)

[deepfri] Done! 200,000 proteins annotated in 2h 47m
  Summary: 156,230 proteins with ≥1 GO term (78.1% annotation rate)
  Structure sources: 29.2% AFDB, 62.4% homology, 8.4% predicted/sequence-only
```

### 4.7 Packaging and Distribution

**Primary: PyPI package**
```bash
pip install deepfri-scale
```

```toml
# pyproject.toml
[project]
name = "deepfri-scale"
version = "2.0.0"
requires-python = ">=3.9"
dependencies = [
    "onnxruntime>=1.15",
    "numpy>=1.24",
    "biopython>=1.80",
    "h5py",
    "tqdm",
    "click",
]

[project.optional-dependencies]
gpu = ["onnxruntime-gpu>=1.15"]
structure = ["torch", "esm"]  # ESM-2 for Tier 3
full = ["onnxruntime-gpu>=1.15", "torch", "esm"]

[project.scripts]
deepfri = "deepfri_scale.cli:main"
```

**Rationale for dependencies**:
- Core: `onnxruntime` (CPU) for maximum compatibility — no CUDA required
- GPU: `onnxruntime-gpu` as optional extra (requires matching CUDA version — #1 source of GPU Python frustration)
- Structure: `torch` + `esm` only needed for Tier 3 predicted contacts
- Avoid pinning exact versions (current `setup.py` pins ancient `numpy==1.18.5`, `tensorflow-gpu==2.3.1`)

**MMseqs2 dependency** [Source: critical-review]: MMseqs2 is not pip-installable. This is a real UX friction point. Options: (a) bundle pre-compiled binary (fragile across OS/arch), (b) require conda (alienates some users), (c) use DIAMOND as pip-installable fallback (slower). Mitigation: auto-detect if installed, provide clear install instructions, ship in Docker/Singularity, and provide Bioconda package.

**Distribution channels**:
- PyPI: `pip install deepfri-scale`
- Conda/Bioconda: `conda install -c bioconda deepfri-scale` (includes mmseqs2)
- Docker: `docker run deepfri/deepfri-scale annotate -i /data/proteins.fasta -o /data/results/`
- Singularity/Apptainer: For HPC (most clusters don't allow Docker)

**Model auto-download**: On first run, download pretrained ONNX models from Zenodo/HuggingFace (~200 MB). Cache in `~/.deepfri/models/`. Verify checksums.

### 4.8 Configuration

Support configuration via (in priority order):
1. CLI arguments (highest)
2. Environment variables (`DEEPFRI_DB`, `DEEPFRI_DEVICE`)
3. Config file (`~/.deepfri/config.yaml`, auto-generated by `deepfri db download`)

```yaml
# ~/.deepfri/config.yaml
models_dir: ~/.deepfri/models
structure_db: ~/.deepfri/structure_db
default_ontology: [mf, bp, cc, ec]
default_batch_size: auto
default_cmap_threshold: 10.0
device: auto
```

---

## 5. Interpretability: Making GCN Predictions Biologically Meaningful

### 5.1 Current Interpretability and Its Limitations

The codebase implements **GradCAM** (`Predictor.py` lines 15-47), which computes per-residue saliency maps for predicted GO terms. The `viz_gradCAM.py` script generates heatmaps and PyMOL scripts. Currently limited to MF and EC ontologies (line 54 of predict.py: `if args.saliency and ont in ['mf', 'ec']`).

**Known limitations of GradCAM** [Source: critical-review]: Recent analysis (Godfrey et al., 2024, arXiv:2512.00642) reveals:
- GradCAM is the **least sparse** interpretability method — highlights broad regions rather than specific functional residues
- **Critical test failure**: mutating GradCAM-highlighted residues in lac repressor did not change predictions; ~62% of residues needed mutation before misclassification
- The model prioritizes **conserved motifs** over truly functional residues

**Implication**: GradCAM saliency must be presented alongside domain evidence, not as standalone proof of functional sites.

### 5.2 Multi-Level Interpretability Framework

Biologists need to answer: "Why did the model predict this function, and should I believe it?"

**Level 1: Prediction Provenance (always included, zero overhead)**

Every prediction row includes:

| Field | Description | Example |
|-------|-------------|---------|
| `go_term` | Predicted GO term | GO:0004252 |
| `go_name` | Human-readable name | serine-type endopeptidase activity |
| `score` | Raw model output | 0.82 |
| `calibrated_prob` | Post-hoc calibrated probability | 0.76 |
| `confidence` | Confidence class (HIGH/MEDIUM/LOW/SPECULATIVE) | HIGH |
| `structure_source` | Tier provenance | `afdb_direct` / `homology_transfer` / `esm2_predicted` / `sequence_only` |
| `template_id` | Template protein (Tier 2) | UniProt:P07477 |
| `template_identity` | Sequence identity to template | 0.67 |
| `template_plddt` | Structure confidence | 92.3 |

**Level 2: Comparative Context (always included, minimal overhead)** [Source: usability]

For each predicted GO term, report:
- Model's validation F-max for this specific GO term (from training metadata)
- Closest annotated protein in training set and sequence identity
- **Novelty score**: if query is distant from all training proteins with this GO term, flag as novel (exciting but less reliable)

```
GO:0004252 (serine-type endopeptidase activity)
  Confidence: HIGH (score=0.82, calibrated=0.76)
  Model performance on this term: F-max 0.89 (well-learned)
  Nearest training protein: UniProt:P07477 (67% identity)
  Novelty: LOW (close homolog in training set)
```

vs.

```
GO:0016491 (oxidoreductase activity)
  Confidence: LOW (score=0.31, calibrated=0.24)
  Model performance on this term: F-max 0.54 (moderately learned)
  Nearest training protein: UniProt:Q9NRD8 (22% identity)
  Novelty: HIGH (no close homolog — verify experimentally)
```

**Level 3: Residue-Level Saliency (opt-in with `--saliency`)**

Extend GradCAM to all ontologies (BP, CC), not just MF/EC. For each protein and GO term:

```json
{
  "protein_id": "UHGP_001234",
  "go_term": "GO:0004252",
  "go_name": "serine-type endopeptidase activity",
  "score": 0.82,
  "structure_tier": "homology_transfer",
  "functional_residues": [
    {"pos": 57, "aa": "H", "saliency": 0.94, "pfam_domain": "PF00089", "known_annotation": "catalytic triad His"},
    {"pos": 102, "aa": "D", "saliency": 0.87, "pfam_domain": "PF00089", "known_annotation": "catalytic triad Asp"},
    {"pos": 195, "aa": "S", "saliency": 0.91, "pfam_domain": "PF00089", "known_annotation": "catalytic triad Ser"}
  ],
  "interpretation": "High-saliency residues match known serine protease catalytic triad (H57-D102-S195)",
  "domain_corroboration": true
}
```

**Level 4: Domain Cross-Reference (with `--saliency`)** [Source: compatibility]

Map GradCAM saliency peaks to known Pfam/InterPro domains:
1. For each predicted GO term, identify Pfam domains overlapping high-saliency residues (top 20% by score)
2. Report whether predicted function is consistent with known domain annotations
3. Flag predictions where high-saliency residues fall outside known domains (potential novel functional sites)

**Note on cross-referencing** [Source: critical-review]: Cross-referencing against Pfam requires running additional annotation tools, which partially defeats the purpose. However, the value is in the *combination* — the saliency map tells you *which* part of a known domain is most important for a *specific* function.

**Level 5: Batch-Level Functional Profile (always included)** [Source: performance]

For metagenomics, community-level profiles matter more than individual annotations:
- GO slim summaries (high-level functional categories)
- Tier breakdown: fraction of predictions using structural vs sequence-only evidence
- Distribution of predictions across GO hierarchy levels
- Comparison with EggNOG-mapper annotations (if available)

### 5.3 Confidence Calibration

Raw DeepFRI scores are not calibrated probabilities. Apply post-hoc calibration:

1. Fit Platt scaling (logistic regression) on held-out Swiss-Prot validation set, mapping raw scores → calibrated probabilities
2. Store calibration parameters per GO term in model package
3. Report both raw score and calibrated probability
4. Define confidence classes:

```
HIGH:        calibrated_prob > 0.7 AND (Tier 1/2) AND domain corroboration
MEDIUM:      calibrated_prob > 0.4 AND (Tier 1/2 OR domain corroboration)
LOW:         calibrated_prob > 0.2
SPECULATIVE: calibrated_prob > 0.1 AND Tier 3 AND no domain corroboration
```

**Caveat** [Source: critical-review]: Calibration is learned on Swiss-Prot proteins (well-studied organisms). It may not transfer to novel Candidatus species from gut microbiome. This limitation must be documented in output metadata.

### 5.4 On-Demand vs. Batch Saliency

Computing GradCAM for all 200K proteins across all GO terms is expensive (~40M backward passes) and mostly unnecessary.

- **Default**: No saliency. Predictions include score + confidence + provenance only.
- **Batch selective**: `--saliency --saliency-top-k 5` computes saliency for top-K GO terms per protein. Adds ~30% runtime.
- **On-demand**: `deepfri interpret --protein UHGP-12345 --go-term GO:0005509` for specific queries post-hoc.

### 5.5 Multi-Method Interpretability (Future) [Source: critical-review]

Given GradCAM's documented limitations, future versions should consider:

| Method | What it shows | Sparsity | Status |
|--------|--------------|----------|--------|
| GradCAM | Broad functional regions | Low | Implemented |
| Excitation Backpropagation | Binary residue importance | High | Future |
| PGExplainer | Per-residue graph-specific relevance | Medium | Future |
| Consensus | Intersection of above methods | Highest | Future |

**Rationale for deferral**: Multi-method interpretability could 10× compute time. GradCAM + domain cross-reference provides sufficient biological context for v1.0. Implement as `--interpret full` mode once core pipeline is validated.

---

## 6. Integration with Existing Bioinformatics Workflows

### 6.1 Pipeline Positioning

DeepFRI-scale fits into standard metagenomics annotation pipelines as a parallel annotation step:

```
Raw reads → Assembly → Gene calling (Prodigal/Pyrodigal) → Protein FASTA
                                                                │
                              ┌─────────────────────────────────┼──────────────────────────┐
                              ▼                                 ▼                          ▼
                        EggNOG-mapper                    DeepFRI-scale                InterProScan
                      (orthology-based)              (structure-aware DL)           (domain-based)
                              │                                 │                          │
                              └─────────────────────────────────┼──────────────────────────┘
                                                                ▼
                                                     Consensus annotation
                                                    (merge & reconcile)
```

### 6.2 Output Formats

| Format | Use Case | Consumers |
|--------|----------|-----------|
| **TSV** (default) | Tab-delimited, one row per protein-GO pair | R, pandas, Excel, custom scripts |
| **GFF3** | Protein sequence features with GO annotations | Genome browsers, Prokka, DRAM |
| **GAF 2.2** | GO Annotation Format (GO Consortium standard) | AmiGO, QuickGO, GOATOOLS, topGO |
| **JSON** | Structured predictions with full metadata | Programmatic access, web UIs |

**GAF 2.2 output** is critical for interoperability with GO enrichment tools:
```
!gaf-version: 2.2
!generated-by: DeepFRI-scale
!go-version: 2024-01-01
UHGP-12345    DeepFRI    GO:0005509    IEA    DeepFRI:GCN    F    calcium ion binding    protein    taxon:9606    20260320    DeepFRI
```

**GFF3 note** [Source: critical-review]: GFF3 for GO terms is semantically awkward since GFF3 is designed for genomic features with coordinates. We annotate protein sequences (not genomes) — valid GFF3 for protein sequence features. If genomic GFF3 is needed, it requires the original Prodigal GFF, adding a dependency.

**Output versioning** [Source: compatibility]: Include format version identifier in output headers. Pin GO ontology version in model metadata; warn on version mismatch (model trained on 2019 GO terms vs current ontology).

**TSV output columns** (backward-compatible with current `export_csv`):
```
protein_id  ontology  go_term  go_name  score  calibrated_prob  confidence  model_type  structure_source  template_id  template_identity
```

### 6.3 Nextflow / Snakemake Integration

**Nextflow DSL2 module** (nf-core compatible):
```nextflow
process DEEPFRI_ANNOTATE {
    container 'ghcr.io/deepfri/deepfri-scale:latest'
    cpus params.deepfri_cpus ?: 8
    memory params.deepfri_memory ?: '32 GB'

    input:
    path fasta

    output:
    path "results/annotations.tsv", emit: annotations
    path "results/annotations.gff", emit: gff

    script:
    """
    deepfri annotate -i ${fasta} -o results/ --threads ${task.cpus} --format tsv,gff --yes
    """
}
```

**Snakemake rule**:
```python
rule deepfri_annotate:
    input: "proteins/{sample}.fasta"
    output: "annotations/{sample}_deepfri.tsv"
    threads: 8
    container: "docker://ghcr.io/deepfri/deepfri-scale:latest"
    shell: "deepfri annotate -i {input} -o annotations/{wildcards.sample}/ --threads {threads} --yes"
```

### 6.4 Annotation Merging

`deepfri merge` command combining DeepFRI with other annotation sources:

```bash
deepfri merge \
  --deepfri results/deepfri.tsv \
  --eggnog results/eggnog.emapper.annotations \
  -o results/merged_annotations.tsv
```

**GO-hierarchy-aware comparison** [Source: compatibility + critical-review]: Use `goatools` library to check ancestor/descendant relationships rather than simple string matching. EggNOG predicting "catalytic activity" (GO:0003824) while DeepFRI predicts child term "oxidoreductase activity" (GO:0016491) is not a conflict — it's different specificity levels.

Output adds columns: `consensus` (`BOTH`, `DEEPFRI_ONLY`, `EGGNOG_ONLY`, `COMPATIBLE` for parent-child, `CONFLICT`).

### 6.5 Python API [Source: usability]

```python
from deepfri_scale import DeepFRIAnnotator

annotator = DeepFRIAnnotator(db_path="~/.deepfri/", device="auto")
results = annotator.annotate("proteins.fasta", ontology=["mf", "bp"])

for protein in results:
    print(protein.id, protein.go_terms, protein.confidence_scores)

# Memory-efficient iterator for large datasets
for batch in annotator.annotate_iter("huge_file.fasta", batch_size=1000):
    process(batch)
```

### 6.6 Container Distribution

```dockerfile
FROM python:3.11-slim
RUN pip install deepfri-scale[full]
RUN deepfri db download --lite
ENTRYPOINT ["deepfri"]
```

Provide: Docker image (GHCR), Singularity/Apptainer image (HPC), Bioconda package.

---

## 7. Modularity and Future Extensibility

### 7.1 Internal Architecture

Design the pipeline as composable stages with Protocol-based interfaces:

```python
class StructureProvider(Protocol):
    def get_contact_map(self, protein_id: str, sequence: str) -> Optional[np.ndarray]: ...

class FeatureProvider(Protocol):
    def compute(self, protein: Protein) -> np.ndarray: ...
    def feature_dim(self) -> int: ...

# Built-in providers
class AFDBStructureProvider(StructureProvider): ...
class MMseqs2StructureProvider(StructureProvider): ...
class ESM2ContactProvider(StructureProvider): ...
class SequenceOneHotFeature(FeatureProvider): ...
```

**Recommended package structure** [Source: compatibility]:

```
deepfri_scale/
├── __init__.py              # Public API: DeepFRIAnnotator
├── cli.py                   # Click-based CLI entry point
├── pipeline.py              # Streaming pipeline orchestrator
├── config.py                # Configuration loading (CLI → env → YAML)
├── predict/
│   ├── __init__.py
│   ├── onnx_runner.py       # ONNX Runtime inference wrapper
│   ├── batcher.py           # Length-bucketed batch assembly
│   ├── calibration.py       # Platt scaling confidence calibration
│   └── gradcam.py           # GradCAM saliency computation
├── structure/
│   ├── __init__.py
│   ├── providers.py         # StructureProvider implementations (AFDB, MMseqs2, ESM-2)
│   ├── contact_map.py       # Contact map transfer, sparse I/O
│   ├── database.py          # Structure DB download, update, versioning
│   └── mmseqs2.py           # MMseqs2 search wrapper
├── io/
│   ├── __init__.py
│   ├── fasta.py             # FASTA parsing with validation
│   ├── writers.py           # TSV, GAF 2.2, GFF3, JSON output writers
│   ├── checkpoint.py        # Checkpoint save/resume
│   └── formats.py           # Format conversion utilities
├── validation/
│   ├── __init__.py
│   ├── preflight.py         # Pre-flight input validation
│   └── doctor.py            # System diagnostic checks
└── utils/
    ├── __init__.py
    ├── hardware.py           # GPU/CPU detection, memory monitoring
    └── logging.py            # Structured logging setup
```

This layout separates concerns cleanly: `predict/` owns inference, `structure/` owns contact map resolution, `io/` owns file formats, `validation/` owns error prevention. Each module is independently testable.

### 7.2 Data Model for Extensibility

```python
@dataclass
class ProteinPredictionInput:
    protein_id: str
    sequence: str
    contact_map: Optional[sparse.coo_matrix] = None
    structure_source: str = "unknown"
    template_identity: Optional[float] = None
    template_plddt: Optional[float] = None
    ppi_graph: Optional[sparse.coo_matrix] = None     # Future: PPI
    embeddings: Optional[np.ndarray] = None           # Future: PLM embeddings
    metadata: dict = field(default_factory=dict)
```

### 7.3 PPI Extension Points

The GCN architecture naturally extends to PPI networks. The adjacency matrix `A` currently encodes intra-protein residue contacts. Future extensions:

- **Multi-graph input**: Protein contact map + PPI graph as separate adjacency matrices
- **Graph-of-graphs**: Protein-level GCN embeddings as nodes in a PPI graph
- **Cross-protein attention**: For protein complexes

**YAGNI principle** [Source: critical-review]: Build clean internal interfaces (Protocol pattern) but do NOT build a plugin registry, dynamic loading, or public plugin API until there is actual demand. PPI data for gut microbiome proteins is extremely sparse (STRING has limited coverage for novel microbes). Keep the door open by ensuring inference can accept additional node features, but don't build the PPI pipeline until data exists.

### 7.4 Model Registry [Source: compatibility]

Support swapping models via configuration without code changes:
```yaml
# models.yaml
models:
  gcn_mf:
    path: models/GCN_MF.onnx
    type: gcn
    ontology: mf
    go_version: "2024-01-01"
    training_dataset: "PDB+SwissModel_2019"
    version: 2.0
```

**Model metadata schema** [Source: compatibility]: Define JSON Schema for `_model_params.json` including GO version, training dataset, architecture parameters, input feature requirements, output dimensions. Currently undefined in the codebase.

---

## 8. Testing and Validation

### 8.1 Unit Tests

| Component | Test | Acceptance Criterion |
|-----------|------|---------------------|
| FASTA parser | Valid/invalid inputs, edge cases (empty seqs, special chars) | Correct parsing, clear error messages |
| `seq2onehot` | Known sequence → expected matrix | Exact match |
| Sparse contact map I/O | Load sparse HDF5, compare to dense | Identical adjacency matrix |
| Length-sorted batcher | 1000 random-length proteins | All processed, padding < 20% waste |
| Contact map transfer | Transfer from template at 50% identity | F1 > 0.85 vs. true contact map |
| ONNX model | Single protein vs TensorFlow output | max(abs(diff)) < 1e-5 |
| CLI argument parsing | All subcommands | Exit 0 valid args, exit 1 invalid |
| Input validation | Nucleotide seqs, FASTQ, empty file, binary file | Appropriate error messages |
| Checkpoint/resume | Kill and restart mid-run | Output identical to uninterrupted run |
| GradCAM | Known model + known input | Saliency sum > 0, correct shape |

### 8.2 Integration Tests

| Test | Input | Expected |
|------|-------|----------|
| End-to-end FASTA | 100 UHGP proteins | TSV with predictions for all 100, no crashes |
| End-to-end PDB | 10 proteins with structures | GCN predictions with saliency |
| Mixed-tier | 100 proteins, 50 with structures | 50 GCN + 50 CNN, all labeled by tier |
| Resume from checkpoint | Kill after 50, restart | Resumes from 51, output identical |
| Scale stress test | 10K proteins | Completes within targets, peak memory < 8 GB |
| Cross-platform | Same 1K proteins on Linux CPU, Linux GPU, macOS CPU | Output consistency (ONNX determinism) |
| Backward compatibility | Original `predict.py` examples | Identical outputs with new system |
| Container test | Docker/Singularity image | Integration test suite passes inside container |

### 8.3 Validation Against Ground Truth

**Benchmark dataset**: CAFA (Critical Assessment of Function Annotation) benchmark set with experimentally validated GO annotations.

| Metric | CNN baseline | GCN (homology cmap) | GCN (predicted) | Target |
|--------|-------------|---------------------|-----------------|--------|
| F-max (MF) | 0.40-0.45 | 0.50-0.55 | 0.53-0.58 | ≥0.50 |
| F-max (BP) | 0.30-0.35 | 0.38-0.42 | 0.40-0.44 | ≥0.38 |
| F-max (CC) | 0.50-0.55 | 0.57-0.62 | 0.59-0.64 | ≥0.57 |

**Contact map transfer validation**: For 1000 proteins with known structures, compare GCN predictions using (a) true contact map vs (b) homology-transferred contact map. Expected F-max drop: <5% at >30% sequence identity.

**Cross-method concordance**: Run EggNOG-mapper and InterProScan on same set. Compare annotation coverage, agreement rate, unique predictions. Expected: >70% GO term overlap for broad categories.

### 8.4 Negative Controls [Source: critical-review]

- **Shuffled sequences**: Shuffle protein sequences and verify predictions degrade. Sanity check that the model uses sequence information, not just length/composition.
- **Per-GO-term precision**: Track precision per GO term, not just aggregate F-max — catch systematic over-prediction of common terms (e.g., "catalytic activity").

### 8.5 Regression Test Suite

- **Golden set**: 500 proteins with frozen expected outputs.
- Every code change: verify predictions deviate by <1e-4 from reference.
- CI pipeline: GitHub Actions CPU tests (~10 min), GPU tests on self-hosted runner (weekly).
- **ONNX version sensitivity** [Source: critical-review]: ONNX quantization can produce slightly different results across versions. Include tolerance thresholds in golden set.

### 8.6 User Acceptance Testing [Source: usability]

- Recruit 3-5 microbiome researchers to test CLI on their own data.
- Measure: time to first successful annotation, errors encountered, error message clarity.
- Target: first successful run within 10 minutes of `pip install`.

### 8.7 Honesty About Validation Limitations [Source: critical-review]

**There is no ground truth for most UHGP proteins.** We validate on Swiss-Prot proteins with experimental annotations, but these are the *easy* proteins — well-studied, with many homologs. The proteins we actually care about (novel, uncharacterized gut microbiome proteins) have no ground truth. Our validation tells us the tool works on proteins it doesn't need to work on.

**Concordance with eggNOG is circular.** If both tools are wrong in the same way (e.g., both over-predict "catalytic activity"), concordance looks great but accuracy is poor.

**Expert review is not scalable.** "Expert review of 50 predictions" is statistically weak and not reproducible. But there's no alternative for truly novel proteins.

**Mitigation**: Track per-GO-term precision; honestly report coverage and confidence tiers; don't present all predictions as equally reliable; include negative controls; use CAFA benchmark when available.

---

## 9. Resource Requirements and Performance Targets

### 9.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|------------|
| CPU | 4+ cores (modern x86_64 or Apple Silicon) |
| RAM | 16 GB minimum |
| Disk | 10 GB (lite database + models + output) |
| GPU | Not required |
| OS | macOS 12+, Ubuntu 20.04+, Windows 10+ (WSL2) |
| Python | 3.9-3.12 |
| Network | Required for initial database download only |

**Performance**: ~200K proteins in ~48 hours. Peak RAM: ~4-10 GB. CPU-only with ONNX INT8. ESM-2 8M variant for Tier 3. Saliency disabled by default.

**User experience**: `pip install deepfri-scale && deepfri db download --lite && deepfri annotate -i proteins.fasta -o results/` → results overnight for small datasets.

**Laptop-specific optimizations**:
- Lite database (Swiss-Prot only, 5 GB)
- Auto batch size reduction based on available RAM
- ESM-2 8M variant for Tier 3 (instead of 650M)
- Saliency off by default

**Apple Silicon note** [Source: critical-review]: ONNX Runtime's ARM optimizations have improved but are not at parity with x86. Actual laptop performance could be 2-3× slower than estimated. Benchmark on Apple Silicon hardware early.

### 9.2 Standard Configuration (Bioinformatician's Workstation)

| Resource | Requirement |
|----------|------------|
| CPU | 16+ cores |
| RAM | 64 GB |
| Disk | 80 GB (full database + output) |
| GPU | Optional (NVIDIA with ≥8 GB VRAM) |

**Performance**: ~200K proteins in 3-4 hours (GPU) or 12 hours (CPU). Peak RAM: ~16-24 GB.

### 9.3 Full Configuration (HPC Node)

| Resource | Requirement |
|----------|------------|
| CPU | 32+ cores |
| RAM | 128 GB+ |
| Disk | 100 GB+ (shared filesystem acceptable) |
| GPU | 1-4× NVIDIA A100/H100 |

**Performance**: ~200K proteins in 1-2 hours. Multi-GPU with data parallelism.

**HPC-specific features**:
- SLURM job script templates in documentation
- `--distributed` mode: split FASTA across nodes, merge results
- Shared database on network filesystem with file locking
- Singularity/Apptainer images (Docker not allowed on most HPC)
- **Concurrent access** [Source: compatibility]: HDF5 supports SWMR (Single Writer Multiple Reader) mode. Alternatively, each HPC job writes to a job-local cache, merged post-hoc.
- **SSD requirement** [Source: critical-review]: Random access to structure databases on spinning disks can be very slow. Document SSD requirement explicitly.

### 9.4 Storage Budget

| Component | Size |
|-----------|------|
| ONNX models (4 ontologies × 2 model types) | ~200 MB |
| Structure database (full) | ~60 GB |
| Structure database (lite) | ~5 GB |
| MMseqs2 index | ~15 GB |
| ESM-2 650M model (optional, Tier 3) | ~2.5 GB |
| ESM-2 8M model (laptop fallback) | ~35 MB |
| Contact map cache for 200K proteins | ~200-600 MB |
| Output per 200K proteins | ~2-5 GB |

### 9.5 Memory Budget

| Component | Memory |
|-----------|--------|
| ONNX models (4 ontologies) | ~200 MB |
| MMseqs2 index (gut subset) | ~4-8 GB |
| Batch of 32 contact maps (avg 500 residues) | ~32 MB |
| Streaming buffer (1000 proteins) | ~1-2 GB |
| Working overhead | ~2 GB |
| **Total peak (standard)** | **~8-12 GB** |

For laptop: reduce batch size to 8, streaming buffer to 500 proteins → peak ~4-6 GB.

---

## 10. What This Plan Does NOT Solve [Source: critical-review]

To maintain intellectual honesty:

1. **DeepFRI's fundamental accuracy ceiling.** The model's F-max on BP is ~0.40. No amount of engineering will fix a model accuracy problem. If higher accuracy is needed, evaluate different models (ProtTrans + GCN, ESM-2 fine-tuned for GO prediction).

2. **The "dark proteome."** For proteins with no sequence or structural homologs — truly novel proteins — both GCN and CNN will struggle. These proteins need experimental characterization, not better software.

3. **GO term specificity vs. coverage tradeoff.** DeepFRI predicts more GO terms than eggNOG but at lower specificity. Some users need precise annotations; others need broad coverage. This is a modeling choice, not an engineering problem.

4. **Reproducibility across ONNX versions.** Quantization and graph optimization can produce slightly different numerical results across versions. Document and include tolerance thresholds.

5. **Calibration transfer to novel taxa.** Confidence calibration learned on Swiss-Prot (well-studied organisms) may not transfer to novel Candidatus species from gut microbiome.

---

## 11. Implementation Roadmap

### Phase 1: Foundation (Weeks 1-4)

1. **Week 1**: ONNX model conversion and baseline benchmarking
   - Convert TF models to ONNX; validate numerical equivalence (max diff < 1e-5)
   - **Run baseline benchmark on 1K-10K UHGP proteins** to identify actual bottlenecks before optimizing
   - Deliverable: ONNX models + bottleneck profile

2. **Week 2**: Structure database and Tier 1 lookup
   - Build AFDB contact map extraction pipeline
   - Implement HDF5 sparse storage
   - Build UniProt → contact map index
   - Deliverable: `deepfri db download` works

3. **Week 3**: MMseqs2 integration (Tier 2) + contact map transfer
   - Implement MMseqs2 search wrapper
   - Contact map transfer from alignment
   - Confidence scoring per protein
   - Deliverable: Tier 1+2 structure resolution end-to-end

4. **Week 4**: Batched inference pipeline
   - Length bucketing and batch assembly
   - Producer-consumer streaming architecture
   - Checkpointing and resume
   - Deliverable: End-to-end pipeline processes 10K proteins

### Phase 2: Usability and Interpretability (Weeks 5-8)

5. **Week 5**: CLI implementation
   - Click-based CLI with all subcommands
   - Input validation and error protection (biology-aware messages)
   - Progress reporting with tier breakdown
   - `deepfri doctor` diagnostic command

6. **Week 6**: Interpretability
   - GradCAM saliency in batched pipeline (all ontologies)
   - Prediction provenance metadata (Level 1+2)
   - Domain cross-reference (Pfam overlap)
   - Confidence calibration (Platt scaling)

7. **Week 7**: ESM-2 integration (Tier 3) and hardware adaptation
   - ESM-2 contact prediction for orphan proteins
   - Hardware auto-detection and adaptive batch sizing
   - OOM protection
   - Deliverable: All three tiers functional

8. **Week 8**: Packaging and testing
   - PyPI package, conda recipe, Docker/Singularity images
   - Unit + integration test suite
   - Golden set regression tests + negative controls
   - Deliverable: `pip install deepfri-scale` works

### Phase 3: Integration and Validation (Weeks 9-12)

9. **Week 9-10**: Workflow integration
   - Nextflow and Snakemake modules
   - Output format implementations (GFF3, GAF 2.2)
   - EggNOG-mapper merge utility (GO-hierarchy-aware)
   - Python API

10. **Week 11-12**: Validation at scale
    - Full 200K UHGP annotation run
    - CAFA benchmark evaluation
    - Cross-method comparison with EggNOG-mapper/InterProScan
    - Negative control validation (shuffled sequences)
    - User acceptance testing with 3-5 researchers
    - Performance profiling across hardware configurations
    - Documentation and tutorials
    - Deliverable: Validated v1.0 release

### Phase 4: Extensions (Post-launch)

- Multi-GPU distributed inference
- Multi-method interpretability (ExcitationBP, PGExplainer)
- HTML interactive reports with Plotly.js [Source: usability]
- PPI features (when data becomes available)
- Model retraining pipeline
- Galaxy Project integration

**Total estimated timeline**: 12 weeks for a single developer; 8 weeks with two.

---

## 12. Risk Mitigation

| Risk | Severity | Likelihood | Mitigation |
|------|----------|------------|------------|
| ONNX conversion fails for GCN custom layers | High | Medium | Test Week 1 Day 1. Fallback: `tf.function` + XLA (1.5-3× speedup vs 4-8× for ONNX) |
| GCN batching too complex to implement | High | Medium | Fall back to sequential GCN + parallelism across ontologies (3-4× speedup) |
| Contact map transfer degrades for novel proteins | High | Medium | Track/report GCN/CNN split; pLDDT filtering; validate on novel protein subsets |
| MMseqs2 pip-install friction blocks adoption | Medium | High | Docker/Singularity; auto-detect + install instructions; Bioconda |
| GradCAM interpretability is misleading | High | High (per literature) | Domain cross-reference; honest confidence tiers; document limitations |
| 60 GB database too large for some users | Medium | Medium | Lite preset (5 GB); clear disk space checks |
| Calibration doesn't transfer to novel taxa | Medium | High | Report limitations; per-taxon confidence when possible |
| ONNX Runtime GPU requires matching CUDA | Medium | High | CPU as default; GPU as optional extra; Docker mitigates |
| Laptop performance unacceptably slow | Medium | Medium | INT8 quantization; lite database; guide to cloud/HPC |
| GO ontology drift (model trained on 2019 terms) | Medium | High | Include GO version in metadata; provide term mapping; warn users |
| Concurrent HPC cache access corruption | Medium | Low | File-based locking; HDF5 SWMR mode; job-local cache option [Source: compatibility] |

---

## 13. Success Criteria

1. **Functional**: 200K UHGP proteins annotated with ≥70% receiving at least one GO term above confidence threshold.
2. **Performance**: Full run in <4 hours on workstation with GPU; <48 hours on laptop.
3. **Accuracy**: F-max on Swiss-Prot test set matches published DeepFRI (MF: ≥0.50, BP: ≥0.38, CC: ≥0.57).
4. **Usability**: New user achieves first annotation within 10 minutes of installation.
5. **Reliability**: Zero silent failures. Every error produces actionable message. Checkpoint/resume works.
6. **Interpretability**: Every prediction includes provenance metadata. GradCAM + domain context available. Biologists can assess reliability without ML expertise.
7. **Integration**: Drop-in Nextflow/Snakemake modules. GAF 2.2 output validates against GO Consortium spec.

---

## Appendix A: Comparison Analysis

### Dimension Winners

| Dimension | Weight | Winner | Justification |
|-----------|--------|--------|---------------|
| Architecture & Scalability | 3 | critical-review | Most grounded in existing mDeepFRI work; most honest about limitations |
| Usability & Biologist Experience | 3 | usability | Comprehensive error protection, guided workflows, 10-minute learnability target |
| ML Pipeline Optimization | 2 | performance | Most detailed bottleneck analysis with concrete padding calculations |
| Integration & Extensibility | 1 | compatibility | Most comprehensive output formats and ecosystem awareness |
| Testing & Validation | 1 | critical-review | Intellectually honest; negative controls; acknowledges validation limits |

### Weighted Scores

| Plan | Architecture (×3) | Usability (×3) | ML Pipeline (×2) | Integration (×1) | Testing (×1) | Total |
|------|-------------------|----------------|-------------------|-------------------|---------------|-------|
| compatibility | 0 | 0 | 0 | 1 | 0 | **1** |
| critical-review | 3 | 0 | 0 | 0 | 1 | **4** |
| performance | 0 | 0 | 2 | 0 | 0 | **2** |
| usability | 0 | 3 | 0 | 0 | 0 | **3** |

### Key Disagreement Resolutions

| Disagreement | Classification | Resolution |
|-------------|----------------|------------|
| Build from scratch vs extend mDeepFRI | GENUINE TRADE-OFF | Extend mDeepFRI (pragmatic, proven) |
| TensorFlow vs ONNX | ARBITRARY DIVERGENCE | ONNX (broader platform support, proven speedup) |
| GCN batching feasibility | COMPLEMENTARY | Use performance's length-bucketing with critical-review's risk warning |
| Plugin scope (full registry vs YAGNI) | GENUINE TRADE-OFF | Internal Protocol interfaces, no public plugin API |
| GradCAM alone vs multi-method | COMPLEMENTARY | GradCAM + domain cross-reference for v1.0; multi-method deferred |
| Interactive vs non-interactive setup | GENUINE TRADE-OFF | Interactive default + `--yes` flag for scripts |
| Database size options | ARBITRARY DIVERGENCE | usability's tiered download approach (lite/full) |

### Unique Insights Incorporated

- **[Source: critical-review]**: mDeepFRI as base; devil's advocate weaknesses for each section; GradCAM literature critique (Godfrey et al. 2024); "What This Plan Does NOT Solve" section; shuffled sequence negative controls; concordance ≠ accuracy; ONNX version reproducibility concern
- **[Source: usability]**: `deepfri doctor`; pre-flight biology-aware validation; interactive first-run; OOM protection; per-GO-term model performance in output; novelty score; 10-minute learnability target; user acceptance testing; ESM-2 8M CPU fallback
- **[Source: performance]**: Padding overhead analysis (70%→10-15%); per-stage bottleneck breakdown; cost estimates (AWS pricing); degradation points at 500K/2M/5M proteins; "profile before optimizing" principle; multi-ontology model loading optimization
- **[Source: compatibility]**: GAF 2.2 strict compliance; model registry YAML; domain-level decomposition for multi-domain proteins; `deepfri convert` and `deepfri benchmark` commands; versioned output schema; SWMR for HPC concurrent access; error handling contract (exit codes)

### Unique Insights Excluded

- **compatibility: SWISS-MODEL API integration** — Rate-limited (50 req/min), AFDB largely supersedes it. Marginal benefit for added complexity.
- **compatibility: Parquet output format** — Useful for analytics but not standard in bioinformatics. Add post-v1.0 if demand exists.
- **compatibility: KEGG-compatible format** — EC numbers already in TSV output; dedicated KEGG format is niche.
- **compatibility: TensorRT conversion** — ONNX Runtime with CUDA is sufficient; TensorRT adds NVIDIA-specific complexity.
- **compatibility: S3-compatible object storage** — Over-engineered for v1.0. Local filesystem + network FS covers all use cases.
- **usability: HTML report with Plotly.js** — Significant implementation effort for a nice-to-have. Deferred to Phase 4.
- **performance: Option B multi-head model fusion** — Requires retraining models with shared backbone. Not feasible without training infrastructure. Option A (load all, run sequentially) is sufficient.
