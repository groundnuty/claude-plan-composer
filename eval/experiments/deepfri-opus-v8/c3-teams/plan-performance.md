# Plan

## Metagenomic-DeepFRI: Performance-Optimized Scalability Plan for 200K+ Protein Function Prediction

### Executive Summary

This plan transforms DeepFRI from a single-protein analysis tool into a metagenomics-scale pipeline capable of annotating 200K+ proteins from the UHGP catalog. The design addresses performance at every layer: MMseqs2 search with shrinking-query batching, FoldComp decompression with prefetch caching, Cython-parallel contact map alignment with proactive error filtering, and ONNX Runtime inference with length-sorted batching and sequential ontology model execution to respect VRAM limits. The architecture supports both a biologist's laptop (CPU-only, ~24–48h for 200K proteins) and HPC nodes with GPUs (~1–3h), with concrete memory management strategies for the quadratic cost of contact maps on large proteins.

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 Homology-Based Contact Map Transfer

The core strategy avoids de novo structure prediction entirely. Instead, for each query protein, we search for a structurally characterized homolog (>50% sequence identity, >90% coverage) and transfer its contact map via alignment. This exploits the biophysical principle that proteins sharing >50% identity adopt conserved folds with reliable residue-residue contact patterns (global F1 >0.9 for contact map reconstruction at this threshold, per Filip's benchmarks).

**Pipeline flow:**
```
Input FASTA (200K proteins)
  -> MMseqs2 search against PDB100 (experimental structures)
  -> MMseqs2 search against AlphaFold SwissProt (shrunk query set)
  -> MMseqs2 search against ESMFold clust30 (further shrunk query set)
  -> Remaining unmatched proteins -> CNN fallback (sequence-only)
```

**Key parameters and their justification:**
- **Sequence identity threshold: 50%** -- The boundary below which contact map transfer quality degrades unpredictably. Median F1 remains above 0.85 at 30%, but variance increases substantially, making 50% the safe default. Exposed as `--identity` for users who accept higher variance for broader structural coverage.
- **Coverage threshold: 90%** -- Prevents transferring contact maps from partial domain matches that would leave most of the query's adjacency matrix empty. A 300-residue query matched to a 100-residue domain at 95% identity would produce a mostly-zero contact map, degrading GCN prediction quality.
- **MMseqs2 sensitivity: 5.7** -- On the 1.0–7.5 scale, 5.7 is the documented balance point. Sensitivity 7.5 approaches BLAST recall but increases search time by 5–10x; lower values miss remote homologs above our identity threshold. Configurable via `--sensitivity`.

### 1.2 Shrinking-Query Optimization: Batching Strategy for 200K+ Proteins

The shrinking-query mechanism is the single largest performance lever for the search phase. After searching each database, successfully aligned sequences are removed from the query FASTA before the next search.

**Concrete implementation:**

1. **Initial batch**: Write all 200K protein sequences to a single MMseqs2 query database using `mmseqs createdb`. This is a one-time O(N) operation producing a binary database (~200MB for 200K proteins of average length 300).

2. **Search PDB100**: Run `mmseqs search` with `--threads <all_cores> -s 5.7 --min-seq-id 0.5 -c 0.9`. Parse results to identify successfully aligned query IDs.

3. **Shrink for AlphaFold**: Extract the set of unaligned query IDs. Critically, PDB hits are NOT removed -- they are retained because ~10% of PDB contact map extractions fail (missing residues, non-standard amino acids, inconsistent chain labeling). These proteins need a predicted-structure fallback. The shrunk set = (all queries) - (PDB hits with successful contact map alignment, verified in the downstream alignment step). This means the shrinking after PDB search can only be done after attempting the actual contact map alignment, not just after the sequence search.

4. **Search AlphaFold SwissProt**: Build the shrunk query database using `mmseqs createsubdb` with the filtered ID list. This avoids re-creating the full database; `createsubdb` performs random-access extraction in O(k) where k is the number of remaining queries.

5. **Search ESMFold clust30**: Shrink again. If PDB captured 30% and AlphaFold captured 50%, only ~20% of queries (40K proteins) are searched against ESMFold. Total search time reduction: 3–5x compared to searching all 200K against every database.

**Overlap of PDB failure fallback with ongoing processing**: To avoid blocking on PDB alignment failures, the pipeline uses a two-phase approach:
- Phase A: Run MMseqs2 search against PDB100 for all 200K queries. Begin contact map alignment for PDB hits immediately.
- Phase B: While PDB alignment is proceeding (multiprocessing pool), collect failed PDB alignment IDs into a "retry" set. These are appended to the AlphaFold search query set. Since MMseqs2 search and contact map alignment use different resources (MMseqs2 is I/O+CPU-bound; alignment is compute-bound Cython), they can overlap on multi-core systems.
- The AlphaFold search query set = (unaligned after PDB) UNION (PDB-aligned but contact-map-failed). This union is computed before the AlphaFold search begins, so the search itself is not delayed -- only the query set construction waits for PDB alignment results.

### 1.3 Tiered Database Quality Hierarchy

Databases are searched in strict quality order reflecting a physical-reality hierarchy:

| Priority | Database | Source | Rationale |
|----------|----------|--------|-----------|
| 1 | PDB100 | Experimental (X-ray, cryo-EM, NMR) | Highest confidence -- validated 3D coordinates with known resolution |
| 2 | AlphaFold SwissProt | Computational (AF2) | High quality (median GDT >90 for high-pLDDT regions); ~550K structures |
| 3 | ESMFold clust30 | Computational (ESM) | Broadest coverage for novel microbial proteins; lower average accuracy |

A protein matched to PDB at 60% identity typically yields a more reliable contact map than one matched to ESMFold at 80% identity, because experimental ground truth compensates for lower sequence similarity. The priority ordering ensures that the best available structural evidence is always used.

**Strategies for novel microbial targets without de novo predictions:**
- The tiered database approach exploits the fact that most microbial proteins have detectable homologs in either PDB (for conserved housekeeping functions), AlphaFold SwissProt (for characterized organisms), or ESMFold clust30 (for broader metagenomic coverage). ESMFold's clustered database specifically targets the long tail of microbial sequence space.
- For the ~10% of UHGP proteins with no hit above 50% identity in any database, the CNN (sequence-only) fallback provides broad but less specific GO term predictions. Each prediction is tagged with evidence source (GCN-PDB, GCN-AF, GCN-ESM, CNN) so users can filter by confidence tier.
- Future extension: Foldseek (structure-aware search) could be added as a fourth search layer for proteins below the 50% identity threshold but with detectable structural similarity. This bypasses sequence identity limitations but requires the query to have at least a predicted structure, creating a chicken-and-egg constraint that limits its utility for the most divergent proteins.

### 1.4 Contact Map Alignment Algorithm

When query and template differ in length, contact maps cannot be directly copied. The algorithm uses PyOpal with the VTML80 scoring matrix for pairwise alignment refinement.

**Why VTML80 over BLOSUM62:** VTML80 is parameterized at ~80 PAM units of evolutionary distance, better suited for the 30–60% identity range that dominates our search results (MMseqs2 finds closest homologs first, but many are in the moderate-identity range). BLOSUM62 is optimized for closer homologs.

**Three-pass contact map transfer (Cython):**
1. Build residue index mapping from template to query using the alignment string (M/I/D notation from PyOpal). Template insertions (query gaps) map to -1 (skip).
2. For query insertions (no template residue), generate synthetic contacts to the nearest `gc=2` sequential neighbors. This heuristic assumes insertions maintain local backbone connectivity -- biologically, insertions typically form loops connecting conserved secondary structure elements. Filip's benchmarks showed gc=2 provides optimal F1 with narrow confidence intervals; gc=3 is marginally better at very low identities but with higher variance.
3. Translate all template contacts to query coordinates, set diagonal to 1, symmetrize.

**Contact threshold:** 6 Angstroms between C-alpha atoms (following original DeepFRI). Implementation compares squared distances (36 A^2) to avoid sqrt computation -- meaningful for proteins with N>1000 residues where NxN distance matrices are computed.

### 1.5 Non-Standard Residue and Error Handling

- **Substitution table**: 193 entries from OpenMM's pdbfixer, mapping modified amino acids (selenomethionine MSE -> MET, etc.) to standard equivalents. Loaded once at startup into a dictionary for O(1) lookup.
- **Selenocysteine (U residue)**: Removed from query set with a logged warning -- cannot be represented in standard alignment alphabets.
- **Known broken FoldComp entries**: A pickled error-ID list for `highquality_clust30` is loaded at startup and used to filter target IDs BEFORE dispatching to alignment workers (see Section 3.5 for details).
- **PDB parsing failures**: Log warning, mark protein for re-search against predicted databases. Roughly 10% of PDB structures have issues (missing residues, non-standard chain labeling, coordinate gaps).

### 1.6 CNN Fallback for Unmatched Proteins

For proteins with no structural homolog above 50% identity in any database (~10% for UHGP, higher for divergent metagenomes), the pipeline falls back to DeepFRI's CNN branch (sequence-only). The CNN captures local sequential patterns but misses long-range spatial relationships captured by the GCN. Predictions are tagged as `CNN` evidence source with lower default confidence.

**Confidence stratification in output:**
- `GCN-PDB`: Structure transferred from experimental structure (highest confidence)
- `GCN-AF`: Structure transferred from AlphaFold prediction
- `GCN-ESM`: Structure transferred from ESMFold prediction
- `CNN`: Sequence-only prediction (lowest confidence for equivalent model scores)

---

## 2. Storage Strategy

### 2.1 FoldComp for Compressed Structure Databases

AlphaFold DB v4 contains >200 million predicted structures. Storing as individual PDB files requires tens of terabytes. FoldComp compresses protein structures into a database format with ~100x compression while supporting random access.

**Storage requirements:**

| Component | Size | Notes |
|-----------|------|-------|
| PDB100 (FoldComp) | ~3 GB | Experimental structures, clustered at 100% identity |
| AlphaFold SwissProt (FoldComp) | ~5 GB | ~550K high-quality predicted structures |
| ESMFold clust30 (FoldComp) | ~15 GB | Broadest coverage, clustered at 30% identity |
| MMseqs2 indices | ~2 GB per database | Prebuilt, cached after first run |
| ONNX models (4 ontologies) | ~8 GB total | MF, BP, CC, EC models |
| **Total** | **~35-40 GB** | Full installation with all three databases |

### 2.2 Database Management

- **One-time build**: FASTA extraction from FoldComp and MMseqs2 index creation are cached. An `--overwrite` flag allows recovery from interrupted builds.
- **ESM header normalization**: ESM databases prepend "ESMFOLD V0 PREDICTION FOR" to FASTA headers; strip with `sed` during extraction. This normalization is abstracted behind a `DatabaseAdapter` interface so format changes don't cascade.
- **Suffix sniffing**: Different databases use different file suffix conventions (some require ".pdb" appended to IDs). A probe function checks the database convention at initialization by attempting to retrieve a known test entry with and without suffix.
- **Automatic download**: PDB100 downloads on first run. Larger databases download on demand when specified via `-d` flags. Resumable downloads with checksum verification.
- **Staleness detection**: Store a metadata hash (database version + creation date) alongside cached MMseqs2 indices. On startup, compare against the FoldComp database metadata; if stale, warn user and offer `--rebuild-index`.

### 2.3 Temporary File Management

- Decompressed PDB structures from FoldComp are written to a per-batch temporary directory, processed, and cleaned up immediately.
- Use Python's `tempfile.TemporaryDirectory` with explicit cleanup in `finally` blocks.
- Concurrent runs use isolated temporary directories (PID-stamped) to prevent race conditions.
- For 200K proteins, decompressed structures accumulate ~50–100 MB per batch (batch of 1000 structures at ~50KB each). Cleanup after each batch keeps disk usage bounded.

---

## 3. Inference Optimization for 200K+ Proteins

### 3.1 TensorFlow to ONNX Conversion

The original DeepFRI uses TensorFlow 1.x, which is unmaintainable (specific CUDA version requirements, Python environment conflicts, large memory footprint). ONNX conversion eliminates all three issues.

**Conversion process:**
1. Load each TensorFlow 1.x SavedModel/checkpoint (4 models: MF, BP, CC, EC).
2. Export to ONNX using `tf2onnx` with opset version >=13 (required for GCN graph convolution operations).
3. Apply ONNX Runtime graph optimizations: operator fusion, memory planning, constant folding.
4. Validate: Compare predictions against TensorFlow originals on a 100-protein test set, requiring <0.01 max absolute difference per output logit.
5. Ship pre-converted ONNX models -- users never interact with TensorFlow.

**Expected speedup:** 2–12x over TensorFlow, depending on model and input size. Smaller proteins see larger speedups because per-inference overhead reduction dominates.

### 3.2 Hardware-Adaptive Execution

**Automatic GPU detection via ONNX Runtime provider system:**
- **Linux x86**: Install `onnxruntime-gpu` via conditional dependency. At runtime, if CUDA libraries are available, ONNX Runtime automatically uses `CUDAExecutionProvider`; otherwise falls back to `CPUExecutionProvider`. No user configuration required.
- **macOS / ARM**: Install `onnxruntime` (CPU-only). Uses optimized CPU kernels (MKL-DNN on Intel, Accelerate on Apple Silicon).
- **Detection code**: `ort.get_available_providers()` returns the list of available execution providers. Select CUDA if present, else CPU.

**VRAM management -- sequential ontology model execution:**
A single DeepFRI ONNX model requires ~2 GB VRAM. Running all four ontology models (MF, BP, CC, EC) simultaneously would require ~8 GB VRAM, exceeding many consumer GPUs. Instead:

1. Load MF model, process ALL protein batches for MF, collect results, explicitly delete the ONNX session (`del session; gc.collect(); torch.cuda.empty_cache()` if applicable).
2. Load BP model, process all batches, delete.
3. Repeat for CC and EC.
4. Peak VRAM: ~2 GB (one model at a time), not 8 GB.

This sequential approach trades a small amount of overhead (4 model load/unload cycles) for dramatically lower VRAM requirements. Model loading takes ~2–5 seconds per model; for 200K proteins, the inference time dominates (~minutes to hours), making the reload cost negligible (<0.1% of total time).

### 3.3 Length-Sorted Batching for Minimizing Padding Waste

ONNX inference requires fixed-dimension tensor inputs within a batch. Proteins of different lengths must be padded to the maximum length in the batch. Naive batching wastes compute on padding.

**Implementation:**

1. **Sort all input proteins by sequence length** before batching. This groups similarly-sized proteins together.
2. **Create batches** from consecutive proteins in the sorted order. A batch of proteins with lengths [295, 298, 300, 302, 305] pads to 305, wasting <4% compute. A naive batch mixing [50, 300, 2000] would pad to 2000, wasting ~85% compute.
3. **Dynamic batch size based on sequence length:**
   ```python
   def compute_batch_size(max_seq_len: int, device: str) -> int:
       if device == "gpu":
           # Target: keep VRAM under 80% of 2GB model budget
           # Contact map: max_seq_len^2 * 4 bytes (float32)
           # Feature matrix: max_seq_len * 1024 * 4 bytes
           max_batch = max(1, 1_500_000_000 // (max_seq_len * max_seq_len * 4 + max_seq_len * 1024 * 4))
           return min(64, max_batch)
       else:
           # CPU: memory bandwidth limited, diminishing returns above 16
           max_batch = max(1, 4_000_000 // (max_seq_len * max_seq_len))
           return min(16, max_batch)
   ```
4. **Concrete batch sizes by length range:**

   | Protein length | GPU batch size | CPU batch size | Contact map memory per protein |
   |---------------|---------------|---------------|-------------------------------|
   | <500 | 64 | 16 | <1 MB |
   | 500–1000 | 32 | 8 | 1–4 MB |
   | 1000–2000 | 8 | 4 | 4–16 MB |
   | >2000 | 1 | 1 | >16 MB |

5. **Proteins >2000 residues**: Process individually (batch_size=1) to avoid OOM. A 3000-residue protein's adjacency matrix is 3000^2 * 4 bytes = 36 MB in float32. With model activations, this can approach 200 MB per protein. Batch size 1 keeps peak memory bounded.

### 3.4 Memory Strategy for Large Protein Contact Maps (>2000 Residues)

The NxN adjacency matrix for a protein of N residues grows quadratically. This is the primary memory bottleneck for large proteins.

**Concrete memory analysis:**

| Protein length (N) | Adjacency matrix (float32) | C-alpha distance matrix (float32) | Total per protein |
|--------------------|---------------------------|-----------------------------------|-------------------|
| 300 | 360 KB | 360 KB | ~720 KB |
| 1000 | 4 MB | 4 MB | ~8 MB |
| 2000 | 16 MB | 16 MB | ~32 MB |
| 3000 | 36 MB | 36 MB | ~72 MB |
| 5000 | 100 MB | 100 MB | ~200 MB |

**Strategy:**

1. **Squared-distance shortcut**: Compare squared Euclidean distances (threshold: 36 A^2) instead of computing sqrt. This eliminates N^2 sqrt operations. For N=2000, this saves ~4 million sqrt calls per protein.

2. **Sparse representation for contact maps**: For most proteins, the contact map is sparse (~5-15% of entries are 1). After computing the dense distance matrix and thresholding, immediately convert to scipy `csr_matrix` or a custom sparse format. The GCN adjacency matrix input can use sparse representation if the ONNX model supports it; otherwise, densify only at inference time for the specific batch.

3. **Chunk-based distance computation for very large proteins**: For proteins >2000 residues, compute the NxN distance matrix in row-chunks of 500 residues to avoid allocating the full NxN float32 matrix simultaneously:
   ```python
   # Pseudocode for chunked contact map computation
   chunk_size = 500
   contacts = lil_matrix((N, N), dtype=np.int8)
   for i in range(0, N, chunk_size):
       i_end = min(i + chunk_size, N)
       coords_i = ca_coords[i:i_end]  # (chunk, 3)
       for j in range(i, N, chunk_size):
           j_end = min(j + chunk_size, N)
           coords_j = ca_coords[j:j_end]  # (chunk, 3)
           dists_sq = cdist(coords_i, coords_j, 'sqeuclidean')
           mask = dists_sq < 36.0
           contacts[i:i_end, j:j_end] = mask
           contacts[j:j_end, i:i_end] = mask.T
   ```
   Peak memory: 500 * 500 * 4 bytes = 1 MB per chunk pair, regardless of protein length.

4. **Garbage collection between large proteins**: Explicitly `del` the distance matrix and call `gc.collect()` between proteins >1000 residues to return memory to the OS promptly.

5. **Length-based routing**: Proteins >5000 residues are rejected with a warning (outside DeepFRI's training range). Proteins 2000-5000 residues get chunk-based computation with batch_size=1.

### 3.5 FoldComp Decompression: Caching and Pre-Fetching at Scale

FoldComp supports random access to individual structures within a compressed database, but each decompression call has overhead (~1–5ms for I/O + decompression). At 200K proteins, sequential decompression would take 200–1000 seconds just for I/O. Concurrent access introduces contention.

**Scaling strategy:**

1. **Batch-based pre-fetching with bounded queue**: Divide proteins into batches of 1000. While the current batch undergoes contact map alignment (CPU-bound, Cython), pre-fetch and decompress the next batch's structures in a background thread pool:
   ```python
   from concurrent.futures import ThreadPoolExecutor
   from queue import Queue

   prefetch_queue = Queue(maxsize=2)  # At most 2 batches prefetched

   def prefetch_batch(batch_ids, db):
       structures = {}
       for entry_id in batch_ids:
           try:
               structures[entry_id] = foldcomp.decompress(db, entry_id)
           except Exception:
               structures[entry_id] = None  # Will trigger fallback
       return structures

   # Producer: prefetch in background
   with ThreadPoolExecutor(max_workers=2) as executor:
       future = executor.submit(prefetch_batch, next_batch_ids, db)
       # Consumer: process current batch while next is being prefetched
       process_current_batch(current_structures)
       next_structures = future.result()
   ```

2. **Thread pool size**: Use 2–4 decompression threads. FoldComp decompression is I/O-bound (reading from disk) + light CPU (decompression). More threads provide diminishing returns due to disk I/O contention, especially on spinning disks. On SSDs, 4 threads saturate the read bandwidth.

3. **LRU cache for repeated access**: If a template structure is the best hit for multiple query proteins (common for highly conserved proteins like ribosomal proteins), cache the decompressed structure in an LRU cache (maxsize=5000, ~250 MB at 50KB per structure). This avoids redundant decompression for popular templates.
   ```python
   from functools import lru_cache

   @lru_cache(maxsize=5000)
   def get_structure(db, entry_id):
       return foldcomp.decompress(db, entry_id)
   ```

4. **Bounded memory**: The prefetch queue (maxsize=2) limits pre-fetched but unprocessed structures to 2 batches * 1000 structures * ~50KB = ~100 MB. Combined with the LRU cache (~250 MB), total decompression memory is bounded at ~350 MB.

5. **Error ID pre-filtering**: Before dispatching any batch to decompression, filter target IDs against the error-ID picklist (`error_ids.pkl`). This prevents wasting decompression threads on entries known to cause segfaults in downstream Cython alignment. The picklist is loaded once at startup into a `frozenset` for O(1) lookup:
   ```python
   import pickle
   with open("error_ids.pkl", "rb") as f:
       ERROR_IDS = frozenset(pickle.load(f))

   batch_ids = [eid for eid in batch_ids if eid not in ERROR_IDS]
   ```

### 3.6 Parallelization Strategy for Cython Contact Map Alignment

Contact map alignment is the second most expensive pipeline stage after MMseqs2 search. The Cython implementation is CPU-bound and operates independently per protein, making it embarrassingly parallel.

**Strategy:**

1. **Process pool with CPU core allocation**: Use `multiprocessing.Pool(processes=num_cores)` where `num_cores = os.cpu_count()` on dedicated machines, or configurable via `--threads` for shared HPC nodes. Each worker receives a protein's coordinates and alignment data, runs the three-pass Cython algorithm, and returns the contact map.

2. **Pre-filtering to avoid wasting worker time**:
   - Filter error-ID entries BEFORE dispatching to the pool (see 3.5).
   - Validate that the template structure was successfully decompressed (not None) before dispatching.
   - Check for non-standard residues and apply substitution table before alignment, not inside the worker (avoids redundant substitution table loading per worker).

3. **Chunk-based dispatch**: Rather than submitting 200K individual tasks to the pool (which creates scheduling overhead), submit chunks of 100–500 proteins using `pool.map(align_batch, chunks, chunksize=100)`. This amortizes the IPC overhead.

4. **Worker isolation for segfault resilience**: The Cython contact map code can segfault on certain malformed inputs despite pre-filtering (the error-ID picklist may be incomplete). Protect against this:
   - Use `multiprocessing` (not `threading`) -- a segfault kills only the worker process, not the main process.
   - Set `maxtasksperchild=500` on the pool to periodically recycle workers, preventing memory leaks in the Cython code from accumulating.
   - Wrap each alignment call in a timeout (30 seconds per protein; >99.9% of alignments complete in <1 second). Workers that exceed the timeout are terminated and the protein is logged as failed, falling back to CNN.

5. **Memory management in workers**: Each worker processes proteins sequentially within its chunk. After each protein, the dense distance matrix is deallocated. Workers maintain no persistent state beyond the substitution table and gc parameter.

6. **Scaling expectations:**

   | Cores | 200K proteins (avg 300 residues) | Wall-clock time |
   |-------|----------------------------------|-----------------|
   | 4 (laptop) | ~50K/core | ~6–10 hours |
   | 16 (workstation) | ~12.5K/core | ~1.5–2.5 hours |
   | 32 (HPC) | ~6.25K/core | ~30–60 minutes |

### 3.7 Overlapping PDB Failure Fallback with Ongoing Processing

The ~10% PDB alignment failure rate is a known performance trap. Naively, the pipeline would: (1) search PDB, (2) attempt all PDB alignments, (3) collect failures, (4) add failures to AlphaFold search set, (5) search AlphaFold. This serialization wastes time because the AlphaFold search cannot start until all PDB alignments complete.

**Overlapped execution strategy:**

```
Timeline:
t0: MMseqs2 search PDB (all 200K)
t1: Begin PDB contact map alignment (parallel workers)
    |-- Simultaneously: collect PDB-unaligned queries
    |-- As PDB alignment failures accumulate in a thread-safe set:
t2: Build AlphaFold query set = (PDB-unaligned) UNION (PDB-align-failed so far)
    MMseqs2 search AlphaFold (runs while remaining PDB alignments finish)
t3: Late PDB failures added to ESMFold query set
    Process AlphaFold alignments
t4: MMseqs2 search ESMFold
    Process ESMFold alignments
t5: CNN fallback for remaining proteins
```

**Implementation detail:**
- Use a `threading.Event` or `multiprocessing.Manager().dict()` to share failure status between the alignment pool and the main thread.
- The main thread monitors the alignment pool's completed fraction. Once >80% of PDB alignments are complete, it builds the AlphaFold query set with known failures and starts the AlphaFold search without waiting for the remaining 20%.
- Late PDB failures (from the final 20%) are appended to the ESMFold query set.
- This overlap saves ~15–30 minutes on a workstation for 200K proteins (the cost of waiting for the long tail of PDB alignments before starting AlphaFold search).

### 3.8 End-to-End Performance Targets

| Configuration | Hardware | 200K proteins | Per-stage breakdown |
|--------------|----------|---------------|---------------------|
| Minimal | Laptop, 4–8 cores, no GPU, 16 GB RAM | ~24–48 hours | Search: 8–12h, Align: 6–10h, Infer: 8–16h |
| Standard | Workstation, 16 cores, 1 GPU (8 GB), 64 GB RAM | ~4–8 hours | Search: 1–2h, Align: 1.5–2.5h, Infer: 0.5–1h |
| Full | HPC node, 32+ cores, 1+ GPU (16+ GB), 128 GB RAM | ~1–3 hours | Search: 0.5–1h, Align: 0.5–1h, Infer: 15–30min |

The dominant cost shifts between configurations:
- **Laptop**: MMseqs2 search and CPU inference dominate.
- **HPC**: Contact map alignment dominates (CPU-bound Cython, parallelizes well but has a floor).

The shrinking-query optimization is the single largest lever: for UHGP, it reduces total search time by 3–5x.

---

## 4. CLI and Packaging Design

### 4.1 Package Structure

```
mdeepfri/
  pyproject.toml              # PEP 621, build via hatchling
  src/
    mdeepfri/
      __init__.py
      cli.py                  # Click-based CLI entry point
      pipeline.py             # Orchestration: search -> align -> predict
      search/
        mmseqs.py             # MMseqs2 wrapper with shrinking-query logic
        database.py           # Database management, download, indexing
      alignment/
        pyopal_align.py       # PyOpal pairwise alignment (VTML80)
        cmap_align.pyx        # Cython contact map transfer (3-pass, gc=2)
        residue_map.py        # Non-standard residue substitution (193 entries)
      structure/
        foldcomp.py           # FoldComp decompression, caching, prefetch
        contact_map.py        # C-alpha distance computation (6A, chunked)
        pdb_parser.py         # PDB/mmCIF parsing via Biotite
      predict/
        onnx_model.py         # ONNX Runtime inference, GPU auto-detect
        batch.py              # Length-sorted batching, dynamic batch size
        gradcam.py            # GradCAM saliency computation
      interpret/
        saliency.py           # Residue-level importance scores
        go_enrichment.py      # GO term context, definitions, IC scores
        report.py             # Human-readable annotation reports
      integration/
        gff.py                # GFF3 output for genome browsers
        eggnog.py             # EggNOG-mapper compatible output
      utils/
        fasta.py              # FASTA I/O with validation
        config.py             # Runtime configuration
        logging.py            # Structured logging with tqdm integration
    data/
      residue_substitutions.json  # 193-entry substitution table
      error_ids.pkl               # Known broken FoldComp entries
  tests/
    unit/
    integration/
    regression/
```

### 4.2 CLI Design (Click Framework)

```bash
# Minimal usage -- biologist-friendly
pip install mdeepfri
mdeepfri predict -i proteins.fasta -o results/

# With explicit database specification
mdeepfri predict -i proteins.fasta -o results/ \
    -d /path/to/PDB100 \
    -d /path/to/AlphaFold_SwissProt \
    -d /path/to/ESMFold_clust30

# Full control -- bioinformatician usage
mdeepfri predict -i proteins.fasta -o results/ \
    --ont mf bp cc ec \
    --identity 0.5 \
    --coverage 0.9 \
    --sensitivity 5.7 \
    --threads 16 \
    --batch-size 64 \
    --device cuda \
    --compute-saliency \
    --generate-report

# Database management
mdeepfri setup-databases --db pdb100 --db alphafold-swissprot
mdeepfri setup-databases --db esmfold-clust30 --overwrite
```

**Design principles:**
- Every scientifically relevant parameter is exposed with a sensible default.
- `-d` flag supports `multiple=True` for the database hierarchy.
- `--ont` accepts one or more ontology codes; defaults to all four.
- Progress bars via `tqdm` for each pipeline stage (search, alignment, inference).
- Structured logging at INFO level by default; `--verbose` for DEBUG.
- Exit codes: 0=success, 1=partial failure (some proteins failed), 2=fatal error.

### 4.3 Installation Strategy

```toml
[project]
name = "mdeepfri"
requires-python = ">=3.9"
dependencies = [
    "click>=8.0",
    "numpy>=1.21",
    "biotite>=0.36",
    "pyopal>=0.5",
    "foldcomp>=0.0.5",
    "tqdm",
    "scipy>=1.7",
]

[project.optional-dependencies]
gpu = ["onnxruntime-gpu>=1.15"]
cpu = ["onnxruntime>=1.15"]

[project.scripts]
mdeepfri = "mdeepfri.cli:main"
```

**Platform-specific ONNX Runtime**: Conditional dependency -- `onnxruntime-gpu` on Linux x86 (auto-falls back to CPU if no CUDA), `onnxruntime` on macOS/ARM.

**Bundled MMseqs2**: Ship pre-compiled binaries for Linux x86_64, macOS arm64, and macOS x86_64. Include `--use-system-mmseqs` for users with custom installations.

**First-run setup**:
1. Download PDB100 (~3 GB) with progress bar and resumable download.
2. Extract FASTA, build MMseqs2 index (one-time, cached).
3. Download ONNX models (~8 GB total).
4. Subsequent runs skip setup.

**Dedicated `setup-databases` subcommand** for HPC environments where auto-download is inappropriate: supports offline installation, resumable downloads, and `--overwrite` for recovery.

### 4.4 Python API

```python
from mdeepfri import Pipeline

pipeline = Pipeline(
    databases=["/path/to/PDB100", "/path/to/AlphaFold"],
    ontologies=["mf", "bp"],
    device="cuda",
    identity_threshold=0.5,
    threads=16,
)

results = pipeline.predict("proteins.fasta")

# results: DataFrame-like with columns:
# protein_id, go_term, go_name, score, evidence_source, saliency_residues
for protein in results:
    print(protein.id, protein.top_predictions(n=5))
```

The Python API enables programmatic integration without CLI subprocess invocation, supporting Jupyter notebook workflows and custom pipeline orchestration.

---

## 5. Interpretability

### 5.1 GradCAM Saliency Maps

DeepFRI implements GradCAM (Gradient-weighted Class Activation Mapping) for GCNs. For each predicted GO term, GradCAM computes per-residue importance scores by backpropagating through the network and weighting activations by their gradients.

**What this tells biologists:** Which specific residues drive a functional prediction. A saliency map showing high importance at residues 45–52 and 130–138 tells the biologist "the model predicts kinase activity because of features at these positions" -- positions that can be cross-referenced against known catalytic sites in UniProt.

**Implementation for ONNX pipeline:**
- **Preferred approach**: Perturbation-based saliency -- systematically mask residues (zero-out rows/columns in the contact map and corresponding sequence features) and measure prediction change. Framework-independent, works with ONNX Runtime directly. Cost: O(N) forward passes per protein per GO term, where N is protein length. For a 300-residue protein and top-3 GO terms: 900 forward passes (~1 second on GPU).
- **Alternative**: Keep a lightweight PyTorch model copy for exact gradient computation. Load only when `--compute-saliency` is requested. More accurate but adds a dependency.
- **Opt-in via `--compute-saliency`**: Not computed by default for 200K runs. For batch runs, compute saliency only for top-k GO terms per protein (default k=3). Estimated overhead: ~2x inference time when enabled.

### 5.2 Biological Context for GO Term Predictions

Raw GO term IDs are meaningless to most biologists. Enrich each prediction with:

1. **GO term name and definition** from the Gene Ontology OBO file (bundled, ~15 MB).
2. **GO term hierarchy**: Parent and child terms, showing ontology position. A prediction of "protein serine/threonine kinase activity" (specific) is more informative than "kinase activity" (generic).
3. **Information Content (IC) score**: Higher IC = fewer proteins carry this annotation = more informative prediction. Report alongside prediction confidence to distinguish "high-confidence generic prediction" from "moderate-confidence specific prediction."
4. **Analogous known proteins**: For each predicted GO term, list 2–3 well-characterized SwissProt proteins with the same annotation as reference points.

### 5.3 Structured Annotation Reports

Generate human-readable report (HTML or TSV) per protein:

```
Protein: UHGP_00042
Length: 347 residues
Structure source: AlphaFold SwissProt (template: P12345, 72% identity)
Evidence tier: GCN-AF

Top predictions:
  GO:0004672 protein kinase activity     score=0.92  IC=8.3
    Key residues: D166, N171, D184 (catalytic loop)
    Known examples: PKC-alpha (P17252), CDK2 (P24941)
  GO:0005524 ATP binding                 score=0.87  IC=5.1
    Key residues: G50-T55 (P-loop), K72
  GO:0006468 protein phosphorylation     score=0.84  IC=6.7

Confidence note: Structure transferred from AlphaFold prediction at 72%
identity. Contact map transfer reliability: HIGH (>50% identity threshold).
```

### 5.4 Confidence Calibration

Composite confidence score combining:
- **Model prediction score** (sigmoid output, 0–1)
- **Evidence source tier** (GCN-PDB=1.0, GCN-AF=0.9, GCN-ESM=0.8, CNN=0.6 weight)
- **Sequence identity to template** (normalized, higher=better contact map)
- **Contact map quality proxy**: pLDDT average for AlphaFold templates, resolution for PDB

Users can filter: "show only predictions where composite confidence >0.7 AND evidence source is GCN-PDB or GCN-AF."

---

## 6. Integration with Existing Bioinformatics Workflows

### 6.1 Output Formats

| Format | Use Case | Details |
|--------|----------|---------|
| TSV | General analysis | protein_id, go_term, go_name, score, evidence_source, ontology, template_id, identity |
| GFF3 | Genome browsers (JBrowse, IGV) | GO annotations as features on protein sequences |
| JSON | Programmatic consumption | Full prediction details including saliency maps |
| EggNOG-compatible TSV | Drop-in for EggNOG-mapper workflows | Matching column format |

### 6.2 Workflow Integration

**Nextflow/Snakemake:**
```nextflow
process deepfri_annotate {
    input: path(proteins_fasta)
    output: path("results/")
    script:
    """
    mdeepfri predict -i ${proteins_fasta} -o results/ --threads ${task.cpus}
    """
}
```

File-based I/O, structured exit codes, and deterministic output make the tool compatible with any workflow manager.

**Complementary to existing tools**: Position alongside EggNOG-mapper (orthology-based), InterProScan (domain-based), and HUMAnN (pathway-level). mdeepfri adds structure-informed deep learning predictions that capture functional signals invisible to sequence-only methods, particularly for proteins with detectable structural but not sequence homology.

### 6.3 Input Validation

Before entering the pipeline:
1. Validate FASTA format (headers start with `>`, sequences contain valid amino acid characters only).
2. Filter selenocysteine (U) proteins with warning.
3. Reject sequences <30 or >5000 residues (outside DeepFRI's training range) with warning.
4. Deduplicate identical sequences -- annotate once, map back to all IDs in output.
5. Report input statistics: total proteins, filtered count, length distribution.

---

## 7. Modularity and Future Extension

### 7.1 Component Architecture

```
+---------------------------------------------------------+
|                     CLI Layer (Click)                     |
+---------------------------------------------------------+
|                  Pipeline Orchestrator                    |
+----------+----------+--------------+--------------------+
| Search   | Structure| Alignment    | Prediction          |
| Module   | Module   | Module       | Module              |
|          |          |              |                     |
| MMseqs2  | FoldComp | PyOpal +     | ONNX Runtime        |
| wrapper  | + PDB    | Cython cmap  | GCN / CNN           |
|          | parser   | transfer     | + GradCAM           |
+----------+----------+--------------+--------------------+
|              Shared: Config, Logging, I/O                |
+---------------------------------------------------------+
```

Each module communicates through well-defined interfaces:
- **SearchModule** -> `List[AlignmentHit(query_id, target_id, identity, coverage, db_source)]`
- **StructureModule** -> `ContactMap(residue_coords, adjacency_matrix, metadata)`
- **AlignmentModule** -> `AlignedContactMap(query_length, transferred_cmap, alignment_quality)`
- **PredictionModule** -> `Prediction(protein_id, go_terms, scores, saliency_maps)`

### 7.2 Extension Points

**Adding new structure databases:**
1. Implement `DatabaseAdapter` interface: `extract_fasta()`, `get_structure(entry_id)`, `build_index()`, `get_suffix_convention()`.
2. Register in database hierarchy config.
3. Shrinking-query cascade automatically includes it.

**Adding new prediction models (TransFun, PPI models):**
1. Implement `PredictorInterface`: `load_model()`, `predict_batch()`, `compute_saliency()`.
2. Pipeline selects predictor based on available input features.
3. GCN/CNN branch selection is encapsulated.

**Protein-protein interaction features:**
- The modular architecture supports a future `PPIModule` that takes pairs of proteins and their individual contact maps.
- The GCN naturally accommodates PPI by constructing a joint graph where interacting proteins share edges at their interface.
- Would require extending `Prediction` output to include interaction partners and interface residues.

### 7.3 Foldseek Integration Path

Foldseek performs structure-aware searching, bypassing sequence identity limitations. Integration:
1. Add as optional search backend behind `SearchModule` interface.
2. Use for proteins that fail MMseqs2's 50% identity threshold.
3. Requires query to have at least a predicted structure -- best as additional layer for difficult targets, not replacement for sequence-based search.

---

## 8. Testing and Validation

### 8.1 Unit Tests

| Component | Test Strategy |
|-----------|---------------|
| FASTA parser | Valid, malformed, selenocysteine, non-standard amino acids, length edge cases (30, 5000, 5001 residues) |
| Contact map computation | Known structures with hand-computed expected contacts at 6A threshold |
| Cython alignment | Synthetic alignment strings: all-match, all-gap, mixed, long insertions (gc=2 verification) |
| Non-standard residue substitution | All 193 entries in substitution table |
| Length-sorted batching | Verify padding minimization, correct batch composition, dynamic batch size computation |
| ONNX inference | Compare predictions against original TF model on 100 proteins (<0.01 max absolute difference) |
| Error ID filtering | Verify known bad IDs are excluded before worker dispatch |
| Chunked distance matrix | Compare against full dense computation for proteins of 100, 500, 2000, 3000 residues |

### 8.2 Integration Tests

**Reference genome benchmark:**
- 14,895 proteins from 10 well-characterized bacteria with known GO annotations.
- Full pipeline end-to-end.
- F-max >= 0.5 for MF, >= 0.4 for BP (matching original DeepFRI benchmarks).
- Verify GCN predictions outperform CNN when structural homologs available.

**UHGP subsample scaling:**
- 1K, 10K, 50K subsamples before full 200K.
- Profile runtime scaling (should be roughly linear, modulo shrinking-query benefit).
- Verify output completeness: every input protein appears in output.
- Monitor memory usage at each scale point to detect leaks.

### 8.3 Contact Map Transfer Validation

- 500 proteins with known experimental structures.
- Artificially transfer contact maps from homologs at 90%, 70%, 50%, 40%, 30% identity.
- Contact map F1 (precision + recall of residue-residue contacts).
- Verify F1 > 0.9 at 50% identity (matching Filip's benchmarks).
- Identify failure cases: multi-domain proteins with partial homology, insertion-rich proteins with excessive synthetic contacts.

### 8.4 Regression Tests

- 50 diverse proteins with pinned expected predictions.
- Run on every release.
- Edge cases: very short (30 residues), very long (>2000), no structural homolog (CNN), non-standard residues, insertion-rich alignments (>20% gaps).

### 8.5 Performance Benchmarks

- Track wall-clock time per pipeline stage on the 14,895-protein reference set.
- Alert if any stage regresses by >20%.
- Benchmark both CPU-only and GPU configurations.
- Track peak memory usage per stage.

---

## 9. Resource Requirements and Performance Targets

### 9.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|-------------|
| CPU | 4+ cores (8 recommended) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 40 GB for databases + models |
| GPU | Not required |
| OS | macOS (Apple Silicon or Intel) or Linux |
| Python | 3.9+ |

**200K UHGP performance breakdown:**
- MMseqs2 search: ~8–12 hours (4 cores, 3 databases with shrinking query)
- Contact map alignment: ~6–10 hours (4 Cython workers)
- ONNX inference (CPU): ~8–16 hours (4 ontologies, sequential)
- **Total: ~24–48 hours**

**Recommendations for laptop users:**
- Run overnight or over a weekend.
- Use `--ont mf` to predict only molecular function (4x faster).
- Pre-filter to remove already-annotated proteins.
- Use `--identity 0.6` to reduce alignment volume (fewer hits, faster processing, slightly lower coverage).

### 9.2 Full Configuration (HPC Node)

| Resource | Requirement |
|----------|-------------|
| CPU | 32+ cores |
| RAM | 64 GB minimum, 128 GB recommended |
| Disk | 40 GB databases + 20 GB scratch |
| GPU | 1x NVIDIA GPU >= 8 GB VRAM (A100, V100, RTX 3090+) |
| OS | Linux (CentOS/Ubuntu) |
| Python | 3.9+ |

**200K UHGP performance breakdown:**
- MMseqs2 search: ~30–60 minutes (32 threads, shrinking query)
- Contact map alignment: ~30–60 minutes (32 Cython workers, prefetch overlap)
- ONNX inference (GPU): ~15–30 minutes (4 models sequential, length-sorted batches)
- **Total: ~1–3 hours**

### 9.3 Memory Budget by Stage

| Stage | Laptop (16 GB) | HPC (128 GB) | Notes |
|-------|----------------|---------------|-------|
| MMseqs2 search | 4–8 GB | 8–16 GB | Scales with database size |
| FoldComp decompression + cache | ~350 MB | ~350 MB | Bounded by prefetch queue + LRU cache |
| Contact map alignment (per worker) | ~50 MB | ~50 MB | Chunked for large proteins |
| ONNX inference (GPU) | N/A | ~2 GB VRAM | One model at a time |
| ONNX inference (CPU) | ~4 GB | ~4 GB | One model at a time |
| Peak total | ~12 GB | ~22 GB | Well within hardware limits |

---

## 10. Implementation Sequencing

### Phase 1: Core Pipeline (Weeks 1–3)
**Dependencies: None**

1. Project structure with pyproject.toml, Click CLI skeleton, logging.
2. FASTA parser with validation (selenocysteine filtering, length bounds, deduplication).
3. MMseqs2 wrapper: database search, result parsing, shrinking-query optimization.
4. FoldComp integration: decompression, suffix sniffing, ESM header normalization.
5. Contact map computation: C-alpha 6A threshold, squared-distance optimization, chunked computation for large proteins.
6. PyOpal alignment wrapper with VTML80 matrix.
7. Cython contact map transfer: three-pass algorithm with gc=2.
8. TF-to-ONNX model conversion with validation.
9. ONNX Runtime inference wrapper with GPU auto-detection.
10. Wire stages: FASTA -> search -> align -> predict -> TSV output.

**Milestone:** End-to-end prediction on a single protein.

### Phase 2: Scale and Performance (Weeks 4–5)
**Dependencies: Phase 1**

1. Length-sorted batching with dynamic batch size.
2. Multiprocessing pool for Cython contact map alignment with error isolation.
3. FoldComp prefetch queue with LRU cache.
4. Error-ID picklist filtering.
5. Non-standard residue substitution table (193 entries).
6. CNN fallback path for unmatched proteins.
7. PDB failure overlapping with AlphaFold search.
8. Profile and optimize on 10K UHGP subsample.

**Milestone:** 10K proteins processed in <1 hour on a workstation.

### Phase 3: Interpretability and Output (Weeks 6–7)
**Dependencies: Phase 2**

1. Perturbation-based GradCAM saliency (opt-in via `--compute-saliency`).
2. GO term enrichment module (names, definitions, IC scores, hierarchy).
3. Structured annotation report generator (HTML + TSV).
4. Confidence calibration (model score + evidence tier + identity + quality proxy).
5. Output format writers: TSV, GFF3, JSON, EggNOG-compatible.

**Milestone:** Interpretable predictions with biological context.

### Phase 4: Packaging and Usability (Week 8)
**Dependencies: Phase 3**

1. Bundle MMseqs2 binaries (Linux x86_64, macOS arm64/x86_64).
2. Automatic database download with progress bars, resumable downloads, checksums.
3. `setup-databases` subcommand for offline/HPC installation.
4. Python API alongside CLI.
5. PyPI package build and test.
6. Docker image for restrictive HPC environments.

**Milestone:** `pip install mdeepfri && mdeepfri predict -i proteins.fasta -o results/` works.

### Phase 5: Validation and Release (Weeks 9–10)
**Dependencies: Phase 4**

1. Reference genome benchmark (14,895 proteins, 10 bacteria).
2. Full 200K UHGP annotation.
3. Comparison against EggNOG-mapper for consistency.
4. Unit, integration, and regression test suites.
5. Performance benchmarking on laptop and HPC.
6. Documentation: installation, CLI reference, interpretation guide.

**Milestone:** Validated release with benchmarks and documentation.

---

## 11. Risk Mitigation

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| FoldComp database format changes | Medium | High | `DatabaseAdapter` interface; version-pin databases; staleness detection via metadata hash comparison |
| ONNX conversion numerical drift | Low | High | Validate against TF on 100-protein test set (<0.01 max abs diff); pin opset version |
| 50% identity threshold too conservative | Medium | Medium | Configurable; log CNN fallback fraction; if >15% for UHGP, evaluate 40% with quality warnings |
| OOM on very large proteins (>2000 residues) | Medium | Medium | Chunked distance matrix; dynamic batch_size=1; explicit gc.collect() |
| PDB download/corruption | Medium | Low | Retry with exponential backoff; checksum verification; `--overwrite` recovery |
| Cython segfaults on malformed FoldComp entries | Known | Medium | Pre-filter error-ID picklist; multiprocessing isolation; maxtasksperchild=500; per-protein timeout |
| MMseqs2 binary incompatibility | Low | Medium | Docker fallback; `--use-system-mmseqs`; test on Ubuntu, CentOS, macOS |
| Synthetic contacts (gc=2) degrading GCN for insertion-rich proteins | Medium | Medium | Track insertion fraction; warn when >30% synthetic contacts; flag in confidence |
| FoldComp concurrent decompression bottleneck | Medium | Low | Bounded prefetch queue; LRU cache for popular templates; 2-4 I/O threads |

---

## 12. Success Criteria

1. **Coverage**: >=85% of 200K UHGP proteins receive GCN-based (structure-informed) predictions. <=15% fall to CNN.
2. **Accuracy**: F-max >= 0.5 for molecular function on the reference genome benchmark.
3. **Performance**: 200K UHGP in <48 hours on laptop, <3 hours on HPC.
4. **Memory**: Peak RAM <16 GB on laptop, <64 GB on HPC. Peak VRAM <2 GB.
5. **Usability**: Fresh install to first prediction in <30 minutes (100 Mbps connection).
6. **Reproducibility**: Deterministic pipeline -- identical inputs produce identical outputs.
7. **Interpretability**: Every prediction includes evidence source, confidence tier, and optional residue-level saliency with biological context.
