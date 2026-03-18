# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale
### Focus: Modularity, Reusability, Analyzability, and Testability

---

## 1. Executive Summary

This plan describes a scalable, maintainable architecture for running DeepFRI-based protein function annotation on 200K+ proteins from metagenomic catalogs (specifically the Unified Human Gastrointestinal Protein catalog, UHGP). The plan builds on insights from the original DeepFRI codebase (LSTM-GCN, TensorFlow, GradCAM) and the Metagenomic-DeepFRI pipeline (ONNX, MMseqs2, FoldComp) to produce a system with clearly separated concerns, testable components, and a straightforward user interface for biologists.

The central maintainability thesis: **the original codebase and its metagenomic extension conflate structure retrieval, model inference, interpretability, and I/O into monolithic scripts**. Separating these into independently versioned, testable modules with well-defined interfaces is the single most important architectural decision for long-term maintainability. Every design recommendation below flows from this principle.

---

## 2. System Architecture Overview

### 2.1 Layered Component Decomposition

The system is organized into four horizontal layers:

```
┌─────────────────────────────────────────────────────────────┐
│  Layer 4 – Integration Layer                                │
│  (CLI, Snakemake/Nextflow module, Workflow I/O adapters)   │
├─────────────────────────────────────────────────────────────┤
│  Layer 3 – Application Layer                                │
│  (Orchestrator, batch scheduler, result aggregator)         │
├─────────────────────────────────────────────────────────────┤
│  Layer 2 – Domain Layer                                     │
│  (Structure resolver, inference engine, GradCAM explainer) │
├─────────────────────────────────────────────────────────────┤
│  Layer 1 – Infrastructure Layer                             │
│  (Structure DB clients, ONNX runtime, filesystem/S3)       │
└─────────────────────────────────────────────────────────────┘
```

Dependencies flow strictly downward. No layer may import from a layer above it. This makes each layer independently testable and replaceable.

### 2.2 Core Modules

| Module | Responsibility | Key Boundary |
|---|---|---|
| `deepfri_scale.structure` | Resolving protein → contact map | Does not know about GO terms |
| `deepfri_scale.inference` | Running predictions given contact maps or sequences | Does not know where structures came from |
| `deepfri_scale.explain` | Producing GradCAM saliency scores | Does not modify model state |
| `deepfri_scale.io` | Reading FASTA, writing TSV/JSON/GFF3 | No business logic |
| `deepfri_scale.pipeline` | Orchestrating the above | No direct file I/O below layer 2 |
| `deepfri_scale.cli` | User-facing entry points | Thin wrappers only; no logic |
| `deepfri_scale.validation` | Benchmark and QC routines | Test-only dependency |

### 2.3 End-to-End Data Flow

```
Input FASTA (200K proteins)
        │
        ▼
[1] Sequence Chunker         → batches of N sequences
        │
        ▼
[2] Structure Resolver       → (sequence, contact_map | None)
     ├── MMseqs2 search against FoldComp DBs (PDB > AlphaFold > ESMFold)
     ├── Alignment transfer via PyOpal
     └── Cache hit → skip search
        │
        ▼
[3] Inference Router
     ├── if contact_map present → GCN branch (ONNX)
     └── if no contact_map     → CNN/sequence branch (ONNX)
        │
        ▼
[4] GradCAM Explainer        → per-residue saliency scores
        │
        ▼
[5] Result Aggregator        → GO terms + scores + saliency
        │
        ▼
[6] Output Writers
     ├── TSV (eggNOG-compatible)
     ├── JSON (full scores + saliency)
     └── GFF3 (genome browser annotation)
```

**Design note**: Steps [2] and [3] are connected only through a simple `StructureResult` dataclass (sequence + optional numpy contact_map + provenance metadata). This interface contract is the most important seam in the system. If it is violated — for example, by passing PDB file paths directly into the inference module — the two halves of the pipeline become coupled and cannot be tested, replaced, or parallelised independently.

---

## 3. Structure Strategy: Handling Proteins Without Known 3D Structures

### 3.1 The Core Problem

DeepFRI's GCN requires a contact map (binary N×N matrix of residue-residue contacts within 6Å). For novel microbial proteins, neither experimental PDB structures nor AlphaFold predictions may exist. Computing de novo structure predictions for 200K proteins is prohibitively expensive (~2 GPU-hours per protein for ESMFold or AlphaFold3 at this scale). The solution uses **contact map transfer by homology** as the primary strategy, with sequence-only fallback.

### 3.2 Tiered Structure Resolution

The `StructureResolver` module implements a priority-ordered resolution chain. Each tier is independently configurable; disabling a tier drops gracefully to the next.

**Tier 1 – Exact PDB Hit (highest confidence)**
- Search query sequence against a local MMseqs2 index of PDB SEQRES sequences
- Threshold: ≥70% sequence identity, ≥80% coverage
- Contact map derived directly from PDB `ATOM` coordinates
- Provenance: `source=pdb, pdb_id=XXXX, identity=0.92`

**Tier 2 – AlphaFold Database Hit (high confidence)**
- Search against MMseqs2 index of AlphaFold/UniProt50 FASTA (accessed via FoldComp)
- Threshold: ≥50% identity (consistent with Metagenomic-DeepFRI validated threshold)
- Contact map computed from FoldComp-decompressed structure
- Provenance: `source=alphafold, uniprot_id=XXXX, identity=0.67`

**Tier 3 – ESMFold Database Hit (moderate confidence)**
- Search against ESMFold structure databases where available
- Threshold: ≥40% identity (lower threshold acceptable due to broader coverage)
- Same FoldComp-based contact map extraction
- Provenance: `source=esmfold, identity=0.44`

**Tier 4 – Sequence-only fallback (lower confidence, flagged)**
- No structural information found above thresholds
- Route to CNN branch of DeepFRI (sequence-only predictions)
- Output flagged: `structure_used=false, confidence_class=low`
- Approximately 15–30% of novel microbial proteins expected to fall here

**Critical design decision**: The resolution chain must be a pluggable list of `StructureProvider` objects implementing a common interface:

```python
class StructureProvider(Protocol):
    def search(self, sequence: str) -> StructureResult | None:
        """Return a StructureResult if a hit is found, else None."""
        ...
```

This allows adding new providers (e.g., RoseTTAFold structures, MGnify structures) without touching the resolver logic. Violating this protocol — e.g., by hardcoding a list of `if/elif` branches in the orchestrator — will make adding new databases disproportionately expensive.

### 3.3 FoldComp Database Strategy

FoldComp provides compressed protein structure storage at ~8 bytes/residue (vs ~500 bytes/residue for PDB format), making it practical to store 200M+ structures on a single workstation disk. The recommended database set for UHGP annotation:

| Database | Size (FoldComp) | Coverage of gut microbiome |
|---|---|---|
| AlphaFold/UniProt50 | ~1.5 TB | ~60–70% of UHGP proteins |
| AlphaFold/Proteomes (gut-relevant) | ~200 GB | High coverage for cultured species |
| PDB (experimental) | ~50 GB | Low coverage, highest quality |

**Storage architecture**: Store FoldComp databases on a shared NFS mount or object store (S3-compatible). The `StructureProvider` implementations should accept a URI (local path or s3:// prefix) and resolve accordingly. Do not hardcode local paths in provider code — this is a common source of "works on my machine" breakage.

### 3.4 Contact Map Transfer and Alignment

When a homologous structure is found but the sequences differ, the contact map must be aligned to the query sequence:

1. Align query sequence to template using PyOpal (Smith-Waterman, local alignment)
2. Extract aligned residue positions from the template contact map
3. Fill gaps in query with zero contacts
4. Flag residues in inserted regions: `saliency_scores[gap_positions] = NaN`

This alignment step is a significant source of correctness bugs in the existing Metagenomic-DeepFRI code (PDB formatting inconsistencies cause ~10% of alignments to fail silently). The plan addresses this with:
- Explicit `AlignmentResult` type with failure mode enum (`OK | GAP_HEAVY | FORMAT_ERROR | IDENTITY_TOO_LOW`)
- All failure modes logged to a structured error log, never silently skipped
- A recoverable exception model: alignment failures fall through to sequence-only mode with a warning, not a crash

---

## 4. Inference Optimization

### 4.1 ONNX Model Export

The original TensorFlow-based DeepFRI model is slow for batch inference and hard to deploy (large TF dependency). The recommended path:

1. Export the pre-trained DeepFRI LSTM-GCN weights to ONNX format using `tf2onnx`
2. Export the CNN (sequence-only) branch separately
3. Validate ONNX model outputs against TF outputs on a held-out set (tolerance: <1e-5 absolute difference in logits)
4. Use ONNX Runtime for inference: CPU-optimized on laptop, CUDAExecutionProvider on GPU

This matches what Metagenomic-DeepFRI v1.1 already does and achieves 2–12× speedup over TF baseline.

**Why this is maintainable**: ONNX models are framework-agnostic. If a future version of DeepFRI is retrained in PyTorch (e.g., to use ESM-2 embeddings instead of LSTM), the ONNX export step and everything downstream is unchanged. The inference module only depends on `onnxruntime`, not on `tensorflow` or `torch`.

### 4.2 Batch Processing Architecture

**Problem**: DeepFRI was designed for single-protein input. The inference loop must be refactored for batch efficiency.

**Solution: Dynamic batching with protein length bucketing**

```python
class BatchInferenceEngine:
    def predict_batch(
        self,
        proteins: list[ProteinInput],
        batch_size: int = 32,
        max_seq_len: int = 1000
    ) -> list[PredictionResult]:
```

Key implementation details:
- **Length bucketing**: Group proteins by sequence length into bins (e.g., 0–200, 200–500, 500–1000, 1000+). Pad within bins, not across bins. This avoids excessive padding waste.
- **Separate GCN and CNN batches**: GCN inputs (with contact maps) and CNN inputs (sequence only) cannot be batched together — they go through different model branches. The router separates these before batching.
- **Streaming output**: Write results as each batch completes; do not hold 200K results in memory.

**Performance targets**:

| Hardware | Mode | Throughput Target |
|---|---|---|
| Laptop (CPU only, 8 cores) | CNN/sequence-only | ~500 proteins/hour |
| Laptop (CPU only, 8 cores) | GCN/structure | ~200 proteins/hour |
| Workstation (GPU, RTX 3080) | CNN | ~5,000 proteins/hour |
| Workstation (GPU, RTX 3080) | GCN | ~2,000 proteins/hour |
| HPC node (4× A100) | Mixed | ~40,000 proteins/hour |

At HPC scale, 200K proteins complete in ~5 hours. On a laptop, ~6–40 days for full processing (but chunked runs are supported so partial results are written incrementally).

### 4.3 Checkpointing and Resumability

Processing 200K proteins must be resumable after interruption:

- Each batch writes results atomically to a per-batch output file (e.g., `results/batch_0000.tsv`)
- An index file (`checkpoint.json`) records which protein IDs have been processed
- On restart, the pipeline reads the checkpoint and skips completed proteins
- Final aggregation step merges batch files into a single output

This is a correctness requirement, not just a performance optimization. Long jobs on shared HPC clusters will be interrupted; a non-resumable pipeline is unusable in practice.

---

## 5. CLI and Packaging Design

### 5.1 Package Structure

```
deepfri-scale/
├── pyproject.toml              # PEP 517/518 build
├── src/
│   └── deepfri_scale/
│       ├── __init__.py
│       ├── structure/
│       │   ├── __init__.py
│       │   ├── resolver.py     # StructureResolver orchestrator
│       │   ├── providers.py    # PDB, AlphaFold, ESMFold providers
│       │   ├── foldcomp.py     # FoldComp decompression interface
│       │   └── alignment.py    # Contact map transfer alignment
│       ├── inference/
│       │   ├── __init__.py
│       │   ├── engine.py       # BatchInferenceEngine
│       │   ├── router.py       # GCN vs CNN routing logic
│       │   └── models/         # ONNX model wrappers
│       ├── explain/
│       │   ├── __init__.py
│       │   └── gradcam.py      # GradCAM saliency computation
│       ├── io/
│       │   ├── __init__.py
│       │   ├── readers.py      # FASTA, contact map readers
│       │   └── writers.py      # TSV, JSON, GFF3 writers
│       ├── pipeline/
│       │   ├── __init__.py
│       │   ├── orchestrator.py # Top-level run coordination
│       │   └── checkpoint.py   # Resumable state management
│       └── cli/
│           ├── __init__.py
│           ├── annotate.py     # Main annotation command
│           ├── setup_db.py     # Database download/index command
│           └── validate.py     # Benchmark/QC command
├── tests/
│   ├── unit/
│   ├── integration/
│   └── fixtures/
└── envs/
    ├── environment-cpu.yml     # Conda env, no GPU
    └── environment-gpu.yml     # Conda env, with CUDA
```

### 5.2 Installation

```bash
# Minimal install (CPU only)
pip install deepfri-scale

# With GPU support
pip install deepfri-scale[gpu]

# One-time database setup (downloads FoldComp DBs, builds MMseqs2 indices)
deepfri-scale setup-db --databases pdb,alphafold-swissprot --outdir ./deepfri_db

# Run annotation
deepfri-scale annotate \
    --input proteins.faa \
    --db-dir ./deepfri_db \
    --output results/ \
    --ontology mf,bp,cc \
    --threads 8
```

### 5.3 CLI Design Principles

The CLI must meet the usability bar set by EggNOG-mapper and HUMAnN:

1. **Single-command execution**: No multi-step manual setup beyond `setup-db` (run once)
2. **Sensible defaults**: `--threads` auto-detects available cores; `--batch-size` auto-scales to available RAM
3. **Progress reporting**: `tqdm`-based progress bar with ETA; never silent for >30 seconds
4. **Explicit hardware profile flag**: `--profile [laptop|workstation|hpc]` applies preset configurations
5. **Informative failures**: All errors include a suggested fix in the error message
6. **Dry run mode**: `--dry-run` validates inputs and database presence without running inference

```bash
# Example informative error
ERROR: MMseqs2 index not found at ./deepfri_db/alphafold.idx
Hint: Run 'deepfri-scale setup-db --databases alphafold-swissprot --outdir ./deepfri_db'
      or use '--skip-structure-search' to run sequence-only predictions
```

### 5.4 Configuration File

Support `~/.deepfri_scale.toml` and per-project `deepfri_scale.toml` for default settings:

```toml
[databases]
db_dir = "/data/deepfri_db"
structure_dbs = ["pdb", "alphafold-swissprot"]

[inference]
batch_size = 32
threads = 8
gpu = false

[output]
format = ["tsv", "json"]
include_saliency = true
```

CLI flags override config file values. Config file overrides built-in defaults. This three-tier precedence is standard and must be documented explicitly.

---

## 6. Interpretability: Making Predictions Biologically Meaningful

### 6.1 The Problem with Opaque Predictions

A GO:0016301 (kinase activity) prediction at confidence 0.87 is meaningless to a bench biologist without context. Biologists ask: *Which residues drive this prediction? Do they overlap with known catalytic residues? Can I mutate them to test the prediction?*

### 6.2 GradCAM Saliency Integration

DeepFRI's `viz_gradCAM.py` already implements gradient-weighted class activation maps. The plan integrates this as a first-class output, not an optional post-processing step:

For every predicted GO term above a confidence threshold (default: 0.5), the pipeline computes per-residue saliency scores using GradCAM. These scores identify which positions in the sequence most strongly influenced the prediction.

**Output format for saliency** (embedded in JSON output):
```json
{
  "protein_id": "UHGP_00001",
  "go_term": "GO:0016301",
  "confidence": 0.87,
  "saliency": {
    "scores": [0.01, 0.02, 0.98, 0.95, 0.03, ...],
    "top_residues": [
        {"position": 142, "residue": "D", "score": 0.98},
        {"position": 144, "residue": "K", "score": 0.95}
    ],
    "structure_used": true,
    "provenance": "alphafold|P12345|identity=0.72"
  }
}
```

### 6.3 Biological Annotation of Saliency Scores

Raw saliency scores become meaningful when annotated against known biological features:

**Automatic cross-referencing** (implemented in `explain/gradcam.py`):
1. **Active site residues**: Query UniProt active site annotations for the homologous structure; flag if top-saliency residues overlap
2. **Conserved motifs**: Run PROSITE/InterPro mini-scan on salient residue windows; report matching patterns
3. **Structural context**: For proteins with contact maps, report the secondary structure element (helix/strand/loop) at each salient position using DSSP

**PyMOL script generation** (for biologists with structure visualization):
The pipeline emits a `{protein_id}.pml` PyMOL script that loads the homologous structure and colors it by saliency score. This is the biologist's primary verification tool — they can visually confirm that salient residues form a coherent binding pocket.

### 6.4 Confidence Stratification

Every output record carries a `confidence_class` field:

| Class | Criteria | Biological interpretation |
|---|---|---|
| `high` | Score ≥0.7, structure used, identity ≥70% | Use for downstream analysis |
| `medium` | Score 0.5–0.7, or structure used with identity 50–70% | Use with verification |
| `low` | Score 0.3–0.5, or sequence-only prediction | Flag for manual review |
| `ambiguous` | Multiple GO terms within 0.1 of each other | Discuss with domain expert |

This stratification gives biologists a clear filter and prevents treating all predictions equally.

---

## 7. Workflow Integration

### 7.1 Output Format Compatibility

The annotation TSV output uses the same column schema as eggNOG-mapper to enable drop-in substitution:

```tsv
#query	seed_ortholog	evalue	score	eggNOG_OGs	COG_cat	Description	Preferred_name	GOs	EC	KEGG_ko	...
UHGP_00001	P12345	1e-45	320	...	K	Serine/threonine kinase	STK1	GO:0016301,GO:0005524	2.7.11.1	K00937	...
```

### 7.2 Snakemake Module

Provide a `workflow/` directory with a Snakemake module that wraps the CLI:

```python
# workflow/Snakefile
rule deepfri_annotate:
    input:
        fasta = "{sample}/proteins.faa"
    output:
        tsv   = "{sample}/deepfri_annotations.tsv",
        json  = "{sample}/deepfri_annotations.json"
    params:
        db    = config["deepfri_db"],
        threads = config.get("threads", 8)
    conda:
        "envs/deepfri_scale.yml"
    shell:
        """
        deepfri-scale annotate \
            --input {input.fasta} \
            --db-dir {params.db} \
            --output-prefix {wildcards.sample}/deepfri \
            --threads {params.threads}
        """
```

### 7.3 Nextflow Module

Provide a `nextflow/` directory with a DSL2 module:

```groovy
process DEEPFRI_ANNOTATE {
    tag "$meta.id"
    conda "envs/deepfri_scale.yml"

    input:
    tuple val(meta), path(fasta)
    path db_dir

    output:
    tuple val(meta), path("*.tsv"), emit: annotations
    tuple val(meta), path("*.json"), emit: full_results

    script:
    """
    deepfri-scale annotate \\
        --input $fasta \\
        --db-dir $db_dir \\
        --output-prefix ${meta.id}_deepfri \\
        --threads $task.cpus
    """
}
```

### 7.4 Integration with EggNOG-mapper and HUMAnN

The pipeline is designed to run **after** EggNOG-mapper, not instead of it. DeepFRI adds structure-informed GO term predictions that EggNOG-mapper (sequence homology based) misses for novel microbial proteins. A merge script is provided:

```bash
deepfri-scale merge \
    --eggnog results/eggnog_annotations.tsv \
    --deepfri results/deepfri_annotations.tsv \
    --output results/merged_annotations.tsv \
    --strategy union          # or 'deepfri_only', 'eggnog_priority'
```

---

## 8. Modularity and Extensibility

### 8.1 Extension Point: Protein-Protein Interaction Features

The task brief specifies future extension to protein-protein interaction (PPI) features. The architecture must support this without restructuring existing modules.

**PPI extension design**:
- A `PPIFeatureProvider` protocol alongside the existing `StructureProvider` protocol
- The `BatchInferenceEngine` accepts an optional `feature_providers: list[FeatureProvider]` argument
- Feature vectors from PPI data (e.g., from STRING or MetaPhOrs) are concatenated to LSTM embeddings before GCN layers
- A PPI-aware DeepFRI variant is a separate ONNX model in `models/`; the router selects it when PPI features are available

**What must NOT change** when adding PPI:
- The `StructureResolver` module
- The `GradCAM` explainer
- The output writers
- The CLI commands (add new optional flag `--ppi-db`, do not change existing flags)

If PPI addition requires modifying any of the above, it is a sign that the original separation of concerns was inadequate.

### 8.2 Extension Point: New Model Backends

The `InferenceEngine` wraps ONNX models through an abstract `ModelBackend` interface:

```python
class ModelBackend(Protocol):
    def predict(
        self,
        sequences: list[str],
        contact_maps: list[np.ndarray | None]
    ) -> list[np.ndarray]:
        """Return logits for each protein × GO term."""
        ...
```

Adding a new model (e.g., ESM-2 fine-tuned on GO terms, or a newer GCN architecture) requires:
1. Training/obtaining the new model
2. Implementing `ModelBackend` for it
3. Registering it in a `BACKENDS` registry dict
4. Adding a `--model-version` CLI flag

No existing code needs to change.

### 8.3 Extension Point: New Output Formats

Writers are registered via a `OutputWriter` protocol. Adding a BGZF-compressed ANNOVAR format or a Neo4j graph export requires implementing `OutputWriter` and registering it — no changes to pipeline logic.

---

## 9. Maintainability Analysis: Risks and Mitigations

### 9.1 Tightly Coupled Components (Current Codebase)

The original DeepFRI and Metagenomic-DeepFRI have several tight couplings that must be explicitly broken:

| Coupling | Risk | Mitigation |
|---|---|---|
| Structure search + inference in same script | Cannot test or optimize independently | Separate into `structure.resolver` and `inference.engine` modules with `StructureResult` as interface |
| TensorFlow runtime embedded in prediction code | Hard to upgrade TF or switch to PyTorch | ONNX export; inference module depends only on `onnxruntime` |
| GradCAM implemented in `viz_gradCAM.py` (standalone script) | Cannot call programmatically; cannot test | Move to `explain/gradcam.py` as importable function with typed inputs/outputs |
| Hardcoded model paths in prediction scripts | Breaks on any deployment change | All paths via config file or environment variable `DEEPFRI_MODEL_DIR` |
| PDB format parsing inside alignment code | PDB format quirks spread throughout | Isolate in `structure/parsers.py`; all other code receives canonical numpy arrays |
| Silent fallback when alignment fails | Incorrect results passed as correct | Explicit `AlignmentResult` type with failure field; all failures logged |

### 9.2 Unclear Boundaries

| Boundary | Problem | Decision required |
|---|---|---|
| What is the contract for `StructureResult` when no structure is found? | `None` vs sentinel value vs exception | Return `None`; router explicitly checks before dispatching |
| Who is responsible for downloading databases? | `StructureProvider`? `setup_db` command? | `setup_db` CLI command owns downloads; `StructureProvider` only reads existing data |
| Should GradCAM run for sequence-only (CNN) predictions? | CNN has no contact map; GradCAM behavior is different | Run sequence GradCAM (gradient w.r.t. LSTM embeddings); flag `saliency_type=sequence_only` |
| Who controls batch size for GPU vs CPU? | Hardcoded vs profile-based vs auto | `--profile` flag sets defaults; `--batch-size` overrides; auto-detect RAM available |

### 9.3 Decisions That Will Make Future Changes Expensive

The following decisions, if made incorrectly now, will be disproportionately expensive to reverse:

**1. Committing to a specific ONNX opset version**
If the ONNX model is exported at opset 11 but future extensions require opset 17 operators, all downstream consumers must be updated simultaneously. *Decision*: Export at the highest opset supported by all target runtimes (currently opset 17 for ONNX Runtime 1.17+). Document the opset version in the model metadata.

**2. Using raw numpy arrays as the contact map type**
If `np.ndarray` is used everywhere instead of a typed `ContactMap` class, it becomes impossible to add metadata (resolution, confidence per-contact, source) without changing all call sites. *Decision*: Wrap in a dataclass from day one:
```python
@dataclass
class ContactMap:
    matrix: np.ndarray           # shape (L, L), dtype float32
    sequence: str
    threshold_angstroms: float   # typically 6.0
    source: str                  # 'pdb' | 'alphafold' | ...
```

**3. One output file per run instead of streaming**
If the output writer accumulates all results in memory before writing, adding streaming outputs (e.g., for real-time monitoring dashboards) requires rewriting the I/O layer. *Decision*: Use a generator-based pipeline throughout; writers consume iterators, not lists.

**4. Coupling the GO ontology version to the model weights**
If the model is trained on GO 2020-01-01 but the output is annotated with GO 2025-01-01 terms, term IDs may have changed (GO releases retire and replace terms). *Decision*: Bundle the GO version used during training as model metadata; warn if the user's local GO OBO file is a different version.

**5. No explicit versioning of the `StructureResult` interface**
If the interface between `structure` and `inference` modules is unversioned, a breaking change in one module can silently produce wrong results in the other. *Decision*: Version the interface with a `schema_version` field in `StructureResult`; the inference engine checks this at startup.

---

## 10. Testing and Validation

### 10.1 Unit Tests

Each module has independent unit tests with no external dependencies:

**`structure/` tests**:
- Test `ContactMap` creation from synthetic PDB coordinates
- Test alignment transfer with known gap patterns
- Test `AlignmentResult` failure modes (identity too low, gap-heavy alignment)
- Mock `MMseqs2` subprocess calls with pre-recorded outputs
- Property-based tests: contact map symmetry invariant (matrix[i,j] == matrix[j,i])

**`inference/` tests**:
- Test batch routing: sequences with/without contact maps go to correct branch
- Test length-bucketing groups proteins correctly
- Test ONNX model outputs match reference values on fixture proteins
- Test checkpoint read/write round-trip

**`explain/` tests**:
- Test GradCAM scores sum to expected range
- Test that saliency scores are NaN for gap positions
- Test PyMOL script generation produces valid PML syntax

**`io/` tests**:
- Test FASTA reader handles multi-line, gzipped, empty sequences
- Test TSV writer matches eggNOG-mapper column schema
- Test GFF3 writer produces valid format (validate with gff3_validator)

### 10.2 Integration Tests

Integration tests use a small fixture dataset (100 proteins from UHGP with known GO annotations):

- **End-to-end annotation**: Run full pipeline on fixtures; verify output contains expected GO terms
- **Resumability test**: Interrupt pipeline mid-batch, restart, verify final output is identical to uninterrupted run
- **Structure resolver integration**: Test all three database tiers with fixture proteins known to hit each tier
- **Mixed batch test**: Fixture set contains proteins with and without structural hits; verify routing is correct

### 10.3 Biological Validation

Benchmark against a gold-standard set before any release:

**Dataset**: SwissProt proteins with experimental GO annotations (not used in DeepFRI training set), restricted to gut microbiome taxonomy.

**Metrics**:
- Fmax (maximum F-score across GO confidence thresholds) — the CAFA standard metric
- Coverage (fraction of proteins with at least one confident prediction)
- Saliency precision: fraction of top-5 salient residues that overlap with UniProt annotated active sites

**Regression tests**: The Fmax on the validation set is logged with every release. A PR that decreases Fmax by >0.02 requires explicit justification.

**Cross-validation against eggNOG-mapper**:
- For proteins in UHGP with both eggNOG and DeepFRI predictions, measure GO term concordance
- Target: ≥70% concordance (consistent with published Metagenomic-DeepFRI results)
- Discordant predictions are not necessarily wrong — they represent DeepFRI's value-add — but extreme discordance flags a pipeline bug

### 10.4 Performance Tests

- Benchmark throughput on a 1K-protein fixture set; fail if throughput drops >20% from baseline
- Memory profiling: verify peak RSS does not exceed 16 GB for a batch of 1000 proteins on CPU
- GPU memory: verify no OOM errors for default batch size on 8 GB VRAM

---

## 11. Resource Requirements

### 11.1 Minimal Configuration (Laptop, CPU-only)

| Resource | Requirement |
|---|---|
| CPU | 4+ cores (8 recommended) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 50 GB (PDB-only DB) to 200 GB (AlphaFold/SwissProt subset) |
| GPU | Not required |
| Network | Required for initial database download only |

Expected throughput: ~200–500 proteins/hour depending on structure database hit rate. For 200K proteins this is 2–4 weeks of continuous processing; acceptable for batch annotation between lab meetings if checkpointed.

**Practical laptop workflow**: Use `--profile laptop` which limits MMseqs2 to PDB-only search (smaller DB), uses batch size 8, and skips GradCAM (faster). Researchers accept lower completeness for rapid exploratory analysis.

### 11.2 Workstation Configuration (GPU, RTX 3080 or equivalent)

| Resource | Requirement |
|---|---|
| CPU | 16+ cores |
| RAM | 32 GB |
| GPU | NVIDIA RTX 3080 or better, 8 GB VRAM |
| Disk | 1.5 TB (full AlphaFold/UniProt50 + PDB) |
| CUDA | 12.0+ |

Expected throughput: ~2,000–5,000 proteins/hour. 200K proteins in 40–100 hours (~2–4 days).

### 11.3 HPC Configuration (Cluster Node)

| Resource | Requirement |
|---|---|
| CPUs | 32+ cores per node |
| RAM | 128 GB |
| GPU | 4× A100 80 GB (or equivalent) |
| Disk | 2 TB NVMe (databases on shared NFS acceptable) |
| CUDA | 12.0+ |

Expected throughput: ~40,000 proteins/hour across 4 GPUs. 200K proteins in ~5 hours.

**Parallelisation strategy for HPC**: Split the 200K input FASTA into N chunks (N = number of available GPU nodes). Each node runs an independent `deepfri-scale annotate` job on its chunk. A final merge step concatenates results. No inter-node communication required — embarrassingly parallel.

```bash
# SLURM array job
#SBATCH --array=0-19    # 20 nodes, 10K proteins each
deepfri-scale annotate \
    --input chunks/chunk_${SLURM_ARRAY_TASK_ID}.faa \
    --db-dir $SCRATCH/deepfri_db \
    --output results/chunk_${SLURM_ARRAY_TASK_ID}/ \
    --threads 32 --gpu

# After all array jobs complete:
deepfri-scale merge-chunks results/ --output final_annotations.tsv
```

---

## 12. Implementation Roadmap

### Phase 1 – Foundation (Weeks 1–4)

Goals: working end-to-end pipeline on a small test set; no performance optimisation yet.

- [ ] Create Python package skeleton (`pyproject.toml`, module structure)
- [ ] Port `predict.py` logic into `inference/engine.py` with typed interfaces
- [ ] Export ONNX models from pre-trained TF weights; validate outputs
- [ ] Implement `structure/resolver.py` with PDB-only provider (Tier 1)
- [ ] Implement TSV and JSON writers
- [ ] Write unit tests for all above modules (target: 80% line coverage)
- [ ] CLI `annotate` command with `--input` and `--output` flags only
- [ ] End-to-end integration test on 100 UHGP proteins

### Phase 2 – Structure Coverage (Weeks 5–8)

Goals: add AlphaFold and ESMFold tiers; achieve ≥70% structure hit rate on UHGP.

- [ ] Implement `structure/foldcomp.py` FoldComp decompression interface
- [ ] Implement AlphaFold provider (Tier 2) with MMseqs2 index
- [ ] Implement ESMFold provider (Tier 3)
- [ ] `setup-db` command for database download and indexing
- [ ] Alignment transfer module (`structure/alignment.py`) with full failure mode handling
- [ ] Benchmark structure hit rate on 10K UHGP proteins

### Phase 3 – Scale and Performance (Weeks 9–12)

Goals: 200K proteins processed within resource targets.

- [ ] Dynamic batching with length bucketing
- [ ] Checkpoint/resumability system
- [ ] GPU support via ONNX CUDAExecutionProvider
- [ ] Snakemake and Nextflow integration modules
- [ ] Laptop / workstation / HPC profiles
- [ ] Throughput benchmark on full UHGP 200K set

### Phase 4 – Interpretability and Biological Validation (Weeks 13–16)

Goals: GradCAM integrated, biological validation complete, public release.

- [ ] `explain/gradcam.py` as importable module with typed API
- [ ] Cross-referencing with UniProt active sites and PROSITE patterns
- [ ] PyMOL script generation
- [ ] Fmax validation against SwissProt benchmark set
- [ ] eggNOG-mapper concordance analysis on UHGP subset
- [ ] User documentation (quickstart, API reference, tutorial notebook)
- [ ] v1.0.0 release to PyPI

---

## 13. Summary of Key Architectural Decisions

| Decision | Rationale | Cost if reversed |
|---|---|---|
| ONNX for inference (not TF) | Framework independence, 2–12× speedup | Medium: re-export and revalidate models |
| `StructureResult` as typed dataclass between modules | Prevents coupling; enables independent testing | Low: adding fields is backward-compatible |
| `StructureProvider` as pluggable protocol | Adding new DBs without changing resolver | Low: implement protocol, register |
| Generator-based pipeline (no in-memory accumulation) | Enables streaming and PPI extension | High: refactoring all consumers |
| `ContactMap` dataclass (not raw numpy) | Carries metadata; enables future extensions | High: changing call sites across modules |
| Checkpoint file per run | Resumability; correctness guarantee | Low: existing format is stable |
| SLURM array jobs for HPC (not MPI) | No inter-node communication; simple to debug | Low: job submission is infrastructure, not code |
| Separate CNN and GCN ONNX models | Models can be updated independently | Low: router just selects model path |
| eggNOG-compatible TSV schema | Drop-in integration with existing workflows | Medium: changing schema breaks downstream scripts |
| GradCAM as first-class output, not post-processing | Interpretability always available; not forgotten | Low: disable with `--no-saliency` flag |

---

*Plan written: 2026-03-18*
