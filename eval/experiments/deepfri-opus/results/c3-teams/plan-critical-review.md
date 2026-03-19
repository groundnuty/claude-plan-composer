# Plan: Scalable DeepFRI for Metagenomics-Scale Protein Function Prediction

## Executive Summary

This plan designs a scalable pipeline to annotate 200K+ proteins from the UHGP catalog using DeepFRI's GCN-based function prediction. The approach builds on the existing Metagenomic-DeepFRI (mDeepFRI) project while addressing its remaining limitations in inference speed, usability, interpretability, and workflow integration. Each section includes a devil's advocate critique that challenges assumptions, surfaces risks, and identifies where the plan is weakest.

---

## 1. Architecture for Proteins Without Known 3D Structures

### 1.1 The Structure Gap Problem

DeepFRI's GCN requires protein contact maps derived from 3D structures. At metagenomics scale, only 10-50% of query proteins typically find structural homologs in databases (PDB, AlphaFold, ESMFold). The remaining proteins must be handled without structure.

### 1.2 Proposed Tiered Architecture

**Tier 1 — Structure-available (GCN path)**
Proteins with structural homologs above 30% sequence identity in FoldComp databases. Use mDeepFRI's existing MMseqs2 → PyOpal → contact map alignment pipeline. Expected coverage: ~30-50% of UHGP-200K.

**Tier 2 — ESM-2 pseudo-contact maps (hybrid path)**
For proteins without structural homologs, generate predicted contact maps from ESM-2's attention maps or ESMFold's predicted structures. ESMFold can predict a structure in ~1-3 seconds per protein on GPU, which is feasible for 100K proteins (~28-83 GPU-hours). Feed predicted contact maps to the GCN.

**Tier 3 — Sequence-only fallback (CNN path)**
DeepFRI includes a sequence-only CNN branch. Use this as the final fallback when neither structural homologs nor GPU resources for ESMFold are available. The CNN achieves lower accuracy (Fmax ~0.525 vs ~0.657 for GCN) but provides complete coverage.

**Tier routing logic:**
```
for each protein:
    hit = mmseqs2_search(protein, foldcomp_databases)
    if hit.identity >= 0.30:
        predict_gcn(align_contact_map(hit))     # Tier 1
    elif gpu_available and len(protein) <= 1024:
        structure = esmfold_predict(protein)
        predict_gcn(structure_to_cmap(structure)) # Tier 2
    else:
        predict_cnn(protein)                      # Tier 3
```

### 1.3 Devil's Advocate: Why This Might Fail

**The 30% identity threshold is arbitrary.** Below ~30% sequence identity, contact map alignment quality degrades sharply, but the exact cutoff depends on protein family. A hard threshold will either include noisy alignments (false confidence) or exclude usable homologs. The mDeepFRI default of 50% is conservative; dropping to 30% trades precision for coverage without validation data to support the tradeoff.

**ESMFold for Tier 2 is not free.** Predicting 100K structures at ~3s each requires ~83 GPU-hours. On cloud infrastructure (e.g., A100 at ~$2/hr), that's ~$166 — manageable, but this assumes availability. On a biologist's laptop (the "minimal" hardware target), Tier 2 is completely unavailable, meaning 50-70% of proteins fall to the lower-accuracy CNN. The plan essentially degrades to sequence-only prediction for the primary target audience.

**The CNN fallback may not be "good enough."** The CNN's Fmax of 0.525 vs GCN's 0.657 is a 25% relative drop. For biologists comparing results against eggNOG-mapper, this accuracy gap may undermine trust in the entire tool. The plan should be transparent about which predictions used structure vs sequence, and provide per-prediction confidence calibration.

**Missing alternative: fine-tuned ESM-2 embeddings.** Rather than the DeepFRI CNN as fallback, a lightweight MLP trained on ESM-2 embeddings could potentially outperform the CNN while being faster than ESMFold structure prediction. This alternative is not explored and represents a significant gap. Recent literature (2024-2025) shows ESM-2 embeddings achieving competitive function prediction without any structural input.

---

## 2. Strategies for Leveraging Structures for Novel Microbial Targets

### 2.1 Database Hierarchy

Search multiple FoldComp databases in priority order:
1. **PDB** (~200K experimental structures, highest reliability)
2. **AlphaFold DB** (~214M predicted structures, good quality for well-studied organisms)
3. **ESMAtlas** (~617M predicted structures, broadest coverage of metagenomic sequences)

FoldComp compression makes storage feasible: AlphaFold Swiss-Prot is 2.9 GB, ESMAtlas HQ is 114 GB. The full AlphaFold TrEMBL is 1.1 TB — large but within reach for workstations.

### 2.2 Structure Reuse via Clustering

Pre-cluster UHGP proteins at 50% identity (UHGP-50 provides ~4.7M clusters). For each cluster, predict structure for the representative and transfer the contact map to all cluster members. This reduces structure lookups by ~36x (from 170M to 4.7M at the full catalog level; proportionally for our 200K subset).

### 2.3 Precomputed Contact Map Cache

Build a persistent contact map cache keyed by (database_id, chain_id). Cache aligned contact maps so that repeated queries against the same structural template skip the alignment step. For the 200K UHGP target, estimate ~60-100K unique structural templates needed, requiring ~2-5 GB of cached .npz files.

### 2.4 Devil's Advocate: Why This Might Fail

**AlphaFold and ESMAtlas structures have variable quality.** For novel microbial proteins distant from training data, predicted structure quality drops significantly. pLDDT scores below 70 indicate unreliable predictions, yet DeepFRI's GCN still receives these contact maps without quality-weighted input. The plan should include pLDDT-based gating: reject predicted structures below a quality threshold rather than feeding garbage to the GCN.

**The "structure reuse via clustering" assumption is fragile.** Transferring a contact map from a 50%-identity representative to cluster members assumes structural conservation, but 50% sequence identity does not guarantee structural similarity for all protein families. Disordered regions, insertions/deletions, and domain rearrangements can make the transferred contact map misleading. The plan lacks validation of this assumption.

**Storage estimates may be wrong.** The 2-5 GB estimate for cached contact maps assumes sparse adjacency matrices. If proteins are large (>500 residues common in metagenomic ORFs), contact maps grow quadratically. A 1000-residue protein produces a 1M-element matrix. At 200K proteins, worst case could reach 50-100 GB.

---

## 3. Inference Optimization for 200K+ Proteins

### 3.1 ONNX Runtime Conversion

Convert TensorFlow/Keras models to ONNX format (as mDeepFRI already does). ONNX Runtime provides:
- 2-12x speedup over native TensorFlow inference
- CPU optimization via MLAS kernels
- Optional CUDA execution provider for GPU acceleration
- Quantization support (INT8) for further CPU speedup

### 3.2 Batched Inference Pipeline

The current DeepFRI `Predictor` class processes proteins one-at-a-time. Redesign for batch processing:

```
Phase 1: Precompute all contact maps (parallelizable, I/O bound)
Phase 2: Sort proteins by sequence length (minimize padding waste)
Phase 3: Batch proteins into groups of similar length
Phase 4: Run batched ONNX inference (GPU: batch_size=64-256, CPU: batch_size=8-32)
Phase 5: Post-process and filter predictions
```

**Key optimization:** GCN input requires variable-size adjacency matrices. Use block-diagonal batching: combine N small graphs into one large block-diagonal adjacency matrix, run a single forward pass, then decompose outputs.

### 3.3 Parallelization Strategy

- **Structure search (MMseqs2):** Already parallelized, scales with `--threads`
- **Contact map alignment:** Embarrassingly parallel, use multiprocessing pool
- **GCN inference:** Batch on single GPU or distribute across multiple GPUs via data parallelism
- **CNN inference:** Simpler architecture, high throughput even on CPU

### 3.4 Performance Targets

| Configuration | Hardware | 200K Proteins | Throughput |
|---|---|---|---|
| Minimal | Laptop, 8-core CPU, 16GB RAM | ~48-72 hours | ~50-80 proteins/min |
| Standard | Workstation, 32-core CPU, 64GB RAM | ~8-12 hours | ~300-400 proteins/min |
| Full | GPU workstation (A100), 64GB RAM | ~2-4 hours | ~1000-2000 proteins/min |
| HPC | Multi-node, 4x GPU | ~30-60 min | ~5000+ proteins/min |

### 3.5 Devil's Advocate: Why This Might Fail

**Block-diagonal batching for GCNs is non-trivial.** Variable-size graphs don't batch as cleanly as fixed-size tensors in CNNs. The block-diagonal approach requires custom ONNX operators or pre/post-processing logic that may negate the batching speedup. PyTorch Geometric handles this natively, but DeepFRI is TensorFlow/Keras — porting the model is a significant engineering effort not accounted for in this plan.

**The throughput estimates are optimistic.** The "minimal" configuration assumes 50-80 proteins/min on CPU, but this doesn't account for:
- Contact map computation from PDB files (BioPython is slow)
- MMseqs2 database search I/O for 200K queries
- Memory pressure from loading 200K contact maps
- Python GIL limiting true multiprocessing in the prediction loop

A more realistic estimate for laptop CPU might be 20-30 proteins/min, pushing total time to ~5-7 days. This is likely unacceptable for biologists.

**The MMseqs2 search is the actual bottleneck, not inference.** For 200K queries against ESMAtlas (617M entries), MMseqs2 search can take hours even on fast hardware. The plan treats this as a solved problem ("already parallelized") but it's the dominant cost. Pre-indexing and incremental search strategies are needed.

**Memory is the hidden constraint.** Loading ONNX models for 4 ontologies (MF, BP, CC, EC) simultaneously requires ~2-4 GB. Adding contact map caches, MMseqs2 indices, and Python overhead easily exceeds 16 GB on a laptop. The plan must include sequential ontology processing for memory-constrained environments.

---

## 4. CLI and Packaging Design

### 4.1 Installation

```bash
pip install deepfri-meta
# or
conda install -c bioconda deepfri-meta
```

Bioconda distribution is critical — it's the standard channel for bioinformatics tools. The package should have minimal dependencies with optional extras:

```
deepfri-meta                # Core (CPU inference, sequence-only)
deepfri-meta[gpu]           # CUDA support
deepfri-meta[structure]     # ESMFold for Tier 2 predictions
deepfri-meta[full]          # Everything
```

### 4.2 CLI Interface

Design to match the UX of eggNOG-mapper and similar tools:

```bash
# Minimal usage — just works
deepfri annotate -i proteins.fasta -o results/

# With structure databases
deepfri annotate -i proteins.fasta -d alphafold.fcz -d esmatlas.fcz -o results/

# Download databases
deepfri setup --download models weights alphafold

# Specific ontologies
deepfri annotate -i proteins.fasta --ont mf,bp -o results/

# Control resources
deepfri annotate -i proteins.fasta --threads 8 --batch-size 32 -o results/

# Generate interpretability reports
deepfri annotate -i proteins.fasta --explain -o results/
```

### 4.3 Output Formats

Standard output: TSV file compatible with downstream tools.

```
protein_id    go_term       go_name              score    evidence_type    ontology
UHGP_00001    GO:0005524    ATP binding          0.89     structure        MF
UHGP_00002    GO:0016787    hydrolase activity   0.72     sequence         MF
```

Additional outputs:
- `results.gff` — GFF3 format for genome browser integration
- `results.json` — Machine-readable full predictions with saliency data
- `summary.html` — Human-readable report with statistics

### 4.4 Progress and Logging

```
[deepfri] Processing 200,000 proteins
[deepfri] Step 1/4: Searching structure databases... 45,231/200,000 (23%) [ETA: 2h 15m]
[deepfri] Step 2/4: Computing contact maps...
[deepfri] Step 3/4: Running predictions (GCN: 89,412 | CNN: 110,588)...
[deepfri] Step 4/4: Writing results...
[deepfri] Complete. Results written to results/
[deepfri]   Proteins annotated: 198,456/200,000 (99.2%)
[deepfri]   Structure-based: 89,412 (44.7%)
[deepfri]   Sequence-only: 110,588 (55.3%)
[deepfri]   Median GO terms per protein: 4.2
```

### 4.5 Devil's Advocate: Why This Might Fail

**Bioconda packaging is hard.** DeepFRI depends on TensorFlow (or ONNX Runtime), which has complex binary dependencies. Bioconda recipes for GPU-enabled TensorFlow are notoriously fragile across platforms. The `pip install` path may work, but Bioconda will require significant maintenance effort and may break across Python/CUDA version updates.

**The "just works" promise is misleading.** The minimal `deepfri annotate -i proteins.fasta -o results/` command without structure databases routes everything through the CNN fallback, which has significantly lower accuracy. A biologist who doesn't read the documentation will get inferior results and not know it. The CLI should warn prominently when no structure database is configured.

**Model weights download is a friction point.** Pre-trained models (~500MB-1GB) must be downloaded on first use. Behind institutional firewalls or on HPC nodes without internet access, this fails. The plan needs offline installation support (e.g., `deepfri setup --from-archive models.tar.gz`).

**The output format proliferation (TSV, GFF, JSON, HTML) increases maintenance burden.** Each format must be tested and maintained. Start with TSV only, add others based on user demand.

---

## 5. Interpretability: Making GCN Predictions Biologically Meaningful

### 5.1 The Trust Problem

The arxiv paper "DeepFRI Demystified" (2512.00642) demonstrates that DeepFRI's GradCAM saliency maps often highlight structurally important residues rather than functionally important ones. In over half the tested proteins, the model prioritized structural conservation over functional determinants. This is a fundamental credibility issue.

### 5.2 Multi-Method Interpretability Stack

**Layer 1: Calibrated Confidence Scores**
Raw prediction scores are not well-calibrated probabilities. Apply Platt scaling or isotonic regression on a held-out validation set to convert scores to calibrated probabilities. Report both raw score and calibrated probability.

**Layer 2: Evidence Attribution**
For each prediction, report:
- Whether structure or sequence was used (evidence_type column)
- The structural template used and alignment quality (for Tier 1)
- Sequence identity to nearest characterized homolog

**Layer 3: Multi-Method Saliency (opt-in)**
When `--explain` is specified, compute three complementary saliency methods:
1. **GradCAM** — broad heatmaps, robust but low resolution
2. **Excitation Backpropagation** — sparse, binary masks for residue-level precision
3. **Integrated Gradients** — theoretically grounded attribution

Residues flagged by all three methods are "high-confidence functional residues." Report consensus saliency scores.

**Layer 4: GO Term Contextualization**
For each predicted GO term:
- Report the GO term's depth in the ontology (deeper = more specific)
- Flag if the prediction is a generic/shallow term (e.g., "protein binding" GO:0005515) vs. specific
- Cross-reference against UniProt/Swiss-Prot annotations for the nearest homolog

**Layer 5: Comparative Annotation**
When eggNOG-mapper or InterProScan results are available, automatically cross-reference:
- Concordant predictions (both tools agree) → high confidence
- DeepFRI-only predictions → novel, requires experimental validation
- eggNOG-only predictions → DeepFRI may have missed, investigate

### 5.3 Interpretability Report Format

```
Protein: UHGP_00001 (356 aa)
Prediction: GO:0005524 - ATP binding (MF)
  Score: 0.89 (calibrated: 0.82)
  Evidence: Structure-based (template: AF-Q9Y2I7, identity: 67%)
  Key residues: G12, K14, S15, T16 (Walker A motif, consensus saliency > 0.8)
  GO depth: 6 (specific)
  eggNOG concordance: Yes (K01509)
  Interpretation: High-confidence prediction supported by structural homology,
                  known ATP-binding motif residues, and orthology-based annotation.
```

### 5.4 Devil's Advocate: Why This Might Fail

**The multi-method saliency approach triples computation time.** GradCAM alone adds ~30% overhead per protein. Three methods plus consensus computation could add 2-3x to inference time. For 200K proteins, this is prohibitive. Making it opt-in helps, but biologists who need interpretability (the ones who distrust AI) will enable it and then complain about speed.

**Confidence calibration requires a high-quality validation set.** Platt scaling needs ground-truth labels for calibration. For novel microbial proteins (the primary use case), there are no ground-truth GO annotations — that's why we're predicting them. Calibrating on well-annotated PDB proteins may not transfer to metagenomic proteins with different sequence characteristics.

**The "DeepFRI Demystified" findings are damning.** If the model genuinely prioritizes structural features over functional ones in >50% of cases, then better saliency methods don't fix the underlying model — they just more accurately reveal its mistakes. The plan treats interpretability as a presentation problem when it may be a model accuracy problem. No amount of explanation makes a wrong prediction trustworthy.

**Comparative annotation creates a circular dependency.** If we validate DeepFRI by comparing against eggNOG, and eggNOG only covers 12% of metagenomic proteins, then 88% of DeepFRI predictions have no external validation. The "concordance" metric only applies to the easy cases where both tools work.

---

## 6. Integration with Existing Bioinformatics Workflows

### 6.1 Standard Pipeline Position

DeepFRI fits after gene calling and before comparative analysis:

```
Raw reads → Assembly → Gene calling (Prodigal/MetaGeneMark)
  → [Protein FASTA]
  → DeepFRI annotation (parallel with eggNOG, InterProScan)
  → Merge annotations → Downstream analysis
```

### 6.2 Workflow Manager Integration

**Nextflow module:**
```groovy
process deepfri_annotate {
    container 'quay.io/biocontainers/deepfri-meta:1.0.0'
    input: path(proteins_fasta)
    output: path("results/*.tsv")

    script:
    """
    deepfri annotate -i ${proteins_fasta} -o results/ --threads ${task.cpus}
    """
}
```

**Snakemake rule:**
```python
rule deepfri:
    input: "proteins/{sample}.fasta"
    output: "annotations/{sample}_deepfri.tsv"
    threads: 8
    shell: "deepfri annotate -i {input} -o {output} --threads {threads}"
```

**Docker/Singularity container:**
```dockerfile
FROM python:3.10-slim
RUN pip install deepfri-meta[full]
RUN deepfri setup --download models weights
ENTRYPOINT ["deepfri"]
```

### 6.3 Output Compatibility

- TSV output columns match eggNOG-mapper's `annotations.tsv` format conventions
- Support `--format emapper` flag for direct column-compatible output
- Provide a merge utility: `deepfri merge --deepfri results.tsv --emapper emapper.annotations --interproscan interpro.tsv -o merged.tsv`

### 6.4 Existing Pipeline Integration Targets

- **mettannotator** (Nextflow): Add as a module alongside eggNOG and InterProScan
- **nf-core/mag**: Metagenome-assembled genome pipeline, natural integration point
- **Galaxy**: Wrap as Galaxy tool XML for GUI-based workflows

### 6.5 Devil's Advocate: Why This Might Fail

**Container size is a problem.** TensorFlow/ONNX Runtime + model weights + FoldComp databases = 5-10 GB container. This is large by bioinformatics standards (typical tools are 100-500 MB). Download times on institutional networks, Singularity pull on HPC, and container registry storage costs are all concerns.

**The merge utility is scope creep.** Merging annotations from different tools with different ontologies, scoring systems, and coverage is a research problem, not a utility function. Naive merging (union of all annotations) inflates false positives. Smart merging requires decisions about conflict resolution that are domain-specific. Ship the TSV, let users merge with their own scripts or existing tools.

**Galaxy integration is low ROI.** Galaxy usage in metagenomics is declining relative to Nextflow/Snakemake. The effort to maintain a Galaxy wrapper exceeds its value. Focus on Nextflow and Snakemake.

---

## 7. Modularity: Future Extension to PPI Features

### 7.1 Architecture for Extensibility

Design the prediction pipeline as a plugin architecture:

```
FeatureExtractor (abstract)
├── ContactMapExtractor       # Current: 3D structure contact maps
├── SequenceExtractor         # Current: LSTM/ESM embeddings
├── PPINetworkExtractor       # Future: protein-protein interaction graphs
├── CoexpressionExtractor     # Future: co-expression networks
└── PhylogeneticExtractor     # Future: evolutionary coupling scores
```

Each extractor produces a graph (nodes = residues or proteins, edges = interactions) that feeds into the GCN. The model architecture supports multi-graph input by concatenating adjacency matrices or using multi-relational graph convolutions.

### 7.2 PPI Integration Design

```python
class PPINetworkExtractor(FeatureExtractor):
    """
    Constructs protein-level interaction graph from STRING/IntAct databases.
    Nodes: proteins in the sample
    Edges: predicted or known interactions (weighted by confidence)
    Features: per-protein DeepFRI embeddings from GCN intermediate layers
    """
    def extract(self, protein_ids: List[str],
                ppi_database: str) -> Graph:
        ...
```

### 7.3 Devil's Advocate: Why This Might Fail

**This is premature abstraction.** There is no evidence that PPI features improve GO term prediction in DeepFRI's architecture. Designing a plugin system for a hypothetical future feature adds complexity now for uncertain benefit later. The GCN operates on residue-level contact maps; PPI operates on protein-level interaction networks. These are fundamentally different graph scales that cannot simply be "plugged in" to the same GCN.

**The abstraction is wrong.** A `FeatureExtractor` that produces heterogeneous graph types (residue-level vs protein-level) is a leaky abstraction. The GCN architecture would need to be fundamentally redesigned to handle multi-scale graphs, not just receive different inputs through the same interface. A more honest design would keep the current architecture simple and plan a separate PPI-aware model as a distinct component.

**Recommendation:** Skip the plugin architecture. Keep the codebase simple. When PPI features are actually needed, refactor then. YAGNI (You Aren't Gonna Need It) applies.

---

## 8. Testing and Validation Approach

### 8.1 Unit Testing

- **Contact map computation:** Validate against known PDB structures with experimentally determined contacts
- **ONNX model parity:** Ensure ONNX predictions match TensorFlow predictions within floating-point tolerance (atol=1e-5)
- **Batch vs single prediction:** Verify batched inference produces identical results to one-at-a-time processing
- **Edge cases:** Empty sequences, very long proteins (>2000 aa), proteins with non-standard amino acids, truncated PDB files

### 8.2 Integration Testing

- **End-to-end pipeline:** Run the full pipeline on a 1,000-protein test set with known GO annotations
- **Reproducibility:** Same input produces identical output across runs (fix random seeds, deterministic ops)
- **Cross-platform:** Test on Linux (primary), macOS (biologist laptops), and in Docker containers

### 8.3 Validation Against Known Annotations

**Benchmark dataset:** Use CAFA (Critical Assessment of Function Annotation) challenge datasets as ground truth.

**Metrics:**
- Fmax (protein-centric, primary metric matching DeepFRI paper)
- Smin (semantic distance)
- Per-ontology AUPR (area under precision-recall curve)

**Comparative validation:**
- Run eggNOG-mapper on the same 200K UHGP proteins
- Compute concordance rate (target: >70%, matching mDeepFRI paper results)
- Identify discordant predictions for manual expert review (sample of 100)

### 8.4 Performance Regression Testing

- Track inference throughput (proteins/minute) across releases
- Monitor memory usage with 10K, 50K, 100K, 200K protein inputs
- CI pipeline runs a 1K-protein benchmark on each commit

### 8.5 Devil's Advocate: Why This Might Fail

**CAFA benchmarks may not represent metagenomic proteins.** CAFA uses well-studied proteins from model organisms. Metagenomic proteins are novel, often from uncultured organisms with no experimental annotation. Good CAFA performance doesn't guarantee good metagenomics performance. There is no metagenomics-specific function prediction benchmark.

**The 70% concordance with eggNOG is not validation.** If both tools are wrong in the same way (e.g., both predict generic "catalytic activity" for unknown enzymes), concordance is meaningless. True validation requires experimental characterization, which is outside the scope of a computational pipeline. The plan should be honest that this is concordance, not accuracy.

**Reproducibility across platforms is harder than stated.** Floating-point arithmetic differs between x86 and ARM (Apple Silicon), between CUDA versions, and between ONNX Runtime versions. "Identical output" may require tolerance thresholds that are architecture-specific.

---

## 9. Resource Requirements and Performance Targets

### 9.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|---|---|
| CPU | 4+ cores (8 recommended) |
| RAM | 16 GB minimum (32 GB recommended) |
| Disk | 20 GB (models + small FoldComp DB) |
| GPU | Not required |
| OS | macOS 12+ or Linux |
| Prediction mode | Primarily CNN (sequence-only) |
| 200K proteins | ~5-7 days (realistic estimate) |
| Recommended subset | Use UHGP-50 representatives (~4,700 per 200K subset) |

**Mitigation for slow laptop processing:** Provide a `--representatives-only` mode that annotates UHGP-50 cluster representatives and propagates annotations to cluster members. This reduces the prediction target from 200K to ~10-20K proteins, completing in ~8-16 hours on a laptop.

### 9.2 Standard Configuration (Bioinformatician's Workstation)

| Resource | Requirement |
|---|---|
| CPU | 16-32 cores |
| RAM | 64 GB |
| Disk | 200 GB (full FoldComp databases) |
| GPU | Optional (RTX 3080+ for 2-4 hour completion) |
| 200K proteins | 8-12 hours (CPU) or 2-4 hours (GPU) |

### 9.3 Full Configuration (HPC)

| Resource | Requirement |
|---|---|
| CPU | 64+ cores per node |
| RAM | 128+ GB per node |
| Disk | 1.5 TB (AlphaFold TrEMBL FoldComp) |
| GPU | 4x A100 (or equivalent) |
| 200K proteins | 30-60 minutes |
| Job scheduler | SLURM array job support |

Provide a `deepfri slurm-template` command that generates a SLURM job array script splitting the input FASTA into chunks.

### 9.4 Devil's Advocate: Why This Might Fail

**5-7 days on a laptop is unacceptable.** No biologist will wait a week for annotation results. EggNOG-mapper processes 200K proteins in ~2-4 hours on a laptop. If DeepFRI can't compete on speed for the sequence-only fallback, biologists will simply not use it. The `--representatives-only` mitigation is good but changes the semantics of the results (propagated annotations are approximate).

**The "minimal" configuration requires 16 GB RAM.** Many biologist laptops have 8 GB. Loading ONNX models for 4 ontologies plus Python overhead can exceed 8 GB. The plan must support sequential ontology processing to fit in 8 GB, at the cost of even longer runtime.

**HPC integration is underspecified.** The plan mentions SLURM but not SGE, PBS, or LSF. Many academic clusters still run these schedulers. The `slurm-template` approach is fragile — a generic chunking script with environment-specific configuration would be more portable.

**Disk requirements are optimistic.** The "20 GB for minimal" assumes only Swiss-Prot FoldComp (2.9 GB) + models (~1 GB) + working space. But MMseqs2 index files for even Swiss-Prot add ~5-10 GB. Intermediate files during a 200K protein run (contact maps, temporary alignments) can add another 10-20 GB. 50 GB is more realistic for minimal.

---

## 10. Implementation Roadmap

### Phase 1: Core Pipeline (Months 1-2)
- Fork mDeepFRI, refactor into `deepfri-meta` package
- Implement tiered prediction (Tier 1 + Tier 3)
- ONNX conversion with batched inference
- Basic CLI (`annotate`, `setup`)
- TSV output format
- Unit and integration test suite
- Benchmark on 10K UHGP proteins

### Phase 2: Scale and Quality (Months 3-4)
- Tier 2 (ESMFold) integration
- Confidence calibration
- `--representatives-only` mode
- Memory optimization for laptop configs
- Nextflow and Snakemake modules
- Docker/Singularity containers
- Benchmark on full 200K UHGP proteins

### Phase 3: Interpretability and Polish (Months 5-6)
- Multi-method saliency (opt-in `--explain`)
- Comparative annotation with eggNOG cross-referencing
- HTML summary reports
- Bioconda packaging
- Documentation and tutorials
- CAFA benchmark validation
- User testing with 3-5 microbiome researchers

### Phase 4: Community and Extensions (Months 7+)
- Submit to bioconda
- Publish methods paper
- Galaxy integration (if demand exists)
- Evaluate PPI feature integration (research, not engineering)

### Devil's Advocate: Roadmap Risks

**6 months is optimistic for a 1-2 person team.** The plan spans model conversion, CLI design, container packaging, workflow integration, interpretability research, benchmarking, and user testing. A realistic estimate is 9-12 months. Phase 3 interpretability work is particularly likely to slip — multi-method saliency requires deep understanding of the GCN architecture and may reveal that the model needs retraining, not just better explanation.

**The fork-from-mDeepFRI approach carries maintenance risk.** If the mDeepFRI project continues active development, the fork diverges quickly. Consider contributing upstream instead, though this depends on the maintainers' receptiveness.

---

## 11. Summary of Critical Risks

| Risk | Severity | Likelihood | Mitigation |
|---|---|---|---|
| CNN fallback accuracy too low for biologists | High | High | Evaluate ESM-2 MLP alternative; be transparent about evidence type |
| Laptop runtime unacceptable (5-7 days) | High | High | Representative-only mode; optimize CNN path aggressively |
| GradCAM interpretability is misleading | High | Confirmed | Multi-method consensus; but underlying model may need retraining |
| FoldComp database storage exceeds disk | Medium | Medium | Tiered database downloads; minimal mode with Swiss-Prot only |
| ONNX batched GCN inference engineering complexity | Medium | High | Start with sequential, optimize later; don't block launch |
| Bioconda packaging breaks across platforms | Medium | High | Prioritize pip + Docker; Bioconda as secondary |
| No ground truth for metagenomic protein validation | High | Certain | Honest about limitations; concordance != accuracy |
| ESMFold Tier 2 unavailable on laptops | Medium | Certain | Design so Tier 2 is optional; don't promise structure-based quality without GPU |

## 12. Conclusion

The most honest summary of this plan: **it's a packaging and engineering effort around an existing model with known accuracy limitations, applied to a domain (novel metagenomic proteins) where those limitations are hardest to detect because ground truth doesn't exist.**

The plan will succeed at delivering a usable tool that provides annotations for 200K proteins. Whether those annotations are biologically meaningful depends on factors outside the scope of this engineering work — primarily, whether DeepFRI's learned representations generalize to proteins from uncultured gut microbes that are distant from its PDB-based training data.

The strongest recommendation is to invest early in a comparative evaluation: run the pipeline on the subset of UHGP proteins that DO have eggNOG/InterProScan annotations, quantify agreement, and use the disagreements to calibrate expectations before scaling to the full catalog.
