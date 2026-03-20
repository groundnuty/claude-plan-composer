# Merged Plan: Scaling DeepFRI for Metagenomics-Scale Protein Function Prediction

## Executive Summary

This plan scales DeepFRI — a GCN-based protein function predictor — from single-protein analysis to 200K+ proteins from the UHGP catalog. The core challenges are: (1) the GCN model requires per-protein 3D contact maps unavailable for most metagenomic proteins, (2) inference is sequential and unoptimized, (3) the tool lacks modern packaging and workflow integration, and (4) predictions are opaque to biologists.

The plan defines a four-tier prediction architecture that gracefully degrades from structure-aware GCN to sequence-only CNN prediction, optimizes inference through ONNX conversion and batched processing, wraps everything in a `pip install`-able CLI designed for biologists, and provides biologically grounded interpretability through enhanced GradCAM with domain/motif annotation.

**Key architectural decisions:**
- Four prediction tiers: experimental/AlphaFold structure → homology-transferred contact maps → ESM-2 estimated contacts (optional) → sequence-only CNN
- ONNX Runtime replaces TensorFlow for inference (50MB vs 1.5GB install, 2-4x CPU speedup)
- Sparse CSR contact maps in HDF5 (24x compression vs dense NPZ)
- Progressive CLI with sensible defaults — biologists can run `deepfri predict -i proteins.fasta -o results/` with zero configuration
- Phase 0 validation: bounded comparison against ESM-based zero-shot prediction to confirm DeepFRI's value proposition

---

## 1. Phase 0: Validation of Approach (Weeks 0-1)

**Rationale:** Before investing 12+ weeks in scaling DeepFRI, validate that the approach provides value over simpler alternatives. [Source: critical-review, §11 "The Hardest Question"]

### 1.1 ESM Baseline Comparison

Compare DeepFRI predictions against ESM-2 embeddings + linear probe on a shared benchmark:

| Method | Input | Benchmark |
|--------|-------|-----------|
| DeepFRI GCN (Tier 1) | Structure + sequence | 1,000 Swiss-Prot proteins with experimental GO annotations |
| DeepFRI CNN (Tier 3) | Sequence only | Same 1,000 proteins |
| ESM-2 + linear probe | Sequence only | Same 1,000 proteins |

**Decision criteria:**
- If DeepFRI GCN outperforms ESM-2 by >5% F-max on MF: proceed with full plan (structural tiers provide genuine value)
- If DeepFRI CNN matches ESM-2 within 5%: simplify architecture to focus on CNN path, reduce engineering investment in structure integration
- If ESM-2 dominates both DeepFRI modes: reconsider scope — focus on DeepFRI's GradCAM interpretability as the unique value proposition

**Bounded scope:** This is a 1-2 week spike, not a research project. Use existing pre-trained models. Do not block Phase 1 — run in parallel.

### 1.2 ONNX Conversion Spike

Test if DeepFRI's custom TensorFlow layers convert to ONNX cleanly: [Source: performance, §3.2B; critical-review, §3.4]

1. Export TF model with `tf.function` tracing to capture computation graph
2. Convert via `tf2onnx` — the custom layers (`MultiGraphConv`, `GAT`, `FuncPredictor`, `SumPooling`) use TF-specific ops like `tf.linalg.diag` and `tf.keras.backend.batch_dot` that may lack ONNX equivalents
3. Verify numerical equivalence (max absolute error < 1e-5) on 100 test proteins

**If ONNX conversion fails:** Fall back to TF SavedModel with `tf.function` tracing for optimized inference. Maintain TF as the runtime but isolate it in a container. This is the highest technical risk in the plan.

---

## 2. Architecture Overview

### 2.1 Four-Tier Prediction Pipeline

The central architectural decision is a four-tier prediction strategy that handles proteins with and without structures. The existing codebase already supports both GCN (`DeepFRI.py` taking `[input_cmap, input_seq]`) and CNN (`DeepCNN.py` taking only `input_seq`) modes. [Source: compatibility, §2.1; performance, §2.1]

```
Input FASTA (200K proteins)
       |
       v
+------------------+
|  MMseqs2 search  |---> Structure DB (AFDB + ESM Atlas + PDB)
|  (~10-30 min)    |
+--------+---------+
         |
         v
+-------------------------------------------+
|  Tier Router                              |
|  +- Has PDB/AFDB structure?    -> Tier 1  |
|  +- Homolog >30% identity?     -> Tier 2  |
|  +- ESM-2 available + enabled? -> Tier 3  |
|  +- Otherwise                  -> Tier 4  |
+-------------------------------------------+
     |        |        |        |
     v        v        v        v
   Tier 1   Tier 2   Tier 3   Tier 4
   (GCN)    (GCN)    (GCN)    (CNN)
     |        |        |        |
     +--------+--------+--------+
              |
              v
+----------------------------+
|  Batch Inference Engine    |
|  (ONNX Runtime / TF)      |
+----------------------------+
              |
              v
+----------------------------+
|  Output: GO annotations    |
|  + confidence + tier tag   |
|  + optional GradCAM        |
+----------------------------+
```

| Tier | Input | Model | Expected UHGP Coverage | Quality | Rationale |
|------|-------|-------|----------------------|---------|-----------|
| **T1: Structure-available** | PDB/AlphaFold/ESM Atlas contact map + sequence | GCN (MultiGraphConv) | ~40-60% | Highest | Direct structural context from pre-computed databases |
| **T2: Template-derived** | Homology-transferred contact map + sequence | GCN with transferred cmap | ~20-30% | High | Structural signal from homologs; biologically justified above 30% identity |
| **T3: ESM-2 estimated** | ESM-2 attention-derived contact map + sequence | GCN with estimated cmap | Remaining (optional) | Medium-High | Requires validation; gated behind `--use-structures` flag |
| **T4: Sequence-only** | FASTA sequence | CNN (DeepCNN) / GCN with identity cmap (NoGraphConv) | 100% fallback | Moderate | No structural data needed; universal baseline |

**Design rationale for four tiers:**

- **Tier 1 and 2** are well-established: structure databases cover a large fraction of metagenomic proteins (AFDB >200M structures, ESM Atlas 617M), and contact map transfer above 30% identity is biologically justified. [Source: compatibility, §3.1-3.2]
- **Tier 3 (ESM-2 contact estimation)** is the most novel and risky tier. ESM-2 attention maps can predict contact maps with >80% L/5 precision, but noisy predicted contacts may degrade GCN below CNN baseline because `MultiGraphConv`'s degree-based normalization is sensitive to incorrect adjacency entries. [Source: critical-review, §1.3] This tier is therefore **optional** — gated behind `--use-structures` and the `[structures]` install extra.
- **Tier 4** is the universal fallback using the existing `predict_from_fasta()` path.

**Critical caveat** [Source: critical-review, §2.3]: For proteins with close homologs (>40% identity), homology-based annotation tools (EggNOG-mapper, InterProScan) will likely outperform DeepFRI. DeepFRI's unique value is for the "twilight zone" (20-30% identity) and novel proteins. The plan should be transparent about this: **DeepFRI at metagenomics scale primarily adds value through (a) CNN predictions for truly novel proteins, (b) GCN predictions where pre-computed structures exist, and (c) GradCAM interpretability that competing tools lack.**

### 2.2 Tier 1: Pre-computed Structure Database Lookup

**AlphaFold Protein Structure Database (AFDB):** >200M predicted structures. For UHGP proteins, many have direct UniProt accession mappings. [Source: compatibility, §3.1]

**ESM Metagenomic Atlas:** 617M metagenomic structure predictions — the most relevant source for gut microbiome proteins specifically.

**Strategy:**
- Download AFDB and ESM Atlas index files (accession -> structure file mappings) once during `deepfri setup --with-structures`
- For each input protein, attempt direct accession lookup
- Extract C-alpha distance matrix and threshold at 10A (matching `cmap_thresh=10.0` in `Predictor.py`)
- Store extracted contact maps as compressed sparse CSR in HDF5

**Storage estimate:** A contact map for a 300-residue protein: dense = 720 KB, sparse CSR = ~15 KB, HDF5 compressed = ~12 KB. For 200K proteins: ~2.5 GB compressed. [Source: performance, §4.1]

### 2.3 Tier 2: Homology-Based Contact Map Transfer

For proteins without direct structure database hits: [Source: compatibility, §3.2; performance, §2.2]

1. **Build a structural reference database:** All proteins from AFDB/ESM Atlas/PDB with extracted contact maps, indexed by sequence using MMseqs2
2. **Search:** Run MMseqs2 `easy-search` (sensitivity `-s 7.5`, `--min-seq-id 0.3 -c 0.7`) — completes in ~10-30 minutes for 200K queries on 16 cores
3. **Transfer logic:**
   - Sequence identity >= 30% and alignment coverage >= 70% -> transfer contact map from hit
   - Apply alignment-based residue mapping to transform contact map to query coordinates
   - Gaps receive no contacts (zero rows/columns in adjacency matrix)
   - Flag transferred contact maps with confidence indicator based on sequence identity

**Why MMseqs2 over BLAST:** MMseqs2 is 100-1000x faster, critical for 200K queries. It is already standard in metagenomic pipelines (used by EggNOG-mapper). [Source: compatibility, §3.2]

**Identity threshold justification:** Below ~30% sequence identity, contact maps diverge significantly even when folds are conserved. The 10A cutoff in `_load_cmap()` is generous, but at low identity the binary map becomes unreliable. [Source: critical-review, §2.3]

### 2.4 Tier 3: ESM-2 Contact Map Estimation (Optional)

For proteins with no structure match and no suitable homolog, estimate contact maps from ESM-2 attention weights: [Source: usability, §1.3]

```python
class ContactMapEstimator:
    """Derives contact maps from ESM-2 attention patterns."""
    def __init__(self, model_name="esm2_t33_650M_UR50D"):
        self.model, self.alphabet = esm.pretrained.load(model_name)

    def predict_contact_map(self, sequence: str) -> np.ndarray:
        # 1. Compute ESM-2 attention weights
        # 2. Average over heads and layers (APC correction)
        # 3. Apply threshold -> binary adjacency matrix
        # 4. Add self-loops (identity diagonal)
```

**Gating:** This tier requires `pip install deepfri-scale[structures]` (adds `fair-esm` and `torch`) and `--use-structures` CLI flag. It is NOT the default path. On laptops, ESM-2 adds ~2.5 GB memory and slows processing significantly.

**Validation requirement:** Before enabling Tier 3 in production, benchmark ESM-2-derived contact maps vs. AlphaFold structures on 1,000 proteins with known GO annotations. Acceptance: micro-AUPR within 5% of structure-based predictions. If predicted contact maps degrade GCN below CNN baseline, disable Tier 3 entirely. [Source: critical-review, §1.3]

### 2.5 Confidence Calibration Across Tiers

Each prediction is tagged with its tier and a calibrated confidence score: [Source: usability, §1.5]

```json
{
  "protein_id": "UHGP_00001",
  "go_term": "GO:0004222",
  "score": 0.87,
  "tier": 2,
  "tier_label": "homology-transferred structure",
  "calibrated_confidence": 0.82,
  "structure_source": "AF-Q9Y6K1-F1"
}
```

Calibration via isotonic regression on a held-out validation set, stratified by tier. This ensures that a score of 0.8 means roughly the same thing regardless of prediction tier. Structure-based predictions are inherently higher confidence — flag this explicitly.

**Confidence tiers for reporting:** [Source: compatibility, §6.2]
- **High** (calibrated score > 0.7 + structural tier T1/T2): Primary annotation
- **Medium** (score 0.3-0.7 OR Tier 3/4): Report with caveat
- **Low** (score < 0.3): Suppress unless `--show-all` flag

---

## 3. Inference Optimization

### 3.1 Current Bottlenecks (from Code Analysis)

Analysis of `Predictor.py` reveals critical performance issues: [Source: performance, §3.1; critical-review, §3.1]

1. **Sequential single-protein processing:** `predict_from_PDB_dir` iterates in a Python for-loop, calling `self.model([A, S], training=False)` one at a time (lines 142-153). GPU utilization is near zero.
2. **No padding/batching strategy:** Contact maps have variable dimensions (LxL), no dynamic batching by length.
3. **In-memory accumulation:** `self.Y_hat = np.zeros((N, n_terms))` for 200K proteins x ~1500 GO terms = ~2.4 GB. All intermediate `self.data[chain]` also stored — would require >100 GB RAM.
4. **O(n^2) Python loop for distance computation:** `load_predicted_PDB` in `utils.py` (lines 22-26) uses nested Python loops for distance matrices.
5. **Contact map padding to 1200x1200:** Every contact map padded to global `pad_len=1200` = 1.44M floats, regardless of actual protein length.
6. **GradCAM for all predictions:** `compute_GradCAM` is O(n_proteins x n_GO_terms) backward passes.

### 3.2 Optimization Strategies

**A. Dynamic batching by sequence length** [Source: performance, §3.2A]

Group proteins into length bins and pad within each bin only to the max length:

| Length bin | Pad size | Memory per cmap (batch=32) | vs. global pad |
|-----------|---------|---------------------------|----------------|
| 0-200 | 200x200 | 5 MB | 3% of 1200^2 |
| 200-400 | 400x400 | 20 MB | 11% |
| 400-600 | 600x600 | 46 MB | 25% |
| 600-800 | 800x800 | 82 MB | 44% |
| 800+ | dynamic | varies | varies |

For GCN mode, batch size must be inversely proportional to protein length squared (contact map memory). For CNN mode, batch sizes can be much larger (hundreds).

**B. ONNX Runtime conversion** [Source: performance, §3.2B; usability, §3.3]

Convert TF models to ONNX for inference:
- TF model -> `tf2onnx` -> ONNX graph -> ONNX Runtime
- Benefits: 2-4x CPU speedup, INT8 quantization support (~2x additional speedup with <1% accuracy loss), cross-platform without TF dependency
- GPU path: ONNX Runtime with CUDA EP matches or exceeds TF-GPU
- Eliminates the heavy `tensorflow-gpu==2.3.1` dependency

**If ONNX conversion fails** for custom layers: Fall back to TF SavedModel with `tf.function` tracing. Rewrite custom layer calls with equivalent `tf.linalg` and `tf.matmul` operations if needed. [Source: usability, §3.3]

**C. Vectorized contact map computation** [Source: performance, §3.2D]

Replace the O(n^2) Python loop with vectorized NumPy:

```python
# Current: nested Python loop (lines 22-26 of utils.py)
for x in range(len(residues)):
    for y in range(len(residues)):
        distances[x, y] = np.linalg.norm(one-two)

# Proposed: vectorized (50-100x speedup)
coords = np.array([r["CA"].get_coord() for r in residues])
distances = np.sqrt(((coords[:, None] - coords[None, :]) ** 2).sum(-1))
```

**D. Streaming prediction with chunked I/O** [Source: performance, §3.2C; compatibility, §4.3]

Replace in-memory accumulation with streaming chunks (default: 5000 proteins):

```python
for chunk in protein_chunks(fasta, chunk_size=5000):
    batch = prepare_batch(chunk)  # dynamic padding
    predictions = model.predict(batch)
    write_chunk_to_output(predictions)  # append to TSV
    save_checkpoint(chunk_id)  # resume on interruption
    del batch, predictions  # free memory
```

Peak memory: ~200 MB (one chunk) vs. >100 GB (all data). Checkpoint file tracks completed chunks; on restart, completed chunks are skipped.

**E. Contact map sparsification** [Source: compatibility, §4.2; performance, §4.1]

Contact maps are sparse (~5% non-zero for 10A threshold). Use `tf.SparseTensor` or `scipy.sparse.csr_matrix` for storage, densify only at batch time. Store on disk as compressed HDF5:

| Format | Size per protein (avg 300 res) | 200K proteins | Random access |
|--------|-------------------------------|---------------|---------------|
| Dense NPZ (current) | 720 KB | 144 GB | Yes |
| Sparse CSR in HDF5 | 12 KB (compressed) | 2.4 GB | Yes (chunked) |

**F. Sequence deduplication** [Source: performance, §9.4]

For metagenomic datasets, many proteins may be identical or near-identical. Deduplicate at 100% identity before inference, predict once per unique sequence, then map results back. For UHGP (which is already clustered), this may save less, but for raw metagenomics input it can be significant.

**G. Multi-GPU data parallelism** [Source: critical-review, §9.5; performance, §3.5]

For HPC: split input FASTA into N chunks (one per GPU), run N independent processes. This is embarrassingly parallel and requires no distributed computing framework. Each process loads its own model copy (~50 MB ONNX). Simple data parallelism avoids load balancing complexity.

### 3.3 Performance Targets

| Configuration | Hardware | Throughput Target | Total Time (200K) | Peak Memory |
|--------------|---------|-------------------|-------------------|-------------|
| **Minimal** | Laptop, 4-core CPU, 16 GB RAM, no GPU | 5-10 proteins/sec | 6-12 hours | <4 GB |
| **Standard** | Workstation, 16-core, 64 GB RAM, 1x GPU | 50-100 proteins/sec | 30-60 min | <16 GB |
| **Full HPC** | 32+ cores, 128 GB RAM, 4x GPU | 200-500 proteins/sec | 7-15 min | <32 GB |

[Source: performance, §3.3 — most conservative and realistic estimates across all plans]

**Per-protein time breakdown (minimal config, CPU, ONNX):** [Source: performance, §3.3]

| Step | Time (ms) | Bottleneck |
|------|-----------|------------|
| Sequence encoding (seq2onehot) | 0.5 | Negligible |
| Contact map loading (sparse) | 2 | I/O |
| Batch padding + assembly | 1 | CPU |
| GCN forward pass (ONNX, CPU) | 80-150 | Compute-bound |
| Post-processing (threshold + GO lookup) | 0.5 | Negligible |
| **Total per protein (amortized)** | **~100-150** | |

### 3.4 Bottleneck Analysis and Scalability Ceilings

[Source: performance, §3.4; critical-review, §3.4]

1. **Contact map memory for long proteins:** L=2000 requires 16 MB per protein. Cap `pad_len` at 1500; for longer proteins, reduce batch size dynamically. A sliding window approach (1000 residues with 200 overlap) is possible but loses inter-window contacts — validate before deploying.

2. **MMseqs2 homology search (Tier 2):** Fast (~30 min for 200K queries), but extracting contact maps from 100K+ template PDB files is I/O-bound. Mitigation: pre-compute and cache in HDF5 (one-time cost: ~2 hours, amortized to zero for subsequent runs).

3. **GradCAM computation:** 200K proteins x ~5 GO terms = 1M gradient computations. Mitigation: opt-in only (`--saliency`), batch gradient computations, limit to top-k (default k=3). Expected overhead: +30% when enabled vs. +300% in current implementation. [Source: performance, §6.3]

4. **Model loading time:** TF HDF5 models with custom layers: 5-15 sec per ontology. ONNX models: <1 sec each. [Source: performance, §3.4]

5. **Scalability ceiling:** At ~500K proteins, MMseqs2 remains fast, but contact map cache grows to ~50 GB. Beyond 1M proteins, use Nextflow/Snakemake parallelism across nodes. GCN inference itself is embarrassingly parallel and scales linearly. [Source: performance, §3.4]

---

## 4. Storage Strategy

### 4.1 Contact Map Storage

[Source: performance, §4]

**Recommendation:** HDF5 archive with LZ4 compression. Random access by protein ID via HDF5 group keys. A single HDF5 file per batch of 10K proteins, with an index mapping protein IDs to dataset paths.

Use `scipy.sparse.csr_matrix` for in-memory representation and `h5py` with gzip compression (level 4) for on-disk storage. [Source: usability, §2.1]

### 4.2 Model Storage

| Component | Size | Notes |
|-----------|------|-------|
| GCN models (4 ontologies, ONNX INT8) | ~50 MB | 4x smaller than TF HDF5 |
| GCN models (4 ontologies, TF HDF5 fallback) | ~200 MB | If ONNX conversion fails |
| LSTM language model | ~100 MB | Pre-trained, frozen |
| MMseqs2 structure index | ~5-20 GB | Optional, one-time download |
| **Total (without index)** | **~150-300 MB** | |

### 4.3 Tiered Storage for Different Environments

[Source: usability, §2.3]

| Environment | Strategy |
|-------------|----------|
| Laptop (256 GB SSD) | Store only CSR contact maps (~3 GB). Download structure DB indexes on demand. |
| Workstation (1 TB+) | Cache AlphaFold structures locally. Pre-compute all contact maps. |
| HPC | Shared filesystem with full AFDB mirror. Parallel HDF5 for distributed access. |

### 4.4 Structure Cache Management

[Source: usability, §2.4]

```python
class StructureCache:
    """Manages local cache of protein structures and contact maps."""
    def __init__(self, cache_dir="~/.deepfri/cache", max_size_gb=10):
        self.cache_dir = Path(cache_dir).expanduser()
        self.max_size_gb = max_size_gb
        self.index = self._load_index()  # SQLite-backed index

    def get_contact_map(self, protein_id: str, sequence: str) -> Optional[np.ndarray]:
        """Tier-based retrieval with automatic fallback."""
        # 1. Check local cache (SQLite lookup)
        # 2. Check AFDB/ESM Atlas (if setup completed)
        # 3. Return None (caller falls through to next tier)
```

SQLite index (`~/.deepfri/cache/index.db`) for fast lookups, tracks provenance (which tier produced each contact map). Automatic LRU eviction when cache exceeds `max_size_gb`.

---

## 5. CLI and Packaging Design

### 5.1 Design Principles

Target users are microbiome researchers who use tools like EggNOG-mapper, HUMAnN, and Prokka. They expect: [Source: usability, §4.1]

1. Single command to install
2. Single command to run
3. Sensible defaults that "just work"
4. Familiar output formats (TSV, GFF)

### 5.2 Installation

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

**Key decision:** ONNX Runtime replaces TensorFlow as the default inference backend. This reduces install size from ~1.5 GB (TensorFlow) to ~50 MB (ONNX Runtime) and eliminates CUDA version conflicts. [Source: usability, §4.3; performance, §5.1]

**Dependencies (replacing current pinned versions):**
- Core: `onnxruntime`, `numpy>=1.24`, `scipy`, `h5py`, `click`, `tqdm`, `biopython>=1.80`
- GPU extra: `onnxruntime-gpu` (replaces `onnxruntime`)
- Structures extra: `fair-esm`, `torch` (CPU-only by default), `mmseqs2` (via bioconda or binary)
- Drops: `tensorflow-gpu==2.3.1`, `networkx==2.4`, `scikit-learn==0.23.1`

**Bioconda note:** Prioritize PyPI packaging first. Bioconda recipe can come later once ONNX Runtime path is validated. Don't promise bioconda in v1. [Source: critical-review, §4.4]

### 5.3 CLI Interface with Progressive Disclosure

[Source: usability, §4.4-4.5]

```bash
# Level 1: Bare minimum (biologist)
deepfri predict -i proteins.fasta -o results/

# Level 2: Customization (experienced user)
deepfri predict -i proteins.fasta -o results/ \
    --ontology mf bp cc --batch-size 128

# Level 3: Advanced (bioinformatician)
deepfri predict -i proteins.fasta -o results/ \
    --use-structures \
    --structure-db /path/to/afdb \
    --device cuda:0 \
    --saliency --saliency-top-k 3 \
    --checkpoint-dir /tmp/deepfri_checkpoint
```

**Additional commands:**

```bash
# Setup and model management
deepfri setup                          # Download default models (~300 MB)
deepfri setup --with-structures        # + MMseqs2 index (20 GB)
deepfri setup --list                   # List available models
deepfri setup --update                 # Check for updates

# Interpretability (on-demand, separate from prediction)
deepfri explain -i proteins.fasta -o results/ --top-k 5

# Cache management
deepfri cache info                     # Show cache size
deepfri cache clear                    # Clear structure cache

# Annotation comparison with other tools
deepfri compare-annotations \
    --deepfri results/predictions.tsv \
    --eggnog eggnog_results.annotations \
    -o comparison.tsv

# Resume interrupted run
deepfri predict -i proteins.fasta -o results/ --resume

# Benchmark on test set
deepfri benchmark --input test.fasta --known-annotations test_go.tsv
```

### 5.4 First-Run Experience

[Source: usability, §4.5]

```
$ deepfri predict -i proteins.fasta -o results/
[INFO] First run detected. Downloading default models (~200 MB)...
[INFO] Models saved to ~/.deepfri/models/
[INFO] Tip: Run 'deepfri predict --use-structures' for higher accuracy
[INFO] Processing 200,000 proteins from proteins.fasta
[INFO] Using: CPU (8 cores), batch_size=32, sequence-only mode
[INFO] Estimated time: ~5.5 hours
[####################################] 100% | 200,000/200,000 | ETA: 0:00:00
[INFO] Results written to results/deepfri_predictions.tsv
[INFO] Summary: 156,432 proteins annotated (78.2%), 43,568 below threshold
```

### 5.5 Error Protection and Recovery

[Source: usability, §4.6]

**Input validation:**
- Detect nucleotide sequences (>80% ATCG): "Input appears to be DNA, not protein. Did you mean to translate it first?"
- Detect duplicate sequence IDs and warn before processing
- Validate amino acid alphabet (20 standard + BJOUXZ); non-standard residues masked with warning
- Sequences >10,000 residues: truncated with warning. Sequences <10 residues: skipped.
- Warn if input >500K proteins: suggest `--checkpoint-dir` for resumable processing

**Graceful degradation:**
- If a protein fails at any tier, fall back to next tier (never crash the batch)
- Collect failures in separate log file for post-hoc review
- OOM on GPU: automatically halve batch size and retry. If persistent, fall back to CPU with warning.
- Network failure during structure lookup: cache partial results, continue sequence-only. Report which proteins could benefit from re-run.
- Disk full: detect before writing, preserve checkpoint

**Auto-detection:**
- GPU presence and VRAM → set device and batch size
- Available RAM → cap batch size
- Available disk → warn if insufficient for cache

### 5.6 Configuration File

[Source: usability, §4.7; compatibility, §5.3]

```yaml
# deepfri.yaml (or ~/.deepfri/config.yaml for global defaults)
models_dir: ~/.deepfri/models/
cache_dir: ~/.deepfri/cache/
afdb_index: /data/alphafold/accession_ids.csv
esm_atlas_index: /data/esm_atlas/index.tsv
mmseqs_db: ~/.deepfri/mmseqs_structdb/
default_ontology: [mf, bp, cc]
batch_size: auto
device: auto
max_sequence_length: 1200  # matches pad_len in original code
cmap_threshold: 10.0       # matches cmap_thresh default
confidence_threshold: 0.5
```

CLI arguments override config file values. The config file used for each run is copied to the output directory for reproducibility.

### 5.7 Exit Codes

[Source: usability, §11.2]

| Code | Meaning |
|------|---------|
| 0 | Success |
| 1 | General error |
| 2 | Invalid input (bad FASTA, missing file) |
| 3 | Model loading error (corrupt model, missing files) |
| 4 | Insufficient resources (out of memory, disk full) |
| 10 | Partial success (some proteins failed, results for others) |

Exit code 10 ensures pipeline tools (Nextflow, Snakemake) can distinguish "everything worked" from "mostly worked."

---

## 6. Interpretability

### 6.1 Existing GradCAM Infrastructure

The codebase implements GradCAM in `Predictor.py` (lines 15-46). It computes per-residue importance by: [Source: compatibility, §6.1]
1. Building a gradient model from inputs to `GCNN_concatenate` layer output + final predictions
2. Computing gradients of predicted class score w.r.t. GCN feature maps
3. Producing per-residue heatmaps normalized to [0, 1]

**Current limitations:**
- Only for MF and EC ontologies (`if ont in ['mf', 'ec']` in `predict.py`)
- Requires all data in memory (`self.data[chain]`)
- No biological interpretation layer
- Prohibitively expensive at scale (O(n_proteins x n_GO_terms) backward passes)

### 6.2 Enhanced Interpretability Pipeline

**Level 1: Batched GradCAM (performance-optimized)** [Source: performance, §6.2D; usability, §5.2.3]

Make GradCAM opt-in via `--saliency` flag or separate `deepfri explain` command:
- Compute only for high-confidence predictions (score > 0.5)
- Limit to top-k GO terms per protein (default k=3)
- Batch gradient computations: process 32 proteins simultaneously
- Expected overhead: +30% inference time when enabled (vs. +300% currently)

| Mode | Time per protein (CPU) | Memory overhead |
|------|----------------------|-----------------|
| Prediction only | 100-150 ms | Baseline |
| + GradCAM (top-3) | 150-200 ms | +50 MB per batch |
| + Functional annotation | 160-210 ms | +200 MB (loaded once) |

**Level 2: Functional residue mapping** [Source: compatibility, §6.2a; usability, §5.2.1]

Map high-saliency residues (GradCAM > 0.7) to known functional annotations:
- **Pfam domain boundaries:** Identify which domain drives the prediction
- **UniProt feature annotations:** Active sites, binding sites, metal coordination
- **PROSITE motif scanning:** Canonical sequence motifs [Source: usability, §5.2.1]
- Pre-download Pfam-A HMM profiles and InterPro domain assignments (~2 GB). Use `hmmscan` locally to eliminate network dependency. [Source: critical-review, §5.3]

Output example:
```
UHGP_001 -> GO:0016787 (hydrolase activity), score=0.85
  Key residues: D45 (active site, Pfam:PF00561), H78 (metal binding), E120 (catalytic)
  Confidence: HIGH (3/3 key residues match known hydrolase catalytic triad)
```

**Level 3: GO term hierarchy context** [Source: compatibility, §6.2c]

For each predicted GO term:
- Show parent terms and depth in GO DAG (via `goatools` package)
- Highlight parent/child terms also predicted (consistency check)
- Flag predictions violating GO hierarchy (child predicted without parent)

**Level 4: Prediction provenance and novelty** [Source: critical-review, §5.2]

- For Tier 2 predictions: report template protein and its known annotations ("Predicted as hydrolase because 65% identical to UniProt:Q9Y2K2")
- **Novelty score:** Pre-compute ESM-2 embeddings for the training set, store as FAISS index (~100 MB). For each query, compute cosine distance to nearest training neighbor (~1ms per query). Low novelty = more trustworthy. [Source: critical-review, §5.3]
- Clearly label interpretation mode: "sequence motif importance" for CNN vs. "structural residue importance" for GCN [Source: critical-review, §5.3]

**Level 5: Structured interpretability report** [Source: critical-review, §5.2; usability, §5.2.2]

```
Protein: UHGP_000123 (478 residues)
Prediction mode: GCN (AlphaFold structure, pLDDT=87.3)

  GO:0004803 - transposase activity       Score: 0.92 ***
    Key residues: D156 (0.95), E234 (0.88), K312 (0.82)
    Domain overlap: Pfam DDE_Tnp_1 (residues 134-340)
    Training set nearest neighbor: 3HOS_A (34% identity, same GO term)
    Confidence: HIGH (score >> threshold, structural support)

  GO:0003677 - DNA binding                Score: 0.71 **
    Key residues: R45 (0.78), K67 (0.72), R89 (0.65)
    Domain overlap: Pfam HTH_Tnp_Tc3_2 (residues 23-98)
    Confidence: MEDIUM (score above threshold, consistent with transposase)
```

### 6.3 Output Formats for Saliency

[Source: compatibility, §6.2e; usability, §5.2.4]

**TSV summary** (one row per protein-GO pair):
```
protein_id  go_term     go_name                      score  tier  salient_residues  top_domain  domain_overlap
UHGP_00001  GO:0004222  metalloendopeptidase activity 0.91   2     142-198,385-395   PF01433     0.73
```

**JSON** (machine-readable with full saliency data):
```json
{
  "protein_id": "UHGP_00001",
  "predictions": [{
    "go_term": "GO:0004222",
    "go_name": "metalloendopeptidase activity",
    "score": 0.91,
    "confidence": "high",
    "tier": "T2",
    "key_residues": [142, 143, 144, 388, 389, 392],
    "key_residue_annotations": ["Pfam: Peptidase_M1 (PF01433)", "PROSITE: PS00142 HEXXH motif"],
    "novelty_score": 0.34,
    "concordant_with": ["InterProScan: IPR001930"]
  }]
}
```

**Interactive HTML report** (Phase 4, nice-to-have): [Source: usability, §5.2.4]
- Sequence viewer with saliency heatmap overlay
- Domain architecture diagram
- 3D structure viewer (NGL Viewer) with saliency-colored residues
- GO term hierarchy visualization

---

## 7. Workflow Integration

### 7.1 Standard Output Formats

[Source: compatibility, §7.1]

| Format | Use Case | Specification |
|--------|---------|---------------|
| TSV | Primary results, Excel/pandas import | `protein_id\tGO_term\tscore\tGO_name\tontology\ttier\tconfidence` |
| GFF3 | Genome browser integration (when coordinates available) | GO annotations as feature annotations |
| JSON | Programmatic access, web services | Structured output with optional saliency |
| GAF 2.2 | GO Consortium standard | For submission to GO databases and enrichment tools |

**Note on GFF3:** GFF3 for protein function prediction is non-standard — protein annotations don't naturally have genomic coordinates. Make GFF3 optional. If users provide a Prodigal gene-calling mapping file, generate proper GFF3 with genomic coordinates. Default to TSV. [Source: critical-review, §6.4]

### 7.2 Snakemake Rule

[Source: performance, §7.1]

```python
rule deepfri_predict:
    input: "results/proteins/{sample}.fasta"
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
            -i {input} \
            -o results/deepfri/{wildcards.sample} \
            --ontology {params.ontology} \
            --threads {threads} \
            --batch-size {params.batch_size}
        """
```

### 7.3 Nextflow Module

[Source: usability, §6.2]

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

### 7.4 Docker/Singularity Container

```dockerfile
FROM python:3.10-slim
RUN pip install --no-cache-dir deepfri-scale[all]
RUN deepfri setup  # Pre-download models into image
ENTRYPOINT ["deepfri"]
```

**Slim container** (~200 MB) with ONNX Runtime only for users who don't need GradCAM or ESM-2. Full container (~2 GB) with TF for GradCAM and ESM-2 for structure estimation. [Source: critical-review, §6.4]

Singularity for HPC:
```bash
singularity pull deepfri.sif docker://quay.io/biocontainers/deepfri-scale:1.0.0
singularity exec deepfri.sif deepfri predict -i input.fasta -o output/
```

### 7.5 Annotation Comparison Tool

[Source: critical-review, §6.4 — "don't merge, present side by side"]

The `deepfri compare-annotations` command presents DeepFRI and EggNOG-mapper results side by side without automated conflict resolution:

```bash
deepfri compare-annotations \
    --deepfri results/predictions.tsv \
    --eggnog eggnog_results.annotations \
    -o comparison.tsv
```

Output: unified table per protein with columns from both tools, agreement/disagreement flags, and confidence from each source. Where both predict the same GO term, confidence increases. Where they disagree, both predictions are shown with evidence — the biologist decides.

**Rationale:** Automated merge rules will be wrong in some cases. If EggNOG says "kinase" and DeepFRI says "phosphatase," no algorithm should pick a winner. [Source: critical-review, §6.4]

### 7.6 Python API for Programmatic Use

[Source: performance, §7.3; usability, §6.6]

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
results = predictor.predict_fasta("proteins.fasta", batch_size=64)

# Iterate results
for pred in results:
    print(f"{pred.protein_id}: {pred.top_terms(n=5)}")
```

### 7.7 Integration with Upstream/Downstream Tools

[Source: compatibility, §7.2d]

- **Prodigal -> DeepFRI:** Accept Prodigal protein prediction FASTA output directly
- **DIAMOND/BLAST reuse:** Accept DIAMOND alignment output for Tier 2 structure transfer (avoid redundant MMseqs2 run)
- **HUMAnN integration:** Output format compatible with HUMAnN gene family abundance tables
- **GO enrichment:** GAF 2.2 output directly consumable by topGO, clusterProfiler, GOATOOLS

---

## 8. Interoperability and External Dependencies

### 8.1 External Service Dependencies

[Source: compatibility, §8.1]

| Dependency | Interface | Risk | Mitigation |
|-----------|----------|------|-----------|
| AlphaFold DB | Bulk FTP + REST API | API rate limits; bulk ~23TB | Download only index + on-demand fetch; cache aggressively |
| ESM Atlas | Bulk download | Large (~1TB); format may change | Pin to specific release; validate schema on load |
| UniProt | REST API + bulk FTP | API versioning | `requests` with retry; pin API version |
| MMseqs2 | CLI binary | Version incompatibility | Pin version in conda env; test against specific releases |
| GO OBO file | HTTP download | Ontology updates | Download versioned OBO; cache locally; validate DAG |

### 8.2 Data Format Contracts

[Source: compatibility, §8.2]

**Input contracts:**
- FASTA: Standard NCBI format. Validate: no empty sequences, valid amino acid alphabet, length <= `max_sequence_length` (1200 default; longer truncated with warning)
- PDB/mmCIF: Parseable by BioPython `PDBParser`
- Contact map `.npz`: Must contain `C_alpha` key (validated in `_load_cmap`, line 78-79 of `Predictor.py`) and `seqres` key

**Output contracts:**
- TSV: Header line, tab-separated, UTF-8
- GFF3: Strictly spec-compliant (validated with `gff3validator`)
- GAF 2.2: Per GO Annotation File format spec
- JSON: Schema published in package docs; versioned

**Contracts to define:** [Source: compatibility, §8.2]
- Formal schema for model config JSON (`model_config.json`)
- Versioning for model weights (predictions may differ across versions)
- Contact map threshold (10.0A) as single configuration constant (currently hardcoded in multiple places)
- `seq2onehot` 26-character alphabet formally specified

### 8.3 Co-existence Risks

[Source: compatibility, §8.3]

| Risk | Severity | Mitigation |
|------|---------|-----------|
| TensorFlow version conflicts | High | ONNX Runtime as primary backend; containerize |
| GPU memory contention | Medium | `tf.config.experimental.set_memory_growth(True)`; `--gpu-memory-limit` flag |
| Disk space for structure cache | Medium | Configurable cache size with LRU eviction; `--max-cache-size` flag |
| Python environment pollution | Medium | Recommend conda environment; provide `environment.yml` |

---

## 9. Component Architecture

### 9.1 Package Structure

[Source: usability, §4.2; performance, §8.1; compatibility, §2.2]

```
deepfri-scale/
├── pyproject.toml              # PEP 517/518 packaging
├── src/
│   └── deepfri/
│       ├── __init__.py
│       ├── cli.py              # Click-based CLI entry point
│       ├── config.py           # Hardware detection, model path management
│       ├── predict/
│       │   ├── predictor.py    # Refactored Predictor with tier routing
│       │   ├── batch.py        # Length-bucketing, dynamic padding
│       │   └── models.py       # ONNX/TF model loading abstraction
│       ├── structures/
│       │   ├── lookup.py       # AFDB, ESM Atlas queries
│       │   ├── transfer.py     # Contact map transfer from homologs
│       │   ├── esm2.py         # ESM-2 contact map estimation (optional)
│       │   ├── cmap.py         # Contact map extraction from PDB
│       │   └── cache.py        # SQLite-indexed HDF5 cache
│       ├── interpret/
│       │   ├── gradcam.py      # Batched GradCAM computation
│       │   ├── functional.py   # Pfam/InterPro/UniProt annotation overlay
│       │   ├── novelty.py      # FAISS-based novelty score
│       │   └── report.py       # Structured report generation
│       ├── io/
│       │   ├── fasta.py        # FASTA reading + validation
│       │   └── output.py       # TSV, GFF3, GAF, JSON formatters
│       ├── integrations/
│       │   ├── eggnog.py       # EggNOG comparison
│       │   └── workflows.py    # Nextflow/Snakemake helpers
│       └── validation/
│           ├── benchmark.py    # CAFA benchmark utilities
│           └── sanity.py       # Input validation + DNA detection
├── models/                     # Downloaded on first run
├── tests/
├── configs/
│   └── default.yaml
├── Snakefile
└── Dockerfile
```

### 9.2 Model Backend Abstraction

[Source: compatibility, §9.2]

```python
class ModelBackend(Protocol):
    def load(self, model_path: str) -> None: ...
    def predict_batch(self, inputs: Dict[str, np.ndarray]) -> np.ndarray: ...

class ONNXBackend(ModelBackend): ...    # Primary
class TensorFlowBackend(ModelBackend): ...  # Fallback, needed for GradCAM
class TorchBackend(ModelBackend): ...   # Future
```

### 9.3 Plugin Architecture for Feature Sources

[Source: compatibility, §9.1; usability, §7.1]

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

# Future extensions
class PPIFeatureProvider(FeatureProvider): ...
```

**PPI integration caveat** [Source: critical-review, §7.3]: The current GCN operates on a single protein's residue contact graph (nodes = residues, edges = spatial proximity). A PPI graph has proteins as nodes and interactions as edges — these are fundamentally different graph structures. Do not promise residue-level PPI integration. Instead, design the plugin interface for per-residue features at the same abstraction level (conservation scores, disorder predictions, secondary structure). Protein-level PPI annotation is a separate model, not an extension of DeepFRI.

### 9.4 Language Model Integration Extension Point

[Source: compatibility, §9.3]

The existing code supports an LSTM-based language model (`lm_model_name` in `DeepFRI.py`). Modern protein language models (ESM-2, ProtTrans) produce superior embeddings. The architecture should support ESM-2 embeddings as a drop-in replacement, fed through the existing `LM_embedding` dense layer. This requires retraining the projection layer — a natural Phase 5+ extension.

---

## 10. Testing and Validation

### 10.1 Model Accuracy Validation

[Source: performance, §9.1]

| Test | Dataset | Metric | Acceptance Criteria |
|------|---------|--------|---------------------|
| Tier 1 vs. original DeepFRI | CAFA3 benchmark | F-max, AUPR | Within 1% of published results |
| Tier 2 accuracy | CAFA3, templates used | F-max | >90% of Tier 1 F-max |
| Tier 3 accuracy (ESM-2 contacts) | CAFA3, structures removed | F-max | >90% of Tier 1 (or disable tier) |
| Tier 4 accuracy (CNN) | CAFA3, sequence-only | F-max | Match published CNN baseline |
| ONNX vs. TF parity | 1000 random proteins | Max abs prediction diff | <1e-5 |
| INT8 quantization | CAFA3 | F-max degradation | <2% relative drop |

**CAFA limitation** [Source: critical-review, §8.5]: CAFA tests well-characterized proteins from model organisms, not metagenomic novelty. Supplement with:
- UHGP subset with existing GO annotations in UniProt (measure precision/recall)
- Out-of-distribution test: proteins from recent metagenomic studies (Tara Oceans, HMP) with experimentally validated functions
- Cross-validation with EggNOG as consistency metric (not quality metric — high agreement doesn't mean both are correct) [Source: critical-review, §8.5]

### 10.2 Performance Benchmarks

[Source: performance, §9.2]

| Test | Metric | Target |
|------|--------|--------|
| End-to-end 200K proteins (GPU workstation) | Wall time | <60 minutes |
| End-to-end 200K proteins (laptop CPU) | Wall time | <12 hours |
| Peak memory (200K, laptop) | RSS | <4 GB |
| Peak memory (200K, workstation) | RSS | <16 GB |
| Single protein latency (cold start) | Time to first prediction | <10 seconds |
| Single protein latency (warm) | Per-protein time | <200 ms (CPU), <20 ms (GPU) |
| MMseqs2 search (200K queries) | Wall time | <30 minutes (16 cores) |

**Missing benchmarks to establish:** [Source: performance, §3.4]
- Actual Tier 2 accuracy vs Tier 1 (validate 30% identity threshold on real data)
- ONNX INT8 quantization accuracy loss on GO term prediction
- Memory usage curve as function of protein length distribution (needs UHGP length histogram)
- End-to-end wall time on real UHGP data (not just per-protein estimates)

### 10.3 Integration Tests

[Source: usability, §8.2; performance, §9.3]

- `pip install` in clean virtual environment (Python 3.9-3.12)
- CLI smoke test: `deepfri predict -i test.fasta -ont mf -o out.tsv`
- Output format validation: parseable by downstream tools
- Reproducibility: identical results across runs with same input
- Graceful degradation: correct behavior when MMseqs2 not installed (falls back to Tier 4)
- Invalid input handling: non-standard amino acids, short sequences, DNA input
- Resume test: interrupt mid-run, resume, verify completeness matches uninterrupted run

### 10.4 Stress Testing

[Source: performance, §9.4]

| Scenario | Proteins | Expected behavior |
|----------|----------|-------------------|
| Normal load | 200K UHGP | Completes within targets |
| Peak load | 1M proteins | Linear scaling; ~5x normal time |
| Memory stress | 200K, 8 GB RAM limit | Streaming mode; slower but completes |
| Long proteins | 10K, all >1000 residues | Dynamic batch reduction; 2-3x slower |
| Degenerate input | 200K identical sequences | Deduplication catches this; <1 min |

### 10.5 Unit Tests

[Source: compatibility, §10.1; usability, §8.1]

| Component | Test Strategy |
|-----------|--------------|
| `cmap.py` | Golden test: known PDB -> known contact map; edge cases (missing atoms, multiple chains) |
| `lookup.py` | Mock AFDB/MMseqs2 responses; test tier routing logic |
| `batch.py` | Compare batched vs. single-protein predictions (must match within float32 tolerance) |
| `output.py` | Validate output against format specs (GFF3 validator, GAF parser) |
| `gradcam.py` | Output shape and range [0, 1]; known protein functional residues |
| `esm2.py` | Contact map shape, symmetry, self-loops [Source: usability, §8.1] |
| `checkpoint` | Interrupt + resume produces same output as uninterrupted [Source: usability, §8.1] |

### 10.6 Regression Testing

[Source: usability, §8.5]

Each release includes a "golden set" of 100 proteins with expected predictions. Any change causing >1% prediction difference triggers review. Automated in CI.

---

## 11. Operability

### 11.1 Logging and Diagnostics

[Source: usability, §11.1]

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
[2026-03-20 10:05:00] INFO  | Progress: 2,500/200,000 (1.2%) | 8.3 prot/s | ETA: 6h 37m
```

Detailed log always written to `output/deepfri.log`.

### 11.2 Monitoring for Long Runs

[Source: usability, §11.3]

JSON status file (`output/status.json`) for external monitoring:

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

---

## 12. Resource Requirements Summary

### 12.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|-------------|
| OS | macOS 12+, Ubuntu 20.04+, Windows 10+ (WSL2) |
| CPU | 4+ cores (any modern x86_64 or ARM64, M1/M2 supported) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 2 GB for models + ~3 GB for contact map cache |
| GPU | Not required (ONNX Runtime CPU backend) |
| Python | 3.9-3.12 |
| Time for 200K proteins | 6-12 hours (CNN-only) |

### 12.2 Standard Configuration (Bioinformatician's Workstation)

| Resource | Requirement |
|----------|-------------|
| CPU | 16+ cores |
| RAM | 64 GB |
| Disk | 25 GB (models + structure index + cached cmaps) |
| GPU | 1x NVIDIA GPU with 8+ GB VRAM |
| Time for 200K proteins | 30-60 minutes |

### 12.3 Full Configuration (HPC Node)

| Resource | Requirement |
|----------|-------------|
| CPU | 32+ cores |
| RAM | 128 GB |
| Disk | 50 GB (local scratch) |
| GPU | 4x NVIDIA A100/V100 |
| Time for 200K proteins | 7-15 minutes |

### 12.4 Network Requirements

- **Initial setup:** ~300 MB download (models). Optional: ~20 GB (structure index)
- **Runtime:** Optional — all structure fetches can be done offline with pre-downloaded data
- **Air-gapped operation:** Fully supported with pre-downloaded models and databases

---

## 13. Implementation Roadmap

### Phase 0: Validation Spikes (Weeks 0-1)
- [ ] ONNX conversion spike: test if DeepFRI custom layers convert cleanly
- [ ] ESM baseline comparison: DeepFRI vs ESM-2 + linear probe on 1K Swiss-Prot proteins
- [ ] Decision gate: proceed with full plan, simplify, or refocus

### Phase 1: Core Infrastructure (Weeks 1-4)
- [ ] Refactor `Predictor.py` to support batched inference with dynamic padding
- [ ] Vectorize contact map computation (replace Python nested loops)
- [ ] Implement streaming chunked prediction with checkpointing
- [ ] Build Click-based CLI skeleton with progressive disclosure
- [ ] Implement FASTA-only (CNN) prediction path end-to-end
- [ ] Input validation and error protection (DNA detection, duplicate IDs)
- [ ] Package with pyproject.toml; basic `pip install` works
- [ ] Model auto-download on first run

**Deliverable:** `deepfri predict -i proteins.fasta -o results/` works end-to-end, CPU-only, sequence-only.

**Validation:** Process 10K UHGP proteins, verify output matches original DeepFRI within tolerance.

### Phase 2: Structure Integration (Weeks 4-7)
- [ ] Implement AFDB/ESM Atlas lookup pipeline
- [ ] Implement MMseqs2-based homology search and contact map transfer
- [ ] Build HDF5 contact map cache with SQLite index
- [ ] Implement tier routing logic with confidence calibration
- [ ] Add `--use-structures` CLI flag
- [ ] GPU inference via ONNX Runtime CUDA provider
- [ ] Pre-compute UHGP structure coverage statistics
- [ ] Validate Tier 2 accuracy on CAFA benchmark (>90% of Tier 1 F-max)
- [ ] Optional: ESM-2 contact map estimation (Tier 3) — if Phase 0 results warrant

**Deliverable:** Full tiered prediction pipeline. GPU inference works.

### Phase 3: Interpretability and Integration (Weeks 7-9)
- [ ] Batched GradCAM computation with top-k limiting
- [ ] Functional residue mapping (Pfam/InterPro/UniProt overlay)
- [ ] GO hierarchy context and consistency checking
- [ ] Novelty score via FAISS index
- [ ] Implement GFF3, GAF 2.2, JSON output formats
- [ ] Create Nextflow module and Snakemake rule
- [ ] Build Docker/Singularity containers (slim + full)
- [ ] Implement `deepfri compare-annotations` for EggNOG integration
- [ ] `deepfri explain` command for on-demand interpretability

**Deliverable:** Full interpretability pipeline. Workflow integration ready.

### Phase 4: Optimization and Polish (Weeks 10-12)
- [ ] INT8 quantization for CPU deployment (validate <2% accuracy loss)
- [ ] Multi-GPU data parallelism
- [ ] FP16 inference for GPU
- [ ] Memory profiling and optimization
- [ ] YAML configuration file support
- [ ] Comprehensive documentation (quickstart, tutorial, API reference)
- [ ] CI/CD with automated benchmarks and golden set regression
- [ ] Interactive HTML report generator (nice-to-have)
- [ ] Process full UHGP-50 (200K proteins) as demonstration
- [ ] User testing with 3 microbiome researchers [Source: usability, §13]

**Deliverable:** Production-ready v1.0 release.

---

## 14. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|-----------|
| ONNX conversion fails for custom GCN layers | Medium | High | Test in Phase 0. Fallback: TF SavedModel with `tf.function`. Longer term: rewrite model in PyTorch |
| TF 2.3 -> 2.15 model weight incompatibility | Medium | High | Test weight loading early. If incompatible, re-export in TF 2.15 format |
| CNN mode nearly as good as GCN for metagenomic proteins | High | High | If true, simplify architecture — structure integration becomes optional. This is actually good for users. |
| Predicted contact maps (Tier 3) degrade GCN below CNN | Medium | Medium | Benchmark rigorously in Phase 2. Clear fallback to CNN. Tier 3 is opt-in only. |
| ESM-based zero-shot prediction outperforms DeepFRI | Medium | High | Phase 0 evaluation. If true, refocus on interpretability (GradCAM) as unique value |
| GradCAM at scale too slow | High | Medium | Opt-in only; batch gradients; limit to top-k. Separate `deepfri explain` command. |
| TensorFlow installation fails on user platforms | High | High | ONNX Runtime as primary backend eliminates this for prediction. TF only needed for GradCAM. |
| AFDB coverage of gut microbiome <40% | Medium | Medium | ESM Atlas (617M metagenomic proteins) as supplement. Combined coverage likely >50%. |
| Contact map padding exhausts GPU memory for large batches | High | Medium | Dynamic batch sizing based on max length. Fall back to smaller batches automatically. |
| MMseqs2 not available on target system | High | Low | Optional dependency. Tier 4 always works. Provide conda recipe. |
| Novel metagenomic proteins too far from training distribution | High | High | Fundamental limitation. Novelty score communicates uncertainty. CNN provides robust baseline. |

---

## 15. Success Criteria

1. **Functional:** Process 200K UHGP-50 proteins end-to-end, producing GO annotations for all four ontologies
2. **Performance:** Meet throughput targets (section 3.3) on both laptop and HPC
3. **Accuracy:** Tier-stratified F-max meets acceptance criteria (section 10.1) on Swiss-Prot/CAFA benchmark
4. **Usability:** A microbiome researcher with no prior DeepFRI experience can install and run on their laptop in under 15 minutes (including model download) [Source: usability, §13]
5. **Interpretability:** For every prediction above confidence threshold, the system provides at least one supporting biological evidence (domain, motif, or conserved site) [Source: usability, §13]
6. **Integration:** Nextflow and Snakemake modules work out-of-the-box
7. **Reliability:** Graceful handling of edge cases with zero crashes on full UHGP-50

---

## Appendix A: Comparison Table — Winner Per Dimension

| Dimension | Weight | Winner | Justification |
|-----------|--------|--------|---------------|
| Architecture and Scalability | 3 | **performance** | Most detailed bottleneck analysis, concrete per-step timing, sparse storage with compression ratios, stress testing scenarios. Supplemented by compatibility's interoperability analysis and critical-review's honest tier assessment. |
| Usability and Biologist Experience | 3 | **usability** | Progressive CLI disclosure, first-run experience, error protection (DNA detection, OOM recovery), exit codes, JSON status file, YAML config, user testing criterion. No other plan came close. |
| ML Pipeline Optimization | 2 | **performance + critical-review** | Performance: vectorized contact computation (50-100x), HDF5 storage, INT8 quantization, deduplication. Critical-review: honest assessment of ONNX risk, CNN vs GCN comparison framework. |
| Integration and Extensibility | - | **compatibility** | Detailed interoperability analysis (§8), data format contracts, service dependency mapping, GAF 2.2, Protocol-based plugin architecture, LM integration extension. |
| Testing and Validation | - | **performance + usability** | Performance: stress testing, ONNX parity tests, scalability ceiling analysis. Usability: golden set regression, automated throughput benchmarks in CI, acceptance criteria per tier. |

## Appendix B: Disagreement Classification

| Disagreement | Classification | Resolution |
|-------------|---------------|-----------|
| Number of prediction tiers (3 vs 4) | COMPLEMENTARY | 4 tiers with Tier 3 (ESM-2) as optional extra |
| Phase 0 ESM comparison | GENUINE TRADE-OFF | Include as bounded 1-2 week spike, does not block Phase 1 |
| EggNOG merge vs compare | ARBITRARY DIVERGENCE | "Compare" (side-by-side) is more honest; renamed to `compare-annotations` |
| ONNX as primary vs fallback | COMPLEMENTARY | ONNX as primary with TF SavedModel fallback |
| Performance targets (aggressive vs conservative) | ARBITRARY DIVERGENCE | Use performance plan's conservative targets (more realistic) |
| Interactive HTML reports | GENUINE TRADE-OFF | Include as Phase 4 nice-to-have, not core deliverable |
| PPI integration architecture | COMPLEMENTARY | Adopt critical-review's honest assessment; plugin for per-residue features only |
| Contact map threshold | ARBITRARY DIVERGENCE | Single configuration constant, default 10.0A (matching codebase) |
| Novelty score | COMPLEMENTARY | Include from critical-review; FAISS index adds minimal overhead |

## Appendix C: Unique Insights by Source

- **[Source: critical-review]** "The Hardest Question" — ESM-based zero-shot prediction may outperform DeepFRI. Phase 0 evaluation essential.
- **[Source: critical-review]** Novelty score via FAISS index of training set embeddings — genuine signal about prediction reliability at ~1ms per query.
- **[Source: critical-review]** Honest assessment that homology transfer is philosophically at odds with DL premise — DeepFRI's unique value is for twilight zone proteins.
- **[Source: critical-review]** Separate `deepfri explain` command — decouples expensive interpretability from fast prediction.
- **[Source: performance]** Vectorized contact map computation — concrete 50-100x speedup for a critical bottleneck.
- **[Source: performance]** Deduplication for identical sequences — trivial to implement, significant for raw metagenomics input.
- **[Source: performance]** Stress testing scenarios including degenerate input and 1M protein scale.
- **[Source: performance]** Per-step timing breakdown per protein — essential for identifying actual bottlenecks vs. assumed ones.
- **[Source: usability]** Progressive CLI disclosure (Level 1/2/3) — matched to user expertise level.
- **[Source: usability]** DNA detection, auto-batch sizing, OOM recovery — production-grade error handling.
- **[Source: usability]** Exit code 10 for partial success — critical for pipeline tools.
- **[Source: usability]** JSON status file for monitoring long runs.
- **[Source: usability]** User testing with 3 microbiome researchers as success criterion.
- **[Source: usability]** SQLite-backed cache index with provenance tracking.
- **[Source: usability]** PROSITE motif scanning as additional interpretability evidence.
- **[Source: compatibility]** Detailed interoperability analysis with external service dependency matrix.
- **[Source: compatibility]** GAF 2.2 output format for GO consortium submission.
- **[Source: compatibility]** Data format contracts for input/output — formal specifications for all interfaces.
- **[Source: compatibility]** `seq2onehot` 26-character alphabet needs formal documentation.
- **[Source: compatibility]** Model weight versioning gap — predictions may differ across versions without tracking.
