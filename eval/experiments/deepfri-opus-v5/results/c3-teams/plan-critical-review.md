# Plan

## Scalability Plan for DeepFRI at Metagenomics Scale — Critical Review Edition

### Executive Summary

This plan scales DeepFRI from single-protein analysis to 200K+ protein annotation of the UHGP catalog. The core strategy is: (1) avoid de novo structure prediction entirely by using sequence-based homology to retrieve pre-computed contact maps from structure databases, falling back to sequence-only (CNN) mode; (2) rewrite the inference pipeline for batch processing with memory-efficient data loading; (3) wrap everything in a pip-installable CLI. Every section includes a devil's advocate critique identifying where the proposed approach is weakest.

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 The Problem in Detail

The GCN model in `DeepFRI.py` takes two inputs: `input_cmap` (adjacency matrix, shape `[None, None]`) and `input_seq` (one-hot encoded sequence, shape `[None, 26]`). The `Predictor._load_cmap()` method loads structures only from `.pdb`, `.pdb.gz`, or `.npz` files. For 200K UHGP proteins — mostly novel microbial proteins — the vast majority will lack experimentally determined or AlphaFold-predicted structures.

### 1.2 Proposed Strategy: Three-Tier Structure Resolution

**Tier 1: Direct structure lookup (~30-40% of proteins)**
- Search query sequences against the AlphaFold Protein Structure Database (AFDB, ~215M entries) and PDB using MMseqs2 with high identity threshold (≥90% sequence identity, ≥80% coverage).
- For hits: download the pre-computed structure, compute contact map, feed to GCN model.
- Why MMseqs2 over BLAST: 100-1000x faster, critical at 200K scale. Searching AFDB takes seconds per query vs. minutes for BLAST.

**Tier 2: Homology-based contact map transfer (~30-40% of proteins)**
- For proteins with moderate sequence identity hits (50-90%) in AFDB/PDB/SWISS-MODEL Repository: use the homolog's structure as a template.
- Generate contact map from the template structure, aligned to the query sequence using the MMseqs2 alignment.
- Residues in the query that have no template coverage receive zero entries in the contact map (effectively treating them as isolated nodes in the graph).
- This is the key scalability insight: the GCN architecture in DeepFRI is robust to imperfect contact maps because (a) the model already has an LSTM language model branch that encodes sequence information independently, and (b) the graph convolution layers propagate information from connected residues, so partial maps still provide useful structural context.

**Tier 3: Sequence-only CNN fallback (~20-30% of proteins)**
- The codebase already supports a `NoGraphConv` mode and a separate CNN model (`DeepCNN.py`). The `predict.py` script routes to CNN when `--seq` or `--fasta_fn` is used instead of structure inputs.
- For proteins with no structural homologs (identity <50%), use the sequence-only model.
- Output predictions are flagged with a `structure_source` field: `"experimental"`, `"afdb_direct"`, `"homology_transfer"`, or `"sequence_only"` — so users know the evidence basis.

### 1.3 Implementation: Structure Resolution Pipeline

```
Input FASTA (200K sequences)
    │
    ▼
MMseqs2 search against AFDB + PDB (clustered DB)
    │
    ├── ≥90% identity → Tier 1: Direct structure fetch
    ├── 50-90% identity → Tier 2: Homology contact map transfer
    └── <50% identity → Tier 3: Sequence-only CNN
    │
    ▼
Contact map computation (batch, parallel)
    │
    ▼
DeepFRI GCN/CNN inference (batched)
```

### 1.4 Devil's Advocate Critique

**Weakness 1: The 50% identity threshold for homology transfer is arbitrary.** Contact map accuracy degrades non-linearly with sequence divergence. At 50% identity, secondary structure is usually conserved but loop regions and domain orientations can differ dramatically. The transferred contact map may introduce systematic errors that the GCN interprets as real structural features. *Mitigation*: Validate empirically on a held-out set of proteins with known structures — measure GCN prediction accuracy as a function of template identity. Publish the calibration curve. If the curve shows sharp accuracy drops below 70% identity, raise the threshold and route more proteins to Tier 3.

**Weakness 2: The sequence-only CNN is substantially less accurate than the GCN.** The DeepFRI paper reports ~5-15% lower AUPR for CNN vs. GCN depending on ontology. For the 20-30% of proteins falling to Tier 3, predictions will be noticeably weaker. *Mitigation*: Be transparent — flag these predictions with lower confidence and encourage users to prioritize Tier 1/2 results. Consider training an improved sequence-only model using protein language model embeddings (ESM-2) as features instead of 26-dim one-hot encoding.

**Weakness 3: AFDB coverage of gut microbial proteins may be lower than assumed.** AFDB v4 covers UniProt Reference Proteomes, but UHGP contains many proteins from uncultured organisms not in UniProt. The actual Tier 1 hit rate could be 15% rather than 30-40%. *Mitigation*: Run the actual MMseqs2 search early in the project to measure empirical hit rates before committing to the architecture. If hit rates are low, the system still works — more proteins just route to Tier 2/3.

**Weakness 4: Homology transfer assumes the template alignment is correct.** MMseqs2 alignments are fast but can be incorrect in low-complexity regions or around insertions/deletions. Incorrect alignments produce garbage contact maps. *Mitigation*: Filter alignments by E-value (<1e-10) and alignment quality metrics. For multi-domain proteins, consider per-domain alignment using Pfam domain boundaries.

---

## 2. Strategies for Leveraging Structures for Novel Microbial Targets

### 2.1 Pre-compute a Structure Database Index

Rather than predicting structures de novo, build a searchable index of all existing structures:

1. **Download AFDB clustered at 50% identity** (~2.3M representative structures, ~700 GB compressed). Extract C-alpha distance matrices and store as compressed `.npz` files.
2. **Download SWISS-MODEL Repository** homology models (~1M models). Extract contact maps.
3. **Build an MMseqs2 database** from the sequences of all indexed structures.
4. **Pre-compute contact maps** for the entire structure index in `.npz` format (C-alpha distance matrix + sequence). Store in a flat-file directory structure indexed by cluster ID.

This transforms the problem from "predict structures" to "search structures" — a database lookup problem that scales linearly with query count.

### 2.2 Contact Map Storage Format

Current format in the codebase (`_load_cmap` in `Predictor.py`):
- `.npz` files with `C_alpha` distance matrix (dense, float64) and `seqres` string.
- For a 300-residue protein: 300×300×8 bytes = 720 KB per protein. For 200K proteins: ~144 GB.

**Proposed optimization:**
- Store contact maps as **sparse binary matrices** (threshold at 10Å during storage, not at load time). A typical 300-residue protein has ~5% non-zero entries in its contact map. Sparse storage: ~45 KB per protein → ~9 GB for 200K proteins.
- Use `scipy.sparse.save_npz` format (CSR compressed). Modify `_load_cmap` to handle sparse input.
- Keep the distance matrix available as an option for users who want to experiment with different thresholds, but default to pre-thresholded sparse maps.

### 2.3 Devil's Advocate Critique

**Weakness 1: The 700 GB AFDB download is a major barrier for the "biologist's laptop" use case.** Even the clustered version is enormous. *Mitigation*: Offer tiered database sizes — "lite" (PDB only, ~5 GB), "standard" (AFDB representatives, ~50 GB of contact maps only — no full structures), "full" (everything). The CLI `install` command handles downloads with resume support. For the UHGP use case specifically, pre-compute a UHGP-specific structure index (~10 GB) that ships as a downloadable artifact.

**Weakness 2: Sparse contact map storage assumes a fixed 10Å threshold.** If users want 8Å or 12Å, they need the full distance matrix. But the GCN model was trained with `cmap_thresh=10.0` (hardcoded in training data preparation), so alternative thresholds would require retraining anyway. This is an acceptable constraint.

**Weakness 3: Pre-computing structure databases duplicates effort already done by tools like Foldseek.** Foldseek already provides structural alignment and search at scale. Consider using Foldseek's 3Di alphabet for structural similarity search instead of MMseqs2 sequence search. *Counter-argument*: Foldseek searches require query structures, creating a chicken-and-egg problem for proteins without structures. Sequence-based search with MMseqs2 is the correct first step; Foldseek could be used as a secondary filter for Tier 2 to improve contact map transfer quality.

---

## 3. Inference Optimization for 200K+ Proteins

### 3.1 Bottleneck Analysis

Current inference in `Predictor.py` is single-protein, sequential:
```python
# From predict_from_PDB_dir (line 142-153):
for i, chain in enumerate(self.test_prot_list):
    A, S, seqres = self._load_cmap(self.chain2path[chain], cmap_thresh=cmap_thresh)
    y = self.model([A, S], training=False).numpy()[:, :, 0].reshape(-1)
```

Problems:
1. **No batching**: Each protein is a separate forward pass. GPU utilization is near zero because of kernel launch overhead.
2. **Variable-length sequences**: Contact maps are `[L, L]` where L varies per protein. TensorFlow requires padding for batching.
3. **Full matrix in memory**: The `[L, L]` contact map for a 1200-residue protein is 1200×1200×4 = 5.5 MB. Batch of 64: 352 MB just for contact maps, padded to the longest sequence.
4. **Data loading is synchronous**: `_load_cmap` reads from disk, decompresses, and processes in the main thread.

### 3.2 Batched Inference Pipeline

**Step 1: Length-based bucketing**
- Sort proteins by sequence length.
- Create buckets: 0-200, 200-400, 400-600, 600-800, 800-1000, 1000+ residues.
- Batch within buckets to minimize padding waste. Target batch sizes: 128 (short), 64 (medium), 16 (long), 4 (very long).
- This reduces wasted computation from padding by ~60% compared to random batching.

**Step 2: Asynchronous data loading**
```python
# Use tf.data.Dataset pipeline
dataset = tf.data.Dataset.from_generator(
    contact_map_generator,  # yields (A_sparse, S, metadata)
    output_signature=...
)
dataset = dataset.map(preprocess_fn, num_parallel_calls=tf.data.AUTOTUNE)
dataset = dataset.padded_batch(batch_size, padded_shapes=...)
dataset = dataset.prefetch(tf.data.AUTOTUNE)
```

**Step 3: Model optimization**
- Convert the trained `.hdf5` model to TensorFlow SavedModel format.
- Apply TF-TRT (TensorRT) optimization for GPU inference, or TFLite for CPU-only environments.
- For CPU-only: use ONNX Runtime as inference backend (typically 2-4x faster than TensorFlow for inference). Convert via `tf2onnx`.
- Enable XLA JIT compilation: `tf.config.optimizer.set_jit(True)`.

**Step 4: Multi-process parallelism**
- For CPU-only mode: use Python `multiprocessing` with process-based parallelism (GIL-free for numpy/TF operations).
- Partition the 200K proteins across N workers (N = CPU cores).
- Each worker handles a subset of proteins independently.
- Final merge step concatenates results.

### 3.3 Performance Targets

| Configuration | Hardware | Throughput | Total Time (200K) |
|---|---|---|---|
| Minimal | Laptop, 8 cores, no GPU, 16 GB RAM | ~5 proteins/sec | ~11 hours |
| Standard | Workstation, 16 cores, 1 GPU (RTX 3080), 64 GB RAM | ~100 proteins/sec | ~33 minutes |
| Full | HPC node, 64 cores, 4 GPUs (A100), 256 GB RAM | ~800 proteins/sec | ~4 minutes |

**Breakdown for "Minimal" estimate:**
- Contact map loading + preprocessing: ~50 ms/protein (with sparse format)
- Model forward pass (CPU, ONNX Runtime, batch=32): ~150 ms/batch → ~5 ms/protein
- Total per-protein: ~55 ms → ~18 proteins/sec per core
- With 8 cores at ~30% efficiency (memory bandwidth limited): ~5 proteins/sec aggregate
- 200K / 5 = 40,000 seconds ≈ 11 hours

**Breakdown for "Standard" estimate:**
- Data loading: parallelized across 16 cores, not the bottleneck
- GPU forward pass (batch=64, RTX 3080): ~2 ms/batch → ~0.03 ms/protein
- Bottleneck is data loading + GPU transfer: ~10 ms/protein
- ~100 proteins/sec → 200K / 100 = 2000 seconds ≈ 33 minutes

### 3.4 Devil's Advocate Critique

**Weakness 1: The "Minimal" throughput of 11 hours is likely optimistic.** It assumes ONNX Runtime achieves 2-4x speedup over TensorFlow, which is true for simple architectures but the custom GCN layers (MultiGraphConv, GAT, ChebConv) involve operations (batch sparse-dense matmul, attention softmax) that may not convert cleanly to ONNX. *Mitigation*: Test ONNX conversion of the actual trained model early. If custom ops fail, fall back to TensorFlow Lite or accept TF-native inference with ~2x slower speed (22 hours on a laptop — still feasible overnight).

**Weakness 2: Memory may be the real bottleneck, not compute.** The `Predictor` class stores ALL results in memory (`self.Y_hat`, `self.prot2goterms`, `self.data`). For 200K proteins with ~500 GO terms each, `Y_hat` alone is 200K × 500 × 8 bytes = 800 MB. The `self.data` dict stores input tensors for GradCAM, which for 200K proteins would exceed any machine's RAM. *Mitigation*: Rewrite the predictor to use streaming output — write results to disk per batch, never accumulate. Compute GradCAM only for the top-K proteins per GO term, not all. This requires refactoring the `Predictor` class, which is the single largest code change in this plan.

**Weakness 3: Length-based bucketing conflicts with the multiprocessing partition strategy.** If proteins are sorted by length and then split across workers, each worker gets a different length range with different batch sizes and runtimes. Load balancing becomes uneven. *Mitigation*: Use round-robin assignment to workers after sorting, so each worker gets a mix of lengths. Or use a work-stealing queue.

**Weakness 4: The TF-TRT path assumes CUDA availability.** Many HPC clusters have GPUs but with specific CUDA/driver version requirements. TensorRT has strict version coupling. *Mitigation*: Make TF-TRT optional — detect at runtime whether TensorRT is available and fall back to vanilla TF GPU inference. The performance difference is ~30%, not critical.

---

## 4. CLI and Packaging Design

### 4.1 Package Structure

```
deepfri-scale/
├── pyproject.toml          # PEP 621 metadata, build config
├── src/
│   └── deepfri_scale/
│       ├── __init__.py
│       ├── cli.py           # Click-based CLI entry points
│       ├── config.py        # Runtime config, hardware detection
│       ├── pipeline.py      # Main orchestration
│       ├── structure/
│       │   ├── resolver.py  # Three-tier structure resolution
│       │   ├── mmseqs.py    # MMseqs2 wrapper
│       │   └── contactmap.py # Contact map computation + sparse format
│       ├── inference/
│       │   ├── predictor.py  # Refactored batched predictor
│       │   ├── onnx_backend.py
│       │   └── tf_backend.py
│       ├── interpret/
│       │   ├── gradcam.py    # Refactored GradCAM
│       │   └── report.py     # Human-readable interpretation
│       ├── io/
│       │   ├── readers.py    # FASTA, PDB, NPZ readers
│       │   └── writers.py    # CSV, JSON, TSV output
│       └── models/           # Pre-trained model weights (downloaded on demand)
└── tests/
```

### 4.2 CLI Design

```bash
# Install
pip install deepfri-scale

# One-time setup: download models + structure database
deepfri setup --db standard  # "lite" (5 GB), "standard" (50 GB), "full" (500 GB)

# Basic usage — biologist-friendly
deepfri predict -i proteins.fasta -o results/ --ontology mf bp cc ec

# Advanced usage — bioinformatician
deepfri predict -i proteins.fasta -o results/ \
    --ontology mf \
    --structure-db /path/to/custom/afdb \
    --batch-size 128 \
    --workers 16 \
    --device gpu \
    --saliency \
    --output-format tsv

# Inspect results
deepfri report results/  # Generates HTML summary with interactive plots

# Database management
deepfri db update        # Update AFDB index
deepfri db info          # Show database stats
```

### 4.3 Key UX Decisions

1. **Auto-detect hardware**: The CLI probes for GPU, available RAM, and CPU count at startup. Sets batch size and worker count automatically. User can override.
2. **Progress bar**: Use `tqdm` for real-time progress. Show: proteins processed, current tier breakdown, ETA.
3. **Resumability**: Write a checkpoint file after each batch. If interrupted, `deepfri predict --resume results/` picks up where it left off.
4. **Default output format**: TSV (not CSV or JSON) for compatibility with Unix pipelines and bioinformatics tools. Columns: `protein_id`, `go_term`, `go_name`, `score`, `ontology`, `structure_source`, `confidence_tier`.
5. **Model download**: On first run, download models from a GitHub Release or Zenodo. Cache in `~/.deepfri_scale/models/`. Check SHA256.

### 4.4 External Dependencies

- **MMseqs2**: Required for structure search. Not pip-installable. Options:
  - Bundle a pre-compiled static binary for Linux/macOS (like Biopython bundles muscle).
  - Detect system MMseqs2 and use it; if missing, auto-download the binary from the MMseqs2 GitHub release.
  - Provide a conda package (`conda install -c bioconda deepfri-scale`) where MMseqs2 is a dependency.
- **TensorFlow**: Heavy dependency (~500 MB). Consider `tensorflow-cpu` as default, `tensorflow[and-cuda]` as optional.
- **ONNX Runtime**: Lighter alternative for inference only (~50 MB). Make this the default backend, with TF as optional.

### 4.5 Devil's Advocate Critique

**Weakness 1: MMseqs2 as an external binary is the biggest UX risk.** Biologists expect `pip install` to work. If MMseqs2 download fails (corporate firewall, ARM Mac without Rosetta, etc.), the tool is broken. *Mitigation*: Provide a `--no-structure` mode that skips Tier 1/2 and runs purely sequence-based. This works out of the box with zero external dependencies. Also provide Docker and Singularity images for HPC where all dependencies are bundled.

**Weakness 2: The `deepfri setup --db standard` step downloads 50 GB.** This is a significant barrier. Many biologists have limited disk space and slow connections. *Mitigation*: (a) The "lite" mode (PDB only, 5 GB) should be the default and prominently documented. (b) Offer a `--remote` mode that queries AFDB's REST API per-protein instead of a local database. This is slower (200K × 0.5s = 28 hours) but requires zero local storage. Suitable for small batches, not 200K.

**Weakness 3: The package name `deepfri-scale` may cause confusion with the original DeepFRI.** Users might not understand the relationship. *Mitigation*: Clear documentation, but this is a naming/branding problem, not a technical one.

**Weakness 4: ONNX Runtime as default backend means we need to maintain TF and ONNX conversion.** Model conversion can introduce numerical differences. If the GCN custom layers don't convert cleanly, we maintain two codepaths. *Mitigation*: Validate numerical equivalence (max absolute difference < 1e-5) on a test set. If conversion is too fragile, stick with TF as the only backend and accept the heavier install.

---

## 5. Interpretability

### 5.1 Existing GradCAM Implementation

The codebase already has `GradCAM` in `Predictor.py` (lines 16-46). It computes per-residue saliency maps for each predicted GO term by backpropagating through the GCN layers. This produces a heatmap showing which residues contribute most to each prediction.

Current limitations:
- **Not scalable**: `compute_GradCAM()` iterates over every (protein, GO_term) pair. For 200K proteins × 10 predicted GO terms = 2M GradCAM computations.
- **Not biologically contextualized**: Outputs are raw per-residue scores. A biologist needs to know: "Is this highlighting the active site? A binding pocket? A conserved domain?"

### 5.2 Multi-Level Interpretability Strategy

**Level 1: Prediction confidence with evidence tracking (always computed)**
- Every prediction includes: GO term, score, ontology, structure_source tier, and number of training examples for that GO term in the model.
- Rare GO terms with few training examples should be flagged as lower confidence, even with high model scores.

**Level 2: Domain-level attribution (computed by default for top predictions)**
- Map residue-level GradCAM scores to Pfam/InterPro domains.
- For each predicted GO term, report: "72% of saliency signal comes from Pfam domain PF00069 (Protein kinase domain), residues 45-290."
- Implementation: run InterProScan or hmmscan on input sequences (can be done in batch), then overlay GradCAM heatmaps onto domain annotations.
- This transforms opaque residue-level scores into domain-level explanations that biologists can independently verify by checking whether PF00069 is known to be associated with the predicted function.

**Level 3: Comparative evidence (computed on request)**
- For each prediction, find the nearest neighbor in the training set (by sequence identity).
- Report: "Prediction based on structural similarity to PDB:3E7G (67% identity), which is experimentally annotated with GO:0004672 (protein kinase activity)."
- This gives biologists a concrete reference to validate against.

**Level 4: Full residue-level GradCAM with visualization (on request via `--saliency`)**
- Refactored batch GradCAM: compute for top-5 GO terms per protein only (not all).
- Output in JSON format compatible with the existing `viz_gradCAM.py` script.
- Add a lightweight HTML report generator that produces an interactive per-residue heatmap (using Plotly.js or similar, embedded in a single HTML file).

### 5.3 Practical Interpretability Output

```tsv
# Output: results/predictions.tsv
protein_id  go_term     score   ontology  structure_source  confidence  top_domain          domain_coverage  nearest_training_hit  training_hit_identity
UHGP_001    GO:0004672  0.92    MF        afdb_direct       high        PF00069 (Pkinase)   0.72             3E7G-A                0.67
UHGP_001    GO:0005524  0.88    MF        afdb_direct       high        PF00069 (Pkinase)   0.65             3E7G-A                0.67
UHGP_002    GO:0016787  0.45    MF        sequence_only     medium      PF00561 (Abhydro)   0.81             —                     —
```

### 5.4 Devil's Advocate Critique

**Weakness 1: Domain-level attribution assumes GradCAM saliency maps are faithful to model reasoning.** GradCAM was designed for CNNs, not GCNs. The adaptation to GCNs (taking gradients w.r.t. the `GCNN_concatenate` layer) may not accurately reflect which structural features drive predictions. Message-passing in GCNs means a residue's importance depends on its neighborhood, not just its own features. *Mitigation*: Validate GradCAM fidelity by perturbation analysis — mask the top-K salient residues and measure prediction score drop. If saliency maps are unfaithful, consider alternative attribution methods: integrated gradients, or attention-based interpretation for the GAT model variant.

**Weakness 2: InterProScan is another heavy external dependency.** Running it on 200K proteins adds 10-20 hours of compute. *Mitigation*: Use `pyhmmer` (Python bindings for HMMER) with Pfam-A HMM database for domain annotation. This is pip-installable, much faster (~10 min for 200K proteins), and covers 80% of the use case. Only fall back to full InterProScan for comprehensive annotation.

**Weakness 3: "Nearest training hit" requires knowing the training set.** The DeepFRI model's training set must be distributed alongside the models. This is ~50K protein chains — the PDB identifiers need to be packaged. *Mitigation*: Store training set PDB chain IDs and their GO annotations as a compressed TSV (~5 MB). Build an MMseqs2 index of training set sequences for fast lookup.

**Weakness 4: Biologists may not actually read interpretability output.** Many users will pipe TSV output to downstream tools and never examine per-protein interpretations. The interpretability features should not slow down the default pipeline. *Mitigation*: Level 1 is free (just metadata). Level 2 adds ~10% overhead (Pfam search). Level 3-4 are opt-in flags. Default mode computes Level 1+2 only.

---

## 6. Integration with Bioinformatics Workflows

### 6.1 Input/Output Compatibility

**Input formats:**
- FASTA (primary input, like EggNOG-mapper and HUMAnN)
- Pre-computed structures: PDB, mmCIF, `.npz` contact maps (for power users)
- ProDigal output: gene predictions from metagenomics assemblies (FASTA with coordinate metadata)

**Output formats:**
- **TSV** (default): Unix-pipeline compatible, one row per (protein, GO_term) pair
- **GFF3**: Functional annotations in standard genome annotation format, for integration with Prokka, DRAM, and genome browsers
- **JSON**: Machine-readable, for programmatic consumption
- **GO-OBO compatible annotations**: For use with GO enrichment analysis tools (GOATOOLS, topGO)

### 6.2 Pipeline Integration Points

**Snakemake/Nextflow module:**
```snakemake
rule deepfri_annotate:
    input:
        fasta="proteins.fasta"
    output:
        tsv="deepfri_results/predictions.tsv",
        gff="deepfri_results/annotations.gff3"
    params:
        db=config["deepfri_db"],
        ontology="mf bp cc ec"
    threads: workflow.cores
    shell:
        "deepfri predict -i {input.fasta} -o deepfri_results/ "
        "--ontology {params.ontology} --workers {threads} "
        "--structure-db {params.db} --output-format tsv gff3"
```

**Integration with common metagenomics workflows:**
1. **After MetaPhlAn/HUMAnN**: Take HUMAnN's UniRef90 protein families, run DeepFRI on representative sequences for function refinement.
2. **After Prokka/Prodigal**: Take predicted ORFs, run DeepFRI for functional annotation of hypothetical proteins.
3. **Alongside EggNOG-mapper**: Run in parallel; merge GO annotations with EggNOG-mapper's COG/KEGG annotations. Provide a `deepfri merge-annotations` command that combines DeepFRI output with EggNOG-mapper TSV.
4. **Galaxy wrapper**: Provide an XML tool definition for Galaxy for GUI-based access.

### 6.3 Python API

```python
from deepfri_scale import DeepFRIPredictor

predictor = DeepFRIPredictor(
    db_path="~/.deepfri_scale/db/standard",
    device="auto",  # auto-detect GPU
    ontology=["mf", "bp"]
)

# Single protein
result = predictor.predict_sequence("MKTLLILAVL...")
print(result.go_terms)  # [(GO:0005509, 0.99, "calcium ion binding"), ...]

# Batch from FASTA
results = predictor.predict_fasta("proteins.fasta", output_path="results/")
for protein_id, annotations in results:
    print(protein_id, annotations.top_go_terms(n=5))
```

### 6.4 Devil's Advocate Critique

**Weakness 1: GFF3 output for protein function predictions is non-standard.** GFF3 is designed for genomic features (coordinates on contigs/chromosomes). DeepFRI predicts on protein sequences, not genomic coordinates. Generating valid GFF3 requires mapping back to genome coordinates, which requires the original Prodigal output. *Mitigation*: Only generate GFF3 when the user provides the Prodigal GFF alongside the FASTA. Otherwise, skip GFF3 and focus on TSV as the primary output.

**Weakness 2: The merge-annotations command assumes compatible protein IDs between DeepFRI and EggNOG-mapper.** In practice, protein IDs vary wildly between tools. *Mitigation*: Use FASTA header as the canonical ID. Provide an `--id-mapping` flag for custom mapping tables. But honestly, this is a low-priority feature — most users will handle merging in R/Python.

**Weakness 3: Snakemake/Nextflow modules are nice but rarely used directly.** Most bioinformaticians write their own pipeline wrappers. Providing example commands in documentation is more valuable than maintaining official pipeline modules. *Mitigation*: Provide examples in documentation, not maintained Snakemake/Nextflow files. Reduce maintenance burden.

---

## 7. Modularity and Future Extension

### 7.1 Plugin Architecture

Design the structure resolution and inference components as pluggable backends:

```python
# Structure resolver interface
class StructureResolver(Protocol):
    def resolve(self, sequences: list[str]) -> list[ContactMap | None]:
        """Return contact maps for sequences, or None if unavailable."""
        ...

# Built-in resolvers
class MMseqs2Resolver(StructureResolver): ...    # Tier 1+2
class SequenceOnlyResolver(StructureResolver): ... # Tier 3 (identity matrix)
class LocalPDBResolver(StructureResolver): ...    # For users with local PDB mirror

# Future extension: PPI-aware resolver
class PPIAwareResolver(StructureResolver):
    """Extends contact maps with inter-chain contacts from PPI databases."""
    def __init__(self, ppi_db: str):  # STRING, IntAct, etc.
        ...
```

### 7.2 Protein-Protein Interaction Extension Path

The GCN architecture naturally extends to PPI features. The contact map `A` is currently an intra-chain adjacency matrix. To incorporate PPI:

1. **Extend the graph**: For protein P_i, add edges to proteins it interacts with (from STRING or IntAct database). The adjacency matrix becomes a block matrix with intra-chain contacts on the diagonal and inter-chain contacts off-diagonal.
2. **Multi-relational GCN**: Use edge types to distinguish intra-chain vs. inter-chain contacts. The `MultiGraphConv` layer already supports multiple graph channels — this could be adapted.
3. **Practical challenge**: PPI data is available for well-studied organisms but sparse for novel metagenomics proteins. This extension is most useful for model organisms.

### 7.3 ESM-2 Language Model Upgrade Path

The current LSTM language model in DeepFRI is outdated. ESM-2 (or ESM-3) produces dramatically better protein embeddings. Extension path:

1. Replace the LSTM embedding branch with ESM-2 embeddings (dimension 1280 for ESM-2 650M parameter model).
2. This requires retraining the GCN on ESM-2 embeddings, which is a significant effort but would improve both GCN and sequence-only prediction accuracy.
3. For the current plan (no retraining), ESM-2 can still be used as a feature for the sequence-only Tier 3: train a lightweight MLP on ESM-2 embeddings to predict GO terms, as a replacement for the current CNN model.

### 7.4 Devil's Advocate Critique

**Weakness 1: The plugin architecture adds complexity without immediate benefit.** YAGNI (You Ain't Gonna Need It) applies — building extensibility for hypothetical future features risks over-engineering. *Mitigation*: Implement the protocol/interface, but only build the two concrete resolvers (MMseqs2 + sequence-only) in v1. The interface costs almost nothing and prevents architecture lock-in.

**Weakness 2: The PPI extension is speculative.** Block-matrix GCNs with inter-chain contacts would require architectural changes to the model (the current model expects a single chain). This is really a new model, not an extension. *Mitigation*: Acknowledge this is a research direction, not a v1 feature. The modularity just ensures it's *possible* without a rewrite.

**Weakness 3: ESM-2 integration sounds easy but creates a massive dependency.** ESM-2 650M requires ~2.5 GB of model weights and significant GPU memory for embedding computation (200K proteins × 1280-dim embeddings). On a laptop, this is infeasible. *Mitigation*: Use ESM-2 8M (smallest model) for CPU-only mode, or pre-compute embeddings for common databases (UHGP) and distribute them.

---

## 8. Testing and Validation

### 8.1 Unit Tests

- **Contact map I/O**: Test sparse format read/write roundtrip, verify equivalence with dense format.
- **Structure resolution**: Mock MMseqs2 output, test tier routing logic.
- **Batching**: Test length-based bucketing correctness, padding validation.
- **Output formats**: Validate TSV/JSON/GFF3 against format specifications.

### 8.2 Integration Tests

- **End-to-end on test set**: Run the full pipeline on 100 proteins with known structures and known GO annotations. Verify:
  - Predictions match original DeepFRI (within numerical tolerance for same input mode).
  - Structure resolution correctly assigns tiers.
  - Output files are valid and parseable.

### 8.3 Accuracy Validation

- **Benchmark against original DeepFRI**: For proteins with known structures, verify that Tier 1 predictions exactly match (or are within floating-point tolerance of) original DeepFRI predictions.
- **Tier 2 accuracy calibration**: For 1000 proteins with known structures, compute predictions using both the true structure (Tier 1) and a homolog's structure (Tier 2). Measure AUPR degradation as a function of template sequence identity. Establish minimum acceptable identity threshold.
- **Tier 3 accuracy baseline**: Compare CNN-based predictions against known GO annotations for UHGP proteins that have functional evidence.
- **Cross-validation with existing tools**: Compare DeepFRI predictions against EggNOG-mapper and InterProScan annotations on the same protein set. Report concordance and unique predictions.

### 8.4 Performance Tests

- **Throughput benchmarking**: Run on 1K, 10K, 100K synthetic protein sets. Verify linear scaling.
- **Memory profiling**: Track peak RSS memory for batch sizes [16, 32, 64, 128] and protein lengths [100, 500, 1000, 2000]. Ensure no OOM on 16 GB machines.
- **Resumability test**: Kill the process mid-run, verify `--resume` recovers correctly.

### 8.5 Devil's Advocate Critique

**Weakness 1: "Match original DeepFRI" is necessary but insufficient.** The original DeepFRI has known accuracy limitations (e.g., overprediction of common GO terms, poor performance on rare terms). Matching it just reproduces its flaws. *Mitigation*: Report not just equivalence but also per-ontology AUPR, Fmax, and Smin on CAFA benchmarks. Be transparent about model limitations.

**Weakness 2: Testing on 100 proteins for integration tests is too small.** Edge cases in structure resolution, unusual protein lengths, and rare amino acids may not appear. *Mitigation*: Use 1000 proteins sampled to cover edge cases: very short (<50 aa), very long (>2000 aa), multi-domain, disordered regions, non-standard amino acids.

**Weakness 3: No test for the biologist user journey.** All tests are technical. Nobody tests whether a microbiome researcher can actually go from FASTA to results without confusion. *Mitigation*: Write a "quickstart" integration test that simulates the biologist workflow: `pip install && deepfri setup --db lite && deepfri predict -i test.fasta -o out/`. Run this in a clean Docker container as part of CI. Also: recruit 2-3 beta testers from the target user community before public release.

---

## 9. Resource Requirements and Performance Targets

### 9.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|---|---|
| CPU | 4+ cores (8 recommended) |
| RAM | 8 GB minimum (16 GB recommended) |
| Disk | 10 GB (lite DB) — 60 GB (standard DB) |
| GPU | Not required |
| OS | Linux, macOS (Windows via WSL2) |
| Python | 3.9+ |
| Network | Required for initial setup/download |

**Expected performance:**
- 200K proteins: 11-22 hours (depending on CPU and Tier distribution)
- Peak memory: 4-6 GB
- Suitable for overnight runs

### 9.2 Full Configuration (HPC Node)

| Resource | Requirement |
|---|---|
| CPU | 32+ cores |
| RAM | 64 GB+ |
| Disk | 100 GB (fast SSD preferred for structure DB) |
| GPU | 1+ NVIDIA GPU with 8+ GB VRAM (A100/V100/RTX 3080+) |
| CUDA | 11.8+ |

**Expected performance:**
- 200K proteins: 4-33 minutes (depending on GPU count)
- Peak memory: 16-32 GB
- Peak GPU memory: 4-6 GB per GPU
- Suitable for interactive use

### 9.3 Storage Budget for UHGP 200K

| Component | Size |
|---|---|
| Input FASTA | ~200 MB |
| Structure DB (standard) | ~50 GB |
| Pre-trained models (4 ontologies × 2 modes) | ~500 MB |
| Contact maps (sparse, 200K proteins) | ~9 GB |
| Output predictions (TSV) | ~500 MB |
| GradCAM saliency maps (if requested) | ~20 GB |
| **Total working space** | **~80 GB** |

### 9.4 Devil's Advocate Critique

**Weakness 1: The "11-22 hours on a laptop" claim needs empirical validation.** The estimate is based on per-protein timing assumptions that haven't been measured on the actual model. TensorFlow CPU inference on a laptop with thermal throttling could be significantly slower. *Mitigation*: Build a prototype of the batched inference pipeline in week 1 and benchmark on 1K proteins on actual target hardware. Adjust estimates before committing to public performance claims.

**Weakness 2: 80 GB total working space is too much for a laptop.** Many bioinformatics laptops have 256-512 GB total storage. 80 GB is a significant fraction. *Mitigation*: The "lite" mode with PDB-only DB reduces this to ~20 GB. Also, contact maps can be computed and discarded per-batch rather than stored. This trades compute for storage.

**Weakness 3: Windows support via WSL2 is a second-class experience.** Many biologists use Windows. WSL2 has performance penalties for disk I/O (especially on NTFS mounts) that could double the processing time. *Mitigation*: Document WSL2 setup explicitly. Recommend storing the structure DB on the ext4 filesystem inside WSL2, not on a Windows mount. Consider a native Windows build using conda-forge, though this is low priority.

---

## 10. Implementation Sequencing

### Phase 1: Core Pipeline (Weeks 1-4)

1. **Week 1**: Set up project structure, packaging, CI. Prototype batched inference — benchmark on 1K proteins to validate performance assumptions.
2. **Week 2**: Implement MMseqs2-based structure resolution (Tier 1 + Tier 2). Build sparse contact map format.
3. **Week 3**: Refactor `Predictor` class for streaming batch inference. Implement length-based bucketing.
4. **Week 4**: CLI implementation with Click. Auto-hardware detection. TSV output. End-to-end test on 10K proteins.

**Phase 1 deliverable**: `pip install && deepfri predict -i proteins.fasta -o results/` works for 200K proteins.

### Phase 2: Interpretability and Quality (Weeks 5-7)

5. **Week 5**: Implement Level 1-2 interpretability (confidence tracking, Pfam domain attribution via pyhmmer).
6. **Week 6**: Accuracy validation against CAFA benchmarks. Tier 2 calibration curve. Cross-validation with EggNOG-mapper.
7. **Week 7**: ONNX Runtime backend for CPU-only mode. Performance optimization.

### Phase 3: Integration and Polish (Weeks 8-10)

8. **Week 8**: GFF3 output. Snakemake example. `deepfri merge-annotations` command.
9. **Week 9**: Docker/Singularity images. Conda package. Resumability.
10. **Week 10**: Documentation. Beta testing with 2-3 microbiome researchers. Performance benchmarking report.

### Phase 4: Extensions (Post-release)

- ESM-2 language model integration
- Galaxy wrapper
- PPI extension research prototype

### 10.1 Devil's Advocate Critique

**Weakness 1: 10 weeks is aggressive.** Refactoring the Predictor class for streaming + batch inference alone is a multi-week effort given the tight coupling in the current code. The ONNX conversion, MMseqs2 integration, and Pfam overlay each have unknown unknowns. *Mitigation*: Phase 1 is the MVP. If it takes 6 weeks instead of 4, Phase 2-3 items are deprioritized. The critical path is: batch inference + structure resolution + CLI. Everything else is incremental.

**Weakness 2: No contingency for model conversion failures.** If the TF→ONNX conversion fails for custom GCN layers, the entire CPU-only performance story changes. *Mitigation*: Test ONNX conversion in Week 1 as part of the benchmarking prototype. If it fails, plan B is TensorFlow Lite (which has better custom op support) or simply ship TensorFlow CPU inference (slower but works).

**Weakness 3: Beta testing with 2-3 researchers is too late (Week 10).** By then, most architectural decisions are locked in. *Mitigation*: Share the CLI design doc (Section 4) with target users in Week 1. Get feedback on the interface before building it. Even a 30-minute interview with a microbiome researcher would surface critical usability issues.

---

## 11. Summary of Critical Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| ONNX conversion fails for custom GCN layers | Medium | High (CPU perf) | Test in Week 1; fallback to TF-Lite or TF-CPU |
| AFDB coverage of gut microbiome proteins is <20% | Medium | Medium (more Tier 3) | Measure empirically early; system still works |
| Memory OOM on laptops with 8 GB RAM | High | High (unusable) | Streaming output, per-batch processing, reduce batch size |
| GradCAM is unfaithful for GCN architecture | Medium | Medium (trust) | Perturbation validation; consider integrated gradients |
| MMseqs2 binary distribution fails on some platforms | Medium | High (broken install) | `--no-structure` fallback; Docker images |
| 10-week timeline slips | High | Medium (delayed) | MVP in Phase 1 is self-contained and useful |
| Tier 2 homology transfer produces noisy predictions | Medium | Medium (accuracy) | Calibration curve; conservative identity threshold |

---

## 12. What This Plan Does NOT Address (Honest Gaps)

1. **Retraining the model**: This plan uses the existing pre-trained DeepFRI weights. A better model (e.g., trained on ESM-2 embeddings, on a larger dataset, with CAFA5 benchmarks) would improve all predictions. But retraining is a research project, not an engineering project.

2. **Protein-level confidence calibration**: DeepFRI scores are not calibrated probabilities. A score of 0.8 does not mean 80% chance of correctness. Platt scaling or isotonic regression calibration against a held-out set would make scores more interpretable but is not in scope.

3. **Handling protein fragments**: Metagenomic proteins are often incomplete (truncated by assembly errors). The GCN model has never been evaluated on fragments. Prediction accuracy on fragments is unknown and could be poor.

4. **Taxonomic context**: Function prediction in metagenomics benefits from knowing the organism of origin. DeepFRI ignores taxonomy entirely. A future extension could weight predictions by taxonomic priors from tools like GTDB-Tk.

5. **Real-time updates**: As new structures appear in AFDB/PDB, the structure database becomes stale. A versioned update mechanism (`deepfri db update`) is sketched but not fully designed.
