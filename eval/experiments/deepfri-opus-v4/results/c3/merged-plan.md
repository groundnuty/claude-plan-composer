# Merged Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

---

## 1. Executive Summary

This plan transforms DeepFRI from a single-protein analysis tool into a production-ready metagenomics annotation pipeline capable of processing 200K+ proteins from the UHGP catalog. The core strategy addresses five critical bottlenecks: (1) structure dependency via a tiered structure resolution system combining pre-computed databases with sequence-derived contact maps, (2) inference speed via ONNX Runtime conversion with dynamic length-bucketed batching, (3) storage via compressed contact map caching with SQLite indexing, (4) usability via a pip-installable CLI with biologist-friendly defaults and comprehensive error protection, and (5) interpretability via enhanced GradCAM with GO term-anchored biological explanations and actionable verification suggestions.

**Scale target**: 200K proteins from UHGP-50 or UHGP-90 clusters, completing in <8 hours on a workstation with GPU or <72 hours on a laptop CPU.

**Devil's advocate caveat**: The biggest risk is that contact map transfer may produce low-quality inputs for truly novel proteins, silently degrading GCN predictions. The second biggest risk is that ONNX conversion of DeepFRI's custom Keras layers may require reimplementation. Both are addressed with explicit fallbacks and validation gates in each section.

---

## 2. Architecture Overview

### 2.1 System Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                      CLI Entry Point                         │
│  deepfri-scale annotate -i proteins.faa -o results/          │
└──────────────────────────┬──────────────────────────────────┘
                           │
┌──────────────────────────▼──────────────────────────────────┐
│              Pipeline Orchestrator                            │
│  (chunking, parallelism, resume, back-pressure)              │
└──────────────────────────┬──────────────────────────────────┘
                           │
┌──────────────────────────▼──────────────────────────────────┐
│              Structure Resolution Pipeline                    │
│  ┌──────────┐  ┌──────────────┐  ┌───────────────────────┐  │
│  │ Tier 1:  │→ │ Tier 2:      │→ │ Tier 3:               │  │
│  │ DB Lookup│  │ Foldseek     │  │ ESM-2 Contact Maps    │  │
│  │ (AFDB,   │  │ Structural   │  │ (attention-derived)   │  │
│  │ ESM      │  │ Homology     │  │                       │  │
│  │ Atlas)   │  │ Transfer     │  │                       │  │
│  └──────────┘  └──────────────┘  └───────────────────────┘  │
│                          ↓                                   │
│              Contact Map Cache (SQLite + compressed NPZ)     │
└──────────────────────────┬──────────────────────────────────┘
                           │
┌──────────────────────────▼──────────────────────────────────┐
│              Batch Inference Engine                           │
│  ┌──────────────┐  ┌─────────────┐  ┌───────────────────┐  │
│  │ Length-based  │→ │ ONNX Runtime│→ │ Result Aggregator  │  │
│  │ Bucketing    │  │ Batch Infer │  │ + Filtering        │  │
│  │              │  │ (GCN+CNN)   │  │                    │  │
│  └──────────────┘  └─────────────┘  └───────────────────┘  │
└──────────────────────────┬──────────────────────────────────┘
                           │
┌──────────────────────────▼──────────────────────────────────┐
│              Interpretability & Output                        │
│  ┌──────────────┐  ┌─────────────┐  ┌───────────────────┐  │
│  │ GradCAM      │→ │ Biological  │→ │ Multi-format       │  │
│  │ Saliency     │  │ Context &   │  │ Output (TSV/GAF/   │  │
│  │ Maps         │  │ Enrichment  │  │ GFF3/JSON)         │  │
│  └──────────────┘  └─────────────┘  └───────────────────┘  │
└─────────────────────────────────────────────────────────────┘
```

### 2.2 Data Flow

1. **Input**: FASTA file (or directory of FASTA files) containing protein sequences
2. **Structure Resolution**: Each protein is routed through a tiered structure resolution pipeline (Tiers 1→2→3→fallback)
3. **Contact Map Cache**: Resolved contact maps are stored in a local SQLite-backed cache keyed by sequence hash
4. **Batch Inference**: Proteins are grouped by length into buckets, padded, and processed in batches through the ONNX-converted GCN (or CNN for sequence-only fallback)
5. **Post-processing**: Predictions are filtered by confidence threshold, annotated with GO metadata, and GradCAM saliency is computed for high-confidence hits on request
6. **Output**: Results in TSV (EggNOG-mapper compatible), GAF 2.1, GFF3, and JSON formats

---

## 3. Structure Resolution Pipeline

### 3.1 The Problem

DeepFRI's GCN requires a protein contact map (binary adjacency matrix derived from Cα-Cα distances < 10 Å). The UHGP catalog contains millions of protein sequences, the vast majority without experimental structures. Computing AlphaFold2 structures for 200K proteins is prohibitively expensive (~30 GPU-hours per protein for full AF2). Even ESMFold at ~1-3 seconds/protein requires significant GPU memory at scale.

**Rationale for tiered approach**: Different proteins have different levels of structural information available. A cascade maximizes coverage while minimizing compute cost — most proteins are resolved cheaply (database lookup), with expensive methods reserved for the remainder.

### 3.2 Tiered Resolution Strategy

#### Tier 1: Pre-computed Structure Database Lookup (expected hit: ~40-60% of UHGP)

**Approach**: Query each protein sequence against the AlphaFold Database (214M+ structures) and ESM Metagenomic Atlas (617M metagenomic structures, many from gut microbiome) using MMseqs2 sequence search.

**Implementation**:
- Build a local MMseqs2 index of UniProt accessions from AFDB and ESM Atlas
- For each input sequence, run MMseqs2 search (sensitivity -s 7.5) against the index
- Accept hits with ≥90% sequence identity and ≥80% query coverage
- Download/extract contact maps from matched structures using Cα distance matrix → binary adjacency at 10 Å threshold (same logic as `utils.load_predicted_PDB()`)

**Concrete parameters**:
- MMseqs2 database build: ~30 GB disk for AFDB accession index, ~50 GB for ESM Atlas subset (gut-related MGnify clusters)
- Search speed: ~50,000 queries/minute on 8 CPU cores
- Contact map extraction: parse structure → Cα distance matrix → binary adjacency at 10 Å threshold

**Storage**: Pre-computed contact maps stored as sparse CSR matrices in `.npz` format. A 500-residue protein's contact map: ~20 KB compressed. For 200K proteins: ~4 GB total.

**Quality filter**: Use AlphaFold pLDDT confidence per residue; mask contact map regions where template pLDDT < 50. [Source: critical-review]

**Performance target**: Complete Tier 1 for 200K sequences in <2 hours on 8 CPU cores.

#### Tier 2: Structural Homology Transfer via Foldseek (expected hit: ~20-30% of remaining)

**Approach**: For proteins without direct database matches, use Foldseek's 3Di structural alphabet to find structurally similar proteins in AFDB/PDB70, then transfer contact maps from the best structural homolog.

**Implementation**:
- Pre-build Foldseek database from PDB70 + AFDB50 (clustered at 50% identity)
- For unresolved sequences, search via Foldseek (which accepts FASTA input via sequence-based search mode)
- Accept Foldseek hits with TM-score ≥ 0.5 and transfer the contact map from the hit, with residue mapping via structural alignment
- Fill alignment gaps with predicted contacts from ESM-2 attention maps (hybrid approach) [Source: usability]

**Rationale**: Foldseek searches are 4-5 orders of magnitude faster than TM-align. Contact maps are more conserved than sequences across evolutionary distances, so structural homology transfer is valid even at low sequence identity.

**Storage**: Use FoldComp format (13 bytes/residue) for the local structure database. A 200K protein database at average 300 residues ≈ 780 MB compressed, versus ~15 GB in PDB format. [Source: compatibility]

**Performance target**: Complete Tier 2 for 80K sequences in <4 hours on 8 CPU cores.

**Weakness and mitigation**: Contact map transfer assumes structural conservation despite low sequence identity. This works for globular domains but fails for intrinsically disordered regions. Each prediction is tagged with transfer quality metrics so users can filter accordingly.

#### Tier 3: ESM-2 Attention-Derived Contact Maps (fallback for remaining ~10-20%)

**Approach**: For proteins with no structural matches, derive contact maps directly from ESM-2 protein language model attention patterns, without running full structure prediction.

**Implementation**:
- Load ESM-2 model (esm2_t33_650M_UR50D: 650M parameters, ~2.5 GB GPU memory)
- Extract attention matrices from the top 6 layers (layers 28-33)
- Apply APC (Average Product Correction) to remove phylogenetic bias
- Symmetrize and threshold the averaged attention matrix to produce a binary contact map
- Threshold calibrated against known structures: optimize precision@L/5 on a validation set of 1,000 PDB structures

**Key insight**: ESM-2 attention heads learn residue-residue contacts without explicit structural supervision. The resulting contact maps have ~60-70% precision at L/5 long-range contacts — lower than AlphaFold2 but sufficient for DeepFRI's GCN, which the paper notes has "significant de-noising capability" and tolerates noisy structure inputs.

**Concrete parameters**:
- ESM-2 inference: ~0.3 seconds/protein on GPU (A100), ~3 seconds/protein on CPU
- Memory: 2.5 GB GPU for model + ~1 GB for batch of 8 proteins (length ≤ 1024)
- For 40K fallback proteins on GPU: ~3.3 hours; on CPU: ~33 hours

**CPU fallback**: ESM-2-8M (35M params, much smaller) can run on CPU in ~2s/protein. Lower accuracy (~0.30 long-range P@L) but still informative for DeepFRI GCN. Recommended for laptop users without GPU. [Source: compatibility]

**Validation gate**: Compare GCN predictions using ESM-2-derived contact maps vs. true PDB contact maps on 5,000 proteins from the training set. Acceptable threshold: <5% F-max drop. If exceeded, proteins fall back to Tier 3b.

#### Tier 3b: Sequence-Only CNN Fallback (milliseconds per protein)

**Approach**: DeepFRI includes a CNN-only mode that uses one-hot encoded sequence without contact maps. This is the ultimate fallback for proteins where no structure can be obtained or predicted with sufficient confidence.

**Performance trade-off**: CNN-only predictions have ~10-15% lower F-max than GCN (typically 0.3-0.4 for MF vs 0.5-0.6). This is an honest accuracy cost — the alternative is no prediction at all.

**Expected usage**: ~5-15% of proteins.

### 3.3 Structure Resolution Decision Logic

```python
def resolve_structure(sequence, seq_id, config):
    # Tier 1: Database lookup (AFDB + ESM Atlas)
    if config.enable_db_lookup:
        hit = mmseqs2_search(sequence, config.structure_db, min_identity=0.9, min_coverage=0.8)
        if hit:
            cmap = load_contact_map(hit.structure_path)
            if validate_contact_map(cmap, len(sequence)):
                return cmap, "tier1_db"

    # Tier 2: Foldseek structural homology
    if config.enable_foldseek:
        foldseek_hit = foldseek_search(sequence, config.foldseek_db, min_tm=0.5)
        if foldseek_hit:
            cmap = transfer_contact_map(foldseek_hit, sequence)
            if validate_contact_map(cmap, len(sequence)):
                return cmap, "tier2_foldseek"

    # Tier 3: ESM-2 attention-derived contacts
    if config.enable_esm:
        cmap, confidence = esm2_attention_contacts(sequence, model=config.esm_model,
                                                    return_confidence=True)
        if confidence > config.esm_confidence_threshold:
            return cmap, "tier3_esm2"

    # Tier 3b: Sequence-only CNN fallback
    return None, "tier3b_cnn"
```

Each protein's resolution tier is recorded in output metadata so users know the provenance of each prediction.

### 3.4 Contact Map Validation

All contact maps are sanity-checked before GCN inference: [Source: usability]
- Matrix symmetry check
- Sequence length match (rows/cols = sequence length)
- Reasonable density (1-15% non-zero entries for typical globular proteins)
- No all-zero rows (would indicate missing residues)

Failed validation triggers fallback to the next tier.

### 3.5 Pre-built UHGP Structure Index

For the specific 200K UHGP target, pre-compute all contact maps during the release build: [Source: critical-review]
1. Run MMseqs2 search of all 200K UHGP sequences against AFDB + ESM Atlas
2. For each match, extract the contact map and store it
3. Package the result as a downloadable archive (~500 MB estimated for 200K proteins at ~2.5 KB avg compressed per map)

This shifts computational cost from the user to the release pipeline. A biologist downloads the pre-built index and runs inference immediately.

### 3.6 Integration Risks: Structure Resolution

| Risk | Probability | Impact | Mitigation |
|------|------------|--------|------------|
| AlphaFold DB coverage of UHGP <40% | Medium | High | Measure in Phase 1 before investing in Tier 2 optimization; ESM Atlas adds gut microbiome coverage |
| ESM-2 contact maps too noisy for GCN | Low-Medium | Medium | Validate early; if >10% F-max drop, fall back to CNN for Tier 3 proteins |
| Foldseek database version mismatch | Medium | Medium | Pin database version in config; validate checksums; provide `deepfri-scale db update` |
| ESM-2 OOM on long sequences (>1024 residues) | Medium | Low | Chunk with 128-residue overlap; truncate to 1024 if <5% of UHGP proteins affected |
| Contact map quality varies by tier | High | Medium | Tag each prediction with structure source; report per-tier confidence calibration |

---

## 4. Storage Strategy

### 4.1 Contact Map Cache

**Format**: SQLite database with BLOB storage of compressed sparse matrices.

```sql
CREATE TABLE contact_maps (
    protein_id TEXT PRIMARY KEY,
    sequence_hash TEXT NOT NULL,        -- SHA256 of sequence for deduplication
    cmap BLOB NOT NULL,                 -- zlib-compressed scipy.sparse.csr_matrix in NPZ format
    resolution_tier TEXT NOT NULL,      -- tier1_db, tier2_foldseek, tier3_esm2, tier3b_cnn
    confidence REAL,                    -- pLDDT for AFDB, TM-score for Foldseek, attention weight for ESM-2
    seq_length INTEGER NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_sequence_hash ON contact_maps(sequence_hash);
```

**Rationale for SQLite**: Single-file database, no server, portable, supports concurrent reads. For HPC with parallel writes, use WAL mode. File-level locking prevents cache corruption from concurrent jobs. [Source: compatibility]

**Cache sizing**:

| Component | Format | Size Estimate (200K proteins) | Notes |
|-----------|--------|-------------------------------|-------|
| Contact map cache | SQLite + zlib NPZ | ~2-4 GB | Sparse adjacency matrices, ~5% density |
| FoldComp structure DB (Tier 2) | `.fcz` | ~780 MB | 13 bytes/residue × 300 avg residues |
| Foldseek index | Binary | ~15 GB (PDB70) | For structural homology search |
| MMseqs2 index | Binary | ~30-50 GB (AFDB + ESM Atlas) | For sequence search |
| ONNX models | `.onnx` | ~200 MB | 4 ontology models |
| ESM-2 weights | PyTorch | ~2.5 GB (650M) or ~30 MB (8M) | Downloaded on first use |

### 4.2 Cache Architecture

```
~/.deepfri-scale/
├── config.yaml                    # User configuration
├── models/
│   ├── deepfri-onnx/             # Converted ONNX models (4 ontologies)
│   └── esm2/                     # ESM-2 weights (downloaded on first use)
├── databases/
│   ├── mmseqs2/                  # Sequence search index
│   ├── foldseek/                 # Structure search index
│   └── foldcomp/                 # FoldComp compressed structures
└── cache/
    └── contact_maps.sqlite       # SQLite contact map cache
```

- Contact maps are keyed by SHA-256 hash of the protein sequence, enabling deduplication across runs
- Cache is append-only with SQLite WAL mode for concurrent read safety
- `deepfri-scale db build` pre-populates the cache for a given FASTA file

### 4.3 Interface Contracts: Storage

- **Contact map format**: NumPy `.npz` with keys `C_alpha` (sparse binary matrix) and `seqres` (string). Matches the original DeepFRI expected format in `Predictor._load_cmap()`.
- **Structure format**: PDB files accepted as input but immediately converted to FoldComp `.fcz` for storage. Decompressed on-the-fly when needed.
- **Cache invalidation**: Contact maps are immutable (keyed by sequence hash). Model version changes require cache clear via `deepfri-scale cache clear`.
- **UHGP protein ID namespace**: UHGP uses its own protein IDs (e.g., `UHGP-50_00001`). These are preserved unchanged through the pipeline and in all output formats. [Source: compatibility]

---

## 5. Inference Optimization

### 5.1 Current Bottlenecks (from codebase analysis)

1. **Single-protein inference loop**: `Predictor` processes one protein at a time, accumulating results in Python lists
2. **TensorFlow 2.3.1 dependency**: Outdated TF version with no XLA compilation or mixed precision
3. **No batching**: `self.model([A, S], training=False)` called per-protein with individual adjacency matrices
4. **Redundant model loading**: Keras model + JSON metadata loaded per-ontology (4 models × N batches)

### 5.2 ONNX Runtime Conversion

**Strategy**: Convert TensorFlow/Keras models to ONNX, eliminating the heavy TF dependency (~500 MB) for end users.

DeepFRI uses custom Keras layers (`MultiGraphConv`, `GraphConv`, `SumPooling`, `FuncPredictor`). These must be decomposed into standard ONNX ops:
- `GraphConv` → sparse matrix multiply + dense + activation (ELU)
- `MultiGraphConv` → 3× graph convolutions (raw, asymmetric-norm, symmetric-norm) + concatenation
- `SumPooling` → ReduceSum along axis 1
- `FuncPredictor` → Dense + Reshape + Softmax

**Implementation plan**: Write a custom ONNX export script that rebuilds the model using only standard TF ops (MatMul, SparseTensorDenseMatMul, Concat, etc.), then convert via tf2onnx. This avoids custom op registration issues entirely.

**Concrete conversion command**: [Source: critical-review]
```bash
# Convert each DeepFRI model (MF, BP, CC, EC) from SavedModel → ONNX
python -m tf2onnx.convert \
  --saved-model deepfri_saved_model/ \
  --output deepfri_gcn_mf.onnx \
  --opset 13
```

**Validation**: Compare ONNX output against TensorFlow output on 100 test proteins; max absolute difference must be < 1e-5.

**Expected speedup**: 2-5× on CPU, 1.5-3× on GPU based on ONNX Runtime benchmarks for similar GCN architectures.

**Fallback path**: If ONNX conversion fails:
1. Keep TensorFlow as backend with `tf.function` JIT compilation and XLA optimization
2. Alternatively, rewrite the forward pass in pure numpy/scipy for CPU (the GCN is relatively simple: matrix multiplications of adjacency × features × weights with activation functions) [Source: critical-review]

### 5.3 Batch Inference Engine

The core inference abstraction wraps both ONNX and TF backends with a unified batch interface: [Source: compatibility]

```python
class BatchPredictor:
    def __init__(self, model_path, backend="onnx", device="cpu"):
        self.backend = backend
        if backend == "onnx":
            import onnxruntime as ort
            providers = ['CUDAExecutionProvider', 'CPUExecutionProvider'] if device == 'gpu' \
                        else ['CPUExecutionProvider']
            self.session = ort.InferenceSession(model_path, providers=providers)
        else:
            import tensorflow as tf
            self.model = tf.keras.models.load_model(model_path, custom_objects=CUSTOM_OBJECTS)

    def predict_batch(self, adjacency_matrices, sequences_onehot):
        """Process a batch of proteins simultaneously."""
        A_padded, S_padded, masks = pad_batch(adjacency_matrices, sequences_onehot)
        if self.backend == "onnx":
            outputs = self.session.run(None, {"adjacency": A_padded, "sequence": S_padded})
        else:
            outputs = self.model([A_padded, S_padded], training=False).numpy()
        return apply_masks(outputs, masks)
```

### 5.4 Dynamic Batching with Length Bucketing

**Problem**: Proteins vary from ~30 to ~2,000+ residues. Naive padding wastes >80% of computation.

**Solution**: Length bucketing with adaptive batch sizes.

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

**Concrete batch sizes per bucket** (4 GB memory budget):

| Bucket (residues) | Contact Map Size | Batch Size | Memory/Batch |
|-------------------|-----------------|------------|--------------|
| 128 | 64 KB | 64 | 4 MB + model |
| 256 | 256 KB | 64 | 16 MB + model |
| 512 | 1 MB | 64 | 64 MB + model |
| 1024 | 4 MB | 32 | 128 MB + model |
| 2048 | 16 MB | 8 | 128 MB + model |

**Sparse adjacency representation**: Contact maps are typically ~5-10% dense. Store as sparse COO tensors. For ONNX, densify only for the current batch in memory. This prevents the 64×500×500 = 6.1 GB scenario from naive dense batching. [Source: compatibility]

### 5.5 Multi-Ontology Pipeline

Currently, each ontology (MF, BP, CC, EC) is predicted sequentially with separate models. Optimization:
- Load all 4 models into memory (combined ~200 MB)
- Process input features once, then run 4 model inferences per batch
- On GPU, use CUDA streams for concurrent execution
- On CPU with multiple cores, use thread pool for parallel ontology inference

### 5.6 Parallel Processing Architecture

```
┌─────────────────────────────────────┐
│           Main Process               │
│  ┌──────────┐    ┌───────────────┐  │
│  │ Structure │    │ Inference     │  │
│  │ Resolution│───→│ Queue         │  │
│  │ Workers   │    │ (bounded,     │  │
│  │ (N CPU)   │    │  maxsize=100) │  │
│  └──────────┘    └──────┬────────┘  │
│                  ┌──────▼────────┐  │
│                  │ GPU/CPU       │  │
│                  │ Inference     │  │
│                  │ Worker(s)     │  │
│                  └──────┬────────┘  │
│                  ┌──────▼────────┐  │
│                  │ Output Writer  │  │
│                  │ (async)       │  │
│                  └───────────────┘  │
└─────────────────────────────────────┘
```

- **Structure resolution**: `multiprocessing.Pool` with N=num_cpus workers for Tier 1-2 lookups
- **ESM-2 inference** (Tier 3): Dedicated GPU worker (or CPU worker pool if no GPU)
- **GCN inference**: Dedicated GPU worker consuming from bounded queue
- **Output writing**: Async writer flushing results to disk every 1,000 proteins
- **Back-pressure**: If inference queue fills, structure resolution workers block, preventing memory exhaustion
- **Checkpoint/resume**: After each chunk completes, write results to chunk-level output file. Manifest tracks completed chunks. On restart, skip completed chunks.

**HPC/cluster mode**: SLURM job array support: [Source: usability]
```bash
deepfri-scale annotate -i proteins.faa -o results/ \
    --array-index $SLURM_ARRAY_TASK_ID --array-total 100
```
Each job processes 1/N of the input; final merge step combines outputs.

### 5.7 Performance Targets

| Configuration | Hardware | Throughput | Total Time (200K) | Bottleneck |
|--------------|----------|------------|-------------------|------------|
| Minimal (CPU, seq-only) | Laptop, 4 cores, 16 GB RAM | ~5-10 prot/sec | ~8-16 hours | CPU inference |
| Minimal (CPU, with structures) | Laptop, 8 cores, 16 GB RAM | ~2-5 prot/sec | ~2-4 days | ESM-2 on CPU (Tier 3) |
| Standard (GPU) | 1× RTX 3090, 16 cores, 64 GB | ~200 prot/sec | ~6 hours total | Structure resolution |
| Full (GPU) | 1× A100, 32 cores, 128 GB | ~500 prot/sec | ~3 hours total | Structure resolution Tier 3 |
| HPC (multi-GPU) | 4× A100, 64 cores | ~1000+ prot/sec | ~1 hour | I/O |

**Note on "with structures" estimate**: The 2-4 day figure for CPU with structures reflects running ESM-2 Tier 3 on CPU for the ~20-40% of proteins without database hits (~40-80K proteins × ~3 sec/protein on CPU = ~33-67 hours). GCN inference itself is fast (~2-5 prot/sec); the bottleneck is ESM-2 contact map prediction. Use `--structure-source lookup-only` to skip ESM-2 and fall back to CNN for unresolved proteins, reducing total time to ~8-16 hours at the cost of ~5-15% accuracy on those proteins.

**Bottleneck analysis**:
- GPU path: Structure resolution dominates (~60-80% of time); GCN inference is fast (~17 minutes for 200K at 200 prot/sec)
- CPU path: ESM-2 contact prediction (~75% of time if Tier 3 is used extensively)
- **Fast mode recommendation for CPU users**: Use `--structure-source lookup-only` to skip ESM-2, falling back to CNN for unresolved proteins. Trades ~5-15% accuracy for ~10× speed improvement.

### 5.8 Capacity Planning Under Peak Load

**Peak memory scenario**: Batch of 8 proteins at 2,048 residues each:
- Contact maps: 8 × 2048² × 4 bytes = 128 MB
- Sequence encodings: 8 × 2048 × 26 × 4 bytes = 1.6 MB
- GCN intermediate activations (3 layers, 512 hidden): ~96 MB
- Total per batch: ~226 MB + model weights (~50 MB) = ~276 MB

**Peak disk scenario**: 200K contact maps cached:
- Average 400 residues: ~32 KB per protein (sparse, compressed)
- Total: ~6.4 GB raw, ~2 GB with compression

**Failure mode handling**:
- OOM during ESM-2 on long sequences → automatic batch size reduction, then fall back to CNN
- OOM during GCN batch inference → halve batch size and retry [Source: usability]
- Disk full → check available space in `--dry-run` before committing

### 5.9 Integration Risks: Inference

| Risk | Probability | Impact | Mitigation |
|------|------------|--------|------------|
| ONNX conversion fails for custom GCN layers | Medium | High | Provide both ONNX and TF backends; pure numpy fallback for CPU |
| ONNX Runtime version incompatible | Low | Medium | Pin `onnxruntime>=1.14,<2.0`; test in CI on clean environments |
| Batch inference changes numerical results | Low | Medium | Validate: max abs diff < 1e-5 on 100 proteins; investigate padding artifacts if exceeded |
| TF 2.3.1 incompatible with modern Python | High | High | ONNX conversion eliminates TF dependency; if needed, port to TF 2.13+ |
| Fixed-batch ONNX 50× faster than dynamic | Medium | Medium | Create multiple ONNX models for different length bins with fixed shapes [Source: critical-review] |

---

## 6. CLI and Packaging Design

### 6.1 Design Principles

Target user persona: a microbiome researcher who uses EggNOG-mapper and is comfortable with `conda install && emapper.py -i proteins.faa`. The tool must feel immediately familiar. Progressive disclosure: simple defaults for beginners, expert flags for power users.

### 6.2 Package Structure

```
deepfri-scale/
├── pyproject.toml              # PEP 621 metadata
├── src/
│   └── deepfri_scale/
│       ├── __init__.py
│       ├── cli.py              # Click-based CLI entry point
│       ├── config.py           # Configuration management (YAML + CLI override)
│       ├── pipeline.py         # Main orchestration with back-pressure
│       ├── structure/
│       │   ├── resolver.py     # Tiered structure resolution
│       │   ├── mmseqs.py       # MMseqs2 wrapper
│       │   ├── foldseek.py     # Foldseek wrapper
│       │   ├── esm_contacts.py # ESM-2 contact map extraction
│       │   ├── foldcomp.py     # FoldComp compression/decompression
│       │   └── cache.py        # SQLite contact map cache
│       ├── inference/
│       │   ├── engine.py       # ONNX Runtime batch inference
│       │   ├── batching.py     # Length bucketing + dynamic batch sizing
│       │   ├── onnx_backend.py # ONNX Runtime backend
│       │   └── tf_backend.py   # TensorFlow backend (fallback)
│       ├── interpret/
│       │   ├── gradcam.py      # Enhanced GradCAM saliency
│       │   ├── calibration.py  # Platt scaling / isotonic regression
│       │   ├── enrichment.py   # GO enrichment context
│       │   └── report.py       # HTML/text report generation
│       ├── output/
│       │   ├── formatters.py   # GAF, TSV, JSON, GFF3 formatters
│       │   ├── merge.py        # Chunk result aggregation
│       │   └── integration.py  # EggNOG-mapper compatibility
│       └── extensions/
│           └── __init__.py     # Future: PPI features, custom models
├── tests/
│   ├── test_structure.py
│   ├── test_inference.py
│   ├── test_output_formats.py
│   ├── test_cli.py
│   └── fixtures/
│       ├── sample_10.fasta
│       └── expected_outputs/
└── configs/
    └── default.yaml
```

### 6.3 Installation

```bash
# Minimal install (CPU only, CNN fallback)
pip install deepfri-scale

# With GPU support
pip install deepfri-scale[gpu]

# With ESM-2 contact prediction
pip install deepfri-scale[esm]

# Full install
pip install deepfri-scale[gpu,esm]

# Conda alternative (preferred for biologists)
conda install -c bioconda deepfri-scale
```

```toml
# pyproject.toml
[project]
name = "deepfri-scale"
requires-python = ">=3.9"
dependencies = [
    "numpy>=1.22,<2.0",
    "scipy>=1.7",
    "biopython>=1.79",
    "onnxruntime>=1.14",
    "click>=8.0",
    "pyyaml>=6.0",
    "tqdm>=4.60",
    "requests>=2.28",
]

[project.optional-dependencies]
gpu = ["onnxruntime-gpu>=1.14"]
esm = ["fair-esm>=2.0", "torch>=2.0"]
```

**Dependency rationale**: Removing TensorFlow (~500 MB) as a required dependency eliminates the single largest installation headache. ONNX Runtime is lightweight and handles CPU/GPU with provider switching.

**External binary management**: MMseqs2 and Foldseek are C++ binaries. Strategy:
1. **Preferred**: Detect if already installed. If not, auto-download pre-compiled static binaries for the platform (Linux x86_64, macOS ARM64) to `~/.deepfri-scale/bin/`
2. **Fallback**: Instruct user to install via conda: `conda install -c bioconda mmseqs2 foldseek`

**Post-install setup**:
```bash
# Guided setup with interactive prompts and progress bars
deepfri-scale setup

# Non-interactive for scripting
deepfri-scale setup --preset minimal   # ~500 MB: ONNX models only
deepfri-scale setup --preset standard  # ~2 GB: + pre-built UHGP contact map index
deepfri-scale setup --preset full      # ~5 GB: + ESM-2-650M weights + Foldseek DB

# Auto-triggered on first predict if models aren't found
```

### 6.4 CLI Interface

**The 80% use case — a single command:**
```bash
# Annotate proteins from a FASTA file
deepfri-scale annotate -i proteins.faa -o results/
# That's it. Sensible defaults handle everything else.
```

**Common options:**
```bash
deepfri-scale annotate \
    -i proteins.faa \              # Input FASTA (required)
    -o results/ \                  # Output directory (required)
    --ontology mf,bp,cc,ec \       # Which ontologies (default: all)
    --structure-source auto \      # auto/lookup-only/esm-only/sequence-only
    --threads 8 \                  # CPU threads (default: auto)
    --device cpu \                 # cpu/gpu/auto (default: auto-detect)
    --batch-size 32 \              # default: auto based on memory
    --confidence-threshold 0.3 \   # Min prediction score (default: 0.3)
    --output-format tsv,gaf \      # default: tsv
    --interpret \                  # Generate GradCAM for top predictions
    --resume                       # Resume interrupted run
```

**Database management:**
```bash
deepfri-scale db download --preset gut-microbiome  # Pre-built UHGP index
deepfri-scale db build --structures-dir my_pdbs/   # Build custom Foldseek DB
deepfri-scale db status                             # Show installed DBs, versions, sizes
deepfri-scale db update                             # Update to latest databases
deepfri-scale db add /path/to/custom_db             # Register custom structure database
```

**Diagnostics:** [Source: usability]
```bash
deepfri-scale doctor              # Pre-flight: check GPU, databases, models, memory
deepfri-scale benchmark           # Quick benchmark on bundled test proteins
deepfri-scale annotate --dry-run -i proteins.faa -o results/
# Output: "Found 203,847 proteins. Estimated time: 6.2 hours (GPU mode).
#          Estimated disk: 2.3 GB. Structure DB: standard (v2024.1)."
```

**Annotation merging:**
```bash
deepfri-scale merge \
    --deepfri results/predictions.tsv \
    --eggnog eggnog.emapper.annotations \
    --output merged.tsv
```

**Merge scope** [Source: critical-review]: The v1 merge utility is deliberately simple — it joins on protein ID and outputs all annotations side by side with a "source" column. For GO terms predicted by both tools, it reports both scores. It does not attempt algorithmic conflict resolution, which is a research problem in itself. Users apply their own domain judgment to resolve disagreements.

### 6.5 Learnability Features [Source: usability]

| Aspect | Design Decision | Rationale |
|---|---|---|
| First command | `deepfri-scale annotate -i proteins.faa -o results/` | Mirrors EggNOG-mapper's `-i`/`-o` pattern |
| Defaults | All optional flags have sensible defaults | User doesn't need to understand tiers or batch sizes |
| Discovery | `--help` shows common usage first, advanced below | Progressive disclosure |
| Onboarding | `deepfri-scale doctor` verifies setup | Catches 90% of first-run problems |
| Dry run | `--dry-run` shows plan before execution | Builds confidence without commitment |
| Examples | Built-in test data: `deepfri-scale benchmark` | Immediate success experience |

**Learning curve target**: A researcher who has used EggNOG-mapper should produce first results within 15 minutes of installation.

### 6.6 Error Protection [Source: usability]

| Error Class | Protection | Recovery |
|---|---|---|
| Invalid FASTA | Validate on load, report line numbers | "Line 4523: sequence contains invalid character 'X'. Use --allow-nonstandard to include." |
| Missing database | Check at startup, not mid-run | `deepfri-scale setup` with download instructions |
| GPU OOM | Catch OOM, halve batch size, retry | Automatic — logged as warning |
| Corrupt contact map | Validate geometry (symmetry, density) | Skip protein, log warning, continue with next tier |
| Disk full | Check available space in `--dry-run` | "Error: predicted output size is 2.3 GB but only 500 MB available in /results/" |
| Network failure | All operations work offline after setup | Database/models are local; no runtime network calls |
| Process killed | Checkpoint enables clean resume | `--resume` picks up from last checkpoint |
| Wrong ontology flag | Validate flag values | "Invalid ontology 'molecular_function'. Did you mean 'mf'?" |
| Long sequences | Default --max-length 2048 | "Protein 'seq_42391' has 2847 residues. Use --max-length 3000 to override (requires >16 GB GPU memory)." |

**Defensive defaults**:
- `--threads auto`: Uses N-2 cores (leaves system responsive)
- `--batch-size auto`: Starts conservative, scales up if memory allows
- Output directory must not contain previous results unless `--overwrite` or `--resume` specified

### 6.7 Output Structure

```
results/
├── predictions.tsv              # Main results (EggNOG-mapper compatible)
├── predictions.gaf              # GAF 2.1 format for GO consortium tools
├── predictions.json             # Full results with all scores and metadata
├── summary.html                 # Visual summary report
├── per_protein/                 # Per-protein detail files (if --interpret)
│   ├── PROT001_saliency.json
│   └── ...
├── run_metadata.json            # Pipeline config, versions, timing, reproducibility
├── run_log.txt                  # Structured log with timestamps
└── checkpoint.json              # For resume capability
```

### 6.8 Configuration Hierarchy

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
  batch_size: auto
  max_sequence_length: 2048
  confidence_threshold: 0.3
  device: auto

output:
  format: [tsv]
  include_gradcam: false
  gradcam_top_k: 3
```

### 6.9 Interface Contracts: CLI

| Interface | Format | Contract |
|-----------|--------|----------|
| Input | FASTA (`.fasta`, `.faa`, `.fa`, `.gz`) | Standard FASTA; headers become protein IDs; amino acid single-letter codes |
| Input (optional) | PDB directory or CSV catalogue | Matches original DeepFRI `--pdb_dir` and `--cmap_csv` formats |
| Output TSV | Tab-separated values | Columns: `protein_id`, `go_term`, `go_name`, `score`, `ontology`, `structure_source`, `confidence_tier` |
| Output GAF | GAF 2.1 | Standard GO consortium format; `DB` = "DeepFRI-Scale"; evidence code = "IEA" |
| Output GFF3 | GFF3 | Append GO annotations as `Dbxref=GO:XXXXXXX` attributes to CDS features |
| Output JSON | JSON | Schema documented; includes `Y_hat` matrix, backward-compatible with original DeepFRI |
| Config | YAML | Documented keys; CLI args override config file |

---

## 7. Interpretability

### 7.1 The Trust Problem

Biologists rightfully distrust opaque AI predictions. A GO term with a score of 0.85 is meaningless without context. The interpretability strategy must answer: "Why does the model think this protein is a hydrolase, and how can I verify that?"

**Important limitation**: Recent analysis (arXiv:2512.00642) shows that GradCAM in DeepFRI is the least sparse method — it highlights broad regions rather than pinpointing specific active sites. This is both a strength (robust) and weakness (not precise). Saliency maps are framed as "regions the model considers important," not "confirmed functional sites." [Source: critical-review]

### 7.2 Multi-Level Interpretability Architecture

#### Level 1: Calibrated Confidence Scores (always provided)

**Problem**: DeepFRI's raw sigmoid scores are not calibrated probabilities.

**Solution**: Apply isotonic regression calibration on a held-out validation set of proteins with known annotations. [Source: performance]

For each prediction, report:
- **Raw score**: Original sigmoid output (0-1)
- **Calibrated confidence**: Mapped to empirical precision via isotonic regression
- **Confidence tier**: High (≥50% precision threshold), Medium (≥30%), Low (≥0.1 original threshold) [Source: compatibility]
- **Structure basis**: Which tier provided the contact map + quality metric
- **GO term depth**: Distance from root in GO hierarchy (deeper = more specific = more informative) [Source: performance]
- **Training prevalence**: Percentage of training proteins with this GO term (rare terms flagged as higher false-positive risk)

**Output example**:
```
Protein     GO_Term      Score  Calibrated  Confidence  Structure_Basis  Template_Quality
UHGP_00001  GO:0005509   0.998  0.95        high        tier1_db         pLDDT=92.3
UHGP_00002  GO:0016787   0.834  0.71        medium      tier2_foldseek   TM=0.72
UHGP_00003  GO:0003674   0.612  0.38        low         tier3b_cnn       N/A
```

#### Level 2: Residue-Level Saliency Maps (on request via `--interpret`)

DeepFRI already implements GradCAM via `compute_GradCAM()` in `Predictor`. Enhancements:

- **Batch GradCAM**: Compute gradients for multiple GO terms in a single backward pass by summing objective functions (~3× faster than sequential) [Source: performance]
- **Top-K only**: Compute for only top-K (default: 3) GO predictions per protein to limit computation
- **Functional site mapping**: Cross-reference top-20 salient residues with:
  - UniProt annotated active sites, binding sites, PTMs (from feature tables)
  - Pfam/InterPro domain boundaries
  - Known catalytic residues from Catalytic Site Atlas (for EC predictions) [Source: usability]
- **Conservation context**: Flag whether salient residues are evolutionarily conserved

**Limitation**: GradCAM saliency is available only for MF and EC ontologies (original DeepFRI constraint: `if args.saliency and ont in ['mf', 'ec']`). Saliency maps from CNN-only (Tier 3b) reflect sequence features only. ESM-2-derived contact maps should be flagged as "structure-approximate." [Source: compatibility]

#### Level 3: Biological Context Report (on request via `--interpret`)

For each high-confidence predicted GO term, generate an actionable context block:

```
Protein: UHGP_001234
Predicted: GO:0004553 (hydrolase activity, hydrolyzing O-glycosyl compounds)
Score: 0.89 (Calibrated: 0.82, High confidence)
Structure source: Foldseek match (TM-score: 0.85, to UniProt A0A1X7...)

Key residues: D197 (saliency: 0.95), E233 (saliency: 0.91), D300 (saliency: 0.87)
Domain context: Residues 180-340 overlap with Pfam PF00128 (GH13 catalytic domain)
Evidence: D197 and E233 match known catalytic nucleophile in glycoside hydrolase family 13
Closest characterized homolog: UniProt P02631 (45% identity)

Verification suggestions:
  - Confirm GH13 domain via InterProScan
  - Check D197/E233/D300 alignment against known catalytic triad
  - Site-directed mutagenesis of D197 should abolish activity
```

This gives biologists a concrete verification path: look at specific residues, check against known domains, verify in literature. [Source: usability]

#### Level 4: Aggregate Sample-Level Summary

For metagenomics users analyzing entire communities:
- **GO slim summary**: Map fine-grained GO terms to GO slim categories for overview [Source: performance]
- **GO term enrichment**: Which functions are overrepresented vs. background?
- **Confidence distribution**: Histogram of prediction scores per ontology
- **Tier breakdown**: What fraction used structures vs. sequence-only?
- **Novel function candidates**: Proteins with high-confidence predictions but no detectable homologs [Source: usability]
- **Comparison**: Output compatible with MicrobiomeAnalyst or STAMP for functional profile comparisons

### 7.3 Interpretability Performance Impact

| Mode | Overhead | 200K Proteins (GPU) | 200K Proteins (CPU) |
|------|----------|---------------------|---------------------|
| Level 1 only (default) | ~5% | +15 min | +2 hours |
| Level 1+2 (--interpret) | ~50% | +4 hours | +20 hours |
| Level 1+2+3 (--interpret --report) | ~60% | +5 hours | +24 hours |

**Recommendation**: Run without `--interpret` first, then re-run on subset of interest.

### 7.4 Required Data for Interpretability

- GO hierarchy: small OBO file (~10 MB) — bundled with models
- Pfam domain-to-GO mappings: ~5 MB TSV — bundled
- Isotonic regression calibration models: ~100 KB per ontology — bundled
- UniProt feature tables: queried on demand with caching; offline mode skips enrichment

---

## 8. Workflow Integration

### 8.1 Standard Output Formats

| External System | Format | Direction | Interface Contract |
|----------------|--------|-----------|-------------------|
| EggNOG-mapper | TSV (`.emapper.annotations`) | Import + Export | Parse columns 6 (GOs), 7 (EC); merge on protein ID |
| Gene Ontology tools | GAF 2.1 | Export | Full GAF compliance; `Evidence` = IEA; validated against GO consortium GAF validator in CI |
| InterProScan | TSV, GFF3 | Export | Map DeepFRI GO terms to InterPro entries via GO-to-IPR mapping |
| Prokka/Bakta | GFF3 | Export | Append GO annotations as `Dbxref=GO:XXXXXXX` attributes to CDS features |
| KEGG/MetaCyc | Custom TSV | Export via mapping | GO-to-KEGG and GO-to-MetaCyc mapping tables from GO consortium |
| HUMAnN | UniRef/MetaCyc | Export | `deepfri-scale convert --input predictions.gaf --to metacyc` [Source: compatibility] |
| MGnify | TSV | Export | Compatible with MGnify functional annotation import format |

### 8.2 Pipeline Integration Patterns

**Pattern 1: Post-gene-prediction annotation**
```
Prodigal → proteins.faa → deepfri-scale annotate → predictions.tsv
                        → eggnog-mapper          → annotations.tsv
                        → deepfri-scale merge     → combined.tsv
```

**Pattern 2: Complementary to sequence-based methods** [Source: usability]
```
Input proteins → EggNOG-mapper (fast, broad, homology-based)
              → deepfri-scale  (slower, deep, structure-aware)
              → Merge: use deepfri-scale for "hypothetical proteins" that EggNOG couldn't annotate
```

**Pattern 3: Quality-tiered annotation**
```
deepfri-scale → high-confidence (>0.7): accept
              → medium-confidence (0.3-0.7): cross-validate with EggNOG
              → low-confidence (<0.3): flag for manual review
```

### 8.3 Workflow Engine Integration

**Nextflow module:**
```nextflow
process deepfri_annotate {
    container 'ghcr.io/org/deepfri-scale:latest'
    cpus params.threads
    memory '16 GB'

    input:
    path fasta

    output:
    path "results/predictions.tsv", emit: annotations
    path "results/predictions.gaf", emit: gaf

    script:
    """
    deepfri-scale annotate -i ${fasta} -o results/ \
        --ontology mf bp cc ec --device auto --threads ${task.cpus}
    """
}
```

**Snakemake rule:**
```python
rule deepfri_annotate:
    input: "proteins/{sample}.fasta"
    output: "annotations/{sample}_predictions.tsv"
    threads: 8
    shell:
        "deepfri-scale annotate -i {input} -o annotations/{wildcards.sample}_ "
        "--ontology mf bp cc ec --threads {threads}"
```

**stdin/stdout support for Unix pipelines:** [Source: critical-review]
```bash
cat proteins.fasta | deepfri-scale annotate --output-format tsv > annotations.tsv
```

### 8.4 Containerization

**Docker**:
```dockerfile
FROM python:3.10-slim
RUN pip install deepfri-scale[gpu,esm]
RUN deepfri-scale setup --preset standard
ENTRYPOINT ["deepfri-scale"]
```

Provide separate containers to manage image size: [Source: compatibility]
- `deepfri-scale:cpu-slim` (~500 MB): CPU-only, minimal models
- `deepfri-scale:gpu-full` (~5 GB): GPU + ESM-2 + Foldseek

**Singularity for HPC**: `singularity pull docker://ghcr.io/org/deepfri-scale:latest`

Document SLURM `--gres=gpu:1` and `singularity --nv` requirements.

### 8.5 Python API for Programmatic Use [Source: usability]

```python
from deepfri_scale import Predictor

predictor = Predictor(device="auto", ontology=["mf", "bp"])
results = predictor.predict_fasta("proteins.faa")

for protein_id, predictions in results.items():
    for pred in predictions:
        print(f"{protein_id}\t{pred.go_term}\t{pred.score}\t{pred.tier}")
```

### 8.6 Integration Risks

| Risk | Impact | Mitigation |
|------|--------|-----------|
| GAF 2.1 format validation failure | Downstream GO tools reject output | Validate against GO consortium GAF validator in CI |
| EggNOG-mapper column format changes | Merge command fails | Version-detect EggNOG output; support v2.1.x explicitly |
| Container image too large (GPU + ESM + Foldseek) | Slow pull, storage issues | Separate slim/full containers |
| FASTA parsing edge cases | Pipeline crash or silent data loss | Biopython SeqIO parser; filter >5% non-standard AAs; log warnings |
| Concurrent writes to shared cache on HPC | Cache corruption | SQLite WAL mode + file-level locking (fcntl) |
| GO term obsolescence | Predictions reference retired terms | Include GO version in metadata; provide `deepfri-scale db update-go` to remap |

---

## 9. Modularity and Future Extensions

### 9.1 Plugin Architecture

Design the system with pluggable components via Python Protocol classes: [Source: critical-review]

```python
class ContactMapProvider(Protocol):
    def resolve(self, protein_id: str, sequence: str) -> Optional[np.ndarray]:
        """Return contact map or None if unavailable."""

class FeatureProvider(Protocol):
    def compute(self, protein_id: str, sequence: str) -> np.ndarray:
        """Return (seq_length, feature_dim) per-residue features."""

class InferenceBackend(Protocol):
    def predict(self, sequence: np.ndarray, adjacency: np.ndarray,
                extra_features: Optional[dict] = None) -> dict:
        """Return GO term predictions."""
```

**Rationale**: Keep internal abstractions for code organization, but don't expose a public plugin API in v1. Ensure the code is modular enough that adding features later doesn't require a rewrite. [Source: critical-review — YAGNI principle]

### 9.2 Extension Points

| Extension | Input | Integration Point | Model Impact |
|-----------|-------|-------------------|-------------|
| PPI features (STRING-DB) | Protein ID → interaction partners | Node feature concatenation | Requires fine-tuning |
| ESM-2 embeddings (replace LSTM) | Sequence → embeddings | Sequence encoder swap | Requires fine-tuning |
| Alternative structure predictors (ESMFold, OmegaFold) | Sequence → structure | Structure resolution tier | No model change |
| Custom GO term sets | User-defined GO subset | Output filtering only | No model change |
| Custom trained models | User's ONNX model | `--model /path/to/custom.onnx` | Independent |
| Taxonomic context | Species ID → embedding | Graph-level feature | Requires fine-tuning |

### 9.3 PPI Extension (Future)

The architecture explicitly supports future PPI features:
- Contact maps are already adjacency matrices; PPI networks are graphs of the same type
- The `FeatureProvider` protocol allows injecting PPI interaction scores as node features
- Model architecture supports variable `n_channels` — PPI features concatenated before first Dense layer
- **Caveat**: PPI feature integration requires retraining the GCN with additional input dimensions. Current pre-trained weights are fixed. The extension point is for future retrained models, not drop-in augmentation. [Source: critical-review]

### 9.4 Model Versioning

- Models stored in versioned directories (`models/v1.0/`, `models/v2.0/`)
- Model metadata includes training data version, GO ontology version, performance metrics
- Model weight hashes stored in output metadata; alert if model changes [Source: compatibility]
- `deepfri-scale model list` shows available models

### 9.5 Community-Contributed Structure Databases [Source: usability]

Design the database system to be pluggable:
- Standard database format specification (SQLite schema + MMseqs2/Foldseek index)
- `deepfri-scale db add /path/to/custom_db` to register databases
- Support for environment-specific databases (ocean, soil, clinical isolates)

---

## 10. Testing and Validation

### 10.1 Unit Tests

| Component | Test | Validation Criteria |
|-----------|------|-------------------|
| Contact map loading | Load PDB, NPZ, PDB.gz | Output matches original DeepFRI `_load_cmap()` to <1e-6 |
| ONNX vs TF inference | Same input, both backends | Max absolute difference < 1e-5 for all GO term scores |
| Batch vs single inference | 10 proteins batched vs individually | Max absolute difference < 1e-5 |
| ESM-2 contacts | Compare attention-derived vs. true contacts | Precision@L/5 > 0.5 on test set of 100 PDB proteins |
| Length bucketing | Verify assignment and padding | All proteins in bucket ≤ bucket size; padding is zeros |
| GradCAM | Compare ONNX GradCAM vs TF GradCAM | Pearson correlation > 0.99 for saliency scores |
| GAF output | Generated GAF file | Passes GO consortium GAF 2.1 validator |
| Foldseek wrapper | Known protein against DB | Returns expected hit with correct TM-score |
| Cache read/write | Store and retrieve contact map | Binary identical after round-trip |
| Output formats | Parse generated TSV/GFF3/JSON/GAF | Valid format; matches expected schema |

### 10.2 Integration Tests

1. **End-to-end small scale**: 100 UHGP proteins through full pipeline. Verify all tiers exercised, output complete.
2. **Resume test**: Kill pipeline at 50% progress, restart with `--resume`, verify no duplicates and correct final count.
3. **Memory stress test**: Process 1,000 proteins with artificially low memory limit (2 GB). Verify graceful degradation (smaller batches) rather than OOM. [Source: performance]
4. **CPU-only test**: Full pipeline without GPU. Verify correct fallback to CPU inference and ESM-2 CPU mode.
5. **Cross-platform test**: Run on Linux (Ubuntu 22.04), macOS (ARM64), Windows (WSL2) via CI matrix.

### 10.3 Validation Against Known Annotations

**Test Set 1: Swiss-Prot Gold Standard** (primary validation)
- Select 5,000 proteins with experimental GO annotations (evidence codes: EXP, IDA, IMP)
- Predict with the scaled pipeline
- Metrics: F-max, S-min (semantic distance), AUPR per ontology
- **Acceptance criterion**: F-max within 2% of published DeepFRI values (MF: 0.545, BP: 0.418, CC: 0.639)

**Test Set 2: Per-Tier Degradation** (structure quality validation)
- For proteins with known PDB structures, compare predictions using:
  - Tier 1 contact map (from AFDB lookup) vs. true PDB contact map
  - Tier 2 contact map (Foldseek transfer) vs. true PDB contact map
  - Tier 3 contact map (ESM-2 attention) vs. true PDB contact map
  - Tier 3b (CNN sequence-only)
- **Target**: Tier 1 matches original, Tier 2 within 5% F-max, Tier 3 within 10%, Tier 3b within 15%

**Test Set 3: EggNOG Cross-Validation** (sanity check, not ground truth)
- Run on 1,000 UHGP proteins with EggNOG-mapper annotations
- Compare agreement rate on MF terms at specificity level 3+
- **Important caveat**: Both are predictions — agreement doesn't mean correctness. Use for sanity checking only. [Source: critical-review]

### 10.4 Performance Benchmarks (CI)

- **Throughput**: Measure proteins/second on reference hardware at each tier; fail if < 5 proteins/sec on CPU benchmark
- **Memory**: Measure peak RSS during inference; fail if > 16 GB for batch of 32 proteins
- **Disk**: Total installation size, cache sizes per 1K proteins
- **Scaling**: Linear scaling test (1K, 10K, 100K proteins)
- **ONNX accuracy**: Fail if any output differs from TF by > 1e-4
- **Nightly regression**: Report as time-series dashboard to catch regressions [Source: performance]

### 10.5 Usability Testing [Source: usability]

- **First-use test**: Give the tool to 3 microbiome researchers unfamiliar with it. Measure time from `pip install` to first successful 100-protein annotation. Target: <15 minutes.
- **Error recovery test**: Introduce common mistakes (wrong file format, missing database, no GPU) — verify error messages are actionable.
- **Documentation review**: Every error message links to a troubleshooting section.

### 10.6 Continuous Integration Pipeline

```
CI Pipeline:
├── Unit tests (model loading, contact map parsing, CLI validation)
├── Integration tests (end-to-end 10-protein runs for each tier)
├── Regression tests (compare against frozen reference outputs)
├── Memory tests (no leaks in batch processing)
├── Format validation tests (GAF validator, GFF3 parser)
├── Container build tests (Docker/Singularity)
└── Performance benchmarks (nightly, with alerting on regression)
```

---

## 11. Resource Requirements Summary

### 11.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|-------------|
| CPU | 4 cores (2 minimum) |
| RAM | 16 GB (8 GB minimum with reduced batch size) |
| Disk | 5 GB (models + minimal DB); 20 GB with contact map cache |
| GPU | None (CPU-only mode) |
| OS | Linux, macOS, Windows (WSL2) |
| Python | 3.9+ |
| Structure mode | Tier 1 (lookup) + Tier 3b (CNN fallback). Skip ESM-2 and Foldseek. |
| ESM-2 model | 8M (CPU) or skip entirely |
| Est. throughput | ~5-10 prot/sec (CNN), ~2 prot/sec (with lookup) |
| Est. time (200K) | 8-16 hours (CNN fast mode) to 2-4 days (with structure lookup + ESM-2 on CPU) |

**Laptop guidance**:
- Default to `--structure-source lookup-only` (skip ESM-2 on CPU)
- Use `--threads auto` (leaves 2 cores for system responsiveness)
- `--dry-run` shows estimated time and disk usage before committing
- Background-friendly: low CPU priority option (`--nice`) [Source: usability]

### 11.2 Standard Configuration (Workstation)

| Resource | Requirement |
|----------|-------------|
| CPU | 8-16 cores |
| RAM | 32-64 GB |
| Disk | 50 GB (models + full databases + cache) |
| GPU | 1× RTX 3090 (24 GB) or equivalent |
| Structure mode | All tiers (full tiered resolution) |
| ESM-2 model | 650M (GPU) |
| Est. throughput | ~200-300 prot/sec |
| Est. time (200K) | ~6-8 hours total |

### 11.3 Full Configuration (HPC)

| Resource | Requirement |
|----------|-------------|
| CPU | 32+ cores |
| RAM | 64-128 GB |
| Disk | 200 GB (full databases); SSD strongly recommended |
| GPU | 1-4× A100 (40-80 GB) |
| Container | Singularity/Apptainer |
| Est. throughput | ~500-1000+ prot/sec |
| Est. time (200K) | ~1-3 hours |

### 11.4 Cost Estimates (Cloud) [Source: usability]

| Provider | Instance | 200K Proteins | Approx. Cost |
|---|---|---|---|
| AWS | g5.xlarge (A10G) | ~20 hours | ~$25 |
| AWS | p4d.24xlarge (8×A100) | ~3 hours | ~$100 |
| GCP | a2-highgpu-1g (A100) | ~10 hours | ~$40 |
| CPU-only | c5.4xlarge | ~3 days | ~$35 |

### 11.5 Scalability Limits

| Scale | Feasibility | Bottleneck |
|-------|-------------|------------|
| 10K proteins | Easy, any hardware | None |
| 200K proteins (target) | Feasible on workstation/HPC | Structure resolution (Tier 3) |
| 1M proteins | Requires HPC or cloud | ESM-2 GPU time; cache ~30 GB |
| 10M proteins (UHGP-95) | Multi-node or cloud-burst | Distributed structure resolution; cache ~300 GB |
| 170M proteins (UHGP-100) | Infeasible single-node | Dedicated compute cluster; pre-compute as separate job |

---

## 12. Implementation Phases

### Phase 1: Core Pipeline (Weeks 1-4)

| Week | Deliverable | Details |
|------|------------|---------|
| 1 | Project scaffolding | pyproject.toml, CLI skeleton with Click, CI setup, basic FASTA parser |
| 1-2 | ONNX model conversion | Decompose custom layers into standard ops; export MF/BP/CC/EC to ONNX; validate < 1e-5 |
| 2-3 | Batch inference engine | Length bucketing, dynamic batch sizing, ONNX Runtime CPU+GPU backends |
| 2-3 | Output formatters | TSV (EggNOG-compatible), JSON, basic GAF 2.1 |
| 3-4 | Tier 1 structure resolution | MMseqs2 wrapper, contact map extraction from AFDB structures, SQLite cache |
| 4 | Tier 3b CNN fallback | Sequence-only mode for proteins without structure |

**Milestone**: `deepfri-scale annotate -i test.fasta -o out/` works end-to-end on CPU with Tier 1 + Tier 3b.

### Phase 2: Full Structure Resolution (Weeks 5-7)

| Week | Deliverable | Details |
|------|------------|---------|
| 5 | Tier 2 Foldseek integration | Foldseek wrapper, contact map transfer with alignment, FoldComp storage |
| 5-6 | Tier 3 ESM-2 contacts | ESM-2 attention extraction, APC correction, threshold calibration |
| 6 | Tiered resolver orchestrator | Decision logic, quality filtering, automatic fallback |
| 7 | Parallel processing | Back-pressure pipeline, multiprocessing workers, checkpoint/resume |
| 7 | **AlphaFold DB coverage measurement** | Measure actual Tier 1 hit rate on UHGP — critical for architecture validation |

**Milestone**: All 4 tiers functional; 200K protein benchmark initiated.

### Phase 3: Interpretability & Usability (Weeks 7-9)

| Week | Deliverable | Details |
|------|------------|---------|
| 7-8 | Confidence calibration | Isotonic regression on validation set; per-tier confidence modifiers |
| 8 | GradCAM enhancement | Batch saliency computation; domain cross-referencing |
| 8-9 | Biological context reports | Residue-level explanations, verification suggestions, HTML summary |
| 9 | Usability features | `doctor` command, `--dry-run`, colored output, actionable errors |
| 9 | EggNOG-mapper merge | `deepfri-scale merge` utility |

**Milestone**: Interpretable reports for example proteins match expert expectations.

### Phase 4: Integration & Packaging (Weeks 9-11)

| Week | Deliverable | Details |
|------|------------|---------|
| 9-10 | Workflow integration | Nextflow/Snakemake templates, GFF3 output |
| 10 | Containerization | Docker (slim + full), Singularity, SLURM job array support |
| 10-11 | Pre-built database bundles | `deepfri-scale setup --preset` with downloadable UHGP index |
| 11 | Python API | Programmatic interface for custom pipelines |

**Milestone**: `pip install deepfri-scale && deepfri-scale annotate -i proteins.faa -o results/` works on first try.

### Phase 5: Validation & Release (Weeks 11-13)

| Week | Deliverable | Details |
|------|------------|---------|
| 11-12 | Full UHGP-200K benchmark | End-to-end run with performance measurements |
| 12 | Validation | Swiss-Prot gold standard, per-tier degradation, EggNOG cross-check |
| 12-13 | Documentation | Tutorials, API docs, troubleshooting guide |
| 13 | Release | PyPI package, BioConda recipe, cross-platform CI validation |

**Milestone**: Published package with validated results and documentation.

### Phase Dependencies

```
Phase 1 (Core) ──→ Phase 2 (Structure) ──→ Phase 4 (Integration) ──→ Phase 5 (Release)
       │                    ↑                         ↑
       └──────→ Phase 3 (Interpretability) ──────────┘
```

Phase 3 can partially overlap Phase 2 (GradCAM uses inference engine from Phase 1). Phase 4 depends on Phases 1+2 for complete pipeline.

---

## 13. Risk Register

| # | Risk | Probability | Impact | Mitigation | Phase |
|---|------|------------|--------|------------|-------|
| R1 | ONNX conversion fails for custom GCN layers | Medium | High | Custom export script decomposing to standard ops; TF 2.13 fallback; pure numpy fallback for CPU | 1 |
| R2 | AlphaFold DB covers <40% of UHGP | Medium | High | Measure in Phase 2 (Week 7); ESM Atlas adds coverage; lean on CNN if needed | 2 |
| R3 | ESM-2 contact maps too noisy for GCN | Low-Medium | Medium | Validate F-max drop < 5%; fall back to CNN if exceeded | 2 |
| R4 | 200K run exceeds memory on target hardware | Medium | High | Dynamic batch sizing; streaming processing; disk-backed intermediates | 2 |
| R5 | MMseqs2/Foldseek binary compatibility | Medium | Medium | Conda packages; Docker as universal fallback | 4 |
| R6 | GAF output rejected by downstream tools | Low | High | Validate in CI against GO consortium validator | 1 |
| R7 | User confusion about confidence across tiers | High | Medium | Clear tier labeling; calibrated scores; doctor command | 3 |
| R8 | 7+ hours on laptop too slow for adoption | Medium | Medium | Fast CNN-only mode (~8 hours); pre-built UHGP index; cloud cost estimates | 4 |
| R9 | Protein language models (ESM-2) make DeepFRI obsolete | Low | High | Track research; the architecture supports swapping models | Post-release |

**Strategic concern** [Source: critical-review]: If CNN fallback handles >20% of proteins, a fine-tuned ESM-2 model may outperform DeepFRI entirely, making the contact map pipeline unnecessary. This is a strategic question beyond v1 but should be tracked as a research direction.

---

## 14. Success Criteria

1. **Functional**: Annotate 200K UHGP proteins with GO terms across MF, BP, CC, and EC ontologies
2. **Accuracy**: Per-tier F-max within stated tolerances of original DeepFRI (Tier 1 ≈ original, Tier 2 within 5%, Tier 3 within 10%, Tier 3b within 15%)
3. **Speed**: Complete 200K proteins in <8 hours on GPU workstation, <72 hours on laptop
4. **Usability**: `pip install deepfri-scale && deepfri-scale annotate -i proteins.faa -o results/` works on first try; biologist produces results within 15 minutes of installation
5. **Interpretability**: Every high-confidence prediction includes calibrated confidence, structure provenance, and (on request) residue-level explanation with biological context
6. **Integration**: Output consumable by EggNOG-mapper, GO tools (valid GAF 2.1), genome browsers (GFF3), and standard bioinformatics analysis scripts
7. **Robustness**: Pipeline resumes cleanly after interruption; handles malformed input gracefully; never crashes without an actionable error message

---

## Appendix A: Unique Insights by Source Plan

### Included

- **[Source: compatibility]** FoldComp storage format (13 bytes/residue) for structure databases — significant storage savings
- **[Source: compatibility]** ESM-2-8M bundled for CPU fallback (~30 MB vs 2.5 GB for 650M model)
- **[Source: compatibility]** GO term obsolescence handling via `deepfri-scale db update-go`
- **[Source: compatibility]** HUMAnN integration via GO-to-MetaCyc mapping utility
- **[Source: compatibility]** UHGP protein ID preservation requirement as explicit contract
- **[Source: critical-review]** Pure numpy/scipy fallback for GCN forward pass — lightweight CPU option
- **[Source: critical-review]** Fixed-batch ONNX models per length bin for maximum runtime performance
- **[Source: critical-review]** Circular validation warning for EggNOG comparison
- **[Source: critical-review]** Strategic concern about protein language models making contact map pipeline obsolete
- **[Source: critical-review]** YAGNI principle for plugin API — keep internal, don't expose public API in v1
- **[Source: critical-review]** Merge utility scope limitation — simple join, not algorithmic conflict resolution
- **[Source: performance]** ESM Metagenomic Atlas (617M structures) as additional Tier 1 source
- **[Source: performance]** Back-pressure pipeline architecture preventing memory exhaustion
- **[Source: performance]** Isotonic regression for confidence calibration
- **[Source: performance]** Nightly CI performance benchmarks with regression alerting
- **[Source: usability]** `deepfri-scale doctor` pre-flight diagnostic command
- **[Source: usability]** `--dry-run` mode showing estimated time and disk before execution
- **[Source: usability]** `--nice` flag for background-friendly CPU priority
- **[Source: usability]** Catalytic Site Atlas cross-referencing for enzyme predictions
- **[Source: usability]** 15-minute first-use target with real user testing
- **[Source: usability]** Cloud cost estimates for different providers
- **[Source: usability]** SLURM job array support with `--array-index`/`--array-total`
- **[Source: usability]** Python API for programmatic access

### Excluded

- **Usability's ESMFold as Tier 3**: ESMFold requires full structure prediction (~1-3s/protein on GPU, 15 GB model). ESM-2 attention-derived contacts are cheaper (~0.3s/protein, 2.5 GB model) and sufficient for DeepFRI's GCN. ESMFold could be added as optional enhancement post-v1.
- **Compatibility's two-stage merge and typed resolution**: These concepts from the claude-plan-composer project context are not relevant to the DeepFRI bioinformatics domain.
- **Performance's multi-task shared-backbone model**: Requires retraining, out of scope for v1 wrapper.
- **Usability's AlphaFold2 MSA integration**: Too expensive for the target scale; ESM-2 contacts provide a better cost/quality tradeoff.
