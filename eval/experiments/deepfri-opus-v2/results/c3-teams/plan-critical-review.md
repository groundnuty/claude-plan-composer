# Plan: Scaling DeepFRI for Metagenomics — Architecture, Implementation, and Critical Review

## Executive Summary

This plan addresses scaling DeepFRI from single-protein analysis to 200K+ proteins from the UHGP catalog. The core challenge is not merely engineering (batching, parallelism) — it is architectural: DeepFRI's GCN mode requires per-protein 3D contact maps that do not exist for the vast majority of metagenomic proteins. The plan proposes a tiered prediction architecture, a CLI designed for biologist workflows, interpretability mechanisms grounded in the existing GradCAM infrastructure, and integration with standard annotation pipelines. Each section includes devil's-advocate critique of the proposed approach.

---

## 1. Architecture for Proteins Without Known 3D Structures

### 1.1 The Problem in Detail

DeepFRI has two operational modes visible in `predict.py` and `Predictor.py`:
- **GCN mode** (`gcn=True`): Takes adjacency matrix `A` (contact map) + one-hot sequence `S`. The contact map is derived from PDB/npz files via `_load_cmap()`, which computes `A = np.double(D < cmap_thresh)` from C-alpha distance matrices.
- **CNN mode** (`gcn=False`): Takes only the one-hot sequence `S` (26-dim per residue via `seq2onehot()`).

The GCN mode is the primary contribution of the paper — it captures structural context that the CNN cannot. But for metagenomic proteins, experimental structures are rare and computing AlphaFold2/ESMFold structures for 200K proteins is expensive (hours to days on GPU clusters).

### 1.2 Proposed Tiered Architecture

**Tier 1: Sequence-only CNN fallback (always available)**
Use the existing DeepCNN model (`DeepCNN.py`) for all proteins. This requires zero structural data — just FASTA input through `predict_from_fasta()`. This is the universal baseline.

**Tier 2: Contact map prediction from sequence (cheap structural proxy)**
Use a lightweight contact map predictor (e.g., trRosetta's coevolution-based approach, or a distilled version) to generate approximate contact maps from MSAs or PLM embeddings. Feed these predicted contact maps to the existing GCN. This avoids full 3D structure prediction while providing structural signal.

**Tier 3: Structure-based GCN (when structures are available)**
For proteins with AlphaFold DB hits or experimental PDB structures, use full GCN mode. Query the AlphaFold Protein Structure Database and ESM Metagenomic Atlas (which already covers many metagenomic sequences) for pre-computed structures.

**Tier 4: Ensemble of Tier 1 + Tier 2/3**
Where both sequence and structural predictions are available, combine scores with calibrated confidence weighting.

### 1.3 Critical Review: What Could Go Wrong

**Challenge: Predicted contact maps may degrade GCN performance below CNN baseline.** The GCN's `MultiGraphConv` layer (lines 140-203 of `layers.py`) normalizes the adjacency matrix with degree-based scaling (`D_symm`, `D_asymm`). Noisy predicted contact maps will produce incorrect normalization, potentially yielding worse predictions than the structure-agnostic CNN. This is not hypothetical — the DeepFRI paper itself notes that predicted structures from Rosetta/DMPFold are less accurate than experimental ones.

*Mitigation:* Benchmark Tier 2 against Tier 1 on proteins with known structures. If predicted contact maps don't improve over CNN on average, drop Tier 2 entirely and go direct from Tier 1 to Tier 3. Do not assume structural signal is always helpful.

**Challenge: The ESM Metagenomic Atlas does not cover all UHGP proteins.** Coverage depends on the specific catalog version and clustering thresholds. Gaps may be systematic (novel protein families have no structural coverage).

*Mitigation:* Pre-compute coverage statistics before committing to the tiered approach. If coverage is <30%, the GCN path is a minority case and engineering effort should focus on making the CNN path excellent.

**Challenge: Tier 4 ensemble introduces calibration complexity.** The GCN and CNN models may have different score distributions. Naively averaging scores will produce miscalibrated predictions.

*Mitigation:* If ensembling, use isotonic regression calibration on a held-out validation set. But honestly, if the CNN alone performs within 5% of the GCN on the target protein families, the ensemble may not be worth the complexity. Measure first.

---

## 2. Strategies for Leveraging Protein Structures for Novel Microbial Targets

### 2.1 Pre-computed Structure Database Lookup

Rather than predicting structures de novo, build a lookup pipeline:

1. **Sequence similarity search** (MMseqs2, ~30 min for 200K queries against AlphaFold DB): Find close homologs with existing structures. At 30% sequence identity, contact maps are largely conserved.
2. **Transfer contact maps from homologs**: For a query with a close structural hit, extract the contact map from the homolog's structure and thread it onto the query sequence using alignment.
3. **ESM Metagenomic Atlas**: Meta's ESMFold has pre-computed structures for >600M metagenomic proteins. Query this database directly.

### 2.2 Alignment-Based Contact Map Transfer

For homologous proteins, the contact map can be transferred:
- Align query to template using pairwise alignment
- Map template residue contacts to query residue positions
- Handle insertions/deletions by interpolating or zeroing contact entries

This is computationally cheap (seconds per protein) and biologically justified for >40% sequence identity.

### 2.3 Critical Review

**Challenge: Contact map transfer degrades below ~30% sequence identity.** Protein folds can be conserved at low sequence identity, but the specific contact patterns (which residues are within 10Å) diverge. The `cmap_thresh=10.0` Angstrom cutoff in `_load_cmap()` is fairly generous, but at low identity, even this binary map becomes unreliable.

*Mitigation:* Set a hard identity cutoff (e.g., 40%) below which contact map transfer is not attempted. Fall back to CNN.

**Challenge: MMseqs2 search against AlphaFold DB is I/O-heavy.** The full AlphaFold DB is ~23TB. Downloading and indexing it requires substantial storage.

*Mitigation:* Use the AlphaFold DB API for small queries, or pre-download only the representative set (~1M structures, ~2TB). For UHGP specifically, the ESM Metagenomic Atlas is a better target database.

**Challenge: Homology-based transfer is philosophically at odds with the deep learning premise.** If we're finding close homologs and transferring structural information, why not just transfer the functional annotation from the homolog directly (like EggNOG-mapper does)? The GCN adds value primarily for remote homologs or novel folds — precisely the cases where contact map transfer fails.

*This is the weakest argument in the entire plan.* The honest answer: for proteins with close homologs (>40% identity), homology-based annotation (InterProScan, EggNOG) will likely outperform DeepFRI. DeepFRI's unique value is for the "twilight zone" (20-30% identity) and novel proteins — but these are exactly the cases where we can't get reliable contact maps without de novo structure prediction. The plan should acknowledge this limitation explicitly: **DeepFRI at metagenomics scale will primarily operate in CNN mode for truly novel proteins, and will add GCN-based structural signal only where pre-computed structures exist.**

---

## 3. Inference Optimization for 200K+ Proteins

### 3.1 Current Bottlenecks (from Code Analysis)

The `Predictor` class processes proteins one at a time in a Python loop:

```python
# predict_from_PDB_dir, line 142-153:
for i, chain in enumerate(self.test_prot_list):
    A, S, seqres = self._load_cmap(...)
    y = self.model([A, S], training=False).numpy()[:, :, 0].reshape(-1)
```

Issues:
- **No batching**: Each protein is a separate TF inference call. GPU utilization is near zero for small proteins.
- **Variable-length sequences**: Proteins have different lengths, requiring padding for batching. The contact map is `L x L`, so padding grows quadratically.
- **Memory**: A 1000-residue protein's contact map is 1000x1000 floats = 4MB. Batching 64 such proteins at pad_len=1200 requires 64 * 1200 * 1200 * 4 bytes = ~350MB just for adjacency matrices. This scales with the longest protein in the batch.
- **I/O**: Loading PDB/npz files is sequential and CPU-bound.

### 3.2 Optimization Strategy

**Phase 1: Batched inference with length-bucketing**
- Sort proteins by sequence length into buckets (e.g., 0-200, 200-500, 500-1000, 1000+)
- Within each bucket, pad to the max length in the bucket and batch
- For GCN mode, batch size must be inversely proportional to protein length squared (contact map memory)
- For CNN mode (sequence only), batch sizes can be much larger (hundreds)

**Phase 2: TF SavedModel + TF-Serving or ONNX conversion**
- Export models to SavedModel format for optimized inference
- Convert to ONNX for framework-agnostic deployment (enables PyTorch, TensorRT)
- TensorRT optimization for GPU inference (2-5x speedup for fixed-shape inputs)

**Phase 3: Multi-process data loading**
- Use `multiprocessing` or `tf.data` pipeline for parallel PDB/npz loading
- Pre-compute and cache contact maps as memory-mapped numpy arrays
- For CNN mode: pre-encode all sequences as one-hot tensors, store as a single HDF5 file

**Phase 4: CPU-optimized path for laptop deployment**
- Use ONNX Runtime with CPU optimizations (OpenMP, quantization)
- INT8 quantization for CNN mode (typically <2% accuracy loss for classification)
- TF Lite as alternative for mobile/edge deployment

### 3.3 Performance Targets

| Configuration | Hardware | Mode | 200K proteins | Per-protein |
|---|---|---|---|---|
| Minimal (laptop) | 8-core CPU, 16GB RAM | CNN only | ~8 hours | ~150ms |
| Standard (workstation) | 32-core CPU, 64GB RAM, 1 GPU | CNN + GCN | ~2 hours | ~35ms |
| Full (HPC node) | 64-core, 256GB, 4 GPUs | CNN + GCN | ~30 min | ~9ms |

### 3.4 Critical Review

**Challenge: Length-bucketing helps but doesn't solve the quadratic contact map problem.** A single 2000-residue protein's contact map is 2000x2000 = 16MB. In GCN mode, the `MultiGraphConv` layer performs matrix multiplications on this, consuming O(L^2 * d) memory where d is the hidden dimension. Proteins longer than ~1500 residues may exceed GPU memory even with batch size 1.

*Mitigation:* Chunk long proteins with overlapping windows (e.g., 1000-residue windows with 200-residue overlap). Merge predictions by averaging overlap regions. This is a common strategy in protein language models but has not been validated for GCN-based contact map processing — the edges between windows are lost. Test carefully.

**Challenge: ONNX conversion of custom Keras layers may fail.** The custom layers (`MultiGraphConv`, `GAT`, `FuncPredictor`, `SumPooling`) use TF-specific operations like `tf.linalg.diag`, `tf.keras.backend.batch_dot`. These may not have direct ONNX equivalents.

*Mitigation:* Test ONNX conversion early. If it fails, fall back to TF SavedModel + TF-Serving. Alternatively, rewrite the model in PyTorch (which has better ONNX support) — but this is a significant undertaking.

**Challenge: The 8-hour laptop target for 200K proteins in CNN mode may be optimistic.** The `seq2onehot()` function creates a 26-dim one-hot encoding per residue. For a 500-residue protein, that's a 500x26 matrix. With ONNX Runtime on CPU, inference for a single small model should be ~1ms, but the one-hot encoding, model loading, output parsing, and I/O overhead could dominate. Profile before promising.

---

## 4. CLI and Packaging Design

### 4.1 Target User Experience

```bash
# Installation
pip install deepfri-scale
# or
conda install -c bioconda deepfri-scale

# Basic usage (CNN mode, no structure required)
deepfri predict -i proteins.fasta -o results/ --ontology mf bp cc

# With pre-computed structures
deepfri predict -i proteins.fasta --structures structures_dir/ -o results/

# With automatic structure lookup
deepfri predict -i proteins.fasta --fetch-structures --db alphafold -o results/

# Saliency maps
deepfri explain -i proteins.fasta -o results/ --top-k 5

# Integration output formats
deepfri predict -i proteins.fasta -o results/ --format tsv,gff3,json
```

### 4.2 Package Structure

```
deepfri-scale/
  deepfri_scale/
    __init__.py
    cli.py              # Click-based CLI
    config.py            # Hardware detection, model path management
    predict/
      __init__.py
      predictor.py       # Refactored Predictor with batching
      batch.py           # Length-bucketing, padding
      models.py          # Model loading, ONNX/TF abstraction
    structures/
      __init__.py
      lookup.py          # AlphaFold DB, ESM Atlas queries
      transfer.py        # Contact map transfer from homologs
      cmap.py            # Contact map computation from PDB
    interpret/
      __init__.py
      gradcam.py         # Refactored GradCAM
      residue_report.py  # Per-residue annotation
    io/
      __init__.py
      fasta.py           # FASTA reading (replace BioPython dependency)
      output.py          # TSV, GFF3, JSON formatters
    integrations/
      __init__.py
      eggnog.py          # EggNOG-mapper result merging
      nextflow.py        # Nextflow process definitions
  models/                # Pre-trained model weights (downloaded on first run)
  tests/
  pyproject.toml
```

### 4.3 Model Weight Management

```python
# First run: auto-download models (~500MB)
deepfri predict -i proteins.fasta -o results/
# > Downloading DeepFRI models (512MB)... done.
# > Models cached at ~/.deepfri/models/

# Offline environments
deepfri download-models --output /path/to/models
deepfri predict -i proteins.fasta --model-dir /path/to/models -o results/
```

### 4.4 Critical Review

**Challenge: TensorFlow is a heavy dependency.** `pip install tensorflow` pulls ~500MB and has complex platform-specific builds. Biologists on M1/M2 Macs, Windows, or older Linux may hit installation failures. The current `setup.py` pins `tensorflow-gpu==2.3.1` — an ancient version.

*Mitigation:* Use `tensorflow-cpu` as the default dependency (smaller). Better yet, convert models to ONNX and use `onnxruntime` (~50MB, cross-platform, pip-installable everywhere). This is a significant risk to the entire "easy install" value proposition and should be the first technical spike.

**Challenge: BioPython dependency for PDB parsing.** `utils.py` uses `Bio.PDB.PDBParser` and `Bio.SeqIO`. BioPython is generally easy to install but adds another dependency. For CNN-only mode, it's unnecessary.

*Mitigation:* Make BioPython an optional dependency (`pip install deepfri-scale[structures]`). For FASTA parsing, use a minimal built-in parser (FASTA format is trivial).

**Challenge: Conda/bioconda packaging requires recipe maintenance.** Bioconda has strict requirements (no vendored binaries, must build from source, etc.). TensorFlow is not in bioconda.

*Mitigation:* Prioritize PyPI packaging first. Bioconda recipe can come later if ONNX Runtime is used (which is in conda-forge). Don't promise bioconda availability in v1.

**Challenge: The `--fetch-structures` flag hides enormous compute/network cost.** Querying AlphaFold DB for 200K proteins could take hours and require significant bandwidth. Users may not realize this.

*Mitigation:* Provide explicit progress bars and time estimates. Default to CNN-only mode. Make structure-enhanced prediction an opt-in upgrade step, not a default.

---

## 5. Interpretability: Making GCN Predictions Biologically Meaningful

### 5.1 Existing Infrastructure

DeepFRI already has GradCAM implemented in `Predictor.py` (lines 15-47). The `GradCAM` class computes class activation maps by:
1. Getting gradients of the prediction loss w.r.t. the output of the `GCNN_concatenate` layer
2. Computing weighted sums to produce per-residue activation scores
3. Normalizing to [0, 1] heatmaps

The `viz_gradCAM.py` script visualizes these as per-residue activation plots and PyMOL coloring scripts.

### 5.2 Enhanced Interpretability Strategy

**Level 1: Per-residue saliency (existing, improved)**
- Compute GradCAM for every predicted GO term above threshold
- Report top-k residues by activation score
- Cross-reference with known functional sites (active sites, binding sites from UniProt)
- Map to Pfam domain boundaries to explain which domain drives the prediction

**Level 2: GO term hierarchy context**
- For each predicted GO term, show its position in the GO hierarchy
- Highlight parent/child terms that are also predicted (consistency check)
- Flag predictions that violate GO hierarchy constraints (child predicted without parent)

**Level 3: Confidence calibration and comparison**
- Report prediction confidence relative to the training distribution
- For proteins with existing annotations (e.g., from InterPro), show agreement/disagreement
- Provide a "novelty score" — how different is this protein from the nearest training example?

**Level 4: Structured interpretability report**
```
Protein: UHGP_000123 (478 residues)
Prediction mode: GCN (AlphaFold structure, pLDDT=87.3)

  GO:0004803 - transposase activity       Score: 0.92 ★★★
    Key residues: D156 (0.95), E234 (0.88), K312 (0.82)
    Domain overlap: Pfam DDE_Tnp_1 (residues 134-340)
    Training set nearest neighbor: 3HOS_A (34% identity, same GO term)
    Confidence: HIGH (score >> threshold, structural support)

  GO:0003677 - DNA binding                Score: 0.71 ★★
    Key residues: R45 (0.78), K67 (0.72), R89 (0.65)
    Domain overlap: Pfam HTH_Tnp_Tc3_2 (residues 23-98)
    Confidence: MEDIUM (score above threshold, consistent with transposase)

  GO:0006313 - transposition, DNA-mediated Score: 0.45 ★
    Confidence: LOW (near threshold, biological process inference)
```

### 5.3 Critical Review

**Challenge: GradCAM is computationally expensive at scale.** The `compute_GradCAM` method requires a separate backward pass per protein per GO term. For 200K proteins with an average of 5 predicted GO terms each, that's 1M gradient computations. This could take longer than the forward pass.

*Mitigation:* Make interpretability opt-in, not default. Offer a two-pass workflow: fast prediction first (`deepfri predict`), then selective explanation (`deepfri explain --protein UHGP_000123`). For batch mode, only compute GradCAM for high-confidence predictions (score > 0.5).

**Challenge: GradCAM saliency maps may not be biologically meaningful for the CNN path.** The CNN model uses `GlobalMaxPooling1D` followed by dense layers. GradCAM on convolutional features highlights sequence motifs, not structural features. This is a different kind of explanation than the GCN path, and users may not understand the distinction.

*Mitigation:* Clearly label the interpretation mode. For CNN predictions, describe saliency as "sequence motif importance." For GCN, describe it as "structural residue importance." Do not conflate the two.

**Challenge: Cross-referencing with UniProt/Pfam adds network dependencies and latency.** Querying UniProt for 200K proteins is impractical in real-time.

*Mitigation:* Pre-download Pfam-A HMM profiles and InterPro domain assignments for the UHGP catalog. Use `hmmscan` locally. This is a ~2GB download but eliminates network dependency.

**Challenge: The "novelty score" (distance to nearest training example) requires storing or indexing the training set.** This is a meaningful metric (low novelty = more trustworthy prediction) but requires maintaining a searchable representation of all training sequences.

*Mitigation:* Pre-compute sequence embeddings for the training set and store as a FAISS index (~100MB). For each query, compute cosine distance to nearest training neighbor. This adds ~1ms per query and provides a genuine signal about prediction reliability.

---

## 6. Integration with Existing Bioinformatics Workflows

### 6.1 Target Workflow Compatibility

**Standalone tool with standard I/O:**
- Input: FASTA (mandatory), PDB directory (optional), pre-computed contact maps (optional)
- Output: TSV (tab-separated, for downstream analysis), GFF3 (for genome browsers), JSON (for programmatic access)

**Nextflow/Snakemake integration:**
```nextflow
process deepfri_predict {
    container 'deepfri-scale:latest'
    input:
        path fasta
    output:
        path "*.tsv"
    script:
    """
    deepfri predict -i ${fasta} -o predictions --format tsv
    """
}
```

**EggNOG-mapper complement:**
```bash
# Run EggNOG-mapper for homology-based annotation
emapper.py -i proteins.fasta -o eggnog_results

# Run DeepFRI for deep learning-based annotation
deepfri predict -i proteins.fasta -o deepfri_results/

# Merge results (complementary annotations)
deepfri merge-annotations \
    --deepfri deepfri_results/ \
    --eggnog eggnog_results.annotations \
    -o merged_annotations.tsv
```

### 6.2 Output Format: GFF3 for Genome Context

```
##gff-version 3
UHGP_000123	DeepFRI	protein_function	1	478	0.92	.	.	ID=pred001;Ontology_term=GO:0004803;Note=transposase activity;Score=0.92;Method=GCN
UHGP_000123	DeepFRI	protein_function	1	478	0.71	.	.	ID=pred002;Ontology_term=GO:0003677;Note=DNA binding;Score=0.71;Method=GCN
```

### 6.3 Docker/Singularity Container

```dockerfile
FROM python:3.10-slim
RUN pip install deepfri-scale
# Models are downloaded on first run or can be baked into the image
```

For HPC environments where Docker is unavailable:
```bash
singularity pull deepfri-scale.sif docker://ghcr.io/deepfri/deepfri-scale:latest
singularity exec deepfri-scale.sif deepfri predict -i proteins.fasta -o results/
```

### 6.4 Critical Review

**Challenge: GFF3 output for protein function prediction is awkward.** GFF3 is designed for genomic features with coordinates. Protein function annotations don't naturally have start/end coordinates within a genome. Using protein residue positions is non-standard and may confuse downstream tools.

*Mitigation:* Make GFF3 optional. Default to TSV (universally parseable). If genome coordinates are available (e.g., from Prodigal gene calling), allow users to provide a mapping file for proper GFF3 output.

**Challenge: The "merge-annotations" feature with EggNOG sounds useful but is scientifically questionable.** How do you resolve conflicts? If EggNOG says "kinase" and DeepFRI says "phosphatase," which wins? Any automated merge rule will be wrong in some cases.

*Mitigation:* Don't merge — present side by side. The output should show both predictions with their respective confidence scores. Let the biologist decide. The merge tool should be a comparison tool, not a conflict resolver.

**Challenge: Container size with TensorFlow will be 2-5GB.** This is painful for HPC users who may have limited storage in their home directories.

*Mitigation:* Offer a "slim" container with ONNX Runtime only (~200MB base). Offer the full TF container as an option for users who need GradCAM or want to fine-tune models.

---

## 7. Modularity: Supporting Future Extension to PPI Features

### 7.1 Architecture for Extensibility

The current GCN takes `[A, S]` as input — adjacency matrix and sequence features. This naturally extends to multi-relational graphs:

```python
class MultiRelationPredictor:
    """Support multiple edge types in the graph."""
    def predict(self, protein_id, features: dict):
        # features can include:
        # - 'contact_map': intra-protein contacts (existing)
        # - 'ppi_graph': inter-protein interaction edges (future)
        # - 'coexpression': co-expression network edges (future)
        # - 'phylogenetic': phylogenetic profile features (future)
        pass
```

### 7.2 Plugin Architecture

```python
# Register new feature sources
@deepfri.register_feature("ppi_network")
class PPIFeatureProvider:
    def get_adjacency(self, protein_id) -> np.ndarray:
        """Return PPI adjacency matrix for this protein."""
        ...

    def get_node_features(self, protein_id) -> np.ndarray:
        """Return node features (e.g., expression levels of interactors)."""
        ...
```

### 7.3 Critical Review

**Challenge: PPI integration changes the graph semantics fundamentally.** The current GCN operates on a *single protein's residue contact graph* (nodes = residues, edges = spatial proximity). A PPI graph has *proteins as nodes and interactions as edges*. These are completely different graph structures requiring different model architectures. You cannot simply "add PPI edges" to the residue contact graph.

*This is a significant conceptual error in the plan.* Two possible approaches:
1. **Residue-level PPI**: Build a graph where nodes are residues from multiple proteins, and edges include both intra-protein contacts and inter-protein interface contacts. This requires co-crystal structures or docking predictions — extremely expensive and unreliable at metagenomics scale.
2. **Protein-level GNN**: A separate model that takes a PPI graph (proteins as nodes) and propagates functional annotations through the network. This is a *different model*, not an extension of DeepFRI.

*Mitigation:* Be honest about what "PPI integration" means. Don't promise residue-level PPI integration. Instead, design the output format to be consumable by separate PPI-based annotation tools (e.g., STRING, GeneMANIA). The plugin architecture should be for *feature providers at the same level of abstraction* (e.g., different types of per-residue features: conservation scores, disorder predictions, secondary structure).

---

## 8. Testing and Validation Approach

### 8.1 Unit Tests

- **Model loading**: Verify that saved models load correctly with all custom layers
- **Contact map computation**: Test `_load_cmap()` with known PDB files, verify against expected distance matrices
- **One-hot encoding**: Test `seq2onehot()` for edge cases (unknown residues, gaps)
- **Output formats**: Test TSV, GFF3, JSON generation

### 8.2 Integration Tests

- **End-to-end CNN prediction**: Run `predict_from_fasta()` on a small FASTA file, verify output format and score ranges
- **End-to-end GCN prediction**: Run `predict()` with a known PDB, verify GO term predictions match expected output
- **Batched vs. single inference**: Verify that batched predictions produce identical results to single-protein predictions (within floating-point tolerance)
- **ONNX parity**: If ONNX conversion is used, verify output matches TensorFlow within tolerance (atol=1e-5)

### 8.3 Validation Against Known Benchmarks

- **CAFA benchmark**: Use CAFA (Critical Assessment of Functional Annotation) test sets to validate that scaling changes don't degrade prediction quality
- **UHGP subset validation**: Select 1000 UHGP proteins with existing GO annotations (from UniProt/SwissProt) and compute precision/recall
- **Cross-validation with EggNOG**: Compare DeepFRI predictions with EggNOG-mapper annotations on the same UHGP set. Measure agreement rate and identify systematic differences.

### 8.4 Performance Benchmarks

- Throughput (proteins/second) at each hardware tier
- Memory usage peak and average
- Scaling curves: 1K, 10K, 50K, 100K, 200K proteins

### 8.5 Critical Review

**Challenge: CAFA benchmarks test on well-characterized proteins, not metagenomic novelty.** CAFA test sets are drawn from model organisms with extensive experimental annotation. Metagenomic proteins from UHGP may be very different from the training distribution. High CAFA scores do not guarantee good performance on UHGP.

*Mitigation:* This is a fundamental limitation. Add an explicit "out-of-distribution" test: take proteins from recently characterized metagenomic studies (e.g., from Tara Oceans or Human Microbiome Project) and evaluate predictions against experimentally validated functions. But realistically, there are very few experimentally validated functions for novel metagenomic proteins.

**Challenge: Cross-validation with EggNOG measures agreement, not accuracy.** If both tools are wrong in the same way (e.g., both biased toward well-studied GO terms), high agreement doesn't mean high quality.

*Mitigation:* Report agreement as a consistency metric, not a quality metric. The only true quality metric is comparison to experimental annotations.

---

## 9. Resource Requirements and Performance Targets

### 9.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|---|---|
| CPU | 4+ cores (any modern x86_64 or ARM64) |
| RAM | 8GB minimum, 16GB recommended |
| Disk | 2GB (models + software) |
| GPU | Not required |
| Mode | CNN-only |
| Throughput | ~7 proteins/second |
| Time for 200K | ~8 hours |

Key constraints:
- No TensorFlow GPU dependency
- Models loaded once, kept in memory (~200MB)
- Sequential processing with optional multiprocessing
- Progress bar with ETA

### 9.2 Standard Configuration (Bioinformatician's Workstation)

| Resource | Requirement |
|---|---|
| CPU | 16+ cores |
| RAM | 32GB minimum, 64GB recommended |
| Disk | 50GB (models + structure cache) |
| GPU | 1x NVIDIA GPU, 8GB+ VRAM |
| Mode | CNN + GCN (with structure lookup) |
| Throughput | ~30 proteins/second |
| Time for 200K | ~2 hours |

### 9.3 Full Configuration (HPC Node)

| Resource | Requirement |
|---|---|
| CPU | 64+ cores |
| RAM | 128GB+ |
| Disk | 500GB (full structure cache) |
| GPU | 4x NVIDIA GPUs, 16GB+ VRAM each |
| Mode | CNN + GCN + GradCAM |
| Throughput | ~100+ proteins/second |
| Time for 200K | ~30 minutes |

### 9.4 Storage Strategy

| Data | Size | Strategy |
|---|---|---|
| Trained models (all ontologies) | ~500MB | Auto-download, cache in `~/.deepfri/` |
| UHGP FASTA (200K proteins) | ~200MB | User provides |
| AlphaFold structures (UHGP subset) | ~5-20GB | Optional download |
| Contact map cache (200K proteins) | ~10GB | Computed and cached locally |
| Results (200K predictions) | ~100MB | TSV output |
| GradCAM saliency maps | ~5GB | Optional, on-demand |

### 9.5 Critical Review

**Challenge: The 10GB contact map cache is a significant disk burden.** Each contact map for a 500-residue protein is 500x500 * 4 bytes = 1MB. For 200K proteins, that's ~200GB if stored naively, not 10GB.

*Correction:* Store contact maps as sparse matrices (most entries are 0 for the binary thresholded map). A typical protein has ~5% non-zero entries in the contact map. Sparse storage: 200K * 500 * 500 * 0.05 * 8 bytes (index + value) ≈ 20GB. Or store as compressed npz: ~2-5GB. The 10GB estimate is plausible with compression but should be validated on actual UHGP data.

**Challenge: The "8 hours on a laptop" estimate assumes uninterrupted processing.** Laptop users will close their lid, run other programs, and have thermal throttling. Real-world time could be 12-16 hours.

*Mitigation:* Implement checkpoint/resume. Save progress every 1000 proteins. On restart, skip already-processed proteins. This is essential for laptop users and useful for HPC users who may hit walltime limits.

**Challenge: 4x GPU utilization on HPC is not free.** Data parallelism across GPUs requires distributing batches and collecting results. TensorFlow's `tf.distribute.MirroredStrategy` could work but adds complexity. Each GPU processes a different batch, so the speedup is near-linear — but the coordination overhead and the fact that different-length proteins make load balancing difficult means 4x GPUs ≠ 4x speedup.

*Mitigation:* Use simple data parallelism: split the input FASTA into N chunks (one per GPU), run N independent processes. This is embarrassingly parallel and requires no distributed computing framework. Each process loads its own model copy. With 4 GPUs and 16GB VRAM each, memory is not a concern.

---

## 10. Implementation Roadmap

### Phase 1: Foundation (Weeks 1-4)
- [ ] ONNX conversion spike: test if DeepFRI models convert cleanly
- [ ] Refactor `Predictor.py` to support batched inference
- [ ] Implement length-bucketing and dynamic batch sizing
- [ ] Build CLI skeleton with Click
- [ ] Implement FASTA-only (CNN) prediction path
- [ ] Add checkpoint/resume for long runs

### Phase 2: Structure Integration (Weeks 5-8)
- [ ] Implement AlphaFold DB / ESM Atlas lookup
- [ ] Implement contact map transfer from homologs
- [ ] Build tiered prediction pipeline (CNN fallback → structure lookup → GCN)
- [ ] Pre-compute UHGP structure coverage statistics

### Phase 3: Interpretability (Weeks 9-10)
- [ ] Refactor GradCAM for batch processing
- [ ] Implement per-residue saliency reports
- [ ] Add Pfam domain cross-referencing
- [ ] Implement novelty score (FAISS index of training set)

### Phase 4: Packaging and Integration (Weeks 11-12)
- [ ] PyPI packaging with pyproject.toml
- [ ] Docker/Singularity container builds
- [ ] Nextflow module
- [ ] Output format: TSV, GFF3, JSON
- [ ] Documentation and tutorial

### Phase 5: Validation (Weeks 13-14)
- [ ] CAFA benchmark evaluation
- [ ] UHGP subset validation
- [ ] Performance benchmarking across hardware tiers
- [ ] Comparison with EggNOG-mapper

---

## 11. Summary of Key Risks and Honest Assessments

| Risk | Severity | Likelihood | Mitigation |
|---|---|---|---|
| ONNX conversion fails for custom layers | HIGH | MEDIUM | Rewrite model in PyTorch or keep TF dependency |
| CNN mode is nearly as good as GCN for metagenomic proteins | HIGH | HIGH | If true, simplify architecture dramatically — the whole structure integration becomes optional |
| Predicted contact maps hurt more than help | MEDIUM | MEDIUM | Benchmark rigorously, have clear fallback |
| GradCAM at scale is too slow | MEDIUM | HIGH | Make interpretability opt-in and selective |
| TensorFlow installation fails on user platforms | HIGH | HIGH | Prioritize ONNX Runtime path |
| Users need genome-level context, not protein-level | MEDIUM | MEDIUM | GFF3 output, but acknowledge protein-centric limitation |
| Novel metagenomic proteins are too far from training distribution | HIGH | HIGH | No mitigation — this is a fundamental limitation of the approach. Report novelty scores so users know when to trust predictions. |

### The Hardest Question

**Is scaling DeepFRI the right approach, or should users just use ESM-based zero-shot function prediction?**

Meta's ESM protein language models can predict GO terms directly from sequence with competitive accuracy, require no structural input, and scale trivially. ESM2 embeddings → linear probe achieves near-SOTA on function prediction benchmarks. This approach requires no contact maps, no structure lookup, no GCN — just a transformer forward pass.

The honest case for DeepFRI at scale: (1) it's published and cited, (2) the GradCAM interpretability is a genuine advantage over black-box PLM predictions, (3) when structural data *is* available, the GCN captures complementary information. But if the primary use case is "annotate 200K proteins from FASTA," the case for DeepFRI over an ESM-based approach is weak. The plan should include a Phase 0 evaluation: compare DeepFRI CNN predictions with ESM-based predictions on UHGP. If ESM dominates, the scaling effort may not be justified.
