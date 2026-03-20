# Plan

## DeepFRI Scalability Plan: Metagenomics-Scale Protein Function Prediction

### Executive Summary

This plan redesigns DeepFRI from a single-protein research tool into a production-grade metagenomics annotation pipeline capable of processing 200K+ proteins from the UHGP catalog. The plan addresses six critical gaps in the current implementation: structure dependency, storage, inference speed, usability, interpretability, and workflow integration. It is grounded in the actual codebase architecture — a TensorFlow GCN that takes `[cmap, seq]` inputs with per-GO-term binary classification via `FuncPredictor`, plus a sequence-only CNN fallback (`DeepCNN`).

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 The Problem in the Code

The GCN model (`DeepFRI.py` line 104) requires two inputs: `input_cmap` (N×N adjacency matrix) and `input_seq` (N×26 one-hot). For the UHGP catalog, the majority of 200K proteins will lack experimentally determined or AlphaFold-predicted structures. Computing structures de novo for all of them is prohibitively expensive (~2–10 GPU-minutes per protein with ESMFold, totaling 7K–35K GPU-hours).

### 1.2 Tiered Prediction Architecture

Implement a three-tier structure resolution strategy:

**Tier 1: Sequence-only CNN mode (all 200K proteins)**
- The codebase already includes `DeepCNN` — a 1D-CNN model that operates on sequence alone (`DeepCNN.py`). Use this as the universal baseline. Every protein gets a CNN prediction.
- Performance: Lower accuracy than GCN (~5–10% F-max reduction per the original paper) but instant — no structure needed.
- This tier handles 100% of proteins with zero structural data dependency.

**Tier 2: Contact map from homology lookup (estimated 60–80% of UHGP proteins)**
- Pre-compute a structure lookup database by mapping UHGP sequences to existing structures via MMseqs2 (see Section 2). For any protein with a homolog at ≥30% sequence identity that has a known structure (PDB, AlphaFold DB, ESM Metagenomic Atlas), extract the contact map from the template.
- The contact map is a binary matrix derived from Cα distances (`A = np.double(D < cmap_thresh)` in `Predictor.py` line 75). Homologous structures produce highly similar contact maps even at moderate identity.
- Transfer the contact map via alignment-based residue mapping: align query to template with MMseqs2, map template Cα contacts onto query residues, fill gaps with identity (no contact).

**Tier 3: Predicted structure via ESMFold (top 5–10% high-value unknowns)**
- For proteins in the "dark proteome" (no detectable homologs, no structures) that are flagged as high-value (e.g., novel gene families, abundant in samples), run ESMFold for fast single-sequence structure prediction.
- ESMFold is chosen over AlphaFold2 because it requires no MSA computation — critical for throughput.
- Budget: 10K–20K proteins × ~30 seconds each on a single A100 = ~80–170 GPU-hours. Feasible on a single workstation over a weekend.

**Tier selection logic:**
```
for each protein:
    if structure exists in lookup DB → Tier 2 (GCN mode)
    elif high-value and GPU available → Tier 3 (ESMFold → GCN mode)
    else → Tier 1 (CNN mode)
```

**Confidence reporting:** Each prediction is tagged with its tier. Tier 2/3 GCN predictions are flagged as higher confidence; Tier 1 CNN predictions are flagged as sequence-only. Users can filter by tier.

### 1.3 Bottleneck Analysis

| Stage | Bottleneck | Mitigation |
|-------|-----------|------------|
| Tier 2 homology search | MMseqs2 scales O(N×M) but is fast | Pre-indexed database; runs in <1 hour for 200K queries |
| Tier 2 contact map extraction | PDB parsing is I/O-bound | Pre-compute contact maps as sparse NPZ; cache in indexed DB |
| Tier 3 ESMFold | GPU memory (16GB for ~1000 residues) | Batch by length; skip proteins >1500 residues |
| All tiers model loading | TF model loads 4 separate models (mf/bp/cc/ec) | Load once, share across all proteins (see Section 3) |

---

## 2. Strategies for Leveraging Protein Structures for Novel Microbial Targets

### 2.1 Pre-built Structure Lookup Database

Build a contact-map database from existing resources:

1. **AlphaFold DB** (~214M predicted structures): Extract Cα contact maps for all entries. Store as sparse matrices (typical protein has ~10–15 contacts per residue in a 300-residue chain = ~3K–4.5K non-zero entries vs. 90K dense). Compressed storage: ~0.5–1 KB per protein × 214M = ~100–200 GB.

2. **ESM Metagenomic Atlas** (~617M structures): Focus on the subset overlapping with gut microbiome taxa. Extract contact maps for the relevant ~10–50M structures.

3. **PDB** (~200K experimental structures): Already available. Extract contact maps.

**Indexing:** Build an MMseqs2 sequence database from all proteins with known structures. For a 200K query set, MMseqs2 search takes ~10–30 minutes on 16 cores.

### 2.2 Contact Map Transfer Protocol

```
1. Run MMseqs2: query_seqs vs. structure_db (e-value < 1e-3, seq_id > 0.3)
2. For each hit:
   a. Load template contact map (sparse NPZ)
   b. Extract pairwise alignment from MMseqs2
   c. Map template contacts to query coordinates via alignment
   d. For gapped query positions: no contacts (conservative)
   e. For inserted query positions: interpolate from neighbors
3. Validate: contact map density should be ~5-15 contacts/residue
   (flag anomalies for manual review or Tier 3 fallback)
```

### 2.3 Storage Strategy

| Data | Format | Size per protein | 200K total |
|------|--------|-----------------|------------|
| Sequence | FASTA | ~300 bytes | ~60 MB |
| Contact map (dense) | NPZ float64 N×N | ~720 KB (N=300) | ~144 GB |
| Contact map (sparse binary) | Sparse COO NPZ | ~1–3 KB | ~200–600 MB |
| Model weights (4 ontologies) | HDF5 | ~50 MB each | ~200 MB total |

**Decision: Store contact maps as sparse binary matrices.** The contact map is thresholded to binary (`A = np.double(D < cmap_thresh)`) in `Predictor.py`. There is no need to store full distance matrices. Sparse binary COO format reduces storage by ~200–700× compared to dense float64.

**Implementation:** Modify `_load_cmap()` in `Predictor.py` to accept sparse format:
```python
elif filename.endswith('.sparse.npz'):
    data = np.load(filename)
    row, col = data['row'], data['col']
    N = int(data['N'])
    A = np.zeros((N, N), dtype=np.float64)
    A[row, col] = 1.0
    seq = str(data['seqres'])
```

### 2.4 Scalability Ceiling

The lookup database approach has a coverage ceiling: truly novel protein folds with no detectable homologs (~5–15% of metagenomic proteins) cannot get contact maps this way. For these, the sequence-only CNN (Tier 1) provides baseline annotations. This is an inherent limitation — the plan explicitly communicates prediction tier and confidence to users rather than hiding the gap.

---

## 3. Inference Optimization for 200K+ Proteins

### 3.1 Current Bottlenecks in the Code

The existing `Predictor.predict_from_PDB_dir()` (line 133) and `predict_from_catalogue()` (line 155) have critical performance issues:

1. **No batching:** Each protein is predicted individually (`self.model([A, S], training=False)` inside a for loop). TensorFlow has high per-call overhead (~5–50ms) that dominates for small proteins.
2. **Memory accumulation:** `self.data[chain] = [[A, S], seqres]` stores all inputs in memory. For 200K proteins this is >100 GB of contact maps.
3. **Sequential processing:** No parallelism within a single ontology. Four ontologies are processed sequentially (predict.py lines 34–56).
4. **Model reloading:** Each ontology loads a separate model. No model sharing or caching.

### 3.2 Optimized Batch Inference Pipeline

**3.2.1 Length-sorted batching**

Contact maps are N×N, requiring padding within a batch. Sort proteins by sequence length and batch similarly-sized proteins together to minimize padding waste.

```
Proteins sorted by length → bins of size 64
Bin 1: proteins 50-80 residues → pad to 80 → batch tensor [64, 80, 80]
Bin 2: proteins 80-120 residues → pad to 120 → batch tensor [64, 120, 120]
...
Bin K: proteins 900-1200 residues → pad to 1200 → batch tensor [64, 1200, 1200]
```

For proteins >1200 residues (the current `pad_len` in `utils.py`), process individually or in small batches.

**Padding overhead analysis:** Average gut microbial protein is ~300 residues. With length-sorted batching, average padding overhead drops from ~70% (random batching with pad_len=1200) to ~10–15%.

**3.2.2 Streaming inference with chunked I/O**

Replace the monolithic predict-and-store pattern with a streaming architecture:

```
Input FASTA/PDB directory
  → Chunk into groups of 1000 proteins
    → For each chunk:
        → Load contact maps (parallel I/O with multiprocessing)
        → Sort by length, form batches of 64
        → Run inference for all 4 ontologies (mf/bp/cc/ec) per batch
        → Write results to output (CSV/TSV) immediately
        → Free memory for this chunk
```

This keeps peak memory at ~1000 proteins × average contact map size ≈ 1–2 GB, regardless of total dataset size.

**3.2.3 Multi-ontology model fusion**

Currently, four separate models are loaded and run sequentially. Optimization options:

- **Option A (simple):** Load all four models at startup, run each batch through all four in sequence. Eliminates per-ontology model loading overhead (saves ~20 seconds × 4).
- **Option B (advanced):** If the GCN backbone is shared across ontologies (same architecture, different output heads), merge into a single multi-head model with one forward pass. Requires verifying weight compatibility — the current codebase trains separate models, so this would require retraining.

**Recommendation:** Option A for immediate deployment; Option B as a future optimization (estimated 3–4× speedup if backbone is shared).

**3.2.4 TensorFlow optimization**

- **XLA compilation:** Add `tf.function` with `jit_compile=True` to the predict call. Expected 1.5–3× speedup for GCN forward pass.
- **Mixed precision:** Use `tf.keras.mixed_precision.set_global_policy('mixed_float16')` for GPU inference. Contact map operations (sparse matrix multiply) benefit from FP16 on Tensor Cores. Expected 1.5–2× speedup on Ampere+ GPUs.
- **TF-Lite/ONNX conversion:** For CPU-only deployment, convert the model to TF-Lite or ONNX Runtime. ONNX Runtime typically gives 2–5× CPU inference speedup over TF eager mode.

### 3.3 Performance Targets

| Configuration | Hardware | Throughput target | Time for 200K proteins |
|--------------|----------|-------------------|----------------------|
| Minimal (CPU) | Laptop, 8 cores, 16GB RAM | 5–10 proteins/sec (CNN), 1–3 proteins/sec (GCN) | CNN: 6–11 hours; GCN: 18–55 hours |
| Standard (GPU) | Workstation, 1× RTX 3090, 32GB RAM | 50–100 proteins/sec (CNN), 20–40 proteins/sec (GCN) | CNN: 30–70 min; GCN: 1.5–3 hours |
| Full (HPC) | 4× A100, 256GB RAM | 200–400 proteins/sec (CNN), 80–160 proteins/sec (GCN) | CNN: 8–17 min; GCN: 20–40 min |

**Capacity under peak load:** The main memory bottleneck is contact maps for long proteins. A single 1200-residue protein's contact map = 1200×1200×8 bytes ≈ 11.5 MB. A batch of 64 = ~740 MB. With 4 ontology models loaded simultaneously (~800 MB), peak GPU memory usage is ~2 GB. This fits comfortably within any modern GPU.

**Scalability ceiling:** At >1M proteins, disk I/O for contact map loading becomes the bottleneck. Mitigation: memory-mapped NPZ files or HDF5 dataset with chunked reads. At >10M proteins, consider distributed inference with Ray or Dask.

### 3.4 Missing Benchmarks

The current plan lacks:
1. **Actual latency measurements** for the existing predict.py on a reference dataset. Needed to calibrate speedup claims.
2. **Contact map loading time** breakdown (PDB parsing vs. NPZ loading vs. network overhead).
3. **Memory profiling** of TensorFlow model under batch inference.
4. **XLA compilation overhead** — first call is slow; need to measure amortized cost over 200K proteins.

**Recommendation:** Before implementing optimizations, run a baseline benchmark on 1000 UHGP proteins with the unmodified code. Measure wall time, peak memory, and GPU utilization. Use this as the ground truth for speedup comparisons.

---

## 4. CLI and Packaging Design

### 4.1 Current Usability Problems

- `setup.py` pins ancient versions (`tensorflow-gpu==2.3.1`, `numpy==1.18.5`, `biopython==1.76`)
- No entry points — must run `python predict.py` with complex argument combinations
- `predict.py` has mutually exclusive input modes but no clear error messages
- No progress reporting for long runs
- Hardcoded paths (e.g., `load_catalogue` default path to `/mnt/home/dberenberg/ceph/...`)

### 4.2 Package Design

**Package name:** `deepfri` (lowercase, pip-installable)

**Entry point:** `deepfri` CLI command with subcommands:

```bash
# Install
pip install deepfri

# Download models (one-time)
deepfri setup

# Predict from FASTA (sequence-only mode, works everywhere)
deepfri predict -i proteins.fasta -o results/ --ontology mf bp cc ec

# Predict with structures (GCN mode, higher accuracy)
deepfri predict -i proteins.fasta --structures structures_dir/ -o results/

# Predict from UHGP or large catalog
deepfri predict -i uhgp-90.fasta -o results/ --batch-size 64 --workers 4

# Compute saliency maps for top hits
deepfri explain -i results/predictions.tsv -o saliency/ --top-k 100

# Export for integration
deepfri convert -i results/predictions.tsv --format eggnog|gff3|tabular
```

**Key design decisions:**

1. **FASTA-first interface:** The primary input is always a FASTA file. Structures are optional and provided via `--structures` flag pointing to a directory of PDB/NPZ files. This matches biologists' workflows.
2. **Automatic tier selection:** If structures are provided, use GCN (Tier 2/3) for matching proteins and CNN (Tier 1) for the rest. No manual mode switching.
3. **Progress bar:** Use `tqdm` for real-time progress. Show proteins/second, ETA, and current tier distribution.
4. **Resume support:** Write a checkpoint file every N proteins. On restart, skip already-processed proteins. Critical for 200K protein runs that may be interrupted.
5. **Resource auto-detection:** Detect available GPUs and CPU cores. Default to optimal settings for detected hardware. Override with `--device cpu|gpu` and `--workers N`.

### 4.3 Packaging

```toml
# pyproject.toml
[project]
name = "deepfri"
version = "2.0.0"
requires-python = ">=3.9"
dependencies = [
    "numpy>=1.24",
    "biopython>=1.80",
    "tqdm",
    "click",  # CLI framework
]

[project.optional-dependencies]
gpu = ["tensorflow[and-cuda]>=2.13"]
cpu = ["tensorflow-cpu>=2.13"]
onnx = ["onnxruntime>=1.15"]
structures = ["mmseqs2"]  # for homology-based contact map transfer

[project.scripts]
deepfri = "deepfri.cli:main"
```

- **Default install:** CPU-only with ONNX Runtime for maximum compatibility.
- **GPU install:** `pip install deepfri[gpu]`.
- **Model download:** Models hosted on Zenodo/HuggingFace. `deepfri setup` downloads ~200 MB of model weights and creates `~/.deepfri/models/`.

### 4.4 Configuration

```yaml
# ~/.deepfri/config.yaml (auto-generated by `deepfri setup`)
models_dir: ~/.deepfri/models
structure_db: ~/.deepfri/structure_db  # optional
default_ontology: [mf, bp, cc]
default_batch_size: 64
default_cmap_threshold: 10.0
device: auto  # auto-detect GPU/CPU
```

---

## 5. Interpretability: Making GCN Predictions Biologically Meaningful

### 5.1 Current Interpretability in the Code

The codebase already implements **GradCAM** (`Predictor.py` lines 15–47), which computes per-residue saliency maps for each predicted GO term. This is a strong foundation. The `viz_gradCAM.py` script can generate heatmaps and PyMOL coloring scripts.

**Current limitations:**
- GradCAM is computed post-hoc and only for MF and EC predictions (line 54 of predict.py: `if args.saliency and ont in ['mf', 'ec']`)
- Saliency maps are raw floats — no biological interpretation layer
- No connection to known functional domains/motifs
- No confidence calibration

### 5.2 Multi-layer Interpretability Strategy

**Layer 1: Residue-level saliency (existing GradCAM, enhanced)**

- Extend GradCAM to all ontologies (BP, CC), not just MF/EC.
- Report top-K residue positions driving each prediction, with their amino acid identities.
- Output format: per-protein, per-GO-term list of `(residue_position, amino_acid, saliency_score)`.

**Layer 2: Domain-level interpretation (new)**

Map GradCAM saliency peaks to known Pfam/InterPro domains:
```
1. Run InterProScan or hmmsearch against Pfam on the query sequence
2. For each predicted GO term, identify which Pfam domains overlap with
   high-saliency regions (saliency > mean + 1 std)
3. Report: "GO:0005524 (ATP binding) prediction driven by residues 45-120,
   overlapping with Pfam PF00069 (Protein kinase domain)"
```

This gives biologists a verifiable signal: if the saliency aligns with a known functional domain, the prediction is trustworthy. If it does not, the prediction should be treated as speculative.

**Layer 3: Comparative confidence scoring (new)**

For each prediction, report:
- **Raw score:** Direct model output (softmax probability from `FuncPredictor`)
- **Prediction tier:** CNN-only / homology-transferred GCN / de novo structure GCN
- **Structural evidence flag:** Whether the contact map came from a close homolog (>50% identity), distant homolog (30–50%), or predicted structure
- **Domain corroboration:** Whether high-saliency residues overlap with known functional domains

Combine into a confidence class: HIGH / MEDIUM / LOW / SPECULATIVE.

```
HIGH:       score > 0.5 AND (Tier 2/3) AND domain corroboration
MEDIUM:     score > 0.3 AND (Tier 2/3 OR domain corroboration)
LOW:        score > 0.1 AND Tier 1
SPECULATIVE: score > 0.1 AND Tier 1 AND no domain corroboration
```

**Layer 4: Batch-level functional profile interpretation (new)**

For metagenomics, individual protein annotations are less useful than community-level functional profiles. Aggregate predictions into:
- GO slim summaries (high-level functional categories)
- Pathway enrichment (KEGG/MetaCyc mapping via GO-to-pathway cross-references)
- Comparative heatmaps across samples

### 5.3 Output Format for Interpretability

```tsv
# predictions.tsv
protein_id    go_term       go_name              score   confidence  tier    top_residues              pfam_overlap
UHGP_001      GO:0005524    ATP binding          0.82    HIGH        GCN     K45(0.95),G47(0.88),...   PF00069
UHGP_001      GO:0004672    protein kinase       0.71    HIGH        GCN     D120(0.91),K122(0.87)     PF00069
UHGP_002      GO:0003677    DNA binding          0.34    MEDIUM      CNN     R15(0.72),K18(0.65)       PF00249
```

### 5.4 Performance Impact of Interpretability

GradCAM computation adds overhead:
- Per protein, per GO term: one backward pass through the GCN = ~1–5ms on GPU
- For a protein with 10 predicted GO terms: ~10–50ms additional
- For 200K proteins × ~5 GO terms average: ~17–83 additional GPU-minutes

**Recommendation:** Compute GradCAM in the same forward/backward pass as prediction (amortize model loading). Offer `--explain` flag to enable/disable. Default: compute for all predictions. For maximum speed, use `--no-explain`.

---

## 6. Integration with Bioinformatics Annotation Workflows

### 6.1 Standard Workflow Compatibility

Target integration points:

**Input compatibility:**
- Accept standard FASTA files (the universal bioinformatics format)
- Accept GFF3 files for re-annotating existing gene predictions
- Accept output from Prodigal/MetaGeneMark (standard metagenomic gene callers)

**Output compatibility:**
- **TSV/CSV:** Default tabular output (similar to current `export_csv`)
- **GFF3:** Annotations as GFF3 features, compatible with genome browsers and downstream tools
- **GAF (GO Annotation Format):** Standard format for GO annotations, compatible with GO enrichment tools (GOATOOLS, topGO)
- **EggNOG-mapper compatible format:** Column-compatible with eggNOG-mapper output for easy merging

### 6.2 Pipeline Integration Patterns

**Pattern A: Drop-in replacement in annotation pipeline**
```bash
# Existing pipeline
prodigal -i metagenome.fna -a proteins.faa
eggnog-mapper -i proteins.faa -o eggnog_results
# Add DeepFRI
deepfri predict -i proteins.faa -o deepfri_results/ --format eggnog
# Merge
deepfri merge -i deepfri_results/ eggnog_results -o combined_annotations.tsv
```

**Pattern B: Nextflow/Snakemake module**

Provide a Nextflow DSL2 module and Snakemake rule:

```nextflow
// nextflow module
process DEEPFRI {
    container 'ghcr.io/flatironinstitute/deepfri:2.0'
    input: path(fasta)
    output: path("deepfri_results/")
    script: "deepfri predict -i ${fasta} -o deepfri_results/"
}
```

```python
# Snakemake rule
rule deepfri:
    input: "proteins/{sample}.faa"
    output: "annotations/{sample}_deepfri.tsv"
    shell: "deepfri predict -i {input} -o {output} --ontology mf bp cc ec"
```

**Pattern C: Containerized deployment**

Provide Docker/Singularity images for reproducible deployment on HPC:
```dockerfile
FROM nvidia/cuda:12.2-runtime-ubuntu22.04
RUN pip install deepfri[gpu]
RUN deepfri setup
ENTRYPOINT ["deepfri"]
```

### 6.3 Annotation Merging

The `deepfri merge` subcommand combines DeepFRI predictions with other annotation sources:
- Prioritize experimental annotations (UniProt/SwissProt) over predictions
- For predicted annotations, rank by confidence class
- Flag conflicts between DeepFRI and other predictors (e.g., EggNOG says kinase, DeepFRI says phosphatase)
- Output unified annotation table with provenance tracking

---

## 7. Modularity: Supporting Future Protein-Protein Interaction Features

### 7.1 Current Architecture Modularity

The GCN architecture is inherently modular: the contact map input (`input_cmap`) defines the graph structure, and the sequence input (`input_seq`) provides node features. The graph convolution layers (`GraphConv`, `MultiGraphConv`, `SAGEConv`, `GAT`, `ChebConv` — all in `layers.py`) operate on any adjacency matrix + feature matrix pair.

### 7.2 Extension Points for PPI Features

**Extension 1: Multi-graph input**

The `MultiGraphConv` layer already supports multiple graph perspectives (line 180 in `layers.py`: returns `[A, D_asymm @ A_hat, D_symm @ A_hat @ D_symm]`). Extend this pattern to accept an additional PPI-derived adjacency matrix:

```python
# Future: multi-graph with PPI
input_cmap = Input(shape=(None, None), name='cmap')       # intra-protein contacts
input_ppi = Input(shape=(None, None), name='ppi_graph')    # inter-protein contacts
# Concatenate or multi-relational GCN over both graphs
```

**Extension 2: Cross-protein attention**

For protein complexes, add a cross-attention layer after the per-protein GCN:
```
Protein A → GCN → features_A
Protein B → GCN → features_B
[features_A, features_B] → CrossAttention → complex_features → FuncPredictor
```

**Extension 3: Plugin architecture**

Design the prediction pipeline with a plugin interface:

```python
class FeaturePlugin(ABC):
    @abstractmethod
    def name(self) -> str: ...
    @abstractmethod
    def compute(self, protein_id: str, sequence: str) -> np.ndarray: ...

class ContactMapPlugin(FeaturePlugin):
    def compute(self, protein_id, sequence):
        return load_or_compute_contact_map(protein_id)

class PPIPlugin(FeaturePlugin):
    def compute(self, protein_id, sequence):
        return load_ppi_neighbors(protein_id)
```

Models are registered with their required plugins. The inference engine resolves plugin dependencies and computes features as needed.

### 7.3 Data Model for Extensibility

```python
@dataclass
class ProteinPredictionInput:
    protein_id: str
    sequence: str
    contact_map: Optional[sparse.coo_matrix] = None  # Tier 1: None, Tier 2/3: populated
    ppi_graph: Optional[sparse.coo_matrix] = None     # Future: PPI adjacency
    embeddings: Optional[np.ndarray] = None           # Future: PLM embeddings (ESM-2)
    metadata: dict = field(default_factory=dict)       # Extensible metadata
```

---

## 8. Testing and Validation Approach

### 8.1 Unit Tests

| Component | Test | Acceptance Criterion |
|-----------|------|---------------------|
| `seq2onehot` | Known sequence → expected matrix | Exact match |
| Sparse contact map loader | Load sparse NPZ, compare to dense | Identical adjacency matrix |
| Length-sorted batcher | 1000 random-length proteins | All proteins processed, padding < 20% waste |
| Contact map transfer | Transfer from template at 50% identity | F1 > 0.85 vs. true contact map |
| GradCAM | Known model + known input | Saliency sum > 0, correct shape |
| CLI argument parsing | All subcommands | Exit 0 with valid args, exit 1 with invalid |

### 8.2 Integration Tests

| Test | Input | Expected Output |
|------|-------|-----------------|
| End-to-end FASTA prediction | 100 proteins from UHGP (FASTA) | TSV with predictions for all 100, no crashes |
| End-to-end PDB prediction | 10 proteins with PDB structures | GCN predictions with saliency maps |
| Mixed-tier prediction | 100 proteins, 50 with structures | 50 GCN + 50 CNN predictions, all labeled by tier |
| Resume from checkpoint | Kill after 50 proteins, restart | Resumes from protein 51, final output identical |
| Large batch stress test | 10K proteins | Completes within performance targets, peak memory < 8 GB |

### 8.3 Validation Against Ground Truth

**Benchmark dataset:** Use the CAFA (Critical Assessment of Function Annotation) benchmark set, which provides experimentally validated GO annotations.

| Metric | CNN baseline | GCN (homology cmap) | GCN (predicted structure) | Target |
|--------|-------------|---------------------|--------------------------|--------|
| F-max (MF) | 0.40–0.45 | 0.50–0.55 | 0.53–0.58 | ≥0.50 |
| F-max (BP) | 0.30–0.35 | 0.38–0.42 | 0.40–0.44 | ≥0.38 |
| F-max (CC) | 0.50–0.55 | 0.57–0.62 | 0.59–0.64 | ≥0.57 |
| S-min (all) | — | — | — | ≤ original DeepFRI paper values |

**Validation of contact map transfer:** For 1000 proteins with known structures, compare GCN predictions using (a) true contact map vs. (b) homology-transferred contact map. Expected F-max drop: <5% at >30% sequence identity.

### 8.4 Regression Test Suite

Maintain a frozen test set of 50 proteins with known predictions. On every code change, verify that predictions do not deviate by more than 1e-4 from the reference. This catches silent model-loading bugs, numerical precision changes, and padding-related errors.

---

## 9. Resource Requirements and Performance Targets

### 9.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|------------|
| CPU | 4+ cores (8 recommended) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 2 GB for models + software, 1–5 GB for working data |
| GPU | Not required (CPU inference via ONNX Runtime) |
| OS | Linux, macOS, Windows (WSL) |

**Performance profile:**
- Model loading: ~10–30 seconds (ONNX), ~30–60 seconds (TensorFlow)
- CNN inference: 100–200 ms/protein → 200K proteins in 6–11 hours
- GCN inference: 300–1000 ms/protein → 200K proteins in 17–55 hours
- GradCAM: +50–200 ms/protein/GO-term
- Memory usage: 2–4 GB peak (streaming mode, 1000-protein chunks)

**User experience:** A biologist can `pip install deepfri && deepfri setup && deepfri predict -i my_proteins.fasta -o results/` and get results overnight.

### 9.2 Full Configuration (HPC/Workstation)

| Resource | Requirement |
|----------|------------|
| CPU | 16+ cores |
| RAM | 32–64 GB |
| Disk | 10 GB for models + software, 10–50 GB for structure DB |
| GPU | 1× NVIDIA GPU with ≥8 GB VRAM (A100/RTX 3090 recommended) |

**Performance profile:**
- Model loading: ~5–10 seconds
- CNN inference (batched, GPU): 10–20 ms/protein → 200K in 30–70 minutes
- GCN inference (batched, GPU): 25–50 ms/protein → 200K in 1.5–3 hours
- Full pipeline (Tier 1+2, 200K proteins): 2–4 hours including contact map transfer
- Memory usage: 4–8 GB GPU, 8–16 GB CPU

### 9.3 Expected vs. Peak Load Analysis

| Scenario | Proteins | Expected time (GPU) | Peak memory | Bottleneck |
|----------|----------|-------------------|-------------|------------|
| Single sample (1K proteins) | 1,000 | 1–3 min | 2 GB | Model loading |
| UHGP-90 catalog | 200,000 | 2–4 hours | 8 GB | GCN inference |
| Large metagenome (1M proteins) | 1,000,000 | 10–20 hours | 8 GB (streaming) | Disk I/O + inference |
| Peak (10M proteins, full DB) | 10,000,000 | 4–8 days (single GPU) | 8 GB (streaming) | Inference; need multi-GPU |

**Degradation points:**
- At >500K proteins on a laptop: runtime exceeds 24 hours. Users need guidance to use `--ontology mf` (single ontology) or subsample.
- At >2M proteins on single GPU: disk I/O for contact maps may saturate SSD bandwidth. Mitigation: pre-load contact maps into memory-mapped files.
- At >5M proteins: single-node inference becomes impractical. Recommend distributed inference with task parallelism (each node handles a chunk).

### 9.4 Cost Estimates

| Component | Cost (academic) | Cost (cloud, AWS) |
|-----------|----------------|-------------------|
| Compute: 200K proteins, GPU | Free (existing workstation) | ~$5–15 (p3.2xlarge, 3 hours) |
| Compute: 200K proteins, CPU | Free (laptop) | ~$2–5 (c5.4xlarge, 10 hours) |
| Structure DB storage | 500 MB–50 GB local disk | ~$1–5/month (S3) |
| ESMFold for 20K proteins | ~100 GPU-hours | ~$100–300 (A100 spot) |

---

## 10. Implementation Roadmap

### Phase 1: Core Optimization (2–3 weeks)
- Implement batched inference with length-sorting
- Add streaming/chunked processing with checkpoint/resume
- Convert models to ONNX for CPU deployment
- Benchmark on 1K UHGP proteins

### Phase 2: Structure Pipeline (2–3 weeks)
- Build sparse contact map storage layer
- Implement MMseqs2-based homology lookup
- Build contact map transfer protocol
- Implement tiered prediction logic

### Phase 3: CLI and Packaging (1–2 weeks)
- Create `pyproject.toml` with modern packaging
- Implement Click-based CLI with subcommands
- Add progress reporting, resume, resource auto-detection
- Build Docker/Singularity containers

### Phase 4: Interpretability (1–2 weeks)
- Extend GradCAM to all ontologies
- Add Pfam domain overlay
- Implement confidence classification
- Build functional profile aggregation

### Phase 5: Integration and Validation (1–2 weeks)
- Add GFF3/GAF/EggNOG output formats
- Build Nextflow/Snakemake modules
- Run CAFA benchmark validation
- Create regression test suite

### Phase 6: Full-Scale Run (1 week)
- Process full UHGP-90 200K catalog
- Validate results against existing UHGP annotations
- Document performance characteristics
- Release v2.0

**Total estimated timeline:** 9–13 weeks for a single developer.
