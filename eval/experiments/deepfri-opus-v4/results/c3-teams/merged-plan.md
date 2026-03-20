# Merged Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

---

### 1. Executive Summary

This plan transforms DeepFRI from a single-protein analysis tool into a production-ready metagenomics annotation pipeline capable of processing 200K+ proteins from the UHGP catalog. The design addresses six critical gaps: structure dependency at scale, inference speed, storage efficiency, usability for biologists without ML expertise, interpretability with biological explanations, and integration with existing bioinformatics workflows.

The core strategy is: (1) a four-tier structure resolution cascade combining pre-computed database lookups, structural homology transfer, ESM-2 attention-derived contact maps, and CNN sequence-only fallback; (2) ONNX Runtime conversion with length-bucketed dynamic batching for 2-5x speedup; (3) a pip-installable CLI package (`deepfri-scale`) with biologist-friendly defaults, progressive disclosure, and diagnostic tooling; (4) multi-level interpretability providing biological explanations, not just scores; and (5) comprehensive output format support for seamless workflow integration.

**Scale target**: 200K proteins from UHGP-50 or UHGP-90 clusters, completing in <8 hours on a GPU workstation, <24 hours on a workstation CPU, or <72 hours on a laptop CPU.

**Devil's advocate caveat** [Source: critical-review]: The biggest risk is that ONNX conversion of DeepFRI's custom Keras layers (MultiGraphConv, SumPooling, FuncPredictor) may be non-trivial and could require reimplementation. The second biggest risk is that contact map transfer may produce low-quality inputs for truly novel proteins. Both risks are addressed with explicit fallbacks in each section. Additionally, protein language models (ESM-2, ProtTrans) can now predict function directly from sequence with competitive accuracy — if the CNN fallback handles >20% of proteins, a fine-tuned ESM-2 model may outperform DeepFRI entirely, making the contact map pipeline unnecessary. This strategic question should be tracked for v2.

---

### 2. Architecture Overview

```
+-------------------------------------------------------------+
|                    deepfri-scale CLI                          |
|  deepfri-scale annotate -i input.fasta -o results/           |
+----------------------------+--------------------------------+
                             |
  +--------------------------v---------------------------------+
  |   Pipeline Orchestrator (chunking, parallelism, resume)     |
  +----------------------------+-------------------------------+
                               |
  +----------------------------v-------------------------------+
  |  Stage 1: Structure Resolution                              |
  |  +-------------+ +---------------+ +---------------------+ |
  |  | Tier 1:     | | Tier 2:       | | Tier 3:             | |
  |  | DB Lookup   | | Foldseek      | | ESM-2 Contact Maps  | |
  |  | (AFDB, ESM  | | Homology      | | (attention-derived) | |
  |  |  Atlas)     | | Transfer      | |                     | |
  |  +------+------+ +-------+-------+ +----------+----------+ |
  |         +----------------+--------------------+             |
  |                          v                                  |
  |             Contact Map Cache (SQLite + NPZ)                |
  +----------------------------+-------------------------------+
                               |
  +----------------------------v-------------------------------+
  |  Stage 2: Batch Inference                                   |
  |  +---------------+ +--------------+ +--------------------+ |
  |  | Length-based   | | ONNX Runtime | | Multi-Ontology     | |
  |  | Bucketing     | | Batch Engine | | Parallel Inference | |
  |  +-------+-------+ +------+-------+ +---------+----------+ |
  |          +----------------+-------------------+             |
  +----------------------------+-------------------------------+
                               |
  +----------------------------v-------------------------------+
  |  Stage 3: Post-Processing & Interpretability                |
  |  +--------------+ +--------------+ +---------------------+ |
  |  | GradCAM      | | GO Enrichment| | Output Formatters   | |
  |  | Saliency     | | Context      | | GAF/TSV/JSON/GFF3   | |
  |  +--------------+ +--------------+ +---------------------+ |
  +------------------------------------------------------------+
```

**Data Flow** [Source: performance]:
1. **Input**: FASTA file (or directory of FASTA files) containing protein sequences
2. **Structure Resolution**: Each protein is routed through the 4-tier structure resolution pipeline with back-pressure flow control
3. **Contact Map Cache**: Resolved contact maps stored in SQLite-backed cache with WAL mode for concurrent access
4. **Batch Inference**: Proteins grouped by length buckets, padded, and processed in batches through ONNX-converted GCN/CNN models
5. **Post-processing**: Predictions filtered by calibrated confidence thresholds, annotated with GO metadata, GradCAM saliency computed on demand
6. **Output**: Results in GAF 2.1, TSV (EggNOG-mapper compatible), GFF3, and JSON formats

---

### 3. Structure Resolution for Proteins Without Known 3D Structures

#### 3.1 Four-Tier Structure Acquisition Strategy

The original DeepFRI GCN model takes two inputs: an adjacency matrix `A` (contact map from 3D structure, thresholded at 10 Angstrom on C-alpha distances) and a one-hot encoded sequence `S`. The CNN fallback takes only `S`. For 200K UHGP proteins where most lack experimental structures:

**Tier 1: Pre-computed Structure Database Lookup (fastest, expected hit: ~40-60%)**

- Build a local MMseqs2 index of UniProt accessions from AlphaFold Database (214M+ structures) and ESM Metagenomic Atlas (617M metagenomic structures, many from gut microbiome) [Source: performance]
- Separately, build a Foldseek database from AFDB v4 gut microbiome-relevant species (from UHGG species list) using FoldComp format (13 bytes/residue) for storage efficiency [Source: compatibility]
- For each query protein, run MMseqs2 search (sensitivity -s 7.5) accepting hits with sequence identity >=90% and coverage >=80% [Source: performance] — OR run `foldseek easy-search` in sequence mode accepting hits with TM-score >= 0.7 and sequence identity >= 30% [Source: compatibility]
- Extract matched structures and compute C-alpha distance matrix -> binary contact map at 10 Angstrom threshold
- **Storage**: FoldComp format for structure DB (~780 MB for 200K proteins at 13 bytes/residue x 300 avg residues) [Source: compatibility]; pre-computed contact maps as sparse NPZ (~2-4 GB)
- **Performance target**: Complete Tier 1 for 200K sequences in <2 hours on 8 CPU cores

**Rationale for dual search strategy**: MMseqs2 provides faster pure-sequence search at high identity thresholds; Foldseek captures structural homologs at lower sequence identity. Use MMseqs2 first (faster), then Foldseek for remaining unresolved proteins. This maximizes coverage.

**Threshold rationale** [Source: critical-review]: The 90% identity threshold for MMseqs2 Tier 1 is conservative — at this level, structural homology is near-certain. The 30% identity threshold for Foldseek Tier 1b is based on the established "twilight zone" of protein homology; below ~30% identity, homology models can have significant structural errors, especially in loop regions. However, the DeepFRI authors note that "the sequence branch has the largest weight" in the GCN architecture, meaning even imperfect contact maps have relatively minor effect on final predictions — the model is robust to structural noise.

**Tier 2: Structural Homology Transfer via Foldseek (expected hit: ~20-30% of remaining)**

- For proteins without direct database matches in Tier 1, use Foldseek's 3Di structural alphabet to search AFDB50/PDB70 for structural analogs
- Accept Foldseek hits with TM-score >= 0.5 and transfer the contact map from the best structural alignment, with residue mapping
- Quality filter: reject transferred maps where alignment coverage < 70% of the query [Source: compatibility]
- Fill alignment gaps with predicted contacts from ESM-2 attention patterns (hybrid approach) [Source: usability]
- Validate transferred map density against expected values for the protein length
- **Justification**: Contact maps are more conserved than sequences across evolutionary distances; Foldseek is 4-5 orders of magnitude faster than TM-align [Source: performance]
- **Storage**: Foldseek PDB70 database ~15 GB; AFDB50 subset ~100 GB (use gut microbiome subset for manageable size)
- **Performance target**: Complete Tier 2 for 80K sequences in <4 hours on 8 CPU cores

**Tier 3: ESM-2 Attention-Derived Contact Maps (fallback for remaining ~10-20%)**

- For proteins with no structural matches, derive contact maps from ESM-2 (esm2_t33_650M_UR50D, 650M parameters) attention patterns without running full structure prediction [Source: performance]
- Extract attention matrices from top 6 layers (layers 28-33), apply Average Product Correction (APC) to remove phylogenetic bias [Source: performance]
- Symmetrize and threshold the averaged attention matrix to produce a binary contact map
- Threshold calibrated against known structures: optimize precision@L/5 on a validation set of 1,000 PDB structures [Source: performance]
- ESM-2 attention heads learn residue-residue contacts with ~60-70% precision at L/5 long-range contacts — sufficient for DeepFRI's GCN which tolerates noisy contacts (the DeepFRI paper notes "significant de-noising capability") [Source: compatibility]
- **Confidence gate**: If mean attention weight is below calibrated threshold, fall back to Tier 4 [Source: performance]
- **Concrete parameters**: ~0.3 sec/protein on GPU (A100), ~3 sec/protein on CPU; 2.5 GB GPU for model + ~1 GB for batch of 8
- **CPU fallback**: ESM-2-8M (~30 MB bundled) for CPU-only users at ~2s/protein with lower accuracy (~0.30 long-range P@L) [Source: compatibility]
- **GPU alternative**: Users with GPU may optionally use ESMFold for actual structure prediction (--structure-source esmfold), producing higher quality contact maps at ~1-3 seconds per protein [Source: usability]. This is offered as an opt-in flag, not default, because it requires more GPU memory.

**Tier 4: Sequence-Only CNN Fallback (no structure required)**

- The original DeepFRI ships both GCN and CNN models. The CNN takes only one-hot encoded sequence (no contact map)
- Tag predictions with "sequence-only" flag and lower confidence modifier
- **Performance trade-off**: CNN-only predictions have lower F-max (typically 0.3-0.4 for MF vs 0.5-0.6 for GCN) but provide predictions for every input protein
- Expected usage: ~5-15% of proteins

#### 3.2 Structure Resolution Decision Logic

```python
def resolve_structure(protein_id, sequence, config):
    # Tier 1a: MMseqs2 database lookup (fastest)
    if config.enable_mmseqs2:
        hit = mmseqs2_search(sequence, config.afdb_index, min_identity=0.9, min_coverage=0.8)
        if hit:
            return load_contact_map(hit.structure_path), "tier1_db"
        # Also check ESM Atlas for metagenomic structures
        hit = mmseqs2_search(sequence, config.esm_atlas_index, min_identity=0.9, min_coverage=0.8)
        if hit:
            return load_contact_map(hit.structure_path), "tier1_atlas"

    # Tier 1b: Foldseek sequence-mode search (captures more distant homologs)
    if config.enable_foldseek:
        hit = foldseek_search(sequence, config.foldseek_db)
        if hit and hit.tm_score >= 0.7 and hit.seq_id >= 0.3:
            return load_contact_map_from_structure(hit.structure_path), "tier1_foldseek"

    # Tier 2: Foldseek structural homology transfer
    if config.enable_foldseek:
        approx_cmap = esm2_attention_contacts(sequence)  # Quick approximate
        foldseek_hit = foldseek_search(approx_cmap, config.pdb70_db, min_tm=0.5)
        if foldseek_hit and foldseek_hit.coverage >= 0.7:
            return transfer_contact_map(foldseek_hit, sequence), "tier2_foldseek"

    # Tier 3: ESM-2 predicted contact map
    if config.enable_esm:
        contact_map, confidence = esm2_attention_contacts(
            sequence, model=config.esm_model, return_confidence=True
        )
        if confidence > config.esm_confidence_threshold:
            return contact_map, "tier3_esm2"

    # Tier 4: Sequence-only (CNN path)
    return None, "tier4_cnn"
```

Each protein's resolution tier is recorded in output metadata so users know the provenance of each prediction.

#### 3.3 Pre-built UHGP Structure Index [Source: critical-review]

For the specific 200K UHGP target, pre-compute all contact maps during the release pipeline:
1. Run MMseqs2 + Foldseek search of all 200K UHGP sequences against AFDB + ESM Atlas + PDB
2. For each match, extract the contact map and store it
3. Package as a downloadable archive (~500 MB estimated)

This shifts computational cost from the user to the release pipeline. A biologist downloads the pre-built index and runs inference immediately. The index is versioned and can be rebuilt as databases update.

#### 3.4 Error Protection in Tier Selection [Source: usability]

- **Confidence tracking**: Each prediction tagged with tier used and corresponding confidence metric (sequence identity, TM-score, pLDDT, attention confidence, or "sequence-only")
- **User override**: CLI flags allow forcing a specific tier (e.g., `--structure-source esmfold-only` for consistency)
- **Automatic validation**: Contact maps sanity-checked (matrix symmetry, reasonable density, sequence length match) before GCN inference
- **Fallback guarantee**: If any tier fails (e.g., ESM-2 OOM), pipeline automatically falls back to the next tier rather than crashing
- **AlphaFold pLDDT filtering**: Mask contact map regions where template pLDDT < 50 to avoid misleading the GCN with unreliable structure regions [Source: critical-review]

#### 3.5 Integration Risks: Structure Resolution

| Risk | Probability | Impact | Mitigation |
|------|------------|--------|-----------|
| Foldseek database version mismatch (AFDB v4 vs v5) | Medium | Medium | Pin database version in config; validate checksums; provide `deepfri-scale db update` [Source: compatibility] |
| ESM-2 model weights unavailable (network issues) | Low | Medium | Bundle ESM-2-8M weights (~30 MB) in package; larger models downloaded on first use with retry [Source: compatibility] |
| AlphaFold DB covers <30% of UHGP proteins | Medium | High | Measure actual coverage in Phase 1; if <50%, add ESMFold as opt-in Tier 3.5 for GPU users [Source: critical-review] |
| Contact map quality varies by tier (GCN accuracy degrades) | High | Medium | Tag predictions with source; report per-tier confidence calibration; validate F-max degradation thresholds per tier [Source: performance] |
| ESM-2 OOM on sequences >1024 residues | Low-Medium | Medium | Cap at 1024 residues; chunk longer sequences with 128-residue overlap; fallback to CNN [Source: performance] |
| Foldseek/FoldComp binary incompatibility across platforms | Medium | Medium | Pin binary versions; provide conda packages; Docker as universal fallback [Source: compatibility] |

---

### 4. Storage Strategy

#### 4.1 Contact Map Cache

**Format**: SQLite database with BLOB storage of compressed sparse matrices [Source: performance], providing single-file portability, no server requirement, and concurrent read support via WAL mode.

```sql
CREATE TABLE contact_maps (
    protein_id TEXT PRIMARY KEY,
    sequence_hash TEXT NOT NULL,        -- SHA256 of sequence for dedup
    cmap BLOB NOT NULL,                 -- zlib-compressed scipy.sparse.csr_matrix in NPZ format
    resolution_tier TEXT NOT NULL,      -- tier1_db, tier1_atlas, tier1_foldseek, tier2_foldseek, tier3_esm2, tier4_cnn
    confidence REAL,                    -- structure confidence (seq_id, TM-score, pLDDT, attention weight)
    seq_length INTEGER NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_sequence_hash ON contact_maps(sequence_hash);
```

- Contact maps keyed by SHA-256 hash of protein sequence, enabling deduplication [Source: compatibility]
- Cache is append-only with O(1) lookup by sequence hash or protein ID
- `deepfri-scale db build` pre-populates the cache for a given FASTA file
- For HPC with parallel writes, SQLite WAL mode enables concurrent reads; use file-level locking (fcntl) for write safety [Source: compatibility]

#### 4.2 Storage Size Estimates

| Component | Format | Size Estimate (200K proteins) | Notes |
|-----------|--------|-------------------------------|-------|
| FoldComp structure DB | `.fcz` | ~780 MB | 13 bytes/residue x 300 avg residues x 200K [Source: compatibility] |
| Precomputed contact maps | `.npz` (sparse) | ~2-4 GB | Sparse adjacency, ~5-10% dense |
| Foldseek PDB70 index | Binary | ~15 GB | For structural homology search |
| MMseqs2 AFDB index | Binary | ~30 GB | For sequence search (standard config) |
| ESM-2 model weights | Binary | ~2.5 GB (650M) or ~30 MB (8M) | Downloaded on first use |
| **Total (minimal)** | | **~5 GB** | Models + pre-built UHGP cache |
| **Total (standard)** | | **~50 GB** | + Foldseek + MMseqs2 indexes |

#### 4.3 Caching Architecture

```
~/.deepfri-scale/
+-- config.yaml                    # User configuration
+-- models/
|   +-- deepfri/                   # Original DeepFRI weights (.hdf5)
|   +-- deepfri-onnx/              # Converted ONNX models
|   +-- esm2/                      # ESM-2 weights (downloaded on first use)
|   +-- calibration/               # Platt scaling / isotonic regression models
+-- databases/
|   +-- foldseek/                  # Foldseek structure DB
|   +-- mmseqs2/                   # MMseqs2 sequence DB
|   +-- foldcomp/                  # FoldComp compressed structures
+-- cache/
|   +-- contact_maps.db            # SQLite contact map cache
|   +-- predictions/               # Cached prediction results
+-- bin/                           # Auto-downloaded binaries (mmseqs2, foldseek)
```

#### 4.4 Pre-built Database Bundles [Source: performance]

```bash
deepfri-scale setup --preset minimal    # ~2 GB: DeepFRI ONNX models + pre-built UHGP contact maps
deepfri-scale setup --preset standard   # ~50 GB: + Foldseek PDB70 + MMseqs2 AFDB gut subset
deepfri-scale setup --preset full       # ~150 GB: + Full AFDB50 + ESM Atlas gut subset + ESM-2-650M
```

#### 4.5 Interface Contracts: Storage [Source: compatibility]

- **Contact map format**: NumPy `.npz` with keys `C_alpha` (distance matrix, float32) and `seqres` (string). This matches the original DeepFRI expected format in `Predictor._load_cmap()`.
- **Structure format**: PDB files accepted as input, converted to FoldComp `.fcz` for storage. Decompressed on-the-fly when needed.
- **Cache invalidation**: Contact maps are immutable (keyed by sequence hash). Model version changes require cache clear via `deepfri-scale cache clear`.

#### 4.6 Disk I/O Optimization [Source: performance]

- **SSD requirement**: Document that HDD will bottleneck random-access contact map lookups
- **Memory-mapped access**: Use memory-mapped I/O for MMseqs2/Foldseek databases
- **Prefetching**: During batched inference, prefetch next batch's contact maps while current batch is on GPU

---

### 5. Inference Optimization

#### 5.1 Current Bottlenecks in DeepFRI

From the codebase analysis:
- **Single-protein inference loop**: `Predictor` processes one protein at a time, accumulating results in Python lists
- **TensorFlow 2.3.1 dependency**: Outdated TF version with no XLA compilation, mixed precision, or graph optimization
- **No batching**: `self.model([A, S], training=False)` called per-protein with individual adjacency matrices
- **Redundant model loading**: Keras model + JSON metadata loaded per-ontology (4 ontologies: mf, bp, cc, ec)

#### 5.2 Model Conversion: TensorFlow -> ONNX

DeepFRI uses custom Keras layers (`GraphConv`, `MultiGraphConv`, `FuncPredictor`, `SumPooling`). The conversion strategy:

**Preferred approach** [Source: performance]: Write a custom ONNX export script that rebuilds the model using only standard TF ops (MatMul, SparseTensorDenseMatMul, Concat, etc.), then convert. This avoids tf2onnx custom op issues entirely.
- `GraphConv` -> sparse matrix multiply + dense + activation (ELU)
- `MultiGraphConv` -> 3x graph convolutions (raw, asymmetric-norm, symmetric-norm) + concatenation
- `SumPooling` -> ReduceSum along axis 1
- `FuncPredictor` -> Dense + Reshape + Softmax

**Optimization** [Source: critical-review]: Create multiple ONNX models for different length bins, each with fixed input shapes. Fixed-batch-size ONNX models can be up to 50x faster than dynamic-shape models due to aggressive graph optimization.

**Validation**: Compare ONNX output against TensorFlow output on 100 test proteins; max absolute difference must be < 1e-5 [Source: compatibility].

**Expected speedup**: 2-5x on CPU, 1.5-3x on GPU based on ONNX Runtime benchmarks for GCN architectures [Source: performance].

**Fallback**: If ONNX conversion fails for any model variant:
1. Keep TensorFlow as backend with `tf.function` JIT compilation and XLA optimization [Source: compatibility]
2. Rewrite forward pass in pure numpy/scipy for CPU (the GCN is matrix multiplications of adjacency * features * weights with activations) [Source: critical-review]

#### 5.3 Dynamic Batching with Length Bucketing

**Problem**: Proteins vary from ~30 to ~2,000+ residues. Naive padding wastes >80% of computation.

**Solution**: Length bucketing with adaptive batch sizes [Source: performance]:

```python
BUCKETS = [128, 256, 512, 768, 1024, 1536, 2048]

def create_batches(proteins, max_memory_mb=4096):
    """Group proteins by length bucket, then create batches that fit in memory."""
    bucketed = defaultdict(list)
    for prot in proteins:
        bucket = next(b for b in BUCKETS if len(prot.sequence) <= b)
        bucketed[bucket].append(prot)

    for bucket_size, prots in bucketed.items():
        per_protein_mb = (bucket_size ** 2 * 4 + bucket_size * 26 * 4) / 1e6
        batch_size = min(
            max(1, int(max_memory_mb / per_protein_mb)),
            64  # cap for stability
        )
        for i in range(0, len(prots), batch_size):
            yield prots[i:i+batch_size], bucket_size
```

**Concrete batch sizes per bucket (4 GB memory budget)** [Source: performance]:

| Bucket | Contact Map Size | Batch Size | Memory/Batch |
|--------|-----------------|------------|--------------|
| 128 | 64 KB | 64 | 4 MB + model |
| 256 | 256 KB | 64 | 16 MB + model |
| 512 | 1 MB | 64 | 64 MB + model |
| 1024 | 4 MB | 32 | 128 MB + model |
| 2048 | 16 MB | 8 | 128 MB + model |

**Sparse adjacency representation**: Contact maps are typically ~5-10% dense. Store as sparse COO/CSR tensors. Convert to dense per-batch only for the current batch in memory [Source: compatibility].

#### 5.4 Multi-Ontology Parallel Prediction

Currently, each ontology (mf, bp, cc, ec) is predicted sequentially with separate models. Optimization [Source: performance]:
- Load all 4 models into memory simultaneously (combined ~200 MB)
- Process input features once per batch (shared embedding), then run 4 model inferences
- On GPU: use CUDA streams for concurrent multi-model execution
- On CPU: use thread pool for parallel ontology inference

#### 5.5 Parallel Processing Architecture with Back-Pressure [Source: performance]

```
+-------------------------------------+
|           Main Process               |
|  +----------+    +---------------+  |
|  | Structure |    | Inference     |  |
|  | Resolution|--->| Queue         |  |
|  | Workers   |    | (bounded,     |  |
|  | (N CPU)   |    |  maxsize=100) |  |
|  +----------+    +-------+-------+  |
|                          |          |
|                  +-------v-------+  |
|                  | GPU Inference  |  |
|                  | Worker(s)     |  |
|                  +-------+-------+  |
|                  +-------v-------+  |
|                  | Output Writer  |  |
|                  | (async)       |  |
|                  +---------------+  |
+-------------------------------------+
```

- **Structure resolution**: `multiprocessing.Pool` with N=num_cpus workers for Tier 1-2 lookups
- **ESM-2 inference** (Tier 3): Dedicated GPU worker (or CPU worker pool if no GPU)
- **GCN inference**: Dedicated GPU worker consuming from bounded queue
- **Output writing**: Async writer flushing results to disk every 1,000 proteins
- **Back-pressure**: If inference queue fills, structure resolution workers block, preventing memory exhaustion
- **Checkpoint/resume**: After each chunk completes, write results to chunk-level output file. Manifest tracks completed chunks. On restart, skip completed chunks [Source: compatibility]

**HPC mode** [Source: usability]: SLURM job array support:
```bash
sbatch --array=0-99 --gres=gpu:1 --mem=32G --time=4:00:00 \
    deepfri-scale annotate -i proteins.fasta -o results/ \
    --array-index $SLURM_ARRAY_TASK_ID --array-total 100
```

#### 5.6 Performance Targets

| Configuration | Hardware | Throughput | Total Time (200K) | Bottleneck |
|--------------|----------|------------|-------------------|------------|
| Minimal (CPU, seq-only) | Laptop, 4 cores, 16 GB RAM | ~10-30 prot/min | ~5-14 days | CPU inference |
| Standard (CPU, with structures) | Workstation, 8-16 cores, 32 GB RAM | ~30-100 prot/min | ~1.5-4.5 days | Structure resolution |
| GPU (single) | 1x RTX 3090, 24 GB VRAM | ~300 prot/min | ~11 hours | ESM-2 contact prediction |
| GPU (high-end) | 1x A100, 32+ GB VRAM | ~500 prot/min | ~7 hours | Structure resolution Tier 3 |
| HPC (multi-GPU) | 4x A100, 256 GB RAM | ~1000+ prot/min | ~3 hours | I/O + aggregation |

**Bottleneck analysis** [Source: compatibility]:
- GPU path: ESM-2 contact prediction (~60% of time), DeepFRI inference (~25%), I/O + Foldseek (~15%)
- CPU path: ESM-2 contact prediction (~75% of time), DeepFRI inference (~20%), I/O (~5%)
- On CPU, recommending Tier 4 (CNN fallback) for most proteins drops total time to ~2 days on workstation

**Note on structure resolution as bottleneck** [Source: critical-review]: MMseqs2 search of 200K queries against the full AlphaFold DB could take 10-30 minutes even with fast hardware. For the GPU path, structure resolution (not inference) is the dominant cost. Pre-building the UHGP index (Section 3.3) is the single most impactful optimization for the primary use case.

**Competitive context**: EggNOG-mapper can annotate 200K proteins in ~1-2 hours. The `--fast` CNN-only mode must be competitive with this (~2 hours target on workstation).

**Key insight** [Source: performance]: At scale, the bottleneck shifts from inference to structure resolution. The GCN itself is lightweight; the expensive part is obtaining contact maps. Pre-building the UHGP index (Section 3.3) eliminates this bottleneck for the primary use case.

**Fast mode**: Offer `--fast` flag that uses only the CNN (sequence-only) for all proteins, skipping contact map resolution entirely. Sacrifices ~5-15% accuracy but completes in ~2 hours on workstation with no database dependencies [Source: critical-review].

#### 5.6.1 Missing Benchmarks to Collect [Source: performance]

The following performance estimates are unvalidated and must be measured empirically during development:
1. ESM-2 attention map extraction speed per protein length on target hardware (laptop CPU, workstation GPU)
2. MMseqs2 search time against full AFDB index (currently estimated at 10-30 min, not measured)
3. Memory high-water mark during batch inference with largest bucket (2048 residues, batch of 8)
4. Contact map cache hit rate on real UHGP data after Tier 1 resolution

#### 5.7 Capacity Planning Under Peak Load [Source: performance]

**Peak memory scenario**: Batch of 8 proteins at 2,048 residues each:
- Contact maps: 8 x 2048^2 x 4 bytes = 128 MB
- Sequence encodings: 8 x 2048 x 26 x 4 bytes = 1.6 MB
- GCN intermediate activations (3 layers, 512 hidden): ~96 MB
- Total per batch: ~226 MB + model weights (~50 MB) = ~276 MB
- Safe GPU memory budget: 1 GB (leaves room for ESM-2 if co-located)

**Peak disk scenario**: 200K contact maps cached:
- Average 400 residues: 400^2 x sparse density ~5% x 4 bytes ~ 32 KB per protein
- Total: 200K x 32 KB = 6.4 GB; with compression: ~2 GB

**Failure mode: OOM during ESM-2 inference on long sequences**:
- Mitigation: Sequence length cap at 1,024 residues for ESM-2; chunk longer sequences with 128-residue overlap
- Fallback: Skip to CNN model (Tier 4) if ESM-2 OOMs after retry with half batch size

#### 5.8 Integration Risks: Inference

| Risk | Probability | Impact | Mitigation |
|------|------------|--------|-----------|
| ONNX conversion fails for custom GCN layers | Medium | High | Provide both ONNX and TF backends; custom ONNX export script; pure numpy fallback [Source: critical-review] |
| ONNX Runtime version incompatible with exported model | Low | Medium | Pin `onnxruntime>=1.14,<2.0`; test in CI on clean environments |
| CUDA version mismatch on user systems | Medium | Medium | Use `onnxruntime-gpu` which bundles CUDA; document supported versions; Docker as escape hatch |
| OOM on large proteins (>1000 residues) | Medium | Medium | Dynamic batch size reduction; automatic halving on OOM; fall back to single-protein [Source: usability] |
| TensorFlow 2.3.1 incompatible with modern Python | High | High | Migrate to ONNX as primary backend; TF 2.13+ as secondary; do NOT depend on TF 2.3.1 |

---

### 6. CLI and Packaging Design

#### 6.1 Design Principles [Source: usability]

Target user persona: a microbiome researcher who uses EggNOG-mapper and is comfortable with `conda install && emapper.py -i proteins.faa`. The tool must feel immediately familiar. Design for progressive disclosure: simple defaults for beginners, expert flags for power users.

#### 6.2 Package Structure

```
deepfri-scale/
+-- pyproject.toml              # PEP 621 metadata, build config
+-- src/
|   +-- deepfri_scale/
|       +-- __init__.py
|       +-- cli.py              # Click-based CLI entry point
|       +-- config.py           # Configuration management (hierarchy)
|       +-- pipeline.py         # Orchestrator with back-pressure
|       +-- structure/
|       |   +-- resolver.py     # Four-tier resolution logic
|       |   +-- foldseek.py     # Foldseek wrapper
|       |   +-- mmseqs.py       # MMseqs2 wrapper
|       |   +-- esm_contacts.py # ESM-2 contact prediction with APC
|       |   +-- foldcomp.py     # FoldComp compression/decompression
|       |   +-- cache.py        # SQLite contact map cache
|       +-- inference/
|       |   +-- engine.py       # ONNX Runtime batch inference
|       |   +-- batching.py     # Length bucketing
|       |   +-- models.py       # Model loading and management
|       |   +-- tf_backend.py   # TensorFlow fallback backend
|       +-- interpret/
|       |   +-- gradcam.py      # GradCAM saliency (batch-optimized)
|       |   +-- calibration.py  # Platt scaling / isotonic regression
|       |   +-- enrichment.py   # GO enrichment context
|       |   +-- report.py       # HTML/text report generation
|       +-- output/
|       |   +-- formatters.py   # GAF 2.1, TSV, JSON, GFF3 formatters
|       |   +-- merge.py        # Chunk result aggregation + EggNOG merge
|       |   +-- integration.py  # EggNOG-mapper compatibility
|       +-- extensions/
|           +-- __init__.py
|           +-- base.py         # FeatureExtension ABC
|           +-- ppi.py          # Future: PPI features
+-- tests/
|   +-- test_structure.py
|   +-- test_inference.py
|   +-- test_output_formats.py
|   +-- test_cli.py
|   +-- fixtures/
|       +-- sample_10.fasta
|       +-- expected_outputs/
+-- configs/
    +-- default.yaml
```

#### 6.3 Installation

```bash
# Minimal install (CPU only, CNN fallback)
pip install deepfri-scale

# With GPU support
pip install deepfri-scale[gpu]

# With ESM-2 contact prediction
pip install deepfri-scale[esm]

# With structure databases
pip install deepfri-scale[databases]

# Full install
pip install deepfri-scale[gpu,esm,databases]

# Conda alternative (preferred for biologists) [Source: usability]
conda install -c bioconda deepfri-scale
```

**Dependency management** [Source: compatibility]:
```toml
[project]
name = "deepfri-scale"
requires-python = ">=3.9"
dependencies = [
    "numpy>=1.22,<2.0",
    "scipy>=1.7",
    "biopython>=1.79",
    "scikit-learn>=1.0",
    "onnxruntime>=1.14",
    "click>=8.0",
    "pyyaml>=6.0",
    "tqdm>=4.60",
    "requests>=2.28",
]

[project.optional-dependencies]
gpu = ["onnxruntime-gpu>=1.14"]
esm = ["fair-esm>=2.0", "torch>=2.0"]
databases = []  # External binaries managed by setup command
```

**Key design decision**: Remove TensorFlow dependency entirely from the default install by converting to ONNX. This eliminates the single largest installation headache (TF version conflicts, CUDA compatibility) [Source: performance].

**External binary management** [Source: critical-review]:
1. Detect if MMseqs2/Foldseek already installed (common in bioinformatics environments)
2. If not, auto-download pre-compiled static binaries to `~/.deepfri-scale/bin/`
3. Fallback: `conda install -c bioconda mmseqs2 foldseek`
4. Provide `deepfri-scale doctor --check-deps` to validate installation

#### 6.4 CLI Interface

```bash
# Basic usage — the 80% use case (one command) [Source: usability]
deepfri-scale annotate -i proteins.fasta -o results/

# First-time setup with interactive prompts
deepfri-scale setup                                    # Guided, interactive
deepfri-scale setup --preset minimal --accept-license  # Non-interactive

# Specify structure strategy [Source: compatibility]
deepfri-scale annotate -i proteins.fasta -o results/ \
    --structure-mode tiered \           # tiered (default) | foldseek-only | esm-only | sequence-only
    --foldseek-db ~/databases/afdb_gut/ \
    --batch-size 32 \
    --num-workers 4 \
    --device cpu                        # cpu | gpu | auto

# Fast mode (CNN-only, no structure resolution)
deepfri-scale annotate -i proteins.fasta -o results/ --fast

# Database management [Source: compatibility]
deepfri-scale db download --preset gut-microbiome
deepfri-scale db build --structures-dir my_pdbs/
deepfri-scale db info
deepfri-scale db add /path/to/custom_db  # Register custom database [Source: usability]

# Resume interrupted run
deepfri-scale annotate -i proteins.fasta -o results/ --resume

# Generate interpretability report [Source: compatibility]
deepfri-scale interpret -i results/predictions.json -o report/ --top-n 10 --saliency

# Diagnostics [Source: usability]
deepfri-scale doctor              # Pre-flight check: GPU, databases, models, memory
deepfri-scale benchmark           # Quick benchmark on test proteins

# Dry run [Source: usability]
deepfri-scale annotate -i proteins.fasta -o results/ --dry-run
# Output: "200K proteins detected. Estimated time: ~11 hours (GPU). Disk needed: 2.3 GB."

# HPC mode [Source: usability]
deepfri-scale annotate -i proteins.fasta -o results/ \
    --array-index $SLURM_ARRAY_TASK_ID --array-total 100

# Merge with EggNOG-mapper [Source: compatibility]
deepfri-scale merge --deepfri results/ --eggnog eggnog.emapper.annotations --out merged.tsv
```

#### 6.5 Configuration Hierarchy [Source: performance]

1. **Defaults** (in package): `configs/default.yaml`
2. **User config**: `~/.config/deepfri-scale/config.yaml`
3. **Project config**: `./deepfri-scale.yaml`
4. **CLI flags**: Override everything

```yaml
# default.yaml
structure:
  tier1_min_identity: 0.9
  tier1_min_coverage: 0.8
  tier2_min_tm_score: 0.5
  tier3_esm2_model: "esm2_t33_650M_UR50D"
  tier3_confidence_threshold: 0.4
  contact_threshold_angstrom: 10.0

inference:
  batch_size: auto          # auto-determined from available memory
  max_sequence_length: 2048
  confidence_threshold: 0.3
  device: auto              # auto-detect GPU

output:
  format: [tsv]
  include_gradcam: false    # expensive; off by default
  gradcam_top_k: 3          # compute GradCAM for top-K GO terms per protein
```

#### 6.6 Learnability Features [Source: usability]

| Aspect | Design Decision | Rationale |
|---|---|---|
| First command | `deepfri-scale annotate -i proteins.faa -o results/` | Mirrors EggNOG-mapper's `-i`/`-o` pattern |
| Defaults | All optional flags have sensible defaults | User doesn't need to understand tiers, batch sizes, or thresholds |
| Discovery | `--help` shows common usage first | Progressive disclosure: simple -> advanced |
| Onboarding | `deepfri-scale doctor` verifies setup | Catches 90% of first-run problems |
| Dry run | `--dry-run` shows plan before execution | Builds confidence without commitment |
| Examples | Built-in test data: `deepfri-scale benchmark` | Immediate success experience |
| Auto-setup | If models not found, auto-trigger setup on first `annotate` with progress bar | Reduce friction |

**Learning curve target**: A researcher who has used EggNOG-mapper should produce first results within 15 minutes of installation.

#### 6.7 Error Protection [Source: usability]

| Error Class | Protection | Recovery |
|---|---|---|
| Invalid FASTA | Validate on load, report line numbers | "Line 4523: sequence contains invalid character 'X'. Use --allow-nonstandard to include." |
| Missing database | Check at startup, not mid-run | `deepfri-scale setup` with download instructions |
| GPU OOM | Catch OOM, halve batch size, retry | Automatic — logged as warning |
| Corrupt structure | Validate contact map geometry | Skip protein, log warning, continue |
| Disk full | Check available space in `--dry-run` | "Error: predicted output size is 2.3 GB but only 500 MB available in /results/" |
| Network failure | All operations work offline after setup | Databases/models are local; no runtime network calls |
| Process killed | Checkpoint enables clean resume | `--resume` picks up from last checkpoint |
| Wrong ontology | Validate `--ontology` flag values | "Invalid ontology 'molecular_function'. Did you mean 'mf'?" |

**Defensive defaults** [Source: usability]:
- `--max-length 1500`: Prevents OOM from unusually long proteins (user can override)
- `--threads auto`: Uses N-2 cores (leaves system responsive)
- `--batch-size auto`: Starts conservative, scales up if GPU memory allows
- `--confidence-threshold 0.3`: Filters noise by default
- Output directory must not contain previous results unless `--overwrite` or `--resume` (prevents accidental data loss)

#### 6.8 Output Directory Structure

```
results/
+-- predictions.tsv              # Main results (EggNOG-mapper compatible)
+-- predictions.gaf              # GAF 2.1 format for GO tools [Source: compatibility]
+-- predictions.json             # Full results with all scores and metadata
+-- per_protein/                 # Per-protein saliency files (optional, with --interpret)
|   +-- PROT001_saliency.json
|   +-- ...
+-- summary.html                 # Human-readable visual summary report
+-- run_metadata.json            # Pipeline config, versions, timing, reproducibility
+-- chunks/                      # Intermediate chunk files (for resume)
+-- deepfri-scale.log            # Structured log with timestamps
```

---

### 7. Interpretability

#### 7.1 The Trust Problem [Source: usability]

Biologists rightfully distrust opaque AI predictions. A GO term with a score of 0.85 is meaningless without context. The interpretability strategy must answer: "Why does the model think this protein is a hydrolase, and how can I verify that?" DeepFRI's existing GradCAM produces broad region highlights rather than pinpointing specific active sites (arXiv:2512.00642) [Source: critical-review] — this must be acknowledged honestly in documentation.

#### 7.2 Multi-Level Interpretability Architecture

**Level 1: Calibrated Confidence Scoring (always provided)**

- **Platt scaling** (isotonic regression) applied per GO category on a held-out validation set of Swiss-Prot proteins with known annotations [Source: performance]. Report calibrated probability alongside raw score.
- Per-GO-term precision-recall curves on validation set. Report predictions with three tiers [Source: compatibility]:
  - **High confidence**: score >= term-specific threshold at 50% precision
  - **Medium confidence**: score >= term-specific threshold at 30% precision
  - **Low confidence**: score >= 0.1 (original threshold)
- Structure source tier as explicit confidence modifier:
  ```
  Protein     GO_Term      Score  Calibrated  Confidence  Structure_Basis  Template_Quality
  UHGP_00001  GO:0005509   0.998  0.94        high        tier1_db         seq_id=0.97
  UHGP_00002  GO:0016787   0.834  0.71        medium      tier2_foldseek   TM=0.72
  UHGP_00003  GO:0003674   0.612  0.48        low         tier4_cnn        N/A
  ```
- **Annotation coverage warning**: Number of training proteins with same GO term; rare terms flagged as higher false-positive risk [Source: performance]

**Level 2: Residue-Level Attribution (on demand, via `--interpret`)**

GradCAM saliency maps for high-confidence predictions [Source: compatibility]:
- Compute for top-K GO terms per protein (default K=3) to limit computation
- Report top-20 residues ranked by saliency with positions and amino acid identities [Source: performance]
- Map hot residues to known functional annotations:
  - Known catalytic sites (cross-reference with UniProt feature annotations) [Source: compatibility]
  - Known domain boundaries (cross-reference with Pfam/InterPro) [Source: compatibility]
  - Active site alignment against Catalytic Site Atlas for enzyme predictions [Source: usability]
  - Conserved positions from LSTM language model attention patterns [Source: usability]
- **Batch GradCAM optimization** [Source: performance]: Compute gradients for multiple GO terms in a single backward pass by summing objective functions (approximation, but 3x faster)

**Level 3: Biological Context Report**

For each predicted GO term, generate a context block [Source: compatibility]:
```
Protein: UHGP_001234
Predicted: GO:0004553 (hydrolase activity, hydrolyzing O-glycosyl compounds)
Score: 0.89 (calibrated: 0.82, High confidence)
Structure source: Foldseek match (TM-score: 0.85, to UniProt A0A1X7...)
Key residues: D197 (saliency: 0.95), E233 (saliency: 0.91), D300 (saliency: 0.87)
Domain context: Residues 180-340 overlap with Pfam PF00128 (GH13 catalytic domain)
Verification: D197 matches known catalytic nucleophile in GH13 family.
              Search UniProt for GH13 domain; expect conserved Asp-Glu-Asp catalytic triad.
Closest characterized homolog: UniProt P23141 (43% identity) [Source: usability]
Suggested experiment: Site-directed mutagenesis of D197 should abolish activity [Source: usability]
```

**Level 4: Aggregate Sample-Level Summary**

For metagenomics users analyzing entire communities:
- **GO term enrichment**: Compare predicted functional profile against known gut microbiome profiles [Source: compatibility]
- **GO slim summary**: Map fine-grained terms to GO slim categories for overview [Source: performance]
- **Functional diversity metrics**: Shannon diversity of GO terms across the sample [Source: usability]
- **Novel function detection**: Flag proteins with high-confidence predictions but no detectable homologs — potential novel enzymes worth experimental validation [Source: performance]
- **Tier breakdown**: What fraction used structures vs. sequence-only? [Source: usability]
- **Confidence distribution**: Histogram of prediction scores per ontology [Source: usability]

#### 7.3 Interpretability Performance Impact

GradCAM computation adds ~50% overhead per protein [Source: performance]. Mitigations:
- **Default off**: Only computed when `--interpret` flag is set
- **Top-K only**: Default K=3 GO predictions per protein
- **Batch GradCAM**: 3x faster via summed objectives [Source: performance]
- **For 200K proteins with --interpret and top-3**: Adds ~4 hours on GPU, ~20 hours on CPU
- **Recommendation**: Run without `--interpret` first, then re-run on subset of interest

#### 7.4 Interpretability Limitations (Transparency) [Source: compatibility]

- GradCAM saliency is available only for MF and EC ontologies (original DeepFRI limitation)
- Saliency maps from CNN-only (Tier 4) predictions reflect sequence features only, not structural context
- ESM-2-predicted contact maps introduce noise; saliency on these proteins should be flagged as "structure-approximate"
- GradCAM identifies "regions the model considers important," not necessarily functional sites. Frame it honestly and let biologists apply domain knowledge [Source: critical-review]

---

### 8. Workflow Integration

#### 8.1 Standard Output Formats and Interface Contracts [Source: compatibility]

| Interface | Format | Contract |
|-----------|--------|----------|
| Input | FASTA (`.fasta`, `.faa`, `.fa`, `.gz`) | Standard FASTA; headers become protein IDs; amino acid single-letter codes |
| Input (optional) | PDB directory or CSV catalogue | Matches original DeepFRI `--pdb_dir` and `--cmap_csv` |
| Output TSV | Tab-separated values | Columns: `protein_id`, `go_term`, `go_name`, `score`, `calibrated_score`, `ontology`, `structure_source`, `confidence_tier` |
| Output GAF | GAF 2.1 | Standard GO consortium format; `DB` = "DeepFRI-Scale"; evidence = "IEA"; full 17-column compliance |
| Output GFF3 | GFF3 | Standard genome annotation for browser integration |
| Output JSON | JSON (RFC 8259) | Full results including `Y_hat`, `goterms`, `gonames`, GradCAM residues; backward-compatible with original DeepFRI |
| Config | YAML | `~/.deepfri-scale/config.yaml` with documented keys; CLI args override config file |

#### 8.2 Interoperability with Existing Tools [Source: compatibility]

**EggNOG-mapper integration**:
- Output in compatible TSV format with same column names
- `deepfri-scale merge --deepfri results/ --eggnog eggnog.emapper.annotations --out merged.tsv`
- Merge strategy: prefer higher-confidence prediction per GO term; flag conflicts for manual review [Source: critical-review]

**InterProScan integration**:
- Map DeepFRI GO terms to InterPro entries via GO-to-IPR mapping
- Use InterPro domain hits to validate DeepFRI saliency maps [Source: compatibility]
- `deepfri-scale compare --results results/ --interproscan interpro_results.tsv` [Source: critical-review]

**Prokka/Bakta integration**:
- GFF3 output with `Dbxref=GO:XXXXXXX` attributes for CDS features [Source: compatibility]

**HUMAnN/KEGG/MetaCyc integration**:
- GO-to-MetaCyc and GO-to-KEGG mapping tables from GO consortium [Source: compatibility]
- `deepfri-scale convert --input results/predictions.gaf --to metacyc --mapping go2metacyc.tsv`

**Pipeline integration patterns** [Source: usability]:
```
Pattern 1: Post-gene-prediction
  Prodigal -> proteins.faa -> deepfri-scale -> predictions.tsv

Pattern 2: Complementary annotation
  Input -> EggNOG-mapper (fast, broad) + deepfri-scale (structure-aware, deep)
        -> Merge: use deepfri-scale for "hypothetical proteins" that EggNOG couldn't annotate

Pattern 3: Quality-tiered
  deepfri-scale -> high-confidence (>0.7): accept
                -> medium (0.3-0.7): cross-validate with EggNOG
                -> low (<0.3): flag for manual review
```

#### 8.3 Workflow Engine Integration

**Nextflow module** [Source: compatibility]:
```nextflow
process deepfri_annotate {
    container 'ghcr.io/org/deepfri-scale:latest'
    cpus params.threads
    memory '16 GB'

    input:
    path fasta

    output:
    path "results/predictions.gaf"
    path "results/predictions.tsv"

    script:
    """
    deepfri-scale annotate -i ${fasta} -o results/ --ontology mf bp cc ec --device auto --threads ${task.cpus}
    """
}
```

**Snakemake rule** [Source: performance]:
```python
rule deepfri_annotate:
    input: "proteins/{sample}.fasta"
    output: "annotations/{sample}_predictions.tsv"
    params: db=config["deepfri_db"]
    threads: workflow.cores
    shell:
        "deepfri-scale annotate -i {input} -o annotations/{wildcards.sample}_ "
        "--structure-db {params.db} --threads {threads} --output-format tsv"
```

**Docker/Singularity** [Source: compatibility]:
```dockerfile
FROM python:3.10-slim
RUN pip install deepfri-scale[gpu,esm]
RUN deepfri-scale setup --preset standard --accept-license
ENTRYPOINT ["deepfri-scale"]
```
- Provide separate containers: `deepfri-scale:cpu-slim` (~500 MB), `deepfri-scale:gpu-full` (~5 GB)
- Singularity for HPC: `singularity pull docker://ghcr.io/org/deepfri-scale:latest`
- Document SLURM `--gres=gpu:1` and `singularity --nv` requirements

**Python API** [Source: usability]:
```python
from deepfri_scale import Predictor

predictor = Predictor(device="auto", ontology=["mf", "bp"])
results = predictor.predict_fasta("proteins.faa")

for protein_id, predictions in results.items():
    for pred in predictions:
        print(f"{protein_id}\t{pred.go_term}\t{pred.score}\t{pred.tier}")
```

**Standard streams** [Source: critical-review]:
```bash
cat proteins.fasta | deepfri-scale annotate --output-format tsv > annotations.tsv
```

#### 8.4 Data Format Interoperability [Source: compatibility]

| External System | Format | Direction | Interface Contract |
|----------------|--------|-----------|-------------------|
| EggNOG-mapper | TSV (`.emapper.annotations`) | Import + Export | Parse columns 6 (GOs), 7 (EC); merge on protein ID |
| InterProScan | TSV, GFF3 | Export | Map GO terms to InterPro entries via GO-to-IPR mapping |
| Prokka/Bakta | GFF3 | Export | Append GO as `Dbxref=GO:XXXXXXX` to CDS features |
| GO tools | GAF 2.1 | Export | Full compliance; `Evidence` = IEA; `With/From` = structure source |
| KEGG/MetaCyc | Custom TSV | Export via mapping | GO consortium mapping tables |
| UniProt | ID mapping | Lookup | Cross-reference Foldseek hits for domain context |
| MGnify | TSV | Export | Compatible with MGnify functional annotation import |

#### 8.5 External Service Dependencies [Source: compatibility]

| Service | Usage | Offline Fallback |
|---------|-------|-----------------|
| AlphaFold DB (EBI) | FoldComp database download | Pre-downloaded database; mirror URLs |
| ESM model weights (Meta/HuggingFace) | ESM-2 model download | Bundle ESM-2-8M in package; manual download for larger |
| Foldseek binaries (GitHub) | Structure search | Compile from source; conda package |
| GO consortium | GAF validation; mappings | Bundle mapping files; update periodically |
| UniProt | Cross-reference for interpretability | Batch queries; cache; offline mode skips enrichment |

**Critical**: All runtime operations work fully offline after initial setup. No runtime network dependencies.

#### 8.6 Integration Risks

| Risk | Impact | Mitigation |
|------|--------|-----------|
| GAF 2.1 format validation failure | Downstream GO tools reject output | Validate against GO consortium GAF validator in CI [Source: compatibility] |
| EggNOG-mapper format changes between versions | Merge fails | Version-detect EggNOG output; support v2.1.x explicitly |
| Container image too large (GPU + ESM + Foldseek) | Slow pull, storage | Separate containers: cpu-slim (~500 MB), gpu-full (~5 GB) |
| Concurrent writes to shared cache on HPC | Cache corruption | SQLite WAL mode + file-level locking [Source: compatibility] |
| FASTA parsing edge cases | Pipeline crash or silent data loss | Biopython SeqIO; filter >5% non-standard AAs; log warnings |

---

### 9. Modularity and Future Extensions

#### 9.1 Plugin Architecture

```python
class FeatureExtension(ABC):
    """Base class for extending DeepFRI input features."""
    @abstractmethod
    def name(self) -> str: ...

    @abstractmethod
    def feature_dim(self) -> int: ...

    @abstractmethod
    def compute(self, protein_id: str, sequence: str) -> Optional[np.ndarray]:
        """Return (seq_length, feature_dim) array of per-residue features."""

class ContactMapProvider(Protocol):
    """Pluggable contact map resolution backends."""
    def resolve(self, protein_id: str, sequence: str) -> Optional[np.ndarray]: ...
```

Keep internal abstractions for code organization but don't expose a public plugin API in v1 — just ensure the code is modular enough that extensions don't require rewrites [Source: critical-review]. YAGNI principle applies.

#### 9.2 Extension Points

| Extension | Input | Integration Point | Model Impact |
|-----------|-------|-------------------|-------------|
| PPI features (STRING-DB) | Protein ID -> interaction partners | Node feature concatenation | Requires fine-tuning |
| ESM-2 encoder (replace LSTM) | Sequence -> embeddings | Sequence encoder swap | Requires retraining |
| Alternative structure predictors | ESMFold, OmegaFold, AlphaFold3 | Structure resolution tier | No model change |
| Custom GO term sets | User-defined GO subset | Output filtering only | No model change |
| Conservation scores | MSA -> per-residue conservation | Node feature concatenation | Requires fine-tuning |
| Community structure DBs | Custom HDF5 + index | `deepfri-scale db add` | No model change |

#### 9.3 Model Versioning [Source: usability]

- Models stored in versioned directories (`models/v1.0/`, `models/v2.0/`)
- Model metadata includes training data version, GO ontology version, performance metrics
- CLI reports model version in output for reproducibility
- `deepfri-scale model list` shows available models
- Hash model weights and store hash in output metadata [Source: compatibility]

#### 9.4 GO Term Maintenance [Source: compatibility]

GO terms are periodically retired. Include GO version in output metadata. Provide `deepfri-scale update-go` to remap obsolete terms.

---

### 10. Testing and Validation

#### 10.1 Unit Tests

| Component | Test | Validation Criteria |
|-----------|------|-------------------|
| Contact map loading | Load PDB, NPZ, PDB.gz | Output matches original DeepFRI `_load_cmap()` to <1e-6 |
| ONNX vs TF inference | Same input, both backends | Max absolute difference < 1e-5 for 100 test proteins [Source: compatibility] |
| Batch vs single inference | 10 proteins batched vs individually | Max absolute difference < 1e-5. Note: batching may introduce small numerical differences due to padding; acceptable tolerance for batched-vs-single comparison is 1e-3 (vs. 1e-5 for ONNX-vs-TF which tests backend equivalence) |
| ESM-2 contacts | Attention-derived vs true contacts | Precision@L/5 > 0.5 on 100 PDB proteins [Source: performance] |
| Length bucketing | Correct assignment and padding | All proteins in bucket <= bucket size; padding is zeros [Source: performance] |
| GradCAM | ONNX GradCAM vs TF GradCAM | Pearson correlation > 0.99 for saliency scores [Source: performance] |
| GAF output | Generated GAF file | Passes GO consortium GAF 2.1 validator [Source: compatibility] |
| Foldseek wrapper | Known protein against DB | Returns expected hit with correct TM-score |
| Cache read/write | Store and retrieve contact map | Binary identical after round-trip |
| CLI argument parsing | All flag combinations | No crashes; valid config produced |

#### 10.2 Integration Tests

- **End-to-end small scale**: 100 UHGP proteins through full pipeline, exercising all tiers. Compare GCN predictions against known Swiss-Prot annotations (F-max metric) [Source: compatibility]
- **Resume test**: Kill pipeline at 50% progress, restart with `--resume`, verify no duplicates and correct final count [Source: performance]
- **Memory stress test**: Process 1,000 proteins with artificially low memory limit (2 GB). Verify graceful degradation (smaller batches) rather than OOM [Source: performance]
- **CPU-only test**: Full pipeline without GPU. Verify correct fallback to CPU inference and ESM-2 CPU mode [Source: performance]
- **Cross-platform test**: Run on Linux (Ubuntu 22.04), macOS (ARM64), Windows (WSL2) via CI matrix [Source: compatibility]
- **Adversarial inputs**: Sequences with non-standard characters, extreme lengths, corrupt FASTA [Source: usability]

#### 10.3 Validation Against Known Annotations

**Test Set 1: Swiss-Prot gold standard** [Source: performance]
- 5,000 UHGP proteins with experimentally validated GO annotations (EXP, IDA, IMP evidence codes)
- Metrics: F-max (primary), S-min (semantic distance, secondary), AUPR per ontology
- **Acceptance criterion**: F-max within 2% of published DeepFRI values (0.545 MF, 0.418 BP, 0.639 CC)
- Calibration plot: predicted confidence vs. actual accuracy across deciles
- **CAFA benchmark** [Source: usability]: Also validate against CAFA (Critical Assessment of Functional Annotation) benchmark proteins for published comparability
- **Wet-lab validation candidates** [Source: usability]: Identify top-10 novel function predictions with highest confidence; cross-reference with published experimental data; document as case studies

**Test Set 2: EggNOG cross-validation** [Source: critical-review]
- Run on 200K UHGP subset; compare agreement with EggNOG-mapper predictions
- Target: >60% agreement on high-confidence MF predictions (both are predictions — agreement is sanity check, not validation)
- Analyze divergent predictions as biologically interesting

**Test Set 3: Tier degradation** [Source: critical-review]
- For proteins where Tier 1 is available, also run Tier 2, 3, 4
- Measure prediction quality degradation across tiers
- **Target per-tier F-max**: Tier 1 matches original, Tier 2 within 5%, Tier 3 within 10%, Tier 4 within 15% [Source: performance]

#### 10.4 Performance Benchmarks (CI)

- Measure throughput on 100 proteins with CPU backend; fail if < 5 proteins/min [Source: compatibility]
- Measure memory usage; fail if peak RSS > 16 GB for batch of 32 proteins [Source: compatibility]
- Measure ONNX conversion accuracy; fail if any output differs from TF by > 1e-4
- Scaling test: 1K, 10K, 100K, 200K proteins — verify linear scaling [Source: critical-review]
- Report as time-series dashboard to catch regressions [Source: performance]

#### 10.5 Usability Testing [Source: usability]

- **First-use test**: Give tool to 3 microbiome researchers unfamiliar with it. Target: pip install to first successful 100-protein annotation in <15 minutes
- **Error recovery test**: Introduce common mistakes (wrong format, missing DB, no GPU). Verify error messages are actionable
- **Documentation review**: Every error message links to troubleshooting section

#### 10.6 Regression Test Suite

Automated CI test on 500 proteins comparing against frozen expected outputs. Catches model conversion errors, padding artifacts, and output format regressions [Source: performance].

---

### 11. Resource Requirements Summary

| Resource | Minimal (Laptop) | Standard (Workstation) | Full (HPC Node) |
|----------|-----------------|----------------------|----------------|
| CPU | 4 cores (2 minimum) | 8-16 cores | 32+ cores |
| RAM | 16 GB (8 GB minimum) | 32-64 GB | 64+ GB |
| GPU | None | 1x RTX 3090 (24 GB) | 1-4x A100 (40-80 GB) |
| Disk | 5 GB (models + UHGP cache) | 50 GB (+ structure DBs) | 200 GB (full DBs) |
| Python | 3.9+ | 3.9+ | 3.9+ |
| OS | Linux, macOS, Windows (WSL2) | Linux, macOS | Linux |
| Structure mode | Tier 1 (pre-built) + Tier 4 (CNN) | All four tiers | All four tiers |
| ESM-2 model | 8M (CPU) or skip | 650M (GPU) | 650M or 3B (GPU) |
| Est. throughput (200K) | ~10 prot/min tiered (~14 days); ~30 prot/min CNN-only with --fast (~5 days) | ~300 prot/min (~11 hours) | ~1000+ prot/min (~3 hours) |

**Operational guidance for laptop users** [Source: usability]:
- Default to `--structure-source lookup` (skip ESMFold/ESM-2-650M on CPU)
- Use `--threads auto` (leaves 2 cores for system responsiveness)
- `--dry-run` shows estimated time and disk usage before committing
- Background-friendly: `--nice` for low CPU priority
- Use `--fast` (CNN-only) for quick exploratory annotation (~2 hours)
- **Speed comparison**: EggNOG-mapper processes 200K proteins in ~1-2 hours. Use `--fast` mode for comparable speed (~2 hours on workstation, ~5 days on laptop)

**Cloud cost estimates** [Source: usability]:

| Provider | Instance | 200K Proteins | Approx. Cost |
|---|---|---|---|
| AWS | g5.xlarge (A10G) | ~20 hours | ~$25 |
| AWS | p4d.24xlarge (8xA100) | ~3 hours | ~$100 |
| GCP | a2-highgpu-1g (A100) | ~10 hours | ~$40 |
| CPU-only | c5.4xlarge | ~3 days | ~$35 |

---

### 12. Implementation Sequencing

```
Phase 1: Core Infrastructure (Weeks 1-4)
+-- 1.1 Project scaffolding (pyproject.toml, CLI skeleton, CI)     [Week 1]
+-- 1.2 ONNX model conversion (custom op decomposition + export)   [Week 1-2]
+-- 1.3 Batch inference engine (length bucketing, ONNX + TF)       [Week 2-3]
+-- 1.4 Output formatters (TSV, JSON, GAF 2.1)                     [Week 2]
+-- 1.5 Tier 1 structure lookup (MMseqs2 wrapper + cache)           [Week 3]
+-- 1.6 Tier 4 CNN fallback                                         [Week 3]
+-- 1.7 Basic CLI with annotate command                             [Week 4]
    Milestone: Match original DeepFRI predictions in batch mode

Phase 2: Structure Resolution (Weeks 4-7)
+-- 2.1 Foldseek wrapper and database builder (Tier 1b + Tier 2)   [Week 4-5]
+-- 2.2 FoldComp integration and structure cache                    [Week 5]
+-- 2.3 ESM-2 contact map prediction with APC (Tier 3)             [Week 5-6]
+-- 2.4 Four-tier resolution orchestrator                           [Week 6]
+-- 2.5 Pre-built UHGP index generation                             [Week 7]
+-- 2.6 Measure AFDB coverage of UHGP proteins (critical gate)     [Week 5]
    Milestone: Contact maps resolved for >80% of UHGP-200K

Phase 3: Scale & Robustness (Weeks 7-9)
+-- 3.1 Chunked parallel processing with back-pressure + resume    [Week 7-8]
+-- 3.2 Dynamic batch sizing by sequence length                     [Week 8]
+-- 3.3 Memory profiling and optimization                           [Week 8-9]
+-- 3.4 SLURM job array support                                     [Week 8]
+-- 3.5 Full 200K UHGP benchmark run                                [Week 9]
    Milestone: 200K proteins processed in <8 hours on GPU workstation

Phase 4: Interpretability & Integration (Weeks 8-11)
+-- 4.1 Confidence calibration (Platt scaling per GO term)          [Week 8-9]
+-- 4.2 Batch GradCAM saliency computation                          [Week 9-10]
+-- 4.3 Biological context report generator                         [Week 10]
+-- 4.4 EggNOG-mapper merge utility                                  [Week 10]
+-- 4.5 Nextflow/Snakemake templates                                 [Week 11]
    Milestone: Interpretable reports match expert expectations

Phase 5: Usability & Packaging (Weeks 10-13)
+-- 5.1 doctor diagnostic command                                    [Week 10]
+-- 5.2 dry-run mode, colored output, error messages                 [Week 11]
+-- 5.3 Docker/Singularity images (cpu-slim, gpu-full)              [Week 11]
+-- 5.4 PyPI + Conda release, setup command                          [Week 12]
+-- 5.5 Python API                                                   [Week 12]
+-- 5.6 Documentation, tutorials, example notebooks                  [Week 12-13]
+-- 5.7 Cross-platform CI validation                                 [Week 13]
+-- 5.8 Usability testing with target users                          [Week 13]
    Milestone: pip install && annotate works on first try
```

**Dependencies**: Phase 2 depends on Phase 1 (needs inference engine). Phase 3 depends on Phases 1+2. Phase 4 depends on Phase 1 (inference) but can partially parallel Phase 3. Phase 5 can partially parallel Phase 4. Coverage measurement (2.6) is a critical gate: if AFDB coverage is <50%, add ESMFold as an additional tier before investing in Tier 2 optimization.

**Critical path**: Phase 1 -> Phase 2 -> Phase 3 -> benchmark validation. Phases 4 and 5 are partially parallelizable.

---

### 13. Co-existence Analysis and Missing Interface Contracts [Source: compatibility]

#### 13.1 Co-existence with Other Annotation Tools

| Tool | Relationship | Potential Conflict | Resolution |
|------|-------------|-------------------|-----------|
| EggNOG-mapper | Complementary (homology vs structure) | GO term disagreements | Merge utility with conflict resolution; prefer higher-evidence; report both |
| InterProScan | Complementary (domain vs graph) | Overlapping GO annotations | Use InterPro domains to validate DeepFRI saliency maps |
| Prokka/Bakta | Upstream (gene calling -> protein sequences) | None (different pipeline stage) | Accept standard FASTA from gene callers |
| HUMAnN | Downstream (functional profiling) | Different vocabularies (GO vs UniRef/MetaCyc) | GO-to-MetaCyc mapping utility |
| DIAMOND/MMseqs2 | Potentially overlapping (homology search) | Foldseek uses different criteria | Document: Foldseek finds structural homologs missed by sequence search |

#### 13.2 Missing Interface Contracts (Identified Gaps)

1. **DeepFRI model version tracking**: No formal versioning of `.hdf5` weights. ONNX conversion must be re-done if models update. **Mitigation**: Hash model weights; store hash in output metadata; alert if changed.
2. **ESM-2 output format stability**: `esm` package API may change across versions. **Mitigation**: Pin `fair-esm` version; wrap in adapter with version-specific logic.
3. **Foldseek output format**: Columns may change between versions. **Mitigation**: Use `--format-output` to explicitly specify columns; parse by name not position.
4. **UHGP protein ID namespace**: IDs (e.g., `UHGP-50_00001`) must be preserved through pipeline. **Mitigation**: Never modify protein IDs from FASTA headers.
5. **GO term obsolescence**: Predictions may reference retired terms. **Mitigation**: Include GO version in output; provide `deepfri-scale update-go`.

#### 13.3 Data Flow Protocol Specification [Source: compatibility]

```
Input protocols:
  - File: FASTA (RFC-compliant), PDB (v3.3), mmCIF
  - Network: HTTPS (database downloads only; no runtime dependency)

Output protocols:
  - File: TSV (RFC 4180 with tab), GAF 2.1, JSON (RFC 8259), GFF3
  - Stdout: Progress bars (tqdm), log messages (Python logging, configurable)
  - Stderr: Warnings and errors only

Internal protocols:
  - Cache: SQLite 3.x with WAL mode (concurrent read-safe)
  - IPC: Python multiprocessing.Queue (for parallel workers)
  - Temp files: System temp directory; cleaned on exit; preserved on crash
```

---

### 14. Risk Register

| # | Risk | Probability | Impact | Mitigation | Owner |
|---|------|------------|--------|-----------|-------|
| R1 | TF 2.3.1 -> ONNX conversion fails for custom layers | Medium | High | Custom ONNX export script; decompose to standard ops; fallback to TF 2.13 or pure numpy | Inference team |
| R2 | ESM-2 contact maps too noisy for GCN | Low-Medium | Medium | Validate early (Phase 2); if >10% F-max drop, fall back to CNN for all Tier 3 | Structure team |
| R3 | AlphaFold DB covers <50% of UHGP | Medium | High | Measure in Phase 2 (critical gate); add ESMFold opt-in; lean on CNN mode | Structure team |
| R4 | 200K UHGP run exceeds memory on target hardware | Medium | High | Dynamic batch sizing; streaming processing; disk-backed intermediates | Infrastructure |
| R5 | GAF output rejected by downstream GO tools | Low | High | Validate in CI against GO consortium tools | Output team |
| R6 | Foldseek/FoldComp binary incompatibility across platforms | Medium | Medium | Conda packages; Docker as universal fallback | Packaging |
| R7 | User confusion about prediction confidence across tiers | High | Medium | Clear tier labeling; calibrated confidence; documentation; `doctor` command | Interpretability |
| R8 | 7+ hours too slow for laptop biologists | Medium | Medium | Fast mode (CNN-only, ~2 hours); pre-built UHGP index; cloud option | UX team |
| R9 | Scope creep (merge utility, PPI, Galaxy, web UI) | High | Medium | Ruthlessly prioritize v1: batch inference + contact maps + CLI + basic interpretability | Project lead |
| R10 | PLMs make contact map pipeline obsolete | Low (near-term) | High | Track as strategic question for v2; architect for swappable backends | Architecture |

#### 14.1 Critical Failure Modes [Source: critical-review]

Five scenarios that could kill the project outright, each with a concrete fallback:

1. **ONNX conversion is impossible due to custom ops** -> Fallback: keep TensorFlow 2.13+ as backend, accept heavier install. The GCN forward pass is simple enough to reimplement in pure numpy/scipy if needed.
2. **AlphaFold DB covers <30% of UHGP proteins** -> Fallback: lean on CNN mode for most proteins; investigate ESMFold integration for GPU users; measure coverage early (Phase 2, Week 5) as a critical gate.
3. **Batch inference changes numerical results significantly** -> Fallback: investigate padding artifacts; use exact single-protein mode with multiprocessing parallelism instead of batching.
4. **MMseqs2/Foldseek binary distribution fails on target platforms** -> Fallback: Docker-only distribution for structure resolution; CNN-only mode works without external binaries.
5. **Biologists don't adopt because 7+ hours is too slow on laptop** -> Fallback: offer `--fast` CNN-only mode (~2 hours); provide pre-built UHGP index to skip structure resolution; offer cloud/server deployment option. Note: EggNOG-mapper annotates 200K proteins in ~1-2 hours — we must be competitive in CNN-only mode.

---

### 15. Success Criteria

1. **Functional**: Annotate 200K UHGP proteins with GO terms across MF, BP, CC, and EC
2. **Accuracy**: Per-tier F-max within stated tolerances of original DeepFRI (Tier 1: same, Tier 2: -5%, Tier 3: -10%, Tier 4: -15%)
3. **Speed**: <8 hours GPU workstation, <72 hours laptop for 200K proteins
4. **Usability**: `pip install deepfri-scale && deepfri-scale annotate -i proteins.fasta -o results/` works on first try; 15-minute onboarding target
5. **Interpretability**: Every high-confidence prediction includes residue-level explanation and GO context
6. **Integration**: GAF 2.1 validated; TSV compatible with EggNOG-mapper merge; outputs parseable by standard tools
7. **Robustness**: Pipeline resumes cleanly after interruption; handles malformed input gracefully; all error messages are actionable
8. **Portability**: Works on Linux, macOS (ARM64 + Intel), Windows (WSL2); both CPU-only and GPU configurations
