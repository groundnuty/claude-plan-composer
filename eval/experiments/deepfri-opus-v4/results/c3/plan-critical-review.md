# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

### Executive Summary

This plan addresses scaling DeepFRI from single-protein analysis to 200K+ protein annotation for the UHGP catalog. The core strategy is: (1) avoid de novo structure prediction entirely by using a contact map retrieval pipeline backed by pre-computed structure databases, (2) fall back to the CNN sequence-only model when no structural homolog exists, (3) convert the TensorFlow inference to ONNX Runtime for batch-optimized CPU/GPU execution, and (4) package everything as a single `pip install`-able CLI tool.

**Devil's advocate caveat**: This plan is ambitious. The biggest risk is that the contact map transfer strategy may produce low-quality contact maps for truly novel proteins (no homologs in any database), silently degrading GCN predictions without users knowing. The second biggest risk is that ONNX conversion of DeepFRI's custom Keras layers (MultiGraphConv, SumPooling, FuncPredictor) may be non-trivial and could require reimplementation. These risks are addressed explicitly in each section.

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 Problem Analysis

DeepFRI's GCN requires a protein contact map (binary adjacency matrix derived from C-alpha distances < 10 Angstroms). The UHGP catalog contains ~170M proteins at full resolution, with 200K as the target subset. Most of these are from uncultured gut microbes with no experimental structures.

Running AlphaFold2 or ESMFold on 200K proteins is computationally prohibitive for the target user base (a biologist's laptop). AlphaFold2 requires MSA computation (~minutes per protein); ESMFold is faster but still needs a GPU and ~seconds per protein at scale.

### 1.2 Proposed Architecture: Three-Tier Contact Map Resolution

**Tier 1: Pre-computed Structure Lookup** (~60-70% of proteins expected)
- Search each query protein against the AlphaFold Database (214M+ structures) and PDB using MMseqs2 sequence search
- For hits above a sequence identity threshold (>30%), download the AlphaFold structure and compute the contact map directly
- Store retrieved contact maps in a local compressed cache (NPZ format, ~5-20 KB per protein)

**Tier 2: Contact Map Transfer via Structural Alignment** (~15-25% of proteins)
- For proteins with weaker homologs (20-30% sequence identity), use Foldseek to search structure databases with seed structures
- Align the query sequence to the structural template, transfer the contact map with gap handling
- Quality filter: reject transferred maps where alignment coverage < 70% of the query

**Tier 3: Sequence-Only CNN Fallback** (~10-20% of proteins)
- For proteins with no detectable structural homolog, use DeepFRI's built-in CNN model (sequence-only mode)
- The CNN model accepts one-hot encoded sequences (26-dimensional) without any structure input
- Tag these predictions with a "sequence-only" flag in output so users know the prediction basis

### 1.3 Critical Assessment

**Weakness 1**: The 30% identity threshold for Tier 1 is somewhat arbitrary. Below ~30% identity, homology models can have significant structural errors, especially in loop regions. Contact maps derived from erroneous structures could mislead the GCN. *Mitigation*: Use the AlphaFold pLDDT confidence score per residue; mask contact map regions where template pLDDT < 50.

**Weakness 2**: The Tier 2 contact map transfer assumes structural conservation despite low sequence identity. This works well for globular domains but fails for intrinsically disordered regions and novel folds. *Mitigation*: Annotate each prediction with the tier that produced it, plus a confidence modifier based on template quality.

**Weakness 3**: The CNN fallback (Tier 3) has measurably lower accuracy than the GCN. The original DeepFRI paper shows ~5-15% lower Fmax for sequence-only predictions depending on ontology. *Mitigation*: This is an honest accuracy cost — the alternative is no prediction at all. Flag these clearly. Consider that the DeepFRI authors note "the sequence branch has the largest weight," so even imperfect contact maps have relatively minor effect on final predictions.

**Weakness 4**: We assume AlphaFold DB coverage of gut microbial proteins is high. In reality, UHGP proteins from uncultured organisms may not have UniProt entries and therefore no AlphaFold predictions. *Mitigation*: Measure actual coverage in Phase 1 (see implementation plan). If coverage is <50%, we may need to add ESMFold as a Tier 1.5 for GPU-equipped users.

### 1.4 Contact Map Database Architecture

```
Structure DB Index (built once, shipped as download)
├── mmseqs2_index/          # Sequence search index (~10 GB)
│   ├── AlphaFold DB clustered at 50% identity
│   └── PDB sequences
├── foldseek_index/         # Structure search index (~15 GB)
│   └── AlphaFold DB + PDB structures in 3Di encoding
└── contact_map_cache/      # Pre-computed contact maps (~2 GB for 200K)
    └── {uniprot_id}.npz    # Sparse binary matrix + sequence
```

For the minimal hardware case (laptop), the full database indices can be replaced with a pre-computed mapping file that covers the UHGP-50 representative sequences (~4.7M clusters). Users would download only the relevant subset.

---

## 2. Strategies for Leveraging Structures for Novel Microbial Targets

### 2.1 Pre-built UHGP Structure Index

For the specific 200K UHGP target, pre-compute all contact maps during the release build:

1. Run MMseqs2 search of all 200K UHGP sequences against AlphaFold DB + PDB
2. For each match, extract the contact map and store it
3. Package the result as a downloadable archive (~500 MB estimated for 200K proteins at ~2.5 KB avg compressed per map)

This shifts the computational cost from the user to the release pipeline. A biologist downloads the pre-built index and runs inference immediately.

### 2.2 On-the-fly Contact Map Resolution for Custom Proteins

For users with their own protein sequences (not UHGP), the tool should support:

```bash
deepfri-scale predict \
  --fasta my_proteins.fasta \
  --structure-db /path/to/alphafold_db \
  --output results/ \
  --threads 8
```

The pipeline:
1. MMseqs2 search (seconds for 200K queries against clustered DB)
2. Contact map extraction/transfer (parallelized across threads)
3. Batch GCN/CNN inference

### 2.3 Critical Assessment

**Weakness**: Pre-building the UHGP index creates a maintenance burden. As AlphaFold DB updates (new structures, improved models), the index becomes stale. *Mitigation*: Version the index. Provide a rebuild script. But honestly, for most users, a 6-month-old index is fine — structural biology doesn't change that fast.

**Weakness**: The pre-built index approach doesn't generalize to other metagenomics datasets (ocean, soil, etc.). Each new dataset requires a new index build. *Mitigation*: Provide the build pipeline as a CLI subcommand (`deepfri-scale build-index`), but acknowledge that it requires a workstation (not a laptop) to run.

**Alternative considered and rejected**: Running ESMFold locally for all proteins. ESMFold is fast (~1-2 seconds per protein on GPU) but requires a GPU with >=16 GB VRAM and downloading the ~15 GB model. This violates the "biologist's laptop" constraint. However, it should be offered as an optional Tier 1.5 for users with GPU access, controlled by a `--use-esmfold` flag.

---

## 3. Inference Optimization for 200K+ Proteins

### 3.1 Current Bottlenecks in DeepFRI

From the codebase analysis:
- **Single-protein inference loop**: The `Predictor` class processes one protein at a time, accumulating results in Python lists
- **TensorFlow 2.3.1 dependency**: Outdated TF version with no XLA compilation or mixed precision
- **No batching**: `self.model([A, S], training=False)` is called per-protein with individual adjacency matrices
- **Model loading overhead**: The Keras model + JSON metadata are loaded per-ontology, and there are 4 ontologies (mf, bp, cc, ec)

### 3.2 Optimization Strategy

#### Phase 1: Batch Inference with Dynamic Padding

Group proteins by sequence length into bins (e.g., 0-200, 200-500, 500-1000, 1000+ residues). Within each bin:
- Pad adjacency matrices and sequence encodings to the bin's max length
- Stack into batch tensors: `A_batch: (batch_size, max_len, max_len)`, `S_batch: (batch_size, max_len, 26)`
- Run single forward pass per batch

**Batch sizes by hardware**:
- CPU (laptop): batch_size=8, expect ~0.5-2 seconds per batch
- GPU (workstation): batch_size=64-128, expect ~0.05-0.1 seconds per batch

**Estimated throughput**:
- CPU: ~200K proteins / (200K/8 batches * 1s/batch) = ~7 hours
- GPU: ~200K proteins / (200K/64 batches * 0.075s/batch) = ~4 minutes

#### Phase 2: ONNX Runtime Conversion

Convert the TensorFlow/Keras model to ONNX format using tf2onnx:

```python
import tf2onnx
spec = (
    tf.TensorSpec((None, None, None), tf.float32, name="adjacency"),
    tf.TensorSpec((None, None, 26), tf.float32, name="sequence"),
)
model_proto, _ = tf2onnx.convert.from_keras(model, input_signature=spec)
```

Benefits:
- ONNX Runtime CPU inference is typically 1.5-3x faster than TensorFlow
- ONNX Runtime GPU (CUDAExecutionProvider) adds TensorRT-like optimizations
- Eliminates the heavy TensorFlow dependency (~500 MB) for end users
- Single runtime for CPU and GPU with provider switching

**Risk**: DeepFRI uses custom Keras layers (MultiGraphConv, GraphConv, FuncPredictor, SumPooling). These may not have direct ONNX operator mappings. *Mitigation*:
1. First attempt: convert the full model. If custom ops fail, decompose them into standard ops (MatMul, Add, Sigmoid) before conversion
2. Fallback: rewrite the forward pass in pure numpy/scipy for CPU (no framework dependency at all). The GCN is relatively simple: it's matrix multiplications of adjacency * features * weights with activation functions
3. Profile to ensure ONNX conversion actually helps. If TF-Lite is easier to convert, use that instead

#### Phase 3: Multi-ontology Parallel Prediction

Currently, each ontology (mf, bp, cc, ec) is predicted sequentially. Since they share input processing but have independent models:
- Load all 4 models into memory (combined ~200 MB)
- Process input features once, then run 4 model inferences
- On GPU, use CUDA streams for concurrent execution
- On CPU with multiple cores, use thread pool for parallel ontology inference

#### Phase 4: Memory-Efficient Streaming

For very large inputs (>500K proteins), don't load everything into memory:
- Read FASTA in chunks of 10K proteins
- Process each chunk through the full pipeline (contact map resolution -> batching -> inference)
- Append results to output file incrementally
- Peak memory: ~2-4 GB for the largest chunk (dominated by adjacency matrices for long proteins)

### 3.3 Critical Assessment

**Weakness**: The throughput estimates assume contact map retrieval is not the bottleneck. MMseqs2 search of 200K queries against AlphaFold DB could take 10-30 minutes even with fast hardware. The actual bottleneck may be I/O, not inference. *Mitigation*: Pipeline the search and inference stages; begin inference on resolved proteins while still searching for remaining ones.

**Weakness**: Dynamic padding wastes computation. A protein of length 100 padded to 500 has a 500x500 adjacency matrix (25x overhead). *Mitigation*: Use tighter bins (50-residue increments) and sparse matrix representations where supported by the runtime.

**Weakness**: ONNX conversion of variable-size graph inputs (dynamic adjacency matrices) is a known pain point. Fixed-batch-size ONNX models are much faster than dynamic ones (reported 50x difference). *Mitigation*: Create multiple ONNX models for different length bins, each with fixed input shapes. This increases model management complexity but maximizes runtime performance.

**Alternative considered**: Rewrite model in PyTorch/PyG. This would give native sparse tensor support, better dynamic batching, and TorchScript compilation. However, it's a large engineering effort and introduces risks of accuracy divergence from the original TensorFlow weights. Rejected for the initial version but could be a long-term goal.

---

## 4. CLI and Packaging Design

### 4.1 Package Structure

```
deepfri-scale/
├── pyproject.toml          # PEP 621 metadata
├── src/
│   └── deepfri_scale/
│       ├── __init__.py
│       ├── cli.py           # Click-based CLI
│       ├── predict.py       # Core prediction orchestrator
│       ├── contact_maps/
│       │   ├── resolver.py  # Three-tier resolution logic
│       │   ├── mmseqs.py    # MMseqs2 wrapper
│       │   ├── foldseek.py  # Foldseek wrapper
│       │   └── cache.py     # Local contact map cache
│       ├── models/
│       │   ├── loader.py    # ONNX/TF model loading
│       │   ├── batch.py     # Dynamic batching
│       │   └── gcn.py       # GCN inference wrapper
│       ├── interpret/
│       │   ├── gradcam.py   # GradCAM saliency
│       │   └── report.py    # Human-readable reports
│       ├── io/
│       │   ├── fasta.py     # FASTA streaming reader
│       │   ├── output.py    # CSV/JSON/TSV writers
│       │   └── gff.py       # GFF3 annotation output
│       └── extensions/      # Future PPI module hook
│           └── __init__.py
├── tests/
├── models/                  # Downloaded model weights
└── data/                    # Downloaded indices
```

### 4.2 CLI Design

```bash
# Basic usage — biologist with FASTA file
deepfri-scale predict -i proteins.fasta -o results/

# First-time setup (downloads models + index)
deepfri-scale setup --preset uhgp  # Downloads UHGP contact map index (~500 MB)
deepfri-scale setup --preset minimal  # Downloads models only (~200 MB)

# Advanced usage — bioinformatician
deepfri-scale predict \
  -i proteins.fasta \
  -o results/ \
  --ontology mf,bp \
  --structure-db /data/alphafold_db \
  --batch-size 128 \
  --device gpu \
  --threads 16 \
  --interpretability full \
  --output-format tsv,gff3

# Build custom contact map index
deepfri-scale build-index \
  --fasta custom_proteins.fasta \
  --structure-db /data/alphafold_db \
  --output /data/custom_index/ \
  --threads 32

# Show prediction details with interpretation
deepfri-scale explain \
  --results results/predictions.json \
  --protein UHGP_00001 \
  --go-term GO:0005509
```

### 4.3 Installation

```bash
# Minimal (CPU only, no structure search)
pip install deepfri-scale

# Full (with structure search dependencies)
pip install deepfri-scale[full]

# With GPU support
pip install deepfri-scale[gpu]
```

Dependencies by install tier:
- **Base**: onnxruntime, numpy, biopython, click, tqdm, scipy
- **Full**: base + mmseqs2 (binary, installed via conda or auto-downloaded), foldseek (binary)
- **GPU**: base + onnxruntime-gpu (replaces onnxruntime)

### 4.4 External Binary Management

MMseqs2 and Foldseek are C++ binaries, not Python packages. Options:
1. **Preferred**: Detect if already installed (common in bioinformatics environments). If not, auto-download pre-compiled static binaries for the user's platform (Linux x86_64, macOS ARM64) to `~/.deepfri-scale/bin/`
2. **Fallback**: Instruct user to install via conda: `conda install -c bioconda mmseqs2 foldseek`

### 4.5 Critical Assessment

**Weakness**: Shipping pre-compiled binaries is fragile across OS/architecture combinations. macOS ARM (M1/M2/M3) vs Intel, Linux glibc versions, etc. *Mitigation*: Use the bioconda static builds which are well-tested. Provide a `--check-deps` command that validates the installation.

**Weakness**: The `setup` download step is a UX friction point. Biologists expect `pip install && run`. Requiring a separate `deepfri-scale setup` before first use is a departure. *Mitigation*: Auto-trigger setup on first `predict` if models aren't found, with a progress bar. Cache in `~/.deepfri-scale/`.

**Weakness**: ONNX Runtime has its own version compatibility issues across platforms. GPU support requires CUDA toolkit. *Mitigation*: Default to CPU-only ONNX Runtime (no CUDA dependency). GPU is opt-in.

---

## 5. Interpretability

### 5.1 Current State

DeepFRI includes a GradCAM implementation that produces per-residue saliency maps for each predicted GO term. Recent analysis (arXiv:2512.00642) shows that GradCAM in DeepFRI is the least sparse method — it highlights broad regions rather than pinpointing specific active sites. This is both a strength (robust) and weakness (not precise enough for biologists who want to know "which exact residues matter").

### 5.2 Multi-Layer Interpretability Strategy

#### Layer 1: Confidence Scoring (per prediction)

For each GO term prediction:
- **Model confidence**: Raw sigmoid score from DeepFRI (0-1)
- **Structure basis**: Which tier provided the contact map (Tier 1/2/3)
- **Template quality**: pLDDT of the structural template (if applicable)
- **Combined confidence**: Weighted combination, downweighting Tier 3 (sequence-only) predictions

Output format:
```
Protein     GO_Term      Score  Confidence  Structure_Basis  Template_pLDDT
UHGP_00001  GO:0005509   0.998  high        tier1_alphafold  92.3
UHGP_00002  GO:0016787   0.834  medium      tier2_transfer   67.1
UHGP_00003  GO:0003674   0.612  low         tier3_seq_only   N/A
```

#### Layer 2: Residue-Level Attribution (on demand)

GradCAM saliency maps for high-confidence predictions:
- Compute for top-N GO terms per protein (default N=3) to limit computation
- Window-averaged smoothing (existing viz_gradCAM approach)
- Report residues with saliency > 2 standard deviations above mean
- Cross-reference high-saliency residues with known functional domains (Pfam/InterPro annotations)

#### Layer 3: Biological Context (automated cross-referencing)

For each predicted GO term, automatically retrieve:
- Parent/child terms in the GO hierarchy to show specificity
- Known proteins with the same GO term that are similar to the query (from the MMseqs2 search)
- Whether the predicted function is consistent with the protein's taxonomic origin

Output as a machine-readable JSON report and a human-readable summary:

```
UHGP_00001: calcium ion binding (GO:0005509)
  Confidence: 0.998 (high)
  Evidence: Structure-based (AlphaFold model, pLDDT=92.3)
  Key residues: D51, D53, E59, E62 (EF-hand motif, saliency > 0.8)
  Domain match: PF00036 (EF-hand domain) — consistent
  Similar annotated proteins: P02631 (Parvalbumin, 45% identity)
  Taxonomic context: EF-hand proteins common in Firmicutes — plausible
```

#### Layer 4: Comparative Validation Hooks

Provide commands to cross-validate predictions against external tools:
```bash
# Compare with InterProScan annotations
deepfri-scale compare --results results/ --interproscan interpro_results.tsv

# Compare with EggNOG-mapper annotations
deepfri-scale compare --results results/ --eggnog eggnog_results.tsv
```

### 5.3 Critical Assessment

**Weakness**: GradCAM saliency maps for all 200K proteins at full resolution is computationally expensive and produces massive output. At scale, most users will never look at individual residue maps. *Mitigation*: Make interpretability opt-in and tiered. Default: Layer 1 only (confidence scores). `--interpretability full`: all layers. `--interpretability explain --protein X`: detailed report for specific proteins of interest.

**Weakness**: The automated cross-referencing (Layer 3) requires additional databases (Pfam, InterPro, GO hierarchy, taxonomy). This bloats the installation. *Mitigation*: Use lightweight pre-processed lookups. The GO hierarchy is a small OBO file (~10 MB). Pfam domain-to-GO mappings are a ~5 MB TSV. Ship these as part of the model package.

**Weakness**: "Biologists distrust opaque AI" is true, but even with interpretability, domain experts may question whether GradCAM actually identifies functional residues vs. conserved-but-nonfunctional positions. The arXiv analysis confirms this concern. *Mitigation*: Be transparent about this limitation in documentation. Frame saliency as "regions the model considers important" not "functional sites." Let biologists apply their own domain knowledge to evaluate.

**Missing alternative**: SHAP values or attention-based interpretability could complement GradCAM. However, SHAP is prohibitively slow for 200K proteins, and the GCN architecture doesn't have attention mechanisms (unless using GAT variant). Stick with GradCAM for now but architect the interpretability module to be pluggable.

---

## 6. Integration with Bioinformatics Workflows

### 6.1 Standard Output Formats

- **TSV**: EggNOG-mapper compatible format for direct comparison
- **GFF3**: Standard genome annotation format for loading into genome browsers
- **JSON**: Programmatic access with full prediction details
- **CSV**: Legacy format matching original DeepFRI output

### 6.2 Pipeline Integration Points

#### Nextflow / Snakemake Module

Provide a ready-made Nextflow process and Snakemake rule:

```nextflow
process deepfri_annotate {
    input:
    path fasta

    output:
    path "deepfri_results/*.tsv"

    script:
    """
    deepfri-scale predict -i ${fasta} -o deepfri_results/ --output-format tsv
    """
}
```

#### Containerization

- Docker image with all dependencies pre-installed (including MMseqs2, Foldseek, models)
- Singularity/Apptainer compatible for HPC clusters
- Image size target: < 5 GB (models dominate)

#### Standard Streams

Support stdin/stdout for Unix pipeline composition:
```bash
cat proteins.fasta | deepfri-scale predict --output-format tsv > annotations.tsv
```

### 6.3 Annotation Merging

Provide a merge utility that combines DeepFRI predictions with other annotation sources:
```bash
deepfri-scale merge \
  --deepfri results/predictions.tsv \
  --eggnog eggnog_annotations.tsv \
  --interproscan interpro_results.gff3 \
  --output merged_annotations.tsv
```

The merge strategy: use DeepFRI for GO terms not covered by homology-based methods, prefer EggNOG/InterPro where they agree, flag conflicts for manual review.

### 6.4 Critical Assessment

**Weakness**: The Docker image at 5 GB is large for cloud/HPC deployment where images are pulled frequently. *Mitigation*: Use multi-stage builds. Offer a slim image (~1 GB) that downloads models at runtime.

**Weakness**: The merge utility is scope creep — it's a whole annotation reconciliation problem. *Mitigation*: Keep it simple in v1. Just join on protein ID, output all annotations side by side with a "consensus" column for GO terms that appear in multiple sources. Don't try to resolve conflicts algorithmically.

---

## 7. Modularity and Future Extension

### 7.1 Plugin Architecture

```python
# Core prediction interface
class ContactMapProvider(Protocol):
    def resolve(self, protein_id: str, sequence: str) -> Optional[np.ndarray]:
        """Return contact map or None if unavailable."""

class FeatureProvider(Protocol):
    def compute(self, protein_id: str, sequence: str) -> np.ndarray:
        """Return additional features for the protein."""

class Predictor(Protocol):
    def predict(self, sequence: np.ndarray, adjacency: np.ndarray,
                extra_features: Optional[dict] = None) -> dict:
        """Return GO term predictions."""
```

### 7.2 Protein-Protein Interaction Extension Point

The `extensions/` module provides a hook for future PPI features:
- PPI features would be additional node/edge features on the GCN graph
- The `FeatureProvider` protocol allows injecting PPI interaction scores as node features
- The model architecture already supports variable `n_channels` in the sequence input — PPI features could be concatenated to the sequence encoding before the first Dense layer
- This requires model retraining with PPI data, which is out of scope for v1

### 7.3 Critical Assessment

**Weakness**: Plugin architecture is premature for a tool that doesn't exist yet. YAGNI (You Aren't Gonna Need It). *Mitigation*: Keep the internal abstractions (ContactMapProvider, Predictor) for code organization, but don't expose a public plugin API in v1. Just ensure the code is modular enough that adding PPI features later doesn't require a rewrite.

**Weakness**: PPI feature integration would require retraining the GCN with additional input dimensions. The current pre-trained weights are fixed. You can't just concatenate features without updating the first Dense layer. *Mitigation*: Acknowledge this clearly. The extension point is for future retrained models, not a drop-in augmentation of existing weights.

---

## 8. Testing and Validation

### 8.1 Unit Tests

- Contact map computation from PDB files (compare against known contact maps)
- Sequence encoding (seq2onehot equivalence)
- Batch padding/unpadding roundtrip
- ONNX model output matches TensorFlow model output (numerical tolerance < 1e-5)
- GradCAM saliency computation

### 8.2 Integration Tests

- End-to-end prediction on the DeepFRI example proteins (1S3P parvalbumin — expect GO:0005509 calcium ion binding with score > 0.99)
- Three-tier contact map resolution with mock databases
- CLI argument parsing and output format validation
- Streaming mode with large FASTA files (synthetic 10K proteins)

### 8.3 Validation Against Known Annotations

**Test Set 1**: Swiss-Prot proteins with experimental GO annotations
- Select 1000 proteins with experimental evidence codes (EXP, IDA, IMP)
- Predict with the scaled pipeline
- Compare Fmax against original DeepFRI paper results
- **Acceptance criterion**: Fmax within 2% of published values for GCN mode

**Test Set 2**: UHGP proteins with existing EggNOG annotations
- Run on the 200K UHGP subset
- Compare agreement rate with EggNOG-mapper predictions
- **Target**: >70% agreement on Molecular Function terms at specificity level 3+

**Test Set 3**: Tier comparison
- For proteins where Tier 1 (direct AlphaFold lookup) is available, also run Tier 2 (transferred map) and Tier 3 (sequence-only)
- Compare prediction quality degradation across tiers
- **Purpose**: Quantify the accuracy cost of each fallback tier

### 8.4 Performance Benchmarks

- **Throughput**: Measure proteins/second on reference hardware (see Section 9)
- **Memory**: Peak RSS during batch inference
- **Disk**: Total installation size, database sizes, output sizes per 1K proteins
- **Scaling**: Linear scaling test (1K, 10K, 100K, 200K proteins)

### 8.5 Critical Assessment

**Weakness**: Validation against EggNOG is circular — both are predictions, neither is ground truth. Agreement doesn't mean correctness; both could be wrong in the same way (e.g., both miss novel functions). *Mitigation*: Use Swiss-Prot experimental annotations as the true gold standard. EggNOG comparison is for sanity checking, not validation.

**Weakness**: The 2% Fmax tolerance for ONNX conversion may be too tight if we had to decompose custom ops. *Mitigation*: Measure empirically. If numerical differences are larger, investigate which layers diverge and whether it affects biological conclusions (rank order of GO terms may be preserved even with score differences).

---

## 9. Resource Requirements and Performance Targets

### 9.1 Minimal Configuration (Biologist's Laptop)

**Hardware**: MacBook Air M2 / Intel laptop, 8-16 GB RAM, no GPU, 10 GB free disk

| Component | Requirement |
|-----------|-------------|
| Installation | `pip install deepfri-scale` (~50 MB) |
| Models | ~200 MB download (ONNX weights for 4 ontologies) |
| UHGP index | ~500 MB download (pre-built contact maps) |
| Peak memory | ~4 GB during inference |
| Throughput | ~8 proteins/second (batch_size=8, CPU) |
| 200K UHGP time | ~7 hours |
| Custom proteins | Requires MMseqs2/Foldseek; add ~2 hours for contact map resolution |

### 9.2 Full Configuration (Workstation/HPC)

**Hardware**: 32+ GB RAM, NVIDIA GPU (16+ GB VRAM), 50+ GB disk, 16+ CPU cores

| Component | Requirement |
|-----------|-------------|
| Installation | `pip install deepfri-scale[gpu]` |
| Models | ~200 MB (same ONNX weights) |
| Full structure DB | ~25 GB (MMseqs2 + Foldseek indices) |
| Peak memory | ~8 GB RAM, ~4 GB VRAM |
| Throughput | ~500 proteins/second (batch_size=128, GPU) |
| 200K UHGP time | ~7 minutes inference + ~15 minutes contact map resolution |
| With interpretability | ~25 minutes total (GradCAM adds ~50% overhead) |

### 9.3 Scaling Projections

| Proteins | Laptop (CPU) | Workstation (GPU) |
|----------|-------------|-------------------|
| 1K | 2 min | 5 sec |
| 10K | 20 min | 35 sec |
| 100K | 3.5 hrs | 4 min |
| 200K | 7 hrs | 7 min |
| 1M | 35 hrs | 35 min |

### 9.4 Critical Assessment

**Weakness**: The 7-hour laptop estimate assumes all contact maps are pre-resolved (UHGP index). For custom datasets, the MMseqs2 search on a laptop could be slow (MMseqs2 is memory-hungry; 8 GB RAM may be insufficient for large database indices). *Mitigation*: For laptop users, provide a web API option where contact map resolution happens server-side, and only inference runs locally. Or accept that custom datasets require a workstation.

**Weakness**: GPU throughput estimates (500 proteins/sec) assume the adjacency matrix batching is memory-efficient. In practice, a batch of 128 proteins with max length 1000 would need 128 * 1000 * 1000 * 4 bytes = 512 MB just for adjacency matrices. This is feasible on 16 GB VRAM but leaves less room for model weights and activations. *Mitigation*: Use sparse matrix representations on GPU (PyTorch sparse, or custom ONNX ops). Or reduce batch size for long proteins — dynamically adjust based on sequence length bin.

**Weakness**: 7 hours on a laptop is actually quite long for a biologist who wants quick results. EggNOG-mapper can annotate 200K proteins in ~1-2 hours. *Mitigation*: Offer a "fast mode" that uses only the CNN (sequence-only) for all proteins, skipping contact map resolution entirely. This sacrifices ~5-15% accuracy but runs in ~2 hours on laptop with no database dependencies.

---

## 10. Implementation Phases

### Phase 1: Foundation (Weeks 1-3)
- Fork and refactor DeepFRI Predictor class for batch inference
- Implement dynamic padding and length-binned batching
- Implement streaming FASTA reader
- Unit tests for numerical equivalence with original
- **Milestone**: Match original DeepFRI predictions in batch mode

### Phase 2: Contact Map Pipeline (Weeks 3-6)
- Build MMseqs2 search wrapper for AlphaFold DB
- Implement contact map extraction from AlphaFold structures
- Build Foldseek-based Tier 2 transfer pipeline
- Implement three-tier resolver with quality filters
- Measure AlphaFold DB coverage of UHGP proteins
- **Milestone**: Contact maps resolved for >80% of UHGP-200K

### Phase 3: ONNX Conversion (Weeks 5-7)
- Convert TF models to ONNX (handle custom layers)
- Benchmark ONNX vs TF inference speed
- Optimize for CPU and GPU execution providers
- **Milestone**: ONNX inference within 2% Fmax of TF, 2x+ faster

### Phase 4: CLI and Packaging (Weeks 7-9)
- Implement Click-based CLI with subcommands
- Build pyproject.toml with optional dependency groups
- Auto-download for models and databases
- Docker/Singularity containerization
- **Milestone**: `pip install deepfri-scale && deepfri-scale predict -i test.fasta -o out/` works end-to-end

### Phase 5: Interpretability (Weeks 8-10)
- Port GradCAM to ONNX-compatible implementation
- Implement multi-layer interpretability reporting
- Add Pfam/GO cross-referencing
- **Milestone**: Interpretable reports for example proteins match expert expectations

### Phase 6: Validation and Release (Weeks 10-12)
- Run full UHGP-200K benchmark
- Compare against EggNOG-mapper and InterProScan
- Performance benchmarking on target hardware configurations
- Documentation, tutorials, example notebooks
- **Milestone**: Published package with validated results

### Phase Dependencies
```
Phase 1 ──→ Phase 3 ──→ Phase 4 ──→ Phase 6
   │                        ↑
   └──→ Phase 2 ────────────┘
                Phase 5 ────────────→ Phase 6
```

Phase 2 (contact maps) and Phase 3 (ONNX) can proceed in parallel after Phase 1 basics are in place. Phase 5 (interpretability) can also be developed somewhat independently.

### 10.1 Critical Assessment of the Plan Overall

**Biggest risk**: The ONNX conversion of custom Keras layers (MultiGraphConv, SumPooling, FuncPredictor) is the most uncertain technical component. If this fails, the fallback is to keep TensorFlow as the runtime, which is heavier but functional. The plan should not be blocked on ONNX conversion.

**Second biggest risk**: AlphaFold DB coverage of UHGP proteins may be lower than assumed. If only 30% of UHGP proteins have structural homologs (vs. the assumed 60-70%), most predictions will rely on the CNN fallback, and the whole three-tier architecture adds complexity without proportional benefit. *Early measurement is essential* — Phase 2 should measure coverage before investing in Tier 2 optimization.

**Scope creep risk**: The merge utility, GFF3 output, Nextflow module, comparative validation hooks, and PPI extension points are all useful but not essential for the core value proposition (annotate 200K proteins fast). V1 should ruthlessly prioritize: batch inference + contact map resolution + CLI + basic interpretability. Everything else is v1.1.

**Confirmation bias check**: This plan assumes GCN with contact maps is the right approach. But protein language models (ESM-2, ProtTrans) can now predict function directly from sequence with competitive accuracy, no structure needed. If the CNN fallback tier handles 20%+ of proteins, it's worth asking whether a fine-tuned ESM-2 model would outperform DeepFRI entirely, making the whole contact map pipeline unnecessary. This is a strategic question beyond v1 scope, but it should be tracked.

**What could make this plan fail outright**:
1. ONNX conversion is impossible due to custom ops → Fallback: keep TF, accept heavier install
2. AlphaFold DB covers <30% of UHGP → Fallback: lean on CNN mode, investigate ESMFold integration
3. Batch inference changes numerical results significantly → Fallback: investigate padding artifacts, use exact single-protein mode with multiprocessing
4. MMseqs2/Foldseek binary distribution fails on target platforms → Fallback: Docker-only distribution
5. Biologists don't adopt it because 7 hours is too slow on laptop → Fallback: offer cloud/server mode, or fast CNN-only mode
