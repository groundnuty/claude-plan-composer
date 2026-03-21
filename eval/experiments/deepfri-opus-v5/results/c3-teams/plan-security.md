# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

---

## 1. Executive Summary

This plan describes the architecture and engineering needed to scale DeepFRI — a GCN-based protein function predictor — from single-protein analysis to annotating 200K+ proteins from the UHGP catalog. The core challenges are: (a) most metagenomic proteins lack experimentally determined 3D structures, (b) the current codebase performs unbatched, serial inference, (c) packaging and usability are inadequate for biologist end-users, and (d) predictions lack actionable interpretability. The plan addresses each through a layered architecture: a structure-aware routing pipeline, batched inference engine, CLI/packaging layer, interpretability module, and workflow integration adapters.

---

## 2. Architecture Overview

### 2.1 High-Level Pipeline

```
Input FASTA (200K proteins)
        │
        ▼
┌──────────────────────┐
│  1. Structure Router  │  Decides per-protein: use existing structure,
│                       │  approximate via homology, or fall back to CNN
└──────────┬───────────┘
           │
           ▼
┌──────────────────────┐
│  2. Contact Map       │  Generates contact maps from structures or
│     Generator         │  sequence-predicted contact maps
└──────────┬───────────┘
           │
           ▼
┌──────────────────────┐
│  3. Batched Inference │  Pads, batches, runs GCN/CNN models with
│     Engine            │  GPU/CPU auto-detection
└──────────┬───────────┘
           │
           ▼
┌──────────────────────┐
│  4. Interpretability  │  GradCAM saliency, GO-term enrichment context,
│     & Reporting       │  functional residue annotation
└──────────┬───────────┘
           │
           ▼
┌──────────────────────┐
│  5. Output Formatter  │  TSV/JSON/GFF3 output, integration with
│     & Integrator      │  annotation pipelines
└──────────────────────┘
```

### 2.2 Modularity Principles

- Each stage is a standalone Python module with a clear API boundary
- Stages communicate via typed dataclasses (not raw dicts/arrays)
- A plugin interface allows swapping structure sources, contact predictors, and output formatters
- Future extension point: a `FeatureAugmenter` stage between stages 2 and 3 for protein-protein interaction (PPI) features, represented as augmented adjacency matrices

---

## 3. Handling Proteins Without Known 3D Structures

### 3.1 The Problem (from codebase analysis)

The `Predictor._load_cmap()` method (Predictor.py:72-97) accepts only `.pdb`, `.pdb.gz`, or `.npz` files with pre-computed C-alpha distance matrices. At metagenomics scale, most query proteins will have no experimental structure and running AlphaFold2/ESMFold de novo for 200K proteins is computationally prohibitive.

### 3.2 Three-Tier Structure Resolution Strategy

**Tier 1 — Direct structure lookup (expected: ~10-15% of UHGP)**
- Query the AlphaFold Protein Structure Database (AFDB) and ESM Metagenomic Atlas via pre-built sequence-to-structure hash indexes
- For UHGP specifically, many proteins will have AFDB entries via UniProt cross-references
- Store retrieved structures as compressed `.npz` contact maps (not full PDB files) to minimize storage
- Storage estimate: ~0.5-2 KB per protein contact map (compressed sparse), vs. ~50-500 KB per PDB file

**Tier 2 — Homology-based contact map transfer (expected: ~40-60%)**
- Run MMseqs2 (fast, O(N log N)) to search query sequences against a pre-built database of proteins with known structures
- For hits above an identity threshold (e.g., ≥30% sequence identity, coverage ≥70%), transfer the contact map topology from the template:
  1. Perform pairwise sequence alignment (query → template)
  2. Project the template's C-alpha contact map onto the query via alignment coordinates
  3. Apply the 10.0 Å threshold (matching the codebase's `cmap_thresh=10.0` default in `_load_cmap`)
- This avoids de novo structure prediction entirely — it reuses existing structural knowledge
- The MMseqs2 database should include: PDB structures, AFDB models, ESM Atlas models (~770M structures total available)
- For multiple template hits, generate a consensus contact map weighted by sequence identity and template quality (pLDDT score)

**Tier 3 — Sequence-only CNN fallback (expected: ~30-50%)**
- DeepFRI already ships a sequence-only CNN model (`DeepCNN.py`) that takes only the one-hot encoded sequence
- The `predict.py` script already routes to `params['cnn']` when only sequence is provided
- For proteins with no structure hit, use the CNN model transparently
- Report a `structure_source` field in output: `"experimental"`, `"afdb"`, `"homology_transfer"`, or `"sequence_only"` so users know prediction provenance

### 3.3 Pre-built Structure Database

- **Build once, use repeatedly**: create a local database of contact maps from AFDB + PDB + ESM Atlas, indexed by sequence hash (SHA256 of uppercase sequence)
- Format: directory of `.npz` files organized by 2-character prefix hash (e.g., `ab/ab3f...npz`), or an SQLite/LMDB database for fast lookup
- LMDB is preferred for high-throughput random reads; estimated total size for 200M contact maps: ~200-400 GB (compressed sparse representation)
- This database is versioned and can be updated independently of the tool itself

### 3.4 Future Extension: Learned Contact Map Prediction

- The architecture should accept a plugin for lightweight learned contact prediction (e.g., from protein language model embeddings)
- This is intentionally deferred — homology transfer covers the critical middle tier, and the CNN fallback handles the remainder
- When ESM-based contact predictors become lightweight enough for batch use, they slot into Tier 2.5

---

## 4. Strategies for Novel Microbial Targets Without De Novo Prediction

### 4.1 MMseqs2 Structural Homology Database

For novel microbial proteins (common in gut metagenomics), the key insight is that *even distantly homologous structures are useful for GCN contact maps*. The contact topology (which residues are spatially proximate) is more conserved than sequence or precise atomic coordinates.

**Database construction:**
1. Cluster all AFDB + PDB structures at 30% identity using MMseqs2 `cluster`
2. Select cluster representatives
3. Pre-compute and store contact maps for all representatives
4. At query time, search against this clustered DB (fast — O(seconds) for 200K queries)

**Template selection heuristics for microbial proteins:**
- Prefer templates from microbial organisms (taxonomic bias matching)
- Weight by coverage more heavily than identity for novel proteins
- For multi-domain proteins: detect domains via Pfam/InterPro HMMs, find templates per-domain, then assemble composite contact maps

### 4.2 Ensemble Scoring

When a protein falls at the Tier 2/3 boundary (weak homology, e.g., 25-35% identity):
- Run both the GCN (with transferred contact map) and the CNN (sequence-only)
- Report both scores; if they agree, confidence is high; if they disagree, flag for user review
- Provide a combined score: weighted average where the weight depends on template quality metrics (identity, coverage, pLDDT)

---

## 5. Inference Optimization for 200K+ Proteins

### 5.1 Current Bottlenecks (from codebase analysis)

1. **No batching**: `predict_from_PDB_dir` (Predictor.py:133-153) and `predict_from_catalogue` (Predictor.py:155-174) iterate protein-by-protein, calling `self.model([A, S], training=False)` with batch dimension 1
2. **Variable-length sequences**: Contact maps are `(1, L, L)` and sequences are `(1, L, 26)` where L varies per protein — this prevents naive batching
3. **Full Y_hat allocation**: `np.zeros((len(test_prot_list), len(self.goterms)))` allocates the full prediction matrix upfront — for 200K proteins × ~1500 GO terms, this is ~1.2 GB
4. **Data stored in memory**: `self.data[chain] = [[A, S], seqres]` stores all contact maps and sequences in memory — infeasible at scale

### 5.2 Batched Inference with Length Bucketing

**Strategy**: group proteins by sequence length into buckets, pad within each bucket, and process as true batches.

```python
# Pseudocode for length-bucketed batching
BUCKET_BOUNDARIES = [100, 200, 300, 500, 800, 1200]
BATCH_SIZE = 32  # tunable per hardware

def create_length_buckets(proteins: List[ProteinInput]) -> Dict[int, List[ProteinInput]]:
    buckets = defaultdict(list)
    for p in proteins:
        bucket = next(b for b in BUCKET_BOUNDARIES if p.length <= b)
        buckets[bucket].append(p)
    return buckets

def batched_predict(model, buckets, batch_size):
    for pad_len, proteins in buckets.items():
        for batch in chunked(proteins, batch_size):
            A_batch = np.zeros((len(batch), pad_len, pad_len))
            S_batch = np.zeros((len(batch), pad_len, 26))
            for i, p in enumerate(batch):
                A_batch[i, :p.L, :p.L] = p.contact_map
                S_batch[i, :p.L, :] = p.onehot
            yield model([A_batch, S_batch], training=False)
```

**Expected speedup**: 10-50x over serial prediction depending on GPU availability and average protein length.

### 5.3 Memory-Efficient Streaming

- **Stream results to disk**: write predictions to output file as each batch completes, do not accumulate `Y_hat` for all proteins
- **Lazy contact map loading**: load/generate contact maps per-batch, not all upfront
- **Memory budget**: target <4 GB RAM for CPU mode, <8 GB GPU memory for GPU mode
- **Checkpoint/resume**: write a progress file (protein IDs completed); on restart, skip already-processed proteins

### 5.4 GPU/CPU Auto-Detection and Optimization

```python
import tensorflow as tf

def configure_runtime():
    gpus = tf.config.list_physical_devices('GPU')
    if gpus:
        # Enable memory growth to avoid OOM
        for gpu in gpus:
            tf.config.experimental.set_memory_growth(gpu, True)
        return RuntimeConfig(device='gpu', batch_size=64, num_workers=4)
    else:
        # CPU optimization
        tf.config.threading.set_inter_op_parallelism_threads(os.cpu_count())
        tf.config.threading.set_intra_op_parallelism_threads(os.cpu_count())
        return RuntimeConfig(device='cpu', batch_size=8, num_workers=2)
```

### 5.5 TensorFlow Model Optimization

- **SavedModel format**: convert `.hdf5` models to TF SavedModel format for faster loading and potential TF-Lite conversion
- **XLA compilation**: enable `tf.function` with `jit_compile=True` for GCN forward pass — significant speedup on both CPU and GPU
- **Mixed precision**: use `tf.keras.mixed_precision.set_global_policy('mixed_float16')` on GPU for ~2x throughput with minimal accuracy loss (validate with benchmark set first)
- **ONNX export** (optional): for environments where TF is too heavy, export to ONNX and run with ONNX Runtime — particularly useful for CPU-only deployment

### 5.6 Multiprocessing for Structure Resolution

- Structure lookup (Tier 1) and MMseqs2 alignment (Tier 2) are I/O-bound and CPU-bound respectively
- Use a producer-consumer pattern:
  - Producer processes: resolve structures (Tiers 1-3), generate contact maps, enqueue batches
  - Consumer process: run model inference on GPU/CPU
  - Use `multiprocessing.Queue` with bounded size to control memory

### 5.7 Performance Targets

| Configuration | Hardware | Throughput Target | Wall Time (200K proteins) |
|---|---|---|---|
| Minimal | Laptop, no GPU, 8 GB RAM | 5-10 proteins/sec | ~6-12 hours |
| Standard | Workstation, 1 GPU, 32 GB RAM | 50-100 proteins/sec | ~30-60 min |
| Full/HPC | Multi-GPU node, 64+ GB RAM | 200-500 proteins/sec | ~7-15 min |

---

## 6. CLI and Packaging Design

### 6.1 Design Philosophy

Target user: a microbiome researcher who uses `conda install` and expects a single command to annotate a FASTA file. The tool must work like EggNOG-mapper or Prokka — minimal configuration, sensible defaults, clear output.

### 6.2 CLI Interface

```bash
# Minimal usage — just provide a FASTA file
deepfri-scale predict -i proteins.fasta -o results/

# Specify ontologies
deepfri-scale predict -i proteins.fasta -o results/ --ontology mf bp cc ec

# Use pre-built structure database
deepfri-scale predict -i proteins.fasta -o results/ --struct-db /path/to/struct_db/

# Build structure database (one-time setup)
deepfri-scale setup-db --output /path/to/struct_db/ --source afdb,pdb

# CPU-only mode (auto-detected, but can force)
deepfri-scale predict -i proteins.fasta -o results/ --device cpu --threads 8

# With saliency maps (slower)
deepfri-scale predict -i proteins.fasta -o results/ --saliency --top-k 5

# Resume interrupted run
deepfri-scale predict -i proteins.fasta -o results/ --resume

# Pipeline integration mode — output GFF3
deepfri-scale predict -i proteins.fasta -o results/ --format gff3
```

### 6.3 Subcommands

| Command | Purpose |
|---|---|
| `predict` | Main annotation pipeline |
| `setup-db` | Download and build local structure database |
| `validate` | Run self-test on bundled test proteins |
| `convert` | Convert between output formats (CSV, JSON, GFF3) |
| `explain` | Generate detailed interpretability report for specific proteins |

### 6.4 Configuration

- Sensible defaults for everything — zero-config should work
- Config file (TOML) for power users: `~/.deepfri-scale/config.toml`
- Environment variables for CI/HPC: `DEEPFRI_STRUCT_DB`, `DEEPFRI_MODEL_DIR`, `DEEPFRI_THREADS`

### 6.5 Packaging

```toml
# pyproject.toml
[project]
name = "deepfri-scale"
version = "1.0.0"
requires-python = ">=3.9"
dependencies = [
    "tensorflow>=2.10,<3.0",  # or tensorflow-cpu for minimal installs
    "numpy>=1.22",
    "biopython>=1.80",
    "mmseqs2",  # Python bindings or subprocess wrapper
    "click>=8.0",  # CLI framework
    "rich>=12.0",  # Progress bars and formatted output
    "tqdm>=4.60",
]

[project.optional-dependencies]
gpu = ["tensorflow[and-cuda]>=2.10"]
onnx = ["onnxruntime>=1.14"]
viz = ["matplotlib>=3.5", "seaborn>=0.12"]

[project.scripts]
deepfri-scale = "deepfri_scale.cli:main"
```

- **Distribution**: PyPI (`pip install deepfri-scale`) + Bioconda (primary channel for target users)
- **Container**: Dockerfile and Singularity definition for HPC environments
- **Model weights**: not bundled in the package — downloaded on first run to `~/.deepfri-scale/models/` with integrity verification (SHA256 checksums)

### 6.6 Progress Reporting

- Use `rich` progress bars showing: proteins processed, current throughput, ETA, structure resolution tier breakdown
- Logging at INFO level to stderr; structured JSON logs available with `--log-format json`

---

## 7. Interpretability: Making GCN Predictions Biologically Meaningful

### 7.1 Current State (from codebase analysis)

The existing GradCAM implementation (Predictor.py:15-46) computes class activation maps by:
1. Extracting gradients of the predicted GO class w.r.t. the GCNN_concatenate layer
2. Computing weighted sum to produce a per-residue saliency score
3. Normalizing to [0, 1]

This is only available for MF and EC ontologies (`predict.py:54`), and produces raw saliency vectors without biological context.

### 7.2 Enhanced Interpretability Architecture

**Layer 1 — Per-residue saliency (existing, optimized)**
- Retain GradCAM but make it batch-compatible (current implementation processes one protein at a time)
- Extend to BP and CC ontologies
- Output: per-residue importance scores for each predicted GO term

**Layer 2 — Functional residue annotation**
- Map high-saliency residues (top 10% activation) to known functional annotations:
  - Cross-reference with UniProt feature annotations (active sites, binding sites, catalytic residues)
  - Map to Pfam domain boundaries
  - Identify conserved motifs (PROSITE patterns) in high-saliency regions
- Output: "Residues 45-52 (high saliency) overlap with Pfam domain PF00071 (Ras family) and UniProt annotated GTP-binding site"

**Layer 3 — Prediction confidence context**
- For each GO term prediction, report:
  - Raw score and calibrated confidence (via Platt scaling on a held-out validation set)
  - Structure source tier (experimental / AFDB / homology / sequence-only)
  - Template identity and coverage (for Tier 2 predictions)
  - Agreement between GCN and CNN predictions (if both available)
  - Number of training proteins with this GO term (rarity indicator)

**Layer 4 — Biological narrative report**
- For the `explain` subcommand, generate a structured report per protein:
  ```
  Protein: UHGP-12345
  Top prediction: GO:0004364 (glutathione transferase activity) — Score: 0.85, Confidence: High
  Structure source: Homology transfer from PDB:2J9H (62% identity, 95% coverage)
  Key residues: Y7, S65, R68 (overlapping with known GST active site in template)
  Supporting evidence: Pfam PF00043 (GST_C) detected at positions 48-120
  Agreement: GCN=0.85, CNN=0.47 — structural information significantly improves prediction
  ```

### 7.3 Verifiability Features

- **Cross-reference links**: each GO term prediction includes hyperlinks to QuickGO, UniProt, and PDB entries for the template structure
- **Saliency-to-structure mapping**: when a 3D structure is available, output a PyMOL script (already in the codebase, `viz_gradCAM.py`) and ChimeraX command file for 3D visualization of functional residues
- **Comparison mode**: `deepfri-scale explain --compare PROTEIN_ID` compares DeepFRI predictions against EggNOG-mapper and InterProScan results for the same protein, highlighting agreements and novel predictions

---

## 8. Integration with Existing Bioinformatics Annotation Workflows

### 8.1 Output Formats

| Format | Use Case | Details |
|---|---|---|
| TSV | Default, human-readable | Protein, GO_term, Score, Confidence, GO_name, Structure_source |
| JSON | Programmatic access | Full prediction details including saliency maps |
| GFF3 | Genome annotation pipelines | Feature annotations compatible with JBrowse, IGV |
| EMBL | ENA submission | For annotated metagenome submissions |

### 8.2 Pipeline Integration Points

**As a Snakemake/Nextflow module:**
```snakemake
rule deepfri_annotate:
    input: "results/predicted_proteins.fasta"
    output: "results/deepfri_annotations.tsv"
    params: ontology="mf bp cc"
    shell: "deepfri-scale predict -i {input} -o {output} --ontology {params.ontology} --format tsv"
```

**Alongside existing tools:**
- Input: standard FASTA (from Prodigal, MetaGeneMark, or any gene caller)
- Output columns designed to be `paste`-compatible with EggNOG-mapper output
- `--merge` flag to combine with existing annotation TSVs

**Docker/Singularity for HPC:**
```bash
singularity exec deepfri-scale.sif deepfri-scale predict -i proteins.fasta -o results/
```

### 8.3 UHGP-Specific Integration

For the 200K UHGP target:
1. Download UHGP FASTA from MGnify
2. Run: `deepfri-scale predict -i uhgp-200k.fasta -o uhgp_annotations/ --ontology mf bp cc ec`
3. Merge with existing UHGP metadata via protein accession IDs

---

## 9. Modularity and Future Extension to PPI Features

### 9.1 Plugin Architecture

```python
class ContactMapProvider(Protocol):
    """Interface for contact map generation strategies."""
    def get_contact_map(self, sequence: str, protein_id: str) -> Optional[np.ndarray]:
        ...

class FeatureAugmenter(Protocol):
    """Interface for adding features to the graph representation."""
    def augment(self, adjacency: np.ndarray, features: np.ndarray,
                context: ProteinContext) -> Tuple[np.ndarray, np.ndarray]:
        ...
```

### 9.2 PPI Feature Extension Path

When PPI features become available:
1. Implement a `PPIAugmenter` that extends the adjacency matrix to include inter-protein edges
2. The GCN architecture already supports variable-size adjacency matrices — no model changes needed for inference on augmented graphs
3. For training with PPI features, the GCN input layer (`input_cmap`, DeepFRI.py:70) accepts `(None, None)` shape — it naturally handles larger graphs
4. A `PPIContactMapProvider` would construct the augmented adjacency from:
   - Intra-protein contacts (existing)
   - Inter-protein contacts (from protein complex structures or predicted interactions)

---

## 10. Testing and Validation Approach

### 10.1 Unit Tests

| Component | Tests |
|---|---|
| Contact map generation | Verify `.npz`, `.pdb`, `.pdb.gz` parsing matches original; test homology transfer correctness |
| Length bucketing | Correct grouping, padding, and result reassembly |
| Batched inference | Output matches serial inference (bitwise for same device, within tolerance across devices) |
| CLI argument parsing | All subcommands, defaults, error messages |
| Output formatters | TSV/JSON/GFF3 schema compliance |

### 10.2 Integration Tests

- **Round-trip test**: run the full pipeline on the bundled example proteins (`examples/pdb_cmaps/`, `examples/pdb_files/`) and verify output matches original DeepFRI predictions within tolerance (±0.001 score)
- **Scale test**: process a 1K-protein subset of UHGP end-to-end; verify completion, memory usage, and output integrity
- **Resume test**: interrupt a run mid-batch, restart with `--resume`, verify complete output

### 10.3 Validation Against Published Results

- Reproduce Table 1 from the DeepFRI Nature Communications paper (Fmax scores on test set)
- Benchmark against EggNOG-mapper on the same UHGP subset — not for accuracy comparison (different methods) but to verify coverage and identify systematic disagreements
- Validate homology-transfer contact maps: for proteins where both experimental and homology-transferred contact maps are available, compare GCN prediction accuracy

### 10.4 Continuous Integration

- GitHub Actions: run unit tests + integration tests on every PR
- Nightly: run scale test on 10K proteins (cloud runner)
- Model regression: if model weights are updated, automatically run the validation benchmark and compare to baseline

---

## 11. Resource Requirements and Performance Targets

### 11.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|---|---|
| CPU | 4+ cores (any modern x86/ARM) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | ~5 GB for models + software; ~20 GB for local structure DB subset |
| GPU | Not required (CPU inference via TF-CPU or ONNX Runtime) |
| OS | Linux, macOS (Windows via WSL2) |
| Throughput | 5-10 proteins/sec |
| 200K runtime | ~6-12 hours |

### 11.2 Full Configuration (HPC/Workstation)

| Resource | Requirement |
|---|---|
| CPU | 16+ cores |
| RAM | 32-64 GB |
| Disk | ~500 GB for full structure DB |
| GPU | 1+ NVIDIA GPU, 8+ GB VRAM (A100/V100/RTX 3090+) |
| Throughput | 50-500 proteins/sec |
| 200K runtime | 7-60 min |

### 11.3 Storage Budget

| Component | Size |
|---|---|
| Model weights (4 ontologies × 2 model types) | ~500 MB |
| Full AFDB contact map database (pre-computed) | ~200-400 GB |
| MMseqs2 sequence database (clustered) | ~50 GB |
| Working space for 200K run | ~2-5 GB |
| Output (200K proteins, all ontologies) | ~200-500 MB |

---

## 12. Security, Confidentiality, Integrity, and Accountability Analysis

### 12.1 Threat Model

The primary deployment context is academic/clinical bioinformatics. The tool processes potentially sensitive data (patient-derived metagenomics, pre-publication research) and fetches external resources (model weights, structure databases).

### 12.2 Confidentiality Concerns

| Attack Surface | Risk | Mitigation |
|---|---|---|
| **Protein sequences sent to external APIs** | UHGP/clinical sequences could be leaked if the tool calls external structure prediction services | **Hard constraint: no external API calls during inference.** All structure lookups are against a local database. The `setup-db` command downloads once; `predict` is fully offline. |
| **Telemetry/analytics** | Unintentional data exfiltration | No telemetry. No network access during prediction. Document this guarantee. |
| **Temporary files** | Contact maps written to `/tmp` could be read by other users | Use `tempfile.mkdtemp()` with restrictive permissions (0700). Clean up temp files in a `finally` block. Use `secrets.token_hex` for temp filenames (the codebase already does this in Predictor.py:84). |
| **Model weights contain training data** | GCN weights could theoretically memorize training protein sequences | Low risk for GCN models (compressed representation). Document that model weights are derived from publicly available PDB/UniProt data only. |
| **Output files with clinical data** | Prediction outputs in shared directories | Default output permissions to 0644. Warn users when writing to world-readable directories. Add `--private` flag that sets 0600 on all output files. |

### 12.3 Integrity Concerns

| Attack Surface | Risk | Mitigation |
|---|---|---|
| **Model weight tampering** | Corrupted or backdoored model weights produce incorrect predictions | **SHA256 checksum verification** on all downloaded model files. Store checksums in the package itself (signed). Verify on every model load, not just download. |
| **Structure database poisoning** | Malicious contact maps in the local DB could bias predictions | Verify contact map dimensions match sequence length. Validate adjacency matrix properties (symmetric, binary after thresholding, diagonal=1). Reject contact maps that fail sanity checks. |
| **Dependency supply chain** | Compromised PyPI/Conda packages | Pin exact dependency versions with hashes in lockfile. Provide reproducible builds. Use `pip install --require-hashes`. |
| **Homology transfer manipulation** | Adversarial sequences designed to match wrong templates | Log all template selections with alignment scores. User can inspect and override template choices. |
| **Numerical reproducibility** | Different results across runs/hardware | Set TF random seeds, document expected cross-platform tolerance (±0.001), include validation test that checks reproducibility. |

### 12.4 Authentication and Access Control

| Concern | Mitigation |
|---|---|
| **No authentication model** | The tool is a local CLI — no multi-user server component. If deployed as a web service (future), add API key authentication and rate limiting. |
| **Structure database access** | If the structure DB is on a shared filesystem (HPC), ensure read-only permissions for non-admin users. Provide a `--db-readonly` flag. |
| **Model update mechanism** | Model downloads should use HTTPS with certificate validation. Provide a `--model-url` override but warn when using non-default URLs. |

### 12.5 Accountability and Audit

| Concern | Mitigation |
|---|---|
| **Prediction provenance** | Every prediction must be traceable. Output includes: model version, structure source tier, template ID (if homology), software version, timestamp. |
| **Run logging** | Write a structured log file (`run_metadata.json`) with: input file hash, parameters, software version, model checksums, wall time, and protein count per tier. |
| **Reproducibility** | Given the same input, model version, and structure DB version, results must be identical on the same hardware. Document any sources of non-determinism (GPU floating-point order). |
| **Error accountability** | Failed proteins are logged to a separate file (`failed_proteins.tsv`) with failure reason (no structure found, sequence too long, model error). Never silently drop proteins. |

### 12.6 Data Protection and Compliance

| Requirement | Implementation |
|---|---|
| **GDPR (if processing human-derived metagenomics)** | Tool processes locally — no data leaves the machine. Document this for institutional compliance officers. |
| **Clinical data handling** | Provide `--audit-log` flag for clinical environments that writes detailed processing logs suitable for regulatory review. |
| **Data retention** | Temp files are deleted immediately after use. Add `--no-cache` flag that prevents any intermediate data persistence. |
| **Export control** | The tool uses only publicly available algorithms and data. No export-controlled components. |

### 12.7 Additional Security Hardening

- **Input validation**: reject FASTA files with sequences >10,000 residues (would create 100M-element contact maps). Reject non-amino-acid characters. Validate FASTA format before processing.
- **Resource limits**: configurable `--max-memory` flag; abort if approaching limit rather than crashing. Guard against pathological inputs (e.g., all sequences of identical length causing a single oversized batch).
- **Safe deserialization**: the codebase uses `json.load` (safe) and `np.load` (safe for `.npz`). Do NOT use `pickle.load` for any untrusted input (note: `train_DeepFRI.py:104` uses `pickle.dump` — this is for training output only, not used in the prediction pipeline).
- **TensorFlow model loading**: `tf.keras.models.load_model` can execute arbitrary code via Lambda layers. Verify model architecture matches expected layer types before loading. Only load models from verified (checksummed) sources.

---

## 13. Implementation Roadmap

### Phase 1 — Core Infrastructure (Weeks 1-3)
- Refactor `Predictor` class into modular components with typed interfaces
- Implement length-bucketed batched inference
- Add streaming output (write results per-batch)
- GPU/CPU auto-configuration
- Unit tests for all components

### Phase 2 — Structure Resolution (Weeks 3-5)
- Build MMseqs2-based homology search pipeline
- Implement contact map transfer from template structures
- Create local structure database builder (`setup-db`)
- Three-tier routing logic with fallback
- Validation against known structures

### Phase 3 — CLI & Packaging (Weeks 5-6)
- Click-based CLI with all subcommands
- pyproject.toml packaging with optional dependencies
- Bioconda recipe
- Docker/Singularity containers
- Model weight download with integrity verification

### Phase 4 — Interpretability (Weeks 6-8)
- Batch-compatible GradCAM
- Functional residue cross-referencing (UniProt, Pfam)
- Confidence calibration (Platt scaling)
- Structured explanation reports
- `explain` subcommand

### Phase 5 — Integration & Validation (Weeks 8-10)
- GFF3 and pipeline-compatible output formats
- Snakemake/Nextflow module templates
- Full UHGP 200K benchmark
- Performance tuning and profiling
- Documentation and tutorials

---

## 14. Risk Register

| Risk | Impact | Likelihood | Mitigation |
|---|---|---|---|
| Homology transfer produces poor contact maps for very novel proteins | Reduced accuracy for Tier 2 predictions | Medium | Ensemble with CNN; report confidence intervals; validate on held-out novel proteins |
| TensorFlow version incompatibility with pretrained models | Models won't load | High | Test against specific TF versions; provide ONNX fallback; pin TF version in package |
| MMseqs2 database too large for laptop users | Cannot run Tier 2 on minimal hardware | Medium | Offer "lite" DB mode with pre-filtered microbial subset (~5 GB); graceful fallback to Tier 3 |
| GradCAM saliency is computationally expensive at scale | Users skip interpretability | Medium | Make saliency opt-in; offer `--saliency-top-k N` to only compute for top N GO terms per protein |
| Structure databases become outdated | Missing structures for new proteins | Low | Versioned DB with update command; quarterly update schedule |
