# Merged Plan

## DeepFRI-Scale: Protein Function Annotation at Metagenomics Scale

---

## 1. Overview and Scope

**deepfri-scale** is a Python package for scalable protein function annotation using DeepFRI's graph convolutional network (GCN) at metagenomics scale (200K+ proteins). The primary use case is annotating UHGP (Unified Human Gut Protein catalogue) proteins with GO terms using structure-guided GCN inference backed by AlphaFold DB, ESMFold Atlas, and ESM-2 attention-based contact maps.

### 1.1 Design Principles

1. **Extend, don't replace**: Build on mDeepFRI as a library component for validated functionality; extend beyond it only for the six identified gaps (see §1.2). [Source: critical-review]
2. **Stateless predictor**: `BatchedPredictor` holds model weights but has no mutable state between calls — all pipeline state is managed by the orchestrator and written to disk incrementally, making the predictor independently testable, safely parallelizable, and trivially restartable. [Source: maintainability]
3. **Ephemeral contact maps**: Contact maps are transient — streamed through memory, used for inference, then discarded. No 60–72 GB contact map dump. [Source: performance]
4. **Scale honesty**: 200K is a project milestone, not the true problem scale. UHGP-100 contains 170M proteins. Architecture decisions that cannot scale beyond 200K without fundamental rethinking must be flagged as technical debt. [Source: critical-review]
5. **Biologist-first UX**: CLI and output format modeled on EggNOG-mapper conventions; every option has sensible defaults.

### 1.2 Build vs. Extend Decision Framework [Source: critical-review]

Before committing to full implementation, evaluate against three named scenarios:

| Scenario | Recommendation |
|----------|---------------|
| mDeepFRI handles ≥80% of requirements; gaps are only packaging, interpretability, workflow integration | **Extend mDeepFRI** with a thin wrapper |
| mDeepFRI cannot handle 200K scale or UHGP database specifics | **New pipeline using mDeepFRI as a library** |
| Pilot shows DeepFRI adds no value over EggNOG-mapper for UHGP | **Drop DeepFRI; invest in EggNOG + ESM-2 fine-tuning** |

**Legitimate reasons to build beyond mDeepFRI** (the six gaps):
1. mDeepFRI's 50% identity threshold is conservative — valid structural homologs exist at 30–40% identity
2. mDeepFRI lacks Snakemake/Nextflow modules for pipeline integration
3. mDeepFRI's interpretability output lacks biological context enrichment
4. mDeepFRI has no PPI extension point
5. mDeepFRI lacks UHGP-specific benchmarking
6. mDeepFRI processes proteins sequentially in the ONNX inference step

Any plan that reimplements functionality covered by mDeepFRI without articulating which of these gaps it addresses is engineering waste.

---

## 2. Pre-Implementation Validation Pilot [Source: critical-review]

**Before committing engineering resources to full implementation**, run a 2-week validation pilot. The pilot's decision criteria determine which build/extend scenario (§1.2) applies.

### 2.1 Pilot Protocol

1. Sample 1,000 UHGP proteins spanning the novelty spectrum, binned by sequence identity to PDB: 0–20%, 20–40%, 40–60%, 60–80%, 80–100%.
2. Run all candidate tools on the sample: EggNOG-mapper, original DeepFRI, mDeepFRI, ESM-2 function prediction.
3. Compare against available ground truth (experimental GO annotations, UHGG phenotype associations, curated databases).
4. Measure: hit rate by branch (GCN vs. CNN vs. EggNOG) per identity bin; structure tier coverage rate; runtime per protein on each hardware target; GradCAM saliency quality against known active sites.

### 2.2 Decision Criteria

- If GCN branch is engaged for <30% of proteins → structure acquisition strategy needs revision before full implementation
- If accuracy on novel proteins (<20% PDB identity) is not significantly better than EggNOG-mapper alone → reconsider DeepFRI investment for that subset
- If contact map transfer at 25–30% identity produces TM-score <0.5 for >50% of transferred maps → raise identity thresholds
- If mDeepFRI covers ≥80% of functional requirements → prefer extension over new package

### 2.3 Pilot Outputs

- Empirical structure hit rate by tier and by UHGP novelty bin (enables realistic throughput estimates)
- Per-ontology Fmax baseline for each tool at each identity tier
- Contact map transfer fidelity on 500 gold-standard pairs at 30–50% identity (see also §6.3)
- Runtime profile across hardware tiers: laptop CPU, workstation GPU, HPC A100

---

## 3. Architecture

### 3.1 Pipeline Stages

```
[FASTA input]
      │
      ▼
[Stage 0: EggNOG-mapper pre-filter] ── optional; --skip-eggnog bypasses
   │  Only unannotated or low-confidence proteins proceed (~30% of input)
   │  EggNOG results merged at output stage
      │
      ▼
[Stage 1: Structure Acquisition]
   TieredResolver: PDB → AFDB → ESMFold Atlas → Targeted ESMFold → ESM-2 attention → CNN-only
      │
      ▼
[Stage 2: Contact Map Derivation]
   Per protein: transfer contact map from template structure
             OR generate ESM-2 attention pseudo-contact map
   Contact maps are EPHEMERAL — not written to persistent storage
      │
      ▼
[Stage 3: GCN/CNN Inference]
   ONNX Runtime; stateless BatchedPredictor; length-bucketed batching;
   streaming writes; SQLite checkpoint; multiprocessing structure prefetch
      │
      ▼
[Stage 4: GradCAM Saliency] ── lazy; only for predictions with score >0.5
   TF model on selected subset (not ONNX); residue-level saliency
      │
      ▼
[Stage 5: Results Export]
   TSV/Parquet; EggNOG-compatible columns; evidence_summary;
   run_manifest.json; merge with Stage 0 EggNOG results
```

**Stage 0 rationale**: Running EggNOG-mapper first and forwarding only unannotated or low-confidence proteins to DeepFRI reduces the DeepFRI workload to ~30% of the input, improving both speed and scientific focus on the cases where structure-guided inference adds genuine value over orthology. [Source: critical-review]

### 3.2 Tiered Structure Acquisition

Structure is acquired through a strict priority hierarchy. The tier label is written to each output row for downstream confidence filtering.

**Identity thresholds** (graduated with mandatory TM-score secondary gate):

| Tier | Source | MMseqs2 Identity | Coverage | Secondary Gate | Notes |
|------|--------|-----------------|----------|---------------|-------|
| 0 | PDB experimental | ≥30% | ≥70% | TM-score >0.5 | Highest quality |
| 1 | AlphaFold Database | ≥25% | ≥70% | TM-score >0.5 | ~200M structures; broad microbial coverage |
| 2 | ESMFold Metagenomic Atlas | ≥20% | ≥70% | TM-score >0.5 | Pre-computed metagenomics structures |
| 3 | Targeted ESMFold (on-demand) | N/A | N/A | pLDDT >50 | Expensive; enabled via `--enable-esmfold-fallback`; GPU/HPC only |
| 4 | ESM-2 attention pseudo-contact maps | N/A | N/A | N/A | ~0.1 s/protein on GPU; no 3D coordinates; [Source: security] |
| 5 | CNN sequence-only | N/A | N/A | N/A | Always available; lowest accuracy |

**Graduated thresholds rationale**: Contact map transfer quality degrades with lower sequence identity. Progressively lower thresholds for progressively larger precomputed databases maximize coverage, while TM-score >0.5 prevents geometrically mismatched transfers at any tier. [Source: performance + critical-review]

**Tier 4 — ESM-2 attention maps**: The 36-layer ESM-2 3B model (with APC correction on attention heads) produces pseudo-contact maps that serve as GCN input without requiring 3D coordinate prediction, running in ~0.1 s/protein on GPU. This fills the gap between expensive on-demand ESMFold (Tier 3) and the lowest-quality CNN fallback (Tier 5), providing an intermediate accuracy tier for proteins absent from all precomputed databases. [Source: security]

**Tier 3 (targeted ESMFold)** is disabled by default on CPU-only hardware. Enable with `--enable-esmfold-fallback`.

### 3.3 Contact Map Strategy

**Contact maps are ephemeral** — generated or transferred in memory, consumed immediately by the inference step, then discarded. [Source: performance]

Storage architecture:
1. **FoldComp databases** (persistent, downloaded once): ~300 GB total for AlphaFold DB + ESMFold Atlas subsets. FoldComp enables random-access decompression of individual protein structures without loading the full database.
2. **Contact maps** (ephemeral): Generated as `float32` NumPy arrays in a streaming pipeline, batched for inference, discarded after each batch completes. No persistent contact map file for 200K proteins.
3. **LRU cache** (in-process, optional): Configurable entry limit (default: 1,000 entries ≈ 300 MB) to avoid re-decompression for repeated queries (e.g., proteins appearing in multiple runs). Disabled in memory-constrained environments.

This avoids the 60–72 GB persistent contact map store that would accumulate from uncompressed NPZ storage for 200K proteins.

### 3.4 Key Abstractions and Interface Contracts

All inter-component contracts use typed Python Protocols (PEP 544) for loose coupling and testability.

```python
# ContactMap — immutable, typed dataclass
@dataclass(frozen=True)
class ContactMap:
    data: np.ndarray            # N × N float32 contact probability matrix
    protein_id: str
    length: int
    tier: int                   # 0=PDB, 1=AFDB, 2=ESMFold Atlas,
                                # 3=targeted ESMFold, 4=ESM-2 pseudo, 5=CNN
    template_id: Optional[str]
    seq_identity: Optional[float]
    tm_score: Optional[float]
    plddt: Optional[float]

# StructureResolver Protocol — Strategy pattern
class StructureResolver(Protocol):
    def resolve(self, protein_id: str, sequence: str) -> Optional[ContactMap]: ...

# Concrete implementations
class AlphaFoldResolver:        # Tier 1: AFDB FoldComp lookup
class ESMAtlasResolver:         # Tier 2: ESMFold Atlas FoldComp lookup
class ESMFoldResolver:          # Tier 3: on-demand targeted ESMFold
class ESM2AttentionResolver:    # Tier 4: ESM-2 3B attention pseudo-contact maps
class CachedResolver:           # Decorator: wraps any resolver with LRU disk cache
class TieredResolver:           # Composite: composes resolvers in priority order

# BatchedPredictor — explicitly stateless
class BatchedPredictor:
    def __init__(self, onnx_session: ort.InferenceSession): ...
    # Accepts dict of named tensors; adding new input requires only a new key
    def predict_batch(
        self,
        inputs: dict[str, np.ndarray],   # {'cmap': A, 'seq': S, ...}
    ) -> np.ndarray: ...                  # shape: (batch_size, num_go_terms)

# SequenceFeaturizer Protocol — pluggable
class SequenceFeaturizer(Protocol):
    def encode(self, sequence: str) -> np.ndarray: ...

class OneHotFeaturizer:     # default; no ESM-2 dependency
class ESMFeaturizer:        # optional [esm2] extra; pre-computed HDF5 cache
```

`CachedResolver` wraps any `StructureResolver` with disk-backed LRU caching via the **Decorator** pattern — adding caching to any new structure source requires no modification of that source's implementation. [Source: maintainability]

`TieredResolver` composes resolvers via the **Composite** pattern — adding a new structure source requires only implementing the `StructureResolver` Protocol. [Source: maintainability]

`BatchedPredictor` accepts a named tensor dict so adding new input features (ESM-2 embeddings, PPI interaction evidence) requires adding a new key, not changing the prediction interface. [Source: maintainability]

### 3.5 Module Directory Structure

```
deepfri_scale/
  structure/
    resolver.py          — StructureResolver Protocol, TieredResolver, CachedResolver
    alphafold.py         — AlphaFoldResolver (FoldComp AFDB)
    esmfold_atlas.py     — ESMAtlasResolver (FoldComp ESMFold Atlas)
    esmfold_ondemand.py  — ESMFoldResolver (targeted ESMFold; optional)
    esm2_attention.py    — ESM2AttentionResolver (pseudo-contact maps)
  model/
    predictor.py         — BatchedPredictor (stateless ONNX inference)
    convert.py           — TF → ONNX conversion + parity validation
    quantize.py          — INT8 post-training quantization + validation
  features/
    contact_map.py       — ContactMap dataclass, transfer utilities, LRU cache
    sequence.py          — OneHotFeaturizer, ESMFeaturizer (optional)
    bucketing.py         — BucketedBatcher (length-bucketed, hardware-calibrated)
  interpretability/
    gradcam.py           — lazy batch GradCAM (TF model only), top-k pass
    saliency.py          — residue saliency, active site cross-reference
  output/
    writers.py           — streaming TSV/Parquet writers, column ordering
    formats.py           — EggNOG-compatible column spec, evidence_summary
    manifest.py          — run_manifest.json generation
  pipeline/
    orchestrator.py      — top-level pipeline: I/O, checkpointing, stage coordination
    eggnog_filter.py     — Stage 0 optional pre-filter integration
    checkpoint.py        — SQLite-based resume checkpoint
  utils/
    hardware.py          — GPU/CPU detection, batch size auto-calibration
    logging.py           — structured logging, Rich progress display
  cli/
    main.py              — Click CLI: setup, annotate, split, merge, status, resume
```

### 3.6 Performance Targets

| Hardware | GCN Throughput | Total Time (200K) |
|----------|---------------|------------------|
| Laptop CPU (8 cores, no GPU) | ~5 prot/min (GCN), ~50 prot/min (CNN) | 7–18 h (tier-mix dependent) |
| Workstation GPU (RTX 3090, 24 GB) | ~300 prot/min | 55–75 min |
| HPC A100 (80 GB) | ~1,000 prot/min | ~15–20 min per shard |
| HPC A100 × 8 shards (parallel) | ~8,000 prot/min | ~3 min total |

**Laptop honest note**: CPU-only mode for 200K proteins will produce a startup warning with estimated runtime and a suggestion to use `--sample 1000` for testing or to submit to cloud/HPC for full runs. No hard limit is enforced, but the tool provides complete information before proceeding. [Source: critical-review]

---

## 4. ML Pipeline Optimization

### 4.1 ONNX Inference Backend

Replace the TensorFlow inference backend with ONNX Runtime as the primary optimization (2–12× CPU speedup, validated by mDeepFRI).

**Conversion and validation procedure**:
1. Export TF SavedModel with XLA JIT compilation
2. Convert to ONNX via `tf2onnx` with explicit input shape annotation
3. Validate parity: maximum absolute difference < 1e-4 on all output logits vs. TF reference on 4 representative proteins
4. Optionally: apply INT8 post-training quantization (see §4.5)

**Provider selection** (automatic):
```python
providers = ['CUDAExecutionProvider', 'CPUExecutionProvider']
# ONNX Runtime selects best available provider at session creation
```

**GradCAM caveat**: ONNX Runtime does not natively expose gradient computation. GradCAM saliency maps must be computed using the TF model on the lazily selected high-confidence subset. Inference uses ONNX; saliency uses TF on a small subset. [Source: critical-review]

### 4.2 Length-Bucketed Batching

Variable-length proteins are grouped into length buckets before batching, padding only within each bucket to the bucket maximum — not to the global maximum. Batch size scales inversely with sequence length squared (due to the N×N contact map).

**Bucket definitions and hardware-calibrated batch sizes**:

| Bucket (aa) | GPU 16 GB | GPU 24+ GB | CPU only |
|-------------|----------|-----------|---------|
| 0–150 | 256 | 512 | 64 |
| 151–300 | 64 | 128 | 16 |
| 301–500 | 32 | 64 | 8 |
| 501–1000 | 8 | 16 | 4 |
| 1001+ | 2 | 4 | 1 |

`BucketedBatcher` is a standalone, model-independent class that accepts `list[tuple[protein_id, length]]` and yields batch index lists. It is independently testable without loading the ONNX model. [Source: security + performance]

### 4.3 Memory Management and Streaming Writes

**Peak RAM formula per inference batch** [Source: maintainability]:
```
contact maps:  batch_size × max_seq_len² × 4 bytes   (float32 NxN)
sequences:     batch_size × max_seq_len × 26 × 4 bytes (one-hot float32)
model weights: ~500 MB (GCN)

Example (batch=32, max_len=512):
  32 × 512² × 4 + 32 × 512 × 26 × 4 ≈ 268 MB + 1.7 MB → ~270 MB peak
```

**No Y_hat accumulation**: All of the original `Predictor`'s mutable state (`self.Y_hat`, `self.prot2goterms`, `self.data`) is eliminated from the predictor. Predictions are written to the output TSV/Parquet after each batch completes and the buffer is flushed. [Source: maintainability]

**Checkpoint format** (SQLite for O(1) protein-ID lookup):
```json
{
  "last_completed_batch": 4200,
  "completed_proteins": 84000,
  "output_file": "results/annotations.tsv",
  "deepfri_scale_version": "1.0.0",
  "created_at": "2026-03-18T12:00:00Z"
}
```
Completed protein IDs are stored in a SQLite table (not a growing JSON list) to support O(1) lookup at 200K+ scale.

**Structure retrieval parallelism**: Contact map resolution (I/O-bound: FoldComp decompression, MMseqs2 lookup) uses `multiprocessing` — not `threading` — to bypass the Python GIL. The structure worker pool pre-fetches the next batch's contact maps while the inference loop processes the current batch. [Source: critical-review]

### 4.4 GPU Optimizations

**FP16 inference**: Halves VRAM usage and improves throughput 1.5–2× on supported hardware. Enabled automatically when GPU is detected; configured via ONNX Runtime session options.

**Pinned memory**: CPU→GPU transfers use pinned (page-locked) memory for maximum PCIe bandwidth.

**TensorRT compilation** (optional, advanced): For NVIDIA V100/A100 with fixed batch sizes, TensorRT compilation provides an additional 2–3× speedup. Enabled via `--tensorrt` flag; requires the `tensorrt` package and pre-compiled engine caching per batch-size/sequence-length configuration. [Source: security + performance]

### 4.5 INT8 Quantization (Disabled by Default)

Post-training INT8 quantization yields 2–4× CPU speedup (AVX-512/ARM NEON) with accuracy impact that **must be validated on UHGP data** before enabling.

**Validation requirements** (mandatory gate before production use) [Source: maintainability + critical-review]:
1. Calibrate on a representative UHGP sample — **not** PDB test sets, which may not reflect gut microbiome protein characteristics
2. Measure AU-PRC and Fmax per ontology (MF, BP, CC independently): accept only if degradation ≤1% on all three
3. Run per-ontology — aggregate metrics can mask ontology-specific degradation

INT8 is enabled at model export time via `deepfri-scale export-model --quantize int8`. It is not enabled in the default setup profile.

### 4.6 ESM-2 Sequence Embeddings (Optional Enhancement)

The architecture provisions for replacing the 26-dim one-hot sequence encoding with pre-computed ESM-2 embeddings (480-dim for ESM-2 650M; 1280-dim for ESM-2 3B) as a pluggable `SequenceFeaturizer`. The default `OneHotFeaturizer` requires no additional dependencies.

**Offline preprocessing** [Source: performance]: ESM-2 embedding generation for 200K proteins is a one-time step (~28 GPU-hours on A100 for the 3B model) producing a pre-computed HDF5 cache keyed by sequence hash. At inference time embeddings are loaded from cache — the ESM-2 model is not loaded during annotation runs.

This feature is available in the `[esm2]` optional extra and requires corresponding model retraining or a projection adapter layer.

### 4.7 MeanPooling Fix for Multi-Domain Proteins [Source: performance + critical-review]

The original DeepFRI uses SumPooling over residue embeddings to produce a fixed-size protein representation. For multi-domain proteins, the sum is dominated by protein length, collapsing domain-specific functional signals into noise.

**Replace SumPooling with MeanPooling** as the default pooling operation. MeanPooling produces a length-invariant representation that does not conflate long proteins with high functional signal. Validate that per-ontology Fmax is unchanged or improved on single-domain protein benchmarks before finalizing the change.

### 4.8 Lazy GradCAM

GradCAM saliency is computed only for predictions with score >0.5 (estimated ~10% of proteins). For the selected subset, saliency is computed on the TF model (not ONNX) using a persistent `GradientTape` that computes gradients for all top-k GO terms in a single forward pass per protein, avoiding repeated tape construction. [Source: security + maintainability]

Validate GradCAM residue importance against known active sites, metal-binding residues, and functional site annotations from the Catalytic Site Atlas and UniProt. Report recall@20 for known functional residues. Note: the adversarial study (arXiv:2512.00642) demonstrates that GradCAM can produce plausible-looking but biologically meaningless saliency — validation against ground-truth functional site annotations is **mandatory** before any interpretability claims. [Source: critical-review + maintainability]

### 4.9 Missing Benchmarks (Must Be Established Before Release) [Source: performance]

The following benchmarks do not yet exist and must be measured on UHGP data before accuracy claims can be published:

1. **UHGP-specific structure hit rate by tier**: What fraction of UHGP proteins receive AFDB/ESMFold hits at ≥25%/≥20% identity? Published estimates suggest 70–85% but vary by taxonomic composition.
2. **Per-ontology throughput at UHGP length distribution**: All throughput estimates assume a median-length distribution; the actual UHGP length distribution may include more long proteins.
3. **INT8 Fmax on UHGP proteins**: Quantization validated on PDB test sets; gut microbiome proteins may have different length/domain distributions.
4. **Contact map transfer fidelity at 25–30% identity**: Take 500 proteins with PDB structures, simulate pipeline without them, measure contact precision at L/5 contacts for transferred vs. true maps — reported per identity bin.
5. **ESM-2 attention map quality as pseudo-contact maps**: Validate Tier-4 pseudo-contact map Fmax vs. Tier-0/1/2 structure-derived contact map Fmax across UHGP novelty bins.
6. **GradCAM active site recall**: On proteins with annotated catalytic residues, what fraction of top-20 GradCAM residues include a catalytic residue?

---

## 5. Usability and Packaging

### 5.1 CLI Design

Click-based CLI modeled on EggNOG-mapper conventions. [Source: security + maintainability]

```bash
# Initial setup: download models and databases
deepfri-scale setup [--profile minimal|full] [--databases alphafold pdb esmfold]

# Main annotation command
deepfri-scale annotate \
  --input proteins.fasta \
  --output results/ \
  [--threads 8] \
  [--gpu] \
  [--resume] \
  [--skip-eggnog] \
  [--enable-esmfold-fallback] \
  [--max-proteins N] \
  [--sample N]          # random subsample for testing

# HPC split/scatter/gather for SLURM job arrays
deepfri-scale split   --input proteins.fasta --shards 8 --output-dir shards/
deepfri-scale annotate --input shards/shard_001.fasta --output results/shard_001/
deepfri-scale merge   --input-dir results/ --output merged.tsv

# Model management
deepfri-scale export-model --format onnx [--quantize int8]

# Monitoring
deepfri-scale status  --output results/
deepfri-scale resume  --output results/
```

**Key design principles** [Source: security]:
- Auto-detect GPU; auto-tune batch sizes at startup
- `--output dir/` creates directory, writes all outputs there, no filename guessing
- `--resume` auto-detects prior progress from SQLite checkpoint
- No model config JSON required — models auto-downloaded to `~/.deepfri-scale/models/` on first run
- Every option explained in `--help` with example values and sensible defaults

### 5.2 Hardware Auto-Detection and Startup Messaging [Source: maintainability]

At startup, the tool detects hardware and configures itself, printing actionable information:

```
[deepfri-scale] Hardware: 8 CPUs, NVIDIA RTX 3090 (24 GB) — CUDA 12.1
[deepfri-scale] Mode:     FP16 ONNX Runtime (CUDAExecutionProvider)
[deepfri-scale] Throughput estimate: ~350 prot/min (GCN), ~800 prot/min (CNN)
[deepfri-scale] 200K proteins → estimated completion in ~58 min

[deepfri-scale] Databases: AlphaFold DB ✓  ESMFold Atlas ✓  PDB ✓
```

**Laptop / CPU-only warning** (triggered when no GPU + input >10K proteins) [Source: critical-review]:
```
[WARNING] CPU-only mode detected with 200,000 proteins.
          Estimated runtime: ~15 hours.
          For testing, consider: --sample 1000
          For full runs, consider HPC or cloud (AWS spot).
          Continue anyway? [y/N]
```

### 5.3 Progress Display [Source: performance]

Rich multi-stage progress display designed for biologists:

```
DeepFRI-scale v1.0.0 | UHGP annotation
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
[1/4] Structure search   ████████████░░░░ 75% | 150K/200K | 12 min remaining
      ├─ PDB hits:         18,432  ( 9.2%)
      ├─ AlphaFold hits:  108,221  (54.1%)
      ├─ ESMFold hits:     23,347  (11.7%)
      ├─ ESM-2 pseudo:     12,100  ( 6.1%)
      └─ Sequence-only:    37,900  (19.0%)  ← active

[2/4] GCN/CNN inference ████████░░░░░░░░ 50% | 100K/200K | 22 min remaining
[3/4] GradCAM saliency   waiting...
[4/4] Results export     waiting...

Estimated completion: 14:23
```

### 5.4 Output Format

**TSV output** with EggNOG-mapper-compatible column ordering: DeepFRI-specific columns are placed **after** all standard EggNOG-mapper columns. Existing downstream scripts that select columns by name or positional index continue to work unchanged. [Source: maintainability]

```tsv
# Standard EggNOG columns (positions preserved)
protein_id  seed_eggnog_ortholog  evalue  score  eggnog_ogs
max_annot_lvl  cog_category  description  preferred_name
go_terms  ec  kegg_ko  kegg_pathway  ...

# DeepFRI-specific columns (appended)
deepfri_go_terms  deepfri_scores  branch  structure_source
seq_id_to_template  tm_score_to_template  plddt  tier
evidence_summary
```

**`evidence_summary` column** [Source: maintainability]: A single human-readable field consolidating all evidence for biologist-friendly interpretation without requiring documentation:
```
GCN|AlphaFold(seq_id=32.4%,tm=0.73,plddt=91.2)|GO:0003824(0.87,residues:C45,D102,H204)
```
Format: `branch|structure_source(seq_id,tm_score,plddt)|top_go_term(score,saliency_residues)`

**`run_manifest.json`** in the output directory [Source: security]:
```json
{
  "deepfri_scale_version": "1.0.0",
  "models": { "gcn": { "sha256": "...", "source": "..." } },
  "databases": { "alphafold": { "version": "2023-11", "sha256": "..." } },
  "input_fasta_sha256": "...",
  "invocation": "deepfri-scale annotate --input ...",
  "tier_distribution": { "0": 18432, "1": 108221, "2": 23347, "4": 12100, "5": 37900 },
  "created_at": "..."
}
```
Supports institutional audit requirements and scientific reproducibility.

### 5.5 Distribution

**Primary channel**: Bioconda [Source: maintainability]
```bash
conda install -c bioconda deepfri-scale
```
The target audience (microbiome researchers using HUMAnN3, QIIME2, Prokka) uses Bioconda as the primary installation mechanism.

**pip extras**:
```
pip install deepfri-scale           # base: ONNX Runtime CPU
pip install deepfri-scale[gpu]      # + ONNX Runtime GPU (CUDA)
pip install deepfri-scale[esm2]     # + ESM-2 embedding support
pip install deepfri-scale[all]      # all extras
```

**Container distribution**:
- Docker: CPU and GPU variants (multi-stage build; minimal final image)
- Singularity/Apptainer `.def` file for HPC environments without Docker daemon

### 5.6 Database Download Profiles [Source: performance + critical-review]

```bash
# Minimal profile (~85 GB): AFDB representative subset + PDB
deepfri-scale setup --profile minimal

# Full profile (~315 GB): full AFDB + ESMFold Atlas + PDB
deepfri-scale setup --profile full

# Selective subset (custom)
deepfri-scale setup --databases alphafold pdb
deepfri-scale setup --databases esmfold_atlas

# All downloads verified with SHA-256 checksums automatically
```

---

## 6. Testing and Validation

### 6.1 Test Pyramid

**Unit tests** (no model required; `BatchedPredictor.predict_batch` is mocked):
- `test_contact_map.py`: ContactMap loading and transfer from `.pdb`, `.pdb.gz`, `.npz`; invalid/edge-case inputs
- `test_batch.py`: `BucketedBatcher` correctness, bucket boundary conditions, NaN detection in padded positions, batch size calibration per GPU tier
- `test_seq_features.py`: one-hot encoding, ESM-2 embedding cache loading, length truncation behavior
- `test_resolver.py`: `TieredResolver` fallback logic; `CachedResolver` cache hit/miss; identity + TM-score threshold gating; tier label assignment
- `test_checkpoint.py`: SQLite checkpoint write/read; resume detection; partial run recovery
- `test_writers.py`: TSV streaming writes; EggNOG column ordering; `evidence_summary` field format; `run_manifest.json` contents
- `test_hardware.py`: batch size auto-calibration per detected VRAM tier

**Integration tests** (with real ONNX model; small fixture FASTA):
- `test_onnx_parity.py`: ONNX vs. TF predictions differ by <1e-4 on 4 reference proteins from `examples/`
- `test_tiered_resolver_integration.py`: end-to-end resolution through mock AFDB/ESMFold Atlas FoldComp databases
- `test_eggnog_filter.py`: Stage 0 pre-filter correctly partitions input; merge produces complete output with no duplicates

**E2E tests**:
- `test_e2e_200protein.py`: 200-protein UHGP subset runs to completion; produces correct TSV columns; all five structure tiers exercised; runtime <60 s on CPU
- `test_eggnog_compat.py`: a mock downstream EggNOG processing script reads DeepFRI-scale output unchanged — validates backward-compatible column ordering [Source: maintainability]

**Test data management**: `tests/fixtures/` contains the 4 example proteins from `examples/` plus a 200-protein UHGP subset for integration tests. Large model files excluded from fixtures; unit and integration tests mock `predict_batch`.

### 6.2 Snapshot and Regression Testing

**10-protein snapshot test** (`test_prediction_snapshots.py`) [Source: maintainability]: Stores expected per-GO-term scores for 10 reference proteins. Fails if any score changes by >0.01. Guards against accidental model changes.

**Round-trip validation** [Source: performance]: Spearman correlation between deepfri-scale predictions and original DeepFRI predictions must be >0.95 on the full `examples/` set. Validates that the ONNX conversion and pipeline refactoring have not degraded accuracy.

### 6.3 Biological Validation

**Benchmark datasets**:
- CAFA5 test proteins with experimental GO annotations
- Swiss-Prot gut microbiome holdout set (~1,000 proteins with experimental annotations)
- UHGG dataset with experimentally validated phenotype associations

**Metrics**:
- Per-ontology Fmax (MF, BP, CC separately) — primary accuracy metric
- AU-PRC per ontology
- Structure-source stratified accuracy: separate Fmax for each structure tier (GCN-PDB, GCN-AFDB, GCN-ESMFold, GCN-ESM2-pseudo, CNN)
- Calibration curve: predicted score vs. fraction of true positives (monotone relationship expected)
- Concordance with EggNOG-mapper on proteins with EggNOG hits (biological coherence check)

**Contact map transfer fidelity benchmark** [Source: performance]: Take 500 proteins with known PDB structures; simulate pipeline without their structures; measure contact precision at L/5 contacts for transferred maps vs. true experimental maps. Report per identity bin (20–25%, 25–30%, 30–40%, 40–50%). This benchmark feeds directly into the identity threshold calibration.

### 6.4 INT8 Validation Gate (Required Before Enabling)

Per §4.5: measure per-ontology AU-PRC and Fmax on a UHGP-representative calibration set. Accept INT8 only if degradation ≤1% for all three ontologies. Document per-ontology results in a validation report committed alongside the quantized model.

### 6.5 GradCAM Validation

Cross-reference top-20 residues from each GradCAM saliency map against:
- UniProt active site annotations
- Catalytic Site Atlas (CSA) residue annotations
- Metal-binding residues from PDB

Report recall@20 for known functional residues. Document that GradCAM saliency has been validated against ground truth before making interpretability claims in publications or documentation. [Source: critical-review + maintainability]

### 6.6 CI/CD Pipeline (GitHub Actions)

Runs on every PR:
- Snapshot test on 5 example proteins — **fail** if predictions differ from reference by >0.01
- ONNX parity test on 4 reference proteins — **fail** if max absolute difference exceeds 1e-4
- E2E test on 200-protein fixture — **fail** if runtime exceeds 2× baseline on standard CI runner
- Performance regression: **fail** if throughput on standard GPU drops below 100 proteins/min

---

## 7. Integration and Extensibility

### 7.1 Workflow Integration

**Snakemake module** with split/gather logic for cluster parallelism [Source: maintainability + performance]:
```python
rule deepfri_scale_annotate:
    input:  fasta="proteins/{sample}.fasta"
    output: tsv="results/{sample}/annotations.tsv"
    params:
        db_path=config["deepfri_scale_db_path"],
        profile=config.get("deepfri_scale_profile", "minimal")
    threads: 8
    shell:
        "deepfri-scale annotate --input {input.fasta} --output results/{wildcards.sample}/ "
        "--threads {threads} --db-path {params.db_path}"
```

**Nextflow DSL2 module** (nf-core-compatible with `versions.yml` output channel):
```nextflow
process DEEPFRI_SCALE_ANNOTATE {
    tag "$meta.id"
    label 'process_high'
    conda "bioconda::deepfri-scale=1.0.0"
    container "${ workflow.containerEngine == 'singularity' ? ... }"

    input:  tuple val(meta), path(fasta)
    output: tuple val(meta), path("*.tsv"), emit: annotations
            path "versions.yml",            emit: versions
}
```

### 7.2 HPC SLURM Job Array Support [Source: performance]

The `split / annotate / merge` CLI subcommands enable embarrassingly parallel execution on SLURM/PBS without external orchestration:

```bash
# Step 1: Split on login node
deepfri-scale split --input uhgp_proteins.fasta --shards 64 --output-dir shards/

# Step 2: SLURM job array (each task independently annotates one shard)
sbatch --array=1-64 --gres=gpu:1 --time=01:00:00 \
    deepfri_annotate_shard.sh     # invokes: deepfri-scale annotate --input shards/shard_$SLURM_ARRAY_TASK_ID.fasta ...

# Step 3: Merge on login node
deepfri-scale merge --input-dir results/ --output final_annotations.tsv
```

### 7.3 Downstream Tool Integration

**EggNOG-mapper** (primary): EggNOG-compatible column ordering (§5.4); EggNOG-mapper can be used as Stage 0 pre-filter or as downstream comparison. Specific join scripts provided in `scripts/eggnog_join.py`. [Source: security + maintainability]

**Additional pipeline targets**: HUMAnN3 (functional profiling), Prokka/Bakta GFF3 (gene annotation merge via `scripts/gff3_merge.py`), MEGAN6 (taxonomic/functional binning), Anvio (metagenomics visualization), topGO/clusterProfiler (R-based GO enrichment).

**UHGP cluster annotation transfer** [Source: security]: If a UHGP cluster representative protein is annotated, all cluster members can receive the same GO terms at a configurable reduced confidence factor (default: score × 0.7). Enabled via `--cluster-transfer`. This multiplies annotation coverage without additional inference cost and is particularly useful for the UHGP-100 clustered catalogue.

### 7.4 PPI Extension Architecture (v2 Roadmap)

Architecture provisions for protein-protein interaction prediction — **not implemented in v1** [Source: critical-review]:

```python
@dataclass
class ProteinGraph:
    protein_ids: list[str]
    embeddings: np.ndarray        # shape: (N, 512) — MeanPooling output

@dataclass
class ProteinComplexGraph:
    protein_ids: list[str]
    embeddings: np.ndarray
    chain_assignments: dict[str, int]
    interface_mask: np.ndarray    # residues at chain interfaces
```

The named tensor dict input interface (`{'cmap': A, 'seq': S}`) supports adding PPI interaction evidence by adding `'ppi': P` — no interface change required. [Source: maintainability]

The 512-dim MeanPooling embedding (before Dense layers) is the natural attachment point for a second-level GCN operating on a protein-protein graph, reusing trained `StructureEncoder` weights as frozen node features. [Source: performance]

### 7.5 What NOT to Build in v1 [Source: critical-review]

Explicit scope boundaries to prevent engineering waste:

| Item | Rationale |
|------|-----------|
| **Web API / REST service** | Target users are bioinformaticians running local pipelines; deployment, auth, rate-limiting not warranted until validated user demand |
| **Training pipeline** | Model training is out of scope; use pre-trained DeepFRI weights |
| **De novo ESMFold for all 200K proteins** | Too slow as a default path; ESMFold Atlas + AFDB cover >80% of UHGP proteins |
| **PPI prediction in v1** | Architecture provisions included; actual implementation requires interaction training data and separate biological validation |
| **Automatic database updates** | Versioned snapshots with SHA-256 checksums are sufficient; live update infrastructure is not warranted |

---

## 8. Implementation Roadmap

### Phase 0: Pre-Implementation Validation (2 weeks)
- [ ] 1K-protein pilot (§2.1) — produces empirical hit rates and runtime profiles
- [ ] Build vs. extend decision using §1.2 criteria
- [ ] Contact map transfer fidelity benchmark on 500 gold-standard pairs (§4.9, benchmark 4)
- [ ] Pilot outputs committed to `research/validation-pilot/` before Phase 1 begins

### Phase 1: Core Infrastructure (2 weeks)
- [ ] Module skeleton with Protocol interfaces, ContactMap dataclass
- [ ] TF → ONNX conversion + parity validation script
- [ ] `BucketedBatcher` with unit tests
- [ ] SQLite checkpoint manager with unit tests
- [ ] Streaming TSV/Parquet writers with unit tests
- [ ] Hardware auto-detection and batch size calibration

### Phase 2: Structure Acquisition (2 weeks)
- [ ] FoldComp database download and indexing pipeline
- [ ] MMseqs2 search pipeline (Tiers 0–2)
- [ ] `TieredResolver` with `CachedResolver` (Decorator)
- [ ] `ESM2AttentionResolver` (Tier 4) with ~0.1 s/protein benchmark
- [ ] TM-score validation gate for Tiers 0–2
- [ ] Integration tests for the full tiered resolver

### Phase 3: Pipeline Orchestrator (1 week)
- [ ] End-to-end streaming pipeline with incremental writes
- [ ] `multiprocessing` structure retrieval pool (bypasses Python GIL)
- [ ] Rich progress display
- [ ] EggNOG Stage 0 pre-filter integration (optional path)
- [ ] `run_manifest.json` generation

### Phase 4: CLI and Packaging (1 week)
- [ ] Click CLI: `setup`, `annotate`, `split`, `merge`, `status`, `resume`
- [ ] Hardware auto-detection startup messaging and laptop warning
- [ ] Docker CPU + GPU images (multi-stage build)
- [ ] Singularity `.def` file
- [ ] Bioconda recipe
- [ ] Database download profiles (minimal / full / selective)

### Phase 5: Validation and Benchmarking (2 weeks)
- [ ] E2E regression test on 200-protein fixture
- [ ] 10-protein snapshot tests
- [ ] Spearman correlation >0.95 round-trip validation
- [ ] Biological validation: per-ontology Fmax, structure-source stratified, calibration curve
- [ ] Missing benchmarks (§4.9): UHGP hit rate, transfer fidelity per identity bin
- [ ] GradCAM active site recall validation
- [ ] INT8 quantization gate on UHGP calibration set (if enabling)
- [ ] CI/CD regression pipeline (GitHub Actions)

### Phase 6: Optional Enhancements
- [ ] ESM-2 embedding plugin (`[esm2]` extra) with offline preprocessing script
- [ ] TensorRT compilation support (`--tensorrt` flag)
- [ ] MeanPooling replacement + per-ontology Fmax revalidation on CAFA5
- [ ] SLURM job array `deepfri-scale split/merge` end-to-end CI test
- [ ] PPI dataclass skeleton (architecture only; no training)
