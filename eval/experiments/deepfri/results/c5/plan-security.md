# Plan

## DeepFRI Metagenomics-Scale Scalability Plan — Security Perspective

> **Analytical focus**: This plan examines the full scalability design through a security, integrity, and accountability lens. Every architectural decision is evaluated for confidentiality, data integrity, authentication, and audit-trail gaps. Recommendations span the threat surface from model loading to HPC filesystem access to clinical data provenance.

---

## 0. Codebase Security Audit: Findings from the Existing DeepFRI Implementation

Before proposing the scalability architecture, the existing codebase has several security liabilities that must be addressed:

### 0.1 Critical: Arbitrary Code Execution via Model Loading

**File**: `deepfrier/Predictor.py`, line 59

```python
self.model = tf.keras.models.load_model(self.model_prefix + '.hdf5',
                                        custom_objects={...})
```

TensorFlow/Keras `.hdf5` model files are not safe against adversarial content. A tampered `.hdf5` file can embed arbitrary Python `Lambda` layers or custom objects that execute code on load. On a shared HPC system, if the model directory is writable by other users, this is a remote code execution vector. The model path is constructed by direct string concatenation with no validation.

**Remediation**: Verify SHA-256 checksums of model files before loading; restrict model directory permissions to read-only after download; use content-addressable storage.

### 0.2 High: Temporary File Written to Current Working Directory

**File**: `deepfrier/Predictor.py`, lines 84–89

```python
rnd_fn = "".join([secrets.token_hex(10), '.pdb'])
with gzip.open(filename, 'rb') as f, open(rnd_fn, 'w') as out:
    out.write(f.read().decode())
D, seq = load_predicted_PDB(rnd_fn)
os.remove(rnd_fn)
```

Despite using `secrets.token_hex(10)` for randomness, the temporary file is written to the process's current working directory — not to `/tmp` or a user-controlled temp directory. On shared filesystems (e.g., NFS-mounted HPC home directories), this exposes intermediate decompressed PDB content to other users with read access to the CWD. If `os.remove` fails (exception before cleanup), sensitive structure data persists.

**Remediation**: Use `tempfile.NamedTemporaryFile(dir=tempfile.gettempdir(), suffix='.pdb', delete=False)` and wrap the entire block in `try/finally`.

### 0.3 Medium: No Input Validation on FASTA or PDB Inputs

`load_FASTA` and `load_predicted_PDB` perform no validation on:
- Sequence content (can contain arbitrary characters that crash `seq2onehot`)
- File size (no size limits; a crafted multi-gigabyte PDB file causes OOM)
- PDB parser exceptions are not caught, crashing the entire prediction batch

**Remediation**: Schema-validate FASTA records; limit sequence length (e.g., max 5000 aa); sanitize character sets; catch and log PDB parse errors per-protein without halting the batch.

### 0.4 Medium: Path Traversal in Catalogue Loading

**File**: `deepfrier/utils.py`, line 238

```python
def load_catalogue(fn='/mnt/home/dberenberg/ceph/SWISSMODEL_CONTACTMAPS/catalogue.csv'):
    ...
    for line in fRead:
        pdb_chain = line[0].strip()
        path = line[1].strip()
        chain2path[pdb_chain] = path
```

The catalogue CSV maps protein IDs to arbitrary file paths on disk. A malicious or accidentally misconfigured catalogue file can direct the predictor to read any file the process has access to (e.g., `/etc/passwd`, private key files). This is a path traversal vulnerability if catalogue files are accepted from untrusted sources.

**Remediation**: Validate that all paths in the catalogue resolve to within an allowed base directory using `os.path.realpath` and prefix checking.

### 0.5 Low: JSON Model Metadata Loaded Without Schema Validation

**File**: `deepfrier/Predictor.py`, lines 65–70

```python
with open(self.model_prefix + "_model_params.json") as json_file:
    metadata = json.load(json_file)
self.gonames = np.asarray(metadata['gonames'])
self.goterms = np.asarray(metadata['goterms'])
```

No schema validation before accessing keys. A tampered JSON file missing `gonames`/`goterms` causes an uncaught `KeyError` with no user-friendly error. More importantly, the threshold `self.thresh = 0.1*np.ones(len(self.goterms))` can be silently manipulated by injecting a different-length `goterms` list.

**Remediation**: Validate JSON structure with `jsonschema`; assert `len(gonames) == len(goterms)`; compare against a trusted reference manifest.

---

## 1. Architecture Overview: Security-Aware Metagenomics Pipeline

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                        DEEPFRI-SCALE PIPELINE                               │
│                                                                             │
│  [Input FASTA]──▶[Input Validator]──▶[Structure Router]                    │
│                                              │                              │
│                        ┌─────────────────────┴──────────────────────┐       │
│                        ▼                                            ▼       │
│               [Structure Track]                          [Sequence Track]   │
│          (ESMFold/PDB homology)                        (CNN/ESM-only mode)  │
│                        │                                            │       │
│                        └────────────────┬───────────────────────────┘       │
│                                         ▼                                   │
│                              [Batch Inference Engine]                       │
│                         (TF batched + ONNX + optional GPU)                  │
│                                         │                                   │
│                              [Prediction Store]                             │
│                          (signed, checksummed outputs)                      │
│                                         │                                   │
│                    ┌────────────────────┼────────────────────┐              │
│                    ▼                    ▼                     ▼              │
│           [GradCAM Saliency]   [Audit Log DB]        [CSV/TSV Export]       │
│                                                      (EggNOG-compatible)    │
└─────────────────────────────────────────────────────────────────────────────┘
```

### 1.1 Security Perimeter Boundaries

The pipeline has three distinct trust zones:

| Zone | Components | Trust Level |
|------|-----------|-------------|
| **User zone** | CLI, FASTA input, output directories | Untrusted; all inputs sanitized |
| **Model zone** | `.hdf5` models, JSON params, ONNX exports | Trusted-after-verification; checksummed |
| **Execution zone** | TensorFlow/ONNX runtime, temp files | Isolated; minimal privileges |

---

## 2. Structure Handling at Metagenomics Scale

### 2.1 The Core Problem

The GCN requires an (N×N) contact map as input. For 200K UHGP proteins:
- ~30–40% may have experimentally determined structures in PDB or AlphaFold DB
- ~40–50% have high-confidence AlphaFold predictions (pLDDT > 70)
- ~10–30% are truly novel microbial sequences with no structural data

Computing structures de novo via ESMFold or ColabFold for all proteins is computationally feasible at scale (2–5 seconds/protein on GPU) but requires a managed pipeline with integrity controls.

### 2.2 Three-Tier Structure Resolution Strategy

**Tier 1: Precomputed Structure Lookup (fast, safe)**

Before any de novo prediction, query established databases in priority order:
1. **AlphaFold DB** (EMBL-EBI): 214M+ structures. Query by UniRef90 cluster representative via REST API.
2. **ESMAtlas** (Meta): 617M metagenome-derived structures including UHGP-specific sequences, accessed via programmatic download or local mirror.
3. **SWISS-MODEL Repository**: Template-based homology models.

Security controls for external database queries:
- Rate-limit API requests; use exponential backoff; authenticate with institutional API keys stored in environment variables (never hardcoded)
- Verify TLS certificates; do not disable SSL verification
- Cache responses locally with SHA-256 checksums; do not re-download if checksum matches
- Log all external queries for audit purposes

**Tier 2: Sequence-Based Contact Map Prediction (moderate cost)**

For proteins with no precomputed structures, use MSA-free structure predictors:
- **ESMFold** (Meta, 2022): Single-sequence structure prediction, ~2s per protein on A100 GPU. Requires ~15 GB VRAM. Available as a local model (`esm` Python package).
- **OmegaFold**: Alternative for extreme scale.

This step runs only on the ~10–30% of proteins not covered by Tier 1. For 200K proteins, this is ~20K–60K predictions (feasible in 12–24 hours on a 4×GPU workstation, or ~2–4 hours on an HPC node with 8 GPUs).

Security considerations:
- ESMFold model weights must be checksummed before loading (SHA-256 manifest)
- Structure output must be validated (check that ATOM records are non-empty, residue count matches sequence length) before use as GCN input
- Temporary ESMFold intermediate files must be written to process-owned temp directories

**Tier 3: Sequence-Only Fallback (CNN mode)**

For any protein that fails Tiers 1 and 2, use DeepFRI's CNN model (no contact map required). The existing `DeepCNN` class operates on sequence alone. While accuracy is lower (~5–10% reduction in macro-AUPR vs. GCN), it provides:
- Complete coverage of the 200K catalog
- A clearly labeled confidence tier in the output (column `structure_source: NONE / ALPHAFOLD / ESMFOLD / PDB`)
- Biologically interpretable degradation — researchers know to distrust CNN-only predictions more

**Routing Decision Logic**

```
For each protein:
  1. Compute sequence hash (SHA-256 of canonical sequence)
  2. Query local structure cache (SQLite DB keyed on sequence hash)
  3. If cache miss → query AlphaFold DB REST API
  4. If no AlphaFold entry → query ESMAtlas
  5. If pLDDT < 50 on retrieved structure → flag as low-confidence structure; may demote to CNN mode
  6. If still no structure → run ESMFold locally (queue-managed)
  7. If ESMFold fails or pLDDT < 40 → CNN fallback mode
```

### 2.3 Storage Strategy for Structural Data

Storing full PDB files for 200K proteins is wasteful. The only data needed by DeepFRI is the contact map (Cα distance matrix). Store as `.npz` with the `C_alpha` key per the existing schema.

Storage estimates:
- A 500-residue protein: Cα distance matrix = 500×500 float32 = 1 MB uncompressed; ~100–200 KB as `.npz` (compressed)
- 200K proteins × 150 KB average = **~30 GB** total for contact maps
- This is manageable on any workstation with a 2 TB drive; on HPC, trivially small

File naming: use content-addressed storage (`{SHA256_of_sequence[:16]}.npz`) to avoid collisions and enable deduplication.

**Integrity of stored contact maps**: Each `.npz` file is accompanied by a `.sha256` sidecar. Before loading any contact map, verify its hash against the sidecar. This prevents silent corruption and detects tampering on shared filesystems.

---

## 3. Inference Optimization for 200K Proteins

### 3.1 Current Performance Bottlenecks (from code analysis)

Examining `Predictor.predict_from_catalogue()`:
- **One-by-one inference loop**: Each protein is predicted individually (`self.model([A, S], training=False)`) with no batching. TensorFlow overhead per call is ~10–50ms. For 200K proteins, this alone adds 30+ minutes of overhead.
- **In-memory accumulation**: `self.data[chain] = [[A, S], seqres]` stores all intermediate data in RAM. For 200K proteins, this causes OOM on laptop hardware.
- **No progress checkpointing**: If the process dies at protein 190,000, all results are lost.

### 3.2 Batched Inference Architecture

The variable-length nature of protein sequences (different N for each protein) prevents naive fixed-size batching. However, two strategies work well:

**Strategy A: Length-sorted batch padding**

Group proteins by sequence length into bins (e.g., 0–200, 200–400, 400–800, 800+ residues). Within each bin, pad to the max length in that bin and run true batch inference. This minimizes padding waste.

Expected speedup: 3–8× over sequential inference on GPU; 2–4× on CPU.

**Strategy B: ONNX Export for CPU Efficiency**

Export the trained TensorFlow model to ONNX format using `tf2onnx`. Run inference with ONNX Runtime, which:
- Compiles a CPU-optimized execution plan
- Supports dynamic shapes natively
- Enables parallelism across CPU cores without TensorFlow's overhead
- Is more auditable (ONNX is a standard format; graph inspection is straightforward)

Security note: ONNX models should also be checksummed. ONNX Runtime does not execute arbitrary Python but can be confused by malformed models — validate ONNX graph schema on load.

**Expected throughput targets**:

| Hardware | Mode | Proteins/hour | Time for 200K |
|----------|------|---------------|---------------|
| Laptop (4-core, no GPU) | CNN only (sequence) | ~8,000 | ~25 hours |
| Laptop (4-core, no GPU) | GCN + ONNX Runtime | ~3,000 | ~67 hours |
| Workstation (8-core + GPU) | GCN + TF batched | ~60,000 | ~3.3 hours |
| HPC node (32-core + 4× GPU) | GCN + TF batched | ~200,000 | ~1 hour |

These estimates assume average protein length ~350 residues and batch size 32 for GCN.

### 3.3 Checkpointing and Fault Tolerance

At metagenomics scale, the job will be interrupted. Implement checkpoint-resume:

- **Prediction state file**: A SQLite database (not a JSON dict in memory) records `(protein_id, status, go_terms_json, confidence_tier, timestamp)`.
- On startup, the pipeline queries the database for already-completed proteins and skips them.
- Output is written immediately per-protein to the database (flush after each prediction), not accumulated in memory.
- The final CSV/TSV export is generated from the database, not from in-memory state.

Security benefit: The database serves as a tamper-evident audit log. Use SQLite WAL mode; optionally enable SQLite encryption for clinical sample data.

### 3.4 Parallelism Strategy by Hardware Tier

**Laptop (minimal)**:
- Single process, ONNX Runtime for CPU parallelism
- Process proteins sequentially with checkpoint-resume
- CNN mode only to avoid structure dependency
- RAM cap: process proteins in chunks of 1,000; release memory between chunks

**Workstation/HPC (full)**:
- Worker pool: `N_GPU` inference workers (one per GPU), each handling a shard of proteins
- Preprocessing workers (CPU-only) for contact map loading/validation, feeding a shared queue
- Structure resolution workers (CPU) querying AlphaFold/ESMAtlas in parallel
- Master process coordinates work assignment and writes to SQLite checkpoint DB

On HPC, integrate with SLURM job arrays: each array task handles a shard of ~10K proteins, writes to a shard-specific SQLite DB, then merge step combines all results.

---

## 4. CLI and Packaging Design

### 4.1 Installation

Package under the name `deepfri-scale` (distinct from the original `DeepFRI` to avoid version conflicts):

```
pip install deepfri-scale
# or
conda install -c bioconda deepfri-scale
```

**Dependency isolation**: The original `setup.py` pins `tensorflow-gpu==2.3.1` (released 2020). This is an **abandoned release** with known CVEs (e.g., TF 2.3.1 is vulnerable to multiple DoS and OOM issues via crafted inputs — CVE-2021-37635, CVE-2021-37636, and others). The upgraded package must:
- Pin TensorFlow >= 2.12 (or migrate to PyTorch for better ecosystem compatibility)
- Run `pip audit` and `safety check` as part of the CI pipeline
- Publish a Software Bill of Materials (SBOM) in CycloneDX format with each release

### 4.2 Model Download and Verification

Model weights are large (several hundred MB per ontology model). Do not embed in the PyPI package. Instead, provide a download command:

```bash
deepfri-scale download-models --output-dir ~/.deepfri/models
```

Implementation of secure model download:
1. Fetch a signed manifest (`models-manifest.json`) from a canonical HTTPS URL (hosted on institutional CDN, not a personal GitHub release)
2. Manifest is signed with a developer GPG key; verify signature before trusting manifest content
3. Download each model file; verify SHA-256 against manifest before placing in model directory
4. Model directory is created with permissions `700` (owner-only access); model files are `400` (read-only)
5. Subsequent runs verify model checksums at startup before loading

This prevents a class of attacks where an attacker replaces model files in a shared environment (e.g., shared HPC home directories, shared container images with writable model volumes).

### 4.3 CLI Design

```
deepfri-scale annotate \
    --input proteins.fasta \
    --output results/ \
    --ontology mf bp cc ec \
    --structure-db ~/.deepfri/structure_cache/ \
    --threads 8 \
    --gpu auto \
    --checkpoint results/progress.db \
    --confidence-threshold 0.1 \
    --saliency \
    --format eggnog-compatible
```

**Biologist-friendly features**:
- `--gpu auto`: detects GPU availability; falls back to CPU automatically with a clear log message
- `--format eggnog-compatible`: outputs tab-separated format matching EggNOG-mapper's output columns (`query`, `evalue`, `score`, `go_terms`, `description`) for drop-in replacement in existing pipelines
- `--dry-run`: validates inputs, reports estimated runtime, exits without computation
- `--resume`: loads checkpoint database and continues from last completed protein
- Progress bar (via `tqdm`) showing proteins/second, ETA, memory usage

**Security features**:
- All file arguments are validated with `os.path.realpath` and checked against allowed base directories before use
- Input FASTA size limit: configurable, default 5 GB
- Maximum sequence length: configurable, default 5000 aa
- Output directory is created with restrictive permissions; no world-writable directories

### 4.4 Configuration File

User configuration stored at `~/.deepfri/config.yaml`:

```yaml
model_dir: ~/.deepfri/models/
structure_cache: ~/.deepfri/structure_cache/
alphafold_api_key: ""  # Optional institutional key
max_sequence_length: 5000
confidence_threshold: 0.1
log_level: INFO
audit_log: ~/.deepfri/audit.log
```

Security note: If `alphafold_api_key` is present in a world-readable config file, it is leaked to any user on the system. Document that users should set `chmod 600 ~/.deepfri/config.yaml`. Better: read API keys from environment variables (`DEEPFRI_ALPHAFOLD_API_KEY`) rather than config files, following the 12-factor app principle.

---

## 5. Interpretability: Biologically Meaningful Predictions

### 5.1 GradCAM Saliency Maps (Existing Mechanism, Enhanced)

DeepFRI already implements GradCAM (`Predictor.compute_GradCAM()`). The existing implementation produces per-residue importance scores for each predicted GO term. The scalability plan enhances this as follows:

**Computational efficiency**: GradCAM requires a second forward-backward pass through the model. For 200K proteins, computing saliency for all predicted GO terms for all proteins would double computation time. Instead:
- Compute GradCAM only for the **top-3 GO terms per ontology** per protein (highest confidence scores)
- Optionally: compute GradCAM only on user request (`--saliency` flag) for selected proteins

**Biological annotation of saliency**: Map high-saliency residues back to biological features:
- Annotate against known functional site databases (e.g., **UniProt active sites**, **ProSite patterns**, **CSA** catalytic site annotations) via HMMER/BLAST lookup
- If a GradCAM-highlighted residue falls within a conserved motif (e.g., a catalytic triad residue), report this explicitly in the output
- Example output column: `saliency_annotation: "residues 145,147,200 (top-3 saliency) overlap with predicted catalytic site (confidence: 0.82)"`

**3D structure visualization**: If a structure exists (Tier 1 or 2), generate a PyMOL selection string that colors high-saliency residues. Include this as a text file: `results/{protein_id}_saliency.pml`. Biologists can open this in PyMOL with one click.

### 5.2 Confidence Tiering as Interpretability Tool

Every prediction carries explicit metadata about the evidence basis:

```
protein_id | go_term | score | structure_source | structure_confidence | model_mode | saliency_top_residues
UHGP_00001 | GO:0003723 | 0.87 | ALPHAFOLD | 0.91 (pLDDT mean) | GCN | 23,45,47,198
UHGP_00002 | GO:0008152 | 0.61 | NONE | NA | CNN | NA
```

Biologists can immediately distinguish:
- High-confidence predictions (GCN mode + high-pLDDT structure + high score)
- Medium-confidence (GCN mode + ESMFold structure)
- Low-confidence (CNN mode, sequence only)

### 5.3 Consistency Checks for Biological Plausibility

Before reporting predictions, run automated consistency checks:
- **Taxonomic plausibility**: Check that predicted GO terms are consistent with known GO annotations for proteins from related taxa in UniProt. Flag outliers.
- **GO DAG consistency**: Propagate predicted GO terms up the GO DAG. If GO:0003723 (RNA binding) is predicted at score 0.87 but GO:0005488 (binding) is predicted at score 0.15, flag the inconsistency.
- **Sequence similarity cross-check**: For each prediction, report the nearest neighbor in the training set (by sequence identity). If a protein is >80% identical to a training protein with known annotation, report this as supporting evidence.

### 5.4 ESM-2 Embeddings as Supplementary Evidence

For the sequence-only (CNN) mode, ESM-2 protein language model embeddings (Meta, 2022) can be used instead of simple one-hot encoding. ESM-2 embeddings (480–1280 dim) capture evolutionary and structural information without requiring 3D coordinates, improving CNN accuracy by ~8–12% (per published benchmarks).

This requires fine-tuning the CNN head on top of frozen ESM-2 embeddings — a separate model training step, but well within reach with the UHGP dataset or with published pre-training.

---

## 6. Security Deep Dive: Threat Model for the Full Pipeline

### 6.1 Threat Actors and Attack Surfaces

| Threat Actor | Attack Surface | Impact |
|---|---|---|
| Malicious collaborator on shared HPC | Replace model files in shared model dir | Silent mispredictions, RCE via HDF5 |
| Compromised PyPI package | Dependency with backdoor | Full system compromise |
| Malformed FASTA input | Parser crash, OOM, path traversal via sequence IDs | DoS, data corruption |
| Network adversary | MITM on model download HTTP | Model replacement |
| Compromised AlphaFold API | Return malformed structure data | Downstream OOM or misprediction |
| Insider threat at institution | Access clinical metagenomics data | GDPR/HIPAA violation |

### 6.2 Confidentiality: Clinical Metagenomics Data

For clinical samples (microbiome from patients), the input FASTA file may contain sensitive information:
- Patient-linked sequence data is **personal data** under GDPR (Recital 34) and protected under HIPAA if tied to health information
- The pipeline must not transmit sequence data to external APIs without explicit consent and DPA (Data Processing Agreement) with the API provider
- AlphaFold DB and ESMAtlas queries that send sequences to external servers must be gated by a `--no-external-apis` flag for clinical use

**Local-only mode**: Provide a `--local-only` CLI flag that disables all external API queries. In this mode, structure resolution uses only locally cached data and on-premise ESMFold. Document this mode prominently for clinical users.

**At-rest encryption**: For HPC scratch directories shared across users, intermediate files (contact maps, prediction JSONs) should be encrypted at rest if containing clinical data. Recommend VeraCrypt container or institutional encrypted filesystem (e.g., EFS on AWS, Azure Disk Encryption).

**Output redaction**: The saliency JSON files contain protein sequences verbatim (`self.pdb2cam[chain]['sequence']`). For clinical use, strip sequences from saliency output or encrypt the output files. Add a `--redact-sequences` CLI flag.

### 6.3 Integrity: Prediction Auditability

In regulatory contexts (clinical microbiome research, drug target identification), predictions must be reproducible and auditable:

**Prediction provenance record**: Each output file includes a machine-readable header:
```json
{
  "deepfri_scale_version": "1.2.0",
  "model_checksums": {
    "mf_gcn": "sha256:abc123...",
    "bp_gcn": "sha256:def456..."
  },
  "run_date": "2026-03-18T18:10:22Z",
  "input_fasta_sha256": "sha256:xyz789...",
  "structure_db_version": "alphafold_v4_2024-01",
  "tensorflow_version": "2.15.0",
  "hardware": "NVIDIA A100, CUDA 12.2"
}
```

**Immutable audit log**: All prediction runs are logged to a structured audit log (`~/.deepfri/audit.log`) with:
- Start/end timestamps
- Input file hashes
- Number of proteins processed
- Number of failures per tier
- Output file paths and hashes
- Any security warnings triggered (checksum mismatch, input validation failures)

This log should be append-only (implement via file append mode + inode lock; on Linux, set the append-only flag with `chattr +a`).

### 6.4 Authentication: Multi-User and HPC Environments

On HPC systems, multiple users may share the same DeepFRI model installation:

**Shared model directory**: Install models in a directory owned by a dedicated service account (`deepfri-models` user) with permissions `755` on the directory and `444` on model files. Individual users cannot modify models but can read them.

**Per-user config isolation**: User-specific configuration (API keys, thresholds) stored in `~/.deepfri/` with permissions `700`. Never read global config from world-writable directories.

**API key management**: If institutional API keys are needed (AlphaFold Pro, ESMFold API), store them in:
- Environment variables set in HPC job submission scripts (not in shared `.bashrc`)
- Institutional secrets management systems (HashiCorp Vault, AWS Secrets Manager)
- Never in version control or shared config files

### 6.5 Supply Chain Security

**Dependency audit**:
- Pin all direct dependencies with exact versions in `pyproject.toml` and generate a `requirements.lock` with `pip-compile`
- Run `pip audit` and `safety check` in CI on every commit
- Enable GitHub Dependabot alerts on the repository
- The original `setup.py` uses `tensorflow-gpu==2.3.1` (2020, EOL) — this must be updated; TF 2.3.1 has 14+ known CVEs

**Container image security** (for Docker/Singularity deployment on HPC):
- Base image: use official `python:3.11-slim` or `nvidia/cuda:12.2-runtime-ubuntu22.04`; never use `latest` tag
- Rebuild container images monthly to incorporate base OS security patches
- Scan images with `trivy` or `grype` before publishing to container registry
- Sign container images with `cosign` (Sigstore); verify signature on pull

**SBOM**: Generate a Software Bill of Materials (CycloneDX JSON format) for each release using `cyclonedx-bom`. This enables downstream users to assess their exposure when new CVEs are published.

---

## 7. Workflow Integration

### 7.1 EggNOG-mapper Compatibility

EggNOG-mapper produces output columns: `query`, `seed_ortholog`, `evalue`, `score`, `eggNOG_OGs`, `max_annot_lvl`, `COG_category`, `Description`, `Preferred_name`, `GOs`, `EC`, `KEGG_ko`, `CAZy`, `BiGG_Reaction`, `PFAMs`.

DeepFRI-scale should produce a compatible output where `GOs` contains the predicted GO terms (pipe-separated) and `EC` contains EC numbers. This enables direct substitution of DeepFRI-scale's output file into any pipeline that already processes EggNOG-mapper output.

```bash
# Existing pipeline:
eggnog-mapper -i proteins.fasta -o annotations/

# DeepFRI-scale as drop-in replacement (produces same output format):
deepfri-scale annotate -i proteins.fasta -o annotations/ --format eggnog-compatible
```

### 7.2 Nextflow and Snakemake Integration

Provide official workflow modules:

**Nextflow module** (`modules/deepfri_scale/main.nf`):
```
process DEEPFRI_ANNOTATE {
    container 'ghcr.io/org/deepfri-scale:1.2.0@sha256:...'  // pinned digest
    ...
}
```

**Snakemake wrapper** (`wrappers/deepfri_scale/wrapper.py`): Follow the official Snakemake wrapper convention.

Security note: Nextflow/Snakemake modules must pin container image digests (not tags) to prevent silent image replacement attacks. Use `@sha256:...` digests.

### 7.3 Checksum-Protected Output Files

All output files are accompanied by a `.sha256` sidecar:
```
results/
  predictions_mf.tsv
  predictions_mf.tsv.sha256
  predictions_bp.tsv
  predictions_bp.tsv.sha256
  saliency_maps.json
  saliency_maps.json.sha256
  run_manifest.json  # provenance record
```

Users can verify output integrity with:
```bash
sha256sum -c predictions_mf.tsv.sha256
```

This is essential when outputs are transferred over network (HPC → local machine) or stored long-term in archives.

---

## 8. Modularity: Future Extension to PPI Features

### 8.1 Architecture for PPI Extension

The current GCN takes a single protein contact map as input. Extending to protein-protein interaction (PPI) features requires:

**New input modality**: A (N_A + N_B) × (N_A + N_B) contact map representing the two-protein complex, with the inter-protein contact region as the key signal. ESMFold can predict complex structures (via ESMFold-complex mode or AF2-Multimer).

**Modular graph layer extension**: The `MultiGraphConv` layer in `layers.py` can be extended to operate on heterogeneous graphs where node types distinguish intra-protein (within chain A or B) and inter-protein (cross-chain) contacts. This extension is transparent to the prediction head.

**Security consideration for PPI features**: PPI prediction necessarily requires two sequences as input. If one sequence is proprietary (e.g., a drug target under NDA), the pipeline must ensure the two sequences are not co-logged or co-transmitted. Implement per-sequence audit records that do not expose both sequences in the same log entry unless explicitly authorized.

### 8.2 Versioning and Backward Compatibility

All model files include a schema version (`model_schema_version: 2.0`). The inference engine checks this version at load time and refuses to run incompatible models with a clear error message — preventing silent incorrect predictions when users mix models from different pipeline versions.

---

## 9. Testing and Validation

### 9.1 Security Testing

**Fuzzing for input validation**:
- Use `atheris` (Python fuzzing library) to fuzz the FASTA parser and PDB loader with malformed inputs
- Test sequence length extremes (0-length, 10,000 aa), unusual characters (Unicode in sequence IDs, null bytes in sequence), and deeply nested PDB files
- Specifically test that the `seq2onehot` function fails gracefully on unknown amino acid characters

**Dependency vulnerability scanning**:
- Weekly automated `pip audit` run as a GitHub Actions workflow
- Alert on any dependency with CVSS score ≥ 7.0

**Model integrity tests**:
- Unit test that verifies model checksum verification works (rejects tampered model files)
- Integration test that verifies the pipeline exits cleanly (not silently) when model checksum fails

**Path traversal tests**:
- Unit test that catalogue loading rejects paths outside the allowed base directory
- Test with `../../../etc/passwd` in the path column of a catalogue CSV

### 9.2 Biological Validation

**Benchmark on held-out UHGP subset**:
- Reserve 10K UHGP proteins with known annotations (via UniRef/UniProt cross-reference) as a test set
- Evaluate macro-AUPR per ontology, comparing GCN (Tier 1/2 structures) vs. CNN fallback
- Compare to EggNOG-mapper and HMMER/Pfam annotations on the same set

**Confidence tier calibration**:
- Use Platt scaling or isotonic regression to calibrate prediction scores within each confidence tier
- Calibrated scores enable meaningful confidence intervals (e.g., "GO:0003723 predicted with 87% confidence" is meaningful only if calibrated)

**Cross-tool concordance**:
- On the benchmark set, compute agreement between DeepFRI-scale, EggNOG-mapper, and DIAMOND+GO propagation
- High-disagreement cases (DeepFRI predicts a GO term but EggNOG disagrees at >80% sequence identity to an annotated protein) should trigger a flag in the output

### 9.3 Regression Testing and Reproducibility

- Maintain a golden output file (with SHA-256 checksum) for a set of 10 test proteins. Any code change that alters predictions triggers a regression alert.
- Regression tests run on every PR; a separate "numerical reproducibility" test suite verifies that results are bit-for-bit identical across runs with the same random seed on CPU (GPU determinism is not guaranteed but is tested for variance < 0.01%).

---

## 10. Resource Requirements

### 10.1 Minimal Configuration (Laptop, No GPU)

**Target workload**: 200K proteins in CNN-only mode (sequence fallback); or ~50K proteins in GCN mode with pre-downloaded contact maps.

| Resource | Requirement |
|---|---|
| CPU | 4-core, any modern x86-64 (Apple M-series supported via ONNX) |
| RAM | 8 GB minimum; 16 GB recommended |
| Storage | 50 GB (30 GB contact map cache + model files + outputs) |
| Runtime | CNN mode: ~25 hours for 200K; GCN mode (pre-downloaded contacts): ~67 hours |
| Python | 3.10–3.12 |
| TensorFlow | CPU-only package (no CUDA required) |
| Network | Required for first-time model and contact map download; optional thereafter |

**Performance target**: 8,000 proteins/hour (CNN mode) on a modern 4-core laptop.

### 10.2 Full Configuration (GPU Workstation or HPC)

**Target workload**: 200K proteins in GCN mode with on-the-fly structure retrieval.

| Resource | Requirement |
|---|---|
| CPU | 16+ cores for preprocessing workers |
| GPU | 1× NVIDIA A10/A40/A100 or equivalent (24+ GB VRAM for ESMFold + GCN batching) |
| RAM | 64 GB (for large protein batches and ESMFold intermediate states) |
| Storage | 100 GB (contact maps + ESMFold intermediate files) |
| Runtime | ~3–4 hours for 200K proteins (including structure retrieval) |
| CUDA | 11.8 or 12.x |
| Network | Required for AlphaFold/ESMAtlas queries (or local mirror) |

**Performance target**: 60,000 proteins/hour (GCN + GPU batched inference).

### 10.3 HPC Burst Configuration (SLURM Array Jobs)

For institutions with HPC access, the 200K job can be parallelized across nodes:

- Split FASTA into 20 shards of 10K proteins each
- Submit as `sbatch --array=0-19 deepfri_array.sh`
- Each task runs independently with its own checkpoint SQLite file
- A merge step combines results: `deepfri-scale merge-results results/shard_*.db -o results/final.tsv`
- Total wall time: ~15–20 minutes on a 20-node cluster with GPUs

SLURM script must:
- Not embed API keys or credentials in the script (use environment variables from user's secure `.env` file)
- Request only necessary resources (do not over-request GPU memory)
- Write outputs to scratch directories, not home directories (quota limits)

---

## 11. Key Security Recommendations Summary

| Priority | Issue | Remediation |
|---|---|---|
| **Critical** | HDF5 model loading can execute arbitrary code | Checksum verification before load; read-only model directories |
| **Critical** | TensorFlow 2.3.1 has 14+ CVEs | Upgrade to TF ≥ 2.12; run `pip audit` in CI |
| **High** | Temp PDB file written to CWD (not /tmp) | Use `tempfile` module with explicit `dir=tempfile.gettempdir()` |
| **High** | No model file integrity checks | Signed manifest + SHA-256 per model file |
| **High** | Catalogue file allows path traversal | Validate all paths against allowed base directory |
| **High** | Clinical sequence data sent to external APIs | `--local-only` mode; document GDPR implications |
| **Medium** | JSON metadata loaded without schema validation | `jsonschema` validation before use |
| **Medium** | No input size limits on FASTA/PDB | Configurable limits; graceful error on oversize |
| **Medium** | No audit log for prediction runs | Append-only structured audit log |
| **Medium** | No output integrity protection | SHA-256 sidecar files for all outputs |
| **Low** | API keys may appear in config files | Document `chmod 600`; prefer environment variables |
| **Low** | Container images use mutable tags | Pin all container images to SHA-256 digest |

---

## Self-Assessment

### Blind Spots

1. **Model accuracy and biological validation depth**: This plan focuses heavily on security architecture and is lighter on the biological validation methodology. The benchmark design (which GO terms, which UHGP proteins, comparison to phylogenetic methods) deserves a dedicated section written by a bioinformatics expert familiar with GO annotation quality issues (e.g., annotation propagation artifacts, GO term evidence code biases).

2. **ESMFold/AlphaFold fine-grained accuracy for novel microbial sequences**: The plan assumes ESMFold produces usable structures (pLDDT > 50) for a significant fraction of novel UHGP proteins. For highly divergent microbial sequences with no homologs, ESMFold accuracy may be systematically lower than for well-studied organisms. A performance expert should model the expected structure quality distribution for the UHGP catalog specifically and quantify the impact on GCN prediction accuracy.

3. **Operational complexity for biologist end-users**: The security architecture adds steps (checksum verification, signed manifests, local-only mode flags) that, while necessary, add friction for non-technical users. A UX/usability review should assess whether the "biologist-friendly" promise is still met, and where complexity can be hidden behind defaults vs. exposed as advanced options.

### Low Confidence Areas

1. **Throughput estimates**: The proteins/hour estimates are based on architectural reasoning and published benchmarks for similar tools. Actual throughput for the UHGP catalog (which skews toward shorter, fragmented metagenome-assembled gene sequences) may differ significantly. The estimates assume average sequence length ~350 residues; UHGP sequences trend shorter (~200–300 aa mean). This would increase throughput but may also increase the fraction of proteins in the CNN-only tier.

2. **Regulatory applicability of GDPR/HIPAA to UHGP data**: The plan flags clinical metagenomics data as potentially subject to GDPR/HIPAA. The UHGP catalog is publicly derived from healthy volunteer gut microbiome samples (not patients) with consent. However, novel samples processed through the pipeline (from clinical microbiome studies) would be subject to these regulations. The boundary is context-dependent and should be reviewed by an institutional data governance officer.

3. **ESMFold model licensing for HPC deployment**: ESMFold weights are released under CC BY-NC 4.0 (non-commercial). For institutional use at a university or research hospital that accepts industry funding, the NC restriction's applicability is ambiguous. This should be reviewed with technology transfer/legal counsel before large-scale deployment.

### Suggestions for Other Analytical Perspectives

1. **Performance perspective should examine**: Whether the three-tier structure resolution strategy (Tier 1/2/3) actually achieves the 60K proteins/hour target under realistic UHGP workload conditions; specifically, what fraction of UHGP proteins would hit the slow ESMFold path and whether that creates a bottleneck that defeats the SLA.

2. **Maintainability perspective should examine**: The long-term maintenance burden of supporting two model tracks (GCN + CNN), three structure tiers, and ONNX export. Specifically, whether the ONNX export remains valid across TensorFlow version upgrades (TF → ONNX conversion has historically been fragile for custom layers like `MultiGraphConv`, `SumPooling`, and `FuncPredictor`).

3. **Critical review perspective should examine**: Whether the confidence tiering system creates a false sense of security — specifically, whether users will correctly interpret a "Tier 1 GCN prediction" as more reliable when the underlying AlphaFold structure is itself a prediction (for a novel metagenome protein with no experimental structure). The cascade of uncertainties (predicted structure → predicted function) may not be adequately communicated to end-users.
