# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale -- Critical Review Edition

### Executive Summary

This plan transforms the original DeepFRI single-protein prediction tool into a metagenomics-scale annotation pipeline capable of processing 200K+ proteins from the UHGP catalog. The core strategy follows the mDeepFRI architecture: (1) hierarchical sequence homolog search via MMseqs2 to retrieve pre-computed structures from FoldComp-compressed databases; (2) contact map transfer from structural homologs to query proteins; (3) dual-branch GCN/CNN prediction via ONNX Runtime; (4) pip-installable CLI with biologist-friendly defaults.

Every section includes a **Devil's Advocate** critique identifying where the proposed approach is weakest, what assumptions are most fragile, and what alternatives were insufficiently considered.

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 The Core Problem

The DeepFRI GCN model (`DeepFRI.py`, lines 70-104) takes two inputs: `input_cmap` (NxN adjacency matrix) and `input_seq` (Nx26 one-hot encoded sequence). The `Predictor._load_cmap()` method (`Predictor.py`, lines 72-97) only accepts `.pdb`, `.pdb.gz`, or `.npz` files. For 200K UHGP proteins -- mostly novel microbial proteins from uncultured organisms -- the vast majority lack experimental structures.

### 1.2 Proposed Strategy: Hierarchical Structural Homolog Search + Contact Map Transfer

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
      (except PDB100 hits, which get a second chance due to ~10% failure rate)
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
    - Bounds-checking on mapped indices (fix from mDeepFRI v1.1.9, issue #99)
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

| Priority | Database | Expected Coverage | Rationale |
|----------|----------|-------------------|-----------|
| 1 | PDB100 | ~5% | Highest evidence (experimental structures) |
| 2 | afdb_swissprot_v4 | ~15% | AlphaFold predictions for curated UniProt entries |
| 3 | afdb_rep_v4 | ~40% | AlphaFold representative set, broader coverage |
| 4 | esmatlas_v2023_02 | ~20% | ESMFold predictions, catches remaining distant homologs |
| Fallback | CNN (sequence-only) | ~20% | Remaining proteins without structural homologs |

**Expected total GCN coverage: ~80%. Expected total annotation coverage: ~99%** (based on Maranga et al. 2023 results on similar gut microbiome data).

### 1.4 Identity Threshold Justification

The 50% identity threshold comes from Gligorijevic et al. (2021, Fig. 2a): the GCN outperforms CNN even at low TM-scores (0.4-0.6), but the alignment must be reliable enough for contact map transfer. The 90% coverage threshold ensures near-complete structural coverage, preventing partial contact maps that mislead the GCN.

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

### 1.6 Devil's Advocate: Structure Resolution Architecture

**Weakness 1: The 50% identity threshold is empirically convenient but scientifically fragile.** The contact map transfer quality degrades non-linearly with sequence divergence. At 50% identity, secondary structures are generally conserved but loop conformations, domain orientations, and insertions/deletions can radically alter the contact map topology. The GCN was trained on experimental structures and high-quality homology models -- not on contact maps with systematically introduced errors from distant-homolog transfer. The paper (Fig. 2b) shows GCN outperforming CNN even at TM-score 0.4-0.6, but those were computationally predicted structures from Rosetta, not transferred contact maps with alignment artifacts. **These are different error distributions.** Transferred contact maps can have entire contiguous blocks of incorrect contacts if the alignment is wrong in a structurally critical region. *Mitigation*: Empirically measure prediction accuracy as a function of template identity on proteins with known structures. If the curve shows a sharp drop below 70%, raise the threshold and accept more CNN fallback. Publish the calibration curve.

**Weakness 2: The coverage estimates (80% GCN, 20% CNN) are optimistic for UHGP specifically.** Maranga et al. achieved 99% annotation coverage on 1.9M genes, but this includes CNN fallback (which annotates everything above score 0.1). The GCN coverage depends on the representation of UHGP organisms in structure databases. UHGP contains many proteins from uncultured organisms not represented in AFDB or SwissProt. The actual Tier 1+2 hit rate could be 50-60% rather than 80%. *Mitigation*: Run the MMseqs2 search on a 10K UHGP subset first to empirically measure hit rates before committing to database download decisions.

**Weakness 3: The entire approach assumes homolog contact maps are useful proxies for true structures.** But what if the GCN is primarily learning from the LSTM-LM features (which the paper explicitly says carry the largest weight), and the contact map provides only marginal improvement? In that case, the enormous complexity of the homolog search pipeline (MMseqs2 + PyOpal + FoldComp + contact map alignment) provides diminishing returns over a simpler CNN-only approach. *Counter-argument*: The paper shows 5-15% AUPR improvement for GCN over CNN depending on ontology. This is significant in practice -- it means more specific GO terms with higher confidence. The pipeline complexity is justified. *Counter-counter-argument*: That improvement was measured with true contact maps, not transferred ones. The improvement with transferred contact maps is likely smaller and might not justify the pipeline complexity for all use cases.

**Weakness 4: Newer PLM-based methods may render the entire architecture obsolete.** DeepGOMeta (2024) and DPFunc (2024) use protein language model embeddings (ESM-2) rather than GCN+contact maps. ESM C (2025) achieves dramatic improvements in function prediction without structures. If a user can `pip install deepgometa` and get comparable or better results without needing any structure databases, the multi-hundred-GB database download and complex pipeline of mDeepFRI becomes a liability, not an asset. *Mitigation*: Monitor benchmark results from CAFA challenges. Design the architecture to support swappable prediction backends (see Section 7 on modularity). The contact map transfer pipeline is the current best approach, but the system should not be tightly coupled to it.

---

## 2. Strategies for Leveraging Protein Structures for Novel Microbial Targets

### 2.1 Why Not De Novo Structure Prediction?

Running AlphaFold2/ColabFold on 200K proteins requires ~2000 GPU-hours (at ~35 seconds/protein on A100). ESMFold is faster (~3 seconds/protein) but still requires 600 GPU-hours. Neither is practical for routine metagenomics annotation where the pipeline may be run repeatedly on new samples.

### 2.2 The Homolog Search Approach

Leverage ~200M+ pre-computed structures in public databases:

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

**Deployment tiers:**
- **Minimal setup**: PDB100 + afdb_swissprot_v4 (~9 GB). Covers ~20% with GCN, rest with CNN.
- **Standard setup**: Add afdb_rep_v4 (~49 GB). Covers ~60% with GCN.
- **Full setup**: Add esmatlas_v2023_02 (~129 GB). Covers ~80% with GCN.

FoldComp achieves ~20x compression (0.08A reconstruction error), making local storage feasible.

### 2.4 Pre-Built Database Indexes

For recurring use, pre-build MMseqs2 indexes:
```bash
mdeepfri search-databases -i dummy.fasta -o /tmp/init -d /path/to/afdb_rep_v4 -t 8
```
First-run overhead is significant (hours for large databases), but subsequent runs reuse indexes.

### 2.5 Devil's Advocate: Database Strategy

**Weakness 1: The 129 GB full setup is a dealbreaker for the "biologist's laptop" persona.** Most biologist laptops have 256-512 GB SSDs. Asking them to dedicate 25-50% of their disk to structure databases is unrealistic. The "minimal setup" at 9 GB is more realistic, but it only provides ~20% GCN coverage -- meaning 80% of predictions use the weaker CNN branch. **The plan promises metagenomics-scale annotation but delivers primarily CNN-quality predictions on typical biologist hardware.** *Mitigation*: Offer a cloud-hosted structure search service (similar to the ColabFold server model) where users submit FASTA and get back homolog hits. This eliminates the local storage requirement. Alternatively, pre-compute a UHGP-specific structure index (~5-10 GB) that ships as a downloadable artifact for this specific use case.

**Weakness 2: FoldComp is a single point of failure with known reliability issues.** The mDeepFRI codebase documents multiple FoldComp quirks: broken structures in `highquality_clust30`, inconsistent FASTA headers in ESM databases, variable `.pdb` suffix conventions, and segfaults during decompression (FoldComp issue #56). These are not edge cases -- they affect a non-trivial fraction of structures. **If FoldComp changes its format or breaks backward compatibility, the entire pipeline stops.** *Mitigation*: Abstract the structure database interface behind a `StructureProvider` protocol, so alternative backends (Foldseek, raw PDB files, custom formats) can be substituted. Pin FoldComp version strictly.

**Weakness 3: The hierarchical search order assumes databases are independent, but they overlap substantially.** A protein found in afdb_swissprot_v4 is likely also in afdb_rep_v4. The shrinking query mechanism avoids redundant searches, but the user still downloads and indexes both databases. **The marginal coverage gain from each additional database decreases rapidly.** For UHGP specifically, the practical question is: does afdb_rep_v4 add enough over afdb_swissprot_v4 to justify the extra 36 GB of disk? This should be empirically tested, not assumed.

**Weakness 4: The ESM Atlas database sizes are from 2023 and may have changed.** The esmatlas_v2023_02 database was a specific release. Newer versions may have different sizes, formats, or availability. **Hardcoding database names that cannot be renamed (due to FoldComp header parsing inconsistencies) is a maintenance nightmare.** If the upstream provider changes naming conventions, the pipeline breaks silently.

---

## 3. Inference Optimization for Processing 200K+ Proteins

### 3.1 TensorFlow to ONNX Conversion

The original DeepFRI uses TensorFlow 2.x with custom layers: `MultiGraphConv`, `GraphConv`, `FuncPredictor`, `SumPooling` (layers.py). The `MultiGraphConv` layer (lines 140-203) performs 3-way normalized adjacency multiplication -- this is non-trivial to convert.

**Conversion steps:**
1. Load TensorFlow model with custom objects: `tf.keras.models.load_model(path, custom_objects={...})`
2. Convert via `tf2onnx.convert.from_keras(model)` or `tf2onnx` CLI.
3. Validate outputs match within 1e-5 tolerance on test proteins.
4. Optimize with ONNX Runtime graph optimizations (constant folding, operator fusion).

**Expected speedup: 2-12x** over TensorFlow inference (documented in mDeepFRI README).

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

Sort proteins by sequence length before prediction. For a GCN model, the contact map is NxN and sequence is Nx26; padding a 100-residue protein to match a 1000-residue protein in the same batch wastes 99% of compute. Length-sorted batching ensures similar-sized proteins are processed together.

**3.2.2 Shrinking Query Mechanism**

After each database search, remove matched sequences from the query set for subsequent searches. For 200K proteins: if PDB100 covers 5% (10K) and afdb_swissprot covers 15% (28.5K), the afdb_rep_v4 search operates on 171.5K proteins instead of 200K. Cumulative savings compound. PDB100 is exempted because its structures have ~10% contact map failure rate.

**3.2.3 Model Memory Management**

Load one model at a time, delete after use:
```python
gcn = Predictor(gcn_path, threads=threads)
# ... run predictions ...
del gcn  # Explicitly free memory
```
This prevents OOM on laptops when processing 4 ontology modes (MF, BP, CC, EC) sequentially.

**3.2.4 Prediction Matrix Optimization**

For 200K proteins with ~500 GO terms per mode, prediction matrices are ~400MB per mode. Use `--skip-matrix` flag with in-memory StringIO buffers.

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

### 3.5 Devil's Advocate: Inference Optimization

**Weakness 1: The performance targets are speculative and untested.** "24-48 hours on a laptop" is a wide range, and users will interpret it as "24 hours." If real performance is 48+ hours due to unexpected I/O bottlenecks, thermal throttling on laptops, or memory pressure, user trust is destroyed on first use. **No biologist will wait 48 hours for a pipeline that might fail at hour 47.** *Mitigation*: Implement checkpoint/resume capability. Save intermediate state (search results, alignment results, partial predictions) so that a crashed or interrupted run can resume from the last completed stage. This is non-negotiable for long-running analyses.

**Weakness 2: The ONNX conversion of custom TensorFlow layers is not guaranteed to succeed.** The `MultiGraphConv` layer performs complex adjacency normalization including eigendecomposition-like operations (`tf.linalg.diag`, `tf.math.sqrt`, batch matrix multiply). The `tf2onnx` converter handles standard layers well but can silently produce incorrect results for complex custom layers. The 1e-5 tolerance validation is necessary but must cover edge cases: very short proteins (10 residues), very long proteins (5000 residues), proteins with disconnected contact map components, and all-zero contact maps (CNN mode). **The mDeepFRI team has already done this conversion and validated it. The recommendation is to use their pre-converted ONNX models rather than reconverting from scratch.**

**Weakness 3: The parallelism strategy mixes multiprocessing.Pool with OpenMP prange.** These can conflict: if Cython code uses OpenMP with N threads inside a multiprocessing pool of M workers, the system spawns N*M threads. On a 4-core laptop, setting threads=4 for both OpenMP and multiprocessing creates 16 threads on 4 cores, causing thrashing. *Mitigation*: Either use multiprocessing OR OpenMP for each component, not both. The Cython `prange` parallelism should be disabled when multiprocessing.Pool is used, or the pool size should be 1.

**Weakness 4: The "2-4 hours on HPC with A100" claim is undermined by the actual bottleneck distribution.** If MMseqs2 search takes 30-60 minutes, contact map alignment takes 20-40 minutes, and ONNX GPU inference takes only 10-20 minutes, then the GPU provides only marginal speedup over a CPU-only 16-core workstation (GPU saves 10-20 minutes out of a 2-4 hour pipeline). **The GPU is not the bottleneck; it's the least important resource.** This should be communicated clearly so users don't over-invest in GPU hardware for this workload.

**Weakness 5: No consideration of batch ONNX inference.** The current mDeepFRI architecture processes proteins one at a time through the ONNX model (`forward_pass` in predict.pyx). For GPU utilization, batching multiple proteins of similar length into a single inference call would dramatically improve throughput. The current per-protein inference means GPU occupancy is near-zero most of the time. *Mitigation*: Implement dynamic batching grouped by sequence length. This requires padding to the maximum length in each batch and is the standard approach for variable-length graph neural network inference.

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
```

**Key CLI design decisions:**
- Multiple `-d` flags for hierarchical database search (`multiple=True`).
- Multiple `-p` flags for selecting prediction modes (mf, bp, cc, ec).
- `--skip-pdb` flag to bypass PDB100 (useful when PDB causes issues).
- `--skip-matrix` flag saves ~200MB disk per run.
- `--overwrite` flag for regenerating corrupted databases.
- `--propagate-go-terms` for GO DAG propagation (downloads go-basic.obo automatically).
- `--tmpdir` for large searches that exceed /tmp capacity.
- `--debug/--no-debug` flag for verbose logging.
- Checkpoint/resume via `--resume` flag that detects intermediate files.

### 4.3 Output Format

**results.tsv** (tab-separated):
```
protein	network_type	prediction_mode	go_term	score	go_name	aligned	target_id	db_name	query_identity	query_coverage	target_coverage
UHGP_001	gcn	Molecular Function	GO:0005524	0.8234	ATP binding	True	3al6_D	pdb100	0.72	0.95	0.98
UHGP_002	cnn	Molecular Function	GO:0003824	0.3412	catalytic activity	False	nan	nan	nan	nan	nan
```

**alignment_summary.tsv**: per-protein alignment status and metadata.

### 4.4 Devil's Advocate: CLI and Packaging

**Weakness 1: Bundling MMseqs2 and FoldComp binaries makes the pip package non-portable.** These are compiled C/C++ binaries that must match the target OS and architecture. `pip install mdeepfri` on macOS ARM64 requires ARM64 MMseqs2 and FoldComp binaries. If the package maintainer forgets to include the right binary for a platform, installation succeeds but the pipeline fails at runtime with a confusing error. *Mitigation*: Use conda-forge or bioconda for distribution instead of (or in addition to) PyPI. Conda handles binary dependencies natively. Alternatively, check for system-installed MMseqs2/FoldComp first and only fall back to bundled binaries.

**Weakness 2: Cython compilation at install time is fragile.** `.pyx` files require a C compiler, and users on macOS need Xcode command-line tools; Windows users need MSVC. Many biologists do not have build tools installed. Cython compilation can fail silently or produce binaries incompatible with the installed NumPy version. *Mitigation*: Provide pre-compiled wheels for common platforms (linux-x86_64, macos-arm64, macos-x86_64). Use `cibuildwheel` for CI/CD wheel generation. Include a pure-Python fallback for the Cython modules (slower but functional) with a runtime warning.

**Weakness 3: The `requires-python = ">=3.11,<3.13"` constraint is too narrow.** Python 3.13 was released in October 2024 and 3.14 in 2025. Excluding these versions means users on recent systems cannot install the package without managing Python versions. *Mitigation*: Test against Python 3.13+ and widen the constraint. If specific dependencies (e.g., onnxruntime) don't support newer Python versions, document this clearly.

**Weakness 4: The "biologist workflow" still requires the user to download and manage structure databases manually.** Running `mdeepfri predict-function -d /path/to/afdb_swissprot_v4` requires the user to have already downloaded, extracted, and located the database. This is not "`pip install && run` simplicity." *Mitigation*: Add a `mdeepfri download-database --name afdb_swissprot_v4 --output ./databases` command that handles the entire download, extraction, and indexing process automatically. Show progress bars and estimated download times. Include a `--minimal` preset that downloads the smallest useful database configuration.

**Weakness 5: No `--dry-run` or resource estimation command.** A biologist about to process 200K proteins has no way to know: How long will this take? How much disk space do I need? Will my 8GB RAM be sufficient? *Mitigation*: Add `mdeepfri estimate -i proteins.fasta -d /path/to/db -t 4` that reads the FASTA header count, estimates processing time for the given hardware/database configuration, and checks disk space / RAM requirements before committing.

---

## 5. Interpretability

### 5.1 GradCAM Saliency Maps

The original DeepFRI includes a GradCAM implementation (`Predictor.py`, lines 15-46) that computes per-residue importance scores for each predicted GO term:

1. A `GradCAM` object wraps the model, extracting intermediate outputs from the `GCNN_concatenate` layer.
2. For each predicted GO term, compute gradients of the prediction w.r.t. the GCN concatenation layer output.
3. Weight the feature maps by mean gradient values (channel-wise).
4. Sum weighted feature maps to produce a per-residue heatmap.
5. Normalize to [0, 1] range.

**Implementation for ONNX models:**

ONNX Runtime does not natively support gradient computation for inference. The Gradient operator is not a registered function in onnxruntime at inference time (GitHub issue #13057). Three options:

- **Option A (recommended)**: Keep a lightweight PyTorch model instance solely for GradCAM computation. Load only when `--saliency` flag is set. This adds PyTorch as an optional dependency (~2GB).
- **Option B**: Compute numerical gradients by perturbing input features. This is O(N * GO_terms) in forward passes -- prohibitively slow for 200K proteins.
- **Option C**: Pre-compute saliency only for high-confidence predictions (score >= 0.5) on demand, not as part of the main pipeline.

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

### 5.5 Devil's Advocate: Interpretability

**Weakness 1: GradCAM for GCNs is fundamentally different from GradCAM for CNNs, and its biological validity is unproven.** Standard GradCAM was designed for image classification CNNs where spatial locality has clear meaning. In a GCN, the "spatial" dimension is the protein residue graph, and the learned features are not interpretable in the same way. The saliency map shows which residues had the highest influence on the prediction, but **this does not necessarily correspond to the functional site.** A residue might be important for the prediction because it's a hub in the contact graph (high degree), not because it's part of the binding site. The DeepFRI paper shows some compelling examples (Fig. 4) where GradCAM correctly identifies known functional sites, but these are cherry-picked -- the paper does not report the false positive rate of saliency maps or systematic evaluation against known functional sites.

**Weakness 2: The "motif_match" feature in the verification output is extremely difficult to implement correctly.** Matching GradCAM peaks to known functional motifs requires: (a) a comprehensive database of sequence motifs with positional patterns (PROSITE, Pfam HMMs); (b) a matching algorithm that accounts for gaps, insertions, and approximate patterns; (c) handling of the fact that many GradCAM peaks will NOT correspond to any known motif. **If the system reports "no motif match" for 90% of predictions, it undermines rather than builds trust.** *Mitigation*: Frame motif matching as an optional, best-effort feature. Do not present absence of a match as evidence against the prediction. Report Pfam domain overlap instead, which is more reliable and easier to implement.

**Weakness 3: The confidence tiers create a false sense of precision.** The thresholds (0.5, 0.2, 0.1) were derived from one dataset (DIABIMMUNE infant metagenomes) and one comparison method (eggNOG). **These thresholds may not generalize to other environments (soil, ocean, adult gut) or other comparison methods (InterPro, KEGG).** Presenting them as universal quality tiers is misleading. *Mitigation*: Document the provenance of the thresholds clearly. Encourage users to validate on their specific dataset by comparing against orthogonal methods.

**Weakness 4: The interpretability features are presented as standard output, but they are computationally expensive.** GradCAM requires loading the full model (not ONNX) and computing gradients for every protein x GO term combination. For 200K proteins with 20 GO terms each = 4M gradient computations. Even at 10ms each, that's 11 hours. **Saliency maps should be opt-in, not default, and should only be computed for high-confidence predictions on a subset of proteins.** *Mitigation*: Make saliency a separate post-processing step: `mdeepfri compute-saliency --results results.tsv --min-score 0.5 --top-n 1000`.

**Weakness 5: The cross-validation against eggNOG assumes eggNOG is the ground truth.** But eggNOG has its own false positive rate, and concordance between two imperfect methods does not validate either one. **70% concordance could mean both methods are 70% correct, or both could be 85% correct with partially overlapping errors.** The absence of a gold standard for metagenomic protein function prediction is a fundamental limitation that the plan does not adequately address. *Mitigation*: Use experimentally validated GO annotations (GOA database) for the subset of proteins that have them. For the rest, be transparent about the absence of ground truth.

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

### 6.4 Container Support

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

```python
from mDeepFRI.pipeline import load_query_file, hierarchical_database_search, predict_protein_function

query = load_query_file("proteins.fasta", min_length=30, max_length=5000)
dbs = hierarchical_database_search(
    query, output_path="./results",
    databases=["/path/to/afdb_swissprot_v4"],
    threads=8
)
predict_protein_function(
    query, databases=dbs, weights="./weights",
    output_path="./results", threads=8
)
```

### 6.6 Devil's Advocate: Workflow Integration

**Weakness 1: The Nextflow/Snakemake/WDL templates are superficial.** They show how to call the CLI from a workflow language, which is trivial. They do not address the hard integration problems: (a) How does the Nextflow process handle the multi-hundred-GB structure databases? They cannot be passed as input files -- they must be pre-staged on shared storage. (b) How does the process handle resume/retry? If the container crashes, does the Nextflow process detect the intermediate files and resume? (c) How are the structure databases versioned and tracked for reproducibility? *Mitigation*: Provide a complete Nextflow module (not just a process) that includes database staging, version tracking, and error handling. Document the shared storage requirement prominently.

**Weakness 2: The Docker container bundles model weights but not structure databases.** A container with `mdeepfri get-models` baked in is ~500MB. But without structure databases, it only runs in CNN mode. **The container is useful for packaging but doesn't solve the database distribution problem.** *Mitigation*: Document that databases must be mounted as volumes. Provide a `docker-compose.yml` that shows the correct volume mounting pattern.

**Weakness 3: The programmatic API exposes internal implementation details.** `load_query_file` returns a `QueryFile` object that the user must understand. `hierarchical_database_search` mutates the query file via the shrinking query mechanism. This means calling `predict_protein_function` after `hierarchical_database_search` with the same query object gives wrong results because sequences have been removed. **The baseline plan's example code actually shows this bug**: it calls `load_query_file` twice to work around it. *Mitigation*: Design a high-level API that hides the shrinking query mechanism: `results = mdeepfri.annotate(fasta_path, databases, weights, threads)`. One call, no state management.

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

### 7.3 Generic Protein Features Interface

```python
@dataclass
class ProteinFeatures:
    sequence: str
    contact_map: Optional[np.ndarray] = None      # Intra-protein
    ppi_contact_map: Optional[np.ndarray] = None   # Inter-protein
    partner_sequence: Optional[str] = None
    embeddings: Optional[np.ndarray] = None        # Future: PLM embeddings
```

### 7.4 Embedding Layer Extension

The current one-hot encoding (26-dim) could be augmented with protein language model embeddings:
- ESM-2 (650M parameters): 1280-dim embeddings per residue
- ESM C (300M): comparable quality to ESM-2 650M, lower memory
- The original DeepFRI's LSTM-LM (1024-dim) is already trained into the model weights

The mixing layer in DeepFRI already supports this: `H_input = ReLU(H_LM * W_LM + X * W_X + b)`. Adding a new embedding source requires only a new weight matrix but **would require model retraining.**

### 7.5 Devil's Advocate: Modularity

**Weakness 1: The PPI extension is speculative and not grounded in any concrete use case.** Adding PPI features would require: (a) a trained model that accepts PPI contact maps (no such model exists); (b) a source of inter-protein contact maps at metagenomics scale (no such database exists); (c) identification of interacting protein pairs in the metagenomics context (an unsolved problem). **Designing for PPI extension adds complexity to the architecture without a realistic path to implementation.** *Mitigation*: Keep the `ProteinFeatures` dataclass but do not build PPI-specific code. The clean separation between layers already provides extensibility. Document the extension point, don't implement it.

**Weakness 2: Swapping the prediction backend (e.g., replacing GCN with ESM-2-based predictor) would require changing the entire pipeline.** The current pipeline is tightly coupled to the contact map paradigm: search -> align -> extract structure -> build contact map -> GCN. If the prediction backend is replaced with an ESM-2-based model that only needs sequences, steps 2-5 become unnecessary. **True modularity means being able to skip the structure pipeline entirely, not just adding new inputs to it.** *Mitigation*: Design the orchestration layer to support two modes: (a) structure-aware mode (current pipeline); (b) sequence-only mode (skip search/align/structure steps, go directly to PLM embedding + prediction). The CLI should expose this as `--mode structure` vs `--mode sequence-only`.

**Weakness 3: Model retraining is mentioned as a requirement for embedding extension but no retraining infrastructure is included in the plan.** The original DeepFRI training code (`train_DeepFRI.py`, `DeepFRI.py` train method) uses TFRecord datasets, which are difficult to create and manage. If the project wants to retrain with ESM-2 embeddings, the training pipeline needs modernization (PyTorch, modern data loading, distributed training). This is a separate project with 3-6 month scope. *Mitigation*: Acknowledge that retraining is out of scope for the scalability plan. The current plan should work with existing pre-trained weights only.

---

## 8. Testing and Validation Approach

### 8.1 Unit Tests

| Component | Test Strategy | Key Assertions |
|-----------|--------------|----------------|
| `seq2onehot` | Test known sequences | Correct 26-dim encoding, gap handling, non-standard chars |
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
| Resume from checkpoint | Partially completed run | Resumes from last stage |

### 8.3 Validation Against Known Benchmarks

**8.3.1 CAFA Benchmark**
Test against CAFA benchmark proteins with known GO terms:
- F-max (protein-centric maximum F-score)
- S-min (semantic distance minimum)
- Per-ontology AUPR

**8.3.2 Cross-Method Concordance**
For the UHGP 200K target, compare against:
- eggNOG-mapper GO annotations (expected ~70% concordance at standard quality)
- InterProScan domain-based annotations
- KEGG ortholog assignments

**8.3.3 Score Calibration**
Verify confidence tiers on the UHGP dataset:
- High confidence (>= 0.5): should show ~73% concordance with eggNOG
- Standard quality (>= 0.2): should show ~70% concordance
- Track information content of predictions (DeepFRI tends to predict less specific terms)

### 8.4 Regression Tests

- Output reproducibility: same input must produce identical results.
- ONNX vs TensorFlow parity: outputs must match within 1e-5 tolerance.
- Version pinning: test against specific database versions to detect drift.

### 8.5 Devil's Advocate: Testing and Validation

**Weakness 1: The validation approach has a fundamental circularity problem.** Validating DeepFRI predictions by comparing to eggNOG annotations only measures agreement between two imperfect methods. High concordance doesn't mean high accuracy -- both methods could be making the same systematic errors (e.g., both biased toward common GO terms). Low concordance doesn't mean DeepFRI is wrong -- DeepFRI may correctly annotate proteins that eggNOG misses. **The 70% concordance figure from Maranga et al. is descriptive, not validating.** *Mitigation*: Use the Swiss-Prot subset of UHGP proteins (those with experimental GO annotations) as a true validation set. Report precision, recall, and F-max on this subset. If the Swiss-Prot overlap is too small, use the CAFA benchmark which has carefully curated experimental annotations.

**Weakness 2: No negative control.** The test plan does not include a test with random sequences, shuffled contact maps, or known non-functional proteins. Without negative controls, the test suite cannot detect if the model produces high-confidence predictions for garbage input. *Mitigation*: Add a "negative control" test: shuffle the amino acid order of 100 test proteins, run predictions, verify that scores are uniformly low (< 0.2). If the model produces high-confidence predictions for shuffled proteins, the model is not learning sequence-function relationships.

**Weakness 3: The ONNX vs TensorFlow parity test (1e-5 tolerance) is necessary but may not catch all conversion errors.** The `MultiGraphConv` layer computes `D^{-1/2} * A_hat * D^{-1/2}` which involves division by small numbers (degree normalization). If the ONNX conversion handles floating-point differently, errors can be small on average but large for specific proteins (e.g., proteins with near-zero degree nodes). *Mitigation*: Test parity on a diverse set of proteins: very short (10 residues), very long (5000 residues), proteins with disconnected contact map components, and proteins with highly uneven degree distributions.

**Weakness 4: No performance regression test.** The plan includes performance targets (24-48 hours on laptop, 2-4 hours on HPC) but no automated test that verifies these targets are met. Over time, dependency updates, code changes, and database growth could silently degrade performance. *Mitigation*: Include a CI benchmark that processes 1K proteins on a standardized machine and asserts wall time < threshold. Track performance metrics over releases.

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
- With PDB100 only: 12-24 hours
- CNN only (`--skip-pdb` and no databases): 6-12 hours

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

### 9.4 Devil's Advocate: Resource Requirements

**Weakness 1: The "8 GB minimum RAM" claim is not validated.** During MMseqs2 search, the index of afdb_rep_v4 alone may consume 4-8 GB of RAM. Add ONNX model loading (2 GB), Python overhead (1 GB), and the contact map alignment data structures, and you're at 8-12 GB before accounting for OS needs. **On an 8 GB laptop, this will cause swapping and potentially OOM kills.** *Mitigation*: Test the actual peak memory usage on an 8 GB machine. If it exceeds 6 GB (leaving 2 GB for OS), raise the minimum to 16 GB or offer a `--low-memory` mode that processes smaller batches and uses disk-backed data structures.

**Weakness 2: The performance targets assume SSD storage.** MMseqs2 index loading, FoldComp decompression, and ONNX model loading are all I/O-intensive. On an HDD (still common on older HPC nodes), these operations will be 5-10x slower. The "2-4 hours on HPC" target could become "10-20 hours on HPC with HDD." *Mitigation*: Document the SSD requirement explicitly. For HPC environments, recommend copying databases to local scratch (SSD) before running.

**Weakness 3: The macOS ARM64 support is incomplete.** `onnxruntime-gpu` is Linux x86_64 only. FoldComp and MMseqs2 have ARM64 builds but may have subtle behavior differences. The Cython OpenMP parallelism (`prange`) requires an OpenMP-capable compiler, which is not the default Apple Clang on macOS. *Mitigation*: Test the entire pipeline on macOS ARM64 as a first-class target. Use `brew install libomp` for OpenMP on macOS and document this requirement. If OpenMP fails, fall back to single-threaded Cython execution.

**Weakness 4: No consideration of network requirements.** First-run setup requires downloading: model weights (~100 MB), PDB100 FASTA (~4 GB), structure databases (3-80 GB per database), and potentially go-basic.obo (~30 MB). **On a slow or metered connection, the initial setup could take hours and cost real money.** The pipeline also fetches PDB structures from RCSB during runtime (for PDB100 hits), which requires network access. *Mitigation*: Make the pipeline fully offline-capable after initial setup. Cache all RCSB-fetched structures locally. Provide checksums for all downloads to detect corruption. Support download resume for interrupted transfers.

---

## 10. Implementation Sequencing

### Phase 1: Core Pipeline (Weeks 1-3)

**Dependencies: None**

1. **ONNX model conversion and validation** (Week 1)
   - Use pre-converted ONNX models from mDeepFRI if available
   - If converting: handle MultiGraphConv, GraphConv, FuncPredictor, SumPooling custom layers
   - Validate output parity (tolerance 1e-5) across all 4 modes (MF, BP, CC, EC) and both branches (GCN, CNN)
   - Test with edge case proteins (very short, very long, disconnected contact maps)

2. **Cython acceleration modules** (Week 1-2)
   - Port `seq2onehot` to Cython with char_map[256] lookup table
   - Implement `pairwise_sqeuclidean` with `@cython.boundscheck(False)` and `prange`
   - Implement `align_contact_map` with bounds checking (v1.1.9 fix)
   - Build system with setuptools + Cython + archspec
   - Pure-Python fallback for all Cython modules

3. **Contact map pipeline** (Week 2)
   - `CAlphaCoordinates`, `DistanceMap`, `ContactMap` classes
   - Structure loading via biotite (not BioPython)
   - Non-standard amino acid substitution table (193 entries)
   - PDB/mmCIF/FoldComp structure extraction

4. **Unit test suite** (Week 2-3)
   - Tests for all core components
   - Negative controls (shuffled sequences, random contact maps)
   - Test data: 10 representative proteins with known structures and GO terms

### Phase 2: Search & Alignment (Weeks 3-5)

**Dependencies: Phase 1 (contact map pipeline)**

5. **MMseqs2 integration** (Week 3-4)
   - `QueryFile` class: FASTA loading, selenoprotein removal, length filtering
   - MMseqs2 bindings: `createdb`, `createindex`, `search`, `convertalis`
   - Result parsing and filtering (identity, coverage, bitscore, e-value)
   - Shrinking query mechanism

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
   - Checkpoint/resume capability
   - Output assembly (results.tsv, alignment_summary.tsv)
   - Length-sorted batching
   - Model memory management (load/delete per mode)
   - High-level API: `mdeepfri.annotate()` one-call interface

10. **CLI implementation** (Week 6-7)
    - Click-based CLI with `predict-function`, `get-models`, `search-databases`, `download-database`, `estimate`
    - `--resume` flag for checkpoint recovery
    - `--dry-run` / `estimate` command for resource estimation
    - Progress bars (tqdm) with ETA
    - Logging configuration with `--debug` flag

11. **Packaging** (Week 7)
    - pyproject.toml with all dependencies
    - Platform-specific extras (gpu/cpu)
    - Pre-compiled wheels via cibuildwheel (linux-x86_64, macos-arm64)
    - Docker/Singularity container definitions with volume mount documentation
    - Bioconda recipe as alternative distribution channel

### Phase 4: Interpretability & Workflow Integration (Weeks 7-9)

**Dependencies: Phase 3**

12. **GradCAM saliency** (Week 7-8)
    - Implement GradCAM via lightweight PyTorch model (optional dependency)
    - Per-residue importance scores
    - JSON output format for saliency maps
    - Separate CLI command: `mdeepfri compute-saliency`
    - Only compute for high-confidence predictions (score >= 0.5)

13. **GO-term propagation** (Week 8)
    - True-path rule implementation via obonet
    - `is_a` and `part_of` relation traversal
    - Auto-download of go-basic.obo with caching

14. **Workflow integration** (Week 8-9)
    - Nextflow module (complete, with database staging)
    - Snakemake rule template
    - Documentation for HPC deployment with shared storage

15. **Validation suite** (Week 9)
    - CAFA benchmark evaluation
    - Cross-method concordance analysis on Swiss-Prot annotated subset
    - Performance benchmarking on all hardware tiers
    - Negative control tests

### Phase 5: Production Hardening (Weeks 9-10)

**Dependencies: Phase 4**

16. **Error handling hardening**
    - Graceful handling of all edge cases (Section 1.5)
    - Disk space pre-checks
    - Network timeout handling for RCSB fetches
    - Offline mode verification

17. **Documentation**
    - User guide for biologists (quick start, common use cases)
    - Developer guide for bioinformaticians (API reference, extension points)
    - Troubleshooting guide (common PDB failures, FoldComp issues, memory errors)
    - Database management guide (download, update, version tracking)

18. **Final validation on UHGP 200K**
    - Full run on target dataset
    - Performance measurement vs. targets
    - Quality assessment vs. published Maranga et al. results
    - Resource usage profiling (peak memory, disk I/O, per-stage timing)

---

## 11. Summary of Critical Risks and Mitigations

| # | Risk | Severity | Likelihood | Mitigation |
|---|------|----------|-----------|------------|
| 1 | Contact map transfer quality degrades below 70% identity | High | Medium | Empirical calibration curve; adjustable threshold |
| 2 | UHGP GCN coverage lower than 80% estimate | Medium | High | Pilot search on 10K subset; CNN fallback is always available |
| 3 | FoldComp backward compatibility break | High | Low | Version pinning; StructureProvider abstraction |
| 4 | ONNX conversion silently produces incorrect results | Critical | Low | Exhaustive parity testing including edge cases |
| 5 | 8 GB RAM insufficient for pipeline | Medium | High | Memory profiling; --low-memory mode; raise documented minimum |
| 6 | Cython compilation fails on user systems | Medium | Medium | Pre-compiled wheels; pure-Python fallback |
| 7 | PLM-based methods make GCN+contact map approach obsolete | High | Medium-Long term | Modular prediction backend; support sequence-only mode |
| 8 | GradCAM saliency maps not biologically meaningful | Medium | Medium | Frame as exploratory, not definitive; validate against known sites |
| 9 | Biologists unable to manage database downloads | High | High | `download-database` command; cloud-hosted search option |
| 10 | Performance targets not met on real hardware | Medium | Medium | CI benchmarks; checkpoint/resume for long runs |
| 11 | No gold standard for metagenomics function prediction validation | High | Certain | Swiss-Prot subset validation; transparent about limitations |
| 12 | Thread oversubscription from mixed multiprocessing+OpenMP | Medium | High | Mutually exclusive parallelism; clear thread budget |

---

## 12. What This Plan Does NOT Address (Scope Limitations)

1. **Model retraining**: This plan uses existing pre-trained weights. Retraining with ESM-2 embeddings, new GO term vocabularies, or additional training data is a separate 3-6 month project.

2. **Novel protein structure prediction**: De novo structure prediction (AlphaFold, ESMFold) is explicitly out of scope. The plan relies on existing structure databases.

3. **Real-time prediction**: The pipeline is batch-oriented. A web service or API for single-protein prediction is not included.

4. **Multi-organism comparison**: The plan annotates a single protein catalog (UHGP). Comparative functional genomics across multiple catalogs requires additional tooling.

5. **Annotation confidence calibration**: The score thresholds (0.1, 0.2, 0.5) are inherited from prior work. Proper probability calibration (Platt scaling, isotonic regression) on the UHGP dataset is desirable but not included.

6. **Training data bias**: DeepFRI was trained primarily on eukaryotic proteins from PDB and SWISS-MODEL. Its predictions on novel microbial proteins may systematically underperform. DeepGOMeta (2024) specifically addresses this by training on microbial data, and should be considered as a complementary tool.
