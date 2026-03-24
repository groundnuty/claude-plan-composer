# Plan

## Metagenomic-DeepFRI: Scalability Plan for 200K+ Protein Function Prediction

### Executive Summary

This plan transforms DeepFRI from a single-protein analysis tool into a metagenomics-scale pipeline capable of annotating 200K+ proteins from the UHGP catalog. The architecture solves the core bottleneck — structure dependency — through homology-based contact map transfer using MMseqs2 sequence search against a tiered hierarchy of structure databases (PDB → AlphaFold → ESMFold). Inference is accelerated by converting TensorFlow models to ONNX Runtime. The system is packaged as a pip-installable CLI tool with biologist-friendly defaults and bioinformatician-level configurability.

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 Homology-Based Contact Map Transfer

The fundamental insight is that proteins sharing >50% sequence identity adopt similar folds, meaning their residue-residue contact patterns are conserved. Rather than computing structures de novo for each query protein, we search for structural homologs in existing databases and transfer their contact maps.

**Pipeline flow:**
```
Input FASTA (200K proteins)
  → MMseqs2 search against PDB sequences
  → MMseqs2 search against AlphaFold SwissProt (shrunk query set)
  → MMseqs2 search against ESMFold clusters (further shrunk query set)
  → Remaining unmatched proteins → CNN fallback (sequence-only)
```

**Key parameters:**
- **Sequence identity threshold**: 50% (default). This is the boundary below which contact map transfer quality degrades unpredictably. Filip's benchmarks show global F1 for contact map reconstruction remains above 0.9 at 50% identity, with variance increasing substantially below that.
- **Coverage threshold**: 90%. Ensures we do not transfer contact maps from partial domain matches that would leave most of the query's contact map empty.
- **MMseqs2 sensitivity**: 5.7 (on 1.0–7.5 scale). Balances runtime against homolog recovery — sensitivity 7.5 approaches BLAST-level recall but increases runtime dramatically.

**Shrinking query optimization:** After each database search, proteins with successful alignments are removed from the query set before searching the next database. If PDB captures 30% and AlphaFold captures another 50%, the ESMFold search processes only 20%. For 200K proteins, this reduces total search time by approximately 3–5×.

**Important nuance regarding PDB fallbacks:** PDB alignments fail approximately 10% of the time due to formatting issues (missing residues, non-standard amino acids, inconsistent chain labeling). Therefore, PDB hits are *not* removed from the query set before searching predicted structure databases — they are re-searched so that predicted structures can serve as fallbacks for failed PDB contact map extractions.

### 1.2 Tiered Database Quality Hierarchy

Databases are searched in strict quality order:

| Priority | Database | Source | Rationale |
|----------|----------|--------|-----------|
| 1 | PDB100 | Experimental (X-ray, cryo-EM, NMR) | Highest confidence — validated 3D coordinates |
| 2 | AlphaFold SwissProt | Computational (AF2) | High quality (median GDT >90 for high-confidence regions) |
| 3 | ESMFold clusters (highquality_clust30) | Computational (ESM) | Broadest coverage, lower average accuracy |

A protein matched to PDB at 60% identity produces a more reliable contact map than one matched to ESMFold at 80% identity, because experimental ground truth compensates for lower sequence similarity.

### 1.3 Contact Map Alignment Algorithm

When query and template differ in length (insertions/deletions), contact maps cannot be directly copied. The alignment algorithm uses PyOpal with the VTML80 scoring matrix for pairwise alignment refinement.

**Why VTML80 over BLOSUM62:** VTML80 is derived from a continuous-time Markov model parameterized at ~80 PAM units of evolutionary distance, better suited for the 30–60% identity range that dominates our search results. BLOSUM62 is optimized for closer homologs.

**Three-pass contact map transfer (implemented in Cython):**
1. Build residue index mapping from template to query using the alignment string (M/I/D notation from PyOpal).
2. For query insertions (no template residue), generate synthetic contacts to the `gc=2` nearest sequential neighbors. This assumes insertions maintain local backbone connectivity (biologically, insertions typically form loops connecting conserved secondary structure elements). Filip's benchmarks showed gc=2 provides the best balance of F1 score with narrow confidence intervals.
3. Translate all template contacts to query coordinates, set diagonal to 1, symmetrize.

**Contact threshold:** 6 Å between C-alpha atoms (following original DeepFRI convention). Implementation compares squared distances (36 Å²) to avoid square root computation — meaningful for proteins with >1000 residues where NxN distance matrices are computed.

### 1.4 Non-Standard Residue Handling

- **Substitution table**: 193 entries sourced from OpenMM's pdbfixer, mapping modified amino acids (e.g., selenomethionine MSE → MET) to standard equivalents.
- **Selenocysteine (U residue)**: Remove entirely from query set — cannot be represented in standard alignment alphabets.
- **Malformed PDB structures**: Log warning, fall through to predicted-structure databases.
- **Known broken FoldComp entries**: Maintain a pickled error-ID list for the `highquality_clust30` database; filter before processing to prevent segfaults in the Cython contact map alignment code.

### 1.5 CNN Fallback for Unmatched Proteins

For proteins with no structural homolog above the identity threshold in any database (~10% for UHGP, higher for divergent metagenomes), fall back to DeepFRI's CNN branch (sequence-only prediction). This produces broader but less specific GO term predictions with lower confidence than the GCN branch.

**Confidence stratification in output:** Every prediction is tagged with its evidence source:
- `GCN-PDB`: Structure transferred from experimental structure
- `GCN-AF`: Structure transferred from AlphaFold prediction
- `GCN-ESM`: Structure transferred from ESMFold prediction
- `CNN`: Sequence-only prediction (no structural homolog found)

This lets downstream users filter by confidence tier.

---

## 2. Storage Strategy

### 2.1 FoldComp for Compressed Structure Databases

AlphaFold DB v4 contains >200 million predicted structures. Storing as individual PDB files requires tens of terabytes. FoldComp compresses protein structures into a database format with ~100× compression while supporting random access to individual entries.

**Storage requirements for the pipeline:**
| Component | Size | Notes |
|-----------|------|-------|
| PDB100 (FoldComp) | ~3 GB | Experimental structures, clustered |
| AlphaFold SwissProt (FoldComp) | ~5 GB | ~550K high-quality predictions |
| ESMFold clust30 (FoldComp) | ~15 GB | Broadest coverage |
| MMseqs2 indices | ~2 GB per database | Prebuilt, cached after first run |
| ONNX models (4 ontologies) | ~8 GB total | MF, BP, CC, EC models |

**Total disk footprint:** ~35–40 GB for full installation.

### 2.2 Database Management

- **One-time build**: FASTA extraction from FoldComp and MMseqs2 index creation are cached. An `--overwrite` flag allows recovery from interrupted builds.
- **ESM header normalization**: ESM databases prepend "ESMFOLD V0 PREDICTION FOR" to FASTA headers; strip with sed during extraction.
- **Suffix sniffing**: Different databases use different file suffix conventions (some entries require ".pdb" appended to IDs). Implement a probe function that checks the database convention at initialization.
- **Automatic download**: PDB100 downloads automatically on first run. Larger databases (AlphaFold, ESMFold) download on demand when specified via CLI flags.

### 2.3 Temporary File Management

- Decompressed PDB structures from FoldComp are written to a temporary directory, processed, and cleaned up per-batch.
- Use Python's `tempfile` module with explicit cleanup to avoid accumulating gigabytes of decompressed files during 200K-protein runs.
- Concurrent runs use isolated temporary directories to prevent race conditions.

---

## 3. Inference Optimization

### 3.1 TensorFlow to ONNX Conversion

The original DeepFRI uses TensorFlow 1.x, which is effectively unmaintainable (specific CUDA version requirements, conflicts with modern Python, large memory footprint). Converting to ONNX format solves all three problems:

**Conversion process:**
1. Load each TensorFlow 1.x SavedModel/checkpoint (4 models: MF, BP, CC, EC).
2. Export to ONNX using `tf2onnx` with opset version ≥13 (required for graph convolution operations).
3. Apply ONNX Runtime graph optimizations: operator fusion, memory planning, constant folding.
4. Ship pre-converted ONNX models with the package — users never interact with TensorFlow.

**Expected speedup:** 2–12× over TensorFlow, depending on model and input size. Smaller proteins see larger relative speedups because overhead reduction dominates.

### 3.2 Hardware-Adaptive Execution

**Automatic GPU detection via ONNX Runtime provider system:**
- Linux x86: Install `onnxruntime-gpu`. At runtime, if CUDA libraries are available, use `CUDAExecutionProvider`; otherwise fall back to `CPUExecutionProvider`.
- macOS / ARM: Install `onnxruntime` (CPU-only). Use optimized CPU kernels (MKL-DNN on Intel, ACL on ARM).

**VRAM management:** A single DeepFRI ONNX model requires ~2 GB VRAM. Run the four ontology models (MF, BP, CC, EC) sequentially, explicitly deleting predictor objects after each to free GPU memory. Total peak VRAM: ~2 GB (not 8 GB).

### 3.3 Batch Processing Strategy

**Length-sorted batching:**
1. Sort all input proteins by sequence length.
2. Group into batches where proteins within a batch have similar lengths.
3. Pad to the maximum length within each batch (not the global maximum).
4. This minimizes padding waste — a batch of 300-residue proteins wastes far less compute than a batch mixing 100-residue and 2000-residue proteins.

**Batch size selection:**
- GPU: Dynamic batch sizing based on available VRAM. Start with batch_size=64 for proteins <500 residues; reduce for longer proteins. Target: keep VRAM usage under 80% of available.
- CPU: batch_size=16 (default). Larger batches provide diminishing returns on CPU due to memory bandwidth limitations.

**Memory management for large proteins:**
- Proteins >2000 residues generate adjacency matrices >16 MB (2000² × 4 bytes). Process these individually (batch_size=1) to avoid OOM.
- Implement a length-based batch size scheduler: `batch_size = min(64, max(1, 4_000_000 // (seq_len * seq_len)))`.

### 3.4 Parallelization Architecture

```
┌─────────────────────────────────────────────────────────┐
│                    Pipeline Stages                        │
├──────────┬──────────┬──────────────┬────────────────────┤
│ MMseqs2  │ FoldComp │ Contact Map  │  ONNX Inference    │
│ Search   │ Decomp.  │ Alignment    │  (GCN or CNN)      │
│ (I/O+CPU)│ (I/O)    │ (CPU/Cython) │  (GPU or CPU)      │
├──────────┴──────────┴──────────────┴────────────────────┤
│ Process Pool: Cython alignment across CPU cores          │
│ Async I/O:   FoldComp decompression overlapped with      │
│              alignment computation                        │
│ Sequential:  ONNX inference per ontology model            │
└─────────────────────────────────────────────────────────┘
```

- **MMseqs2 search**: Internally parallelized via `--threads`. Use all available cores.
- **Contact map alignment**: Parallelize across proteins using Python `multiprocessing.Pool`. Each worker runs the Cython alignment function independently. Filter error-ID proteins before dispatching to workers.
- **FoldComp decompression**: Pre-fetch and decompress the next batch's structures while the current batch undergoes alignment. Use a bounded queue to limit memory.
- **ONNX inference**: Run ontology models sequentially to control VRAM. Within each model, process batches in order.

### 3.5 Performance Targets

| Configuration | Hardware | 200K proteins | Throughput |
|--------------|----------|---------------|------------|
| Minimal | Laptop, 8 cores, no GPU, 16 GB RAM | ~24–48 hours | ~1–2 proteins/sec |
| Standard | Workstation, 16 cores, 1 GPU (8 GB), 64 GB RAM | ~4–8 hours | ~7–14 proteins/sec |
| Full | HPC node, 32+ cores, 1+ GPU (16+ GB), 128 GB RAM | ~1–3 hours | ~20–55 proteins/sec |

The dominant cost is the MMseqs2 search phase (especially on the first database), not inference. The shrinking query optimization and pre-built indices are the largest levers for total runtime.

---

## 4. CLI and Packaging Design

### 4.1 Package Structure

```
mdeepfri/
├── pyproject.toml              # PEP 621, build via setuptools or hatchling
├── src/
│   └── mdeepfri/
│       ├── __init__.py
│       ├── cli.py              # Click-based CLI entry point
│       ├── pipeline.py         # Orchestration: search → align → predict
│       ├── search/
│       │   ├── mmseqs.py       # MMseqs2 wrapper
│       │   └── database.py     # Database management, download, indexing
│       ├── alignment/
│       │   ├── pyopal_align.py # PyOpal pairwise alignment
│       │   ├── cmap_align.pyx  # Cython contact map transfer
│       │   └── residue_map.py  # Non-standard residue substitution (193 entries)
│       ├── structure/
│       │   ├── foldcomp.py     # FoldComp decompression and caching
│       │   ├── contact_map.py  # C-alpha distance computation (6Å threshold)
│       │   └── pdb_parser.py   # PDB/mmCIF parsing via Biotite
│       ├── predict/
│       │   ├── onnx_model.py   # ONNX Runtime inference wrapper
│       │   ├── batch.py        # Length-sorted batching logic
│       │   └── gradcam.py      # GradCAM saliency computation
│       ├── interpret/
│       │   ├── saliency.py     # Residue-level importance scores
│       │   ├── go_enrichment.py# GO term context and explanations
│       │   └── report.py       # Human-readable annotation reports
│       ├── integration/
│       │   ├── gff.py          # GFF3 output for genome browsers
│       │   └── eggnog.py       # EggNOG-mapper compatible output
│       └── utils/
│           ├── fasta.py        # FASTA I/O with validation
│           ├── config.py       # Runtime configuration
│           └── logging.py      # Structured logging
├── models/                     # Pre-converted ONNX models (downloaded on first run)
├── data/
│   ├── residue_substitutions.json
│   └── error_ids.pkl           # Known broken FoldComp entries
└── tests/
```

### 4.2 CLI Design (Click Framework)

```bash
# Minimal usage — biologist-friendly
pip install mdeepfri
mdeepfri predict -i proteins.fasta -o results/

# With explicit database specification
mdeepfri predict -i proteins.fasta -o results/ \
    -d /path/to/PDB100 \
    -d /path/to/AlphaFold_SwissProt \
    -d /path/to/ESMFold_clust30

# Full control — bioinformatician usage
mdeepfri predict -i proteins.fasta -o results/ \
    --ont mf bp cc ec \
    --identity 0.5 \
    --coverage 0.9 \
    --sensitivity 5.7 \
    --threads 16 \
    --batch-size 64 \
    --device cuda \
    --generate-report

# Database management
mdeepfri setup-databases --db pdb100 --db alphafold-swissprot
mdeepfri setup-databases --db esmfold-clust30 --overwrite
```

**Design principles:**
- Every scientifically relevant parameter is exposed with a sensible default.
- `-d` flag can be specified multiple times (Click's `multiple=True`), naturally supporting the database hierarchy.
- `--ont` accepts one or more ontology codes (mf, bp, cc, ec); defaults to all four.
- Progress bars (via `tqdm` or `click.progressbar`) for each pipeline stage.
- Structured logging at INFO level by default; `--verbose` for DEBUG.

### 4.3 Installation Strategy

**PyPI distribution:**
```toml
[project]
name = "mdeepfri"
requires-python = ">=3.9"
dependencies = [
    "click>=8.0",
    "numpy>=1.21",
    "biotite>=0.36",
    "pyopal>=0.5",
    "tqdm",
]

[project.optional-dependencies]
gpu = ["onnxruntime-gpu>=1.15"]
cpu = ["onnxruntime>=1.15"]

[project.scripts]
mdeepfri = "mdeepfri.cli:main"
```

**Platform-specific ONNX Runtime:** Use conditional dependencies in pyproject.toml. On Linux x86, default to `onnxruntime-gpu` (falls back to CPU if no CUDA). On macOS/ARM, install `onnxruntime` (CPU-only).

**Bundled MMseqs2 binaries:** Ship pre-compiled MMseqs2 binaries for Linux x86_64 and macOS (arm64 + x86_64) with the package. This eliminates the most common installation failure mode. Include a `--use-system-mmseqs` flag for users who prefer their own installation.

**First-run setup:** On first invocation, the tool:
1. Downloads PDB100 database (default, ~3 GB).
2. Extracts FASTA, builds MMseqs2 index (one-time, cached).
3. Downloads ONNX models (~8 GB total for 4 ontologies).
4. Subsequent runs skip this setup.

Provide a dedicated `mdeepfri setup-databases` subcommand with progress bars and resumable downloads for environments where the first-run auto-download is not appropriate (e.g., air-gapped HPC systems).

### 4.4 Python API

Alongside the CLI, expose a programmatic API for pipeline integration:

```python
from mdeepfri import Pipeline

pipeline = Pipeline(
    databases=["/path/to/PDB100", "/path/to/AlphaFold"],
    ontologies=["mf", "bp"],
    device="cuda",
    identity_threshold=0.5,
)

results = pipeline.predict("proteins.fasta")

# results is a DataFrame-like object with columns:
# protein_id, go_term, go_name, score, evidence_source, saliency_residues
for protein in results:
    print(protein.id, protein.top_predictions(n=5))
```

---

## 5. Interpretability

### 5.1 GradCAM Saliency Maps

DeepFRI already implements GradCAM (Gradient-weighted Class Activation Mapping), adapted for graph convolutional networks. For each predicted GO term, GradCAM computes per-residue importance scores by backpropagating the prediction through the network and weighting activations by their gradients.

**What this tells biologists:** Which specific residues in the protein contribute most to a particular functional prediction. A saliency map showing high importance at residues 45–52 and 130–138 tells the biologist "the model predicts kinase activity because of features at these positions."

**Implementation in the ONNX pipeline:**
- ONNX Runtime does not natively support gradient computation. Two approaches:
  1. **Preferred**: Keep a lightweight PyTorch or TensorFlow copy of the model specifically for GradCAM computation. Load only when `--compute-saliency` is requested. This adds a dependency but produces exact gradients.
  2. **Alternative**: Implement perturbation-based saliency — systematically mask residues and measure prediction change. Slower (O(N) forward passes per protein per GO term) but framework-independent. Suitable for small-batch interpretability queries.

- Make GradCAM computation opt-in (`--compute-saliency`) because it is significantly slower than prediction alone. For 200K proteins, compute saliency only for the top-k GO terms per protein (default k=3).

### 5.2 Biological Context for GO Term Predictions

Raw GO term IDs (e.g., GO:0004672) are meaningless to most users. Enrich each prediction with:

1. **GO term name and definition** from the Gene Ontology database.
2. **GO term hierarchy**: Parent and child terms, showing where the prediction sits in the ontology tree. A prediction of "protein serine/threonine kinase activity" (child) is more informative than "kinase activity" (parent).
3. **Information Content (IC) score**: Measures specificity — higher IC means the GO term annotates fewer proteins, making the prediction more informative. Report IC alongside prediction confidence so users can distinguish "high-confidence generic prediction" from "moderate-confidence specific prediction."
4. **Analogous known proteins**: For each predicted GO term, list 2–3 well-characterized proteins from SwissProt that carry the same annotation. This gives biologists a reference point: "this protein is predicted to have the same molecular function as human PKC-alpha."

### 5.3 Structured Annotation Reports

Generate a human-readable report (HTML or TSV) per protein:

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
    Known examples: EGFR (P00533)
  GO:0006468 protein phosphorylation     score=0.84  IC=6.7
    Key residues: overlapping with kinase activity residues

Confidence note: Structure transferred from AlphaFold prediction at 72%
identity. Contact map transfer reliability: HIGH (>50% identity threshold).
```

### 5.4 Confidence Calibration

Report calibrated confidence by combining:
- **Model prediction score** (sigmoid output from DeepFRI, 0–1).
- **Evidence source tier** (GCN-PDB > GCN-AF > GCN-ESM > CNN).
- **Sequence identity to structural template** (higher = more reliable contact map).
- **Contact map quality proxy**: For AlphaFold templates, average pLDDT in aligned region. For PDB, resolution.

Composite confidence allows users to set meaningful thresholds: "show me only predictions where the model is >0.8 confident AND the structure came from PDB or AlphaFold with >60% identity."

---

## 6. Integration with Existing Bioinformatics Workflows

### 6.1 Output Formats

| Format | Use Case | Details |
|--------|----------|---------|
| TSV | General analysis, spreadsheets | protein_id, go_term, go_name, score, evidence_source, ontology |
| GFF3 | Genome browsers (JBrowse, IGV) | GO annotations as features on protein sequences |
| JSON | Programmatic consumption | Full prediction details including saliency maps |
| EggNOG-compatible TSV | Drop-in for EggNOG-mapper workflows | Matching column format for downstream tools |

### 6.2 Workflow Integration Points

**Nextflow / Snakemake:**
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

The CLI's exit codes, structured logging, and file-based I/O make it compatible with any workflow manager. Input is a standard FASTA file; output is a directory of well-defined files.

**Complementary to existing tools:** Position mdeepfri as an additional annotation source alongside:
- **EggNOG-mapper**: Orthology-based GO annotation (fast, broad coverage).
- **InterProScan**: Domain-based functional annotation.
- **HUMAnN**: Pathway-level functional profiling.

Biologists typically combine multiple annotation sources. mdeepfri adds structure-informed deep learning predictions that capture functional signals invisible to sequence-only tools.

### 6.3 FASTA Input Validation

Before entering the pipeline:
1. Validate that the input is well-formed FASTA (header lines start with `>`, sequences contain only valid amino acid characters).
2. Filter selenocysteine-containing proteins (U residue) with a warning.
3. Reject sequences shorter than 30 residues or longer than 5000 residues (outside DeepFRI's training range) with a warning.
4. Deduplicate identical sequences (annotate once, map back to all IDs in output).
5. Report input statistics: total proteins, filtered count, length distribution.

---

## 7. Modularity and Future Extension

### 7.1 Component Architecture

```
┌──────────────────────────────────────────────────────┐
│                     CLI Layer (Click)                  │
├──────────────────────────────────────────────────────┤
│                  Pipeline Orchestrator                 │
├──────────┬──────────┬──────────────┬─────────────────┤
│ Search   │Structure │  Alignment   │   Prediction     │
│ Module   │ Module   │  Module      │   Module         │
│          │          │              │                   │
│ MMseqs2  │ FoldComp │ PyOpal +     │ ONNX Runtime     │
│ wrapper  │ + PDB    │ Cython cmap  │ GCN / CNN        │
│          │ parser   │ transfer     │ + GradCAM        │
├──────────┴──────────┴──────────────┴─────────────────┤
│              Shared: Config, Logging, I/O              │
└──────────────────────────────────────────────────────┘
```

Each module communicates through well-defined interfaces:
- **Search Module** → outputs: `List[AlignmentHit(query_id, target_id, identity, coverage, db_source)]`
- **Structure Module** → outputs: `ContactMap(residue_coords, adjacency_matrix, metadata)`
- **Alignment Module** → outputs: `AlignedContactMap(query_length, transferred_cmap, alignment_quality)`
- **Prediction Module** → outputs: `Prediction(protein_id, go_terms, scores, saliency_maps)`

### 7.2 Extension Points

**Adding new structure databases:**
1. Implement a `DatabaseAdapter` with methods: `extract_fasta()`, `get_structure(entry_id)`, `build_index()`.
2. Register in the database hierarchy configuration.
3. The search module automatically includes it in the shrinking-query cascade.

**Adding new prediction models (e.g., TransFun, protein-protein interaction models):**
1. Implement a `PredictorInterface` with methods: `load_model()`, `predict_batch()`, `compute_saliency()`.
2. The pipeline orchestrator selects the predictor based on available input features.
3. GCN/CNN branch selection is encapsulated — adding a new branch does not require modifying the pipeline.

**Protein-protein interaction (PPI) features:**
- The modular architecture supports a future `PPIModule` that takes pairs of proteins and their individual contact maps as input.
- Would require extending the `Prediction` output type to include interaction partners and interface residues.
- The GCN architecture naturally accommodates PPI by constructing a joint graph where interacting proteins share edges at their interface.

### 7.3 Foldseek as Future Alternative

Foldseek performs structure-aware homolog searching, bypassing sequence identity limitations entirely. It could replace or complement MMseqs2 for finding structural homologs in the twilight zone (<30% identity). Integration path:
1. Add as an optional search backend behind the `SearchModule` interface.
2. Use for proteins that fail MMseqs2's sequence identity threshold.
3. Requires the query protein to have at least a predicted structure — creates a chicken-and-egg problem for truly novel proteins. Best suited as an additional search layer for difficult targets, not a replacement for sequence-based search.

---

## 8. Testing and Validation

### 8.1 Unit Tests

| Component | Test Strategy |
|-----------|---------------|
| FASTA parser | Synthetic inputs: valid, malformed, selenocysteine, non-standard amino acids |
| Contact map computation | Known structures with hand-computed expected contacts |
| Cython alignment | Synthetic alignment strings (all-match, all-gap, mixed) with expected output matrices |
| Non-standard residue substitution | All 193 entries in the substitution table |
| Length-sorted batching | Verify padding minimization, correct batch composition |
| ONNX inference | Compare predictions against original TensorFlow model on a test set of 100 proteins (<0.01 difference) |
| GradCAM saliency | Compare against TensorFlow GradCAM on the same test set |

### 8.2 Integration Tests

**Reference genome benchmark (from the design rationale):**
- 14,895 proteins from 10 well-characterized bacteria with known GO annotations.
- Run the full pipeline end-to-end.
- Compare against ground-truth annotations: expect F-max ≥0.5 for MF, ≥0.4 for BP (matching original DeepFRI paper benchmarks).
- Verify that GCN predictions outperform CNN predictions in F-max when structural homologs are available.

**UHGP subsample:**
- Run on 1K, 10K, 50K protein subsamples of UHGP before the full 200K run.
- Profile runtime scaling (should be roughly linear in protein count, modulo the shrinking query benefit).
- Verify output completeness: every input protein appears in output, either with GCN or CNN prediction.

### 8.3 Contact Map Transfer Validation

- For a set of 500 proteins with known experimental structures, artificially transfer contact maps from homologs at varying identity levels (90%, 70%, 50%, 40%, 30%).
- Compute contact map F1 (precision and recall of residue-residue contacts).
- Verify that the 50% identity threshold maintains F1 >0.9 (matching Filip's benchmarks).
- Identify failure cases: multi-domain proteins with partial homology, insertion-rich proteins where gc=2 generates excessive synthetic contacts.

### 8.4 Regression Tests

- Pin a set of 50 diverse proteins with expected predictions.
- Run on every release to detect model or pipeline regressions.
- Include edge cases: very short proteins (30 residues), very long proteins (>2000 residues), proteins with no structural homolog (CNN fallback), proteins with non-standard residues.

### 8.5 Performance Benchmarks

- Track wall-clock time for each pipeline stage on the 14,895-protein reference set.
- Alert if any stage regresses by >20%.
- Benchmark on both CPU-only and GPU configurations.

---

## 9. Resource Requirements and Performance Targets

### 9.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|-------------|
| CPU | 4+ cores (8 recommended) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 40 GB for databases + models |
| GPU | Not required (CPU inference via ONNX Runtime) |
| OS | macOS (Apple Silicon or Intel) or Linux |
| Python | 3.9+ |

**Expected performance on 200K UHGP proteins:**
- MMseqs2 search: ~8–12 hours (4 cores)
- Contact map alignment: ~6–10 hours (4 cores)
- ONNX inference (CPU): ~8–16 hours
- **Total: ~24–48 hours**

**Recommendations for laptop users:**
- Run overnight.
- Use `--ont mf` to predict only molecular function (4× faster than all ontologies).
- Pre-filter input to remove known/annotated proteins.

### 9.2 Full Configuration (HPC Node)

| Resource | Requirement |
|----------|-------------|
| CPU | 32+ cores |
| RAM | 64 GB minimum, 128 GB recommended |
| Disk | 40 GB for databases + 20 GB scratch |
| GPU | 1× NVIDIA GPU with ≥8 GB VRAM (A100, V100, RTX 3090+) |
| OS | Linux (CentOS/Ubuntu) |
| Python | 3.9+ |

**Expected performance on 200K UHGP proteins:**
- MMseqs2 search: ~30–60 minutes (32 cores)
- Contact map alignment: ~30–60 minutes (32 cores, Cython)
- ONNX inference (GPU): ~20–40 minutes
- **Total: ~1–3 hours**

### 9.3 Memory Considerations

- **MMseqs2**: Memory usage scales with database size. PDB100 search requires ~4 GB; larger databases require ~8–16 GB.
- **Contact map alignment**: Quadratic in protein length. A 2000-residue protein's contact map is 2000² × 1 byte = 4 MB. Processing 200K proteins with average length 300: peak memory ~2 GB with proper batch management.
- **ONNX inference**: ~2 GB VRAM per model. CPU inference uses ~4 GB RAM per model.

---

## 10. Implementation Sequencing

### Phase 1: Core Pipeline (Weeks 1–3)
**Dependencies: None**

1. Set up project structure with pyproject.toml, Click CLI skeleton.
2. Implement MMseqs2 wrapper with database search and shrinking query optimization.
3. Implement FoldComp integration for structure retrieval.
4. Port contact map computation (C-alpha 6Å threshold) using Biotite.
5. Implement PyOpal alignment wrapper with VTML80 matrix.
6. Port Cython contact map transfer algorithm (three-pass with gc=2).
7. Convert TensorFlow models to ONNX format.
8. Implement ONNX Runtime inference wrapper with GPU auto-detection.
9. Wire pipeline stages together: FASTA → search → align → predict → output.

**Milestone:** End-to-end prediction on a single protein.

### Phase 2: Scale and Performance (Weeks 4–5)
**Dependencies: Phase 1 complete**

1. Implement length-sorted batching for ONNX inference.
2. Implement multiprocessing for contact map alignment.
3. Implement async FoldComp decompression with pre-fetching.
4. Add the 193-entry non-standard residue substitution table.
5. Add selenocysteine filtering and error-ID picklist.
6. Implement the CNN fallback path for unmatched proteins.
7. Profile and optimize on 10K UHGP subsample.

**Milestone:** 10K proteins processed in <1 hour on a workstation.

### Phase 3: Interpretability and Output (Weeks 6–7)
**Dependencies: Phase 2 complete**

1. Implement GradCAM saliency computation (perturbation-based for ONNX, gradient-based optional).
2. Build GO term enrichment module (names, definitions, IC scores, hierarchy).
3. Implement structured annotation report generator.
4. Implement confidence calibration combining model score, evidence tier, and identity.
5. Add output format writers: TSV, GFF3, JSON, EggNOG-compatible.

**Milestone:** Full annotation reports with interpretable predictions.

### Phase 4: Packaging and Usability (Week 8)
**Dependencies: Phase 3 complete**

1. Bundle MMseqs2 binaries for Linux and macOS.
2. Implement automatic database download with progress bars and resumable downloads.
3. Implement `setup-databases` subcommand.
4. Write comprehensive CLI help messages and error messages.
5. Build and test PyPI package.
6. Create Docker image for restrictive HPC environments.

**Milestone:** `pip install mdeepfri && mdeepfri predict -i proteins.fasta -o results/` works on a fresh machine.

### Phase 5: Validation and Release (Weeks 9–10)
**Dependencies: Phase 4 complete**

1. Run reference genome benchmark (14,895 proteins from 10 bacteria).
2. Run full 200K UHGP annotation.
3. Compare predictions against EggNOG-mapper annotations for consistency.
4. Write unit tests, integration tests, and regression test suite.
5. Performance benchmarking on laptop and HPC configurations.
6. Documentation: installation guide, CLI reference, interpretation guide.

**Milestone:** Validated release with benchmarks.

---

## 11. Risk Mitigation

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| FoldComp database format changes between versions | Medium | High | Abstract behind DatabaseAdapter interface; version-pin databases; implement staleness detection by checking database metadata hash |
| ONNX conversion loses numerical precision | Low | High | Validate predictions against TF originals on 100-protein test set; require <0.01 max absolute difference |
| 50% identity threshold too conservative (reduced coverage) | Medium | Medium | Make threshold configurable; log the fraction of CNN fallbacks; if >15% of UHGP falls to CNN, consider lowering to 40% with a quality warning |
| Very long proteins (>2000 residues) cause OOM | Medium | Medium | Dynamic batch size scheduler based on sequence length; fallback to batch_size=1 |
| PDB download failures corrupt database | Medium | Low | Implement retry logic with exponential backoff; checksum verification; `--overwrite` recovery |
| Cython segfaults on malformed FoldComp entries | Known | Medium | Pre-filter using error-ID picklist; wrap Cython calls in try/except at the process level; log and skip |
| MMseqs2 binary incompatibility on exotic Linux distributions | Low | Medium | Provide Docker image as fallback; `--use-system-mmseqs` flag |
| Synthetic contacts (gc=2) degrade GCN predictions for insertion-rich proteins | Medium | Medium | Track insertion fraction per protein; warn in output when >30% of contacts are synthetic; flag in confidence scoring |

---

## 12. Success Criteria

1. **Coverage**: ≥85% of 200K UHGP proteins receive GCN-based (structure-informed) predictions. ≤15% fall back to CNN.
2. **Accuracy**: F-max ≥0.5 for molecular function on the reference genome benchmark (matching original DeepFRI).
3. **Performance**: Full 200K UHGP annotation completes in <48 hours on a laptop, <3 hours on an HPC node.
4. **Usability**: Fresh install to first prediction in <30 minutes (including database download on a 100 Mbps connection).
5. **Reproducibility**: Identical inputs produce identical outputs across runs (deterministic pipeline, seeded where randomness exists).
6. **Interpretability**: Every prediction includes evidence source, confidence tier, and (optionally) residue-level saliency with biological context.
