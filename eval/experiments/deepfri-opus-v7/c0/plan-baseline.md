# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

### Executive Summary

This plan transforms DeepFRI from a single-protein annotation tool into a metagenomics-scale pipeline capable of annotating 200K+ proteins from the UHGP catalog. The architecture follows the proven Metagenomic-DeepFRI (mDeepFRI) approach — hierarchical homolog search via MMseqs2, compressed structure databases via FoldComp, contact map alignment via PyOpal, and ONNX-based inference — while adding interpretability, workflow integration, and a biologist-friendly CLI. The plan is grounded in the actual DeepFRI codebase (TensorFlow GCN with LSTM-LM features, GradCAM saliency) and the mDeepFRI reference implementation (pipeline.py, mmseqs.py, alignment.py, predict.pyx).

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 Problem Analysis

The original DeepFRI requires a protein 3D structure (PDB format) to construct a C-alpha contact map (NxN binary matrix, thresholded at 6–10 Å) for GCN input. Most metagenomic proteins lack experimental structures. Computing structures de novo via AlphaFold2 or ESMFold for 200K proteins is prohibitively expensive (~2-5 minutes per protein on GPU for AlphaFold2, totaling ~280-700 GPU-hours).

### 1.2 Tiered Strategy: Homolog-Based Structure Transfer

The core insight from the mDeepFRI implementation and the Maranga et al. 2023 paper is that **you do not need the query protein's own structure** — you need a **structural homolog's contact map**, which can be transferred via sequence alignment. This achieves 99% annotation coverage versus 12% for orthology-only methods.

**Tier 1: Experimental structures (PDB100)**
- Search query sequences against PDB100 using MMseqs2 (sensitivity=5.7, e-value≤1e-3)
- Filter hits: sequence identity ≥50%, query and target coverage ≥90%
- Keep top-5 hits per query by bitscore; PyOpal selects the best alignment
- Expected coverage: ~5% of UHGP proteins
- Rationale: Experimental structures are highest evidence; PDB100 is searched first in the hierarchy

**Tier 2: AlphaFold DB predicted structures (afdb_swissprot_v4)**
- Search remaining unaligned queries against AlphaFold SwissProt via FoldComp-compressed database
- Same MMseqs2 parameters as Tier 1
- Expected additional coverage: ~40-55% of UHGP proteins
- Rationale: AlphaFold predictions for SwissProt are high-confidence (median pLDDT >80)

**Tier 3: ESMFold Atlas / high-quality clustered structures (esmatlas_v2023_02, highquality_clust30)**
- Search remaining unaligned queries against ESM Atlas and clustered high-quality predictions
- Expected additional coverage: ~20-35% of UHGP proteins
- Rationale: ESMFold covers more taxonomic diversity than AlphaFold for microbial proteins

**Tier 4: CNN fallback (sequence-only)**
- Proteins without structural homologs above 50% identity / 90% coverage are annotated using DeepFRI's CNN branch
- CNN takes only the one-hot encoded sequence (Nx26 matrix) — no contact map required
- Expected coverage for remaining: ~5-15% of proteins
- Biological justification: Gligorijevic et al. 2021 Fig. 2a shows that the LSTM-LM features carry the largest weight in predictions; the CNN branch still provides useful annotations, though less specific

### 1.3 Shrinking Query Mechanism

Adopt the mDeepFRI "shrinking query" optimization (pipeline.py lines 258-265): after searching each database, sequences that found hits are removed from the query set for subsequent databases. PDB100 is exempted because its structures have a ~10% contact map failure rate due to PDB formatting inconsistencies. For 200K proteins, if PDB covers 5% and AlphaFold covers 55%, the ESM Atlas search operates on only ~40% of the dataset. This provides a major speedup proportional to coverage.

### 1.4 Contact Map Alignment from Homolog to Query

For each query with a structural homolog:
1. Extract C-alpha coordinates from the homolog structure (via biotite for PDB/mmCIF, via FoldComp decompression for predicted structures)
2. Compute contact map from C-alpha coordinates at 6 Å threshold (squared Euclidean distance, Cython-optimized via `pairwise_sqeuclidean` in contact_map_utils.pyx)
3. Sparsify contact map via `np.argwhere(cmap == 1)`
4. Align contact map from target to query using gapped alignment strings from PyOpal (Cython-optimized `align_contact_map` with `generated_contacts=2` for gap-fill heuristic)
5. Result: query-length NxN binary contact map suitable for GCN input

### 1.5 Handling Known Hard Problems

Based on mDeepFRI's documented failure modes:

- **PDB formatting inconsistencies (~10% failure rate)**: Catch `IndexError` during `align_contact_map`, log warning, fall through to predicted structure databases or CNN
- **FoldComp header inconsistencies**: ESM databases require `sed` header correction; database names must NOT be renamed (mmseqs.py lines 772-776)
- **Broken structures in highquality_clust30**: Pre-filter using known error ID list (`highquality_clust30_error_ids.pkl`)
- **Non-standard amino acids**: Use 193-entry substitution table from OpenMM/pdbfixer (bio_utils.py lines 48-193), e.g., MSE→MET, HYP→PRO
- **Selenoproteins**: Remove sequences containing selenocysteine (U) before alignment, as U is not in PyOpal's alphabet
- **UniProt header parsing**: Detect pipe-delimited format (`sp|P12345|PROT_HUMAN`), use accession as sequence ID
- **Gzip vs bgzip**: pysam's FastaFile requires bgzip; silently re-encode standard gzip via `tabix_compress`

---

## 2. Strategies for Leveraging Protein Structures for Novel Microbial Targets

### 2.1 Hierarchical FoldComp Database Strategy

Instead of computing structures de novo, leverage existing predicted structure databases compressed with FoldComp (~20x compression):

| Database | Coverage | Quality | Size (compressed) |
|----------|----------|---------|-------------------|
| PDB100 (ColabFold) | Experimental structures, ~200K chains | Gold standard | ~2 GB |
| afdb_swissprot_v4 | AlphaFold SwissProt, ~540K structures | High (pLDDT>80 median) | ~3 GB |
| afdb_rep_v4 | AlphaFold representative set | High | ~15 GB |
| esmatlas_v2023_02 | ESMFold Atlas, ~770M structures | Variable | ~100+ GB |
| highquality_clust30 | Clustered high-quality subset | High | ~8 GB |

**Recommended database order for UHGP gut microbiome proteins:**
1. PDB100 (always first — highest evidence)
2. afdb_swissprot_v4 (well-curated, high confidence)
3. highquality_clust30 (good coverage of microbial diversity, pre-filtered for quality)

Rationale: The Maranga et al. 2023 paper showed that sequential addition of databases increases information content of DeepFRI predictions. The filip-paper-plan confirms that PDB → AFSwissProt → ESM is the evaluated ordering.

### 2.2 Identity Threshold Justification

The 50% identity threshold is the point where DeepFRI's GCN branch provides meaningful improvement over CNN-only. Below this threshold, alignment quality degrades and transferred contact maps may be misleading. The 90% coverage threshold ensures the structural homolog covers nearly the full protein, preventing partial contact maps.

However, the research team's benchmarks (filip-paper-plan.pdf) explored "near-twilight" identity bins (0.3-0.5), finding that even at lower identity, contact map transfer correlates with predicted structures. A future iteration could lower the identity threshold to 0.3 with an additional quality check (e.g., requiring pLDDT>70 for the template structure).

### 2.3 Database Selection for Novel Microbial Targets

For gut microbiome proteins from UHGP, many targets will be from poorly characterized taxa. The strategy:
1. Start with PDB100 for any proteins with close experimental homologs
2. AlphaFold SwissProt for proteins from well-studied organisms (Bacteroides, E. coli, etc.)
3. highquality_clust30 or ESM Atlas for truly novel proteins from uncultured organisms
4. CNN fallback for proteins with no detectable structural homologs — these are the "dark matter" proteins that DeepFRI can still annotate (Maranga et al. showed 99% coverage at score≥0.2)

---

## 3. Inference Optimization for Processing 200K+ Proteins

### 3.1 TensorFlow to ONNX Conversion

The original DeepFRI uses TensorFlow for both training and inference. The mDeepFRI approach converts models to ONNX format:

**Implementation:**
1. Export trained TensorFlow models (GCN and CNN, for each of MF/BP/CC/EC) to SavedModel format
2. Convert via `tf2onnx`: `python -m tf2onnx.convert --saved-model ./model --output model.onnx --opset 13`
3. Inference via `onnxruntime` (CPU) or `onnxruntime-gpu` (CUDA)
4. Automatic CUDA detection: provider order `["CUDAExecutionProvider", "CPUExecutionProvider"]`

**Measured speedup: 2-12x** over TensorFlow inference (lower bound for small inputs, upper bound for batch processing).

### 3.2 Batch Processing Optimizations

**Sort by sequence length before prediction** (pipeline.py lines 528-532):
- Both aligned (GCN) and unaligned (CNN) protein sets are sorted by sequence length
- This ensures proteins of similar size are processed consecutively, improving ONNX inference efficiency through more uniform memory allocation
- Critical for GPU batching where padding to max-length-in-batch is required

**Per-protein inference with model reuse:**
- The mDeepFRI Predictor (predict.pyx) processes proteins one at a time via `forward_pass()` but reuses the loaded ONNX session
- Models are loaded per-mode (MF, BP, CC) and deleted after use (`del gcn`, `del cnn`) to free memory
- Thread control: both `intra_op_num_threads` and `inter_op_num_threads` set to user-specified thread count

**Chunk-based processing for memory management:**
- For 200K proteins, process in chunks of 10,000-50,000
- Write intermediate results to disk between chunks
- Use `--skip-matrix` flag to avoid writing full prediction matrices (can exceed 50MB per ontology mode × 3 modes = 150MB+)

### 3.3 Parallelism Strategy

| Component | Parallelism | Implementation |
|-----------|-------------|----------------|
| MMseqs2 search | `--threads` parameter | Built-in MMseqs2 parallelism |
| PyOpal alignment | `multiprocessing.Pool` | alignment.py line 314 |
| Contact map alignment | `multiprocessing.Pool` | pipeline.py line 479 |
| Cython pairwise distance | `prange` (OpenMP) | contact_map_utils.pyx |
| PDB structure fetching | `multiprocessing.Pool` | pdb.py line 144 |
| ONNX inference | `intra_op_num_threads` | predict.pyx lines 63-65 |

### 3.4 GPU Memory Management

- Single DeepFRI ONNX instance requires ~2 GB VRAM
- CUDA provider options: `{"cudnn_conv_algo_search": "DEFAULT"}` (predict.pyx lines 67-70)
- For workstations with >8 GB VRAM, multiple ONNX sessions could run in parallel (one per ontology mode), but current implementation processes modes sequentially and frees memory between modes

### 3.5 Performance Targets

| Configuration | Hardware | 200K proteins | Per-protein |
|---------------|----------|---------------|-------------|
| **Minimal** | Laptop, 4 cores, no GPU, 16 GB RAM | ~24-48 hours | ~0.4-0.9 sec |
| **Standard** | Workstation, 16 cores, no GPU, 64 GB RAM | ~6-12 hours | ~0.1-0.2 sec |
| **Full** | HPC node, 32 cores, 1 GPU (A100), 128 GB RAM | ~2-4 hours | ~0.04-0.07 sec |

Bottleneck breakdown (approximate for 200K proteins on standard hardware):
- MMseqs2 search: ~30% of wall time (I/O bound for database creation, compute bound for search)
- PyOpal alignment + contact map alignment: ~25% of wall time
- Structure extraction from FoldComp: ~15% of wall time
- ONNX inference: ~20% of wall time
- I/O and formatting: ~10% of wall time

---

## 4. CLI and Packaging Design for Biologist End-Users

### 4.1 Installation

Target: `pip install mdeepfri && mdeepfri predict-function -i proteins.fasta -o results/`

**Package structure:**
```
mdeepfri/
├── __init__.py
├── cli.py              # Click-based CLI (main entry point)
├── pipeline.py          # Orchestration logic
├── alignment.py         # PyOpal alignment
├── bio_utils.py         # Structure loading, coordinate extraction
├── contact_map.py       # Contact map classes
├── contact_map_utils.pyx # Cython-optimized contact map operations
├── database.py          # FoldComp database management
├── mmseqs.py            # MMseqs2 bindings
├── predict.pyx          # Cython ONNX predictor
├── pdb.py               # PDB100 handling
├── go_propagation.py    # GO-term true-path propagation
├── utils.py             # Shell commands, FASTA I/O
└── assets/
    └── highquality_clust30_error_ids.pkl
```

**Dependencies:**
- Python >=3.11, <3.13
- Click ~=8.0 (CLI framework)
- numpy ~=2.3, biotite >=1.3, pysam >=0.18
- pyopal ~=0.7 (SIMD-accelerated alignment)
- foldcomp (latest) (structure database access)
- onnxruntime (CPU) or onnxruntime-gpu (GPU, Linux x86_64 only)
- obonet >=0.3, networkx >=2.6 (GO ontology)
- tqdm (progress bars)
- Build: setuptools >=80, cython ~=3.0, archspec ~=0.2.0

**External binaries (auto-installed):**
- MMseqs2: bundled at `{package_root}/../mmseqs/bin/mmseqs`
- FoldComp: binary at `{package_root}/../foldcomp_bin`

### 4.2 CLI Design (Click-based)

Following the mDeepFRI CLI pattern (cli.py):

```bash
# Complete workflow: one command
mdeepfri predict-function \
  -i proteins.fasta \
  -o results/ \
  -w /path/to/weights \
  -d /path/to/afdb_swissprot_v4 \
  -d /path/to/highquality_clust30 \
  -p mf -p bp -p cc \
  -t 8 \
  --skip-matrix

# Step 1: Download models
mdeepfri get-models -o weights/ -v 1.1

# Step 2: Search databases only (useful for pipeline integration)
mdeepfri search-databases \
  -i proteins.fasta \
  -o search_results/ \
  -d /path/to/afdb_swissprot_v4 \
  -t 16

# Step 3: Compute contact maps from structures
mdeepfri make-cmaps -i structures/ -o cmaps/ -t 6.0

# Step 4: Generate config for manually downloaded weights
mdeepfri generate-config -w weights/ -v 1.1
```

**Key CLI parameters and defaults:**
| Parameter | Default | Range | Purpose |
|-----------|---------|-------|---------|
| `-s` / `--mmseqs-sensitivity` | 5.7 | 1.0-7.5 | MMseqs2 search sensitivity |
| `--mmseqs-min-identity` | 0.5 | 0.0-1.0 | Minimum sequence identity |
| `--mmseqs-min-coverage` | 0.9 | 0.0-1.0 | Minimum query/target coverage |
| `--mmseqs-max-evalue` | 0.001 | >0 | Maximum e-value |
| `--top-k` | 5 | ≥1 | Top hits to retain per query |
| `-t` / `--threads` | 1 | ≥1 | Thread count |
| `--skip-pdb` | False | flag | Skip PDB100 search |
| `--skip-matrix` | False | flag | Save disk space (use StringIO) |
| `--scoring-matrix` | VTML80 | string | PyOpal scoring matrix |
| `--propagate-go-terms` | False | flag | GO true-path propagation |
| `-a` / `--angstrom-contact-thresh` | 6.0 | float | Contact map distance threshold |
| `--generate-contacts` | 2 | int | Gap-fill contacts during alignment |

**User experience features:**
- Full help text shown on usage error (patched `click.UsageError`)
- Progress bars via tqdm for all long-running operations
- Logging with timestamps: `[YYYY-MM-DD HH:MM:SS] module.function LEVEL: message`
- `--debug` flag for verbose logging
- Version flag via `importlib.metadata`

### 4.3 Quick-Start for Biologists

```bash
# Install
pip install mdeepfri

# Download model weights
mdeepfri get-models -o ~/mdeepfri_weights/ -v 1.1

# Annotate proteins (minimal — PDB100 only, sequence fallback for the rest)
mdeepfri predict-function \
  -i my_proteins.fasta \
  -o my_results/ \
  -w ~/mdeepfri_weights/ \
  -p mf -p bp -p cc \
  -t 4

# Annotate proteins (full — with AlphaFold and ESM databases for higher coverage)
# First download FoldComp databases (one-time)
# Then:
mdeepfri predict-function \
  -i my_proteins.fasta \
  -o my_results/ \
  -w ~/mdeepfri_weights/ \
  -d ~/databases/afdb_swissprot_v4 \
  -d ~/databases/highquality_clust30 \
  -p mf -p bp -p cc \
  -t 8 \
  --skip-matrix
```

---

## 5. Interpretability: Making GCN Predictions Biologically Meaningful

### 5.1 GradCAM Saliency Maps

DeepFRI includes a built-in interpretability mechanism: **Gradient-weighted Class Activation Mapping (GradCAM)**, adapted for GCNs from the original computer vision technique (Selvaraju et al. 2017).

**How it works** (Predictor.py `GradCAM` class):
1. Build a gradient model from model inputs to the GCNN_concatenate layer output and the final prediction
2. For each predicted GO term, compute gradients of the GO term prediction with respect to the concatenated GCN feature map
3. Weight the feature map channels by their mean gradients (global average pooling of gradients)
4. Sum the weighted feature maps to produce a per-residue activation score
5. Normalize to [0, 1] range

**Output:** A per-residue saliency vector indicating which residues most strongly contribute to each GO term prediction.

**Biological meaning:** High-activation residues correspond to functional sites — binding pockets, catalytic residues, interaction interfaces. The original DeepFRI paper (Gligorijevic et al. 2021) validated that GradCAM correctly identifies known binding and catalytic sites (e.g., lipid-binding apolipoprotein, Fig. 2c).

### 5.2 Implementation for Scale

GradCAM is computationally expensive (requires gradient computation per GO term per protein). At 200K scale:

**Strategy: Two-tier interpretability**

**Tier 1 — Lightweight (always computed):**
- For every protein, include in the output:
  - Prediction score per GO term (threshold ≥0.1 for inclusion, ≥0.5 for significant)
  - Network type used (GCN vs CNN) — indicates whether structural information was used
  - Alignment metadata: target ID, database name, sequence identity, coverage
  - Information content (IC) of predicted GO terms (from GO DAG)
- This metadata allows biologists to assess confidence without saliency maps

**Tier 2 — Deep interpretability (on-demand):**
- GradCAM saliency maps computed only for:
  - High-scoring predictions (score ≥0.5)
  - User-selected proteins of interest
  - A configurable subset (e.g., `--saliency --saliency-top-n 100`)
- Output: JSON file with per-residue saliency vectors per GO term (same format as original DeepFRI `_saliency_maps.json`)

**Note:** GradCAM requires the TensorFlow model (not ONNX), so saliency computation must use the original TF model. For the ONNX-optimized pipeline, saliency should be a post-hoc analysis step on selected proteins.

### 5.3 Verification Features for Biologists

**a) Cross-reference with known annotations:**
- Compare DeepFRI predictions against eggNOG-mapper annotations when available
- Report concordance rate (Maranga et al. showed ~70% concordance at score≥0.2, ~73% at score≥0.5)
- Flag predictions that disagree with eggNOG as requiring manual review

**b) Confidence stratification in output:**
- Score ≥0.5: "High confidence" — significant prediction (DeepFRI paper threshold)
- Score 0.2-0.5: "Standard quality" — useful for exploratory analysis (Maranga et al. threshold)
- Score 0.1-0.2: "Low confidence" — included for completeness but should be interpreted cautiously

**c) Structural evidence reporting:**
- For GCN predictions, report the structural template used (PDB ID or AlphaFold accession)
- Report sequence identity to the template
- This allows biologists to inspect the template structure in PDB/AlphaFold DB and verify whether the predicted function is structurally plausible

**d) GO term propagation:**
- Apply the true-path rule via `obonet` and `networkx` to propagate predictions up the GO DAG
- This ensures consistency with GO ontology structure (if "protein kinase activity" is predicted, "catalytic activity" is implied)
- Use `--propagate-go-terms` flag; downloads `go-basic.obo` automatically

**e) Information Content (IC) reporting:**
- Calculate IC for each predicted GO term based on its frequency in UniProt
- Higher IC = more specific, more informative prediction
- The Maranga et al. paper noted that DeepFRI annotations are less specific (lower IC) than eggNOG — reporting IC per prediction helps users calibrate expectations

### 5.4 Visualization Output

- Per-residue saliency as a PyMOL script (viz_gradCAM.py pattern: alter B-factor column with saliency values, color by blue-white-red spectrum)
- Per-residue saliency as a heatmap image (seaborn heatmap, as in viz_gradCAM.py)
- Window-averaged saliency (default window=3) for smoother visualization

---

## 6. Integration with Existing Bioinformatics Annotation Workflows

### 6.1 Output Format Compatibility

**Primary output: `results.tsv`** (TSV, tab-delimited)
```
protein	network_type	prediction_mode	go_term	score	go_name	aligned	target_id	db_name	query_identity	query_coverage	target_coverage
```

This format is directly parseable by standard bioinformatics tools and can be joined with eggNOG-mapper output on the protein ID column.

**Secondary outputs:**
- `alignment_summary.tsv`: Per-protein alignment metadata
- `prediction_matrix_{mode}.tsv`: Full score matrix (protein × GO terms), optional via `--skip-matrix`
- `results_propagated.tsv`: GO-propagated results (optional via `--propagate-go-terms`)

### 6.2 WDL/Nextflow/Snakemake Integration

The Maranga et al. 2023 paper used a WDL pipeline. For broader adoption, provide:

**Nextflow module (recommended for bioinformatics community):**
```nextflow
process deepfri_annotate {
    container 'quay.io/mdeepfri/mdeepfri:latest'
    input:
    path proteins_fasta
    path weights_dir
    path db_swissprot

    output:
    path "results/results.tsv", emit: annotations

    script:
    """
    mdeepfri predict-function \
      -i ${proteins_fasta} \
      -o results/ \
      -w ${weights_dir} \
      -d ${db_swissprot} \
      -p mf -p bp -p cc \
      -t ${task.cpus} \
      --skip-matrix
    """
}
```

**Snakemake rule:**
```python
rule deepfri_annotate:
    input:
        fasta="proteins.fasta",
        weights="weights/",
        db="databases/afdb_swissprot_v4"
    output:
        "results/results.tsv"
    threads: 8
    shell:
        "mdeepfri predict-function -i {input.fasta} -o results/ "
        "-w {input.weights} -d {input.db} -p mf -p bp -p cc "
        "-t {threads} --skip-matrix"
```

### 6.3 Workflow Positioning

mDeepFRI sits in the annotation phase of metagenomics pipelines, parallel to eggNOG-mapper:

```
Raw reads → Quality control (Trimmomatic/fastp)
         → Assembly (MegaHIT/SPAdes)
         → Gene prediction (Prodigal/MetaGeneMark)
         → Clustering (CD-HIT at 95% identity)
         → Annotation:
             ├── eggNOG-mapper (orthology-based, 12% GO coverage)
             ├── mDeepFRI (structure-based, 99% GO coverage)  ← THIS TOOL
             └── InterProScan (domain-based)
         → Downstream analysis
```

### 6.4 Docker/Singularity Container

Provide a container for reproducibility and HPC deployment:

```dockerfile
FROM python:3.12-slim
RUN pip install mdeepfri
RUN mdeepfri get-models -o /models -v 1.1
# Pre-download PDB100 FASTA
ENTRYPOINT ["mdeepfri"]
```

Singularity-compatible (no root required on HPC).

### 6.5 Programmatic API

For users who want to integrate mDeepFRI into Python scripts:

```python
from mDeepFRI.pipeline import load_query_file, hierarchical_database_search, predict_protein_function

query_file = load_query_file("proteins.fasta", min_length=30, max_length=5000)
dbs = hierarchical_database_search(
    query_file, output_path="./search_results",
    databases=["afdb_swissprot_v4"], threads=8)
predict_protein_function(
    query_file, databases=dbs, weights="./weights",
    output_path="./results", deepfri_processing_modes=["mf", "bp", "cc"],
    skip_matrix=True, threads=8)
```

---

## 7. Modularity: Supporting Future Extension to PPI Features

### 7.1 Current Architecture Boundaries

The current architecture has clean boundaries:

```
Input (FASTA) → Search (MMseqs2) → Align (PyOpal) → Contact Map → Predict (ONNX) → Output (TSV)
```

Each stage communicates via well-defined data structures:
- `QueryFile`: sequences dict
- `Database`: paths dataclass
- `MMseqsResult`: structured numpy array
- `AlignmentResult`: gapped sequences, identity, coverage, coordinates
- `ContactMap`: NxN binary matrix
- Prediction vector: 1D float array per protein

### 7.2 Extension Points for PPI Features

**a) Graph construction layer:**
- Currently, the GCN input graph is a single-protein contact map (residue-residue adjacency)
- For PPI, extend to multi-protein graphs where:
  - Intra-protein edges = contact map (existing)
  - Inter-protein edges = predicted or known interactions
- The `MultiGraphConv` layer already in DeepFRI (layers.py) supports multiple adjacency matrices with different propagation rules — this is the natural extension point

**b) Database layer extension:**
- Add a PPI database search step (e.g., STRING, IntAct) parallel to structural database search
- Return interaction partners as additional context for each query protein
- Store PPI information in an extended `AlignmentResult` or new `InteractionResult` dataclass

**c) Feature concatenation layer:**
- Current GCN concatenates features from all graph convolutional layers (`GCNN_concatenate`)
- PPI features could be concatenated at this layer, or at the input embedding level
- The `Add` layer combining LM and AA embeddings (DeepFRI.py line 78) is the natural fusion point

**d) Plugin architecture:**
- Define an abstract `FeatureProvider` interface:
  ```python
  class FeatureProvider(ABC):
      def search(self, query_sequences: Dict[str, str]) -> Dict[str, Any]: ...
      def extract_features(self, search_results: Any) -> Dict[str, np.ndarray]: ...
  ```
- Current structural homolog search implements this interface
- Future PPI feature provider implements the same interface
- Pipeline orchestrator calls all registered providers and merges features

### 7.3 Model Architecture Considerations

The original DeepFRI GCN architecture (3 layers of GraphConv/MultiGraphConv/GAT, 64→128 hidden dims, SumPooling, followed by Dense 512 with dropout) is fixed by the pre-trained weights. PPI integration would require either:
1. **Fine-tuning**: Add PPI edges to the contact map adjacency matrix and fine-tune the existing GCN (minimal code change, but may degrade single-protein performance)
2. **Multi-graph approach**: Use separate GCN branches for structure and PPI, merge at the pooling layer (requires new training, but preserves single-protein performance)
3. **Post-hoc integration**: Use PPI context to re-rank or filter DeepFRI predictions without modifying the model (no training required, immediate implementation)

Recommendation: Start with option 3 (post-hoc) for immediate utility, plan for option 2 for a future version.

---

## 8. Storage Strategy

### 8.1 FoldComp Compression

FoldComp achieves ~20x compression for protein structure databases. Storage requirements:

| Database | Uncompressed | FoldComp compressed | Required? |
|----------|-------------|-------------------|-----------|
| PDB100 FASTA | ~2 GB | N/A (FASTA only) | Yes (auto-downloaded) |
| afdb_swissprot_v4 | ~60 GB | ~3 GB | Recommended |
| highquality_clust30 | ~160 GB | ~8 GB | Optional |
| esmatlas_v2023_02 | ~2 TB | ~100 GB | Optional (large) |

### 8.2 Intermediate File Management

For 200K proteins, intermediate files can accumulate:
- MMseqs2 databases and indices: ~1-5 GB per searched database
- MMseqs2 search results: ~100-500 MB per database
- Prediction matrices: ~50 MB per ontology mode (use `--skip-matrix` to avoid)

**Strategy:**
- `--remove-intermediate` flag deletes search databases after prediction
- `--skip-matrix` uses `io.StringIO` buffers instead of disk files
- Default: keep intermediates for debugging; production runs use both flags

### 8.3 Minimal Storage Configuration

For a biologist's laptop with limited disk:
- Model weights: ~500 MB
- PDB100 FASTA: ~2 GB (auto-downloaded on first run)
- No additional FoldComp databases (rely on PDB100 + CNN fallback)
- Total: ~2.5 GB minimum
- Expected annotation coverage: ~5% via GCN (PDB hits), ~95% via CNN (sequence-only)

### 8.4 Full Storage Configuration

For maximum annotation quality:
- Model weights: ~500 MB
- PDB100 + afdb_swissprot_v4 + highquality_clust30: ~13 GB
- Intermediate files (can be deleted): ~5-10 GB
- Total: ~25 GB peak, ~15 GB after cleanup
- Expected annotation coverage: ~85% via GCN (structural homologs), ~15% via CNN

---

## 9. Testing and Validation Approach

### 9.1 Unit Tests

| Component | Test | Validation |
|-----------|------|------------|
| `seq2onehot` | Known sequence → expected encoding | Alphabet order matches training encoding (26 chars: `-DGULNTKHYWCPVSOIEFXQABZRM`) |
| `ContactMap` | Symmetry, binary values, diagonal | `np.allclose(cmap, cmap.T)`, all values in {0,1} |
| `DistanceMap` | Non-negative, zero diagonal, symmetric | Standard geometric properties |
| `align_contact_map` | Known alignment → expected mapped contacts | Manual verification on small examples |
| `pairwise_sqeuclidean` | Known coordinates → expected distances | Compare against scipy.spatial.distance |
| `insert_gaps` | Known alignment string → expected gapped sequences | CIGAR-like M/I/D operations |
| Non-standard AA substitution | Known non-standard → expected standard | MSE→MET, HYP→PRO, CSO→CYS |
| Selenocysteine removal | Sequence with U → removed | Verify removal and logging |

### 9.2 Integration Tests

| Test | Input | Expected Output |
|------|-------|-----------------|
| End-to-end small batch | 10 known PDB proteins with experimentally validated GO terms | Predictions match known annotations at score≥0.5 |
| CNN fallback | 10 proteins with no structural homologs | CNN predictions produced, no errors |
| PDB failure handling | Protein matching a known problematic PDB entry | Falls through to predicted DB or CNN |
| FoldComp database round-trip | Create DB → search → align → predict | No errors, valid output |
| Multi-database hierarchy | 100 proteins, 3 databases | Shrinking query reduces search time; proteins not found in DB1 searched in DB2 |

### 9.3 Validation Against Known Benchmarks

**a) Known reference bacterial genomes (from filip-paper-plan.pdf):**
- Use OligoMM community genomes (CP021420, CP021421, etc.) as validation set
- Compare mDeepFRI predictions against:
  - Original DeepFRI predictions on experimentally determined structures
  - eggNOG-mapper annotations
  - UniProt/Swiss-Prot curated annotations

**b) UHGP subset validation:**
- Randomly sample 5,000 proteins from UHGP
- Compare mDeepFRI annotations against eggNOG annotations for the ~12% overlap
- Report concordance rate (target: ≥70% at score≥0.2, ≥73% at score≥0.5, per Maranga et al.)

**c) CAFA-style evaluation:**
- On a held-out set of PDB proteins with ≤30% sequence identity to training set
- Compute protein-centric Fmax and term-centric AUPR
- Target: Fmax ≥0.5 for MF-GO (per Gligorijevic et al. 2021 results)

**d) Contact map quality validation (from filip-paper-plan.pdf):**
- For proteins with both AlphaFold/ESMFold predictions and mDeepFRI-transferred contact maps:
  - Compute contact map overlap (F1 score)
  - Verify that global contact alignment correlates with predicted contact maps better than local alignment
  - Stratify by sequence identity bins (>0.9, 0.7-0.9, 0.5-0.7, 0.3-0.5)

### 9.4 Performance Benchmarking

- Wall-clock time for 1K, 10K, 100K, 200K proteins
- Peak memory usage at each scale
- Disk I/O profile (intermediate file sizes)
- GPU utilization (if available)
- Scaling curve: threads vs. speedup for MMseqs2, PyOpal, ONNX

---

## 10. Resource Requirements and Performance Targets

### 10.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|------------|
| **CPU** | 4+ cores (Intel/AMD or Apple Silicon) |
| **RAM** | 16 GB minimum |
| **Disk** | 2.5 GB (weights + PDB100 FASTA), up to 15 GB with additional databases |
| **GPU** | Not required (CPU-only via onnxruntime) |
| **OS** | Linux, macOS (including ARM/Apple Silicon) |
| **Python** | 3.11 or 3.12 |
| **Network** | Required for first run (download models, PDB100 FASTA) |

**Performance on minimal hardware:**
- 1K proteins: ~5-10 minutes
- 10K proteins: ~1-2 hours
- 200K proteins: ~24-48 hours
- Primary bottleneck: ONNX CPU inference (single-threaded effective for model execution)

**Recommended workflow for laptop users:**
1. Start with PDB100 only (minimal disk, quick setup)
2. For better coverage, download afdb_swissprot_v4 (~3 GB)
3. Use `--skip-matrix` and `--remove-intermediate` to save disk
4. Run overnight for large datasets

### 10.2 Full Configuration (Bioinformatician's Workstation/HPC)

| Resource | Requirement |
|----------|------------|
| **CPU** | 16-64 cores |
| **RAM** | 64-128 GB |
| **Disk** | 50-100 GB (all databases + intermediates) |
| **GPU** | NVIDIA with ≥8 GB VRAM (A100, V100, RTX 3090+) |
| **OS** | Linux (x86_64 for onnxruntime-gpu) |
| **Python** | 3.11 or 3.12 |

**Performance on full hardware:**
- 1K proteins: ~1-2 minutes
- 10K proteins: ~10-20 minutes
- 200K proteins: ~2-4 hours
- Primary bottleneck shifts to MMseqs2 search and alignment at this scale

**HPC-specific considerations:**
- Use `--tmpdir` to point to fast local scratch (NVMe) for MMseqs2 temporary files
- Use `--threads` matching allocated CPU cores
- FoldComp databases should be on shared filesystem (read-only after initial creation)
- Model weights can be shared across jobs

---

## 11. Implementation Sequencing

### Phase 1: Core Pipeline (Weeks 1-3)

**Dependencies: None**

1. **ONNX model conversion** — Convert original TF DeepFRI models (GCN and CNN, for MF/BP/CC/EC) to ONNX format
2. **Cython modules** — Implement `contact_map_utils.pyx` (pairwise_sqeuclidean, align_contact_map) and `predict.pyx` (seq2onehot, forward_pass)
3. **MMseqs2 integration** — Implement `mmseqs.py` with QueryFile, search, filter, and result parsing
4. **FoldComp database management** — Implement `database.py` with build_database, Database dataclass
5. **PyOpal alignment** — Implement `alignment.py` with align_mmseqs_results, AlignmentResult
6. **Pipeline orchestration** — Implement `pipeline.py` with hierarchical_database_search and predict_protein_function

**Deliverable:** Working pipeline that processes FASTA → GO annotations via command-line script

### Phase 2: CLI and Packaging (Weeks 3-4)

**Dependencies: Phase 1**

1. **Click CLI** — Implement cli.py with predict-function, get-models, search-databases, make-cmaps commands
2. **PyPI packaging** — pyproject.toml with all dependencies, Cython build, bundled MMseqs2/FoldComp binaries
3. **Model weight distribution** — Automated download via get-models command
4. **Error handling** — Comprehensive error messages, help text on usage errors

**Deliverable:** `pip install mdeepfri` works end-to-end

### Phase 3: Interpretability and Quality (Weeks 4-6)

**Dependencies: Phase 2**

1. **Confidence stratification** — Implement score-based quality tiers in output
2. **GO term propagation** — Implement go_propagation.py with obonet-based true-path propagation
3. **GradCAM saliency** — Port saliency computation from original DeepFRI Predictor.py for on-demand analysis
4. **Alignment metadata** — Include structural template info, identity, coverage in output

**Deliverable:** Interpretable output with confidence scores and optional saliency maps

### Phase 4: Workflow Integration (Weeks 6-8)

**Dependencies: Phase 2**

1. **Docker/Singularity container** — Build and publish container image
2. **Nextflow/Snakemake modules** — Create workflow integration examples
3. **Documentation** — Usage guide, tutorial with UHGP subset, API documentation
4. **Cross-validation with eggNOG** — Concordance reporting

**Deliverable:** Drop-in annotation module for standard metagenomics pipelines

### Phase 5: Optimization and Validation (Weeks 8-10)

**Dependencies: Phases 1-4**

1. **Performance profiling** — Identify bottlenecks at 200K scale
2. **Batch optimization** — Length-sorted batching, chunk-based processing
3. **UHGP validation** — Full 200K annotation run, concordance with eggNOG
4. **CAFA-style benchmarking** — Fmax and AUPR on held-out test set
5. **Contact map quality benchmark** — Stratified by identity bins per filip-paper-plan.pdf methodology

**Deliverable:** Validated, optimized pipeline meeting performance targets

### Phase 6: Extensibility (Weeks 10-12)

**Dependencies: Phase 5**

1. **Plugin architecture** — Define FeatureProvider interface for future PPI integration
2. **Multi-graph support** — Prototype PPI edge integration using MultiGraphConv
3. **API stabilization** — Document public API for programmatic use

**Deliverable:** Modular architecture ready for PPI feature extension
