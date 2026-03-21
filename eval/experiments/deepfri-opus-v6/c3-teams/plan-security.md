# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale — Security-Augmented Edition

### Executive Summary

This plan transforms the original single-protein DeepFRI tool into a production-ready metagenomics annotation pipeline capable of processing 200K+ proteins from the UHGP catalog. The approach follows the architectural pattern established by Metagenomic-DeepFRI (mDeepFRI v1.1.10), incorporating hierarchical homolog search via MMseqs2, compressed structure databases via FoldComp, ONNX-based inference, and a dual GCN/CNN prediction strategy. The plan adds interpretability, workflow integration, modular architecture for future PPI extensions, and packaging for both biologist and bioinformatician users.

Every section includes a dedicated security analysis identifying confidentiality, integrity, authentication, and accountability concerns, attack surfaces, missing access controls, and data-protection gaps.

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
| Non-standard amino acids in PDB | Substitute via 193-entry mapping table (e.g., MSE→MET, HYP→PRO, CSO→CYS). |
| PDB formatting failures (~10%) | Catch IndexError during contact map alignment; fall through to next DB or CNN. |
| FoldComp broken structures (highquality_clust30) | Pre-filter using pickled error ID list. |
| ESM database header inconsistency | Correct headers via sed (e.g., `>ESMFOLD V0 PREDICTION FOR proteinid`). |
| FoldComp .pdb suffix variation | Probe database with `foldcomp_sniff_suffix` to detect format. |
| UniProt pipe-delimited headers | Parse `sp|P12345|PROT_HUMAN` format, use accession as sequence ID. |
| Gzip vs bgzip compression | Auto-detect and re-encode with `tabix_compress` for pysam compatibility. |

### 1.6 Security Analysis — Data Pipeline Integrity

| Concern | Risk | Mitigation |
|---------|------|------------|
| **Input FASTA injection** | Maliciously crafted FASTA headers could inject shell commands when passed to MMseqs2 via subprocess. Headers like `>; rm -rf /` could execute arbitrary commands if interpolated unsafely. | **Never** pass FASTA header content to shell commands without sanitization. Use `subprocess.run()` with list-form arguments (never `shell=True`). Validate headers against `^>[A-Za-z0-9_|.\- ]+$` regex; reject or sanitize non-conforming headers before pipeline entry. |
| **Pickle deserialization (error ID list)** | `highquality_clust30_error_ids.pkl` uses Python pickle, which allows arbitrary code execution during deserialization. A tampered pickle file is a remote code execution vector. | Replace pickle with a plain-text or JSON list of error IDs. If pickle must be retained, verify its SHA-256 hash against a hardcoded expected value before loading. Never load pickles from user-provided paths. |
| **MMseqs2 binary integrity** | Bundled MMseqs2 and FoldComp binaries could be replaced with trojanized versions in a supply-chain attack. | Ship binaries with embedded SHA-256 checksums in `pyproject.toml` or a `CHECKSUMS` file. Verify checksums at first invocation. Sign releases with Sigstore. |
| **Structure data provenance** | Structures fetched from RCSB or decompressed from FoldComp databases could be corrupted or tampered with, leading to incorrect contact maps and silently wrong predictions. | Log the provenance of every structure used (database, accession, retrieval timestamp). Validate C-alpha coordinate sanity (non-NaN, plausible bond lengths 3.4–4.2 Å). Include provenance metadata in output for auditability. |
| **Temporary file exposure** | MMseqs2 creates temporary databases in `--tmpdir`. These may contain sensitive protein sequences from clinical samples on shared HPC nodes. | Use restrictive permissions (`os.makedirs(tmpdir, mode=0o700)`) on temporary directories. Clean up temporary files in a `finally` block. Document that `--tmpdir` should be on local scratch, not shared NFS, for clinical data. |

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

### 2.5 Security Analysis — Database Supply Chain

| Concern | Risk | Mitigation |
|---------|------|------------|
| **Database download integrity** | Databases downloaded from ColabFold/AFDB mirrors over HTTPS could be subject to man-in-the-middle attacks if certificate validation is disabled, or mirror compromise. Corrupted databases produce silently wrong results. | Enforce TLS certificate validation in all download code (never `verify=False`). Verify downloaded database checksums against published values from the canonical source. Document expected checksums in the database management module. Implement a `--verify-db` CLI flag that re-checks checksums. |
| **Database tampering on shared storage** | On HPC clusters, databases stored on shared filesystems (NFS, Lustre) are writable by other users unless permissions are set correctly. A tampered database could introduce adversarial structural homologs to bias predictions. | Document recommended permissions (`chmod 555` for database files after build). Implement an optional integrity check (hash of MMseqs2 index header) at pipeline startup. Warn if database files are group/world-writable. |
| **PDB100 auto-download from ColabFold** | Automatic download from a third-party server (ColabFold) without verification trusts that server implicitly. If ColabFold infrastructure is compromised, malicious PDB files could be served. | Pin the ColabFold download URL. Verify downloaded archive checksums. Allow users to provide their own PDB100 via `--pdb-dir` to bypass auto-download entirely. Log the download URL and checksum for auditability. |
| **Confidentiality of query sequences** | Clinical metagenomics data (e.g., patient gut microbiome) may contain sequences subject to HIPAA, GDPR, or institutional data governance. The pipeline must not exfiltrate this data. | The pipeline operates entirely offline after database setup — no query sequences are sent to external services. Document this clearly. Provide a `--offline` mode that fails hard if any network call is attempted during prediction. Validate that no telemetry or crash reporting is included. |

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

Sort proteins by sequence length before prediction. This ensures similar-sized proteins are processed together, reducing padding waste. For a GCN model, the contact map is NxN and sequence is Nx26; padding a 100-residue protein to 1000 wastes 99% of compute.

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

For 200K proteins with ~500 GO terms per mode, prediction matrices are ~400MB per mode. Use `--skip-matrix` flag with in-memory StringIO buffers instead of disk files.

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

### 3.5 Security Analysis — Model and Inference Security

| Concern | Risk | Mitigation |
|---------|------|------------|
| **ONNX model tampering** | ONNX files store weights in cleartext protobuf. A tampered model file could produce adversarially biased predictions (e.g., suppressing annotations for specific protein families) without any visible error. This is a scientific integrity risk. | Ship model files with SHA-256 checksums. Verify model integrity at load time: `hashlib.sha256(open(model_path, 'rb').read()).hexdigest()` against expected values stored in the package. Sign model releases with Sigstore cosign. Log loaded model hash in output metadata. |
| **Model provenance** | Users need to know which model version produced which results for reproducibility and regulatory compliance (e.g., FDA-regulated clinical metagenomics). | Include model version, hash, and download source in every output file header. Implement `mdeepfri version --models` to report loaded model metadata. |
| **ONNX Runtime vulnerabilities** | ONNX Runtime has had CVEs (e.g., buffer overflows in custom operators). Running on adversarial inputs could trigger exploits. | Pin ONNX Runtime to a specific version range in `pyproject.toml`. Monitor CVEs via `pip-audit` or `safety`. Include ONNX Runtime version in output metadata. The ONNX format itself does not allow arbitrary code execution (unlike pickle-based PyTorch models), which is a security advantage. |
| **GPU memory side-channels** | On shared HPC GPU nodes, GPU memory from previous tenants could leak protein sequence data. | Use `CUDA_LAUNCH_BLOCKING=1` in security-sensitive environments. Clear GPU memory after inference sessions (`torch.cuda.empty_cache()` equivalent for ONNX Runtime). Document this concern for clinical deployments on shared infrastructure. |
| **Denial of service via input** | An adversarially long protein sequence (e.g., 100K residues) creates a 100K×100K contact map (~40GB), causing OOM. | Enforce the `--max-length 5000` filter strictly. Reject sequences exceeding the limit with a clear error rather than silently truncating. Log rejected sequences for accountability. |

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
    error_ids.json     # Replaces pickle for security (see §1.6)
    model_checksums.json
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

# Verify database integrity
mdeepfri verify-databases \
    -d /path/to/afdb_swissprot_v4 \
    --check-checksums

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
- `--offline` flag to prevent any network calls (for clinical data isolation).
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

**run_metadata.json** (new, for reproducibility and auditability):
```json
{
  "mdeepfri_version": "1.2.0",
  "model_versions": {"mf_gcn": "v1.1", "mf_cnn": "v1.1"},
  "model_checksums": {"mf_gcn": "sha256:abc123...", "mf_cnn": "sha256:def456..."},
  "databases_used": [
    {"name": "afdb_swissprot_v4", "path": "/data/dbs/afdb_swissprot_v4", "checksum": "sha256:..."}
  ],
  "onnxruntime_version": "1.17.0",
  "command": "mdeepfri predict-function -i proteins.fasta ...",
  "start_time": "2026-03-21T20:11:06Z",
  "end_time": "2026-03-21T22:15:33Z",
  "input_protein_count": 200000,
  "output_prediction_count": 198500
}
```

### 4.4 Security Analysis — CLI, Packaging, and Supply Chain

| Concern | Risk | Mitigation |
|---------|------|------------|
| **Dependency supply chain attack** | PyPI packages (click, numpy, biotite, pyopal, etc.) could be compromised via typosquatting, maintainer account takeover, or malicious post-install scripts. This is the #1 software supply chain risk in 2025. | Pin all dependency versions with hashes in a `requirements.txt` lockfile (e.g., via `pip-compile --generate-hashes`). Use `pip install --require-hashes`. Run `pip-audit` in CI to detect known vulnerabilities. Minimize dependency count — avoid adding dependencies that are not strictly necessary. |
| **Bundled binary supply chain** | MMseqs2 and FoldComp binaries bundled with the package could be replaced by malicious versions during build or distribution. | Build binaries from source in CI with reproducible builds. Publish SHA-256 checksums of all bundled binaries. Sign the PyPI package with Sigstore. Provide an `--external-mmseqs` and `--external-foldcomp` flag so users can supply their own trusted binaries (e.g., from conda-forge). |
| **Path traversal via CLI arguments** | A malicious `-o` or `--tmpdir` argument (e.g., `../../etc/shadow`) could write results to unintended locations, or a malicious `-i` argument could read sensitive files. | Validate that output paths are within reasonable directories (not system paths). Use `os.path.realpath()` to resolve symlinks. Restrict `--tmpdir` to directories owned by the current user. For input, validate the file is a valid FASTA before processing. |
| **Credential exposure in logs** | Debug logs might include file paths, hostnames, or environment variables that reveal sensitive infrastructure details. | Never log environment variables. Sanitize file paths in logs to show only basenames when `--debug` is not set. Do not log the content of protein sequences in production mode (they may be patient-derived). |
| **Container image security** | Docker images may contain outdated OS packages with known CVEs. Base images may include unnecessary tools (compilers, shell) that increase attack surface. | Use `python:3.12-slim` as base (minimal attack surface). Run as non-root user (`USER 1000`). Use multi-stage builds to exclude build tools from the final image. Scan images with Trivy or Grype in CI. Pin base image digests, not tags. |
| **PyPI package integrity** | Users installing via `pip install mdeepfri` trust PyPI. A compromised PyPI account could push malicious releases. | Enable 2FA on PyPI maintainer accounts. Use trusted publishers (GitHub OIDC) for PyPI uploads — no long-lived API tokens. Publish with Sigstore attestations. |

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

### 5.6 Security Analysis — Interpretability Integrity

| Concern | Risk | Mitigation |
|---------|------|------------|
| **Saliency manipulation** | If an adversary tampers with model weights, GradCAM saliency maps could highlight biologically irrelevant residues, misleading researchers into false hypotheses. This is a scientific integrity attack unique to ML-based tools. | Model integrity verification (§3.5) prevents this at the source. Additionally, cross-reference top saliency residues against Pfam domain annotations as a sanity check — if saliency highlights residues outside any known domain, flag this for review. |
| **Over-reliance on interpretability** | Biologists may treat GradCAM saliency as ground truth for functional residue identification, leading to wasted experimental effort on false positive residue highlights. | Document limitations clearly: GradCAM shows *which residues influenced the prediction*, not necessarily *which residues are functionally important*. Include a disclaimer in saliency output files. Encourage cross-validation with conservation analysis (ConSurf) and experimental structures. |
| **Visualization XSS** | Interactive HTML plots generated by plotly could be vectors for cross-site scripting if protein IDs or GO term names contain malicious content and are rendered unsanitized. | Sanitize all user-derived strings (protein IDs, GO names) before embedding in HTML. Use plotly's built-in escaping. Never use `innerHTML` or `dangerouslySetInnerHTML` with user data. |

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
    path "results/run_metadata.json", emit: metadata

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
FROM python:3.12-slim AS builder
RUN pip install --no-cache-dir mdeepfri[cpu]
RUN mdeepfri get-models -o /models -v 1.1

FROM python:3.12-slim
COPY --from=builder /usr/local/lib/python3.12 /usr/local/lib/python3.12
COPY --from=builder /usr/local/bin/mdeepfri /usr/local/bin/mdeepfri
COPY --from=builder /models /models
USER 1000
ENTRYPOINT ["mdeepfri"]
```

GPU variant:
```dockerfile
FROM nvidia/cuda:12.1-runtime-ubuntu22.04
RUN pip install --no-cache-dir mdeepfri[gpu]
USER 1000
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
query = load_query_file("proteins.fasta", min_length=30, max_length=5000)
predict_protein_function(
    query, databases=dbs, weights="./weights",
    output_path="./results", threads=8
)
```

### 6.6 Security Analysis — Workflow Integration

| Concern | Risk | Mitigation |
|---------|------|------------|
| **Nextflow/Snakemake shell injection** | Workflow managers may interpolate user-provided parameters into shell commands. If a FASTA filename contains shell metacharacters (e.g., `proteins$(whoami).fasta`), this could execute arbitrary commands. | Always quote interpolated variables in workflow templates. Use Nextflow's `task.ext` for safe parameter passing. Validate filenames in the CLI layer before passing to subprocesses. Document safe filename conventions (alphanumeric, underscores, hyphens only). |
| **Container escape** | Containers running with `--privileged` or with host filesystem mounts could allow an attacker to escape the container and access the host system. | Never recommend `--privileged` in documentation. Use rootless containers (Podman) where possible. Bind-mount only necessary directories (`-v /data/dbs:/dbs:ro`). Use `:ro` (read-only) mounts for databases and models. |
| **Shared output directories** | On HPC clusters, output directories may be on shared filesystems. Other users could read or tamper with results. | Set `umask 077` in the pipeline entry point so all created files are user-readable only. Document recommended output directory permissions. For clinical data, recommend output to per-user encrypted scratch. |
| **Container image provenance** | Users pulling `ghcr.io/bioinformatics-centre/mdeepfri:latest` trust the registry and the `latest` tag, which is mutable. | Pin container images by digest in workflow definitions (e.g., `@sha256:abc123...`). Publish container SBOM (Software Bill of Materials) with each release. Sign container images with cosign. |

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

### 7.4 Security Analysis — Extensibility

| Concern | Risk | Mitigation |
|---------|------|------------|
| **PPI data sensitivity** | Protein-protein interaction data from clinical samples could reveal patient-specific protein variants or disease-associated interaction patterns. This extends the confidentiality scope beyond individual sequences. | Apply the same data isolation principles as for sequences (§2.5): offline processing, no telemetry, restrictive file permissions. PPI data should be treated with the same sensitivity classification as the source sequences. |
| **Third-party embedding models** | Integrating ESM-2 or ProtTrans embeddings introduces large (~2.5 GB) model files from external sources. These models could be tampered with or could contain backdoors that bias embeddings for specific protein families. | Verify embedding model checksums against the original publication's stated values. Load embedding models in inference-only mode (no gradient computation). Isolate the embedding computation from the prediction pipeline so a compromised embedding model cannot affect the GCN predictions beyond its embedding output. |
| **Plugin architecture abuse** | If future versions support user-provided feature extractors or custom models as plugins, this creates an arbitrary code execution surface. | If a plugin system is implemented, use a strict sandboxing model. Require plugins to be Python packages installed via pip (not arbitrary scripts). Do not support loading arbitrary `.py` files from user-specified paths. Document the security model for plugins. |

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
| FASTA header sanitization | Test injection vectors | Correct rejection/sanitization |
| Model checksum verification | Test with correct/tampered models | Correct pass/fail |

### 8.2 Integration Tests

| Test | Input | Expected Output |
|------|-------|-----------------|
| Single protein GCN | 1 PDB file | GO terms with scores > 0.1 |
| Single protein CNN | 1 FASTA sequence | GO terms with scores > 0.1 |
| Small batch (100 proteins) | FASTA with mixed sizes | results.tsv with all proteins |
| PDB failure recovery | Protein with broken PDB homolog | Falls through to CNN or next DB |
| Empty search results | Sequence with no homologs | CNN predictions for all |
| Selenoprotein handling | FASTA with U residues | Removed with info log |
| Malicious FASTA headers | Headers with shell metacharacters | Rejected or sanitized, no execution |
| Oversized sequences | Sequence with 10K+ residues | Rejected with clear error message |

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

### 8.6 Security Testing

| Test Category | Scope | Tools/Approach |
|---------------|-------|----------------|
| **Dependency vulnerability scan** | All pip dependencies | `pip-audit`, `safety check`, run in CI on every PR and weekly scheduled |
| **Container vulnerability scan** | Docker images | Trivy or Grype, fail CI if critical/high CVEs found |
| **SAST (Static Application Security Testing)** | Python source | Bandit for Python security anti-patterns (subprocess with `shell=True`, pickle loads, hardcoded secrets) |
| **Input fuzzing** | FASTA parser, CLI argument parser | Generate malformed FASTA files (truncated, binary content, extremely long lines, null bytes) and verify graceful handling without crashes or code execution |
| **Subprocess injection testing** | All `subprocess.run()` calls | Verify all use list-form arguments, never `shell=True` with user-derived content |
| **File permission testing** | Output files, temp directories | Verify `umask 077` is enforced; no world-readable temp files on multi-user systems |
| **Model integrity testing** | ONNX model loading | Attempt loading with a 1-byte modified model file; verify detection and refusal |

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

## 10. Consolidated Security Architecture

### 10.1 Threat Model Summary

The pipeline operates in environments ranging from a biologist's personal laptop to shared HPC clusters processing clinical metagenomics data. The primary threat categories are:

1. **Supply chain compromise**: Malicious dependencies, binaries, or model files introduced during build, distribution, or download.
2. **Input-driven attacks**: Maliciously crafted FASTA files or filenames causing command injection, denial of service, or data exfiltration.
3. **Data confidentiality**: Patient-derived protein sequences leaking via telemetry, shared temp files, logs, or network calls.
4. **Scientific integrity**: Tampered models or databases producing subtly wrong predictions that mislead biological research.
5. **Multi-tenant isolation**: Shared HPC environments where other users can read temp files, GPU memory, or output data.

### 10.2 Security Controls Matrix

| Control | Protects Against | Implementation | Priority |
|---------|-----------------|----------------|----------|
| SHA-256 model checksums | Model tampering | Verify at load time against hardcoded hashes | **P0 — Critical** |
| `subprocess.run()` with list args | Shell injection | Code review + Bandit SAST | **P0 — Critical** |
| Input length limits | DoS via OOM | `--max-length 5000` enforced at parser level | **P0 — Critical** |
| FASTA header sanitization | Command injection | Regex validation at input parsing | **P0 — Critical** |
| Replace pickle with JSON | Arbitrary code execution | Migrate `error_ids.pkl` to `error_ids.json` | **P0 — Critical** |
| Dependency hash pinning | Supply chain attack | `pip-compile --generate-hashes` | **P1 — High** |
| `--offline` mode | Data exfiltration | Fail on any socket call during prediction | **P1 — High** |
| Restrictive temp dir permissions | Multi-tenant data leak | `os.makedirs(tmpdir, mode=0o700)` | **P1 — High** |
| Container non-root user | Container escape | `USER 1000` in Dockerfile | **P1 — High** |
| Database checksum verification | Database tampering | Optional `--verify-db` flag | **P2 — Medium** |
| Binary checksum verification | Binary supply chain | Verify at first invocation | **P2 — Medium** |
| Run metadata logging | Accountability/reproducibility | `run_metadata.json` in every output | **P2 — Medium** |
| Sigstore package signing | PyPI compromise | Trusted publishers + cosign | **P2 — Medium** |
| Container image signing | Registry compromise | cosign + digest pinning | **P3 — Low** |
| GPU memory clearing | Side-channel leakage | Post-inference memory clear | **P3 — Low** |

### 10.3 Compliance Considerations

| Regulation | Relevance | Key Requirement |
|-----------|-----------|-----------------|
| **HIPAA** | Clinical metagenomics from patient samples | Sequences are PHI (Protected Health Information). Ensure no data leaves the local environment. Audit logging via `run_metadata.json`. Encrypted storage for output. |
| **GDPR** | European clinical cohorts | Right to erasure applies to stored sequences and predictions. Document data retention policy. No telemetry. |
| **FDA 21 CFR Part 11** | If predictions inform clinical decisions | Electronic records must be attributable and reproducible. `run_metadata.json` with model versions and checksums provides this. |
| **Institutional biosafety** | Novel pathogen sequences | Some sequences may be export-controlled (Select Agent regulations). The tool should not transmit sequences externally. `--offline` mode addresses this. |

### 10.4 Incident Response

If a security vulnerability is discovered in the pipeline:
1. **Disclosure**: Publish a security advisory via GitHub Security Advisories (GHSA).
2. **Patching**: Release a patched version within 72 hours for critical vulnerabilities.
3. **Communication**: Notify users via PyPI release notes and mailing list.
4. **Forensics**: The `run_metadata.json` output allows users to determine if they used an affected version.

---

## 11. Implementation Sequencing

### Phase 1: Core Pipeline (Weeks 1-3)

**Dependencies: None**

1. **ONNX model conversion** (Week 1)
   - Convert TensorFlow HDF5 models to ONNX format
   - Validate output parity (tolerance 1e-5)
   - Test all 4 modes (MF, BP, CC, EC) and both branches (GCN, CNN)
   - Implement `Predictor` class with ONNX Runtime session management
   - **Security**: Generate and hardcode SHA-256 checksums for all model files

2. **Cython acceleration modules** (Week 1-2)
   - Port `seq2onehot` to Cython with char_map[256] lookup table
   - Implement `pairwise_sqeuclidean` with `@cython.boundscheck(False)` and `prange`
   - Implement `align_contact_map` with bounds checking (v1.1.9 fix)
   - Build system setup with setuptools + Cython + archspec
   - **Security**: Ensure bounds checking is enabled for all user-facing arrays despite `@cython.boundscheck(False)` on inner loops

3. **Contact map pipeline** (Week 2)
   - `CAlphaCoordinates`, `DistanceMap`, `ContactMap` classes
   - Structure loading via biotite (replacing BioPython)
   - Non-standard amino acid substitution table (193 entries)
   - PDB/mmCIF/FoldComp structure extraction

4. **Unit test suite + security baseline** (Week 2-3)
   - Tests for all core components
   - Test data: 10 representative proteins with known structures and GO terms
   - **Security**: Add Bandit to CI, replace pickle with JSON, add FASTA header sanitization tests

### Phase 2: Search & Alignment (Weeks 3-5)

**Dependencies: Phase 1 (contact map pipeline)**

5. **MMseqs2 integration** (Week 3-4)
   - `QueryFile` class: FASTA loading, selenoprotein removal, length filtering
   - MMseqs2 bindings: `createdb`, `createindex`, `search`, `convertalis`
   - Result parsing and filtering (identity, coverage, bitscore, e-value)
   - `find_best_matches` with top-k selection
   - **Security**: All subprocess calls use list-form arguments; FASTA header sanitization at input boundary

6. **FoldComp database management** (Week 4)
   - `Database` dataclass with path management
   - `build_database` function with idempotent checks
   - FASTA extraction from FoldComp databases
   - ESM header correction
   - FoldComp suffix sniffing
   - PDB100 auto-download from ColabFold server
   - **Security**: Download checksum verification; `--verify-db` flag; permission warnings for group/world-writable databases

7. **PyOpal alignment** (Week 4-5)
   - VTML80 scoring matrix integration
   - Two-pass alignment (score mode then full)
   - `AlignmentResult` dataclass
   - Uppercase sequence handling
   - Parallel alignment via multiprocessing.Pool

8. **Integration test suite** (Week 5)
   - End-to-end test: FASTA → search → align → contact map → predict
   - Test with 100 UHGP proteins
   - Test failure recovery paths
   - **Security**: Input fuzzing tests for FASTA parser

### Phase 3: Pipeline Orchestration & CLI (Weeks 5-7)

**Dependencies: Phase 1 + Phase 2**

9. **Pipeline orchestration** (Week 5-6)
   - `load_query_file` function
   - `hierarchical_database_search` with shrinking query mechanism
   - `predict_protein_function` with dual GCN/CNN branches
   - Output assembly (results.tsv, alignment_summary.tsv, prediction matrices, run_metadata.json)
   - Length-sorted batching
   - Model memory management (load/delete per mode)
   - Model checksum verification at load time

10. **CLI implementation** (Week 6-7)
    - Click-based CLI with `predict-function`, `get-models`, `search-databases`, `make-cmaps`, `verify-databases`
    - All parameter defaults and validation
    - Progress bars (tqdm)
    - Logging configuration (sanitized, no sequence content in production mode)
    - Error handling with full help display
    - `--offline` flag implementation
    - Path traversal validation on `-o` and `--tmpdir`

11. **Packaging** (Week 7)
    - pyproject.toml with all dependencies
    - Platform-specific extras (gpu/cpu)
    - Bundled MMseqs2 and FoldComp binaries with checksums
    - Docker/Singularity container definitions (non-root, multi-stage)
    - `pip-compile --generate-hashes` for lockfile
    - **Security**: Set up trusted publishers for PyPI; Sigstore signing; Trivy in CI

### Phase 4: Interpretability & Workflow Integration (Weeks 7-9)

**Dependencies: Phase 3**

12. **GradCAM saliency** (Week 7-8)
    - Implement GradCAM for ONNX models (lightweight TF/PyTorch backend)
    - Per-residue importance scores
    - JSON output format for saliency maps
    - Top-residue extraction and motif matching
    - **Security**: Sanitize protein IDs in HTML visualization output

13. **GO-term propagation** (Week 8)
    - True-path rule implementation via obonet
    - `is_a` and `part_of` relation traversal
    - Auto-download of go-basic.obo (with checksum verification)

14. **Workflow integration** (Week 8-9)
    - Nextflow module definition
    - Snakemake rule template
    - WDL task definition
    - Documentation for integration
    - Container image digest pinning in workflow examples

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

17. **Security hardening**
    - Full `pip-audit` pass with zero known vulnerabilities
    - Bandit scan with zero high-severity findings
    - Container scan with zero critical CVEs
    - Input fuzzing suite passing
    - Document security model and threat analysis for users handling clinical data
    - Create SECURITY.md with vulnerability disclosure policy

18. **Documentation**
    - User guide for biologists
    - Developer guide for bioinformaticians
    - API reference
    - Troubleshooting guide (common PDB failures, FoldComp issues)
    - Security guide for clinical deployments (HIPAA/GDPR considerations)

19. **Final validation on UHGP 200K**
    - Full run on target dataset
    - Performance measurement
    - Quality assessment
    - Comparison with published results (Maranga et al.)
    - Verify `run_metadata.json` captures complete provenance
