# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

### Executive Summary

This plan transforms DeepFRI from a single-protein analysis tool into a production-grade metagenomics annotation system capable of processing 200K+ proteins from the UHGP catalog. The architecture builds on lessons from the existing Metagenomic-DeepFRI project while addressing its remaining limitations in interpretability, usability, packaging, and workflow integration. The plan targets two hardware profiles (laptop CPU and HPC/GPU workstation) and provides concrete performance targets, bottleneck analysis, and capacity ceilings.

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 The Structure Gap Problem

The UHGP catalog contains millions of protein sequences, the vast majority from uncultured organisms with no experimental structures. Even AlphaFold DB covers only a fraction of gut microbial proteomes. DeepFRI's GCN requires a protein contact map (adjacency matrix derived from a 3D structure with 10Å distance threshold), making this the primary scalability bottleneck.

### 1.2 Tiered Structure Resolution Strategy

Implement a three-tier approach executed in priority order:

**Tier 1: Structure database lookup via FoldComp + MMseqs2 (fastest)**
- Use MMseqs2 to search query sequences against pre-built FoldComp databases (AlphaFold DB, ESMAtlas high-quality subset, PDB)
- At ≥50% sequence identity, transfer the contact map from the best hit via PyOpal Smith-Waterman alignment refinement
- Expected coverage: 40–60% of UHGP proteins will find a usable structural homolog
- Speed: ~1,000 proteins/min on 8 CPU cores for the search phase
- Storage: FoldComp's AlphaFold SwissProt = 2.9 GB; ESMAtlas HQ = 114 GB; full AlphaFold TrEMBL = 1.1 TB. Recommend shipping with SwissProt + ESMAtlas HQ (~117 GB) as the default database, with TrEMBL as optional download

**Tier 2: On-the-fly ESMFold structure prediction (moderate cost)**
- For proteins without structural homologs, run ESMFold (single-sequence, no MSA needed) to generate predicted structures
- ESMFold is ~60× faster than AlphaFold2 and requires no sequence database search
- On a single A100 GPU: ~2–5 seconds per protein (depending on length), yielding ~720–1,800 proteins/hour
- For the ~80–120K proteins not resolved by Tier 1, this requires 45–170 GPU-hours
- On CPU: ~30–120 seconds per protein — feasible for small batches (<1K) but impractical at full scale
- Quality: ESMFold pLDDT scores provide built-in confidence; reject structures with mean pLDDT < 50

**Tier 3: Sequence-only CNN fallback (fastest, lower accuracy)**
- DeepFRI already includes a CNN-only mode that takes one-hot encoded sequences without structure
- Use this as the fallback for proteins where Tier 1 and Tier 2 fail or are unavailable (e.g., laptop mode with no GPU for ESMFold)
- Flag these predictions with lower confidence in output
- Upgrade path: replace the original LSTM embeddings with ESM-2 (650M parameter model) per-residue embeddings, which have been shown to improve Fmax by >10% over LSTM-based approaches across all GO sub-ontologies

### 1.3 Decision Logic

```
for each protein:
  if mmseqs2_hit(identity ≥ 50%):
    contact_map = align_from_foldcomp_hit()  → GCN prediction
  elif gpu_available and batch_size > threshold:
    structure = esmfold_predict()
    if structure.plddt >= 50:
      contact_map = structure_to_cmap()       → GCN prediction
    else:
      → CNN prediction (sequence-only)
  else:
    → CNN prediction (sequence-only)
```

### 1.4 Performance Analysis — Tier 1 Bottleneck

The MMseqs2 search is I/O-bound on the initial database load and CPU-bound during alignment. For 200K queries against ESMAtlas HQ:
- **Expected time**: 15–30 minutes on 16 cores with NVMe storage
- **Memory**: MMseqs2 requires ~8 GB RAM for indexing ESMAtlas HQ; peaks at ~16 GB during search
- **Bottleneck**: On systems with HDD storage, database loading can 3–5× the total time. Mitigation: recommend SSD/NVMe; support `--preload-db` flag to memory-map the database
- **Ceiling**: At 1M+ queries, MMseqs2 search time grows linearly but remains tractable (~2 hours on 16 cores)

---

## 2. Strategies for Leveraging Protein Structures for Novel Microbial Targets

### 2.1 Pre-computed Structure Databases

Rather than predicting structures de novo, leverage the >200M predicted structures already available:

| Database | Size (FoldComp) | Coverage | Quality |
|----------|-----------------|----------|---------|
| AlphaFold DB SwissProt | 2.9 GB | 542K proteins, high confidence | High (mean pLDDT >80) |
| AlphaFold DB TrEMBL | 1.1 TB | 214M proteins | Variable |
| ESMAtlas High-Quality | 114 GB | 37M metagenomic proteins | Moderate (filtered pLDDT >70) |
| PDB Experimental | ~5 GB | 200K+ chains | Gold standard |

### 2.2 Contact Map Transfer via Structural Homology

For novel microbial proteins, the key insight is that contact maps are more conserved than sequences across evolutionary distance. Two proteins with 30% sequence identity often share >70% of their residue contacts. The pipeline:

1. **Coarse search**: MMseqs2 prefilter + ungapped alignment identifies candidate homologs
2. **Refined alignment**: PyOpal Smith-Waterman produces gapped alignment with per-residue mapping
3. **Contact map projection**: Map the target's contact matrix onto the query using the alignment, inserting gaps as zero-contact rows/columns
4. **Quality filtering**: Reject alignments with <30% sequence identity or <70% alignment coverage

### 2.3 Domain-Level Structure Assembly

For multi-domain proteins where no full-length homolog exists:
- Split query into domains using domain boundary prediction (e.g., from Pfam HMM hits)
- Search for structural homologs per domain
- Assemble contact maps from domain-level hits with inter-domain contacts set to zero
- This is an approximation but captures intra-domain functional features that drive most GO predictions

### 2.4 Performance Analysis — Contact Map Transfer Bottleneck

- PyOpal alignment: ~0.5 ms per pair, but selecting optimal hit from MMseqs2 prefilter results (typically 10–100 hits) takes 5–50 ms per protein
- Contact map construction from aligned FoldComp structure: ~2 ms per protein
- **Ceiling**: At 200K proteins with 50% Tier 1 hit rate, alignment phase takes ~10 minutes on 8 cores
- **Missing benchmark**: The accuracy of transferred contact maps vs. de novo predicted structures for GCN inference has not been systematically benchmarked. Recommend including this in validation (Section 8)

---

## 3. Inference Optimization for Processing 200K+ Proteins

### 3.1 ONNX Runtime Conversion

Convert TensorFlow/Keras models to ONNX format (following Metagenomic-DeepFRI's proven approach):

- **CPU speedup**: 2–5× over TensorFlow inference via ONNX Runtime optimizations (operator fusion, memory planning)
- **GPU speedup**: 3–8× via ONNX Runtime CUDA execution provider with TensorRT optimization
- **Model size**: Original TF models ~50 MB per ontology; ONNX models ~40 MB (graph optimization removes redundant nodes)

### 3.2 Dynamic Batching Strategy

DeepFRI's GCN input consists of variable-size adjacency matrices (N×N where N = protein length), which prevents naive batch concatenation. Strategy:

1. **Sort proteins by length** before inference to minimize padding waste
2. **Bucket batching**: Group proteins into length buckets (e.g., 0–200, 200–500, 500–1000, 1000+)
3. **Pad within buckets** to the maximum length in each batch
4. **Batch size tuning**:
   - GPU (8 GB VRAM): batch_size=32 for proteins <500 residues, 8 for 500–1000, 1 for >1000
   - CPU: batch_size=8 for <500, 2 for 500–1000, 1 for >1000
5. **Async data loading**: Use a producer-consumer pattern — one thread prepares contact maps while another runs inference

### 3.3 Parallel Ontology Prediction

DeepFRI runs separate models for MF, BP, CC, and EC. These are independent and can run in parallel:
- On multi-GPU systems: one ontology per GPU
- On single GPU: sequential but with overlapped data loading
- On CPU: process all four ontologies per protein before moving to next (cache-friendly)

### 3.4 Memory-Mapped Contact Maps

For Tier 1 proteins with pre-computed contact maps:
- Store aligned contact maps as memory-mapped sparse matrices (CSR format)
- Typical 300-residue protein contact map: ~18 KB sparse vs. ~360 KB dense
- 200K proteins × 18 KB = ~3.6 GB sparse storage, fits in RAM
- Eliminate redundant re-computation of contact maps during multi-ontology prediction

### 3.5 Performance Targets

| Configuration | Hardware | Throughput | 200K proteins | Memory |
|---------------|----------|------------|---------------|--------|
| Minimal (CPU) | 8-core laptop, 16 GB RAM | ~50 proteins/min (GCN) | ~67 hours | 8 GB peak |
| Standard (CPU) | 32-core workstation, 64 GB | ~200 proteins/min (GCN) | ~17 hours | 16 GB peak |
| Full (GPU) | 1× A100/V100, 32+ GB RAM | ~1,500 proteins/min (GCN) | ~2.2 hours | 4 GB VRAM + 16 GB RAM |
| HPC (multi-GPU) | 4× A100 | ~5,000 proteins/min (GCN) | ~40 minutes | 16 GB VRAM + 64 GB RAM |

CNN-only (sequence fallback) is ~3–5× faster than GCN across all configurations.

### 3.6 Bottleneck Analysis

**CPU-bound bottleneck**: GCN inference dominates wall time. The graph convolution operations (sparse matrix multiplication) are the tightest loop. ONNX Runtime with MKL/OpenBLAS provides the best CPU path.

**I/O-bound bottleneck**: On HDD systems, loading FoldComp databases and writing output matrices can dominate. The `--skip-matrix` flag (skip raw score matrix output) reduces I/O by ~50 MB per ontology per run.

**Memory ceiling**: The adjacency matrix for a 2000-residue protein is 4M entries (16 MB float32). A batch of 32 such proteins requires 512 MB just for adjacency matrices. Dynamic batch sizing must account for this.

**GPU memory ceiling**: With batch_size=32 and proteins up to 500 residues, VRAM usage is approximately:
- Adjacency matrices: 32 × 500 × 500 × 4 bytes = 32 MB
- Feature matrices: 32 × 500 × 1024 × 4 bytes = 64 MB
- Model weights + activations: ~200 MB
- Total: ~300 MB per ontology — well within modern GPU capacity
- For proteins >1000 residues: batch_size must drop to 1–4 to stay within 8 GB VRAM

**Scalability ceiling**: At 1M+ proteins, the primary bottleneck shifts to Tier 1 structure search (MMseqs2) and disk I/O for intermediate results. Recommend streaming architecture that processes proteins in chunks of 10K without materializing all intermediate files.

---

## 4. CLI and Packaging Design

### 4.1 Design Principles

Model after EggNOG-mapper's proven UX pattern: single entry point, FASTA in → TSV out, minimal configuration.

### 4.2 Package Structure

```
deepfri-meta/
├── pyproject.toml          # Modern Python packaging (PEP 621)
├── src/
│   └── deepfri_meta/
│       ├── __init__.py
│       ├── cli.py           # Click-based CLI
│       ├── predict.py       # Core prediction orchestration
│       ├── search.py        # MMseqs2/FoldComp structure search
│       ├── align.py         # Contact map alignment
│       ├── inference.py     # ONNX Runtime model inference
│       ├── interpret.py     # GradCAM and interpretability
│       ├── io.py            # Input parsing, output formatting
│       └── models/          # ONNX model weights (downloaded on demand)
└── tests/
```

### 4.3 Installation

```bash
# Minimal (CPU-only, no structure prediction)
pip install deepfri-meta

# With GPU support
pip install deepfri-meta[gpu]

# With ESMFold for on-the-fly structure prediction
pip install deepfri-meta[esmfold]

# Full installation
pip install deepfri-meta[gpu,esmfold]
```

Dependencies:
- Core: numpy, onnxruntime, biopython, click, tqdm, pandas
- GPU extra: onnxruntime-gpu (replaces onnxruntime)
- ESMFold extra: torch, esm (Facebook ESM package)
- External (not pip): MMseqs2, FoldComp (auto-detected, with instructions if missing)

### 4.4 CLI Interface

```bash
# One-command setup: download models + default structure database
deepfri-meta setup --db-dir ./databases

# Basic annotation (FASTA in → TSV out)
deepfri-meta predict \
  -i proteins.fasta \
  -o results/ \
  --ontology mf,bp,cc,ec \
  --threads 8

# With custom structure databases (priority order)
deepfri-meta predict \
  -i proteins.fasta \
  -d databases/alphafold_swissprot \
  -d databases/esmatlas_hq \
  -o results/ \
  --threads 16

# Laptop-friendly mode (skip ESMFold, use CNN fallback)
deepfri-meta predict \
  -i proteins.fasta \
  -o results/ \
  --no-esmfold \
  --threads 4 \
  --max-memory 8G

# GPU mode with interpretability
deepfri-meta predict \
  -i proteins.fasta \
  -o results/ \
  --device cuda \
  --interpret \
  --threads 16

# Resume interrupted run
deepfri-meta predict \
  -i proteins.fasta \
  -o results/ \
  --resume
```

### 4.5 Output Format

Primary output: `results/predictions.tsv` (tab-delimited, compatible with downstream tools)

```
#protein_id  ontology  go_term      go_name                    score  method  struct_source  identity  coverage
UHGP_00001   MF        GO:0004553   hydrolase activity         0.92   GCN     alphafold_sp   0.78      0.95
UHGP_00001   BP        GO:0005975   carbohydrate metabolism    0.87   GCN     alphafold_sp   0.78      0.95
UHGP_00002   MF        GO:0003824   catalytic activity         0.65   CNN     sequence_only  -         -
```

Additional outputs:
- `results/summary.json` — run statistics, method breakdown, timing
- `results/interpretability/` — per-protein GradCAM saliency maps (optional, with `--interpret`)
- `results/predictions_full.json` — complete score matrices for programmatic use

### 4.6 Progress and Resource Monitoring

- tqdm progress bar with ETA and throughput (proteins/min)
- `--verbose` flag for per-stage timing breakdown
- Automatic memory monitoring: warn if approaching `--max-memory` limit
- Checkpoint every 1K proteins for `--resume` capability

---

## 5. Interpretability: Making GCN Predictions Biologically Meaningful

### 5.1 Current State of DeepFRI Interpretability

DeepFRI includes GradCAM-based saliency maps that highlight residues contributing to each GO term prediction. However, recent analysis (arxiv:2512.00642) reveals critical limitations:
- GradCAM assigns non-zero weights to nearly all residues (low sparsity), making it hard to identify specific functional sites
- The model often prioritizes structurally stabilizing residues over functionally deterministic ones
- In the lac repressor case study, 206 of 330 residues needed mutation before misclassification — suggesting GradCAM highlights structural context, not functional specificity

### 5.2 Multi-Layer Interpretability Strategy

**Layer 1: Confidence Calibration**
- Report calibrated prediction scores (not raw sigmoid outputs) using isotonic regression on held-out validation set
- Provide per-protein reliability indicators: method used (GCN vs CNN), structural template identity, alignment coverage
- Color-code predictions: high confidence (≥0.7, GCN with good structure), medium (0.4–0.7 or CNN), low (<0.4)

**Layer 2: Functional Residue Identification (Enhanced GradCAM)**
- Run GradCAM to produce per-residue saliency scores for each predicted GO term
- Apply top-k filtering: report only residues with saliency above 2σ from mean (addressing the low-sparsity problem)
- Cross-reference highlighted residues with known functional annotations:
  - UniProt feature annotations (active sites, binding sites, PTM sites)
  - Pfam domain boundaries
  - Conserved residues from MSA (if available)
- Output: "Residues 45-52 (P-loop motif) and 128 (catalytic Asp) contribute most to GO:0005524 (ATP binding)"

**Layer 3: Evidence Aggregation**
- For each predicted GO term, provide supporting evidence from multiple sources:
  - GradCAM saliency residues → mapped to known functional features
  - Structural template information: "Based on homology to [template] (62% identity), which has experimentally verified [GO term]"
  - Pfam domain hits: "Contains Pfam domain PF00071 (Ras family) associated with [GO term] in X% of annotated members"
- Compute an "evidence score" combining prediction confidence with orthogonal evidence count

**Layer 4: Consensus with Orthogonal Methods**
- Compare DeepFRI predictions with InterProScan domain-based annotations (if available)
- Flag predictions that agree with domain-based methods as "high evidence"
- Flag novel predictions (no domain-based support) as "AI-only — requires experimental validation"

### 5.3 Interpretability Output Format

```
# results/interpretability/UHGP_00001_mf.json
{
  "protein_id": "UHGP_00001",
  "prediction": {
    "go_term": "GO:0004553",
    "go_name": "hydrolase activity, hydrolyzing O-glycosyl compounds",
    "score": 0.92,
    "calibrated_confidence": "high"
  },
  "method": "GCN",
  "structural_evidence": {
    "template": "AF-Q9HYP4-F1",
    "identity": 0.78,
    "template_annotations": ["GO:0004553 (experimental)"]
  },
  "key_residues": [
    {"position": 197, "residue": "E", "saliency": 0.94, "known_feature": "catalytic glutamate (UniProt ACT_SITE)"},
    {"position": 315, "residue": "E", "saliency": 0.89, "known_feature": "catalytic glutamate (UniProt ACT_SITE)"}
  ],
  "domain_evidence": [
    {"pfam": "PF00150", "name": "Cellulase", "evalue": 1.2e-45, "associated_go": ["GO:0004553"]}
  ],
  "evidence_summary": "Prediction supported by structural homology (78% identity to annotated template), two catalytic residues identified by GradCAM match UniProt active sites, and Pfam Cellulase domain is strongly associated with this GO term."
}
```

### 5.4 Performance Impact of Interpretability

- GradCAM computation adds ~30% overhead to inference time (requires gradient computation)
- Cross-referencing with UniProt/Pfam requires pre-loaded lookup tables (~2 GB RAM)
- **Recommendation**: Interpretability is opt-in (`--interpret`) for batch runs; always-on for single protein queries
- For 200K proteins with `--interpret`: adds ~0.5–1 hour on GPU, ~20 hours on CPU
- **Mitigation**: Compute interpretability only for high-confidence predictions (score > threshold) by default; `--interpret-all` overrides

---

## 6. Integration with Existing Bioinformatics Annotation Workflows

### 6.1 Standard Bioinformatics Ecosystem Compatibility

**Input compatibility:**
- Accept standard FASTA files (protein sequences)
- Accept Prodigal/MetaProdigal output directly (predicted ORFs from metagenomic assemblies)
- Accept protein ID lists + pre-computed structures (PDB directory or FoldComp database)

**Output compatibility:**
- TSV format parseable by standard tools (awk, pandas, R)
- GFF3-format annotations for genome browsers
- GO term format compatible with topGO, GOstats, GOATOOLS enrichment analysis
- EggNOG-mapper-compatible columns for merged annotation tables

### 6.2 Nextflow Module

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
    deepfri-meta predict \
      -i ${proteins_fasta} \
      -d ${structure_db} \
      -o results/ \
      --ontology mf,bp,cc,ec \
      --threads ${task.cpus}
    """
}
```

### 6.3 Snakemake Rule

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
        deepfri-meta predict \
          -i {input.fasta} \
          -d {input.db} \
          -o annotations/{wildcards.sample}_tmp/ \
          --ontology mf,bp,cc,ec \
          --threads {threads} && \
        mv annotations/{wildcards.sample}_tmp/predictions.tsv {output.tsv}
        """
```

### 6.4 Container Support

- Docker and Singularity/Apptainer images with all dependencies pre-installed
- Bioconda recipe for `conda install -c bioconda deepfri-meta`
- Include MMseqs2 and FoldComp binaries in containers
- GPU-enabled container variant with CUDA runtime

### 6.5 Pipeline Integration Pattern

Typical metagenomics annotation pipeline:

```
Raw reads → Assembly (MEGAHIT) → ORF prediction (Prodigal) →
  ├── EggNOG-mapper (orthology-based annotation)
  ├── InterProScan (domain-based annotation)
  ├── deepfri-meta (structure-aware AI annotation)  ← NEW
  └── AMRFinderPlus (resistance genes)
→ Merge annotations → Functional profiling
```

The merge step combines annotations from all tools, using deepfri-meta's evidence scores to add or corroborate functional assignments.

### 6.6 Chunked Processing for Pipeline Compatibility

- Support `--chunk-size N` to process FASTA files in chunks (default: 10,000 proteins)
- Each chunk produces a partial output file, merged at the end
- Enables Nextflow/Snakemake scatter-gather parallelism across nodes
- Exit codes: 0 (success), 1 (error), 2 (partial completion — some proteins failed, results available)

---

## 7. Modularity: Future Extension to Protein-Protein Interaction Features

### 7.1 Plugin Architecture

Design the inference pipeline with a modular feature extraction layer:

```python
class FeatureExtractor(Protocol):
    """Base protocol for all feature extractors."""
    def extract(self, protein_id: str, sequence: str) -> np.ndarray:
        """Return per-residue or per-protein feature matrix."""
        ...

class ContactMapFeature(FeatureExtractor):
    """Current: adjacency matrix from 3D structure."""

class SequenceEmbeddingFeature(FeatureExtractor):
    """Current: one-hot or ESM-2 embeddings."""

class PPIFeature(FeatureExtractor):
    """Future: protein-protein interaction network features."""

class CoexpressionFeature(FeatureExtractor):
    """Future: co-expression or co-occurrence features from metagenomics."""
```

### 7.2 Graph Extension Points

The GCN architecture naturally supports additional graph inputs:
- **Protein-level interaction graph**: Add a second adjacency matrix representing PPI network topology. Implement as a multi-graph convolution (already supported by DeepFRI's `MultiGraphConv` layer)
- **Co-occurrence graph**: For metagenomics, proteins co-occurring across samples may share functions. Construct co-occurrence adjacency from abundance tables
- **Operon/genomic context**: For prokaryotic proteins, genes in operons share functions. Encode genomic neighborhood as a graph feature

### 7.3 Model Versioning

- ONNX model registry with versioned weights
- Feature flag system: `--features contact_map,ppi,cooccurrence`
- Backward-compatible: new features are always optional additions

---

## 8. Testing and Validation Approach

### 8.1 Unit Testing

- Contact map construction from PDB/FoldComp structures
- Sequence encoding (one-hot, ESM-2 embeddings)
- ONNX model loading and inference on known inputs
- Output format compliance (TSV columns, GFF3 validity)
- CLI argument parsing and error handling

### 8.2 Integration Testing

- End-to-end FASTA → TSV pipeline on a 100-protein test set
- Each tier (database lookup, ESMFold, CNN fallback) exercised
- Resume functionality: interrupt and restart
- Multi-ontology prediction consistency
- Container-based testing (Docker, Singularity)

### 8.3 Accuracy Validation

**Benchmark against original DeepFRI:**
- Run original DeepFRI on PDB test set from the Nature Communications paper
- Run new pipeline on same set
- Confirm Fmax scores match within 1% (numerical precision differences from ONNX conversion)

**UHGP-specific validation:**
- Select 1,000 UHGP proteins with existing EggNOG-mapper and InterProScan annotations
- Compare deepfri-meta predictions with these orthogonal annotations
- Compute agreement rate, novel prediction rate, and contradiction rate
- Target: >80% agreement with high-confidence EggNOG-mapper annotations

**Contact map transfer validation:**
- For proteins with both known structures and structural homologs, compare:
  - GCN prediction using true contact map
  - GCN prediction using transferred contact map
- Quantify prediction accuracy degradation as a function of template identity
- Establish minimum identity threshold where GCN still outperforms CNN

**Interpretability validation:**
- Select 50 proteins with experimentally characterized functional residues (from UniProt)
- Compare GradCAM-highlighted residues with known functional sites
- Report precision, recall, and F1 for functional residue identification
- Compare with random baseline and sequence conservation baseline

### 8.4 Performance Benchmarks (Missing from Current Ecosystem)

The following benchmarks do not exist in published literature and must be established:

| Benchmark | Metric | Test Set |
|-----------|--------|----------|
| ONNX vs TensorFlow inference parity | Max score difference per protein | 1K proteins |
| Contact map transfer accuracy vs identity | Fmax at 30%, 40%, 50%, 60%+ identity | 5K protein pairs |
| GCN vs CNN accuracy on metagenomic proteins | Fmax per ontology | UHGP subset with EggNOG annotations |
| ESM-2 vs LSTM embedding impact | Fmax improvement per ontology | DeepFRI benchmark set |
| Throughput scaling with thread count | Proteins/min at 1, 2, 4, 8, 16, 32 threads | 10K proteins |
| GPU memory usage vs batch size | Peak VRAM at batch 1, 8, 16, 32 | Proteins of varying length |

### 8.5 Regression Testing

- CI/CD pipeline runs on every commit against a 100-protein golden test set
- Output checksums verified for deterministic behavior
- Performance regression: flag if throughput drops >10% from baseline

---

## 9. Resource Requirements and Performance Targets

### 9.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|-------------|
| CPU | 4+ cores (8 recommended) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 5 GB (models) + 3 GB (SwissProt FoldComp DB) + working space |
| GPU | Not required |
| OS | Linux, macOS (Intel/Apple Silicon), WSL2 |

**Expected performance (200K UHGP proteins):**
- Structure search (Tier 1): ~1 hour
- GCN inference (Tier 1 hits, ~100K): ~33 hours
- CNN fallback (remaining ~100K): ~10 hours
- **Total wall time: ~44 hours** (manageable as overnight + day run)
- Peak memory: ~8 GB
- Disk I/O: ~2 GB intermediate files

**Degradation under peak load:** Processing proteins >1000 residues drops throughput to ~10 proteins/min and spikes memory to ~12 GB. The `--max-memory` flag will automatically reduce batch size. Proteins >2000 residues may require >16 GB; these should be skipped with a warning on 8 GB systems.

### 9.2 Full Configuration (HPC/GPU Workstation)

| Resource | Requirement |
|----------|-------------|
| CPU | 16+ cores |
| RAM | 64 GB recommended |
| GPU | 1× NVIDIA GPU with ≥8 GB VRAM (A100/V100/A6000 ideal) |
| Disk | 120 GB (full ESMAtlas HQ FoldComp DB) + working space |

**Expected performance (200K UHGP proteins):**
- Structure search (Tier 1): ~15 minutes
- ESMFold (Tier 2, ~50K): ~28–70 GPU-hours (can parallelize across GPUs)
- GCN inference (all 200K): ~2.2 hours
- **Total wall time: ~3–5 hours** (Tier 2 dominates if enabled)
- Without ESMFold (Tier 1 + CNN fallback): ~2.5 hours
- Peak VRAM: ~4 GB
- Peak RAM: ~32 GB (during MMseqs2 search + ESMFold)

### 9.3 HPC Cluster Scaling

For maximum throughput with SLURM or similar schedulers:

```bash
# Split input into chunks, submit array job
deepfri-meta split -i uhgp_200k.fasta -n 20 -o chunks/

# SLURM array job
#SBATCH --array=0-19
#SBATCH --cpus-per-task=8
#SBATCH --gpus=1
#SBATCH --mem=32G
deepfri-meta predict \
  -i chunks/chunk_${SLURM_ARRAY_TASK_ID}.fasta \
  -o results/chunk_${SLURM_ARRAY_TASK_ID}/ \
  --device cuda

# Merge results
deepfri-meta merge -i results/chunk_*/predictions.tsv -o final_predictions.tsv
```

**Expected performance:** 20 parallel GPU jobs × 10K proteins each = ~10 minutes total wall time for 200K proteins.

### 9.4 Capacity Planning Summary

| Scale | Proteins | Minimal (CPU) | Full (GPU) | HPC (20 nodes) |
|-------|----------|---------------|------------|-----------------|
| Small | 1K | 15 min | 2 min | <1 min |
| Medium | 10K | 3.5 hr | 15 min | 2 min |
| UHGP target | 200K | 44 hr | 3–5 hr | 10–15 min |
| Large metagenome | 1M | 9 days | 15–25 hr | 1–2 hr |
| Full UHGP-50 | 4.7M | Infeasible | 3–5 days | 5–10 hr |

### 9.5 Scalability Ceilings and Risk Mitigation

| Ceiling | Threshold | Impact | Mitigation |
|---------|-----------|--------|------------|
| RAM for MMseqs2 | >10M query proteins | OOM during search | Chunk queries into 1M batches |
| Disk for contact maps | >500K proteins | >10 GB intermediate storage | Stream processing, don't materialize all maps |
| GPU VRAM for long proteins | Proteins >2000 residues | Single protein exceeds 8 GB VRAM | CPU fallback for ultra-long proteins |
| FoldComp DB download | 1.1 TB for full TrEMBL | Impractical for most users | Default to SwissProt + ESMAtlas (~120 GB) |
| ESMFold throughput | >100K proteins needing Tier 2 | Days of GPU time | Batch ESMFold, or accept CNN fallback |
| Output file size | >1M proteins with `--interpret` | 50+ GB JSON output | Streaming output, optional compression |

---

## 10. Implementation Roadmap

### Phase 1: Core Pipeline (Weeks 1–4)
- ONNX model conversion and validation against TensorFlow outputs
- MMseqs2 + FoldComp structure search integration
- Contact map transfer from structural homologs
- Basic CLI with FASTA → TSV pipeline
- Unit and integration test suite

### Phase 2: Optimization and Packaging (Weeks 5–8)
- Dynamic batching and length-bucketed inference
- ESM-2 embedding replacement for CNN mode
- pip-installable package with extras
- Docker/Singularity containers
- Bioconda recipe
- Performance benchmarking suite

### Phase 3: Interpretability and Integration (Weeks 9–12)
- Enhanced GradCAM with residue annotation cross-referencing
- Evidence aggregation pipeline
- Nextflow and Snakemake modules
- GFF3 output format
- UHGP 200K validation run and accuracy analysis

### Phase 4: Extension and Hardening (Weeks 13–16)
- ESMFold Tier 2 integration (optional GPU path)
- Plugin architecture for future feature types (PPI, co-occurrence)
- Resume/checkpoint system
- Documentation, tutorials, example datasets
- Community release and feedback integration

---

## 11. Summary of Key Design Decisions

| Decision | Rationale |
|----------|-----------|
| ONNX over TensorFlow Serving | Simpler deployment, no server infrastructure, 2–5× CPU speedup |
| FoldComp over raw PDB storage | 10× compression, fast random access, proven at >200M structure scale |
| MMseqs2 over BLAST for homolog search | 100–1000× faster, essential at metagenomics scale |
| ESM-2 over original LSTM | >10% Fmax improvement, drop-in replacement for sequence embeddings |
| Tiered structure resolution | Maximizes GCN usage while gracefully degrading to CNN |
| Click over argparse for CLI | Better UX, auto-generated help, composable commands |
| Chunked streaming over bulk loading | Constant memory usage regardless of input size |
| Optional interpretability | Avoids 30% overhead for users who don't need it |
| Container-first distribution | Reproducibility, no dependency conflicts, HPC compatibility |
