# Plan: Scalable DeepFRI for Metagenomics-Scale Protein Function Prediction

## Executive Summary

This plan addresses scaling DeepFRI from single-protein analysis to annotating 200K+ proteins from the UHGP catalog. The approach builds on top of the existing Metagenomic-DeepFRI (mDeepFRI) pipeline — which already solves many of these problems — while critically evaluating where further engineering is needed and where assumptions are fragile.

**Key strategic decision**: Rather than re-engineering DeepFRI from scratch, we extend the mDeepFRI pipeline, which already provides ONNX-based inference, MMseqs2 structure search, FoldComp-compressed structure databases, and a basic CLI. The remaining gaps are: interpretability at scale, workflow integration, robustness validation, and hardware-adaptive batch processing.

---

## 1. Architecture for Proteins Without Known 3D Structures

### 1.1 The mDeepFRI Approach (Already Implemented)

Metagenomic-DeepFRI already solves the structure-dependency problem through a four-stage pipeline:

1. **MMseqs2 search** against FoldComp-compressed structure databases (AlphaFold DB, ESMFold Atlas, PDB)
2. **PyOpal Smith-Waterman refinement** of top hits
3. **Contact map transfer** from homologous structures to query proteins
4. **Fallback to CNN** (sequence-only) when no structural homolog is found

For the 200K UHGP target, this means the GCN is used when a structural homolog exists and the CNN handles orphan sequences.

### 1.2 What We Add

| Component | Description | Risk Level |
|-----------|-------------|------------|
| **ESM-2 embedding cache** | Pre-compute ESM-2 embeddings for all 200K sequences; use as auxiliary features for CNN fallback | Medium |
| **Tiered database search** | Search AlphaFold DB → ESMFold Atlas → PDB in quality-priority order | Low (already in mDeepFRI) |
| **Coverage tracking** | Report what fraction of proteins used GCN vs CNN, with per-protein confidence metadata | Low |

### 1.3 Devil's Advocate: Weaknesses in This Approach

**Weakness 1: Contact map transfer quality is unvalidated at scale.** The mDeepFRI paper reports ~70% concordance with eggNOG. But concordance is not accuracy — eggNOG itself has error rates, and 70% agreement could mean both tools share the same biases. The mDeepFRI mSystems paper notes that DeepFRI annotations are "less specific" than eggNOG on well-characterized organisms. This suggests that structural homology transfer may produce shallow, generic annotations for novel gut microbiome proteins.

**Weakness 2: The CNN fallback is significantly weaker.** The original DeepFRI paper shows GCN outperforms CNN by 5-15% Fmax across ontologies. For truly novel metagenomic proteins (which are the most interesting ones), the CNN fallback may produce near-random predictions. We must track and report the GCN/CNN split honestly.

**Weakness 3: ESM-2 embeddings are not a silver bullet.** While ESM-2 encodes structural information implicitly, using its embeddings as GCN node features (instead of the original LSTM features) changes the model's learned function space. This requires retraining or fine-tuning, which is a significant undertaking and may not converge to better performance.

**Mitigation**: For the 200K UHGP target, we estimate >80% of proteins will have AlphaFold DB homologs (gut microbes are reasonably well-covered). The CNN fallback affects a minority. We track coverage stats and flag low-confidence predictions explicitly.

---

## 2. Strategies for Leveraging Structures of Novel Microbial Targets

### 2.1 Structure Database Strategy

| Database | Coverage | Size (FoldComp) | Quality |
|----------|----------|-----------------|---------|
| AlphaFold DB v4 (Swiss-Prot) | High for characterized proteins | ~2.9 GB | High |
| AlphaFold DB v4 (TrEMBL) | Broad coverage | ~1.1 TB | Variable |
| ESMFold Atlas (high-quality subset) | Broad for novel sequences | ~114 GB | Medium |
| PDB experimental | Gold standard, limited coverage | ~10 GB | Highest |

**Recommended configuration for UHGP**: AlphaFold Swiss-Prot + TrEMBL subset filtered to gut-associated taxa + ESMFold high-quality. Total storage: ~200-400 GB depending on taxonomic filtering.

### 2.2 On-Demand Structure Prediction

For proteins with no database hit, consider lightweight on-demand prediction:

- **ESMFold** (single-sequence, no MSA): ~1-5 seconds per protein on GPU. For 20K orphan proteins, this is ~6-28 GPU-hours. Feasible.
- **AlphaFold2**: ~minutes per protein with MSA. Prohibitive for >1K proteins. Not recommended.

### 2.3 Devil's Advocate

**Weakness: We don't know that AlphaFold-predicted structures produce good DeepFRI predictions.** DeepFRI was trained on experimental PDB structures. AlphaFold structures have systematic differences (no ligands, no conformational dynamics, artificially high pLDDT in disordered regions). The mDeepFRI v1.1 models were "AlphaFold-tuned" but the magnitude of improvement is unclear.

**Weakness: ESMFold quality drops significantly for proteins unlike the training set.** Novel gut microbiome proteins — especially from poorly characterized phyla like Candidatus — may get poor ESMFold structures, producing worse predictions than the CNN fallback.

**Mitigation**: Use pLDDT confidence from structure predictions to filter: only use structural input when pLDDT > 70. Below that threshold, fall back to CNN. Report structure source and confidence in output.

---

## 3. Inference Optimization for 200K+ Proteins

### 3.1 Baseline Performance (mDeepFRI with ONNX)

mDeepFRI already provides 2-12× speedup over TensorFlow through ONNX Runtime conversion. Key optimizations already present:
- ONNX graph optimizations (node fusion, etc.)
- CUDA execution provider when GPU available
- Multi-threaded alignment

### 3.2 Additional Optimizations

#### Batch Processing Pipeline

```
FASTA input → Chunk (N=1000) → MMseqs2 search → Group by model type
                                                    ├── GCN batch (has structure)
                                                    └── CNN batch (no structure)
                                                         → ONNX batch inference
                                                              → Merge results
```

| Optimization | Expected Speedup | Implementation Effort |
|-------------|------------------|----------------------|
| Batch ONNX inference (pad + batch GCN inputs) | 2-4× over sequential | Medium — GCN inputs have variable graph size, requiring padding strategy |
| Parallel ontology prediction (MF/BP/CC/EC simultaneously) | 2-3× | Low — embarrassingly parallel |
| Pre-sorted length bucketing (reduce padding waste) | 1.2-1.5× | Low |
| ONNX quantization (INT8 for CPU) | 1.5-2× on CPU | Low — ONNX provides tools |
| Memory-mapped FoldComp access | Reduces I/O bottleneck | Low |

#### Resource-Adaptive Scheduling

```python
# Pseudocode for hardware-adaptive batch sizing
if gpu_available():
    batch_size = auto_tune(gpu_memory)  # typically 32-128 for GCN
    execution_provider = "CUDAExecutionProvider"
else:
    batch_size = min(cpu_cores * 2, 64)  # CPU-bound
    execution_provider = "CPUExecutionProvider"
    enable_int8_quantization()
```

### 3.3 Performance Targets

| Configuration | Hardware | 200K proteins | Per-protein |
|--------------|----------|---------------|-------------|
| Minimal (CPU) | Laptop, 8 cores, 16GB RAM | ~24-48 hours | ~0.4-0.9s |
| Standard (CPU) | Workstation, 32 cores, 64GB RAM | ~6-12 hours | ~0.1-0.2s |
| Full (GPU) | A100/V100 + 32 cores | ~1-3 hours | ~0.02-0.05s |

### 3.4 Devil's Advocate

**Weakness: GCN batching is non-trivial.** Unlike CNNs, GCNs operate on graphs of variable size. Naive padding to max graph size wastes massive compute (a 100-residue protein padded to 2000 residues = 20× waste). Sparse batch representations require custom ONNX operators or graph batching libraries (e.g., PyTorch Geometric's Batch). This is the highest-risk optimization item.

**Weakness: The bottleneck may not be inference.** For 200K proteins, MMseqs2 search + PyOpal alignment may dominate wall-clock time, not ONNX inference. Optimizing inference while ignoring the search bottleneck is a classic mistake. We need profiling data before committing to optimization priorities.

**Weakness: Memory for 200K contact maps.** A 1000-residue protein produces a 1000×1000 contact map (~4MB float32). Loading 200K of these simultaneously is impossible (800TB). The pipeline must stream or chunk, which mDeepFRI already does — but memory pressure during batch inference needs careful management.

**Mitigation**: Profile the full pipeline on a 10K-protein subset before optimizing. Measure: (a) MMseqs2 search time, (b) PyOpal alignment time, (c) contact map construction time, (d) ONNX inference time. Optimize the actual bottleneck. For GCN batching, use length-bucketed mini-batches with 20% max padding overhead.

---

## 4. CLI and Packaging Design

### 4.1 Design Philosophy

Target user: microbiome researcher who currently runs `eggnog-mapper` or `humann`. They expect:
- `pip install` that works
- A single command that takes FASTA in and produces TSV out
- No manual model downloads (or automatic download on first run)
- Progress bars and ETA
- Error messages in biology language, not stack traces

### 4.2 CLI Design

```bash
# Install
pip install deepfri-meta

# Basic usage (biologist-friendly)
deepfri annotate -i proteins.fasta -o results/

# Advanced usage (bioinformatician)
deepfri annotate \
  -i proteins.fasta \
  -o results/ \
  --ontology mf,bp \
  --structure-db alphafold,esmfold \
  --threads 16 \
  --batch-size 64 \
  --device cuda \
  --confidence-threshold 0.5 \
  --output-format tsv,gff

# Model management
deepfri download-models --version v1.1
deepfri download-db --source alphafold --taxon gut-microbes

# Pipeline integration
deepfri annotate -i proteins.fasta -o results/ --output-format gff
# → produces results/annotations.gff3 compatible with Prokka/Bakta output
```

### 4.3 Output Format

Primary output: `results.tsv` with columns:
```
protein_id  ontology  go_term  go_name  score  model_type  structure_source  seq_identity  interpretation
```

The `interpretation` column contains a brief human-readable explanation:
```
"Predicted oxidoreductase activity (score=0.82, GCN model). Key residues: C45, H78, E102 (saliency > 0.5). Structure from AlphaFold (92% identity to UniProt:P12345)."
```

### 4.4 Packaging

```
deepfri-meta/
├── pyproject.toml          # PEP 517/518 build
├── src/
│   └── deepfri_meta/
│       ├── cli.py          # Click-based CLI
│       ├── pipeline.py     # Main orchestrator
│       ├── search.py       # MMseqs2 + PyOpal wrapper
│       ├── inference.py    # ONNX model loading + batch predict
│       ├── interpret.py    # Saliency + explanation generation
│       ├── io.py           # FASTA/TSV/GFF I/O
│       └── config.py       # Hardware detection + defaults
├── models/                 # Auto-downloaded on first run
└── tests/
```

Dependencies: `onnxruntime` (or `onnxruntime-gpu`), `mmseqs2` (conda or binary), `pyopal`, `foldcomp`, `biopython`, `click`, `tqdm`.

### 4.5 Devil's Advocate

**Weakness: MMseqs2 is not pip-installable.** It requires conda or binary download. This breaks the `pip install && run` promise. Options: (a) bundle a pre-compiled binary (fragile across OS/arch), (b) require conda (alienates some users), (c) use a Python-native alternative like DIAMOND (slower but pip-installable). This is a real UX friction point.

**Weakness: Model + database download is huge.** AlphaFold TrEMBL in FoldComp is ~1.1TB. Even a gut-microbe subset is tens of GB. The "first run" experience could be a multi-hour download. eggNOG-mapper has the same problem (~40GB database) but it's well-established. A new tool with a 100GB+ download faces adoption friction.

**Weakness: ONNX Runtime GPU requires matching CUDA versions.** This is the #1 source of user frustration with GPU-accelerated Python packages. `pip install onnxruntime-gpu` only works if the system CUDA matches. Docker/Singularity containers mitigate this but add complexity.

**Mitigation**:
- Provide a `deepfri download-db --preset uhgp-minimal` that downloads only AlphaFold Swiss-Prot (~3GB) for quick testing
- Ship Docker and Singularity images with all dependencies pre-configured
- For MMseqs2, auto-detect if installed and provide clear install instructions if missing
- Use `onnxruntime` (CPU) as default; `onnxruntime-gpu` as optional extra: `pip install deepfri-meta[gpu]`

---

## 5. Interpretability

### 5.1 Current State of DeepFRI Interpretability

DeepFRI uses GradCAM to produce per-residue saliency maps highlighting which amino acids contributed most to each GO term prediction. However, recent analysis (Godfrey et al., 2024, arXiv:2512.00642) reveals serious limitations:

- **GradCAM is the least sparse method** — it highlights broad regions rather than specific functional residues
- **Critical test failure**: mutating GradCAM-highlighted residues in lac repressor did not change predictions. The model required ~62% of residues to be mutated before misclassification
- **The model prioritizes conserved motifs over truly functional residues**

### 5.2 Multi-Method Interpretability Strategy

Rather than relying solely on GradCAM, implement an ensemble approach:

| Method | What it shows | Sparsity | Implementation |
|--------|--------------|----------|----------------|
| GradCAM | Broad functional regions | Low | Already in DeepFRI |
| Excitation Backpropagation | Binary residue importance | High | Requires implementation |
| PGExplainer | Per-residue relevance with precision | Medium | Requires graph-specific implementation |
| Consensus residues | High-confidence functional sites | Highest | Intersection of above three |

#### Biological Context Layer

For each predicted GO term, cross-reference saliency-highlighted residues against:
1. **InterPro/Pfam domain annotations** — does the highlighted region overlap a known functional domain?
2. **UniProt active/binding site annotations** — for characterized homologs, do highlighted residues correspond to known functional sites?
3. **Conservation scores** — are highlighted residues conserved across the protein family?

Output per prediction:
```json
{
  "go_term": "GO:0016491",
  "go_name": "oxidoreductase activity",
  "score": 0.82,
  "saliency_residues": [45, 78, 102, 156],
  "overlapping_domains": ["PF00106 (short-chain dehydrogenase)"],
  "known_functional_sites": ["C45 (active site in UniProt:P12345)"],
  "conservation": "4/4 residues >90th percentile conservation",
  "confidence_rationale": "HIGH - structural model (92% identity), saliency overlaps known domain, residues are highly conserved"
}
```

### 5.3 Confidence Calibration

Raw DeepFRI scores are not well-calibrated probabilities. Add a post-hoc calibration layer:

1. On a held-out set of proteins with experimentally verified GO annotations, fit isotonic regression or Platt scaling to map raw scores → calibrated probabilities
2. Define confidence tiers: HIGH (>0.7 calibrated), MEDIUM (0.4-0.7), LOW (<0.4)
3. Report both raw and calibrated scores

### 5.4 Devil's Advocate

**Weakness: Multi-method interpretability is computationally expensive at scale.** GradCAM requires one backward pass per GO term per protein. For 200K proteins × 4 ontologies × ~50 GO terms each = 40M backward passes. PGExplainer and Excitation Backpropagation add further cost. This could easily 10× the total compute time.

**Weakness: Cross-referencing against InterPro/Pfam requires running additional annotation tools**, which partially defeats the purpose (if you already have Pfam annotations, you have function predictions). However, the value is in the *combination* — the saliency map tells you *which* part of a known domain is most important for a *specific* function.

**Weakness: Confidence calibration requires a gold-standard validation set for gut microbiome proteins.** Existing benchmarks are biased toward well-studied organisms (E. coli, human). Calibration learned on these may not transfer to novel Candidatus species.

**Mitigation**:
- Make interpretability optional: `--interpret full|summary|none` (default: `summary` = GradCAM only + domain overlap; `full` = multi-method ensemble)
- For the `summary` mode, GradCAM is already computed during inference with minimal overhead
- Use SwissProt experimental annotations as calibration set, with explicit caveat about taxonomic bias
- Cache interpretability results so they can be computed post-hoc on a subset of interesting proteins

---

## 6. Integration with Existing Bioinformatics Workflows

### 6.1 Output Compatibility

| Format | Compatible With | Use Case |
|--------|----------------|----------|
| TSV (custom) | pandas, R, Excel | Primary human-readable output |
| GFF3 | Prokka, Bakta, IGV, JBrowse | Genome browser visualization |
| GAF (GO Annotation File) | GO enrichment tools (GOATOOLS, topGO) | Downstream GO analysis |
| JSON | Custom pipelines, web APIs | Programmatic access |

### 6.2 Workflow Engine Integration

**Nextflow module** (nf-core compatible):
```nextflow
process DEEPFRI_ANNOTATE {
    container 'quay.io/deepfri-meta:latest'
    input: path(fasta)
    output: path("*.gff3"), path("*.tsv")
    script: "deepfri annotate -i ${fasta} -o . --output-format gff,tsv"
}
```

**Snakemake wrapper**:
```python
rule deepfri:
    input: "proteins/{sample}.fasta"
    output: "annotations/{sample}.tsv"
    shell: "deepfri annotate -i {input} -o {output}"
```

### 6.3 Pipeline Positioning

DeepFRI fits after gene calling and before functional synthesis:

```
Reads → Assembly → Gene calling (Prodigal/Pyrodigal)
                         → Protein FASTA
                              ├── eggNOG-mapper (orthology-based)
                              ├── DeepFRI (structure-based DL)  ← HERE
                              ├── InterProScan (domain-based)
                              └── HMMer/Pfam (profile-based)
                                   → Merge annotations
                                        → Pathway analysis (KEGG, MetaCyc)
```

### 6.4 Annotation Merging

Provide a utility to merge DeepFRI predictions with eggNOG-mapper output:
```bash
deepfri merge \
  --deepfri results/deepfri.tsv \
  --eggnog results/eggnog.emapper.annotations \
  -o results/merged_annotations.tsv
```

This adds a `consensus` column: `BOTH` (both tools agree), `DEEPFRI_ONLY`, `EGGNOG_ONLY`, `CONFLICT`.

### 6.5 Devil's Advocate

**Weakness: GFF3 output for GO terms is semantically awkward.** GFF3 is designed for genomic features with coordinates. GO term predictions don't map cleanly to genomic coordinates — they annotate proteins, not loci. The mapping requires back-translating protein coordinates to genomic coordinates, which needs the original gene-calling output (GFF from Prodigal). This creates a dependency that complicates the standalone tool design.

**Weakness: "Merge annotations" sounds simple but is semantically complex.** eggNOG and DeepFRI predict different GO term granularities. eggNOG may predict "catalytic activity" (GO:0003824) while DeepFRI predicts the child term "oxidoreductase activity" (GO:0016491). These aren't conflicts — they're different specificity levels. Naive agreement/disagreement metrics are misleading. Proper merging requires GO hierarchy-aware comparison.

**Mitigation**:
- For GFF3, annotate protein sequences (not genomes) — this is valid GFF3 for protein sequence features
- For merging, implement GO-aware comparison using `goatools` library: check if terms are ancestor/descendant rather than simple string matching
- Mark the merge tool as "experimental" and document its assumptions

---

## 7. Modularity and Future Extension

### 7.1 Plugin Architecture

```python
# Core pipeline abstraction
class FeatureProvider(Protocol):
    def compute_features(self, protein: Protein) -> np.ndarray: ...

class StructureProvider(Protocol):
    def get_contact_map(self, protein: Protein) -> Optional[np.ndarray]: ...

# Built-in providers
class LSTMFeatureProvider(FeatureProvider): ...      # Original DeepFRI LSTM
class ESM2FeatureProvider(FeatureProvider): ...      # ESM-2 embeddings
class FoldCompStructureProvider(StructureProvider): ... # FoldComp database lookup
class ESMFoldStructureProvider(StructureProvider): ...  # On-demand ESMFold

# Future: PPI features
class PPIFeatureProvider(FeatureProvider):
    """Augment node features with protein-protein interaction context."""
    def compute_features(self, protein: Protein) -> np.ndarray:
        neighbors = self.ppi_graph.get_neighbors(protein.id)
        # Aggregate neighbor embeddings as additional features
        ...
```

### 7.2 Extension Points for PPI

The GCN architecture naturally supports PPI integration through:
1. **Multi-graph input**: Protein contact map (intra-protein) + PPI graph (inter-protein) as separate adjacency matrices
2. **Graph-of-graphs**: Each protein is a node in the PPI graph, with its GCN embedding as node features
3. **Attention-based aggregation**: Learn which PPI neighbors are relevant for function prediction

### 7.3 Devil's Advocate

**Weakness: Plugin architectures add complexity without users.** YAGNI (You Aren't Gonna Need It) applies strongly here. Building a plugin system for PPI integration that may never materialize wastes engineering effort and adds maintenance burden. The Protocol-based interfaces above are fine as internal abstractions but should not be exposed as public APIs until there's actual demand.

**Weakness: PPI data for gut microbiome proteins is extremely sparse.** STRING database has reasonable coverage for model organisms but gut microbiome PPI networks are largely unknown. Building infrastructure for a data source that doesn't exist is premature.

**Mitigation**: Implement clean internal interfaces (the Protocol pattern) but do not build a plugin registry, dynamic loading, or public plugin API. Keep the door open for PPI by ensuring the inference code can accept additional node features, but don't build the PPI pipeline until data exists.

---

## 8. Testing and Validation

### 8.1 Validation Strategy

| Level | What | How | Success Criteria |
|-------|------|-----|------------------|
| **Unit** | Individual components (FASTA parsing, contact map construction, ONNX inference) | pytest with fixtures | 100% pass, >80% code coverage |
| **Integration** | Full pipeline on small inputs | 100-protein test set with known GO annotations | Reproduces published DeepFRI Fmax within 1% |
| **Concordance** | Agreement with eggNOG-mapper | Run both on same 10K protein subset | ≥70% GO term overlap (matching mSystems result) |
| **Scale** | 200K protein run completes | UHGP-50 subset | Completes within performance targets (§3.3) |
| **Biological** | Predictions are biologically sensible | Expert review of 50 randomly sampled predictions from novel proteins | >80% rated "plausible" by domain expert |

### 8.2 Regression Test Suite

Maintain a "golden set" of 500 proteins with:
- Known experimental GO annotations (from Swiss-Prot)
- Expected DeepFRI predictions (from original tool)
- Expected saliency map outputs

Every release must reproduce these within tolerance (Fmax ± 0.01).

### 8.3 Continuous Integration

```yaml
# GitHub Actions
test-cpu:
  runs-on: ubuntu-latest
  steps:
    - run: pip install deepfri-meta
    - run: deepfri download-models --version v1.1
    - run: pytest tests/ -x --timeout=300
    - run: deepfri annotate -i tests/fixtures/100_proteins.fasta -o /tmp/results/
    - run: python tests/validate_output.py /tmp/results/ tests/expected/

test-gpu:
  runs-on: [self-hosted, gpu]
  # Same steps with --device cuda
```

### 8.4 Devil's Advocate

**Weakness: There is no ground truth for most UHGP proteins.** We can validate on Swiss-Prot proteins with experimental annotations, but these are the *easy* proteins — well-studied, with many homologs. The proteins we actually care about (novel, uncharacterized gut microbiome proteins) have no ground truth. Our validation tells us the tool works on proteins it doesn't need to work on.

**Weakness: "Expert review of 50 predictions" is not scalable or reproducible.** Different experts will rate differently, and 50 is statistically weak. But there's no alternative for truly novel proteins.

**Weakness: Concordance with eggNOG is circular.** If both tools are wrong in the same way (e.g., both over-predict "catalytic activity" because it's the most common GO term), concordance looks great but accuracy is poor.

**Mitigation**:
- Use CAFA (Critical Assessment of Functional Annotation) benchmark sets when available
- Track per-GO-term precision, not just aggregate Fmax — catch systematic over-prediction of common terms
- For the UHGP annotation, honestly report coverage and confidence tiers. Don't present all predictions as equally reliable
- Include negative controls: shuffle protein sequences and verify that predictions degrade (sanity check that the model uses sequence information, not just length/composition)

---

## 9. Resource Requirements and Performance Targets

### 9.1 Hardware Configurations

#### Minimal: Biologist's Laptop
- **Hardware**: MacBook Pro M1/M2, 16GB RAM, no discrete GPU
- **Storage**: 50GB free (models + Swiss-Prot database)
- **Performance**: ~200K proteins in 24-48 hours
- **Limitations**: CPU-only inference, single-threaded MMseqs2 limited by memory, no full interpretability (GradCAM only)
- **Database**: AlphaFold Swiss-Prot only (~3GB compressed)

#### Standard: Bioinformatician's Workstation
- **Hardware**: 32-core CPU, 64GB RAM, optional GPU (RTX 3080+)
- **Storage**: 500GB free (models + AlphaFold TrEMBL gut subset)
- **Performance**: ~200K proteins in 6-12 hours (CPU) or 2-4 hours (GPU)
- **Database**: AlphaFold Swiss-Prot + TrEMBL gut subset + ESMFold HQ

#### Full: HPC Node
- **Hardware**: 64+ cores, 256GB RAM, A100 GPU
- **Storage**: 2TB (full AlphaFold TrEMBL + ESMFold)
- **Performance**: ~200K proteins in 1-3 hours
- **Database**: All available structure databases

### 9.2 Bottleneck Analysis (Estimated for 200K UHGP Proteins)

| Stage | CPU (32-core) | GPU (A100) | Dominates? |
|-------|--------------|------------|------------|
| MMseqs2 search | 1-2 hours | 1-2 hours (CPU-bound) | Yes (CPU) |
| PyOpal alignment | 0.5-1 hour | 0.5-1 hour (CPU-bound) | Possible |
| Contact map construction | 0.5-1 hour | 0.5-1 hour | No |
| ONNX inference (all ontologies) | 3-8 hours | 0.5-1 hour | Yes (CPU) / No (GPU) |
| GradCAM saliency | 2-4 hours | 0.3-0.5 hours | Significant |
| **Total** | **7-16 hours** | **2.8-5.5 hours** | — |

### 9.3 Memory Budget

| Component | Memory |
|-----------|--------|
| ONNX models (4 ontologies) | ~200MB |
| MMseqs2 index (gut subset) | ~4-8GB |
| Batch of 64 contact maps (avg 500 residues) | ~64 × 500² × 4B = ~6.4GB |
| ESM-2 embedding cache (200K × 1280-dim) | ~1GB |
| Working overhead | ~2GB |
| **Total peak** | **~14-18GB** |

For the laptop configuration, reduce batch size to 8-16 to fit in 16GB RAM.

### 9.4 Devil's Advocate

**Weakness: The 24-48 hour estimate for laptop is probably optimistic.** MMseqs2 on a laptop with a small database may be fast, but ONNX inference on ARM (Apple Silicon) has known performance gaps compared to x86. ONNX Runtime's ARM optimizations have improved but are not at parity. Actual laptop performance could be 2-3× slower than estimated.

**Weakness: The 200K target is modest compared to UHGP's full scale.** UHGP-50 has 4.7M protein clusters. UHGP-90 has 13.9M. If the tool proves useful, users will want to run it on larger subsets. The current design may hit memory or I/O walls at 1M+ proteins that aren't apparent at 200K.

**Weakness: Disk I/O for FoldComp databases is a hidden bottleneck.** On spinning disks (still common in HPC), random access to compressed structure databases could be very slow. SSD is implicitly assumed but not stated.

**Mitigation**:
- Benchmark on actual Apple Silicon hardware early
- Design chunked processing that works at any scale (process in 10K-protein chunks, merge results)
- Document SSD requirement explicitly
- Provide a `deepfri benchmark` command that profiles the system and recommends settings

---

## 10. Implementation Roadmap

### Phase 1: Foundation (Weeks 1-4)
- Fork mDeepFRI, restructure as `deepfri-meta` package
- Implement Click-based CLI with `annotate` and `download-models` commands
- Add TSV/GFF3/GAF output formatters
- Set up CI/CD with CPU and GPU test lanes
- Create 500-protein golden test set

### Phase 2: Scale (Weeks 5-8)
- Implement length-bucketed batch inference
- Add hardware auto-detection and adaptive batch sizing
- Profile on 10K UHGP subset; identify actual bottlenecks
- Optimize the real bottleneck (likely MMseqs2 search or ONNX inference)
- INT8 quantization for CPU path

### Phase 3: Interpretability (Weeks 9-12)
- Implement domain overlap reporting (InterPro cross-reference)
- Add confidence calibration on Swiss-Prot validation set
- Implement `--interpret summary` mode (GradCAM + domain context)
- Create human-readable interpretation strings

### Phase 4: Integration (Weeks 13-16)
- Nextflow and Snakemake modules
- eggNOG-mapper merge utility with GO-hierarchy-aware comparison
- Docker and Singularity containers
- Documentation and tutorials
- Run full 200K UHGP annotation and publish results

### Phase 5: Validation and Release (Weeks 17-20)
- Expert review of novel protein predictions
- Benchmarking against CAFA standards
- Negative control validation (shuffled sequences)
- Performance benchmarking across hardware configurations
- Public release on PyPI and Bioconda

---

## 11. Summary of Risks and Mitigations

| Risk | Severity | Likelihood | Mitigation |
|------|----------|------------|------------|
| GCN batching too complex to implement efficiently | High | Medium | Fall back to sequential GCN inference; focus on parallelizing across ontologies instead |
| Contact map transfer degrades predictions for novel proteins | High | Medium | Track and report GCN/CNN split; validate on novel protein subsets |
| MMseqs2 pip-install friction blocks adoption | Medium | High | Docker/Singularity containers; auto-detect + install instructions |
| GradCAM interpretability is misleading | High | High (per literature) | Multi-method ensemble; domain cross-reference; honest confidence tiers |
| Laptop performance unacceptably slow | Medium | Medium | Provide cloud/HPC deployment option; optimize CPU path aggressively |
| AlphaFold structures produce worse predictions than expected | Medium | Low-Medium | pLDDT filtering; use v1.1 AlphaFold-tuned models |
| Calibration doesn't transfer to novel taxa | Medium | High | Report calibration limitations; per-taxon confidence when possible |
| Storage requirements block adoption | Medium | Medium | Tiered database presets (minimal 3GB → full 1TB) |

---

## 12. What This Plan Does NOT Solve

To maintain intellectual honesty, these limitations should be documented openly:

1. **DeepFRI's fundamental accuracy ceiling.** The model's Fmax on the hardest ontology (BP) is ~0.40. No amount of engineering will fix a model accuracy problem. If higher accuracy is needed, a different model (e.g., ProtTrans + GCN, or ESM-2 fine-tuned for GO prediction) should be evaluated.

2. **The "dark proteome."** For proteins with no sequence or structural homologs — truly novel proteins — both GCN (via contact map transfer) and CNN (via sequence features) will struggle. These proteins need experimental characterization, not better software.

3. **GO term specificity vs. coverage tradeoff.** DeepFRI predicts more GO terms than eggNOG but at lower specificity. Some users need precise, specific annotations; others need broad coverage. This is a fundamental modeling choice, not an engineering problem.

4. **Reproducibility across ONNX versions.** ONNX quantization and graph optimization can produce slightly different numerical results across versions. This must be documented and the golden test set must include tolerance thresholds.
