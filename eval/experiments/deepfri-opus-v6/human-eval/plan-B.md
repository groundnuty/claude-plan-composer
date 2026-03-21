# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

### Executive Summary

This plan transforms the original single-protein DeepFRI tool into a production-ready metagenomics annotation pipeline capable of processing 200K+ proteins from the UHGP catalog. The approach follows the architectural pattern established by Metagenomic-DeepFRI (mDeepFRI v1.1.10), incorporating hierarchical homolog search via MMseqs2, compressed structure databases via FoldComp, ONNX-based inference, and a dual GCN/CNN prediction strategy. The plan adds interpretability, workflow integration, modular architecture for future PPI extensions, and packaging for both biologist and bioinformatician users.

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 The Core Problem

The DeepFRI GCN requires a protein contact map (NxN binary adjacency matrix, where N is the number of residues) as input alongside the one-hot encoded sequence (Nx26). The original `Predictor._load_cmap()` only accepts PDB or NPZ files for individual proteins. At metagenomics scale, the vast majority of proteins (>95% of gut microbiome proteins) lack experimental structures.

### 1.2 Solution: Hierarchical Structural Homolog Search + Contact Map Transfer

Instead of computing structures de novo, transfer contact maps from structurally characterized homologs. This is the strategy validated by Maranga et al. (2023, mSystems), achieving 99% annotation coverage on 1.9M gut microbiome genes.

**Pipeline stages:**

```
Input FASTA (200K proteins)
    |
    v
[1] Load & Filter
    - Parse via pysam.FastxFile
    - Remove selenoproteins (U residues; PyOpal alphabet incompatibility)
    - Filter by length (default: 30-5000 aa)
    - Sort by sequence length
    |
    v
[2] Hierarchical MMseqs2 Search
    For each database in priority order:
      PDB100 (experimental) -> afdb_swissprot_v4 -> afdb_rep_v4 -> esmatlas_v2023_02
    - MMseqs2 search: sensitivity=5.7, e-value<1e-3
    - Filter: identity >= 0.5 (50%), coverage >= 0.9 (90%), both query and target
    - Select top-k=5 hits per query by bitscore
    - SHRINKING QUERY: remove matched sequences before next DB search
      (except PDB100 hits, which get a second chance due to 10% failure rate)
    |
    v
[3] Pairwise Alignment (PyOpal)
    - VTML80 scoring matrix (better for distant homologs than BLOSUM62)
    - Needleman-Wunsch global alignment
    - Two-pass: score mode first (all k candidates), full alignment on best hit
    - Gap open=10, gap extend=1
    |
    v
[4] Structure Extraction
    - PDB100 hits: fetch from RCSB (mmCIF), extract C-alpha coords via biotite
    - FoldComp DB hits: decompress from FoldComp, extract C-alpha coords
    - Handle 193 non-standard amino acid codes (OpenMM/pdbfixer mapping table)
    |
    v
[5] Contact Map Alignment (Cython-optimized)
    - Compute contact map from target C-alpha coords (threshold: 6 Angstrom, squared Euclidean)
    - Transfer contact map from target to query via gapped alignment
    - Gap-fill: generated_contacts=2 synthetic contacts for insertions
    - Bounds-checking on mapped indices (fix from v1.1.9, issue #99)
    |
    v
[6] Dual-Branch Prediction
    - Proteins WITH contact maps -> GCN branch (structure-aware)
    - Proteins WITHOUT homologs -> CNN branch (sequence-only)
    - ONNX Runtime inference (auto-selects CUDA if available)
    |
    v
[7] Output Assembly
    - results.tsv with GO terms, scores, alignment metadata
    - alignment_summary.tsv
    - Optional: prediction_matrix_*.tsv (skip with --skip-matrix to save ~200MB)
    - Optional: GO-term propagation via true-path rule (obonet)
```

### 1.3 Database Selection Strategy for UHGP

For the UHGP 200K target, use this database hierarchy:

| Priority | Database | Expected Coverage | Rationale |
|----------|----------|-------------------|-----------|
| 1 | PDB100 | ~5% | Highest evidence (experimental structures) |
| 2 | afdb_swissprot_v4 | ~15% | AlphaFold predictions for curated UniProt entries |
| 3 | afdb_rep_v4 | ~40% | AlphaFold representative set, broader coverage |
| 4 | esmatlas_v2023_02 | ~20% | ESMFold predictions, catches remaining distant homologs |
| Fallback | CNN (sequence-only) | ~20% | Remaining proteins without structural homologs |

**Expected total GCN coverage: ~80%. Expected total annotation coverage: ~99%** (based on Maranga et al. 2023 results on similar gut microbiome data).

### 1.4 Identity Threshold Justification

The 50% identity threshold is not arbitrary. From Gligorijevic et al. (2021, Fig. 2a): the GCN outperforms CNN even at low TM-scores (0.4-0.6), but the alignment must be reliable enough for contact map transfer. Below 50% identity, PyOpal alignment quality degrades and transferred contact maps introduce more noise than signal. The 90% coverage threshold ensures near-complete structural coverage, preventing partial contact maps that mislead the GCN.

### 1.5 Handling Edge Cases

| Edge Case | Handling Strategy |
|-----------|-------------------|
| Selenoproteins (U residues) | Remove entirely; log IDs. PyOpal alphabet does not support U. |
| Non-standard amino acids in PDB | Substitute via 193-entry mapping table (e.g., MSE->MET, HYP->PRO, CSO->CYS). |
| PDB formatting failures (~10%) | Catch IndexError during contact map alignment; fall through to next DB or CNN. |
| FoldComp broken structures (highquality_clust30) | Pre-filter using pickled error ID list. |
| ESM database header inconsistency | Correct headers via sed (e.g., `>ESMFOLD V0 PREDICTION FOR proteinid`). |
| FoldComp .pdb suffix variation | Probe database with `foldcomp_sniff_suffix` to detect format. |
| UniProt pipe-delimited headers | Parse `sp|P12345|PROT_HUMAN` format, use accession as sequence ID. |
| Gzip vs bgzip compression | Auto-detect and re-encode with `tabix_compress` for pysam compatibility. |

---

## 2. Strategies for Leveraging Protein Structures for Novel Microbial Targets

### 2.1 Why Not De Novo Structure Prediction?

Running AlphaFold2/ColabFold on 200K proteins requires ~2000 GPU-hours (at ~35 seconds/protein on A100). ESMFold is faster (~3 seconds/protein) but still requires 600 GPU-hours. Neither is practical for routine metagenomics annotation.

### 2.2 The Homolog Search Approach

Instead, leverage the ~200M+ pre-computed structures in public databases:

1. **AlphaFold DB (afdb_rep_v4)**: ~53M representative structures covering most protein families.
2. **ESM Metagenomic Atlas (esmatlas_v2023_02)**: ~617M predicted structures, specifically enriched for metagenomic proteins.
3. **PDB100**: ~200K experimental structures, highest confidence.

At 50% identity and 90% coverage thresholds, these databases cover the vast majority of gut microbiome proteins. The key insight from Maranga et al.: "DeepFRI annotated 99% of the 1.9M gene clusters with GO MF terms... compared to 12% for eggNOG."

### 2.3 Database Storage Strategy

| Database | Raw Size | FoldComp Compressed | Disk Required |
|----------|----------|---------------------|---------------|
| PDB100 | ~80 GB | ~4 GB (FASTA only) | ~5 GB |
| afdb_swissprot_v4 | ~50 GB | ~3 GB | ~4 GB |
| afdb_rep_v4 | ~500 GB | ~30 GB | ~40 GB |
| esmatlas_v2023_02 | ~1 TB | ~60 GB | ~80 GB |

**Recommendations:**
- **Minimal setup**: PDB100 + afdb_swissprot_v4 (~9 GB). Covers ~20% with GCN, rest with CNN.
- **Standard setup**: Add afdb_rep_v4 (~49 GB). Covers ~60% with GCN.
- **Full setup**: Add esmatlas_v2023_02 (~129 GB). Covers ~80% with GCN.

FoldComp achieves ~20x compression, making local storage of large structure databases feasible. The `build_database` function (database.py) handles extraction, MMseqs2 DB creation, and indexing automatically, with idempotent checks to avoid re-processing.

### 2.4 Pre-Built Database Indexes

For recurring use, pre-build MMseqs2 indexes:
```bash
mdeepfri search-databases -i dummy.fasta -o /tmp/init -d /path/to/afdb_rep_v4 -t 8
```
This creates `afdb_rep_v4.mmseqsDB` and `afdb_rep_v4.fasta.gz`, which are reused in subsequent runs. First-run overhead is significant (hours for large databases), but subsequent runs skip this step.

---

## 3. Inference Optimization for Processing 200K+ Proteins

### 3.1 TensorFlow to ONNX Conversion

The original DeepFRI uses TensorFlow 2.3 with HDF5 model files and custom layers (MultiGraphConv, GraphConv, FuncPredictor, SumPooling). Converting to ONNX:

**Steps:**
1. Load TensorFlow model with custom objects: `tf.keras.models.load_model(path, custom_objects={...})`
2. Convert via `tf2onnx.convert.from_keras(model)` or `tf2onnx` CLI.
3. Validate outputs match within 1e-5 tolerance on test proteins.
4. Optimize with ONNX Runtime graph optimizations (constant folding, operator fusion).

**Expected speedup: 2-12x** over TensorFlow inference (documented in mDeepFRI README, varying with batch characteristics).

**ONNX Runtime configuration:**
```python
session_options = ort.SessionOptions()
session_options.intra_op_num_threads = threads
session_options.inter_op_num_threads = threads
providers = ['CUDAExecutionProvider', 'CPUExecutionProvider']  # Auto-fallback
session = ort.InferenceSession(model_path, session_options, providers=providers)
```

GPU requires 2GB VRAM per model instance. CUDAExecutionProvider with `cudnn_conv_algo_search: "DEFAULT"`.

### 3.2 Batch Processing Optimizations

**3.2.1 Length-Sorted Batching**

Sort proteins by sequence length before prediction (pipeline.py lines 528-532). This ensures similar-sized proteins are processed together, reducing padding waste. For a GCN model, the contact map is NxN and sequence is Nx26; padding a 100-residue protein to 1000 wastes 99% of compute.

**3.2.2 Shrinking Query Mechanism**

After each database search, remove matched sequences from the query set for subsequent searches:
```python
if 'pdb100' not in db.name:
    query_file.remove_sequences(all_hits)
```
For 200K proteins: if PDB100 covers 5% (10K) and afdb_swissprot covers 15% (28.5K), the afdb_rep_v4 search operates on 171.5K proteins instead of 200K. Cumulative savings compound with each database.

PDB100 is exempted because its structures have ~10% contact map failure rate, and those proteins need a second chance with predicted structure databases.

**3.2.3 Model Memory Management**

Load one model at a time, delete after use:
```python
gcn = Predictor(gcn_path, threads=threads)
# ... run predictions ...
del gcn  # Explicitly free memory
```
This prevents OOM on laptops when processing 4 ontology modes (MF, BP, CC, EC) sequentially.

**3.2.4 Prediction Matrix Optimization**

For 200K proteins with ~500 GO terms per mode, prediction matrices are ~400MB per mode. Use `--skip-matrix` flag with in-memory StringIO buffers instead of disk files (pipeline.py lines 549-553).

### 3.3 Parallelism Strategy

| Component | Parallelism Mechanism | Scaling |
|-----------|----------------------|---------|
| MMseqs2 search | `--threads` parameter (native) | Near-linear to 16 cores |
| PyOpal alignment | `multiprocessing.Pool` | Linear to core count |
| Contact map alignment | `multiprocessing.Pool` + Cython `prange` (OpenMP) | Linear to core count |
| PDB structure fetching | `multiprocessing.Pool` (network I/O bound) | Limited by RCSB rate limits |
| ONNX inference | `intra_op_num_threads` + `inter_op_num_threads` | Diminishing returns above 4-8 threads |
| Cython distance computation | `prange` with OpenMP | Linear to core count |

### 3.4 Performance Targets

| Configuration | Hardware | 200K Proteins Target | Bottleneck |
|--------------|----------|---------------------|------------|
| Minimal (CPU, 4 cores) | Laptop, 16GB RAM, no GPU | 24-48 hours | MMseqs2 search + ONNX inference |
| Standard (CPU, 16 cores) | Workstation, 64GB RAM | 6-12 hours | Contact map alignment |
| Full (GPU, 16 cores) | HPC node, A100 GPU, 128GB RAM | 2-4 hours | I/O + MMseqs2 search |

**Memory requirements:**
- Minimal: 8GB RAM (single model loaded, streaming processing)
- Standard: 16GB RAM (parallel alignment + model)
- Full: 32GB RAM + 2GB VRAM per model instance

---

## 4. CLI and Packaging Design

### 4.1 Installation

**Target: `pip install mdeepfri && mdeepfri predict-function`**

Package structure:
```
mdeepfri/
  __init__.py
  cli.py              # Click-based CLI
  pipeline.py          # Main orchestration
  predict.pyx          # Cython ONNX predictor
  alignment.py         # PyOpal alignment
  contact_map.pyx      # Cython contact map operations
  contact_map_utils.pyx # Cython distance computation
  bio_utils.py         # Structure loading, coordinate extraction
  mmseqs.py            # MMseqs2 bindings
  database.py          # Database management
  pdb.py               # PDB100 handling
  go_propagation.py    # GO-term true-path propagation
  utils.py             # Shell commands, FASTA I/O, model download
  assets/
    highquality_clust30_error_ids.pkl
pyproject.toml
```

**pyproject.toml dependencies:**
```toml
[project]
name = "mdeepfri"
requires-python = ">=3.11,<3.13"
dependencies = [
    "click~=8.0",
    "numpy~=2.3",
    "biotite>=1.3",
    "pysam>=0.18",
    "pyopal~=0.7",
    "foldcomp",
    "tqdm",
    "obonet>=0.3",
    "networkx>=2.6",
]

[project.optional-dependencies]
gpu = ["onnxruntime-gpu"]  # Linux x86_64 only
cpu = ["onnxruntime"]

[project.scripts]
mdeepfri = "mDeepFRI.cli:main"

[build-system]
requires = ["setuptools>=80", "cython~=3.0", "archspec~=0.2.0"]
```

**External binaries (bundled):**
- MMseqs2: installed at `{package_root}/../mmseqs/bin/mmseqs`
- FoldComp: installed at `{package_root}/../foldcomp_bin`

### 4.2 CLI Design (Click-based)

**Primary commands:**

```bash
# One-command setup
mdeepfri get-models -o ./weights -v 1.1

# Simple prediction (biologist workflow)
mdeepfri predict-function \
    -i proteins.fasta \
    -o ./results \
    -w ./weights \
    -d /path/to/afdb_swissprot_v4 \
    -t 4

# Full prediction (bioinformatician workflow)
mdeepfri predict-function \
    -i proteins.fasta \
    -o ./results \
    -w ./weights \
    -d /path/to/afdb_swissprot_v4 \
    -d /path/to/afdb_rep_v4 \
    -d /path/to/esmatlas_v2023_02 \
    -p mf -p bp -p cc \
    -t 16 \
    --skip-matrix \
    --propagate-go-terms \
    --scoring-matrix VTML80

# Separate search step (for debugging or resuming)
mdeepfri search-databases \
    -i proteins.fasta \
    -o ./search_results \
    -d /path/to/afdb_swissprot_v4 \
    -t 8

# Compute contact maps from structures
mdeepfri make-cmaps \
    -i ./pdb_files/ \
    -o ./contact_maps/ \
    -t 6.0
```

**Key CLI design decisions:**
- Multiple `-d` flags for hierarchical database search (`multiple=True`).
- Multiple `-p` flags for selecting prediction modes (mf, bp, cc, ec).
- `--skip-pdb` flag to bypass PDB100 (useful when PDB causes issues).
- `--skip-matrix` flag saves ~200MB disk per run.
- `--overwrite` flag for regenerating corrupted databases.
- `--propagate-go-terms` for GO DAG propagation (downloads go-basic.obo automatically).
- `--tmpdir` for large searches that exceed /tmp capacity.
- Full help on error via patched `UsageError.show`.
- `--debug/--no-debug` flag for verbose logging.

### 4.3 Output Format

**results.tsv** (tab-separated):
```
protein	network_type	prediction_mode	go_term	score	go_name	aligned	target_id	db_name	query_identity	query_coverage	target_coverage
UHGP_001	gcn	Molecular Function	GO:0005524	0.8234	ATP binding	True	3al6_D	pdb100	0.72	0.95	0.98
UHGP_002	cnn	Molecular Function	GO:0003824	0.3412	catalytic activity	False	nan	nan	nan	nan	nan
```

**alignment_summary.tsv**: per-protein alignment status and metadata.

**prediction_matrix_*.tsv** (optional): full score matrix for downstream analysis.

---

## 5. Interpretability

### 5.1 GradCAM Saliency Maps

The original DeepFRI includes a GradCAM implementation (Predictor.py lines 15-46) that computes per-residue importance scores for each predicted GO term. This is the primary interpretability mechanism.

**How it works:**
1. A `GradCAM` object wraps the model, extracting intermediate outputs from the `GCNN_concatenate` layer.
2. For each predicted GO term, compute gradients of the prediction with respect to the GCN concatenation layer output.
3. Weight the feature maps by mean gradient values (channel-wise).
4. Sum weighted feature maps to produce a per-residue heatmap.
5. Normalize to [0, 1] range.

**Implementation for ONNX models:**
Since ONNX Runtime does not natively support gradient computation, implement GradCAM via one of:
- **Option A (recommended)**: Keep a lightweight TensorFlow or PyTorch model instance solely for GradCAM computation. Load only when `--saliency` flag is set.
- **Option B**: Use ONNX Runtime's gradient support (experimental) or compute numerical gradients.
- **Option C**: Pre-compute saliency for high-confidence predictions (score >= 0.5) and store as a lookup.

### 5.2 Biological Verification Outputs

For each prediction, output a verification package:

```json
{
  "protein_id": "UHGP_001",
  "go_term": "GO:0005524",
  "go_name": "ATP binding",
  "score": 0.8234,
  "network_type": "gcn",
  "evidence": {
    "structural_homolog": "3al6_D",
    "database": "pdb100",
    "sequence_identity": 0.72,
    "coverage": 0.95,
    "homolog_known_functions": ["GO:0005524", "GO:0004674"]
  },
  "saliency": {
    "top_residues": [
      {"position": 145, "residue": "K", "importance": 0.92},
      {"position": 147, "residue": "G", "importance": 0.88},
      {"position": 148, "residue": "K", "importance": 0.85}
    ],
    "motif_match": "GxxGxK (P-loop NTPase motif)"
  }
}
```

### 5.3 Confidence Tiers

Based on Maranga et al. (2023) validation:

| Tier | Score Threshold | Coverage (estimated) | Concordance with eggNOG |
|------|----------------|---------------------|------------------------|
| High confidence | >= 0.5 | ~44% | ~73% |
| Standard quality | >= 0.2 | ~99% | ~70% |
| Low confidence | >= 0.1 | ~99.5% | < 70% |

Include confidence tier in output. Recommend biologists focus on high-confidence predictions for hypothesis generation, use standard quality for broad functional profiling.

### 5.4 Cross-Validation Against Known Annotations

For proteins with existing eggNOG/InterPro annotations, automatically report concordance:
```
UHGP_001: DeepFRI predicts GO:0005524 (ATP binding, score=0.82)
          eggNOG assigns: GO:0005524 (CONCORDANT)
          Pfam domain:   PF00069 (Protein kinase domain) - CONSISTENT
```

### 5.5 Saliency Map Visualization

Provide a standalone visualization script:
```bash
mdeepfri visualize-saliency \
    --saliency-json results_MF_saliency_maps.json \
    --protein UHGP_001 \
    --output saliency_plot.html
```

Generate interactive HTML plots (using plotly or similar) showing:
- Per-residue importance scores mapped onto the sequence
- Highlighting of known functional motifs/domains
- Comparison with Pfam domain boundaries

---

## 6. Integration with Existing Bioinformatics Annotation Workflows

### 6.1 Standard Metagenomics Workflow Integration

DeepFRI should slot into the standard metagenomics annotation pipeline:

```
Raw reads -> Assembly (MegaHIT) -> Gene prediction (Prodigal/Pyrodigal)
    -> Clustering (CD-HIT/MMseqs2 linclust at 95% identity)
    -> Annotation:
        |- eggNOG-mapper (orthology-based)
        |- HUMAnN (pathway-level)
        |- mDeepFRI (structure-based, THIS TOOL)
        |- InterProScan (domain-based)
    -> Integration & downstream analysis
```

### 6.2 Input/Output Compatibility

**Input**: Standard FASTA format (gzip supported). Compatible with output from Prodigal (`-p meta` mode) and CD-HIT.

**Output**: TSV format compatible with:
- R/pandas for downstream statistical analysis
- GO enrichment tools (topGO, clusterProfiler) via GO term columns
- Pathway analysis via GO-to-KEGG mapping
- Krona for visualization

### 6.3 Workflow Language Integration

**Nextflow module:**
```groovy
process mdeepfri_predict {
    container 'ghcr.io/bioinformatics-centre/mdeepfri:latest'
    cpus 8
    memory '32 GB'

    input:
    path fasta
    path weights
    path databases

    output:
    path "results/results.tsv", emit: predictions
    path "results/alignment_summary.tsv", emit: alignments

    script:
    """
    mdeepfri predict-function \
        -i ${fasta} \
        -o results \
        -w ${weights} \
        -d ${databases}/*.lookup \
        -t ${task.cpus} \
        --skip-matrix \
        -p mf -p bp -p cc
    """
}
```

**Snakemake rule:**
```python
rule mdeepfri_predict:
    input:
        fasta="results/gene_catalog.faa",
        weights="resources/mdeepfri_weights/",
        db="resources/afdb_swissprot_v4"
    output:
        predictions="results/mdeepfri/results.tsv",
        alignments="results/mdeepfri/alignment_summary.tsv"
    threads: 8
    shell:
        "mdeepfri predict-function -i {input.fasta} -o results/mdeepfri "
        "-w {input.weights} -d {input.db} -t {threads} --skip-matrix"
```

**WDL task** (compatible with Maranga et al. 2023 workflow):
```wdl
task mdeepfri_predict {
    input {
        File protein_fasta
        File model_weights
        Array[File] structure_databases
        Int threads = 8
    }
    command {
        mdeepfri predict-function \
            -i ~{protein_fasta} \
            -o output \
            -w ~{model_weights} \
            ~{sep=" " prefix("-d ", structure_databases)} \
            -t ~{threads} --skip-matrix
    }
    output {
        File predictions = "output/results.tsv"
        File alignments = "output/alignment_summary.tsv"
    }
}
```

### 6.4 Container Support

Provide Docker/Singularity containers for HPC environments:
```dockerfile
FROM python:3.12-slim
RUN pip install mdeepfri[cpu]
RUN mdeepfri get-models -o /models -v 1.1
ENTRYPOINT ["mdeepfri"]
```

GPU variant:
```dockerfile
FROM nvidia/cuda:12.1-runtime-ubuntu22.04
RUN pip install mdeepfri[gpu]
ENTRYPOINT ["mdeepfri"]
```

### 6.5 Programmatic API

For integration into custom Python pipelines:
```python
from mDeepFRI.pipeline import load_query_file, hierarchical_database_search, predict_protein_function

query = load_query_file("proteins.fasta", min_length=30, max_length=5000)
dbs = hierarchical_database_search(
    query, output_path="./results",
    databases=["/path/to/afdb_swissprot_v4"],
    threads=8
)
# Reload query (shrinking query removes sequences during search)
query = load_query_file("proteins.fasta", min_length=30, max_length=5000)
predict_protein_function(
    query, databases=dbs, weights="./weights",
    output_path="./results", threads=8
)
```

---

## 7. Modularity: Architecture for Future PPI Extension

### 7.1 Current Architecture Boundaries

The current architecture has clean separation:
1. **Search layer** (mmseqs.py, database.py): finds homologs
2. **Alignment layer** (alignment.py): produces gapped alignments
3. **Structure layer** (contact_map.py, bio_utils.py): computes contact maps
4. **Prediction layer** (predict.pyx): runs ONNX inference
5. **Orchestration layer** (pipeline.py): connects everything

### 7.2 Extension Points for PPI Features

To add protein-protein interaction features, extend the adjacency matrix input:

**Current GCN input:**
- `A` (NxN): intra-protein contact map (residue-residue contacts)
- `S` (Nx26): one-hot encoded sequence

**Extended GCN input for PPI:**
- `A_intra` (NxN): intra-protein contact map (as before)
- `A_inter` (NxM): inter-protein contact map (residue-residue contacts between query and interacting partner)
- `S_query` (Nx26): query sequence one-hot
- `S_partner` (Mx26): partner sequence one-hot

**Implementation approach:**
1. Create a `PPIContactMap` class extending `ContactMap` to represent inter-protein contacts.
2. Add a `PPIPredictor` class that extends `Predictor` to accept dual-protein inputs.
3. Use a new model architecture with cross-attention or bilinear pooling between the two protein representations.
4. The `pipeline.py` orchestration can add an optional PPI step after single-protein annotation.

**Modular design principle:** The prediction layer should accept a generic `ProteinFeatures` object:
```python
@dataclass
class ProteinFeatures:
    sequence: str
    contact_map: Optional[np.ndarray] = None      # Intra-protein
    ppi_contact_map: Optional[np.ndarray] = None   # Inter-protein
    partner_sequence: Optional[str] = None
    embeddings: Optional[np.ndarray] = None        # Future: PLM embeddings
```

This allows future extension without modifying the prediction interface.

### 7.3 Embedding Layer Extension

The current one-hot encoding (26-dim) could be augmented with protein language model (PLM) embeddings:
- ESM-2 (650M parameters): 1280-dim embeddings per residue
- ProtTrans (T5-XL): 1024-dim embeddings
- The original DeepFRI's LSTM-LM (1024-dim) is already trained into the model weights

The mixing layer in DeepFRI already supports this: `H_input = ReLU(H_LM * W_LM + X * W_X + b)`. Adding a new embedding source requires only a new weight matrix, not architectural changes. However, this would require model retraining.

---

## 8. Testing and Validation Approach

### 8.1 Unit Tests

| Component | Test Strategy | Key Assertions |
|-----------|--------------|----------------|
| `seq2onehot` | Test known sequences | Correct 26-dim encoding, gap handling |
| `ContactMap` | Test symmetry, value range | Symmetric matrix, values in {0, 1} |
| `DistanceMap` | Test positive values, zero diagonal | Non-negative, symmetric, zero diagonal |
| `align_contact_map` | Test known alignments | Correct index mapping, bounds checking |
| `load_predicted_PDB` | Test with sample PDB | Correct C-alpha distances |
| `remove_selenocysteine` | Test sequences with/without U | Correct removal and logging |
| Non-standard AA mapping | Test all 193 entries | Correct substitution |
| FoldComp suffix sniffing | Test both suffix types | Correct detection |

### 8.2 Integration Tests

| Test | Input | Expected Output |
|------|-------|-----------------|
| Single protein GCN | 1 PDB file | GO terms with scores > 0.1 |
| Single protein CNN | 1 FASTA sequence | GO terms with scores > 0.1 |
| Small batch (100 proteins) | FASTA with mixed sizes | results.tsv with all proteins |
| PDB failure recovery | Protein with broken PDB homolog | Falls through to CNN or next DB |
| Empty search results | Sequence with no homologs | CNN predictions for all |
| Selenoprotein handling | FASTA with U residues | Removed with info log |

### 8.3 Validation Against Known Benchmarks

**8.3.1 CAFA Benchmark**
Test against CAFA (Critical Assessment of protein Function Annotation) benchmark proteins with known GO terms. Measure:
- F-max (protein-centric maximum F-score)
- S-min (semantic distance minimum)
- Per-ontology AUPR (area under precision-recall curve)

**8.3.2 Cross-Method Concordance**
For the UHGP 200K target, compare against:
- eggNOG-mapper GO annotations (expected ~70% concordance at standard quality, per Maranga et al.)
- InterProScan domain-based annotations
- KEGG ortholog assignments

**8.3.3 Score Calibration**
Verify that the confidence tiers hold on the UHGP dataset:
- High confidence (>= 0.5): should show ~73% concordance with eggNOG
- Standard quality (>= 0.2): should show ~70% concordance
- Track information content of predictions (DeepFRI tends to predict less specific terms)

### 8.4 Regression Tests

- Output reproducibility: same input must produce identical results (given same databases and model versions).
- ONNX vs TensorFlow parity: outputs must match within 1e-5 tolerance.
- Version pinning: test against specific versions of databases to detect drift.

### 8.5 Performance Benchmarking

Run on standardized benchmarks:
- **Small**: 1K proteins, laptop config (4 cores, no GPU). Target: < 1 hour.
- **Medium**: 10K proteins, workstation config (16 cores, no GPU). Target: < 2 hours.
- **Large**: 200K proteins, HPC config (16 cores + A100 GPU). Target: < 4 hours.

Track: wall time, peak memory, disk I/O, per-stage timing breakdown.

---

## 9. Resource Requirements and Performance Targets

### 9.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|-------------|
| CPU | 4+ cores (x86_64 or ARM64) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 10 GB (models + PDB100 + afdb_swissprot_v4) |
| GPU | Not required (CPU ONNX Runtime) |
| Python | 3.11 or 3.12 |
| OS | Linux, macOS (ARM via onnxruntime, not onnxruntime-gpu) |

**Expected performance on 200K proteins:**
- With PDB100 + afdb_swissprot_v4: 24-48 hours
- With PDB100 only: 12-24 hours (lower GCN coverage, faster search)
- With `--skip-pdb` and no databases: 6-12 hours (CNN only, fastest but lowest quality)

**Memory profile:**
- Peak during MMseqs2 search: ~4 GB
- Peak during ONNX inference: ~2 GB per model
- Steady state: ~1 GB

### 9.2 Full Configuration (HPC/Workstation)

| Resource | Requirement |
|----------|-------------|
| CPU | 16+ cores (x86_64) |
| RAM | 64 GB recommended |
| Disk | 130 GB (all databases) |
| GPU | NVIDIA A100/V100/RTX 3090+, 8GB+ VRAM |
| Python | 3.11 or 3.12 |
| OS | Linux (GPU support requires Linux) |

**Expected performance on 200K proteins:**
- Full database hierarchy: 2-4 hours
- Per-stage breakdown:
  - Database building (first run only): 1-2 hours
  - MMseqs2 search: 30-60 minutes
  - PyOpal alignment: 20-40 minutes
  - Contact map alignment: 20-40 minutes
  - ONNX inference (GPU): 10-20 minutes
  - Output assembly: 5-10 minutes

### 9.3 Scaling Characteristics

| Scale | Wall Time (Full HPC) | Bottleneck |
|-------|---------------------|------------|
| 10K proteins | 20-30 min | MMseqs2 search |
| 50K proteins | 45-90 min | MMseqs2 search + alignment |
| 200K proteins | 2-4 hours | MMseqs2 search + contact map alignment |
| 1M proteins | 10-20 hours | All stages scale linearly |
| 2M proteins | 20-40 hours | Consider splitting into chunks |

The shrinking query mechanism provides sub-linear scaling for the search phase: each subsequent database searches fewer proteins. The prediction phase scales linearly with protein count.

---

## 10. Implementation Sequencing

### Phase 1: Core Pipeline (Weeks 1-3)

**Dependencies: None**

1. **ONNX model conversion** (Week 1)
   - Convert TensorFlow HDF5 models to ONNX format
   - Validate output parity (tolerance 1e-5)
   - Test all 4 modes (MF, BP, CC, EC) and both branches (GCN, CNN)
   - Implement `Predictor` class with ONNX Runtime session management

2. **Cython acceleration modules** (Week 1-2)
   - Port `seq2onehot` to Cython with char_map[256] lookup table
   - Implement `pairwise_sqeuclidean` with `@cython.boundscheck(False)` and `prange`
   - Implement `align_contact_map` with bounds checking (v1.1.9 fix)
   - Build system setup with setuptools + Cython + archspec

3. **Contact map pipeline** (Week 2)
   - `CAlphaCoordinates`, `DistanceMap`, `ContactMap` classes
   - Structure loading via biotite (replacing BioPython)
   - Non-standard amino acid substitution table (193 entries)
   - PDB/mmCIF/FoldComp structure extraction

4. **Unit test suite** (Week 2-3)
   - Tests for all core components
   - Test data: 10 representative proteins with known structures and GO terms

### Phase 2: Search & Alignment (Weeks 3-5)

**Dependencies: Phase 1 (contact map pipeline)**

5. **MMseqs2 integration** (Week 3-4)
   - `QueryFile` class: FASTA loading, selenoprotein removal, length filtering
   - MMseqs2 bindings: `createdb`, `createindex`, `search`, `convertalis`
   - Result parsing and filtering (identity, coverage, bitscore, e-value)
   - `find_best_matches` with top-k selection

6. **FoldComp database management** (Week 4)
   - `Database` dataclass with path management
   - `build_database` function with idempotent checks
   - FASTA extraction from FoldComp databases
   - ESM header correction
   - FoldComp suffix sniffing
   - PDB100 auto-download from ColabFold server

7. **PyOpal alignment** (Week 4-5)
   - VTML80 scoring matrix integration
   - Two-pass alignment (score mode then full)
   - `AlignmentResult` dataclass
   - Uppercase sequence handling
   - Parallel alignment via multiprocessing.Pool

8. **Integration test suite** (Week 5)
   - End-to-end test: FASTA -> search -> align -> contact map -> predict
   - Test with 100 UHGP proteins
   - Test failure recovery paths

### Phase 3: Pipeline Orchestration & CLI (Weeks 5-7)

**Dependencies: Phase 1 + Phase 2**

9. **Pipeline orchestration** (Week 5-6)
   - `load_query_file` function
   - `hierarchical_database_search` with shrinking query mechanism
   - `predict_protein_function` with dual GCN/CNN branches
   - Output assembly (results.tsv, alignment_summary.tsv, prediction matrices)
   - Length-sorted batching
   - Model memory management (load/delete per mode)

10. **CLI implementation** (Week 6-7)
    - Click-based CLI with `predict-function`, `get-models`, `search-databases`, `make-cmaps`, `generate-config`
    - All parameter defaults and validation
    - Progress bars (tqdm)
    - Logging configuration
    - Error handling with full help display

11. **Packaging** (Week 7)
    - pyproject.toml with all dependencies
    - Platform-specific extras (gpu/cpu)
    - Bundled MMseqs2 and FoldComp binaries
    - Docker/Singularity container definitions

### Phase 4: Interpretability & Workflow Integration (Weeks 7-9)

**Dependencies: Phase 3**

12. **GradCAM saliency** (Week 7-8)
    - Implement GradCAM for ONNX models (lightweight TF/PyTorch backend)
    - Per-residue importance scores
    - JSON output format for saliency maps
    - Top-residue extraction and motif matching

13. **GO-term propagation** (Week 8)
    - True-path rule implementation via obonet
    - `is_a` and `part_of` relation traversal
    - Auto-download of go-basic.obo

14. **Workflow integration** (Week 8-9)
    - Nextflow module definition
    - Snakemake rule template
    - WDL task definition
    - Documentation for integration

15. **Validation suite** (Week 9)
    - CAFA benchmark evaluation
    - Cross-method concordance analysis
    - Score calibration verification
    - Performance benchmarking on all three hardware tiers

### Phase 5: Production Hardening (Weeks 9-10)

**Dependencies: Phase 4**

16. **Error handling hardening**
    - Graceful handling of all edge cases (Section 1.5)
    - Resume capability for interrupted runs
    - Disk space pre-checks

17. **Documentation**
    - User guide for biologists
    - Developer guide for bioinformaticians
    - API reference
    - Troubleshooting guide (common PDB failures, FoldComp issues)

18. **Final validation on UHGP 200K**
    - Full run on target dataset
    - Performance measurement
    - Quality assessment
    - Comparison with published results (Maranga et al.)
