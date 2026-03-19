# Merged Plan: Scalable DeepFRI for Metagenomics-Scale Protein Function Prediction

## Debate Summary and Dimension Comparison

This merged plan synthesizes the best elements from four independently generated plans, each with a different focus: **critical-review** (risk assessment), **maintainability** (modularity and interfaces), **performance** (throughput and optimization), and **security** (integrity and confidentiality). The merge was produced through a structured adversarial debate with competing advocates.

### Comparison Table: Winner Per Dimension

| Dimension | Weight | Winner | Justification |
|-----------|--------|--------|---------------|
| Architecture and Scalability | 3 | **Maintainability + Critical-Review** (COMPLEMENTARY) | Maintainability provides the best typed interfaces (Protocol-based StructureResolver, InferenceEngine, ContactMapStore). Critical-review provides the most honest assessment of the tiered architecture's limitations and the ESM-2 MLP alternative. Combined: strong architecture with eyes-open risk awareness. |
| ML Pipeline Optimization | 2 | **Performance** | Most detailed bottleneck analysis (I/O vs CPU vs GPU-memory breakdown), concrete GPU VRAM calculations, capacity planning from 1K to 4.7M proteins, ESM-2 upgrade path with quantified improvement. |
| Usability and Packaging | — | **Maintainability + Performance** (COMPLEMENTARY) | Maintainability has the best package structure and optional extras design. Performance adds `--max-memory`, `--chunk-size`, and laptop-friendly mode. Critical-review contributes the "warn when no structure DB" UX insight. |
| Testing and Validation | — | **Critical-Review + Performance** (COMPLEMENTARY) | Critical-review provides the most honest validation critique (CAFA doesn't represent metagenomics, concordance ≠ accuracy). Performance adds missing benchmarks table (contact map transfer accuracy vs identity, ESM-2 vs LSTM). |
| Integration and Extensibility | — | **Maintainability** | Best Protocol-based plugin architecture, entry-point system for structure backends, reusable standalone components (ContactMapStore, dynamic batcher, GO utilities). |
| Security and Integrity | — | **Security** | Only plan addressing model file integrity, clinical data confidentiality, supply chain security, audit trails. Essential for production deployment. |

### Disagreement Classification

| Topic | Type | Resolution |
|-------|------|------------|
| Throughput estimates (laptop) | GENUINE TRADE-OFF | Use performance plan's 44-hour baseline with critical-review's warning that real-world may be 2-3x slower. Provide both optimistic and realistic estimates. |
| Structural coverage (30-50% vs 60-80%) | GENUINE TRADE-OFF | Report range of 30-60% depending on organism novelty. Be transparent about uncertainty. |
| PPI extension point | ARBITRARY DIVERGENCE | Keep minimal abstraction (maintainability's ContactMap dataclass) without building full plugin system (YAGNI per critical-review). |
| Module structure (flat vs nested) | ARBITRARY DIVERGENCE | Use maintainability's nested structure — clearer boundaries at modest complexity cost. |
| Security measures | COMPLEMENTARY | Adopt security plan's measures (checksums, input validation, audit trail) into any architecture. |
| CNN fallback quality | COMPLEMENTARY | Include critical-review's ESM-2 MLP proposal as a Phase 2 upgrade to address CNN accuracy gap. |
| Sequence identity threshold (30% vs 50%) | GENUINE TRADE-OFF | Use graduated thresholds with confidence flags: ≥50% = high confidence, 30-50% = medium with flag, <30% = CNN fallback. |

---

## Executive Summary

This plan transforms DeepFRI from a single-protein analysis tool into a production-grade metagenomics annotation engine capable of processing 200K+ proteins from the UHGP catalog. The architecture implements a tiered structure resolution strategy feeding into optimized ONNX batch inference, wrapped in a modular Python package with protocol-based interfaces, security-hardened model loading, and multi-format output for bioinformatics workflow integration.

**Key design principles:**
1. Every architecture decision considers both laptop (no GPU) and HPC (multi-GPU) targets
2. Structure prediction alternatives address the metagenomics scale constraint (200K+ proteins)
3. CLI is simple enough for biologists without ML expertise
4. Interpretability provides biological explanations, not just scores
5. Performance targets are quantified (time, memory, throughput)

**Honest assessment:** This is primarily a packaging and engineering effort around an existing model with known accuracy limitations, applied to a domain (novel metagenomic proteins) where those limitations are hardest to detect because ground truth is scarce. The plan succeeds at delivering a usable tool; whether predictions are biologically meaningful depends on factors outside engineering scope. [Source: critical-review]

---

## 1. Architecture: Tiered Structure Resolution

### 1.1 The Structure Gap Problem

DeepFRI's GCN requires protein contact maps derived from 3D structures. The UHGP catalog contains ~200K proteins, mostly from uncultured gut microbes with no experimental structures. At metagenomics scale, only 30-60% of query proteins typically find usable structural homologs in databases (PDB, AlphaFold DB, ESMAtlas) — the exact coverage depends on organism novelty and database scope. [Source: critical-review + performance]

### 1.2 Tiered Resolution Strategy

The structure resolver implements a priority cascade, halting at the first successful match:

| Tier | Source | Method | Expected Coverage | Confidence |
|------|--------|--------|-------------------|------------|
| 1 | AlphaFold DB / ESMAtlas (via FoldComp) | Direct lookup by ID or MMseqs2 search ≥50% identity | ~30-50% of UHGP | High |
| 2 | Homology search (30-50% identity) | MMseqs2 → PyOpal alignment → transfer contact map | ~10-20% additional | Medium (flagged) |
| 2.5 | ESMFold on-the-fly prediction (GPU only) | Single-sequence structure prediction, pLDDT ≥ 50 | Variable | Medium |
| 3 | Sequence-only fallback | CNN branch (Phase 1) → ESM-2 MLP (Phase 2) | 100% remainder | Lower |

**Graduated identity thresholds** (addressing the arbitrary-threshold critique):
- ≥50% identity → high-confidence GCN prediction
- 30-50% identity → GCN prediction with lower confidence flag in output
- <30% identity → fall back to CNN/sequence-only

**pLDDT quality gating** for predicted structures: reject structures with mean pLDDT < 50 (ESMFold) or pLDDT < 70 (AlphaFold DB) rather than feeding low-quality contact maps to the GCN. [Source: performance + security]

### 1.3 Decision Logic

```
for each protein:
    hit = mmseqs2_search(protein, foldcomp_databases)
    if hit.identity >= 0.50 and hit.plddt >= 70:
        predict_gcn(align_contact_map(hit))           # Tier 1 (high confidence)
    elif hit.identity >= 0.30 and hit.coverage >= 0.70:
        predict_gcn(align_contact_map(hit), flag=True) # Tier 2 (medium, flagged)
    elif gpu_available and len(protein) <= 1024:
        structure = esmfold_predict(protein)
        if structure.plddt >= 50:
            predict_gcn(structure_to_cmap(structure))  # Tier 2.5
        else:
            predict_sequence_only(protein)             # Tier 3
    else:
        predict_sequence_only(protein)                 # Tier 3
```

### 1.4 Module Interface [Source: maintainability]

```python
@dataclass
class StructureResult:
    protein_id: str
    contact_map: Optional[np.ndarray]  # None if sequence-only
    sequence: str
    resolution_tier: int               # 1-4
    source_db: str
    template_id: Optional[str]
    sequence_identity: Optional[float]
    alignment_coverage: Optional[float]
    plddt_score: Optional[float]       # Quality gate metric

class StructureResolver(Protocol):
    def resolve(self, protein_id: str, sequence: str) -> StructureResult: ...
    def resolve_batch(self, proteins: List[Tuple[str, str]]) -> Iterator[StructureResult]: ...
```

**Extensibility:** New structure databases (e.g., future ESM3 predictions) require implementing one class and inserting it in the tier list. The `StructureResult` dataclass decouples resolution from downstream prediction. External tool invocations (MMseqs2, PyOpal) are wrapped behind a `StructureSearchBackend` protocol, allowing substitution (e.g., DIAMOND as alternative). [Source: maintainability]

### 1.5 Contact Map Transfer Implementation [Source: security]

For Tier 2 proteins:
1. Align query to template using MMseqs2 alignment coordinates
2. Load template contact map (C-alpha distance matrix from `.npz`)
3. Extract aligned columns from the template distance matrix
4. For inserted residues (gaps in template), interpolate from neighboring contacts
5. Threshold at `cmap_thresh=10.0` (matching DeepFRI's default)
6. **Validate matrix dimensions against sequence length** — reject inputs where L > 5000 [Source: security]

### 1.6 Domain-Level Structure Assembly [Source: performance]

For multi-domain proteins where no full-length homolog exists:
- Split query into domains using domain boundary prediction (e.g., Pfam HMM hits)
- Search for structural homologs per domain
- Assemble contact maps from domain-level hits with inter-domain contacts set to zero
- This is an approximation but captures intra-domain functional features that drive most GO predictions

### 1.7 Critical Risks

| Risk | Severity | Likelihood | Mitigation |
|------|----------|------------|------------|
| CNN fallback accuracy too low (Fmax 0.525 vs 0.657) | High | High | Phase 2: ESM-2 MLP alternative; transparent evidence_type reporting |
| ESMFold Tier 2.5 unavailable on laptops | Medium | Certain | Design so Tier 2.5 is optional; don't promise structure-based quality without GPU |
| Contact map transfer quality degrades below 30% identity | Medium | High | Graduated thresholds with confidence flags |
| Predicted structures (AFDB/ESMAtlas) have variable quality | Medium | Medium | pLDDT-based gating; reject below threshold |
| Structure reuse via clustering assumes conservation | Medium | Medium | Validate on subset before scaling |

[Source: critical-review risk table]

---

## 2. Storage Strategy

### 2.1 FoldComp as Primary Storage Format

| Database | Size (FoldComp) | Coverage | Quality |
|----------|-----------------|----------|---------|
| PDB Experimental | ~5 GB | 200K+ chains | Gold standard |
| AlphaFold DB SwissProt | 2.9 GB | 542K proteins | High (mean pLDDT >80) |
| ESMAtlas High-Quality | 114 GB | 37M metagenomic proteins | Moderate (filtered pLDDT >70) |
| AlphaFold DB TrEMBL | 1.1 TB | 214M proteins | Variable |

**Recommendation:** Ship with SwissProt + ESMAtlas HQ (~117 GB) as default. TrEMBL as optional download. Minimal mode with Swiss-Prot only (~3 GB) for laptops. [Source: performance]

### 2.2 Contact Map Cache [Source: maintainability]

```python
class ContactMapStore:
    """Memory-mapped contact map store with LRU eviction."""
    def __init__(self, cache_dir: Path, max_memory_gb: float = 2.0): ...
    def get(self, protein_id: str) -> Optional[np.ndarray]: ...
    def put(self, protein_id: str, cmap: np.ndarray) -> None: ...
```

- Contact maps stored as memory-mapped sparse matrices (CSR format)
- Typical 300-residue protein: ~18 KB sparse vs ~360 KB dense
- 200K proteins x 18 KB = ~3.6 GB sparse storage, fits in RAM
- Contact maps computed once during structure resolution and persisted to disk; subsequent runs skip resolution entirely
- **Cache invalidation:** Keyed by (database_id, chain_id, cmap_thresh) [Source: critical-review]

### 2.3 Storage Budget [Source: security]

| Item | Size | Notes |
|------|------|-------|
| Pre-trained ONNX models (4 ontologies x 2 modes) | ~2 GB | Download once, SHA-256 verified |
| MMseqs2 structure index | ~8 GB | AFDB clustered at 30% |
| Contact map cache (200K proteins) | ~4-10 GB | Sparse compressed `.npz` |
| Intermediate results | ~2 GB | Predictions + embeddings |
| Output files | ~500 MB | TSV + JSON |
| **Total (minimal)** | **~20 GB** | SwissProt only |
| **Total (standard)** | **~130 GB** | + ESMAtlas HQ |

---

## 3. Inference Optimization

### 3.1 ONNX Runtime Conversion

Convert TensorFlow/Keras models to ONNX format (following Metagenomic-DeepFRI's proven approach):
- **CPU speedup:** 2-5x over TensorFlow via operator fusion, memory planning, MKL/OpenBLAS
- **GPU speedup:** 3-8x via CUDA execution provider with TensorRT optimization
- **Quantization:** INT8 dynamic quantization for CPU-only execution with <1% accuracy loss
- **Model size:** ~40 MB per ontology (ONNX) vs ~50 MB (TF)

**ONNX conversion risk:** DeepFRI's custom GConv layers (MultiGraphConv, GraphConv in layers.py) may not convert cleanly. Mitigation: maintain a TensorFlow fallback engine using `tf.function` tracing. Both engines implement the same `InferenceEngine` protocol. [Source: maintainability]

### 3.2 Inference Engine Interface [Source: maintainability]

```python
class InferenceEngine(Protocol):
    def predict_batch(
        self,
        contact_maps: List[np.ndarray],
        sequences: List[str],
        ontology: str,
    ) -> np.ndarray: ...  # shape: (batch_size, num_go_terms)
```

### 3.3 Dynamic Batching Strategy [Source: performance]

**Length-bucketed batching** to minimize padding waste:
1. Sort proteins by sequence length
2. Group into length buckets (0-200, 200-500, 500-1000, 1000+)
3. Pad within buckets to max length in each batch
4. Batch sizes tuned per hardware:

| Hardware | Batch Size (<500 res) | Batch Size (500-1000) | Batch Size (>1000) |
|----------|----------------------|----------------------|-------------------|
| CPU (laptop) | 8-16 | 2-4 | 1 |
| GPU (8 GB VRAM) | 32-64 | 8-16 | 1-4 |
| GPU (A100, 40 GB) | 128-256 | 32-64 | 8-16 |

5. **Async data loading:** Producer-consumer pattern — one thread prepares contact maps while another runs inference [Source: performance]

**Batching is in the orchestrator, not the engine.** The inference engine accepts a single pre-padded batch, allowing the batching strategy to evolve independently. [Source: maintainability]

### 3.4 Parallel Ontology Prediction [Source: performance]

DeepFRI runs separate models for MF, BP, CC, and EC:
- On multi-GPU: one ontology per GPU
- On single GPU: sequential with overlapped data loading
- On CPU: process all four ontologies per protein before moving to next (cache-friendly)
- **Memory-constrained environments:** Process ontologies sequentially to stay within RAM limits [Source: critical-review]

### 3.5 Memory Management

- Cap maximum sequence length at 1500 residues (covers >99% of UHGP proteins)
- Proteins exceeding cap: process individually with sliding window
- Use memory-mapped contact map store to avoid loading all maps simultaneously
- `--max-memory` flag auto-adjusts batch size [Source: performance]

**GPU memory ceiling calculations** [Source: performance]:
- Adjacency matrices: batch_size x L x L x 4 bytes
- Feature matrices: batch_size x L x 1024 x 4 bytes
- Model weights + activations: ~200 MB per ontology
- Example: batch=32, L=500 → ~300 MB total — well within modern GPU capacity
- For L>1000: batch_size must drop to 1-4 to stay within 8 GB VRAM

### 3.6 Checkpoint and Resume [Source: maintainability]

The batch orchestrator writes progress to a JSON checkpoint file after each batch:
```json
{"completed": 45000, "total": 200000, "last_batch_id": 562, "elapsed_sec": 12400}
```
On restart, already-predicted proteins are skipped. Critical for laptop users who may need to pause and resume.

### 3.7 Streaming Output [Source: security]

Replace accumulating all results in memory with streaming writes:
- Write predictions incrementally in batches of 1000
- Use TSV for streaming (not JSON, which requires complete structure)
- Checkpoint progress for restartability
- `--skip-matrix` flag reduces I/O by ~50 MB per ontology per run [Source: performance]

### 3.8 Performance Targets

**Realistic estimates** incorporating critical-review's corrections:

| Configuration | Hardware | Throughput (GCN) | 200K Proteins | Peak Memory |
|---------------|----------|------------------|---------------|-------------|
| Minimal (CPU) | 8-core laptop, 16 GB RAM | ~30-50 proteins/min | 3-5 days | 4-8 GB |
| Standard (CPU) | 32-core workstation, 64 GB | ~200 proteins/min | 12-17 hours | 16 GB |
| Full (GPU) | 1x A100/V100, 32+ GB RAM | ~1,500 proteins/min | 2-3 hours | 4 GB VRAM + 16 GB RAM |
| HPC (multi-GPU) | 4x A100 | ~5,000 proteins/min | 30-40 minutes | 16 GB VRAM + 64 GB RAM |

CNN-only (sequence fallback) is ~3-5x faster than GCN across all configurations. [Source: performance]

**Laptop mitigation:** Provide `--representatives-only` mode that annotates UHGP-50 cluster representatives and propagates annotations to cluster members. Reduces 200K to ~10-20K proteins, completing in ~8-16 hours on laptop. [Source: critical-review]

### 3.9 Capacity Planning [Source: performance]

| Scale | Proteins | Laptop (CPU) | Workstation (GPU) | HPC (20 nodes) |
|-------|----------|--------------|-------------------|-----------------|
| Small | 1K | 15-30 min | 2 min | <1 min |
| Medium | 10K | 3.5-7 hr | 15 min | 2 min |
| UHGP target | 200K | 3-5 days | 2-3 hr | 10-15 min |
| Large metagenome | 1M | 2-4 weeks | 15-25 hr | 1-2 hr |
| Full UHGP-50 | 4.7M | Infeasible on laptop | 3-5 days | 5-10 hr |

### 3.10 Bottleneck Analysis [Source: performance]

| Bottleneck | Type | Impact | Mitigation |
|------------|------|--------|------------|
| GCN sparse matrix multiplication | CPU-bound | Dominates wall time on CPU | ONNX Runtime with MKL/OpenBLAS |
| MMseqs2 database search | I/O-bound on HDD, CPU-bound on SSD | Can be 3-5x slower on HDD | Recommend SSD/NVMe; `--preload-db` flag |
| FoldComp decompression | Negligible (~6ms/protein) | Non-issue | — |
| Contact map padding waste | Memory | Large proteins waste batch memory | Length-bucketed batching |
| Python GIL | CPU-bound | Limits true parallelism | Multiprocessing for contact map computation; GIL-free in inference (ONNX native) |

---

## 4. CLI and Packaging Design

### 4.1 Design Philosophy

Target user mental model: "I have a FASTA file. I want GO annotations. One command." [Source: maintainability]

### 4.2 Package Structure [Source: maintainability]

```
deepfri-meta/
├── pyproject.toml            # PEP 621, build via hatchling
├── src/
│   └── deepfri_meta/
│       ├── __init__.py
│       ├── cli.py              # Click-based CLI
│       ├── config.py           # Runtime configuration dataclass
│       ├── resolve/            # Structure resolution module
│       │   ├── __init__.py
│       │   ├── protocols.py    # StructureResolver protocol
│       │   ├── foldcomp.py     # FoldComp DB lookup
│       │   ├── homology.py     # MMseqs2 + PyOpal search
│       │   └── cache.py        # Contact map cache
│       ├── inference/          # Prediction engine module
│       │   ├── __init__.py
│       │   ├── protocols.py    # InferenceEngine protocol
│       │   ├── onnx_engine.py  # ONNX Runtime backend (primary)
│       │   ├── tf_engine.py    # TensorFlow fallback (legacy)
│       │   └── batch.py        # Dynamic batching logic
│       ├── interpret/          # Interpretability module
│       │   ├── __init__.py
│       │   ├── gradcam.py      # GradCAM saliency
│       │   ├── consensus.py    # Multi-method consensus
│       │   └── report.py       # Human-readable reports
│       ├── output/             # Output formatting module
│       │   ├── __init__.py
│       │   ├── writers.py      # TSV, JSON, GFF3, GAF writers
│       │   └── integration.py  # EggNOG merge, pipeline hooks
│       ├── security/           # Security module [Source: security]
│       │   ├── __init__.py
│       │   ├── checksums.py    # Model + data integrity verification
│       │   ├── validation.py   # Input validation and limits
│       │   └── manifest.py     # Run audit trail
│       ├── orchestrator.py     # Batch pipeline coordinator
│       └── models/             # Model management
│           ├── __init__.py
│           └── registry.py     # Model download, versioning, checksum verification
├── tests/
│   ├── unit/
│   ├── integration/
│   └── benchmarks/
└── configs/
    └── default.yaml
```

### 4.3 Installation

```bash
# Basic install (CPU-only, sequence-only capable)
pip install deepfri-meta

# With GPU support
pip install deepfri-meta[gpu]

# With full structure resolution
pip install deepfri-meta[structures]

# With ESMFold for on-the-fly structure prediction
pip install deepfri-meta[esmfold]

# With interpretability visualization
pip install deepfri-meta[interpret]

# Everything
pip install deepfri-meta[all]
```

Optional extras isolate heavy dependencies:
- **Base:** onnxruntime, biopython, numpy, click, tqdm
- **[gpu]:** onnxruntime-gpu (replaces onnxruntime)
- **[structures]:** mmseqs2 (binary, auto-detected), foldcomp
- **[esmfold]:** torch, esm (GPU-only, explicitly documented)
- **[interpret]:** matplotlib (for saliency visualization)

Bioconda as secondary distribution channel — prioritize pip + Docker due to GPU dependency fragility. [Source: critical-review]

### 4.4 CLI Interface

```bash
# One-time setup: download models + default structure database
deepfri-meta setup --install-models --install-db afdb_swissprot
deepfri-meta setup --from-archive models.tar.gz  # Air-gapped installation [Source: critical-review]

# Minimal usage — just works
deepfri-meta annotate -i proteins.fasta -o results/

# With structure databases for better accuracy
deepfri-meta annotate -i proteins.fasta \
    -d ~/databases/afdb_swissprot.fcz \
    -d ~/databases/esmatlas_hq.fcz \
    --threads 8 \
    -o results/

# Laptop-friendly mode
deepfri-meta annotate -i proteins.fasta -o results/ \
    --max-memory 8G \
    --threads 4 \
    --representatives-only    # Annotate cluster reps, propagate

# GPU mode with interpretability
deepfri-meta annotate -i proteins.fasta -o results/ \
    --device cuda \
    --explain \
    --threads 16

# Specific ontologies
deepfri-meta annotate -i proteins.fasta --ont mf,bp -o results/

# Resume interrupted run
deepfri-meta annotate -i proteins.fasta -o results/ --resume

# Post-hoc interpretability for specific proteins
deepfri-meta explain results/ --proteins prot1,prot2 --saliency

# HPC: split and merge
deepfri-meta split -i uhgp_200k.fasta -n 20 -o chunks/
deepfri-meta merge -i results/chunk_*/predictions.tsv -o final.tsv
```

### 4.5 First-Run Experience [Source: maintainability + critical-review]

```
$ deepfri-meta annotate -i my_proteins.fasta -o results/
[INFO] No models found. Downloading DeepFRI ONNX models (v1.1, 450 MB)...
[INFO] Verifying model integrity (SHA-256)... OK
[INFO] ⚠ No structure database configured. Using sequence-only mode (CNN).
[INFO] ⚠ Sequence-only mode has lower accuracy (Fmax ~0.53 vs ~0.66).
[INFO] Tip: Install a structure DB for higher accuracy:
       deepfri-meta setup --install-db afdb_swissprot
[INFO] Processing 200,000 proteins across 4 ontologies...
[████████████████████░░░░░░░░░░] 67% | 134K/200K | ETA: 4h 12m | batch 1675/2500
```

The CLI **warns prominently** when no structure database is configured, including the quantified accuracy impact. [Source: critical-review]

### 4.6 Output Formats

**Primary output:** `results/predictions.tsv`

```
#protein_id  ontology  go_term      go_name                    score  calibrated  method  struct_source  identity  coverage  evidence_tier
UHGP_00001   MF        GO:0004553   hydrolase activity         0.92   0.85        GCN     alphafold_sp   0.78      0.95      tier1
UHGP_00001   BP        GO:0005975   carbohydrate metabolism    0.87   0.79        GCN     alphafold_sp   0.78      0.95      tier1
UHGP_00002   MF        GO:0003824   catalytic activity         0.65   0.52        CNN     sequence_only  -         -         tier3
```

**Additional outputs:**
- `results/summary.json` — run statistics, method breakdown, timing, tier counts
- `results/manifest.json` — reproducibility audit trail [Source: security]
- `results/interpretability/` — per-protein saliency (optional, with `--explain`)
- `results/predictions.gaf` — GAF 2.2 format for GO tools [Source: security]

**Start with TSV + JSON + GAF.** Add GFF3 and HTML only based on user demand to minimize maintenance burden. [Source: critical-review]

### 4.7 Model Distribution [Source: security]

- Host pre-trained models on Zenodo or Hugging Face Hub (with DOI for reproducibility)
- `deepfri-meta setup` downloads and verifies models via SHA-256 checksums
- Support air-gapped installation: `deepfri-meta setup --from-archive models.tar.gz`
- **Model registry** maps (model_version, ontology) → (ONNX_path, metadata, checksum)
- **Pin allowed custom objects** on model load: `MultiGraphConv`, `GraphConv`, `FuncPredictor`, `SumPooling`. Reject Lambda layers or unknown custom objects. [Source: security]

---

## 5. Interpretability: Making Predictions Biologically Meaningful

### 5.1 The Trust Problem

The "DeepFRI Demystified" paper (arXiv:2512.00642) demonstrates that GradCAM saliency maps often highlight structurally important residues rather than functionally important ones. In >50% of tested proteins, the model prioritized structural conservation over functional determinants. This is a fundamental credibility issue that better explanation methods cannot fully fix — they may just more accurately reveal the model's mistakes. [Source: critical-review]

### 5.2 Multi-Layer Interpretability Strategy

**Layer 1: Prediction Confidence Metadata** (always included, zero cost)
- Raw prediction score AND calibrated probability (Platt scaling / isotonic regression)
- Resolution tier (structure-based vs sequence-only)
- Template identity and coverage (for homology-derived structures)
- Model type used (GCN vs CNN)

This metadata alone tells a biologist: "This prediction was made using structure from a 65% identical template" vs "This is a sequence-only prediction" — immediately calibrating trust. [Source: maintainability]

**Layer 2: GO Term Context** (always included, negligible cost)
- Information content (IC) of the predicted term — IC > 8 is much more informative than IC < 3
- GO term depth in ontology (deeper = more specific)
- Flag generic/shallow terms (e.g., "protein binding" GO:0005515)
- Concordance flag with EggNOG/InterProScan (if available)

[Source: maintainability + critical-review]

**Layer 3: Residue-Level Saliency** (optional, `--explain` flag)
- GradCAM with top-k filtering: report only residues with saliency > 2σ from mean (addressing low-sparsity problem) [Source: performance]
- Cross-reference highlighted residues with known functional annotations:
  - UniProt feature annotations (active sites, binding sites, PTM sites) [Source: performance]
  - Pfam domain boundaries [Source: maintainability]
  - Conserved residues from MSA (if available)
- **Consensus saliency** across methods (GradCAM + Integrated Gradients) for high-value proteins
- Saliency entropy as trust signal: low entropy (concentrated) = higher trust, high entropy (diffuse) = flag for review [Source: security]

**Layer 4: Comparative Annotation** (post-processing)
- Map salient residues to known Pfam domains and InterPro annotations [Source: maintainability]
- If salient residues overlap with known catalytic/binding sites → "structurally corroborated"
- If outside any known domain → "novel — requires experimental validation" [Source: maintainability]
- When eggNOG/InterProScan results available: concordant, novel, or conflicting [Source: critical-review]

### 5.3 Interpretability Output Format [Source: performance + security]

```json
{
  "protein_id": "UHGP_00001",
  "prediction": {
    "go_term": "GO:0004553",
    "go_name": "hydrolase activity, hydrolyzing O-glycosyl compounds",
    "score": 0.92,
    "calibrated_probability": 0.85,
    "information_content": 7.2
  },
  "method": "GCN",
  "structural_evidence": {
    "template": "AF-Q9HYP4-F1",
    "identity": 0.78,
    "plddt": 92.3,
    "template_annotations": ["GO:0004553 (experimental)"]
  },
  "key_residues": [
    {"position": 197, "residue": "E", "saliency": 0.94, "known_feature": "catalytic glutamate (UniProt ACT_SITE)"},
    {"position": 315, "residue": "E", "saliency": 0.89, "known_feature": "catalytic glutamate (UniProt ACT_SITE)"}
  ],
  "domain_evidence": [
    {"pfam": "PF00150", "name": "Cellulase", "evalue": 1.2e-45, "associated_go": ["GO:0004553"]}
  ],
  "evidence_summary": "High-confidence prediction supported by structural homology (78% identity), catalytic residues match UniProt active sites, Pfam Cellulase domain strongly associated."
}
```

### 5.4 Performance Impact and Mitigation

- GradCAM adds ~30% overhead per protein
- Cross-referencing with UniProt/Pfam requires pre-loaded lookup tables (~2 GB RAM)
- **Bulk runs:** Interpretability is opt-in (`--explain`) — never compute expensive saliency maps by default
- **Selective mode:** Compute only for high-confidence predictions (score > threshold) by default; `--explain-all` overrides
- **Post-hoc mode:** `deepfri-meta explain results/ --proteins prot1,prot2` computes saliency after initial annotation, for specific proteins of interest [Source: maintainability]
- **Saliency runs through TF backend only** (not ONNX) since it's rare-path, not bulk-path [Source: maintainability]

### 5.5 Calibration Caveat [Source: critical-review]

Platt scaling requires ground-truth labels. For novel microbial proteins (the primary use case), there are no ground-truth GO annotations. Calibrating on well-annotated PDB proteins may not transfer to metagenomic proteins. Document this limitation explicitly. Report both raw score and calibrated probability so users can choose.

---

## 6. Integration with Bioinformatics Workflows

### 6.1 Standard Pipeline Position

```
Raw reads → Assembly (MEGAHIT) → ORF prediction (Prodigal) →
  ├── EggNOG-mapper (orthology-based annotation)
  ├── InterProScan (domain-based annotation)
  ├── deepfri-meta (structure-aware AI annotation)  ← NEW
  └── AMRFinderPlus (resistance genes)
→ Merge annotations → Functional profiling
```

### 6.2 Nextflow Module [Source: performance]

```nextflow
process DEEPFRI_PREDICT {
    container 'quay.io/biocontainers/deepfri-meta:1.0.0'
    cpus 8
    memory '16 GB'

    input:
    path proteins_fasta
    path structure_db

    output:
    path "results/predictions.tsv", emit: annotations
    path "results/summary.json",    emit: stats

    script:
    """
    deepfri-meta annotate \
      -i ${proteins_fasta} \
      -d ${structure_db} \
      -o results/ \
      --threads ${task.cpus}
    """
}
```

### 6.3 Snakemake Rule [Source: performance]

```python
rule deepfri_predict:
    input:
        fasta="proteins/{sample}.faa",
        db="databases/esmatlas_hq"
    output:
        tsv="annotations/{sample}.deepfri.tsv"
    threads: 8
    resources:
        mem_mb=16000
    shell:
        """
        deepfri-meta annotate \
          -i {input.fasta} \
          -d {input.db} \
          -o annotations/{wildcards.sample}_tmp/ \
          --threads {threads} && \
        mv annotations/{wildcards.sample}_tmp/predictions.tsv {output.tsv}
        """
```

### 6.4 Python API [Source: maintainability + security]

```python
from deepfri_meta import annotate_fasta

results = annotate_fasta("proteins.fasta", ontologies=["mf", "bp"], threads=8)
for prediction in results:
    print(prediction.protein_id, prediction.go_terms)
```

The output module produces structured Python objects first, then serializes. This enables programmatic use without parsing files. [Source: maintainability]

### 6.5 stdin/stdout Streaming [Source: maintainability]

```bash
prodigal -i contigs.fasta -a - | deepfri-meta annotate --stdin --format tsv > annotations.tsv
```

### 6.6 Container Support

```dockerfile
FROM python:3.10-slim
RUN pip install deepfri-meta[all]
RUN deepfri-meta setup --install-models
ENTRYPOINT ["deepfri-meta"]
```

- Docker and Singularity/Apptainer images with all dependencies
- **Container images signed with cosign/Sigstore** [Source: security]
- GPU-enabled variant with CUDA runtime
- **Note:** Container size will be 5-10 GB due to TF/ONNX + models. This is large by bioinformatics standards but necessary. [Source: critical-review]

### 6.7 Chunked Processing for Pipeline Compatibility [Source: performance]

- Support `--chunk-size N` to process FASTA files in chunks (default: 10,000 proteins)
- Each chunk produces a partial output file, merged at the end
- Enables Nextflow/Snakemake scatter-gather parallelism across nodes
- Exit codes: 0 (success), 1 (error), 2 (partial completion)

### 6.8 HPC Scaling [Source: performance]

```bash
# Split input into chunks, submit SLURM array job
deepfri-meta split -i uhgp_200k.fasta -n 20 -o chunks/

#SBATCH --array=0-19
#SBATCH --cpus-per-task=8
#SBATCH --gpus=1
#SBATCH --mem=32G
deepfri-meta annotate \
  -i chunks/chunk_${SLURM_ARRAY_TASK_ID}.fasta \
  -o results/chunk_${SLURM_ARRAY_TASK_ID}/ \
  --device cuda

# Merge results
deepfri-meta merge -i results/chunk_*/predictions.tsv -o final.tsv
```

Also provide generic chunking that works with SGE, PBS, and LSF — not just SLURM. [Source: critical-review]

### 6.9 EggNOG Concordance Report [Source: maintainability]

```bash
deepfri-meta merge --deepfri results.tsv --eggnog emapper.annotations -o merged.tsv
```

Concordance flags: `agree`, `deepfri_only`, `eggnog_only`, `conflict`. **Note:** This is concordance, not accuracy validation. Both tools may agree on wrong predictions. [Source: critical-review]

---

## 7. Security, Integrity, and Reproducibility

### 7.1 Model File Integrity [Source: security]

- Distribute models with SHA-256 checksums verified at both download and load time
- Pin allowed custom objects for TF model loading: `MultiGraphConv`, `GraphConv`, `FuncPredictor`, `SumPooling`
- **Reject models containing Lambda layers or unknown custom objects** (prevents arbitrary code execution)
- ONNX models are inherently safer (no arbitrary code execution vector)

### 7.2 Input Validation [Source: security]

- Validate sequence characters (standard amino acids + X for unknown)
- Reject sequences where L > 5000 (no known protein exceeds this)
- Set memory limits per protein to prevent OOM from malformed inputs
- Fail fast at CLI entry point, not scattered across modules [Source: maintainability]

### 7.3 Data Confidentiality [Source: security]

For clinical metagenomics context:
- **All inference runs locally** — no network calls during prediction
- `deepfri-meta setup` is the only network-requiring step and does not transmit user data
- Temp files cleaned up after use
- `--no-cache` flag disables contact map caching for sensitive data
- Document HIPAA/GDPR compliance considerations for clinical users

### 7.4 Reproducibility Audit Trail [Source: security]

Every run produces a manifest file:

```json
{
  "run_id": "uuid",
  "timestamp": "2026-03-19T00:44:30Z",
  "deepfri_version": "2.0.0",
  "model_checksums": {"mf": "sha256:abc...", "bp": "sha256:def..."},
  "input_file": "proteins.fasta",
  "input_checksum": "md5:123...",
  "parameters": {"ontology": ["mf", "bp"], "cmap_thresh": 10.0},
  "tier_counts": {"tier1": 10000, "tier2": 50000, "tier3": 40000},
  "output_checksum": "sha256:xyz...",
  "runtime_seconds": 7200,
  "hardware": {"gpu": "NVIDIA A100", "cpu_cores": 8, "ram_gb": 32}
}
```

### 7.5 Supply Chain Security [Source: security]

- Pin all dependencies with hash verification (`pip install --require-hashes`)
- Provide a lockfile (`uv.lock` or `pip-tools`)
- CI runs: linting, type checking, unit tests, `pip audit`
- Container images built from pinned dependencies, scanned with Trivy
- **Never use pickle for distribution or caching** — JSON or Parquet for structured data

### 7.6 Deterministic Predictions [Source: security]

- CPU inference: deterministic by default
- GPU inference: non-deterministic due to floating-point ordering
- Provide `--deterministic` flag that sets `TF_DETERMINISTIC_OPS=1` (slower but bit-exact)
- Document platform-specific floating-point differences (x86 vs ARM)

---

## 8. Modularity: Future Extension Points

### 8.1 Design Principle: Minimal Viable Abstraction

Do NOT build a full plugin system for hypothetical features. Instead, ensure core interfaces don't hardcode assumptions that would block future extensions. [Source: critical-review YAGNI principle + maintainability Protocol approach]

### 8.2 ContactMap Abstraction [Source: maintainability]

```python
class ContactMapSource(Protocol):
    """Any source of residue-residue contact information."""
    def get_contact_map(self, protein_id: str) -> ContactMap: ...

@dataclass
class ContactMap:
    matrix: np.ndarray          # shape (L, L)
    map_type: str               # "experimental", "predicted", "transferred"
    metadata: Dict[str, Any]    # source, confidence, pLDDT, etc.
```

Do not assert `matrix.shape[0] == matrix.shape[1]` everywhere — leave room for future inter-protein graphs without building support now. [Source: maintainability]

### 8.3 Structure Backend Entry Points [Source: maintainability]

```toml
[project.entry-points."deepfri_meta.structure_backends"]
foldcomp = "deepfri_meta.resolve.foldcomp:FoldCompResolver"
local_pdb = "deepfri_meta.resolve.local:LocalPDBResolver"
# Third-party plugin:
# colabfold = "colabfold_plugin:ColabFoldResolver"
```

Uses standard Python entry points — no custom discovery mechanism.

### 8.4 Configurable Ontology List [Source: maintainability]

The pipeline iterates over a configured list of ontologies, not hardcoded MF/BP/CC/EC. Future GO slims or custom ontologies require only configuration changes.

### 8.5 Embedding Cache for Future PPI [Source: security]

After GCN inference, cache the 192-dim pooled embedding per protein (64+128 from default `gc_dims`). These embeddings serve as potential node features in a future protein interaction graph. Storage: 200K x 192 x 4 bytes = ~150 MB. Zero cost to save, potentially high value later.

### 8.6 Reusable Standalone Components [Source: maintainability]

The following have value beyond this project and should be implemented with no imports from pipeline-specific code:
- **ContactMapStore:** General-purpose sparse matrix cache
- **Dynamic batcher:** Sequence-length-aware batching for any variable-length protein model
- **GO ontology utilities:** IC computation, term ancestry, concordance checking
- **FoldComp wrapper:** Python interface for structure database queries

---

## 9. Testing and Validation

### 9.1 Test Pyramid [Source: maintainability]

| Level | Scope | Count (target) | Runtime |
|-------|-------|----------------|---------|
| Unit | Individual functions (seq encoding, contact map normalization, batching, checksums) | 150+ | <30 sec |
| Integration | Module interactions (resolver → cache → engine) | 30+ | <5 min |
| End-to-end | Full pipeline on small FASTA (100 proteins) | 5+ | <10 min |
| Benchmark | Performance regression on 10K proteins | 3 | <2 hours |
| Validation | Accuracy against known annotations | 3 | <4 hours |

### 9.2 Unit Testing

- Contact map computation: validate against known PDB structures [Source: critical-review]
- ONNX model parity: ensure ONNX matches TensorFlow within atol=1e-5 [Source: critical-review]
- Batch vs single prediction: verify identical results [Source: critical-review]
- Edge cases: empty sequences, >2000 aa, non-standard amino acids, truncated PDB files
- Output format compliance: TSV columns, GAF schema, GFF3 validity [Source: security]
- **Security unit tests:** checksum verification, input validation limits, model loading rejection of Lambda layers [Source: security]

### 9.3 Accuracy Validation

**Validation Set 1: Swiss-Prot benchmark** [Source: maintainability]
- 1,000 proteins with experimentally validated GO annotations
- Measure: Fmax, AUPR per ontology
- Threshold: must match original DeepFRI paper results (±2%)

**Validation Set 2: EggNOG concordance on UHGP subset** [Source: performance]
- 10,000 UHGP proteins with existing EggNOG annotations
- Measure: concordance rate at different GO depth levels
- Target: ≥65% concordance
- **Caveat:** This is concordance, not accuracy. Both tools may agree on incorrect generic annotations. True validation requires experimental characterization. [Source: critical-review]

**Validation Set 3: Contact map transfer quality** [Source: performance]
- 500 proteins with known experimental structures
- Compare contact maps from homology transfer vs true structure
- Quantify prediction accuracy degradation as function of template identity
- **Establish minimum identity threshold where GCN still outperforms CNN** — this benchmark does not exist in published literature [Source: performance]

**Validation Set 4: Interpretability validation** [Source: performance]
- 50 proteins with experimentally characterized functional residues (from UniProt)
- Compare GradCAM-highlighted residues with known functional sites
- Report precision, recall, F1 for functional residue identification

### 9.4 Missing Benchmarks to Establish [Source: performance]

| Benchmark | Metric | Test Set |
|-----------|--------|----------|
| ONNX vs TensorFlow inference parity | Max score difference per protein | 1K proteins |
| Contact map transfer accuracy vs identity | Fmax at 30%, 40%, 50%, 60%+ identity | 5K protein pairs |
| GCN vs CNN accuracy on metagenomic proteins | Fmax per ontology | UHGP subset with EggNOG annotations |
| ESM-2 vs LSTM embedding impact | Fmax improvement per ontology | DeepFRI benchmark set |
| Throughput scaling with thread count | Proteins/min at 1, 2, 4, 8, 16, 32 threads | 10K proteins |
| GPU memory usage vs batch size | Peak VRAM at batch 1, 8, 16, 32 | Proteins of varying length |

### 9.5 Regression Testing

- Pin 50 diverse proteins with expected predictions
- Run on every release; fail if any prediction changes by >0.01 [Source: security]
- Track inference throughput (proteins/min) across releases [Source: critical-review]
- Monitor memory usage with 10K, 50K, 100K, 200K inputs
- CI runs 100-protein benchmark on each commit; flag if throughput drops >10% [Source: performance]

### 9.6 Continuous Integration [Source: maintainability]

```yaml
test:
  strategy:
    matrix:
      os: [ubuntu-latest, macos-latest]
      python: ["3.10", "3.11", "3.12"]
      backend: [onnx]
      extras: [base, structures]
```

Use tiny test model (random weights, correct architecture) in repo for fast tests. Download real models only in nightly CI. [Source: maintainability]

### 9.7 Validation Honesty [Source: critical-review]

**CAFA benchmarks may not represent metagenomic proteins.** CAFA uses well-studied proteins from model organisms. Good CAFA performance doesn't guarantee good metagenomics performance. There is no metagenomics-specific function prediction benchmark. Be explicit about this limitation in documentation.

---

## 10. Resource Requirements Summary

### 10.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|-------------|
| CPU | 4+ cores (8 recommended) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 20 GB minimum (models + SwissProt FoldComp + working space) |
| GPU | Not required |
| OS | macOS 12+, Linux, WSL2 |
| 200K proteins | 3-5 days (realistic); ~8-16 hours with `--representatives-only` |
| Peak memory | 4-8 GB |

### 10.2 Standard Configuration (Bioinformatician's Workstation)

| Resource | Requirement |
|----------|-------------|
| CPU | 16-32 cores |
| RAM | 64 GB |
| Disk | 130 GB (full ESMAtlas HQ FoldComp) |
| GPU | Optional (RTX 3080+ for 2-3 hour completion) |
| 200K proteins | 12-17 hours (CPU) or 2-3 hours (GPU) |

### 10.3 Full Configuration (HPC)

| Resource | Requirement |
|----------|-------------|
| CPU | 64+ cores per node |
| RAM | 128+ GB per node |
| GPU | 4x A100 (or equivalent) |
| Disk | 1.5 TB (optional full AlphaFold TrEMBL) |
| 200K proteins | 30-40 minutes |
| Job scheduler | SLURM, SGE, PBS, LSF supported |

### 10.4 Scalability Ceilings [Source: performance]

| Ceiling | Threshold | Mitigation |
|---------|-----------|------------|
| RAM for MMseqs2 | >10M query proteins | Chunk queries into 1M batches |
| Disk for contact maps | >500K proteins | Stream processing, don't materialize all |
| GPU VRAM for long proteins | >2000 residues | CPU fallback for ultra-long proteins |
| FoldComp DB download | 1.1 TB for full TrEMBL | Default to SwissProt + ESMAtlas (~120 GB) |
| ESMFold throughput | >100K Tier 2.5 proteins | Batch ESMFold or accept CNN fallback |

---

## 11. Implementation Roadmap

### Phase 1: Core Pipeline (Weeks 1-4)
- Fork mDeepFRI, refactor into modular `deepfri-meta` package with Protocol interfaces
- ONNX model conversion and validation against TensorFlow outputs (atol=1e-5)
- Implement Tier 1 (structure lookup) + Tier 3 (CNN sequence-only)
- Dynamic batching engine with checkpoint/resume
- Basic CLI (`annotate`, `setup`) with Click
- TSV output format with evidence_type column
- Unit + integration test suite (150+ unit tests target)
- Security: model checksum verification, input validation
- Benchmark on 10K UHGP proteins

**Deliverable:** `deepfri-meta annotate -i proteins.fasta -o results/` works end-to-end.

### Phase 2: Scale and Quality (Weeks 5-8)
- Tier 2 (homology-based contact map transfer) implementation
- FoldComp database integration with lazy-loading ContactMapStore
- `--representatives-only` mode for laptop users
- Memory optimization: sequential ontology processing for 8 GB systems
- ESM-2 embedding evaluation as CNN replacement (quantify Fmax improvement)
- pip-installable package with optional extras
- Docker/Singularity containers (signed with cosign)
- Performance benchmarking suite
- Benchmark on full 200K UHGP proteins

**Deliverable:** Structure-aware annotation with automatic fallback, sub-day laptop runtime via representatives mode.

### Phase 3: Interpretability and Integration (Weeks 9-12)
- Confidence calibration (Platt scaling on Swiss-Prot validation set)
- Layers 1-2 interpretability (always-on metadata, IC scores)
- GradCAM saliency with Pfam/UniProt cross-referencing (opt-in Layer 3)
- `deepfri-meta explain` post-hoc subcommand
- Nextflow and Snakemake modules
- EggNOG concordance merge command
- GAF output format
- UHGP 200K validation run and accuracy analysis

**Deliverable:** Full annotation pipeline with interpretability and workflow integration.

### Phase 4: Polish and Hardening (Weeks 13-16)
- Tier 2.5 (ESMFold on-the-fly, optional GPU path)
- GPU optimization and profiling
- HPC job templates (SLURM, SGE, PBS)
- Supply chain security audit (dependency scanning, input fuzzing)
- Documentation, tutorials, example datasets
- Accuracy validation: Swiss-Prot benchmark, EggNOG concordance, contact map transfer accuracy
- User testing with 3-5 microbiome researchers
- PyPI publication, Bioconda recipe (if stable)

**Deliverable:** Production-ready release with benchmarked performance and security hardening.

### Roadmap Risks [Source: critical-review]

- **16 weeks is ambitious for a 1-2 person team.** Realistic estimate may be 20-24 weeks. Phase 3 interpretability work is most likely to slip — multi-method saliency may reveal the model needs retraining.
- **Fork-from-mDeepFRI carries maintenance risk.** If mDeepFRI continues active development, the fork diverges. Consider contributing upstream.
- **Phase 2 ESM-2 evaluation may show it requires model retraining**, not just embedding replacement. This is a research risk, not engineering.

---

## 12. Critical Risks Summary

| Risk | Severity | Likelihood | Mitigation |
|------|----------|------------|------------|
| CNN fallback accuracy too low for biologists | High | High | ESM-2 MLP alternative (Phase 2); transparent evidence_type |
| Laptop runtime unacceptable (3-5 days) | High | High | `--representatives-only` mode; optimize CNN path |
| GradCAM interpretability is misleading | High | Confirmed | Multi-method consensus; honest documentation |
| No ground truth for metagenomic validation | High | Certain | Concordance analysis; explicit limitation documentation |
| ONNX GCN conversion engineering complexity | Medium | High | TF fallback engine behind same Protocol interface |
| Model file integrity / code execution | Medium | Low | SHA-256 checksums; whitelist custom objects |
| Clinical data confidentiality | Medium | Medium | All-local inference; `--no-cache`; HIPAA/GDPR docs |
| Bioconda packaging breaks across platforms | Medium | High | Prioritize pip + Docker; Bioconda secondary |
| ESMFold unavailable on laptops | Medium | Certain | Tier 2.5 optional; don't promise structure quality without GPU |
| FoldComp database exceeds disk | Medium | Medium | Tiered downloads; minimal mode with Swiss-Prot only |

---

## 13. Unique Insights Preserved

- **ESM-2 attention-based contact prediction** (Tier 2.5 alternative): ~100x cheaper than full ESMFold, produces binary contact maps from attention weights. [Source: security]
- **Domain-level structure assembly** for multi-domain proteins without full-length homologs. [Source: performance]
- **Saliency entropy as trust signal**: Low-entropy (concentrated) GradCAM = higher trust; high-entropy (diffuse) = flag for review. [Source: security]
- **Embedding cache (192-dim)** for future PPI: Zero-cost to save during inference, potentially high value later. [Source: security]
- **`--skip-matrix` flag** to reduce I/O by ~50 MB per ontology per run. [Source: performance]
- **Hierarchical config (YAML)** with per-module sections; each module accepts only its own config subset. [Source: maintainability]
- **GO ontology shared resource**: Loaded once, passed by reference. Do not let each module load its own copy. [Source: maintainability]
- **Pickle security warning**: Never use pickle for distribution or caching. The training code uses `pickle.dump` — switch to JSON or Parquet. [Source: security]
- **Mixed precision (FP16)** for GCN inference on GPU — model weights are standard dense operations, safe for FP16. [Source: security]
- **`tf.function` with XLA compilation** per length bin for TensorFlow backend optimization. [Source: security]

---

## 14. Quality Principles Verification

| Principle | Status | Evidence |
|-----------|--------|----------|
| 1. Every decision considers laptop AND HPC | ✅ | Separate configs in §10; batch sizes per hardware in §3.3; `--max-memory` flag; sequential ontology for 8GB systems |
| 2. Structure alternatives address 200K+ scale | ✅ | Tiered resolution §1.2; `--representatives-only` §3.8; capacity planning to 4.7M in §3.9 |
| 3. CLI simple for biologists | ✅ | One-command usage §4.4; prominent warnings when no structure DB §4.5; `deepfri-meta setup` first-run experience |
| 4. Interpretability provides biological explanations | ✅ | Pfam/UniProt cross-referencing §5.2 Layer 3; evidence summaries in plain English §5.3; "requires experimental validation" flags |
| 5. Performance targets quantified | ✅ | Throughput tables §3.8; capacity planning §3.9; GPU VRAM calculations §3.5; bottleneck analysis §3.10 |
