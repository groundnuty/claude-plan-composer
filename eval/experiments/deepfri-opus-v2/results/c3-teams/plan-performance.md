# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

### 1. Executive Summary

This plan scales DeepFRI — a GCN-based protein function predictor — from single-protein analysis to 200K+ protein annotation for the UHGP catalog. The core challenges are: the GCN's dependence on 3D contact maps (unavailable for most metagenomic proteins), sequential single-protein inference, memory-intensive storage of NxN adjacency matrices, and absence of batch-processing infrastructure. The plan introduces a tiered prediction architecture, ONNX-based inference optimization, sparse contact map representation, and a `pip install`-ready CLI that integrates with standard bioinformatics workflows.

---

### 2. Architecture Overview

#### 2.1 Tiered Prediction Pipeline

The core insight from the codebase: DeepFRI already supports two modes — GCN (structure-aware, takes `[cmap, seq]`) and CNN (sequence-only, takes `seq`). The `predict.py` router selects between `params['gcn']` and `params['cnn']` based on input type. We formalize this into a three-tier system:

| Tier | Input | Model | Expected Coverage | Quality |
|------|-------|-------|-------------------|---------|
| **T1: Structure-available** | PDB/npz contact map + sequence | GCN (GraphConv/MultiGraphConv) | ~5-15% of UHGP | Highest — full structural context |
| **T2: Template-derived** | Homology-transferred contact map + sequence | GCN with imputed cmap | ~40-60% of UHGP | High — structural signal from homologs |
| **T3: Sequence-only** | FASTA sequence | CNN (DeepCNN) or GCN with identity cmap (NoGraphConv) | 100% fallback | Moderate — no structural context |

**Rationale**: The `NoGraphConv` layer (lines 82-137 of `layers.py`) replaces the adjacency matrix with an identity matrix, making the GCN mathematically equivalent to a feedforward network over residue features. This already exists in the codebase as a fallback. Tier 2 uses homology search to borrow contact maps from known structures, preserving GCN accuracy without de novo structure prediction.

#### 2.2 Template-Based Contact Map Transfer (Tier 2)

For proteins without experimental or AlphaFold structures, compute contact maps from homologous templates:

1. **Pre-index a structure database**: Build an MMseqs2 index over:
   - AlphaFold DB (UHGP-relevant organisms: ~2M structures)
   - ESM Atlas (metagenomic structures, 617M predicted)
   - PDB (experimental structures, ~200K)

2. **Fast homology search**: For each query protein, run `mmseqs easy-search` against the indexed database (sensitivity -s 7.5). At 200K queries, MMseqs2 completes in ~10-30 minutes on 16 cores.

3. **Contact map extraction**: For the top hit above identity threshold (>30% sequence identity, >70% coverage), extract C-alpha distance matrix from the template structure and threshold at 10 Å (matching `cmap_thresh=10.0` used throughout the codebase).

4. **Alignment-based mapping**: Use the pairwise alignment from MMseqs2 to map template residue contacts onto query residue positions. Gaps receive no contacts (zero rows/columns in adjacency matrix).

**Storage optimization**: Store contact maps as sparse matrices (scipy.sparse CSR format, ~50x compression for typical proteins vs. dense NxN). A 300-residue protein's contact map: dense = 720 KB, sparse = ~15 KB.

#### 2.3 System Architecture Diagram

```
FASTA input (200K proteins)
       │
       ▼
┌──────────────┐
│  MMseqs2     │──→ Template hits DB
│  Homology    │
│  Search      │
└──────┬───────┘
       │
       ▼
┌──────────────────────────────────┐
│  Tier Router                     │
│  ├─ Has PDB/AlphaFold? → Tier 1 │
│  ├─ Has homolog >30%?  → Tier 2 │
│  └─ Otherwise          → Tier 3 │
└──────────────┬───────────────────┘
               │
    ┌──────────┼──────────┐
    ▼          ▼          ▼
  Tier 1     Tier 2     Tier 3
  (GCN)      (GCN)      (CNN)
    │          │          │
    └──────────┼──────────┘
               ▼
┌──────────────────────────┐
│  Batch Inference Engine  │
│  (ONNX Runtime / TF)    │
└──────────┬───────────────┘
           ▼
┌──────────────────────────┐
│  Output: GO annotations  │
│  + confidence + GradCAM  │
└──────────────────────────┘
```

---

### 3. Inference Optimization

#### 3.1 Current Bottlenecks

Analysis of `Predictor.py` reveals critical performance issues:

1. **Sequential prediction loop** (lines 142-153 in `predict_from_PDB_dir`): Each protein is loaded, preprocessed, and predicted individually with `self.model([A, S], training=False)`. No batching.

2. **In-memory accumulation**: `self.Y_hat = np.zeros((len(self.test_prot_list), len(self.goterms)))` allocates the full prediction matrix upfront. For 200K proteins × ~1500 GO terms × float64 = ~2.4 GB. All intermediate data (`self.data[chain]`) also stored, including full contact maps — this would require >100 GB RAM.

3. **Per-protein PDB parsing** (`load_predicted_PDB` in utils.py, lines 11-28): Uses a double loop (`O(n²)`) to compute distance matrices, with BioPython's PDBParser for each file. For a 500-residue protein this is ~250K distance computations.

4. **Contact map padding**: The GCN uses `pad_len=1200` for training batches, meaning every contact map is padded to 1200×1200 = 1.44M floats. This is the dominant memory consumer.

#### 3.2 Optimization Strategies

**A. Dynamic batching by sequence length**

Group proteins into length bins (e.g., 0-200, 200-400, 400-600, 600-800, 800+). Pad within each bin only to the max length of the bin, not to a global `pad_len=1200`. This reduces padding waste by ~60-80% for typical metagenomic proteins (median length ~300 residues).

| Length bin | Pad size | Memory per cmap (batch=32) | vs. global pad |
|------------|----------|---------------------------|----------------|
| 0-200      | 200×200  | 5 MB                      | 3% of 1200²    |
| 200-400    | 400×400  | 20 MB                     | 11%            |
| 400-600    | 600×600  | 46 MB                     | 25%            |
| 600-800    | 800×800  | 82 MB                     | 44%            |
| 800+       | dynamic  | varies                    | varies         |

**B. ONNX Runtime conversion**

Convert TF models to ONNX format for inference:
- TF model → `tf2onnx` → ONNX graph → ONNX Runtime
- Benefits: 2-4x CPU speedup via graph optimization, quantization support (INT8 for ~2x additional speedup with <1% accuracy loss), cross-platform without TF dependency
- GPU path: ONNX Runtime with CUDA EP matches or exceeds TF-GPU performance
- Eliminates the heavy `tensorflow-gpu==2.3.1` dependency for end users

**C. Streaming prediction with chunked I/O**

Replace the in-memory accumulation pattern:

```python
# Current: loads all data into memory
self.Y_hat = np.zeros((N, n_terms))  # 2.4 GB for 200K proteins

# Proposed: streaming chunked prediction
for chunk in protein_chunks(fasta, chunk_size=1000):
    batch = prepare_batch(chunk)  # dynamic padding
    predictions = model.predict(batch)
    write_chunk_to_output(predictions)  # append to CSV/Parquet
    del batch, predictions  # free memory
```

Peak memory: ~200 MB (one chunk) vs. >100 GB (all data).

**D. Parallelized contact map computation**

Replace the `O(n²)` Python loop in `load_predicted_PDB` with vectorized NumPy:

```python
# Current: nested Python loop (lines 22-26 of utils.py)
for x in range(len(residues)):
    for y in range(len(residues)):
        distances[x, y] = np.linalg.norm(one-two)

# Proposed: vectorized
coords = np.array([r["CA"].get_coord() for r in residues])
distances = np.sqrt(((coords[:, None] - coords[None, :]) ** 2).sum(-1))
```

Expected speedup: 50-100x for a 500-residue protein (from ~500ms to ~5ms).

#### 3.3 Performance Targets

| Configuration | Hardware | Throughput Target | Total Time (200K) | Peak Memory |
|---------------|----------|-------------------|--------------------|-------------|
| **Minimal** | Laptop, 4-core CPU, 16 GB RAM, no GPU | 5-10 proteins/sec | 6-12 hours | <4 GB |
| **Standard** | Workstation, 16-core CPU, 64 GB RAM, 1× GPU | 50-100 proteins/sec | 30-60 min | <16 GB |
| **Full HPC** | 32+ cores, 128 GB RAM, 4× GPU | 200-500 proteins/sec | 7-15 min | <32 GB |

**Breakdown of time per protein (minimal config, CPU):**

| Step | Time (ms) | Bottleneck |
|------|-----------|------------|
| Sequence encoding (seq2onehot) | 0.5 | Negligible |
| Contact map loading (sparse) | 2 | I/O |
| Batch padding + assembly | 1 | CPU |
| GCN forward pass (ONNX, CPU) | 80-150 | Compute-bound |
| Post-processing (threshold + GO lookup) | 0.5 | Negligible |
| **Total per protein (amortized over batch)** | **~100-150** | |

#### 3.4 Bottleneck Analysis and Scalability Ceilings

**Identified bottlenecks:**

1. **Contact map memory for long proteins**: A protein of length L requires an L×L float32 matrix. At L=2000 (rare but possible), this is 16 MB per protein. With batch_size=32, that's 512 MB for contact maps alone. **Mitigation**: Cap `pad_len` at 1500; for longer proteins, use a sliding window or reduce batch size dynamically.

2. **MMseqs2 homology search** (Tier 2): The search itself is fast (~30 min for 200K queries), but extracting contact maps from 100K+ template PDB files is I/O-bound. **Mitigation**: Pre-compute and cache a contact map database in HDF5 format. One-time cost: ~2 hours; amortized to zero for subsequent runs.

3. **GradCAM computation**: The current `compute_GradCAM` method (Predictor.py lines 223-241) iterates over every (protein, GO term) pair with a full backward pass. For 200K proteins × ~5 predicted GO terms each = 1M gradient computations. **Mitigation**: Make GradCAM opt-in (not default). When requested, batch the gradient computations and limit to top-k predictions per protein (default k=3).

4. **Disk I/O for PDB files**: Loading 200K individual PDB files is slow due to filesystem metadata overhead. **Mitigation**: Use a pre-processed contact map archive (single HDF5 or tar file) instead of individual PDB files.

5. **Model loading time**: Loading TF HDF5 models with custom layers takes 5-15 seconds per ontology. With 4 ontologies (MF, BP, CC, EC), that's ~1 minute of startup. **Mitigation**: Load all models once at startup; ONNX models load in <1 second each.

**Scalability ceiling**: At ~500K proteins, the MMseqs2 homology search remains fast, but the contact map cache grows to ~50 GB (at 100 KB average per sparse cmap). Beyond 1M proteins, consider a distributed compute approach (Nextflow/Snakemake parallelism across nodes). The GCN inference itself is embarrassingly parallel and scales linearly.

**Missing benchmarks to establish:**
- Actual Tier 2 accuracy vs. Tier 1 (template-transferred cmap accuracy degrades below 30% identity — validate this threshold)
- ONNX INT8 quantization accuracy loss on GO term prediction (test on CAFA benchmark set)
- Memory usage curve as a function of protein length distribution (needs UHGP length histogram)
- End-to-end wall time on real UHGP data with real hardware (not just per-protein estimates)

---

### 4. Storage Strategy

#### 4.1 Contact Map Storage

| Format | Size per protein (avg 300 res) | 200K proteins | Random access |
|--------|-------------------------------|---------------|---------------|
| Dense NPZ (current) | 720 KB | 144 GB | Yes |
| Sparse CSR (proposed) | 15 KB | 3 GB | Yes |
| HDF5 archive | 12 KB (compressed) | 2.4 GB | Yes (chunked) |
| No storage (compute on-the-fly) | 0 | 0 | N/A |

**Recommendation**: HDF5 archive with LZ4 compression. Random access by protein ID via HDF5 group keys. Total storage for 200K proteins: ~2.5 GB.

#### 4.2 Model Storage

| Component | Size | Notes |
|-----------|------|-------|
| GCN models (4 ontologies, TF HDF5) | ~200 MB | Current format |
| GCN models (ONNX, quantized INT8) | ~50 MB | 4x smaller |
| LSTM language model | ~100 MB | Pre-trained, frozen |
| MMseqs2 structure index | ~5-20 GB | One-time download |
| **Total (without index)** | **~150-300 MB** | Fits in pip package |

---

### 5. CLI and Packaging Design

#### 5.1 Installation

```bash
pip install deepfri-scale

# First run downloads models (~300 MB) and optional structure index
deepfri setup  # downloads models
deepfri setup --with-structures  # downloads models + MMseqs2 index (20 GB)
```

**Dependencies** (replacing current pinned versions):
- `onnxruntime` (CPU) or `onnxruntime-gpu` (optional)
- `numpy`, `biopython`, `scipy`, `h5py`
- `mmseqs2` (optional, for Tier 2; installable via conda or binary)
- Drops: `tensorflow-gpu==2.3.1`, `networkx==2.4`, `scikit-learn==0.23.1`

#### 5.2 CLI Interface

```bash
# Minimal: sequence-only annotation (Tier 3, works everywhere)
deepfri predict -i proteins.fasta -o results.tsv

# With structures: PDB directory (Tier 1)
deepfri predict -i proteins.fasta --structures ./pdb_dir/ -o results.tsv

# With homology search (Tier 1+2+3 auto-routing)
deepfri predict -i proteins.fasta --structure-db /path/to/afdb_index -o results.tsv

# Select ontologies
deepfri predict -i proteins.fasta -ont mf bp cc -o results.tsv

# With interpretability
deepfri predict -i proteins.fasta --explain --explain-top-k 3 -o results.tsv

# Performance tuning
deepfri predict -i proteins.fasta --batch-size 64 --num-workers 4 --device cuda -o results.tsv

# Integration mode: output in standard annotation format
deepfri predict -i proteins.fasta --format eggnog -o results.tsv
```

#### 5.3 Output Formats

**Default TSV** (compatible with downstream tools):
```
#query_protein  GO_term    score  GO_name                ontology  tier  evidence
UHGP_001        GO:0003824 0.92   catalytic activity     MF        T1    structure
UHGP_001        GO:0016787 0.85   hydrolase activity     MF        T1    structure
UHGP_002        GO:0005524 0.71   ATP binding            MF        T2    template:AF-Q9Y2K2
```

**Extended JSON** (with GradCAM saliency, when `--explain` is used):
```json
{
  "UHGP_001": {
    "predictions": [{"go_term": "GO:0003824", "score": 0.92, "name": "catalytic activity"}],
    "tier": "T1",
    "saliency": {"GO:0003824": {"residues": [0.1, 0.3, 0.95, ...], "top_residues": ["D45", "H78", "E120"]}}
  }
}
```

---

### 6. Interpretability

#### 6.1 GradCAM Residue Attribution (Existing)

The codebase already implements GradCAM (`Predictor.py` lines 15-46). The `GradCAM` class computes per-residue saliency for each predicted GO term. Current limitations:
- Only available for MF and EC (`if ont in ['mf', 'ec']` on line 54 of `predict.py`)
- Requires all data to be held in memory (`self.data[chain]`)
- No biological interpretation layer

#### 6.2 Enhanced Interpretability Pipeline

**A. Functional residue identification**: Map high-saliency residues (GradCAM score > 0.7) to known functional annotations:
- UniProt feature annotations (active sites, binding sites, metal coordination)
- Pfam domain boundaries
- InterPro signatures

Output example:
```
UHGP_001 → GO:0016787 (hydrolase activity), score=0.85
  Key residues: D45 (active site, Pfam:PF00561), H78 (metal binding), E120 (catalytic)
  Confidence: HIGH (3/3 key residues match known hydrolase catalytic triad)
```

**B. Prediction confidence stratification**:
- **High confidence** (score > 0.7 + structural tier T1/T2 + GradCAM matches known sites): Report as primary annotation
- **Medium confidence** (score 0.3-0.7 OR tier T3): Report with caveat
- **Low confidence** (score < 0.3): Suppress unless `--show-all` flag

**C. Comparative evidence**: For Tier 2 predictions, report the template protein and its known annotations. This gives biologists a "reason" for the prediction: "Predicted as hydrolase because 65% identical to UniProt:Q9Y2K2 (known hydrolase, crystal structure 3ABC)."

**D. Batch-level GradCAM optimization**: Instead of computing GradCAM for all predictions (current approach), compute only for:
- Top-k GO terms per protein (default k=3)
- Only when `--explain` flag is set
- Batch gradient computations: process 32 proteins simultaneously through the gradient tape

Expected overhead: +30% inference time when enabled, vs. +300% in current implementation.

#### 6.3 Performance Impact of Interpretability

| Mode | Time per protein (CPU) | Memory overhead |
|------|----------------------|-----------------|
| Prediction only | 100-150 ms | Baseline |
| + GradCAM (top-3) | 150-200 ms | +50 MB per batch |
| + Functional annotation lookup | 160-210 ms | +200 MB (UniProt index, loaded once) |
| + Full GradCAM (all GO terms) | 500-1000 ms | +200 MB per batch |

---

### 7. Workflow Integration

#### 7.1 Standard Bioinformatics Pipeline Integration

**Snakemake rule:**
```yaml
rule deepfri_annotate:
    input: "proteins.fasta"
    output: "deepfri_annotations.tsv"
    conda: "envs/deepfri.yaml"
    shell: "deepfri predict -i {input} -ont mf bp cc -o {output}"
```

**Nextflow process:**
```groovy
process deepfri {
    input: path(fasta)
    output: path("annotations.tsv")
    script: "deepfri predict -i ${fasta} -ont mf bp cc -o annotations.tsv"
}
```

#### 7.2 Complementary Tool Integration

DeepFRI fills a specific niche alongside existing tools:

| Tool | Method | DeepFRI complement |
|------|--------|-------------------|
| EggNOG-mapper | Orthology-based GO transfer | DeepFRI predicts for proteins with no orthologs (novel families) |
| InterProScan | Domain/signature matching | DeepFRI captures structural context beyond domain boundaries |
| HUMAnN | Pathway abundance | DeepFRI provides per-protein GO; can feed into pathway enrichment |
| DIAMOND/BLAST | Sequence similarity | DeepFRI adds structure-aware predictions as an additional evidence line |

**Merge utility:**
```bash
# Combine EggNOG and DeepFRI annotations
deepfri merge --eggnog eggnog_results.tsv --deepfri deepfri_results.tsv -o combined.tsv
```

This produces a unified annotation table with evidence source tracking, resolving conflicts by prioritizing experimental evidence > EggNOG orthology > DeepFRI structural > DeepFRI sequence-only.

#### 7.3 Python API for Programmatic Use

```python
from deepfri import DeepFRIPredictor

predictor = DeepFRIPredictor(device="cpu", ontologies=["mf", "bp"])
results = predictor.predict_fasta("proteins.fasta", batch_size=64)

for protein_id, annotations in results.iter_predictions():
    for go_term, score, name in annotations:
        print(f"{protein_id}\t{go_term}\t{score:.3f}\t{name}")
```

---

### 8. Modularity and Future Extensions

#### 8.1 Plugin Architecture

```
deepfri/
├── core/
│   ├── models/          # ONNX model loading, inference
│   ├── io/              # FASTA, PDB, HDF5 readers/writers
│   └── batch/           # Dynamic batching, chunked processing
├── features/
│   ├── contact_map.py   # Contact map extraction, sparse storage
│   ├── sequence.py      # seq2onehot, PLM embeddings
│   ├── homology.py      # MMseqs2 template search
│   └── ppi.py           # [Future] Protein-protein interaction features
├── interpret/
│   ├── gradcam.py       # GradCAM computation
│   ├── functional.py    # UniProt/Pfam annotation overlay
│   └── confidence.py    # Confidence stratification
├── cli/
│   ├── predict.py       # Main CLI entry point
│   ├── setup.py         # Model download
│   └── merge.py         # Annotation merging
└── integrations/
    ├── eggnog.py         # EggNOG format adapter
    └── nextflow.py       # Nextflow helper
```

#### 8.2 Protein-Protein Interaction Extension Point

The GCN architecture naturally extends to PPI features. The current model takes `[cmap, seq]` — a single adjacency matrix and feature matrix. For PPI:

1. **Inter-protein contact graph**: Construct a joint adjacency matrix where intra-protein contacts are on the diagonal blocks, and inter-protein contacts (from complex structures or predicted interfaces) form off-diagonal blocks.

2. **Multi-graph extension**: The `MultiGraphConv` layer already supports multiple adjacency matrices (it concatenates features from 3 normalized forms of A). Extend this to accept a second adjacency matrix representing PPI contacts.

3. **Feature namespace**: The `features/ppi.py` module would provide:
   - PPI contact extraction from complex PDB files
   - STRING database integration for predicted interactions
   - Joint contact map construction

This requires no architectural changes to the GCN — only a new adjacency matrix input channel.

---

### 9. Testing and Validation

#### 9.1 Model Accuracy Validation

| Test | Dataset | Metric | Acceptance Criteria |
|------|---------|--------|---------------------|
| Tier 1 vs. original DeepFRI | CAFA3 benchmark set | F-max, AUPR | Within 1% of published results |
| Tier 2 accuracy | CAFA3, structures removed, templates used | F-max | >90% of Tier 1 F-max |
| Tier 3 accuracy | CAFA3, sequence-only mode | F-max | Match published CNN baseline |
| ONNX vs. TF parity | 1000 random proteins | Max absolute prediction difference | <1e-5 |
| INT8 quantization | CAFA3 | F-max degradation | <2% relative drop |

#### 9.2 Performance Benchmarks

| Test | Metric | Target |
|------|--------|--------|
| End-to-end 200K proteins (GPU workstation) | Wall time | <60 minutes |
| End-to-end 200K proteins (laptop CPU) | Wall time | <12 hours |
| Peak memory (200K, laptop) | RSS | <4 GB |
| Peak memory (200K, workstation) | RSS | <16 GB |
| Single protein latency (cold start) | Time to first prediction | <10 seconds |
| Single protein latency (warm) | Per-protein time | <200 ms (CPU), <20 ms (GPU) |
| MMseqs2 search (200K queries) | Wall time | <30 minutes (16 cores) |

#### 9.3 Integration Tests

- `pip install` in clean virtual environment (Python 3.9-3.12)
- CLI smoke test: `deepfri predict -i test.fasta -ont mf -o out.tsv`
- Output format validation: parseable by downstream tools
- Reproducibility: identical results across runs with same input
- Graceful degradation: correct behavior when MMseqs2 not installed (falls back to Tier 3)

#### 9.4 Stress Testing and Capacity Planning

| Scenario | Proteins | Expected behavior |
|----------|----------|-------------------|
| Normal load | 200K UHGP | Completes within targets above |
| Peak load | 1M proteins (full UHGP + UHGP-50) | Linear scaling; ~5x normal time |
| Memory stress | 200K proteins, 8 GB RAM limit | Streaming mode; slower but completes |
| Long proteins | 10K proteins, all >1000 residues | Dynamic batch size reduction; 2-3x slower |
| Degenerate input | 200K identical sequences | Deduplication catches this; <1 min |

---

### 10. Resource Requirements Summary

#### 10.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|-------------|
| CPU | 4+ cores (Apple M1/Intel i5 or better) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 2 GB (models + software) |
| GPU | Not required |
| Network | Required for initial model download only |
| Time (200K proteins, Tier 3 only) | ~6-12 hours |
| Time (200K proteins, Tier 1+2+3) | ~8-14 hours (includes homology search) |

#### 10.2 Full Configuration (Bioinformatician's Workstation)

| Resource | Requirement |
|----------|-------------|
| CPU | 16+ cores |
| RAM | 64 GB |
| Disk | 25 GB (models + structure index + cached cmaps) |
| GPU | 1× NVIDIA GPU with 8+ GB VRAM (RTX 3070 or better) |
| Time (200K proteins, Tier 1+2+3) | 30-60 minutes |

#### 10.3 HPC Node

| Resource | Requirement |
|----------|-------------|
| CPU | 32+ cores |
| RAM | 128 GB |
| Disk | 50 GB (local scratch) |
| GPU | 4× NVIDIA A100/V100 |
| Time (200K proteins, Tier 1+2+3) | 7-15 minutes |

---

### 11. Implementation Phases

#### Phase 1: Core Infrastructure (Weeks 1-3)
- ONNX model conversion and validation against TF baseline
- Streaming batch inference engine with dynamic padding
- Vectorized contact map computation
- Basic CLI with FASTA input and TSV output
- `pip install` packaging with model auto-download

#### Phase 2: Structure Integration (Weeks 4-6)
- MMseqs2-based homology search integration
- Template contact map extraction and transfer pipeline
- HDF5 contact map cache
- Tier routing logic
- Tier 2 accuracy validation on CAFA benchmark

#### Phase 3: Interpretability and Integration (Weeks 7-9)
- Batched GradCAM computation
- Functional residue annotation overlay (UniProt/Pfam)
- Confidence stratification
- EggNOG-mapper output format compatibility
- Snakemake/Nextflow example workflows

#### Phase 4: Optimization and Validation (Weeks 10-12)
- INT8 quantization and accuracy validation
- Multi-GPU inference support
- End-to-end benchmarking on full UHGP 200K
- Stress testing (1M protein scenario)
- Documentation, tutorials, and UHGP case study

---

### 12. Risk Assessment

| Risk | Impact | Probability | Mitigation |
|------|--------|-------------|------------|
| Tier 2 accuracy significantly worse than Tier 1 | Medium — reduces value proposition | Low (literature supports >30% identity transfer) | Validate early; adjust identity threshold; fall back to Tier 3 |
| ONNX conversion breaks custom layers | High — blocks core optimization | Medium (custom GConv layers) | Implement ONNX custom ops; fallback to TF SavedModel |
| Memory OOM on laptop with long proteins | Medium — user experience | Medium | Dynamic batch size; length cap; clear error messages |
| MMseqs2 not available on target system | Low — only affects Tier 2 | High (biologists may not have it) | Make optional; Tier 3 always works; provide conda recipe |
| TensorFlow 2.3 incompatibility with modern Python | High — blocks installation | High (TF 2.3 doesn't support Python 3.10+) | ONNX conversion eliminates TF runtime dependency entirely |
