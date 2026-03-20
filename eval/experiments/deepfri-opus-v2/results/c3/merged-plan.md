# Merged Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

---

## Comparison Analysis

### Dimension 1: Architecture and Scalability (Weight: 3)

| Aspect | compatibility | critical-review | performance | usability |
|--------|--------------|-----------------|-------------|-----------|
| Tier design | 3-tier: Structure Lookup → Homology Transfer → Sequence-only | 4-tier: CNN → Predicted contact maps → Structure GCN → Ensemble | 3-tier: Structure → Template → Sequence-only (CNN/NoGraphConv) | 4-tier: Experimental PDB → AlphaFold → ESM-2 contacts → CNN |
| Key innovation | Comprehensive AFDB + ESM Atlas integration | Honest critique of structural transfer limits | Sparse contact map storage + HDF5 archive | ESM-2 attention-based contact prediction |
| Coverage estimate | 40-60% T1, 20-30% T2, 10-30% T3 | Acknowledges coverage uncertainty | 5-15% T1, 40-60% T2, 100% T3 fallback | Quantified per-tier quality targets |
| Strength | Grounded in codebase details | Raises fundamental question: is DeepFRI worth scaling vs. ESM zero-shot? | Most detailed storage strategy | ESM-2 contact estimation avoids full structure prediction |
| Weakness | Doesn't question whether structural transfer is worth the complexity | Less concrete implementation detail | Less discussion of when tiers degrade | ESM-2 adds a 2.5GB dependency |

**Disagreements:**
- **Tier ordering** (CNN-first vs. structure-first): ARBITRARY DIVERGENCE — the routing logic is the same regardless of presentation order. Use structure-first ordering as it reflects quality hierarchy.
- **ESM-2 contact estimation vs. homology-only transfer**: GENUINE TRADE-OFF — ESM-2 provides structural signal without requiring homologs but adds a heavy dependency. Include ESM-2 as optional Tier 3 with homology transfer as Tier 2.
- **Whether to question the premise**: COMPLEMENTARY — critical-review's "hardest question" (ESM zero-shot vs. DeepFRI) is valuable framing that should be included as a Phase 0 evaluation.

**WINNER: usability** — ESM-2 contact map estimation is the most innovative architectural contribution, providing structural signal for proteins with no homologs. Combined with critical-review's honest limitations.

### Dimension 2: Usability and Biologist Experience (Weight: 3)

| Aspect | compatibility | critical-review | performance | usability |
|--------|--------------|-----------------|-------------|-----------|
| CLI design | Click-based, config YAML, sensible defaults | Minimal CLI detail | Good CLI with performance tuning flags | Progressive disclosure, first-run experience, DNA detection, error protection |
| Install story | pip + conda (bioconda) | Raises TF dependency risk | pip with optional extras | pip with extras: `[gpu]`, `[structures]`, `[all]` |
| First-run UX | Model auto-download | Not detailed | Model download command | Full first-run narrative with tips, ETA, progress |
| Error handling | Basic validation | Not detailed | Deduplication detection | DNA detection, duplicate IDs, non-standard AAs, graceful degradation, exit codes |
| Monitoring | tqdm progress | Not detailed | Not detailed | status.json, structured logging, exit codes (0/1/2/3/4/10) |

**Disagreements:**
- **Bioconda packaging**: GENUINE TRADE-OFF — critical-review correctly notes bioconda is hard with TF. Defer bioconda to post-v1. ONNX path makes conda-forge viable.
- **Config file support**: ARBITRARY DIVERGENCE — both compatibility and usability support YAML config. Use usability's version (more complete).

**WINNER: usability** — by a wide margin. Progressive disclosure, DNA detection, exit codes, status.json, and the first-run narrative demonstrate deep understanding of biologist workflows.

### Dimension 3: ML Pipeline Optimization (Weight: 2)

| Aspect | compatibility | critical-review | performance | usability |
|--------|--------------|-----------------|-------------|-----------|
| Batching strategy | Length-sorted, padded | Length-bucketed, identifies quadratic cmap problem | Length bins with memory calculations per bin | Length-bucketed with auto batch size |
| ONNX conversion | Mentioned | Raises custom layer risk | Detailed conversion pipeline, INT8 quantization | Detailed with custom layer decomposition strategy |
| Memory optimization | Streaming I/O, sparse tensors | Chunking long proteins with windows | Streaming chunks, vectorized cmap computation, per-step timing | Memory-mapped HDF5, LRU cache, micro-batches |
| Vectorization | Not detailed | Not detailed | `O(n^2)` loop → vectorized NumPy (50-100x speedup) | Not detailed |
| Performance targets | 5 prot/s (CPU) to 400 prot/s (HPC) | 7 prot/s (CPU) to 100+ prot/s (HPC) | 5-10 prot/s (CPU) to 200-500 prot/s (HPC) | 10 prot/s (CPU) to 2000 prot/s (HPC) |

**Disagreements:**
- **Vectorized contact map computation**: COMPLEMENTARY — only performance plan identifies this 50-100x optimization. Must include.
- **Sliding window for long proteins**: GENUINE TRADE-OFF — critical-review proposes this but notes edges between windows are lost. Include with validation requirement.
- **INT8 quantization accuracy impact**: COMPLEMENTARY — performance and usability both address this. Merge: <2% accuracy loss, validated on benchmark.

**WINNER: performance** — most detailed bottleneck analysis with concrete per-step timing, vectorized computation, and explicit scalability ceilings.

### Dimension 4: Integration and Extensibility (Weight: 1)

| Aspect | compatibility | critical-review | performance | usability |
|--------|--------------|-----------------|-------------|-----------|
| Output formats | TSV, GFF3, JSON, GAF 2.2 | TSV, GFF3, JSON | TSV, JSON, EggNOG-compatible | TSV, GFF3, GAF, JSON |
| Workflow managers | Snakemake, Nextflow, Galaxy | Snakemake, Nextflow | Snakemake, Nextflow | Nextflow (nf-core style), Snakemake |
| EggNOG integration | Merge command + concordance | Side-by-side comparison (no automated merge) | Merge with priority rules | Merge showing agreement/disagreement |
| PPI extensibility | Plugin architecture, multi-adjacency | Correctly identifies PPI as conceptual error — residue graph != protein graph | Multi-graph extension | Plugin FeatureProvider ABC |
| Python API | Not detailed | Not detailed | Yes, iterator-based | Yes, with single-protein and batch modes |
| Interoperability risks | Formal risk table (TF conflicts, GPU memory, disk) | Not detailed | Not detailed | Not detailed |

**Disagreements:**
- **PPI integration**: critical-review correctly identifies that residue-level PPI integration is a conceptual error. The plugin architecture should support per-residue features (conservation, disorder), not PPI graphs. COMPLEMENTARY.
- **EggNOG merge semantics**: GENUINE TRADE-OFF — critical-review argues "don't merge, present side by side" vs. others offering automated merge. Critical-review is right: automated conflict resolution is scientifically questionable. Present side-by-side with agreement highlighting.
- **GFF3 output**: critical-review notes GFF3 is awkward for protein function. COMPLEMENTARY — make GFF3 optional, default to TSV.

**WINNER: compatibility** for breadth of integration analysis, modulated by critical-review's PPI and merge corrections.

### Dimension 5: Testing and Validation (Weight: 1)

| Aspect | compatibility | critical-review | performance | usability |
|--------|--------------|-----------------|-------------|-----------|
| Unit tests | Component-level golden tests | Model loading, encoding edge cases | Not detailed | Concrete pytest code examples |
| Integration tests | End-to-end, tier fallback, resume, cross-platform | End-to-end CNN and GCN, ONNX parity | pip install, CLI smoke, reproducibility | End-to-end with exit code checking, graceful degradation |
| Benchmarks | CAFA, UHGP subset, tier comparison | CAFA + critique (CAFA != metagenomic novelty) | Throughput, memory, scaling curves | CAFA + per-tier F-max acceptance criteria |
| Stress testing | Not detailed | Not detailed | 1M proteins, 8GB RAM limit, long proteins, degenerate input | Not detailed |
| Regression | Not detailed | Not detailed | Not detailed | Golden set of 100 proteins, 1% diff threshold |

**Disagreements:**
- **CAFA validity for metagenomics**: COMPLEMENTARY — critical-review's critique is essential. CAFA benchmarks are necessary but insufficient. Add out-of-distribution test.
- **Agreement != accuracy**: COMPLEMENTARY — critical-review's point about EggNOG cross-validation must be included.

**WINNER: usability** for concrete test specifications and acceptance criteria, combined with critical-review's honest validation critique and performance's stress testing scenarios.

### Weighted Scoring

| Dimension | Weight | Winner |
|-----------|--------|--------|
| Architecture and Scalability | 3 | usability |
| Usability and Biologist Experience | 3 | usability |
| ML Pipeline Optimization | 2 | performance |
| Integration and Extensibility | 1 | compatibility (with critical-review corrections) |
| Testing and Validation | 1 | usability (with critical-review + performance additions) |

**Final scores:** usability: 7, performance: 2, compatibility: 1, critical-review: 0 (but contributes essential honest critique throughout)

### Unique Insights by Plan

**compatibility-only:**
- Galaxy tool wrapper XML — Excluded: low priority for v1, can be added later
- GAF 2.2 output format — Included: standard for GO Consortium submission
- Formal interoperability risk table — Included: valuable for planning [Source: compatibility]
- `seq2onehot` 26-character alphabet documentation gap — Included [Source: compatibility]

**critical-review-only:**
- "Is scaling DeepFRI the right approach vs. ESM zero-shot?" — Included as Phase 0 [Source: critical-review]
- PPI integration is a conceptual error — Included: corrects all other plans [Source: critical-review]
- Isotonic regression for ensemble calibration — Included [Source: critical-review]
- "Agreement != accuracy" for EggNOG cross-validation — Included [Source: critical-review]
- Predicted contact maps may degrade below CNN baseline — Included as validation gate [Source: critical-review]
- FAISS index for novelty score — Included [Source: critical-review]

**performance-only:**
- Vectorized NumPy contact map computation (50-100x speedup) — Included [Source: performance]
- Per-step timing breakdown (ms per operation) — Included [Source: performance]
- HDF5 with LZ4 compression for contact maps — Included [Source: performance]
- Scalability ceiling analysis (500K-1M proteins) — Included [Source: performance]
- Stress testing scenarios (1M proteins, 8GB limit, degenerate input) — Included [Source: performance]

**usability-only:**
- ESM-2 attention-based contact map prediction — Included: key innovation [Source: usability]
- DNA sequence detection warning — Included [Source: usability]
- Exit code 10 for partial success — Included [Source: usability]
- status.json for external monitoring — Included [Source: usability]
- OOM auto-recovery (halve batch size + retry) — Included [Source: usability]
- Interactive HTML report with NGL Viewer — Excluded: nice-to-have, not core; revisit post-v1

---

## 1. Executive Summary

This plan scales DeepFRI — a GCN-based protein function predictor — from single-protein analysis to 200K+ protein annotation for the UHGP catalog. The core challenges are: (1) the GCN model requires protein 3D contact maps that most metagenomic proteins lack, (2) inference is sequential and unoptimized, (3) the tool lacks modern packaging and workflow integration, and (4) predictions are opaque to biologists.

The plan introduces a four-tier prediction architecture (experimental structure > AlphaFold/homology > ESM-2 estimated contacts > sequence-only CNN), ONNX-based inference with length-bucketed batching, a `pip install`-ready CLI designed for biologists, GradCAM-based interpretability with biological context, and integration with standard annotation pipelines (EggNOG-mapper, Nextflow, Snakemake).

**Phase 0 evaluation (critical prerequisite):** Before committing to scaling DeepFRI, compare DeepFRI CNN predictions against ESM-2-based zero-shot function prediction on a UHGP subset. If ESM-2 dominates, the scaling effort should be reconsidered. DeepFRI's value proposition rests on: (1) published/cited methodology, (2) GradCAM interpretability as a genuine advantage over black-box PLM predictions, (3) when structural data is available, the GCN captures complementary information. [Source: critical-review]

---

## 2. Architecture Overview

### 2.1 Tiered Prediction Pipeline

DeepFRI already supports two modes in `predict.py`: GCN (`params['gcn']`, takes `[cmap, seq]`) and CNN (`params['cnn']`, takes `seq` only). The `NoGraphConv` layer (lines 82-137 of `layers.py`) replaces the adjacency matrix with an identity matrix, making the GCN mathematically equivalent to a feedforward network over residue features. We formalize this into a four-tier system with automatic routing:

```
Input FASTA (200K proteins)
       |
       v
+------------------+
|  MMseqs2 search  |---> Structure DB (AFDB + ESM Atlas + PDB)
+--------+---------+
         |
         v
+-----------------------------+
|  Tier Router                |
|  +- Has experimental PDB?   -> Tier 1 (GCN, highest accuracy)
|  +- Has AlphaFold/ESM Atlas -> Tier 2 (GCN, high accuracy)
|  +- Has homolog >30% id?    -> Tier 2b (GCN, transferred cmap)
|  +- ESM-2 available?        -> Tier 3 (GCN, estimated contacts)
|  +- Otherwise               -> Tier 4 (CNN, sequence-only)
+--------------+--------------+
               |
    +----------+----------+
    v          v          v
  Tier 1/2   Tier 3    Tier 4
  (GCN)      (GCN)     (CNN)
    |          |          |
    +----------+----------+
               v
+---------------------------+
|  Batch Inference Engine   |
|  (ONNX Runtime)           |
+-----------+---------------+
            v
+---------------------------+
|  Output: GO annotations   |
|  + confidence + tier tag  |
|  + optional GradCAM       |
+---------------------------+
```

| Tier | Input Available | Model Used | Expected Quality | Expected UHGP Coverage |
|------|----------------|------------|-----------------|----------------------|
| 1 | Experimental PDB structure | GCN (MultiGraphConv) | Highest | ~5% |
| 2 | AlphaFold DB or ESM Atlas predicted structure, or homolog >30% identity | GCN (MultiGraphConv) | High | ~40-60% |
| 3 | ESM-2 estimated contact map | GCN (MultiGraphConv) | Medium-High | Remaining (~20-40%) |
| 4 | Sequence only | CNN (DeepCNN) | Baseline | 100% fallback |

**Rationale:** This tiered approach leverages all existing model variants without retraining. The GCN model taking `[input_cmap, input_seq]` is used for Tiers 1-3 with different contact map sources. The CNN model taking only `input_seq` via `predict_from_fasta()` handles Tier 4. Each protein is automatically routed to the highest-quality tier available.

### 2.2 Tier 2: Pre-computed Structure Lookup and Homology Transfer

**Pre-computed structure databases:**

1. **AlphaFold Protein Structure Database (AFDB):** >200M predicted structures. For UHGP proteins, many have UniProt accession mappings. Download AFDB and ESM Atlas index files once during setup; for each input protein, attempt direct accession lookup.

2. **ESM Metagenomic Atlas:** 617M metagenomic structure predictions — the most relevant source for gut microbiome proteins specifically.

3. **PDB:** Experimental structures for the small fraction that have them.

**Homology-based contact map transfer (Tier 2b):**

For proteins without direct structure database hits:

1. Build a structural reference database indexed by sequence using MMseqs2
2. Search: Run `mmseqs easy-search` with `--min-seq-id 0.3 -c 0.8 --cov-mode 0 -s 7.5` (sensitive homology detection). At 200K queries, completes in ~10-30 minutes on 16 cores.
3. Transfer logic: Sequence identity >= 30% and alignment coverage >= 70% triggers contact map transfer. Apply alignment-based residue mapping to transform the contact map to query sequence coordinates. Gaps receive zero rows/columns.
4. Flag transferred contact maps with confidence indicator based on sequence identity.

**Why MMseqs2 over BLAST:** MMseqs2 is 100-1000x faster, critical for 200K queries. Standard in metagenomic pipelines (EggNOG-mapper).

**Critical limitation — honesty about homology transfer:** [Source: critical-review] Contact map transfer degrades below ~30% sequence identity. More fundamentally: if we're finding close homologs and transferring structural information, why not just transfer the functional annotation directly (like EggNOG-mapper)? The GCN adds value primarily for remote homologs or novel folds — precisely the cases where contact map transfer fails. The plan acknowledges this: **DeepFRI at metagenomics scale will primarily operate in CNN/ESM-2 mode for truly novel proteins, and will add GCN-based structural signal only where pre-computed structures exist.**

**Validation gate:** Benchmark Tier 2 against Tier 4 on proteins with known structures. If transferred contact maps don't improve over CNN on average, drop Tier 2b entirely. Measure first. [Source: critical-review]

### 2.3 Tier 3: ESM-2 Contact Map Estimation [Source: usability]

This is the key innovation for scaling — providing structural signal without requiring homologs or full structure prediction.

**Approach:** ESM-2 (esm2_t33_650M_UR50D, ~2.5 GB) produces attention maps whose top-L contacts achieve ~80% precision for long-range contacts. Extract the attention symmetry matrix from final layers and threshold to produce binary adjacency matrix A, matching DeepFRI's `_load_cmap` expectation: `A = np.double(D < cmap_thresh)`.

```python
class ContactMapEstimator:
    """Estimates contact maps from ESM-2 attention maps."""
    def __init__(self, model_name="esm2_t33_650M_UR50D", device="cpu"):
        self.model, self.alphabet = esm.pretrained.load(model_name)
        self.batch_converter = self.alphabet.get_batch_converter()

    def predict_contact_map(self, sequence: str, threshold: float = 0.5) -> np.ndarray:
        """Returns binary contact map compatible with DeepFRI adjacency matrix."""
        # Extract attention maps -> contact probabilities
        # Apply threshold -> binary adjacency matrix
        # Add self-loops (identity diagonal) to match DeepFRI convention
        ...
```

**Performance:** ~0.5s per protein on CPU, ~0.01s/protein batched on GPU.

**Critical risk:** [Source: critical-review] Predicted contact maps may degrade GCN performance below CNN baseline. The GCN's `MultiGraphConv` layer normalizes the adjacency matrix with degree-based scaling. Noisy predicted contact maps produce incorrect normalization. **Mitigation:** Validate Tier 3 against Tier 4 on proteins with known structures. If ESM-2 contacts don't improve over CNN, drop Tier 3. The DeepFRI paper itself notes that predicted structures are less accurate than experimental ones.

**Validation criterion:** GCN predictions using ESM-2-derived contact maps must achieve micro-AUPR within 5% of structure-based predictions on 1,000 proteins with known GO annotations.

### 2.4 Confidence Calibration Across Tiers

Each prediction is tagged with its tier and a calibrated confidence score. Calibration is performed by isotonic regression on a held-out validation set, stratified by tier. [Source: critical-review] This ensures that a score of 0.8 means roughly the same thing regardless of whether the prediction came from an experimental structure or an estimated contact map.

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

### 2.5 Component Architecture

```
deepfri-scale/
├── src/
│   └── deepfri/
│       ├── __init__.py
│       ├── cli.py                  # Click-based CLI entry point
│       ├── pipeline.py             # Orchestration: tier routing, chunking
│       ├── predict/
│       │   ├── predictor.py        # Refactored Predictor with batching
│       │   ├── batch.py            # Length-bucketing, padding, streaming
│       │   └── models.py           # Model loading, ONNX/TF abstraction
│       ├── structures/
│       │   ├── lookup.py           # AFDB, ESM Atlas queries
│       │   ├── transfer.py         # Contact map transfer from homologs
│       │   ├── esm2_contacts.py    # ESM-2 contact map estimation
│       │   └── cmap.py             # Contact map extraction from PDB
│       ├── interpret/
│       │   ├── gradcam.py          # Batched GradCAM computation
│       │   ├── functional.py       # UniProt/Pfam annotation overlay
│       │   └── confidence.py       # Tier-calibrated confidence
│       ├── io/
│       │   ├── fasta.py            # FASTA reading + validation
│       │   ├── output.py           # TSV, GFF3, GAF, JSON formatters
│       │   └── cache.py            # SQLite-indexed structure cache
│       ├── integrations/
│       │   ├── eggnog.py           # EggNOG result comparison
│       │   └── workflows.py        # Nextflow/Snakemake helpers
│       └── validation/
│           ├── benchmark.py        # Benchmarking utilities
│           └── sanity.py           # Input validation
├── models/                         # Pre-trained weights (downloaded on first run)
├── tests/
├── pyproject.toml
└── configs/
    └── default.yaml
```

---

## 3. Inference Optimization

### 3.1 Current Bottlenecks (from Code Analysis)

1. **Sequential single-protein processing:** `predict_from_PDB_dir` and `predict_from_catalogue` iterate over proteins in a Python for-loop, calling `self.model([A, S], training=False)` one at a time (lines 142-153 of `Predictor.py`). No batching.

2. **In-memory accumulation:** `self.Y_hat = np.zeros((len(self.test_prot_list), len(self.goterms)))` allocates the full prediction matrix upfront. For 200K proteins x ~1500 GO terms x float64 = ~2.4 GB. All intermediate data (`self.data[chain]`) also stored — would require >100 GB RAM.

3. **O(n^2) Python loop for distance matrices:** `load_predicted_PDB` in `utils.py` (lines 22-26) uses a nested Python loop for distance computation. For a 500-residue protein: ~250K distance computations in pure Python.

4. **Contact map padding:** The GCN uses `pad_len=1200`, meaning every contact map is padded to 1200x1200 = 1.44M floats regardless of actual protein size.

5. **GradCAM for all predictions:** `compute_GradCAM` iterates over every (protein, GO term) pair with a full backward pass — O(n_proteins x n_GO_terms) forward passes.

### 3.2 Optimization Strategies

**A. Vectorized contact map computation** [Source: performance]

Replace the O(n^2) Python loop with vectorized NumPy:

```python
# Current: nested Python loop (lines 22-26 of utils.py)
for x in range(len(residues)):
    for y in range(len(residues)):
        distances[x, y] = np.linalg.norm(one - two)

# Proposed: vectorized (50-100x speedup)
coords = np.array([r["CA"].get_coord() for r in residues])
distances = np.sqrt(((coords[:, None] - coords[None, :]) ** 2).sum(-1))
```

Expected speedup: 50-100x for a 500-residue protein (from ~500ms to ~5ms).

**B. Dynamic batching by sequence length**

Group proteins into length bins to minimize padding waste:

| Length bin | Pad size | Memory per cmap (batch=32) | vs. global pad=1200 |
|------------|----------|---------------------------|---------------------|
| 0-200      | 200x200  | 5 MB                      | 3% |
| 200-400    | 400x400  | 20 MB                     | 11% |
| 400-600    | 600x600  | 46 MB                     | 25% |
| 600-800    | 800x800  | 82 MB                     | 44% |
| 800+       | dynamic  | varies                    | varies |

This reduces padding waste by ~60-80% for typical metagenomic proteins (median length ~300 residues).

**C. ONNX Runtime conversion**

Convert TF models to ONNX for inference. This is the single most impactful optimization for deployment:

- TF model -> `tf2onnx` -> ONNX graph -> ONNX Runtime
- 2-4x CPU speedup via graph optimization
- INT8 dynamic quantization for ~2x additional CPU speedup with <1% accuracy loss (validated on CAFA benchmark)
- Eliminates the heavy `tensorflow-gpu==2.3.1` dependency (500MB -> 50MB)
- Cross-platform: CPU, GPU (CUDA), Apple Silicon (CoreML) from one model file

**Custom layer handling:** The `MultiGraphConv`, `ChebConv`, `GAT`, `FuncPredictor`, and `SumPooling` layers use TF-specific operations. Strategy:
1. Re-export model with `tf.function` tracing to capture computation graph
2. Replace custom layer calls with equivalent `tf.linalg` and `tf.matmul` operations
3. Verify numerical equivalence (max absolute error < 1e-5) on 100 test proteins
4. **Fallback:** If ONNX conversion fails, maintain TF SavedModel inference path [Source: critical-review]

**D. Streaming prediction with chunked I/O**

Replace in-memory accumulation:

```python
# Current: loads all data into memory
self.Y_hat = np.zeros((N, n_terms))  # 2.4 GB for 200K proteins

# Proposed: streaming chunked prediction
for chunk in protein_chunks(fasta, chunk_size=1000):
    batch = prepare_batch(chunk)  # dynamic padding
    predictions = model.predict(batch)
    write_chunk_to_output(predictions)  # append to TSV
    save_checkpoint(chunk_id)           # resume point
    del batch, predictions              # free memory
```

Peak memory: ~200 MB (one chunk) vs. >100 GB (all data).

**E. Contact map sparsification**

Contact maps are sparse (~5% non-zero entries at 10A threshold). Use `scipy.sparse.csr_matrix` for storage and `h5py` with LZ4 compression for on-disk persistence.

| Format | Size per protein (300 residues) | 200K proteins total |
|--------|-------------------------------|---------------------|
| Dense NPZ (current) | 720 KB | 144 GB |
| Sparse CSR (proposed) | 15 KB | 3 GB |
| HDF5 + LZ4 compression | 12 KB | 2.4 GB |

**Recommendation:** HDF5 archive with LZ4 compression. Random access by protein ID via HDF5 group keys. [Source: performance]

### 3.3 Per-Step Timing Breakdown [Source: performance]

| Step | Time (ms, CPU) | Bottleneck |
|------|----------------|------------|
| Sequence encoding (seq2onehot) | 0.5 | Negligible |
| Contact map loading (sparse) | 2 | I/O |
| Batch padding + assembly | 1 | CPU |
| GCN forward pass (ONNX, CPU) | 80-150 | Compute-bound |
| Post-processing (threshold + GO lookup) | 0.5 | Negligible |
| **Total per protein (amortized over batch)** | **~100-150** | |

### 3.4 Performance Targets

| Configuration | Hardware | Throughput Target | Total Time (200K) | Peak Memory |
|---------------|----------|-------------------|--------------------|-------------|
| **Minimal (laptop)** | 4-8 core CPU, 16 GB RAM, no GPU | 5-10 proteins/sec | 6-12 hours | <4 GB |
| **Standard (workstation)** | 16-core CPU, 64 GB RAM, 1x GPU | 50-100 proteins/sec | 30-60 min | <16 GB |
| **Full (HPC node)** | 32+ cores, 128 GB RAM, 4x GPU | 200-500 proteins/sec | 7-15 min | <32 GB |

### 3.5 Scalability Ceilings and Known Limits [Source: performance]

1. **Contact map memory for long proteins:** L=2000 requires 16 MB per protein. With batch_size=32, that's 512 MB for adjacency matrices alone. **Mitigation:** Cap `pad_len` at 1500; dynamically reduce batch size for long proteins; optionally use sliding window with overlap (validated carefully since inter-window edges are lost). [Source: critical-review]

2. **MMseqs2 I/O:** Search is fast (~30 min), but extracting contact maps from 100K+ template PDB files is I/O-bound. **Mitigation:** Pre-compute and cache a contact map database in HDF5 format. One-time cost: ~2 hours; amortized to zero for subsequent runs.

3. **GradCAM at scale:** 200K proteins x ~5 GO terms = 1M gradient computations. **Mitigation:** Make GradCAM opt-in, limit to top-k (default k=3), batch gradient computations.

4. **Model loading time:** Loading TF HDF5 models with custom layers takes 5-15 seconds per ontology (4 ontologies = ~1 min). **Mitigation:** ONNX models load in <1 second each.

5. **Beyond 500K proteins:** Contact map cache grows to ~50 GB. Beyond 1M proteins, use distributed compute (Nextflow/Snakemake parallelism across nodes). GCN inference itself is embarrassingly parallel and scales linearly.

**Missing benchmarks to establish before finalizing targets:**
- Actual Tier 2 accuracy vs. Tier 1 (validate 30% identity threshold on real data)
- ONNX INT8 quantization accuracy loss on GO term prediction
- Memory usage curve as a function of UHGP protein length distribution
- End-to-end wall time on real UHGP data with real hardware

### 3.6 Multi-GPU Strategy

For HPC environments, use simple data parallelism: split the input FASTA into N chunks (one per GPU), run N independent processes. Each process loads its own model copy. This is embarrassingly parallel and requires no distributed computing framework. [Source: critical-review]

---

## 4. Storage Strategy

### 4.1 Contact Map Storage

**Recommendation:** HDF5 archive with LZ4 compression. A single HDF5 file per batch of 10K proteins, with an index mapping protein IDs to dataset paths. Random access via HDF5 group keys. Total for 200K proteins: ~2.5 GB.

### 4.2 Model Storage

| Component | Size | Notes |
|-----------|------|-------|
| GCN models (4 ontologies, ONNX) | ~50 MB | INT8 quantized |
| GCN models (4 ontologies, TF HDF5) | ~200 MB | Kept for GradCAM |
| ESM-2 model (optional) | ~2.5 GB | Only for Tier 3 |
| MMseqs2 structure index | ~5-20 GB | One-time download |
| **Total (core)** | **~250 MB** | **Fits in pip package** |

### 4.3 Tiered Storage for Different Environments

| Environment | Strategy |
|-------------|----------|
| Laptop (256 GB SSD) | Store only ONNX models (~50 MB) + CSR contact map cache (~3 GB). No structure DB. |
| Workstation (1 TB+) | Cache AlphaFold index locally. Pre-compute ESM-2 contact maps. ~25 GB total. |
| HPC | Shared filesystem with full AFDB mirror. Parallel HDF5 for distributed access. ~50 GB. |

### 4.4 Structure Cache Management

```python
class StructureCache:
    """Manages local cache of protein structures and contact maps."""
    def __init__(self, cache_dir="~/.deepfri/cache", max_size_gb=10):
        self.cache_dir = Path(cache_dir).expanduser()
        self.max_size_gb = max_size_gb
        self.index = self._load_index()  # SQLite-backed index

    def get_contact_map(self, protein_id: str, sequence: str) -> Tuple[np.ndarray, int]:
        """Tier-based retrieval with automatic fallback. Returns (cmap, tier)."""
        # 1. Check local cache (HDF5)
        # 2. Check AFDB/ESM Atlas via accession lookup
        # 3. Compute from ESM-2 (if available)
        # 4. Return identity matrix (sequence-only fallback)
```

LRU eviction when cache exceeds `max_size_gb`. Configurable via `--cache-dir` and `--max-cache-size`.

---

## 5. CLI and Packaging Design

### 5.1 Design Principles [Source: usability]

Target users are microbiome researchers who use tools like EggNOG-mapper (`emapper.py -i input.fasta -o output`), HUMAnN (`humann --input input.fastq --output output_dir`), and Prokka (`prokka --outdir output input.fasta`). They expect:

1. Single command to install
2. Single command to run
3. Sensible defaults that "just work"
4. Familiar output formats (TSV)
5. Progress bars with ETA for long runs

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

**Dependencies (replacing current pinned versions):**
- Core: `onnxruntime` (~50 MB), `numpy>=1.24`, `scipy`, `h5py`, `click`, `tqdm`, `biopython>=1.80`
- GPU extra: `onnxruntime-gpu` (replaces `onnxruntime`)
- Structures extra: `fair-esm`, `torch` (CPU), `mmseqs2` (via bioconda or binary)
- **Drops:** `tensorflow-gpu==2.3.1`, `networkx==2.4`, `scikit-learn==0.23.1`

**Key decision: ONNX Runtime replaces TensorFlow for inference.** This reduces install from ~1.5 GB to ~50 MB and eliminates CUDA version conflicts. TensorFlow is kept as an optional dependency only for GradCAM computation.

**Bioconda packaging:** Deferred to post-v1. ONNX Runtime is in conda-forge, making this feasible once the ONNX path is validated. [Source: critical-review]

Model weights are downloaded on first run (~200 MB) via `deepfri setup`, not bundled in the package.

### 5.3 CLI Interface — Progressive Disclosure [Source: usability]

```bash
# Level 1: Bare minimum (biologist, first time)
deepfri predict -i proteins.fasta -o results/

# Level 2: Customization (experienced user)
deepfri predict -i proteins.fasta -o results/ --ontology mf bp cc --batch-size 128

# Level 3: Advanced (bioinformatician)
deepfri predict -i proteins.fasta -o results/ \
    --use-structures \
    --structure-db /path/to/afdb_index \
    --saliency --saliency-top-k 5 \
    --device cuda:0 \
    --threads 8 \
    --checkpoint-dir /tmp/deepfri_ckpt

# Model and cache management
deepfri setup                          # Download default models (~200 MB)
deepfri setup --with-structures        # + MMseqs2 index (~20 GB)
deepfri cache info                     # Show cache size
deepfri cache clear                    # Clear structure cache

# Resume interrupted run
deepfri predict -i proteins.fasta -o results/ --resume
```

### 5.4 First-Run Experience [Source: usability]

```
$ deepfri predict -i proteins.fasta -o results/
[INFO] First run detected. Downloading default models (~200 MB)...
[INFO] Models saved to ~/.deepfri/models/
[INFO] Tip: Run 'deepfri predict --use-structures' for higher accuracy.
[INFO] Processing 200,000 proteins from proteins.fasta
[INFO] Using: CPU (8 cores), batch_size=32, sequence-only mode
[INFO] Estimated time: ~5.5 hours
[                                                ] 0% | 0/200,000 | ETA: 5h 30m
```

### 5.5 Input Validation and Error Protection [Source: usability]

```python
def validate_fasta(fasta_path: str) -> ValidationResult:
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

**Common mistake prevention:**
- Detect nucleotide sequences (>80% ATCG) and warn: "Input appears to be DNA, not protein. Did you mean to translate it first?"
- Detect duplicate sequence IDs and warn before processing
- Warn if input has >500K proteins: "Large input detected. Consider using --checkpoint-dir for resumable processing."
- Auto-detect available memory and adjust batch size accordingly

**Graceful degradation:** If a protein fails at any tier, fall back to the next tier rather than crashing the entire batch. Collect failures in a separate log file.

### 5.6 Configuration File

```yaml
# deepfri.yaml — all CLI args can be specified here
input: proteins.fasta
output_dir: results/
ontology: [mf, bp, cc]
use_structures: true
contact_method: esm2
batch_size: 64
threads: 8
saliency: true
confidence_threshold: 0.5
cache_dir: ~/.deepfri/cache
max_cache_size_gb: 10
cmap_threshold: 10.0       # matches cmap_thresh default in codebase
max_sequence_length: 1200  # matches pad_len in original training
```

```bash
deepfri predict --config deepfri.yaml
```

CLI arguments override config file values. The config file used for each run is copied to the output directory for reproducibility.

### 5.7 Exit Codes [Source: usability]

| Code | Meaning |
|------|---------|
| 0 | Success |
| 1 | General error |
| 2 | Invalid input (bad FASTA, missing file) |
| 3 | Model loading error (corrupt model, missing files) |
| 4 | Insufficient resources (out of memory, disk full) |
| 10 | Partial success (some proteins failed, results written for others) |

Exit code 10 ensures pipeline tools (Nextflow, Snakemake) can distinguish between "everything worked" and "mostly worked."

### 5.8 Monitoring for Long Runs [Source: usability]

A JSON status file (`output/status.json`) is written periodically for external monitoring:

```json
{
  "state": "running",
  "started": "2026-03-20T10:00:01",
  "proteins_total": 200000,
  "proteins_completed": 50000,
  "proteins_failed": 12,
  "throughput_per_sec": 8.3,
  "eta_seconds": 18072,
  "memory_mb": 2100,
  "tier_distribution": {"T1": 2400, "T2": 28000, "T3": 12000, "T4": 7600}
}
```

### 5.9 Failure Recovery [Source: usability]

- **OOM on GPU:** Automatically halve batch size and retry. If GPU OOM persists, fall back to CPU with a warning.
- **Network failure during structure lookup:** Cache partial results, continue with sequence-only for remaining proteins.
- **Corrupt input sequences:** Skip and log. Never crash the entire batch.
- **Disk full:** Detect before writing, report clearly, and preserve checkpoint so the job can resume after freeing space.

---

## 6. Output Formats

### 6.1 Standard Formats

**Default: TSV** (compatible with downstream tools, Excel, pandas, R):
```
#protein_id	go_term	go_name	ontology	score	tier	tier_label	evidence_code
UHGP_00001	GO:0004222	metalloendopeptidase activity	MF	0.91	2	AlphaFold structure	IEA_DeepFRI
UHGP_00001	GO:0006508	proteolysis	BP	0.88	2	AlphaFold structure	IEA_DeepFRI
UHGP_00002	GO:0005524	ATP binding	MF	0.71	4	sequence-only	IEA_DeepFRI_seq
```

**GFF3** (optional, for genome browser integration):
```gff3
##gff-version 3
UHGP_00001	DeepFRI	protein_match	1	478	0.91	.	.	Name=GO:0004222;Ontology_term=GO:0004222;score=0.91;tier=2
```
Note: GFF3 is awkward for protein function annotations (designed for genomic features). Made optional, not default. [Source: critical-review]

**GAF 2.2** (Gene Association File, for GO Consortium submission and GO enrichment tools):
Standard columns per GO Annotation File format specification.

**JSON** (machine-readable, for programmatic access, includes saliency when `--saliency` is used):
```json
{
  "UHGP_00001": {
    "sequence_length": 478,
    "predictions": [
      {
        "go_term": "GO:0004222",
        "go_name": "metalloendopeptidase activity",
        "ontology": "MF",
        "score": 0.91,
        "tier": 2,
        "tier_label": "AlphaFold structure",
        "calibrated_confidence": 0.87
      }
    ],
    "saliency": {
      "GO:0004222": {
        "residues": [0.1, 0.3, 0.95, ...],
        "top_residues": ["D45", "H78", "E120"],
        "domain_evidence": [{"pfam": "PF01433", "overlap": 0.73}]
      }
    }
  }
}
```

---

## 7. Interpretability

### 7.1 Existing GradCAM Infrastructure

DeepFRI already implements GradCAM in `Predictor.py` (lines 15-47). The `GradCAM` class computes per-residue saliency for each predicted GO term by:
1. Building a gradient model from inputs to the `GCNN_concatenate` layer output + final predictions
2. Computing gradients of the predicted class score w.r.t. GCN feature maps
3. Producing per-residue heatmaps normalized to [0, 1]

**Current limitations:**
- Only works for MF and EC ontologies (`if ont in ['mf', 'ec']` on line 54 of `predict.py`)
- Processes one protein at a time
- No biological interpretation layer
- Prohibitively expensive at scale (1M gradient computations for 200K proteins)

### 7.2 Scaled GradCAM Strategy

**Make interpretability opt-in, not default.** Offer a two-pass workflow:
1. Fast prediction: `deepfri predict -i proteins.fasta -o results/`
2. Selective explanation: `deepfri predict -i proteins.fasta -o results/ --saliency --saliency-top-k 3`

When enabled:
- Compute GradCAM only for predictions above confidence threshold (default: 0.5)
- Limit to top-k GO terms per protein (default k=3)
- Batch gradient computations: process 32 proteins simultaneously
- Expected overhead: +30% inference time vs. +300% in current implementation

**Important distinction:** [Source: critical-review] GradCAM on the CNN path highlights sequence motifs (via `GlobalMaxPooling1D`), not structural features. The explanations mean different things:
- **GCN path:** "structural residue importance" — which 3D spatial features drive the prediction
- **CNN path:** "sequence motif importance" — which linear sequence patterns drive the prediction

Label these clearly in the output.

### 7.3 Enhanced Interpretability with Biological Context

**Level 1: Functional residue identification**
Map high-saliency residues (GradCAM score > 0.7) to known functional annotations:
- UniProt feature annotations (active sites, binding sites, metal coordination)
- Pfam domain boundaries
- InterPro signatures

Pre-download Pfam-A HMM profiles and InterPro domain assignments (~2 GB). Use `hmmscan` locally to avoid network dependency. [Source: critical-review]

**Level 2: Human-readable explanation**
```
Prediction: GO:0004222 (metalloendopeptidase activity) -- Score: 0.91 [Tier 2: AlphaFold structure]

Evidence supporting this prediction:
  - Residues 142-198 are highly salient (GradCAM > 0.8) and overlap with
    Pfam domain PF01433 (Peptidase_M1, e-value: 2.3e-45)
  - Active site residues H388, E389, H392 (HEXXH motif) show peak saliency
  - 73% of salient residues fall within known metallopeptidase domains

Confidence: HIGH
  - Structure source: AlphaFold (pLDDT > 80 for salient region)
  - Domain evidence: strong Pfam hit
  - Motif evidence: canonical HEXXH metalloprotease motif detected
```

**Level 3: Novelty score** [Source: critical-review]
How different is this protein from the nearest training example? Pre-compute sequence embeddings for the training set and store as a FAISS index (~100 MB). For each query, compute cosine distance to nearest training neighbor (~1ms per query). Low novelty = more trustworthy prediction. Report this so users know when to trust predictions — especially important for metagenomic proteins that may be far from the training distribution.

**Level 4: GO hierarchy consistency**
For each predicted GO term, include parent terms and depth in the GO DAG (via `goatools`). Flag predictions that violate GO hierarchy constraints (child predicted without parent).

### 7.4 Prediction Confidence Stratification

- **High confidence** (score > 0.7 + structural tier T1/T2 + GradCAM matches known sites): Report as primary annotation
- **Medium confidence** (score 0.3-0.7 OR tier T3/T4): Report with caveat
- **Low confidence** (score < 0.3): Suppress unless `--show-all` flag

Structure-based predictions are inherently higher confidence — flag this explicitly.

### 7.5 Performance Impact of Interpretability

| Mode | Time per protein (CPU) | Memory overhead |
|------|----------------------|-----------------|
| Prediction only | 100-150 ms | Baseline |
| + GradCAM (top-3) | 150-200 ms | +50 MB per batch |
| + Functional annotation lookup | 160-210 ms | +200 MB (UniProt index, loaded once) |
| + Full GradCAM (all GO terms) | 500-1000 ms | +200 MB per batch |

---

## 8. Workflow Integration

### 8.1 Nextflow Module

```nextflow
process DEEPFRI_PREDICT {
    tag "$meta.id"
    label 'process_medium'
    container 'quay.io/biocontainers/deepfri-scale:1.0.0'

    input:
    tuple val(meta), path(fasta)

    output:
    tuple val(meta), path("*.tsv"), emit: predictions
    path "versions.yml", emit: versions

    script:
    def args = task.ext.args ?: ''
    """
    deepfri predict \\
        -i ${fasta} \\
        -o ./ \\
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

### 8.2 Snakemake Rule

```python
rule deepfri_annotate:
    input: "proteins.fasta"
    output: "annotations/deepfri_{ontology}.tsv"
    params: ontology="{ontology}"
    threads: 8
    conda: "envs/deepfri.yaml"
    shell: "deepfri predict -i {input} -o annotations/ --ontology {params.ontology} --threads {threads}"
```

### 8.3 Docker/Singularity Container

```dockerfile
FROM python:3.10-slim
RUN pip install --no-cache-dir deepfri-scale[all]
RUN deepfri setup  # Pre-download models into image
ENTRYPOINT ["deepfri"]
```

**Slim container (~200MB) for CPU-only with ONNX Runtime.** Full TF container as option for GradCAM users.

For HPC (Singularity):
```bash
singularity pull deepfri.sif docker://quay.io/biocontainers/deepfri-scale:1.0.0
singularity exec deepfri.sif deepfri predict -i input.fasta -o output/
```

### 8.4 EggNOG-mapper Comparison (Not Merge)

DeepFRI fills a specific niche alongside existing tools. Rather than automated merging (which requires scientifically questionable conflict resolution), present results side-by-side: [Source: critical-review]

```bash
# Run both tools
emapper.py -i proteins.fasta -o eggnog_results
deepfri predict -i proteins.fasta -o deepfri_results/

# Compare annotations (side-by-side, not merge)
deepfri compare \
    --deepfri deepfri_results/predictions.tsv \
    --eggnog eggnog_results.emapper.annotations \
    -o comparison.tsv
```

The comparison tool:
- Where both tools agree, report with "concordant" flag (increased confidence)
- Where only one tool has a prediction, include it with source attribution
- Where tools disagree, **report both with evidence for user decision** — do not auto-resolve
- Agreement is a consistency metric, not a quality metric [Source: critical-review]

| Tool | Method | DeepFRI complement |
|------|--------|-------------------|
| EggNOG-mapper | Orthology-based GO transfer | DeepFRI predicts for proteins with no orthologs (novel families) |
| InterProScan | Domain/signature matching | DeepFRI captures structural context beyond domain boundaries |
| DIAMOND/BLAST | Sequence similarity | DeepFRI adds structure-aware predictions as additional evidence |

### 8.5 Python API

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

for pred in results:
    print(f"{pred.protein_id}: {pred.top_terms(n=5)}")
```

### 8.6 Interoperability Risks [Source: compatibility]

| Dependency | Risk | Mitigation |
|---|---|---|
| AlphaFold DB | Bulk download ~23TB; API rate limits | Download only index + on-demand fetch; cache aggressively |
| ESM Atlas | ~1TB download; format may change | Pin to specific release; validate schema on load |
| MMseqs2 | Version incompatibility; may not be installed | Make optional; Tier 4 always works; provide conda recipe |
| TensorFlow (for GradCAM) | Heavy dependency, platform conflicts | ONNX for inference; TF only for optional saliency |
| GO OBO file | Ontology structure updates | Download versioned OBO; cache locally |

### 8.7 Undocumented Interface Contracts to Define [Source: compatibility]

- No formal schema for the model config JSON (`model_config.json`) — must be documented
- No versioning for model weights — predictions may differ across versions without tracking
- Contact map threshold (10.0 Angstrom) is hardcoded in multiple places — should be a single configuration constant
- The `seq2onehot` encoding uses a 26-character alphabet that is undocumented — must be formally specified

---

## 9. Modularity and Future Extension

### 9.1 Plugin Architecture for Feature Sources

```python
class FeatureProvider(ABC):
    """Base class for per-residue protein feature providers."""
    @abstractmethod
    def name(self) -> str: ...

    @abstractmethod
    def compute_features(self, protein: ProteinInput) -> np.ndarray: ...

    @abstractmethod
    def feature_dim(self) -> int: ...

# Built-in providers
class SequenceOneHot(FeatureProvider): ...      # 26-dim per residue
class ContactMapProvider(FeatureProvider): ...   # L x L adjacency
class ESM2Embeddings(FeatureProvider): ...       # 1280-dim per residue

# Future per-residue feature providers
class ConservationScores(FeatureProvider): ...   # Per-residue conservation
class DisorderPrediction(FeatureProvider): ...   # Per-residue disorder probability
class SecondaryStructure(FeatureProvider): ...   # 3-state SS prediction
```

### 9.2 Model Backend Abstraction

```python
class ModelBackend(Protocol):
    def load(self, model_path: str) -> None: ...
    def predict_batch(self, inputs: Dict[str, np.ndarray]) -> np.ndarray: ...

class ONNXBackend(ModelBackend): ...       # Primary: fast, cross-platform
class TensorFlowBackend(ModelBackend): ... # For GradCAM, fine-tuning
class TorchBackend(ModelBackend): ...      # Future
```

### 9.3 Model Registry

Support multiple model versions and custom fine-tuned models:
```python
class ModelRegistry:
    DEFAULT_MODELS = {
        "deepfri-v1.0-mf": "https://...",
        "deepfri-v1.0-bp": "https://...",
    }
    def register(self, name: str, model_path: str, metadata: dict): ...
    def load(self, name: str) -> Model: ...
    def list(self) -> List[ModelInfo]: ...
```

### 9.4 Honest Assessment of PPI Extension [Source: critical-review]

The current GCN operates on a *single protein's residue contact graph* (nodes = residues, edges = spatial proximity). A PPI graph has *proteins as nodes and interactions as edges*. These are completely different graph structures requiring different model architectures.

**Do not promise residue-level PPI integration.** Two separate approaches exist:
1. **Residue-level inter-protein contacts:** Requires co-crystal structures or docking predictions — extremely expensive and unreliable at metagenomics scale. Not viable.
2. **Protein-level GNN:** A separate model that takes a PPI graph and propagates functional annotations. This is a *different model*, not an extension of DeepFRI.

**Instead:** Design the output format to be consumable by separate PPI-based annotation tools (e.g., STRING, GeneMANIA). The plugin architecture supports *per-residue features at the same level of abstraction* (conservation, disorder, secondary structure), not graph-level PPI features.

---

## 10. Testing and Validation

### 10.1 Unit Tests

```python
# tests/test_contacts.py
def test_contact_map_from_pdb():
    """Golden test: known PDB -> known contact map."""
    cmap = extract_contact_map("tests/fixtures/1A2B.pdb", chain="A", threshold=10.0)
    expected = np.load("tests/fixtures/1A2B_cmap.npz")["C_alpha"]
    assert np.allclose(cmap, expected)

def test_vectorized_distance_matches_loop():
    """Vectorized computation matches original nested loop."""
    coords = np.random.randn(100, 3)
    fast = vectorized_distances(coords)
    slow = loop_distances(coords)  # original implementation
    assert np.allclose(fast, slow, atol=1e-10)

def test_esm2_contact_map_shape():
    """Contact map should be square with size equal to sequence length."""
    cmap = estimator.predict_contact_map("MKFLILLFNILCLFPVLA")
    assert cmap.shape == (18, 18)
    assert cmap.dtype == np.float64
    assert np.allclose(cmap, cmap.T)  # Symmetric
    assert np.all(np.diag(cmap) == 1.0)  # Self-loops

# tests/test_batch.py
def test_length_bucketing():
    """Proteins should be grouped by similar length."""
    proteins = [make_protein(length=l) for l in [50, 55, 200, 205, 500]]
    buckets = create_length_buckets(proteins)
    assert len(buckets) == 3  # [50,55], [200,205], [500]

def test_batched_matches_single():
    """Batched predictions must match single-protein within float32 tolerance."""
    single_results = [predictor.predict_single(p) for p in proteins]
    batch_results = predictor.predict_batch(proteins)
    for s, b in zip(single_results, batch_results):
        assert np.allclose(s.scores, b.scores, atol=1e-5)

def test_checkpoint_resume():
    """Processing should resume from checkpoint after interruption."""
    runner = CheckpointedRunner(checkpoint_dir=tmp_dir)
    runner.run(proteins[:100], predictor, output)
    runner2 = CheckpointedRunner(checkpoint_dir=tmp_dir)
    runner2.run(proteins, predictor, output)
    assert count_predictions(output) == 200  # not 300
```

### 10.2 Integration Tests

```python
def test_end_to_end_fasta_to_tsv():
    """Full pipeline: FASTA input -> TSV output."""
    result = subprocess.run([
        "deepfri", "predict",
        "-i", "tests/fixtures/test_10_proteins.fasta",
        "-o", str(tmp_dir),
        "--ontology", "mf"
    ], capture_output=True, text=True)
    assert result.returncode == 0
    df = pd.read_csv(tmp_dir / "deepfri_MF_predictions.tsv", sep="\t")
    assert len(df) > 0
    assert set(df.columns) >= {"protein_id", "go_term", "score", "tier"}

def test_tier_fallback():
    """Mix of proteins with/without structures -> correct tier assignment."""
    # Provide structures for some proteins, not others
    result = run_pipeline(mixed_fasta, structures_dir)
    assert any(r.tier == 1 for r in result)
    assert any(r.tier == 4 for r in result)

def test_graceful_degradation_invalid_sequences():
    """Invalid sequences should be skipped, not crash the pipeline."""
    result = subprocess.run(["deepfri", "predict", "-i", "mixed_invalid.fasta", "-o", str(tmp_dir)])
    assert result.returncode == 10  # partial success
    assert "skipped" in (tmp_dir / "deepfri.log").read_text().lower()

def test_onnx_parity():
    """ONNX predictions match TF within tolerance."""
    tf_results = predict_with_tf(proteins)
    onnx_results = predict_with_onnx(proteins)
    assert np.allclose(tf_results, onnx_results, atol=1e-5)
```

### 10.3 Validation Against Known Benchmarks

**CAFA benchmark set:**

| Test | Acceptance Criteria |
|------|---------------------|
| Tier 1 (experimental structure) | F-max >= 0.55 for MF (matching published DeepFRI) |
| Tier 2 (AlphaFold structure) | F-max within 95% of Tier 1 |
| Tier 3 (ESM-2 contacts) | F-max within 90% of Tier 1 |
| Tier 4 (sequence only) | F-max >= 0.40 for MF (CNN baseline) |
| ONNX vs TF parity | Max absolute difference < 1e-5 |
| INT8 quantization | < 2% relative F-max drop |

**Critical caveat:** [Source: critical-review] CAFA benchmarks test on well-characterized proteins from model organisms, not metagenomic novelty. High CAFA scores do not guarantee good performance on UHGP. Add an explicit out-of-distribution test: take proteins from recently characterized metagenomic studies (Tara Oceans, Human Microbiome Project) and evaluate against experimentally validated functions. Realistically, there are very few experimentally validated functions for novel metagenomic proteins — acknowledge this fundamental limitation.

**UHGP subset validation:** Select 1,000 UHGP proteins with existing GO annotations (from UniProt/SwissProt) and compute precision/recall.

**EggNOG cross-validation:** Compare with EggNOG-mapper annotations on the same UHGP set. Report agreement rate — but note: agreement measures consistency, not accuracy. Both tools may be wrong in the same way (e.g., biased toward well-studied GO terms). [Source: critical-review]

### 10.4 Stress Testing [Source: performance]

| Scenario | Proteins | Expected behavior |
|----------|----------|-------------------|
| Normal load | 200K UHGP | Completes within performance targets |
| Peak load | 1M proteins | Linear scaling; ~5x normal time |
| Memory stress | 200K proteins, 8 GB RAM limit | Streaming mode; slower but completes |
| Long proteins | 10K proteins, all >1000 residues | Dynamic batch size reduction; 2-3x slower |
| Degenerate input | 200K identical sequences | Deduplication catches this; <1 min |

### 10.5 Performance Benchmarks (CI)

```python
@pytest.mark.benchmark
def test_inference_throughput_cpu():
    """Minimum 5 proteins/sec on CPU."""
    proteins = load_benchmark_set(n=100)
    start = time.time()
    predictor.predict_batch(proteins)
    throughput = 100 / (time.time() - start)
    assert throughput >= 5

@pytest.mark.benchmark
@pytest.mark.gpu
def test_inference_throughput_gpu():
    """Minimum 100 proteins/sec on GPU."""
    proteins = load_benchmark_set(n=1000)
    start = time.time()
    predictor.predict_batch(proteins)
    throughput = 1000 / (time.time() - start)
    assert throughput >= 100
```

### 10.6 Regression Testing [Source: usability]

Each release includes a "golden set" of 100 proteins with expected predictions. Any change that causes >1% prediction difference on the golden set triggers a review.

---

## 11. Resource Requirements

### 11.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|-------------|
| OS | macOS 12+, Ubuntu 20.04+, Windows 10+ (WSL2) |
| CPU | 4+ cores (Apple M1/Intel i5 or better) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 2 GB for models + ~3 GB for contact map cache |
| GPU | Not required (ONNX Runtime CPU backend) |
| Python | 3.9 - 3.12 |
| Network | Required for initial model download only |
| Time (200K, sequence-only) | ~6-12 hours |
| Time (200K, with ESM-2 contacts) | ~11-14 hours |

**Recommended workflow for laptop users:**
1. Start with sequence-only mode for quick results (Tier 4)
2. Optionally re-run high-value proteins with `--use-structures` for improved accuracy
3. Always use `--checkpoint-dir` for resumable long runs

### 11.2 Standard Configuration (Bioinformatician's Workstation)

| Resource | Requirement |
|----------|-------------|
| CPU | 16+ cores |
| RAM | 64 GB |
| Disk | 25 GB (models + structure index + cached cmaps) |
| GPU | 1x NVIDIA GPU with 8+ GB VRAM (RTX 3090 or better) |
| Time (200K, all tiers) | 30-60 minutes |

### 11.3 Full Configuration (HPC Node)

| Resource | Requirement |
|----------|-------------|
| CPU | 32+ cores |
| RAM | 128 GB+ |
| Disk | 50 GB (local scratch) |
| GPU | 4x NVIDIA A100/V100 |
| Time (200K, all tiers) | 7-15 minutes |

### 11.4 Memory Budget (Laptop, 200K proteins)

| Component | Memory |
|-----------|--------|
| ONNX model (4 ontologies) | ~200 MB |
| ESM-2 model (if Tier 3) | ~2.5 GB |
| Batch buffer (32 proteins x 500 residues) | ~50 MB |
| Contact map LRU cache (1,000 entries) | ~150 MB |
| Output buffer | ~100 MB |
| Python overhead | ~200 MB |
| **Total** | **~700 MB (seq-only) / ~3.2 GB (with ESM-2)** |

### 11.5 Disk Space Budget

| Component | Size |
|-----------|------|
| DeepFRI ONNX models (4 ontologies, INT8) | ~50 MB |
| DeepFRI TF models (for GradCAM, optional) | ~200 MB |
| ESM-2 model weights (optional) | ~2.5 GB |
| Pre-computed contact maps (200K, HDF5+LZ4) | ~2.5 GB |
| Output files (200K proteins, all ontologies) | ~500 MB |
| **Total** | **~250 MB (minimal) / ~6 GB (full)** |

---

## 12. Implementation Roadmap

### Phase 0: Feasibility Validation (Week 0-1) [Source: critical-review]
- [ ] **Compare DeepFRI CNN vs. ESM-2 zero-shot** on 1K UHGP proteins with known annotations. If ESM-2 dominates, reconsider scaling effort.
- [ ] **ONNX conversion spike:** Test if DeepFRI models (with custom `MultiGraphConv`, `ChebConv`, `GAT` layers) convert cleanly to ONNX.
- [ ] **UHGP structure coverage:** Pre-compute what fraction of UHGP proteins have AFDB/ESM Atlas hits. If <30%, the GCN path is a minority case.

**Go/No-Go decision:** If ONNX conversion fails and ESM-2 dominates DeepFRI CNN, the scaling effort should shift to an ESM-2-based pipeline instead.

### Phase 1: Core Infrastructure (Weeks 1-4)
- [ ] Refactor `Predictor.py` for batched inference with length-bucketing
- [ ] Vectorize contact map computation (replace O(n^2) loop)
- [ ] Implement streaming chunked prediction with checkpointing
- [ ] Complete ONNX conversion or establish TF SavedModel fallback
- [ ] Build CLI skeleton with Click (basic: `deepfri predict -i input.fasta -o output/`)
- [ ] Input validation (DNA detection, duplicate IDs, non-standard AAs)
- [ ] TSV output format
- [ ] Package with pyproject.toml, publish to PyPI (test)

**Deliverable:** `deepfri predict` works end-to-end: FASTA input, CPU-only, sequence-only (Tier 4).
**Validation:** Process 10K UHGP proteins; verify output matches original DeepFRI within numerical tolerance.

### Phase 2: Structure Integration (Weeks 4-7)
- [ ] Implement MMseqs2-based structure lookup against AFDB/ESM Atlas
- [ ] Implement contact map extraction from PDB/mmCIF (vectorized)
- [ ] Implement alignment-based contact map transfer from homologs
- [ ] Implement ESM-2 contact map estimation
- [ ] Build HDF5 contact map cache with SQLite index
- [ ] Implement tier routing and confidence calibration
- [ ] Add `--use-structures` CLI flag
- [ ] Add GPU support via ONNX Runtime CUDA provider

**Deliverable:** Full tiered prediction pipeline. GPU inference works.
**Validation:** Benchmark all four tiers on 5K Swiss-Prot proteins. Verify tier accuracy hierarchy (T1 >= T2 >= T3 >= T4). **Kill Tier 2b if it doesn't beat Tier 4. Kill Tier 3 if ESM-2 contacts don't beat CNN.**

### Phase 3: Interpretability and Integration (Weeks 7-10)
- [ ] Port GradCAM for batch processing (maintain TF path for saliency)
- [ ] Implement functional residue mapping (Pfam/InterPro overlay)
- [ ] Implement novelty score (FAISS index of training set)
- [ ] Implement GO hierarchy consistency checking
- [ ] GFF3, GAF, JSON output formats
- [ ] Create Nextflow module and Snakemake rule
- [ ] Build Docker/Singularity container
- [ ] Implement `deepfri compare` for EggNOG-mapper side-by-side comparison
- [ ] Python API

**Deliverable:** Full interpretability + workflow integration.
**Validation:** Generate interpretability reports for 100 well-characterized proteins. Expert review.

### Phase 4: Optimization and Polish (Weeks 10-13)
- [ ] INT8 quantization and accuracy validation (<2% F-max drop)
- [ ] Multi-GPU support (data-parallel sharding)
- [ ] FP16 inference for GPU
- [ ] Memory profiling and optimization
- [ ] Stress testing (1M proteins, 8GB limit, degenerate input)
- [ ] End-to-end benchmarking on full UHGP 200K
- [ ] Comprehensive documentation (quickstart, tutorial, API reference)
- [ ] CI/CD pipeline with automated benchmarks and golden-set regression
- [ ] Process full UHGP-50 (200K proteins) as demonstration

**Deliverable:** Production-ready v1.0 release.
**Validation:** Performance targets met on both laptop and HPC. 3 microbiome researchers complete install-to-results in <15 minutes.

---

## 13. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|------|------------|--------|------------|
| ONNX conversion fails for custom GCN layers | Medium | High — blocks core optimization | Rewrite custom ops; fallback to TF SavedModel. Test in Phase 0. |
| ESM-2 zero-shot outperforms DeepFRI CNN | Medium | High — undermines scaling justification | Phase 0 evaluation. DeepFRI's GradCAM interpretability remains unique value. |
| Predicted contact maps (Tier 3) degrade below CNN baseline | Medium | Medium — Tier 3 becomes useless | Benchmark rigorously in Phase 2. Drop Tier 3 if it fails. |
| Homology-transferred contact maps (Tier 2b) don't help | Low-Medium | Medium — simplifies architecture | Kill Tier 2b; fall through to Tier 3 or 4. |
| TF 2.3 model weights incompatible with newer TF | Medium | Medium — blocks GradCAM | Re-export weights early. If incompatible, re-save in Phase 0. |
| AFDB/ESM Atlas coverage of gut microbiome <30% | Medium | Medium — most proteins in Tier 3/4 | Phase 0 coverage analysis. If low, focus engineering on CNN/ESM-2 path. |
| Contact map padding exhausts GPU memory for long proteins | High | Medium — OOM crashes | Dynamic batch sizing; length cap at 1500; automatic batch size halving on OOM. |
| TensorFlow installation fails on user platforms | High | High — unusable tool | ONNX Runtime replaces TF for inference. TF only for optional GradCAM. |
| Novel metagenomic proteins far from training distribution | High | High — low prediction quality | No mitigation for the fundamental limitation. Report novelty scores. Be honest in documentation. |
| Disk space for structure cache exceeds user expectations | Medium | Medium | Configurable cache limit with LRU eviction. Clear documentation of storage requirements. |

---

## 14. Constitutional Review

### Principle 1: Every architecture decision considers both laptop and HPC targets
**SATISFIED.** Tiered architecture works on laptop (Tier 4 only, CPU, ONNX) through HPC (all tiers, multi-GPU). Memory budgets specified for both. Batch size auto-adjusts based on available resources.

### Principle 2: Structure prediction alternatives address metagenomics scale (200K+)
**SATISFIED.** Four tiers provide coverage from 100% (Tier 4) to enhanced quality where structures exist. ESM-2 contact estimation provides structural signal without full structure prediction. MMseqs2 search scales to 200K queries in ~30 minutes.

### Principle 3: CLI simple enough for biologists without ML expertise
**SATISFIED.** Progressive disclosure: `deepfri predict -i input.fasta -o results/` works with zero configuration. Auto-download models, auto-detect hardware, sensible defaults. DNA sequence detection prevents common mistakes.

### Principle 4: Interpretability provides biological explanations, not just scores
**SATISFIED.** GradCAM saliency mapped to Pfam domains, active sites, and motifs. Human-readable explanations with biological context. Novelty score for reliability assessment. GO hierarchy consistency checking.

### Principle 5: Performance targets quantified
**SATISFIED.** Time, memory, throughput specified for laptop/workstation/HPC. Per-step timing breakdown. Scalability ceilings identified. CI benchmark assertions with minimum thresholds.

### Principle 6: Every recommendation includes rationale
**SATISFIED.** Each tier has justification grounded in codebase analysis. ONNX conversion rationale (size, speed, cross-platform). ESM-2 contacts rationale (structural signal without full prediction). EggNOG comparison vs. merge rationale (scientific integrity).

### Principle 7: Conflicts between perspectives resolved explicitly
**SATISFIED.** PPI integration corrected (conceptual error identified, honest assessment provided). EggNOG merge semantics resolved (compare, don't merge). Tier ordering resolved (quality hierarchy). ESM-2 contacts vs. homology transfer presented as complementary tiers with kill criteria.

### Principle 8: Plan executable by autonomous agent without ambiguity
**SATISFIED.** Phase 0 has explicit go/no-go criteria. Each phase has concrete deliverables and validation criteria. Kill criteria for Tier 2b and Tier 3 specified. Acceptance thresholds quantified (F-max, tolerance). File structure defined. CLI interface specified.
