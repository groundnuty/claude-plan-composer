# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

---

## 1. Executive Summary

This plan transforms DeepFRI from a single-protein analysis tool into a production-ready metagenomics annotation pipeline capable of processing 200K+ proteins from the UHGP catalog. The core strategy addresses five critical bottlenecks: (1) structure dependency via a tiered structure resolution system combining pre-computed databases with sequence-derived contact maps, (2) inference speed via ONNX Runtime conversion with dynamic batching, (3) storage via compressed contact map caching with LRU eviction, (4) usability via a pip-installable CLI with biologist-friendly defaults, and (5) interpretability via enhanced GradCAM with GO term-anchored biological explanations.

**Scale target**: 200K proteins from UHGP-50 or UHGP-90 clusters, completing in <24 hours on a workstation with GPU or <72 hours on a laptop CPU.

---

## 2. Architecture Overview

### 2.1 System Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                      CLI Entry Point                         │
│  deepfri-scale annotate --fasta input.fasta --out results/   │
└──────────────────────────┬──────────────────────────────────┘
                           │
┌──────────────────────────▼──────────────────────────────────┐
│              Structure Resolution Pipeline                    │
│  ┌──────────┐  ┌──────────────┐  ┌───────────────────────┐  │
│  │ Tier 1:  │→ │ Tier 2:      │→ │ Tier 3:               │  │
│  │ DB Lookup│  │ Foldseek     │  │ ESM-2 Contact Maps    │  │
│  │ (AFDB,   │  │ Homology     │  │ (attention-derived)   │  │
│  │ ESM      │  │ Transfer     │  │                       │  │
│  │ Atlas)   │  │              │  │                       │  │
│  └──────────┘  └──────────────┘  └───────────────────────┘  │
└──────────────────────────┬──────────────────────────────────┘
                           │
┌──────────────────────────▼──────────────────────────────────┐
│              Batch Inference Engine                           │
│  ┌──────────────┐  ┌─────────────┐  ┌───────────────────┐  │
│  │ Length-based  │→ │ ONNX Runtime│→ │ Result Aggregator  │  │
│  │ Bucketing    │  │ Batch Infer │  │ + Filtering        │  │
│  └──────────────┘  └─────────────┘  └───────────────────┘  │
└──────────────────────────┬──────────────────────────────────┘
                           │
┌──────────────────────────▼──────────────────────────────────┐
│              Interpretability & Output                        │
│  ┌──────────────┐  ┌─────────────┐  ┌───────────────────┐  │
│  │ GradCAM      │→ │ GO Term     │→ │ Multi-format       │  │
│  │ Saliency     │  │ Enrichment  │  │ Output (TSV/GFF/   │  │
│  │ Maps         │  │ & Mapping   │  │ JSON)              │  │
│  └──────────────┘  └─────────────┘  └───────────────────┘  │
└─────────────────────────────────────────────────────────────┘
```

### 2.2 Data Flow

1. **Input**: FASTA file (or directory of FASTA files) containing protein sequences
2. **Structure Resolution**: Each protein is routed through a 3-tier structure resolution pipeline
3. **Contact Map Cache**: Resolved contact maps are stored in a local SQLite-backed cache
4. **Batch Inference**: Proteins are grouped by length, padded, and processed in batches through the ONNX-converted GCN
5. **Post-processing**: Predictions are filtered by confidence threshold, annotated with GO metadata, and GradCAM saliency is computed for high-confidence hits
6. **Output**: Results in EggNOG-mapper-compatible TSV, GFF3, and JSON formats

---

## 3. Structure Resolution Pipeline

### 3.1 The Problem

DeepFRI's GCN model requires protein contact maps (binary adjacency matrices derived from Cα-Cα distances < 10Å). The original `Predictor._load_cmap()` only supports PDB/NPZ files for individual proteins. At 200K proteins, computing structures de novo is infeasible: AlphaFold2 requires ~10 minutes/protein on GPU (>1,300 GPU-days), and even ESMFold at ~1 second/protein requires significant GPU memory for longer sequences.

### 3.2 Tiered Resolution Strategy

#### Tier 1: Pre-computed Structure Database Lookup (expected hit: ~40-60% of UHGP)

**Approach**: Query sequences against the AlphaFold Protein Structure Database (214M+ structures) and ESM Metagenomic Atlas (617M metagenomic structures, many from gut microbiome) using sequence identity search.

**Implementation**:
- Build a local MMseqs2 index of UniProt accessions from AFDB and ESM Atlas
- For each input sequence, run MMseqs2 search (sensitivity -s 7.5) against the index
- Accept hits with ≥90% sequence identity and ≥80% query coverage
- Download/extract contact maps from matched structures

**Concrete parameters**:
- MMseqs2 database build: ~30GB disk for AFDB accession index, ~50GB for ESM Atlas subset (gut-related MGnify clusters)
- Search speed: ~50,000 queries/minute on 8 CPU cores
- Contact map extraction: parse PDB → Cα distance matrix → binary adjacency at 10Å threshold (the same logic as `utils.load_predicted_PDB()`)

**Storage**: Pre-computed contact maps stored as sparse CSR matrices in `.npz` format. A 500-residue protein's contact map: ~20KB compressed (vs. ~2MB for full PDB). For 200K proteins: ~4GB total.

**Performance target**: Complete Tier 1 for 200K sequences in <2 hours on 8 CPU cores.

#### Tier 2: Structural Homology Transfer via Foldseek (expected hit: ~20-30% of remaining)

**Approach**: For proteins without direct database matches, use Foldseek's 3Di structural alphabet to find structurally similar proteins in AFDB/PDB70, then transfer contact maps from the best structural homolog.

**Implementation**:
- Pre-build Foldseek database from PDB70 + AFDB50 (clustered at 50% identity)
- For unresolved sequences, first predict structure with ESM-2 attention-derived contacts (cheap, see Tier 3), then use these approximate structures for Foldseek search
- Accept Foldseek hits with TM-score ≥ 0.5 and transfer the contact map from the hit, with residue mapping via structural alignment

**Justification**: Foldseek searches are 4-5 orders of magnitude faster than TM-align (seconds vs. hours for database-scale searches). Contact maps are more conserved than sequences across evolutionary distances, so structural homology transfer is valid even at low sequence identity.

**Storage**: Foldseek PDB70 database: ~15GB. AFDB50 subset: ~100GB.

**Performance target**: Complete Tier 2 for 80K sequences in <4 hours on 8 CPU cores.

#### Tier 3: ESM-2 Attention-Derived Contact Maps (fallback for remaining ~10-20%)

**Approach**: For proteins with no structural matches, derive contact maps directly from ESM-2 protein language model attention patterns, without running full structure prediction.

**Implementation**:
- Load ESM-2 model (esm2_t33_650M_UR50D: 650M parameters, ~2.5GB GPU memory)
- Extract attention matrices from the top 6 layers (layers 28-33)
- Apply APC (Average Product Correction) to remove phylogenetic bias
- Symmetrize and threshold the averaged attention matrix to produce a binary contact map
- Threshold calibrated against known structures: optimize precision@L/5 on a validation set of 1,000 PDB structures

**Key insight**: ESM-2 attention heads learn residue-residue contacts without explicit structural supervision. The resulting contact maps have ~60-70% precision at L/5 long-range contacts — lower than AlphaFold2 but sufficient for DeepFRI's GCN, which only needs approximate topology, not atomic coordinates.

**Concrete parameters**:
- ESM-2 inference: ~0.3 seconds/protein on GPU (A100), ~3 seconds/protein on CPU
- Memory: 2.5GB GPU for model + ~1GB for batch of 8 proteins (length ≤ 1024)
- For 40K fallback proteins on GPU: ~3.3 hours; on CPU: ~33 hours

**Validation**: Compare GCN predictions using ESM-2-derived contact maps vs. true PDB contact maps on 5,000 proteins from the training set. Measure prediction F-max degradation. Acceptable threshold: <5% F-max drop.

#### Tier 3b: Sequence-Only CNN Fallback

**Approach**: DeepFRI includes a CNN-based sequence-only model (`predict_from_fasta()`). For proteins where ESM-2 contact maps have very low confidence (mean attention weight below calibrated threshold), fall back to the CNN model.

**Performance note**: The CNN model has ~10-15% lower F-max than the GCN on benchmarks but requires zero structural information.

### 3.3 Structure Resolution Decision Logic

```python
def resolve_structure(sequence, seq_id):
    # Tier 1: Database lookup
    hit = mmseqs2_search(sequence, afdb_index, min_identity=0.9, min_coverage=0.8)
    if hit:
        return load_contact_map(hit.pdb_path), "tier1_db"

    hit = mmseqs2_search(sequence, esm_atlas_index, min_identity=0.9, min_coverage=0.8)
    if hit:
        return load_contact_map(hit.structure_path), "tier1_atlas"

    # Tier 2: Foldseek homology
    approx_cmap = esm2_attention_contacts(sequence)  # Quick approximate
    foldseek_hit = foldseek_search(approx_cmap, pdb70_db, min_tm=0.5)
    if foldseek_hit:
        return transfer_contact_map(foldseek_hit, sequence), "tier2_foldseek"

    # Tier 3: ESM-2 attention contacts
    cmap, confidence = esm2_attention_contacts(sequence, return_confidence=True)
    if confidence > CONFIDENCE_THRESHOLD:
        return cmap, "tier3_esm2"

    # Tier 3b: Sequence-only fallback
    return None, "tier3b_cnn"
```

### 3.4 Bottleneck Analysis — Structure Resolution

| Tier | Expected Volume | Bottleneck | Mitigation |
|------|----------------|------------|------------|
| Tier 1 | 80-120K proteins | MMseqs2 I/O on large databases | Pre-filter by taxonomy; use SSD storage |
| Tier 2 | 20-40K proteins | Foldseek database size (100GB+) | Use AFDB50 subset, not full AFDB |
| Tier 3 | 20-40K proteins | ESM-2 GPU memory for long sequences (>1024 residues) | Chunk long sequences with 128-residue overlap; merge contact maps |
| Tier 3b | <5K proteins | CNN lower accuracy | Flag predictions as lower confidence in output |

**Scalability ceiling**: Tier 3 (ESM-2) is the bottleneck for CPU-only users. At 3 seconds/protein, 40K proteins = 33 hours. Mitigation: Use esm2_t12_35M_UR50D (35M params) for faster but lower-quality contacts when GPU is unavailable; trade quality for speed with clear warning to user.

---

## 4. Inference Optimization

### 4.1 Current Bottlenecks

The existing DeepFRI codebase has several performance issues:
1. **Single-protein inference**: `Predictor.predict()` processes one protein at a time with separate `model.predict()` calls
2. **TensorFlow overhead**: TF 2.3.1 eager mode with no graph optimization
3. **No batching**: Variable-length proteins are not grouped or padded for efficient GPU utilization
4. **Redundant model loading**: The `Predictor` class loads a new model for each GO category (MF, BP, CC, EC)

### 4.2 ONNX Runtime Conversion

**Step 1: Model export**
```bash
# Convert each DeepFRI model (MF, BP, CC, EC) from HDF5 → SavedModel → ONNX
python -m tf2onnx.convert \
  --saved-model deepfri_saved_model/ \
  --output deepfri_gcn_mf.onnx \
  --opset 13 \
  --custom-ops MultiGraphConv:ai.custom,GraphConv:ai.custom,SumPooling:ai.custom,FuncPredictor:ai.custom
```

**Challenge**: DeepFRI uses custom Keras layers (`MultiGraphConv`, `GraphConv`, `SumPooling`, `FuncPredictor`). These must be decomposed into standard ONNX ops:
- `GraphConv` → sparse matrix multiply + dense + activation (ELU)
- `MultiGraphConv` → 3× graph convolutions (raw, asymmetric-norm, symmetric-norm) + concatenation
- `SumPooling` → ReduceSum along axis 1
- `FuncPredictor` → Dense + Reshape + Softmax

**Implementation plan**: Write a custom ONNX export script that rebuilds the model using only standard TF ops (MatMul, SparseTensorDenseMatMul, Concat, etc.), then convert. This avoids tf2onnx custom op issues entirely.

**Expected speedup**: 2-5× on CPU, 1.5-3× on GPU based on ONNX Runtime benchmarks for similar GCN architectures.

### 4.3 Dynamic Batching with Length Bucketing

**Problem**: Proteins vary from ~30 to ~2,000+ residues. Naive padding wastes >80% of computation for short proteins in a batch with one long protein.

**Solution**: Length bucketing with adaptive batch sizes.

```python
BUCKETS = [128, 256, 512, 768, 1024, 1536, 2048]

def create_batches(proteins, max_memory_mb=4096):
    """Group proteins by length bucket, then create batches that fit in memory."""
    bucketed = defaultdict(list)
    for prot in proteins:
        bucket = next(b for b in BUCKETS if len(prot.sequence) <= b)
        bucketed[bucket].append(prot)

    for bucket_size, prots in bucketed.items():
        # Contact map memory: bucket_size² × 4 bytes (float32)
        # Sequence memory: bucket_size × 26 × 4 bytes
        per_protein_mb = (bucket_size ** 2 * 4 + bucket_size * 26 * 4) / 1e6
        batch_size = min(
            max(1, int(max_memory_mb / per_protein_mb)),
            64  # cap batch size for stability
        )
        for i in range(0, len(prots), batch_size):
            yield prots[i:i+batch_size], bucket_size
```

**Concrete batch sizes per bucket** (4GB GPU memory budget):

| Bucket | Contact Map Size | Batch Size | Memory/Batch |
|--------|-----------------|------------|--------------|
| 128    | 64KB            | 64         | 4MB + model  |
| 256    | 256KB           | 64         | 16MB + model |
| 512    | 1MB             | 64         | 64MB + model |
| 1024   | 4MB             | 32         | 128MB + model|
| 2048   | 16MB            | 8          | 128MB + model|

### 4.4 Multi-Model Pipeline

Currently, DeepFRI loads separate models for MF, BP, CC, and EC ontologies. For 200K proteins, this means 4 complete passes.

**Optimization**: Run all 4 models sequentially per batch, sharing the pre-computed contact maps and encoded sequences. The GCN embedding layers are the expensive part; the final prediction heads are cheap.

**Further optimization**: If fine-tuning is acceptable, train a multi-task model with a shared GCN backbone and 4 prediction heads. This reduces inference to a single pass. However, this requires retraining and is deferred to Phase 2.

### 4.5 Parallel Processing Architecture

```
┌─────────────────────────────────────┐
│           Main Process               │
│  ┌──────────┐    ┌───────────────┐  │
│  │ Structure │    │ Inference     │  │
│  │ Resolution│───→│ Queue         │  │
│  │ Workers   │    │ (bounded)     │  │
│  │ (N CPU)   │    └──────┬────────┘  │
│  └──────────┘           │           │
│                  ┌──────▼────────┐  │
│                  │ GPU Inference  │  │
│                  │ Worker(s)     │  │
│                  └──────┬────────┘  │
│                  ┌──────▼────────┐  │
│                  │ Output Writer  │  │
│                  │ (async)       │  │
│                  └───────────────┘  │
└─────────────────────────────────────┘
```

- **Structure resolution**: `multiprocessing.Pool` with N=num_cpus workers for Tier 1-2 lookups
- **ESM-2 inference** (Tier 3): Dedicated GPU worker (or CPU worker pool if no GPU)
- **GCN inference**: Dedicated GPU worker consuming from a bounded queue (maxsize=100 batches)
- **Output writing**: Async writer flushing results to disk every 1,000 proteins

**Back-pressure**: If the inference queue fills, structure resolution workers block, preventing memory exhaustion.

### 4.6 Performance Targets and Benchmarks

| Configuration | Hardware | Est. Throughput | 200K Time | Bottleneck |
|--------------|----------|----------------|-----------|------------|
| Minimal | Laptop, 4 CPU cores, 16GB RAM, no GPU | ~5 proteins/sec (GCN) | ~11 hours (GCN only) + structure resolution | CPU inference |
| Standard | Workstation, 16 cores, 64GB RAM, 1× RTX 3090 | ~200 proteins/sec | ~17 min (GCN) + 4-6h structure resolution | Structure resolution |
| Full | HPC node, 32 cores, 128GB RAM, 1× A100 | ~500 proteins/sec | ~7 min (GCN) + 2-3h structure resolution | Structure resolution Tier 3 |

**Key insight**: At scale, the bottleneck shifts from inference to structure resolution. The GCN itself is lightweight (a few graph convolutions + pooling); the expensive part is obtaining contact maps.

**Missing benchmarks to collect during development**:
1. ESM-2 attention map extraction speed per protein length on target hardware
2. MMseqs2 search time against full AFDB index (currently estimated, not measured)
3. Memory high-water mark during batch inference with largest bucket (2048 residues)
4. Contact map cache hit rate on real UHGP data after Tier 1

### 4.7 Capacity Planning Under Peak Load

**Expected load**: 200K proteins, median length ~300 residues, max ~2,000 residues.

**Peak memory scenario**: Batch of 8 proteins at 2,048 residues each:
- Contact maps: 8 × 2048² × 4 bytes = 128MB
- Sequence encodings: 8 × 2048 × 26 × 4 bytes = 1.6MB
- GCN intermediate activations (3 layers, 512 hidden): ~8 × 2048 × 512 × 4 × 3 = 96MB
- Total per batch: ~226MB + model weights (~50MB) = ~276MB
- Safe GPU memory budget: 1GB (leaves room for ESM-2 if co-located)

**Peak disk scenario**: 200K contact maps cached:
- Average 400 residues: 400² × sparse density ~5% × 4 bytes ≈ 32KB per protein
- Total: 200K × 32KB = 6.4GB
- With compression: ~2GB

**Peak CPU scenario**: Structure resolution for 200K proteins with 16 cores:
- Tier 1 (MMseqs2): ~4 minutes for 200K queries
- Tier 2 (Foldseek): ~30 minutes for 60K queries
- Tier 3 (ESM-2 on CPU): 40K × 3 sec / 16 cores = ~2 hours
- Total: ~3 hours

**Failure mode: OOM during ESM-2 inference on long sequences**
- Mitigation: Sequence length cap at 1,024 residues for ESM-2; chunk longer sequences
- Fallback: Skip to CNN model (Tier 3b) if ESM-2 OOMs after retry with half batch size

---

## 5. Storage Strategy

### 5.1 Contact Map Cache

**Format**: SQLite database with BLOB storage of compressed sparse matrices.

```sql
CREATE TABLE contact_maps (
    protein_id TEXT PRIMARY KEY,
    sequence_hash TEXT NOT NULL,        -- SHA256 of sequence for dedup
    cmap BLOB NOT NULL,                 -- zlib-compressed scipy.sparse.csr_matrix
    resolution_tier TEXT NOT NULL,      -- tier1_db, tier2_foldseek, tier3_esm2, tier3b_cnn
    confidence REAL,                    -- structure confidence (pLDDT for AFDB, attention weight for ESM-2)
    seq_length INTEGER NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_sequence_hash ON contact_maps(sequence_hash);
```

**Why SQLite**: Single-file database, no server, portable, supports concurrent reads. Perfect for biologist laptops. For HPC with parallel writes, use WAL mode.

**Cache sizing**: For UHGP-90 (13.9M proteins), full cache would be ~450GB. Strategy: cache only the 200K target proteins + use LRU eviction for exploratory analysis.

### 5.2 Pre-built Database Bundles

Package pre-indexed databases as downloadable bundles:
- `deepfri-db-minimal` (~2GB): PDB70 contact maps only
- `deepfri-db-standard` (~30GB): PDB70 + AFDB50 gut-microbiome subset
- `deepfri-db-full` (~150GB): Full AFDB50 + ESM Atlas gut subset

Download via CLI: `deepfri-scale download --db standard`

### 5.3 Disk I/O Optimization

- **SSD requirement**: Document that HDD will bottleneck random-access contact map lookups
- **Memory-mapped access**: For the MMseqs2/Foldseek databases, use memory-mapped I/O
- **Prefetching**: During batched inference, prefetch next batch's contact maps while current batch is on GPU

---

## 6. CLI and Packaging Design

### 6.1 Package Structure

```
deepfri-scale/
├── pyproject.toml              # PEP 621 metadata, pip installable
├── src/
│   └── deepfri_scale/
│       ├── __init__.py
│       ├── cli.py              # Click-based CLI
│       ├── config.py           # Configuration management
│       ├── pipeline.py         # Main orchestration
│       ├── structure/
│       │   ├── resolver.py     # Tiered structure resolution
│       │   ├── database.py     # MMseqs2/Foldseek integration
│       │   ├── esm2_contacts.py # ESM-2 contact map extraction
│       │   └── cache.py        # SQLite contact map cache
│       ├── inference/
│       │   ├── engine.py       # ONNX Runtime batch inference
│       │   ├── batching.py     # Length bucketing
│       │   └── models.py       # Model loading and management
│       ├── interpret/
│       │   ├── gradcam.py      # Enhanced GradCAM
│       │   ├── go_enrichment.py # GO term analysis
│       │   └── report.py       # Interpretability reports
│       ├── output/
│       │   ├── formats.py      # TSV, GFF3, JSON writers
│       │   └── integration.py  # EggNOG-mapper compatibility
│       └── extensions/         # Future: PPI features
│           └── __init__.py
├── models/                     # Pre-trained ONNX models (downloaded)
├── tests/
└── configs/
    └── default.yaml
```

### 6.2 Installation

```bash
# Minimal install (CPU only, sequence-based)
pip install deepfri-scale

# With GPU support
pip install deepfri-scale[gpu]

# With structure databases
pip install deepfri-scale[databases]

# Full install
pip install deepfri-scale[gpu,databases]
```

**Dependencies** (carefully chosen for compatibility):
```toml
[project]
dependencies = [
    "numpy>=1.21,<2.0",
    "onnxruntime>=1.14",
    "scipy>=1.7",
    "biopython>=1.79",
    "click>=8.0",
    "tqdm>=4.60",
    "pyyaml>=6.0",
]

[project.optional-dependencies]
gpu = ["onnxruntime-gpu>=1.14"]
databases = ["mmseqs2-python>=0.1"]  # or subprocess wrapper
esm = ["torch>=2.0", "fair-esm>=2.0"]
```

**Key design decision**: Remove TensorFlow dependency entirely by converting to ONNX. This eliminates the single largest installation headache (TF version conflicts, CUDA compatibility).

### 6.3 CLI Interface

```bash
# Basic usage — biologist-friendly
deepfri-scale annotate -i proteins.fasta -o results/

# With options
deepfri-scale annotate \
    -i proteins.fasta \
    -o results/ \
    --ontology mf,bp,cc \          # default: all three GO + EC
    --structure-db /path/to/afdb \  # optional: custom structure DB
    --threads 8 \                   # default: auto-detect
    --device cpu \                  # default: auto (GPU if available)
    --batch-size 32 \               # default: auto based on memory
    --confidence-threshold 0.3 \    # default: 0.3
    --output-format tsv,gff \       # default: tsv
    --interpret \                   # generate GradCAM for top predictions
    --resume                        # resume interrupted run

# Database management
deepfri-scale download --db standard
deepfri-scale download --db minimal

# Quick test
deepfri-scale test  # runs on bundled example proteins
```

### 6.4 Configuration Hierarchy

1. **Defaults** (in package): `configs/default.yaml`
2. **User config**: `~/.config/deepfri-scale/config.yaml`
3. **Project config**: `./deepfri-scale.yaml`
4. **CLI flags**: Override everything

```yaml
# default.yaml
structure:
  tier1_min_identity: 0.9
  tier1_min_coverage: 0.8
  tier2_min_tm_score: 0.5
  tier3_esm2_model: "esm2_t33_650M_UR50D"
  tier3_confidence_threshold: 0.4
  contact_threshold_angstrom: 10.0

inference:
  batch_size: auto          # auto-determined from available memory
  max_sequence_length: 2048
  confidence_threshold: 0.3
  device: auto              # auto-detect GPU

output:
  format: [tsv]
  include_gradcam: false    # expensive; off by default
  gradcam_top_k: 3          # compute GradCAM for top-K GO terms per protein
```

### 6.5 Progress Reporting and Resumability

- **Progress bar**: tqdm with ETA, proteins/sec, and current tier breakdown
- **Checkpoint file**: `results/.checkpoint.json` stores last processed protein index per stage
- **Resume**: `--resume` flag skips already-processed proteins by checking output files
- **Logging**: Structured logging to `results/deepfri-scale.log` with per-protein status

---

## 7. Interpretability

### 7.1 Current State

DeepFRI includes a basic GradCAM implementation that computes gradient-weighted activation maps over residues for each predicted GO term. The saliency maps identify which residues contribute most to each function prediction. However, the current implementation:
- Outputs raw numerical arrays without biological context
- Requires separate visualization scripts (`viz_gradCAM.py`)
- Does not connect residue importance to known functional annotations
- Lacks confidence calibration

### 7.2 Enhanced Interpretability Pipeline

#### Layer 1: Calibrated Confidence Scores

**Problem**: DeepFRI's raw output scores are not calibrated probabilities — a score of 0.7 doesn't mean 70% probability of correct annotation.

**Solution**: Apply Platt scaling (isotonic regression) on a held-out validation set of UHGP proteins with known annotations (from Swiss-Prot). Report calibrated probability alongside raw score.

**Implementation**: `sklearn.isotonic.IsotonicRegression` fitted per GO category on validation set. Serialized as a small (~100KB) pickle file bundled with models.

#### Layer 2: Residue-Level Functional Annotation

**For each high-confidence GO prediction, the interpretability report includes:**

1. **GradCAM residue scores**: Top-20 residues ranked by saliency, with their positions and amino acid identities
2. **Known functional site mapping**: Cross-reference saliency peaks with:
   - UniProt annotated active sites, binding sites, and post-translational modifications (from UniProt feature tables)
   - Pfam domain boundaries (from InterProScan pre-computed annotations)
   - Conserved residues from multiple sequence alignment (MSA) if available
3. **Biological interpretation string**: Auto-generated natural language explanation

Example output:
```
Protein: UHGP_001234
GO:0004553 (hydrolase activity, hydrolyzing O-glycosyl compounds) — Score: 0.89 (calibrated: 0.82)
  Key residues: D197 (saliency: 0.95), E233 (saliency: 0.91), D300 (saliency: 0.87)
  Evidence: Residues D197 and E233 overlap with Pfam GH13 catalytic domain (positions 180-340).
            D197 matches known catalytic nucleophile in glycoside hydrolase family 13.
  Verification: Search UniProt for GH13 domain; expect conserved Asp-Glu-Asp catalytic triad.
```

#### Layer 3: Prediction Provenance

Each prediction is tagged with:
- **Structure source**: Which tier resolved the contact map, with confidence
- **Model type**: GCN (structure-aware) or CNN (sequence-only)
- **GO term depth**: Distance from root in GO hierarchy (deeper = more specific = more informative)
- **Annotation coverage**: Percentage of training set proteins with this GO term (rare terms have higher false-positive risk)

#### Layer 4: Aggregate Sample-Level Summary

For metagenomics users analyzing entire communities:
- **GO slim summary**: Map fine-grained GO terms to GO slim categories for overview
- **Functional profile comparison**: Output compatible with MicrobiomeAnalyst or STAMP for comparing functional profiles across samples
- **Novel function detection**: Flag proteins with high-confidence predictions for GO terms rare in the training set — these may represent novel functional assignments worth experimental validation

### 7.3 Interpretability Performance Impact

GradCAM computation adds ~50% overhead per protein (one backward pass per GO term). Mitigations:
- **Default off**: Only computed when `--interpret` flag is set
- **Top-K only**: Compute GradCAM for only the top-K (default: 3) GO predictions per protein
- **Batch GradCAM**: Compute gradients for multiple GO terms in a single backward pass by summing objective functions (approximation, but 3× faster)
- **For 200K proteins with --interpret and top-3**: Adds ~4 hours on GPU, ~20 hours on CPU. Recommendation: run without `--interpret` first, then re-run on subset of interest.

---

## 8. Workflow Integration

### 8.1 Output Format Compatibility

#### EggNOG-mapper-compatible TSV
```
#query  seed_ortholog  evalue  score  GO_terms  EC  Description  Preferred_name  GOs  KEGG_ko  deepfri_confidence  structure_tier
UHGP_001  -  -  0.89  GO:0004553,GO:0005975  3.2.1.-  hydrolase  GH13  GO:0004553|0.89,GO:0005975|0.72  K01176  0.82  tier1_db
```

#### GFF3 for genome browsers
```
UHGP_001  DeepFRI  protein_match  1  450  0.89  .  .  ID=UHGP_001_mf_1;Name=GO:0004553;Ontology_term=GO:0004553;score=0.89
```

#### JSON for programmatic access
```json
{
  "protein_id": "UHGP_001",
  "predictions": [
    {
      "go_id": "GO:0004553",
      "go_name": "hydrolase activity, hydrolyzing O-glycosyl compounds",
      "ontology": "MF",
      "score": 0.89,
      "calibrated_score": 0.82,
      "structure_tier": "tier1_db",
      "gradcam_top_residues": [{"pos": 197, "aa": "D", "score": 0.95}]
    }
  ]
}
```

### 8.2 Pipeline Integration Patterns

#### Snakemake rule
```python
rule deepfri_annotate:
    input:
        fasta="results/prodigal/{sample}.faa"
    output:
        tsv="results/deepfri/{sample}.annotations.tsv"
    params:
        db=config["deepfri_db"]
    threads: workflow.cores
    shell:
        "deepfri-scale annotate -i {input.fasta} -o {output.tsv} "
        "--structure-db {params.db} --threads {threads} --output-format tsv"
```

#### Nextflow process
```groovy
process deepfri_annotate {
    cpus params.threads
    memory '16 GB'
    container 'ghcr.io/deepfri-scale:latest'

    input:
    path fasta

    output:
    path "*.annotations.tsv"

    script:
    "deepfri-scale annotate -i ${fasta} -o . --threads ${task.cpus}"
}
```

#### Docker/Singularity
```dockerfile
FROM python:3.10-slim
RUN pip install deepfri-scale[gpu]
RUN deepfri-scale download --db minimal
ENTRYPOINT ["deepfri-scale"]
```

Singularity for HPC: `singularity pull docker://ghcr.io/deepfri-scale:latest`

### 8.3 Integration with Upstream/Downstream Tools

**Upstream** (input sources):
- Prodigal/Pyrodigal output (protein FASTA from metagenome assembly)
- CD-HIT/MMseqs2 cluster representatives
- Direct UHGP catalog FASTA files

**Downstream** (consumers of output):
- EggNOG-mapper: Merge DeepFRI GO annotations with orthology-based annotations
- InterProScan: Cross-validate domain-based vs. structure-based predictions
- KEGGDecoder/DRAM: Map GO terms to metabolic pathways
- R/Python analysis: Direct import of TSV results with pandas/data.table

**Merge script**: Provide `deepfri-scale merge` command that combines DeepFRI output with EggNOG-mapper annotations, preferring the higher-confidence annotation per GO term.

---

## 9. Modularity and Future Extensions

### 9.1 Plugin Architecture

The `extensions/` directory supports future modules via a simple registration pattern:

```python
# deepfri_scale/extensions/base.py
class FeatureExtension:
    """Base class for feature extensions that provide additional node features."""

    def name(self) -> str:
        raise NotImplementedError

    def feature_dim(self) -> int:
        raise NotImplementedError

    def compute(self, protein_id: str, sequence: str) -> np.ndarray:
        """Return (seq_length, feature_dim) array of per-residue features."""
        raise NotImplementedError
```

### 9.2 Protein-Protein Interaction (PPI) Extension (Future)

**Design**: When PPI data is available (e.g., from STRING database or co-fractionation experiments), extend the graph structure:

1. **Intra-protein graph**: Contact map (existing)
2. **Inter-protein graph**: PPI edges connecting interacting protein pairs
3. **Multi-scale GCN**: First aggregate residue-level features within each protein (existing SumPooling), then propagate across PPI graph

This requires a new model architecture (multi-scale GCN) but the contact map resolution pipeline and inference engine are reusable.

### 9.3 Custom Model Support

Allow users to plug in their own trained models:
```bash
deepfri-scale annotate -i proteins.fasta --model /path/to/custom_model.onnx --config /path/to/model_config.json
```

---

## 10. Testing and Validation

### 10.1 Unit Tests

| Component | Test | Validation Criteria |
|-----------|------|-------------------|
| Contact map loading | Load PDB → contact map → verify dimensions and sparsity | Matches original DeepFRI output for test PDB files |
| ESM-2 contacts | Compare attention-derived contacts vs. true contacts | Precision@L/5 > 0.5 on test set of 100 PDB proteins |
| Length bucketing | Verify correct assignment and padding | All proteins in bucket ≤ bucket size; padding is zeros |
| ONNX inference | Compare ONNX output vs. TF output | Max absolute difference < 1e-5 for 100 test proteins |
| GradCAM | Compare ONNX GradCAM vs. TF GradCAM | Pearson correlation > 0.99 for residue saliency scores |
| Output formats | Parse generated TSV/GFF3/JSON | Valid format; matches expected schema |

### 10.2 Integration Tests

1. **End-to-end small scale**: 100 UHGP proteins through full pipeline. Verify all tiers are exercised, output is complete.
2. **Resume test**: Kill pipeline at 50% progress, resume, verify no duplicates and correct final count.
3. **Memory stress test**: Process 1,000 proteins with artificially low memory limit (2GB). Verify graceful degradation (smaller batches) rather than OOM.
4. **CPU-only test**: Full pipeline without GPU. Verify correct fallback to CPU inference and ESM-2 CPU mode.

### 10.3 Validation Against Known Annotations

**Benchmark dataset**: 5,000 UHGP proteins with experimentally validated GO annotations from Swiss-Prot.

**Metrics**:
- **F-max** (protein-centric maximum F-score): Primary metric, must match or exceed published DeepFRI F-max (0.545 MF, 0.418 BP, 0.639 CC)
- **S-min** (semantic distance): Secondary metric accounting for GO hierarchy
- **Per-tier F-max**: Measure accuracy degradation across tiers. Target: Tier 1 matches original, Tier 2 within 5%, Tier 3 within 10%, Tier 3b within 15%
- **Calibration plot**: Predicted confidence vs. actual accuracy across deciles

**Regression test**: Automated CI test on 500 proteins comparing against frozen expected outputs. Catches model conversion errors.

### 10.4 Performance Benchmarks (CI)

Run nightly benchmarks on reference hardware:
- **Throughput**: proteins/second at each tier
- **Memory**: peak RSS during inference
- **Disk**: cache size growth rate
- Report as time-series dashboard to catch regressions.

---

## 11. Resource Requirements

### 11.1 Minimal Configuration (Biologist Laptop)

| Resource | Requirement |
|----------|-------------|
| CPU | 4 cores (2 cores minimum) |
| RAM | 16GB (8GB minimum with reduced batch size) |
| Disk | 10GB for package + minimal DB; 20GB for contact map cache |
| GPU | None (CPU-only mode) |
| OS | Linux, macOS, Windows (via WSL2) |
| Python | 3.9+ |
| Est. time for 200K proteins | 48-72 hours |
| Est. time for 10K proteins | 3-5 hours |

**Minimal mode adjustments**:
- Use smaller ESM-2 model (35M instead of 650M)
- Batch size = 4 for GCN inference
- Skip Tier 2 (Foldseek) to reduce disk requirement
- Sequence-only CNN for proteins without Tier 1 hit
- No GradCAM by default

### 11.2 Full Configuration (HPC/Workstation)

| Resource | Requirement |
|----------|-------------|
| CPU | 16+ cores |
| RAM | 64GB+ |
| Disk | 200GB for full databases; SSD strongly recommended |
| GPU | 1× NVIDIA GPU with ≥12GB VRAM (RTX 3090, A100, etc.) |
| Est. time for 200K proteins | 4-8 hours |

### 11.3 Scalability Limits

| Scale | Feasibility | Bottleneck |
|-------|-------------|------------|
| 10K proteins | Easy, any hardware | None |
| 200K proteins (UHGP target) | Feasible on workstation/HPC | Structure resolution (Tier 3) |
| 1M proteins | Requires HPC or cloud | ESM-2 GPU time; disk for contact map cache (~30GB) |
| 10M proteins (UHGP-95) | Multi-node or cloud-burst | Need distributed structure resolution; contact map cache ~300GB |
| 170M proteins (UHGP-100) | Infeasible single-node | Requires dedicated compute cluster; pre-compute contact maps as separate job |

**Scalability ceiling**: The primary ceiling is Tier 3 (ESM-2 contact maps) for novel proteins without database matches. At 0.3 sec/protein on GPU, 1M novel proteins = 83 hours on a single GPU. Mitigation: use the smaller ESM-2 model (35M) at ~10× speed for approximate contacts, accepting ~5-8% accuracy degradation.

---

## 12. Implementation Phases

### Phase 1: Core Pipeline (Weeks 1-4)

1. **Week 1**: ONNX model conversion
   - Decompose custom layers into standard ops
   - Export all 4 models (MF, BP, CC, EC) to ONNX
   - Validate: max abs diff < 1e-5 on 100 test proteins

2. **Week 2**: Batch inference engine
   - Length bucketing and dynamic batching
   - ONNX Runtime session with CPU and GPU execution providers
   - Memory-aware batch size selection

3. **Week 3**: Structure resolution Tiers 1 and 3
   - MMseqs2 integration for database lookup
   - ESM-2 attention-based contact map extraction
   - SQLite contact map cache

4. **Week 4**: CLI, packaging, basic output
   - Click CLI with core commands (annotate, download, test)
   - pip-installable package with pyproject.toml
   - TSV output format

### Phase 2: Full Feature Set (Weeks 5-8)

5. **Week 5**: Structure resolution Tier 2 (Foldseek)
6. **Week 6**: Interpretability (GradCAM + GO enrichment + provenance)
7. **Week 7**: Workflow integration (GFF3, Docker, Snakemake/Nextflow examples)
8. **Week 8**: Testing, validation, benchmarking on UHGP subset

### Phase 3: Production Hardening (Weeks 9-12)

9. **Week 9**: Resume/checkpoint support, error handling, edge cases
10. **Week 10**: Performance optimization (profiling, memory tuning)
11. **Week 11**: Documentation, tutorials, example notebooks
12. **Week 12**: Pre-built database bundles, CI/CD, release

### Phase 4: Extensions (Post-release)

- Multi-task model (shared backbone)
- PPI graph extension
- Web interface for small-scale interactive use
- Integration with Galaxy platform

---

## 13. Risk Mitigation

| Risk | Impact | Probability | Mitigation |
|------|--------|-------------|------------|
| ONNX conversion fails for custom layers | Blocks all inference optimization | Medium | Fallback: use TF SavedModel with tf.function tracing for graph mode speedup |
| ESM-2 attention contacts too noisy for GCN | Tier 3 accuracy unacceptable | Medium | Validate early (Week 3); if >10% F-max drop, fall back to CNN for all Tier 3 proteins |
| UHGP proteins too long for ESM-2 (>1024 residues) | OOM on GPU | Low-Medium | Chunk with overlap; truncate to 1024 if <5% of UHGP |
| MMseqs2/Foldseek installation difficult on user machines | Breaks biologist usability | Medium | Ship pre-compiled binaries via conda-forge; provide Docker as escape hatch |
| Contact map cache corruption during interrupted runs | Silent errors | Low | SQLite WAL mode + integrity checks on resume |
| TensorFlow 2.3.1 → ONNX path is fragile | Conversion errors | Medium | Pin tf2onnx version; test in CI on clean environments |

---

## 14. Success Criteria

1. **Functional**: Annotate 200K UHGP proteins with GO terms across MF, BP, CC, and EC
2. **Accuracy**: Per-tier F-max within stated tolerances of original DeepFRI
3. **Speed**: Complete 200K proteins in <8 hours on GPU workstation, <72 hours on laptop
4. **Usability**: `pip install deepfri-scale && deepfri-scale annotate -i proteins.fasta -o results/` works on first try
5. **Interpretability**: Every high-confidence prediction includes residue-level explanation and GO context
6. **Integration**: Output consumable by EggNOG-mapper merge scripts, parseable by standard bioinformatics tools
7. **Robustness**: Pipeline resumes cleanly after interruption; handles malformed input gracefully
