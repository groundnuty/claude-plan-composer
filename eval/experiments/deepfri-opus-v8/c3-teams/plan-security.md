# Plan

## Metagenomic-DeepFRI: Scalability Plan with Security-Hardened Architecture

### Executive Summary

This plan scales DeepFRI from single-protein analysis to metagenomics-scale annotation (200K+ proteins from UHGP) by combining homology-based contact map transfer via MMseqs2, ONNX Runtime inference, and a pip-installable CLI. Every design decision is grounded in the original DeepFRI architecture (GCN over contact maps + CNN fallback) and informed by the design rationale from prior scaling work. This plan specifically addresses security, integrity, and trust concerns that arise when untrusted biological data flows through a multi-stage pipeline involving external databases, compiled extensions, and neural network inference.

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 Homology-Based Contact Map Transfer

The core strategy avoids de novo structure prediction by transferring contact maps from structurally characterized homologs found via sequence search.

**Pipeline flow:**
```
Input FASTA (200K proteins)
  → Input validation & sanitization (Section 8)
  → MMseqs2 search against PDB100 (experimental structures)
  → MMseqs2 search against AlphaFold SwissProt (shrunk query set)
  → MMseqs2 search against ESMFold highquality_clust30 (further shrunk)
  → Remaining unmatched → CNN fallback (sequence-only)
  → ONNX inference (GCN or CNN per protein)
  → Output with evidence provenance tags
```

**Key parameters (with justification):**
- **Sequence identity threshold**: 50% default. Contact map transfer F1 > 0.9 above this threshold per benchmarks; variance increases sharply below, making quality unpredictable without ground truth.
- **Coverage threshold**: 90%. Prevents partial-domain matches that would leave large regions of the contact map empty or synthetically filled.
- **MMseqs2 sensitivity**: 5.7 (1.0–7.5 scale). Balances runtime (hours vs. days) against homolog recovery. Sensitivity 7.5 approaches BLAST recall but at 10x+ runtime cost.
- **Generated contacts (gc)**: 2. For alignment gaps (query insertions), synthetic contacts to 2 nearest sequential neighbors. Benchmarked to provide best F1 with lowest variance.

**Shrinking query optimization:** After each database search, successfully aligned proteins are removed from the query set before searching the next database. PDB hits are *not* removed before predicted-database searches because ~10% of PDB contact map extractions fail due to formatting issues; predicted structures serve as fallbacks. For 200K queries, this reduces total search time by 3–5x.

### 1.2 Tiered Database Quality Hierarchy

| Priority | Database | Source | Rationale |
|----------|----------|--------|-----------|
| 1 | PDB100 | Experimental (X-ray, cryo-EM, NMR) | Validated coordinates, highest confidence |
| 2 | AlphaFold SwissProt | AF2 predictions | High quality (median GDT >90 for confident regions) |
| 3 | ESMFold clust30 | ESM predictions | Broadest coverage, lower average accuracy |

A PDB match at 60% identity generally yields a more reliable contact map than an ESMFold match at 80% identity because experimental ground truth compensates for lower sequence similarity.

### 1.3 Contact Map Alignment (Cython Implementation)

When query (e.g., 300 residues) and template (e.g., 280 residues) differ in length, contact maps cannot be directly copied. Alignment uses PyOpal with VTML80 scoring matrix (better than BLOSUM62 for the 30–60% identity range that dominates search results).

**Three-pass algorithm:**
1. Build residue-index mapping from template→query using PyOpal's M/I/D alignment string.
2. For query insertions: generate synthetic contacts to gc=2 nearest sequential neighbors (biologically reasonable — insertions typically form loops connecting conserved secondary structure).
3. Translate template contacts to query coordinates; set diagonal to 1; symmetrize.

**Contact threshold:** 6 Angstrom C-alpha distance (original DeepFRI convention). Implementation compares squared distances (36 A^2) to avoid square roots — meaningful for N>1000 proteins with N^2 distance matrices.

### 1.4 CNN Fallback for Unmatched Proteins

For proteins with no structural homolog above the identity threshold (~10% for UHGP, higher for divergent metagenomes), DeepFRI's CNN branch provides sequence-only predictions. These produce broader but less specific GO terms with lower confidence.

**Every prediction is tagged with evidence source:**
- `GCN-PDB`: Contact map from experimental structure
- `GCN-AF`: Contact map from AlphaFold prediction
- `GCN-ESM`: Contact map from ESMFold prediction
- `CNN`: Sequence-only (no structural homolog found)

---

## 2. Strategies for Leveraging Structures Without De Novo Prediction

### 2.1 Database Coverage Analysis

For novel microbial targets (gut microbiome, environmental metagenomes), the combined PDB + AlphaFold + ESMFold coverage typically reaches ~90% at the 50% identity threshold. The strategy is to maximize coverage from existing databases rather than computing structures.

### 2.2 User-Supplied Databases

The pipeline supports user-specified FoldComp databases via the `-d` flag (repeatable). This allows researchers to add custom structure databases (e.g., organism-specific AlphaFold batches, in-house predictions) without modifying the pipeline. User databases are searched after PDB but before the default predicted databases, allowing researchers to prioritize their own structural models.

### 2.3 Foldseek as Future Alternative

For proteins below the 50% sequence identity threshold, Foldseek enables structure-aware searching that bypasses sequence identity limitations. This is a natural extension point: the modular architecture (Section 10) allows swapping the MMseqs2 search stage for a Foldseek stage without affecting downstream components.

---

## 3. Inference Optimization for 200K+ Proteins

### 3.1 TensorFlow to ONNX Conversion

The original DeepFRI uses TensorFlow 1.x — effectively unmaintainable due to CUDA version conflicts and large memory footprint. Converting to ONNX format provides:
- **2–12x inference speedup** from graph optimizations (operator fusion, memory planning, constant folding) and optimized CPU kernels (MKL-DNN on Intel, ACL on ARM).
- **Automatic GPU detection**: ONNX Runtime uses CUDAExecutionProvider when CUDA is available, CPUExecutionProvider otherwise. A single DeepFRI model requires ~2GB VRAM.
- **Conditional packaging**: `onnxruntime-gpu` on Linux x86, `onnxruntime` (CPU-only) on macOS/ARM.

### 3.2 Batching Strategy

- **Sort by sequence length** before batching to minimize padding waste within batches. Proteins of similar length are grouped, reducing wasted computation on padding tokens.
- **Batch size**: Auto-tuned based on available memory. Default 64 for GPU, 16 for CPU.
- **Sequential ontology processing**: Run MF, BP, CC, EC models sequentially, explicitly deleting predictor objects after each to free GPU memory (~2GB per model, not 8GB simultaneously).

### 3.3 Parallelization

- **MMseqs2 search**: Inherently parallel, uses all available CPU cores via `--threads`.
- **Contact map alignment**: Parallelize across CPU cores using Python multiprocessing. The Cython implementation is GIL-free for the compute-intensive inner loop.
- **FoldComp decompression**: Batch pre-fetch structures needed for the current processing chunk to amortize I/O overhead over random-access decompression.

### 3.4 Performance Targets

| Configuration | Hardware | 200K Proteins | Throughput |
|---------------|----------|---------------|------------|
| Minimal (CPU) | Laptop, 16GB RAM, no GPU | ~24–48 hours | ~4K–8K proteins/hour |
| Full (GPU) | Workstation, 32GB RAM, NVIDIA GPU | ~4–8 hours | ~25K–50K proteins/hour |
| HPC | Multi-node, multiple GPUs | ~1–2 hours | ~100K+ proteins/hour |

---

## 4. CLI and Packaging Design

### 4.1 Installation

```bash
pip install mdeepfri
```

No conda, no Docker (though Docker image provided for restrictive HPC systems). MMseqs2 binaries are shipped with the package to eliminate the most common installation failure mode.

### 4.2 CLI Interface (Click framework)

```bash
# Minimal invocation (biologist)
mDeepFRI predict-function -i proteins.fasta -o results/

# Full control (bioinformatician)
mDeepFRI predict-function \
  -i proteins.fasta \
  -o results/ \
  -d /path/to/custom_db \
  --identity 0.5 \
  --coverage 0.9 \
  --sensitivity 5.7 \
  --contact-threshold 6.0 \
  --threads 16 \
  --batch-size 64 \
  --ontology mf bp cc ec
```

### 4.3 Database Management

```bash
# Download and build databases (one-time)
mDeepFRI setup-databases --install-dir /data/mdeepfri/

# With integrity verification (see Section 8.2)
mDeepFRI setup-databases --install-dir /data/mdeepfri/ --verify-checksums
```

- One-time build: FASTA extraction from FoldComp + MMseqs2 index creation, cached.
- `--overwrite` flag for recovery from interrupted builds.
- Resumable downloads with progress reporting for large databases.

### 4.4 Storage Requirements

| Component | Size |
|-----------|------|
| PDB100 (FoldComp) | ~3 GB |
| AlphaFold SwissProt (FoldComp) | ~5 GB |
| ESMFold clust30 (FoldComp) | ~15 GB |
| MMseqs2 indices | ~2 GB per database |
| ONNX models (4 ontologies) | ~8 GB total |
| **Total** | **~35–40 GB** |

---

## 5. Interpretability

### 5.1 Grad-CAM Saliency Maps

DeepFRI's GCN supports Gradient-weighted Class Activation Mapping (Grad-CAM), which highlights residues that most strongly contributed to each GO term prediction. For each prediction:
- Compute per-residue importance scores via gradient backpropagation through the GCN layers.
- Map scores to sequence positions, identifying functional residue clusters.
- Report the top-k contributing residues alongside the GO term prediction.

### 5.2 Evidence Source Stratification

Each prediction includes:
- **GO term** with human-readable name and namespace (MF/BP/CC).
- **Confidence score** (model output probability).
- **Evidence source tag** (GCN-PDB / GCN-AF / GCN-ESM / CNN).
- **Template protein ID** and sequence identity percentage.
- **Saliency residues**: top contributing positions with importance scores.

### 5.3 Cross-Validation Against Existing Annotations

For proteins with existing UniProt/InterPro annotations, automatically compare predictions against known annotations and report agreement/disagreement. This gives biologists immediate validation signals without manual lookup.

### 5.4 Structured Output Formats

- **TSV** for spreadsheet/downstream pipeline consumption.
- **JSON** for programmatic access with full metadata (template, identity, saliency).
- **GFF3** for genome browser integration.
- Each format includes provenance metadata linking predictions to specific model versions and database versions (Section 8.4).

---

## 6. Workflow Integration

### 6.1 Standard Bioinformatics Pipeline Compatibility

The tool accepts standard FASTA input and produces standard annotation formats, making it a drop-in replacement or supplement alongside:
- **EggNOG-mapper**: complementary orthology-based annotation
- **InterProScan**: domain-based annotation
- **HUMAnN**: metabolic pathway profiling
- **Prokka/Bakta**: genome annotation pipelines

### 6.2 Nextflow/Snakemake Integration

Provide template workflow modules:
```nextflow
process deepfri_annotate {
    input: path fasta
    output: path "results/*.tsv"
    script: "mDeepFRI predict-function -i ${fasta} -o results/"
}
```

### 6.3 Python API

```python
from mdeepfri import predict_function

results = predict_function(
    fasta_path="proteins.fasta",
    databases=["/data/pdb100", "/data/afdb"],
    identity_threshold=0.5,
)
for prediction in results:
    print(prediction.protein_id, prediction.go_terms, prediction.evidence_source)
```

### 6.4 Streaming Output

For large runs, results are written incrementally (per-batch) rather than buffered in memory. This allows downstream tools to begin processing before the full run completes.

---

## 7. Modularity and Future Extension

### 7.1 Component Architecture

```
┌─────────────────────────────────────────────────────┐
│                      CLI Layer                       │
│              (Click commands, I/O validation)        │
├──────────┬──────────┬───────────┬───────────────────┤
│ Homolog  │ Structure│ Contact   │ Inference          │
│ Search   │ Retrieval│ Map Align │ Engine             │
│ (MMseqs2)│(FoldComp)│ (PyOpal/  │ (ONNX Runtime)    │
│          │          │  Cython)  │                    │
├──────────┴──────────┴───────────┴───────────────────┤
│              Feature Graph Builder                   │
│    (Converts contact map + sequence → GCN input)    │
├─────────────────────────────────────────────────────┤
│              Database Manager                        │
│    (Download, index, verify, cache)                  │
└─────────────────────────────────────────────────────┘
```

### 7.2 Interface Contracts

Each component communicates through well-defined data structures:
- **Homolog Search** outputs: `List[AlignmentHit(query_id, target_id, identity, coverage, db_source)]`
- **Structure Retrieval** outputs: `ContactMap(residue_contacts: np.ndarray, source_metadata: dict)`
- **Inference Engine** outputs: `List[Prediction(protein_id, go_term, score, evidence, saliency)]`

### 7.3 Extension Points

- **Protein-protein interaction features**: The Feature Graph Builder can be extended to accept multi-chain contact maps, enabling PPI-aware predictions. The GCN architecture naturally accommodates larger adjacency matrices.
- **New structure search backends**: Foldseek, ColabFold batch, or custom search tools can implement the Homolog Search interface.
- **New model architectures**: TransFun, ESM-based predictors can be added as alternative Inference Engine implementations.
- **Additional ontologies**: New ONNX models can be registered in the model manifest (Section 8.4) without code changes.

---

## 8. Security, Integrity, and Trust

### 8.1 FASTA Input Validation and Sanitization

Untrusted FASTA input is the primary attack surface. The pipeline processes files from unknown sources that may contain malformed, adversarial, or biologically unusual content.

**Validation layers (applied at CLI boundary before any processing):**

1. **Character-level validation**: Accept only characters in the IUPAC amino acid alphabet (`ACDEFGHIKLMNPQRSTVWY`) plus ambiguity codes (`BXZJOU*`). Reject sequences containing shell metacharacters, null bytes, or non-ASCII characters. This prevents injection into MMseqs2 command-line invocations or file paths.

2. **Selenocysteine (U) handling**: Proteins containing the `U` (selenocysteine) residue are removed from the query set with a logged warning. Rationale: selenocysteine cannot be represented in standard alignment scoring matrices (VTML80, BLOSUM62) and would produce undefined behavior in PyOpal alignment. The substitution table (193 entries from OpenMM pdbfixer) does not cover U-to-standard mappings because selenocysteine is a genuine amino acid, not a modification artifact.

3. **Non-standard amino acid codes**: `B` (Asx: D or N), `Z` (Glx: E or Q), `J` (Leu or Ile), `X` (unknown) are accepted as MMseqs2 handles them, but logged as warnings. The `*` (stop codon / translation artifact) triggers sequence truncation at the stop position with a warning.

4. **Sequence length bounds**: Reject sequences shorter than 10 residues (too short for meaningful contact maps) or longer than 10,000 residues (memory safety — a 10K x 10K contact map occupies 100M entries). Log warnings for sequences >2000 residues where contact map alignment quality is undertested.

5. **Header sanitization**: FASTA headers are parsed to extract sequence IDs. Headers are sanitized to remove characters that could cause path traversal (`../`, `\0`, `/`) when used as identifiers in output filenames or temporary file paths. Only alphanumeric characters, underscores, hyphens, periods, and pipes are retained.

6. **Duplicate detection**: Duplicate sequence IDs are detected and deduplicated (keeping the first occurrence) with a warning. Exact sequence duplicates (same sequence, different IDs) are collapsed for processing and expanded in output to avoid redundant computation.

7. **File-level checks**: Verify FASTA file is valid UTF-8 (or ASCII), begins with `>`, and has at least one sequence. Reject empty files and files exceeding a configurable size limit (default 2GB) to prevent memory exhaustion.

**Implementation**: All validation runs in a single pass over the input file, producing a sanitized FASTA and a validation report (JSON) listing all rejected sequences with reasons. Only the sanitized FASTA is passed to downstream stages.

### 8.2 Database Integrity and Supply Chain Security

FoldComp databases and PDB structures are retrieved from external sources. Corruption or tampering could silently degrade prediction quality or introduce adversarial structural data.

**Download integrity:**

1. **Checksum verification**: Every database download is accompanied by a SHA-256 checksum file. The `setup-databases` command verifies checksums after download and before index creation. Checksum files are retrieved over HTTPS from the same origin as the database files.

2. **TLS enforcement**: All downloads use HTTPS. HTTP URLs are rejected — no silent downgrade.

3. **Resumable downloads with integrity**: Large downloads (ESMFold clust30 at ~15GB) use HTTP Range requests for resumption. After resumption, the full-file checksum is verified — partial checksums are not trusted.

4. **FoldComp database validation**: After download, a sample of N=100 randomly selected entries are decompressed and validated (correct PDB format, parseable coordinates, reasonable atom counts). If more than 5% of samples fail, the database is rejected with an error.

5. **Known broken-structure filtering**: The `highquality_clust30` database contains known broken structure IDs that cause segfaults in FoldComp decompression. These are maintained in a versioned error-ID list (Python set serialized as JSON, not pickle — see below). The list is checked into version control and updated with each FoldComp database version. Before processing, all target IDs are filtered against this list.

   **Why JSON instead of pickle for the error-ID list**: Pickle files can execute arbitrary code during deserialization (`__reduce__` protocol). A compromised or tampered pickle file in the distribution could execute arbitrary code when the pipeline loads it. JSON is data-only and cannot contain executable payloads. The error-ID list is a simple set of strings — JSON is sufficient and safe.

6. **Database version tracking**: Each database directory contains a `manifest.json` recording:
   - Database name and version string
   - Download URL and timestamp
   - SHA-256 checksum of the compressed archive
   - FoldComp version used for decompression
   - Number of entries and sample validation results

### 8.3 MMseqs2 Index Staleness Detection

MMseqs2 indices must match their source databases. If a FoldComp database is updated without rebuilding indices, searches will return incorrect or missing results.

**Staleness detection mechanism:**
- When indices are built, the SHA-256 of the source FASTA (extracted from FoldComp) is recorded in `index_manifest.json`.
- Before each search, the pipeline checks that the recorded FASTA hash matches the current database. If mismatched, the user is warned and offered `--overwrite` to rebuild.
- The MMseqs2 binary version is also recorded; major version changes trigger a rebuild warning.

### 8.4 Model Provenance and Version Tracking

When switching between GCN and CNN branches or across ONNX model versions for different ontologies (MF, BP, CC, EC), it is critical to know exactly which model produced each prediction.

**Model manifest (`models/manifest.json`):**
```json
{
  "models": {
    "mf_gcn": {
      "file": "DeepFRI_GCN_MF_model.onnx",
      "sha256": "a1b2c3d4...",
      "ontology": "molecular_function",
      "architecture": "gcn",
      "input_spec": {"sequence": "int32[N,L]", "contact_map": "float32[N,L,L]"},
      "output_spec": {"predictions": "float32[N,num_go_terms]"},
      "go_term_list": "go_terms_mf.json",
      "go_term_list_sha256": "e5f6g7h8...",
      "training_date": "2021-03-15",
      "deepfri_version": "1.0.0",
      "onnx_opset": 13
    },
    "mf_cnn": { ... },
    "bp_gcn": { ... },
    ...
  },
  "manifest_version": "1.0",
  "created": "2024-01-15T10:30:00Z"
}
```

**Runtime provenance:**
- Before inference, the pipeline verifies that each ONNX model file matches its manifest SHA-256. Mismatched models are rejected with an error, not silently used.
- The GO-term annotation file (mapping model output indices to GO term IDs) is SHA-256-verified against the manifest. If the GO term list does not match the model, output indices will map to wrong GO terms — this is a silent correctness failure that must be caught.
- Every output file includes a provenance header recording: model file hashes, database versions, pipeline version, and runtime parameters. This enables full reproducibility auditing.

**Cross-model consistency check:**
- When loading a model, verify that `input_spec` dimensions match the expected contact map and sequence encoding dimensions. If the GCN model expects L=1200 max residues but the pipeline is configured for L=1000, this is caught before inference rather than producing truncated results.
- The number of output nodes must match the length of the GO term annotation list. Mismatches indicate model/annotation version skew.

### 8.5 Temporary File Security

The pipeline creates temporary decompressed PDB files during contact map extraction. On multi-user systems, these represent race condition and path traversal risks.

**Safeguards:**

1. **Isolated temporary directories**: Each pipeline run creates a unique temporary directory using Python's `tempfile.mkdtemp()` with restrictive permissions (0o700). All decompressed PDB files, intermediate contact maps, and scratch files are written within this directory.

2. **Path traversal prevention**: Target IDs from database lookups are sanitized before being used as filenames. The sanitization (applied in Section 8.1 for FASTA headers) is also applied to database-sourced identifiers: strip `../`, null bytes, and non-alphanumeric characters except `_-.`. Additionally, all file paths are resolved with `os.path.realpath()` and verified to remain within the temporary directory before writing.

3. **Race condition mitigation**: Temporary files are created with `os.open()` using `O_CREAT | O_EXCL` flags (atomic create-or-fail) to prevent TOCTOU races. File descriptors are used instead of filenames where possible.

4. **Cleanup**: Temporary directories are cleaned up via `atexit` handler and `try/finally` blocks. On abnormal termination (SIGKILL), the standard `/tmp` cleanup mechanisms handle removal. The `--keep-temp` flag preserves temporary files for debugging.

5. **Concurrent run isolation**: When multiple pipeline instances run concurrently (e.g., array jobs on HPC), each instance uses a separate temporary directory with its PID and a random suffix in the name. No shared mutable state exists between concurrent runs except the read-only database files.

### 8.6 Access Control for Shared MMseqs2 Databases on Multi-Tenant HPC

On shared HPC systems, multiple users may access the same database installation.

**Recommendations:**

1. **Read-only database installation**: After initial setup, database directories should be set to read-only (`chmod -R a-w`) for all users. The `setup-databases` command outputs a post-install reminder with the exact chmod command.

2. **Separate index directories**: If users need different MMseqs2 sensitivity settings (which produce different indices), each user should maintain their own index directory via `--index-dir`. The pipeline supports separation of the read-only database directory from the user-writable index directory.

3. **No shared writable state**: The pipeline never writes to the database directory during normal operation. All temporary and output files go to user-specified locations.

4. **File permission validation**: At startup, the pipeline checks that database files are readable and warns if they are world-writable (potential tampering risk on shared systems).

5. **Group-based access**: For lab groups sharing databases, recommend using Unix group permissions rather than world-readable files. The setup command accepts `--group` to set appropriate group ownership.

### 8.7 FoldComp Header Normalization Security

ESM databases use non-standard FASTA headers ("ESMFOLD V0 PREDICTION FOR ...") that require `sed`-based normalization during database extraction. This is a potential injection vector if database contents are adversarial.

**Safeguards:**
- The sed command operates only on the extracted FASTA file within the temporary directory, not on user input.
- The sed pattern is hardcoded (not constructed from user input or database content) — it strips a fixed prefix string.
- The suffix-sniffing function (determining whether entry IDs need `.pdb` appended) probes a fixed number of known test entries rather than trusting database metadata.

---

## 9. Testing and Validation

### 9.1 Unit Tests

- **Input validation**: Test each validation rule with crafted FASTA files: selenocysteine sequences, shell injection attempts in headers (`; rm -rf /`), path traversal in IDs (`../../etc/passwd`), non-ASCII characters, empty sequences, sequences exceeding length limits.
- **Contact map alignment**: Test with synthetic alignment strings (known M/I/D patterns) against known contact maps. Verify that generated contacts (gc=2) produce expected patterns for gap-heavy alignments.
- **Checksum verification**: Test with correct checksums, incorrect checksums, missing checksum files, and truncated downloads.
- **Model manifest validation**: Test with mismatched SHA-256, missing GO term files, wrong output dimensions, and manifest version skew.
- **Temporary file security**: Test path traversal prevention with adversarial filenames, concurrent access patterns, and cleanup on abnormal exit.

### 9.2 Integration Tests

- **Known reference genomes**: Run on 14,895 proteins from 10 well-characterized bacteria (established benchmark). Compare GO term predictions against UniProt annotations. Expect >80% agreement for high-confidence GCN predictions.
- **UHGP subset**: Run on 10K proteins from UHGP as a scale test. Verify throughput targets and memory usage.
- **CNN fallback quality**: Separately evaluate CNN-only predictions against ground truth to quantify the accuracy gap vs. GCN.
- **Database version migration**: Test upgrading FoldComp databases and verifying staleness detection catches index/database mismatches.

### 9.3 Security Tests

- **Fuzz testing**: Generate random FASTA files with random bytes and verify the pipeline either rejects them gracefully or processes them without crashes, hangs, or unexpected file writes.
- **Concurrent execution**: Run 10 simultaneous pipeline instances on the same database and verify no interference, no corrupt output, and no shared-state race conditions.
- **Tampered database detection**: Modify a FoldComp database file (flip random bytes) and verify checksum validation catches it.

### 9.4 Performance Benchmarks

- **Wall-clock time** for 200K UHGP proteins on reference hardware (laptop CPU, workstation GPU).
- **Peak memory usage** per component (MMseqs2 search, contact map alignment, ONNX inference).
- **Disk I/O** profiling for FoldComp random-access patterns.
- **Scaling curve**: 1K, 10K, 50K, 100K, 200K proteins to verify linear scaling and identify bottlenecks.

---

## 10. Resource Requirements

### 10.1 Minimal Configuration (Biologist's Laptop)

- **CPU**: 4+ cores (Intel i5/M1 equivalent)
- **RAM**: 16 GB (peak usage ~8GB during MMseqs2 search)
- **Disk**: 50 GB free (40GB databases + 10GB working space)
- **GPU**: Not required (ONNX CPU provider)
- **OS**: macOS 12+, Ubuntu 20.04+, Windows via WSL2
- **Expected throughput**: 4K–8K proteins/hour (~24–48 hours for 200K)

### 10.2 Full Configuration (HPC/Workstation)

- **CPU**: 16+ cores
- **RAM**: 32+ GB
- **Disk**: 100 GB free (databases + large intermediate files)
- **GPU**: NVIDIA with 4+ GB VRAM and CUDA 11+ (RTX 3060 or better)
- **Expected throughput**: 25K–50K proteins/hour (~4–8 hours for 200K)

### 10.3 Memory Safety for Large Proteins

Contact maps are N x N matrices. For N=2000, that is 4M entries (16MB at float32). For N=10000, that is 100M entries (400MB). The pipeline enforces:
- Sequences >10000 residues: rejected at validation with error.
- Sequences >2000 residues: processed in isolation (not batched) with explicit memory monitoring.
- Batch size auto-reduction when available memory drops below 2GB.

---

## 11. Implementation Sequencing

### Phase 1: Foundation (Weeks 1–3)
1. Input validation module with all sanitization rules (Section 8.1)
2. ONNX model conversion and manifest system (Section 8.4)
3. Basic CLI skeleton with Click
4. Unit test suite for validation and model loading

### Phase 2: Core Pipeline (Weeks 4–7)
5. MMseqs2 integration with shrinking query optimization
6. FoldComp integration with integrity verification (Section 8.2)
7. Contact map alignment (Cython) with PyOpal/VTML80
8. Database setup command with checksum verification
9. Integration tests on reference genomes

### Phase 3: Inference and Output (Weeks 8–10)
10. ONNX inference engine with GPU auto-detection
11. Batching with length-sorting and memory management
12. Output formatting (TSV, JSON, GFF3) with provenance headers
13. Grad-CAM saliency computation

### Phase 4: Polish and Security Hardening (Weeks 11–13)
14. Temporary file security hardening (Section 8.5)
15. HPC multi-tenant recommendations and file permission checks
16. Fuzz testing and concurrent execution testing
17. Performance benchmarking on UHGP 200K
18. Documentation and workflow integration templates
19. PyPI packaging and release

### Dependencies
- Phase 2 depends on Phase 1 (validation must be in place before processing untrusted data)
- Phase 3 depends on Phase 2 (inference requires contact maps)
- Phase 4 depends on Phase 3 (security hardening requires complete pipeline)
- Within phases, items are listed in recommended order but many can be parallelized

---

## 12. Summary of Security Decisions

| Threat | Mitigation | Section |
|--------|-----------|---------|
| Malformed FASTA injection | Character-level validation, header sanitization, length bounds | 8.1 |
| Selenocysteine (U) propagation | Remove from query set, log warning | 8.1 |
| Non-standard amino acids in PDB | 193-entry substitution table from OpenMM pdbfixer | 8.1 |
| Corrupted database downloads | SHA-256 checksum verification, sample decompression validation | 8.2 |
| Broken FoldComp entries (segfaults) | JSON error-ID list (not pickle), pre-filter before processing | 8.2 |
| Pickle deserialization attacks | Use JSON for all serialized data structures | 8.2 |
| MMseqs2 index staleness | Source FASTA hash recorded and verified before search | 8.3 |
| Model/annotation version skew | SHA-256 manifest for models + GO term files, dimension checks | 8.4 |
| Temporary file path traversal | Sanitized filenames, realpath verification, isolated temp dirs | 8.5 |
| Race conditions (concurrent runs) | O_CREAT\|O_EXCL atomic creation, PID-based temp dirs, no shared mutable state | 8.5 |
| Multi-tenant database tampering | Read-only databases, world-writable warnings, group-based access | 8.6 |
| sed injection via database headers | Hardcoded patterns, no user/database-content-derived sed expressions | 8.7 |
| GO-term annotation inconsistency | SHA-256 cross-check between model manifest and annotation files | 8.4 |
