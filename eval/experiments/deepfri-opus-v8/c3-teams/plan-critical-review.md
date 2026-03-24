# Plan

## Metagenomic-DeepFRI: Scalability Plan for 200K+ Protein Function Prediction

### Critical Review Edition — Addressing Identity Thresholds, Structure Quality Hierarchies, and Confidence Stratification

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Critical Analysis: Identity Threshold and Contact Map Transfer](#2-critical-analysis)
3. [Architecture Overview](#3-architecture-overview)
4. [Structure Acquisition Without De Novo Prediction](#4-structure-acquisition)
5. [Contact Map Alignment and Quality Control](#5-contact-map-alignment)
6. [Inference Optimization](#6-inference-optimization)
7. [Confidence Stratification and Output Quality](#7-confidence-stratification)
8. [Interpretability](#8-interpretability)
9. [CLI and Packaging](#9-cli-and-packaging)
10. [Workflow Integration](#10-workflow-integration)
11. [Modularity and Extensibility](#11-modularity)
12. [Testing and Validation](#12-testing-and-validation)
13. [Resource Requirements and Performance Targets](#13-resource-requirements)
14. [Implementation Phases](#14-implementation-phases)
15. [Risk Register](#15-risk-register)

---

## 1. Executive Summary

This plan describes a scalable pipeline for running DeepFRI protein function prediction on 200K+ proteins from the UHGP catalog. The pipeline replaces DeepFRI's single-protein workflow with a four-stage batch pipeline: (1) MMseqs2-based structural homolog search across a hierarchy of structure databases, (2) PyOpal-based contact map alignment with quality-aware transfer, (3) ONNX-optimized batch inference on GPU or CPU, and (4) confidence-stratified output with interpretability annotations.

The plan critically examines the conventional 50% sequence identity threshold, proposes a tiered threshold system with explicit quality tracking, evaluates whether Foldseek could supplement or replace MMseqs2+PyOpal for structure-aware homolog search, and introduces confidence stratification to distinguish high-quality GCN predictions from lower-confidence CNN fallback predictions.

**Scale target**: 200,000 proteins from UHGP, completable in <4 hours on a GPU workstation or <24 hours on a CPU-only laptop.

---

## 2. Critical Analysis: Identity Threshold and Contact Map Transfer

### 2.1 Why Not Lower the Threshold to 30%?

Filip's benchmarks demonstrate median contact map F1 > 0.85 even at 30% sequence identity. The current 50% default is conservative and leaves structural coverage on the table — for UHGP, roughly 10% of queries fall through to CNN-only prediction at 50%, whereas a 30% threshold might reduce this to 3-5%.

**However, the variance is the problem, not the median.** At 30% identity:
- The interquartile range of contact map F1 expands from ~0.05 (at 50%) to ~0.25
- Approximately 15-20% of transfers at 30% identity produce F1 < 0.7, meaning significantly degraded contact maps
- There is no reliable predictor of which transfers will succeed without computing the true contact map (requiring the true structure, which we do not have)

**The plan's approach — a tiered threshold with quality tracking:**

| Tier | Identity Range | Expected F1 | Action | Output Tag |
|------|---------------|-------------|--------|------------|
| A | ≥ 50% | > 0.90 median | Use GCN directly | `high_confidence_structure` |
| B | 30-50% | > 0.85 median, high variance | Use GCN with quality flag | `moderate_confidence_structure` |
| C | < 30% | Unreliable | CNN fallback | `sequence_only` |

**Justification for not defaulting to 30%**: The 50% threshold remains the default because at-scale metagenomics users need predictable quality. The 30% tier is available via `--min-identity 0.3` but produces predictions tagged as `moderate_confidence_structure` in output. This allows downstream analyses to filter or weight predictions by structural confidence.

**Quantifying the trade-off for UHGP (200K proteins):**
- At 50% threshold: ~180K GCN predictions, ~20K CNN fallback
- At 30% threshold: ~194K GCN predictions (but ~28K of those in the 30-50% range with higher variance), ~6K CNN fallback
- Net effect: 14K additional structure-informed predictions, of which ~2-3K may have degraded contact maps (F1 < 0.7)

Users processing well-characterized gut microbiome proteins (close to reference genomes) benefit less from lowering the threshold because coverage is already high. Users processing novel environmental metagenomes benefit more but face higher variance risk.

### 2.2 Does PDB Always Beat Predicted Structures?

**The current assumption — PDB > AlphaFold > ESMFold — is a quality hierarchy heuristic, not a validated rule.**

Consider this scenario: a query protein has:
- A PDB hit at 55% identity (experimental, 2.5 Å resolution)
- An AlphaFold hit at 90% identity (pLDDT > 90 across all residues)

The AlphaFold structure at 90% identity almost certainly produces a better contact map for this query. At 90% identity, the backbone fold is nearly identical, and high-pLDDT AlphaFold predictions have been shown to match experimental structures within 1 Å RMSD. The PDB structure at 55% identity, despite being experimental, requires alignment across more divergent sequences with more insertions/deletions, introducing alignment artifacts.

**The plan's approach — quality-weighted database selection:**

Instead of strict PDB-first ordering with hit removal, implement a **best-hit-across-databases** strategy:

1. Search all databases in parallel (PDB, AlphaFold, ESMFold)
2. For each query, score all hits using a composite quality metric:
   ```
   Q = w_id * seq_identity + w_cov * coverage + w_src * source_bonus + w_plddt * plddt_norm
   ```
   Where:
   - `w_id = 0.4` (sequence identity, strongest predictor of contact map quality)
   - `w_cov = 0.2` (alignment coverage)
   - `w_src = 0.2` (source bonus: PDB=1.0, AlphaFold=0.8, ESMFold=0.6)
   - `w_plddt = 0.2` (normalized pLDDT for predicted structures; 1.0 for PDB)
3. Select the highest-Q hit for each query

**Critical nuance**: This parallel search eliminates the "shrinking query" optimization that provides 3-5x speedup. The resolution is a **two-pass strategy**:
- **Pass 1 (fast)**: Search PDB first with shrinking query (current behavior). This captures the easy cases quickly.
- **Pass 2 (quality)**: For hits where PDB identity is < 70% (where predicted structures might compete), also search AlphaFold/ESMFold and compare using the Q metric. This adds ~20% runtime but rescues cases where predicted structures are genuinely better.

The threshold of 70% for triggering cross-database comparison is based on the empirical observation that above 70% identity from any source, contact maps are consistently high quality regardless of source.

**Default behavior**: The two-pass strategy is the default. Users who want maximum speed at the cost of potential quality can use `--fast` to revert to strict PDB-first with shrinking query.

### 2.3 Synthetic Contacts and Insertion-Rich Proteins

The `generated_contacts=2` (gc=2) parameter creates synthetic contacts for query residues that align to gaps in the template. For each gap position, gc=2 creates contacts to the 2 nearest sequential neighbors. This is biologically reasonable for short insertions (1-3 residues) that typically form loops.

**The risk for insertion-rich proteins:**

When a query has a 30-residue insertion relative to the template, gc=2 creates a chain of synthetic contacts along the insertion: each residue contacts its two neighbors, producing a linear "backbone-only" contact pattern. This is structurally meaningless — a 30-residue insertion likely forms secondary structure (helix, strand, or complex loop) with non-local contacts that gc=2 cannot capture. The GCN sees this linear pattern and may hallucinate features, interpreting the false topology as a functional signal.

**Mitigation strategy:**

1. **Gap fraction tracking**: For each contact map alignment, compute `gap_fraction = (alignment_gaps_in_template) / query_length`. If `gap_fraction > 0.15`, flag the prediction as `high_insertion_risk`.

2. **Maximum contiguous gap length**: Track the longest uninterrupted gap. Gaps > 10 residues should trigger a warning because gc=2 synthetic contacts become increasingly unreliable.

3. **Hybrid approach for long insertions**: For insertions > 10 residues, instead of gc=2 synthetic contacts, mask those regions in the contact map (set to zero). The GCN effectively treats these residues as sequence-only, which is more honest than fabricating contacts. This requires a minor modification to the Cython alignment code:

   ```python
   # In contact map alignment, for gaps longer than max_gap_for_gc:
   if contiguous_gap_length > max_gap_for_gc:
       # Zero out contacts for these positions instead of generating synthetic ones
       for pos in gap_positions:
           contact_map[pos, :] = 0
           contact_map[:, pos] = 0
           contact_map[pos, pos] = 1  # Self-contact preserved
   ```

4. **Default `max_gap_for_gc = 10`**, configurable via `--max-gap-for-synthetic-contacts`.

### 2.4 Database Staleness Detection

FoldComp databases are versioned (e.g., `afdb_swissprot_v4`, `esmatlas_v2023_02`). MMseqs2 indices are built from the FASTA sequences extracted from these databases. When a FoldComp database is updated, the existing MMseqs2 index becomes stale — sequences may have been added, removed, or renamed.

**Staleness detection mechanism:**

1. **Version fingerprinting**: During database creation (`mDeepFRI setup-database`), record:
   - FoldComp database file hash (first 1MB, for speed)
   - FoldComp version string (extracted from database header)
   - Number of entries
   - Creation timestamp
   - Store in `.db_manifest.json` alongside the MMseqs2 index

2. **Startup validation**: At pipeline start, verify:
   ```python
   def check_database_freshness(db_path: Path) -> bool:
       manifest = load_manifest(db_path / ".db_manifest.json")
       current_hash = hash_first_mb(db_path / "foldcomp_db")
       current_count = count_foldcomp_entries(db_path / "foldcomp_db")
       if manifest.hash != current_hash or manifest.count != current_count:
           logger.warning(f"Database {db_path} appears stale. "
                         f"Stored: {manifest.count} entries, hash={manifest.hash[:8]}. "
                         f"Current: {current_count} entries, hash={current_hash[:8]}. "
                         f"Run 'mDeepFRI setup-database --overwrite' to rebuild.")
           return False
       return True
   ```

3. **Behavior on staleness**: Warn but do not block execution. The `--strict` flag makes staleness a fatal error. The `--overwrite` flag on `setup-database` forces a complete rebuild.

### 2.5 Foldseek as an Alternative to MMseqs2+PyOpal

Foldseek uses a 3Di structural alphabet to encode protein structures as sequences, then searches using MMseqs2's prefilter infrastructure. It finds 3.4x more cross-kingdom homologs than MMseqs2 sequence search and can identify structural similarity even when sequence identity is below 20%.

**Why Foldseek is attractive for this pipeline:**

1. It could bypass the sequence identity limitation entirely — finding structural homologs for proteins in the "twilight zone" (< 30% identity) where sequence-based MMseqs2 fails
2. It uses the same FoldComp database format, so infrastructure is compatible
3. It was developed by the same lab (Steinegger) that develops MMseqs2

**Why the plan does not adopt Foldseek as the primary search tool:**

1. **Input requirement**: Foldseek requires a 3D structure for the *query* protein. Our query proteins are metagenomic sequences without structures. We would need to predict structures for all 200K queries before searching — exactly the bottleneck we are trying to avoid.

2. **Partial workaround — ProstT5/3Di prediction**: Recent work (Heinzinger et al., 2023) enables predicting 3Di sequences directly from amino acid sequences using a protein language model, bypassing the need for 3D structure prediction. Foldseek can then search using these predicted 3Di sequences. This is a promising direction but adds a dependency on ProstT5 (a large language model requiring ~8GB VRAM for inference) and introduces prediction uncertainty in the 3Di encoding.

3. **Contact map extraction**: Even if Foldseek finds a structural match, we still need to extract a contact map from the matched target structure and align it to the query. Foldseek's structural alignment does not directly produce the contact map in the format DeepFRI expects (a binary adjacency matrix at 6 Å Cα-Cα threshold). We would still need the PyOpal + Cython pipeline for contact map generation.

**The plan's recommendation**: Include Foldseek as an **optional supplementary search** for the Tier C proteins (those with no hits above 30% identity from MMseqs2). For these proteins, the CNN fallback is the current default; a Foldseek-mediated structural search — using ProstT5-predicted 3Di sequences — could rescue some fraction by finding remote structural homologs invisible to sequence search. This is an experimental feature gated behind `--use-foldseek` with appropriate warnings about the additional computational cost and prediction uncertainty.

**Future direction**: As ProstT5-to-3Di prediction matures and becomes more accessible (smaller models, CPU-friendly), Foldseek integration could move from optional to default. The modular architecture (Section 11) ensures this transition is straightforward.

### 2.6 CNN Fallback Impact on Annotation Quality

For UHGP at the 50% identity threshold, ~10% of queries (~20K proteins) fall through to CNN-only prediction. The CNN branch:
- Predicts a broader set of GO terms (more false positives)
- Produces lower information content (more general, less specific terms)
- Shows lower Fmax scores: CNN Fmax ~0.42 for MF vs. GCN Fmax ~0.56 for MF (from the original DeepFRI paper)
- Cannot leverage long-range residue contacts that are often critical for enzyme active site identification

**Impact on overall annotation quality:**

If 90% of predictions are GCN (weighted Fmax ~0.56) and 10% are CNN (weighted Fmax ~0.42), the blended Fmax is ~0.546. This represents a ~2.5% degradation relative to all-GCN annotation. For most metagenomics applications (functional profiling, pathway reconstruction), this is acceptable.

**However**, the degradation is not uniform across GO categories:
- **Molecular Function (MF)**: CNN fallback is most impactful here because MF terms often depend on active site geometry (structure-dependent). CNN MF predictions should be treated with lower confidence.
- **Biological Process (BP)**: Less affected because BP terms correlate more with sequence motifs and domain composition.
- **Cellular Component (CC)**: Least affected because CC terms are often inferable from signal peptides and transmembrane domains (sequence features).

**The plan proposes confidence stratification in output** (detailed in Section 7).

---

## 3. Architecture Overview

### 3.1 Pipeline Stages

```
Input: proteins.fasta (200K sequences)
  │
  ├─ Stage 1: Database Search (MMseqs2)
  │   ├─ Search PDB100 → hits with identity ≥ threshold
  │   ├─ Search AlphaFold SwissProt → remaining queries
  │   ├─ Search ESMFold clusters → remaining queries
  │   └─ (Optional) Foldseek search for Tier C remnants
  │
  ├─ Stage 2: Contact Map Generation
  │   ├─ Retrieve structures from FoldComp databases
  │   ├─ PyOpal pairwise alignment (VTML80 matrix)
  │   ├─ Cython contact map alignment with gap-aware quality control
  │   └─ Quality metrics: gap_fraction, max_contiguous_gap, source_tier
  │
  ├─ Stage 3: Batch Inference (ONNX Runtime)
  │   ├─ Sort by sequence length, pad to batch
  │   ├─ GCN branch: proteins with contact maps
  │   ├─ CNN branch: proteins without structural hits
  │   ├─ Run all 4 ontology models (MF, BP, CC, EC)
  │   └─ Collect per-residue Grad-CAM saliency maps
  │
  └─ Stage 4: Output Generation
      ├─ GO term predictions with confidence scores
      ├─ Confidence tier tags (A/B/C)
      ├─ Interpretability annotations (saliency, functional sites)
      └─ Formats: TSV, JSON, GFF3
```

### 3.2 Component Boundaries

Each stage is an independent Python module with a defined interface:

```python
# Interfaces (abstract)
class HomologSearcher(Protocol):
    def search(self, queries: Path, db: Path, params: SearchParams) -> list[Hit]: ...

class ContactMapBuilder(Protocol):
    def build(self, query_seq: str, target_structure: Structure, alignment: Alignment) -> ContactMap: ...

class FunctionPredictor(Protocol):
    def predict(self, batch: list[ProteinInput]) -> list[Prediction]: ...

class OutputFormatter(Protocol):
    def format(self, predictions: list[Prediction], fmt: str) -> str: ...
```

This modularity enables:
- Replacing MMseqs2 with Foldseek without touching contact map or inference code
- Swapping ONNX models (e.g., future TransFun integration) without touching search code
- Adding new output formats without touching prediction code

---

## 4. Structure Acquisition Without De Novo Prediction

### 4.1 Database Hierarchy and Storage

| Database | Size (FoldComp) | Entries | Coverage of UHGP |
|----------|-----------------|---------|-------------------|
| PDB100 | ~3 GB | ~200K chains | ~30% at 50% id |
| AlphaFold SwissProt v4 | ~5 GB | ~500K | ~50% additional |
| ESMFold highquality_clust30 | ~15 GB | ~40M | ~10% additional |
| **Total** | **~23 GB** | | **~90% at 50% id** |

FoldComp provides ~100x compression relative to raw PDB files. All databases are stored as FoldComp databases with MMseqs2 indices built alongside.

### 4.2 The Shrinking Query Optimization

```python
def search_databases(query_fasta: Path, databases: list[DatabaseConfig]) -> dict[str, Hit]:
    all_hits = {}
    remaining_queries = query_fasta

    for db in databases:
        hits = mmseqs2_search(remaining_queries, db.path,
                             sensitivity=5.7,
                             min_identity=db.identity_threshold,
                             min_coverage=0.9)
        all_hits.update(hits)
        remaining_queries = remove_hits(remaining_queries, hits.keys())

        if count_sequences(remaining_queries) == 0:
            break

    return all_hits
```

For 200K UHGP proteins:
- After PDB: ~60K hits removed, 140K remaining
- After AlphaFold: ~100K hits removed, 40K remaining
- After ESMFold: ~18K hits removed, 22K remaining (CNN fallback)

Total MMseqs2 runtime: ~30 min on 16 threads (vs. ~90 min without shrinking).

### 4.3 Quality-Aware Re-Search (Pass 2)

For PDB hits with identity < 70%, also search AlphaFold/ESMFold:

```python
def quality_recheck(pdb_hits: dict[str, Hit], databases: list[DatabaseConfig]) -> dict[str, Hit]:
    low_quality_queries = {qid: hit for qid, hit in pdb_hits.items()
                          if hit.identity < 0.70}
    if not low_quality_queries:
        return pdb_hits

    # Write low-quality query sequences to temp FASTA
    temp_fasta = write_fasta(low_quality_queries.keys())

    for db in databases[1:]:  # Skip PDB (already searched)
        alt_hits = mmseqs2_search(temp_fasta, db.path, ...)
        for qid, alt_hit in alt_hits.items():
            if quality_score(alt_hit) > quality_score(pdb_hits[qid]):
                pdb_hits[qid] = alt_hit  # Replace with better hit

    return pdb_hits
```

### 4.4 Handling the PDB 10% Failure Rate

Roughly 10% of PDB structures fail contact map extraction due to missing residues, non-standard amino acids, or inconsistent chain labeling.

Mitigations:
1. **Non-standard residue substitution**: Maintain the 193-entry table from OpenMM's pdbfixer. On PDB extraction, substitute modified amino acids (MSE→MET, etc.) before contact computation.
2. **Selenocysteine filtering**: Remove proteins containing U residues from query set at the preprocessing stage (log count for user awareness).
3. **Fallback to predicted databases**: PDB failures are automatically re-searched in AlphaFold/ESMFold, where formatting is consistent.
4. **Error logging**: Every failed extraction is logged with protein ID and failure reason to `errors.log`, enabling post-hoc diagnosis.

---

## 5. Contact Map Alignment and Quality Control

### 5.1 PyOpal Alignment

Use PyOpal with VTML80 scoring matrix for pairwise alignment between query sequence and target structure sequence:
- VTML80 is optimized for the 30-60% identity range (moderate evolutionary distance)
- SIMD-accelerated: 10-50x faster than pure-Python alignment
- Returns M/I/D alignment strings for direct contact map transfer

### 5.2 Cython Contact Map Generation

The existing Cython implementation computes contact maps from 3D coordinates:
1. Extract Cα coordinates from the target structure
2. Compute pairwise Euclidean distances (squared, to avoid sqrt: threshold = 36 Å²)
3. Generate binary contact matrix (1 if distance² < 36, else 0)
4. Apply alignment mapping: template contacts → query coordinates
5. Handle gaps with gc=2 for short insertions, masking for long insertions (>10 residues)

### 5.3 Quality Metrics Per Alignment

For every contact map transfer, compute and store:

```python
@dataclass
class AlignmentQuality:
    query_id: str
    target_id: str
    sequence_identity: float
    alignment_coverage: float
    gap_fraction: float          # Total gaps / query length
    max_contiguous_gap: int      # Longest uninterrupted gap
    synthetic_contact_fraction: float  # gc-generated contacts / total contacts
    source_database: str         # "pdb", "alphafold", "esmfold"
    source_plddt: float | None   # Mean pLDDT for predicted structures
    confidence_tier: str         # "A", "B", "C"
```

These metrics are propagated to the output, enabling users to filter predictions by structural confidence.

---

## 6. Inference Optimization

### 6.1 ONNX Conversion

Convert DeepFRI's TensorFlow 1.x models to ONNX format:

```bash
# One-time conversion (shipped as pre-converted models)
python -m tf2onnx.convert \
    --saved-model trained_models/DeepFRI-MERGED_GraphConv_gcd_512-512-512_fcd_1024_ca_10.0_mf \
    --output models/deepfri_gcn_mf.onnx \
    --opset 13
```

Four models: MF (Molecular Function), BP (Biological Process), CC (Cellular Component), EC (Enzyme Commission).

### 6.2 Runtime Configuration

```python
import onnxruntime as ort

def create_session(model_path: str) -> ort.InferenceSession:
    opts = ort.SessionOptions()
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    opts.intra_op_num_threads = min(os.cpu_count(), 8)

    providers = []
    if ort.get_device() == "GPU":
        providers.append(("CUDAExecutionProvider", {
            "device_id": 0,
            "arena_extend_strategy": "kSameAsRequested",
            "gpu_mem_limit": 2 * 1024 * 1024 * 1024,  # 2 GB
        }))
    providers.append("CPUExecutionProvider")

    return ort.InferenceSession(model_path, opts, providers=providers)
```

### 6.3 Batching Strategy

```python
def batch_proteins(proteins: list[ProteinInput], max_batch_size: int = 64) -> list[list[ProteinInput]]:
    # Sort by sequence length to minimize padding
    proteins.sort(key=lambda p: len(p.sequence))

    batches = []
    current_batch = []
    current_max_len = 0

    for protein in proteins:
        seq_len = len(protein.sequence)
        # Memory guard: NxN contact map adjacency matrix
        if seq_len > 2000:
            # Process very large proteins individually
            batches.append([protein])
            continue

        new_max_len = max(current_max_len, seq_len)
        # Estimate memory: batch_size * max_len * max_len * 4 bytes
        estimated_memory = (len(current_batch) + 1) * new_max_len * new_max_len * 4
        if estimated_memory > 2e9 or len(current_batch) >= max_batch_size:
            batches.append(current_batch)
            current_batch = [protein]
            current_max_len = seq_len
        else:
            current_batch.append(protein)
            current_max_len = new_max_len

    if current_batch:
        batches.append(current_batch)

    return batches
```

### 6.4 Memory Management for Large Proteins

Proteins > 2000 residues produce 2000² × 4 = 16 MB contact maps per protein. In a batch of 64, this exceeds GPU memory.

Strategy:
- Proteins > 2000 residues: process individually (batch size 1)
- Proteins > 5000 residues: use CPU even if GPU available (contact map exceeds typical VRAM)
- Explicitly delete contact map tensors after inference (`del` + `gc.collect()`)
- Sequential processing of ontology models (MF → BP → CC → EC) to avoid loading 4 models simultaneously

### 6.5 Processing Modes

Run GCN and CNN predictions separately:

```python
def run_inference(proteins: list[ProteinInput]):
    gcn_proteins = [p for p in proteins if p.contact_map is not None]
    cnn_proteins = [p for p in proteins if p.contact_map is None]

    gcn_results = predict_batch(gcn_proteins, model_type="gcn")
    cnn_results = predict_batch(cnn_proteins, model_type="cnn")

    # Free GPU memory between model types
    del gcn_predictor
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()

    return gcn_results + cnn_results
```

---

## 7. Confidence Stratification

### 7.1 Three-Tier Confidence System

Every prediction is tagged with a confidence tier based on how the contact map was obtained:

| Tier | Criteria | Expected Quality | Output Label |
|------|----------|-----------------|--------------|
| **A** | GCN with structural hit ≥ 50% identity, gap_fraction < 0.15 | High (Fmax ~0.56 MF) | `HIGH` |
| **B** | GCN with structural hit 30-50% identity, OR gap_fraction ≥ 0.15 | Moderate (Fmax ~0.48 MF est.) | `MEDIUM` |
| **C** | CNN fallback (no structural hit) | Lower (Fmax ~0.42 MF) | `LOW` |

### 7.2 Per-Prediction Confidence Score

Beyond tier labels, each GO term prediction includes:

```
protein_id    GO_term       score    tier    identity    source_db    gap_fraction
UHGP_00001    GO:0004553    0.92     HIGH    0.73        pdb          0.04
UHGP_00002    GO:0016787    0.78     MEDIUM  0.38        alphafold    0.12
UHGP_00003    GO:0005524    0.65     LOW     -           -            -
```

### 7.3 Aggregated Quality Report

At the end of a run, generate a summary:

```
=== Metagenomic-DeepFRI Run Summary ===
Total proteins processed: 200,000
  Tier A (HIGH confidence):    160,000 (80.0%)
  Tier B (MEDIUM confidence):   20,000 (10.0%)
  Tier C (LOW confidence):      20,000 (10.0%)

Structural coverage: 90.0%
  PDB matches:         60,000 (30.0%)
  AlphaFold matches:  100,000 (50.0%)
  ESMFold matches:     20,000 (10.0%)

Quality warnings:
  High insertion risk (gap_fraction > 0.15):  3,200
  Very large proteins (> 2000 residues):         150
  Non-standard residue substitutions:          1,800
  Failed PDB extractions (fell through):       5,800
```

---

## 8. Interpretability

### 8.1 Grad-CAM Saliency Maps

DeepFRI includes a built-in Grad-CAM implementation (`viz_gradCAM.py`) that computes per-residue importance scores for each predicted GO term. These saliency maps reveal which residues drive the prediction.

**Integration into batch pipeline:**

```python
def predict_with_saliency(protein: ProteinInput, model: OnnxModel) -> Prediction:
    # Forward pass
    go_scores = model.predict(protein.features, protein.contact_map)

    # Grad-CAM for top-k GO terms per protein
    saliency_maps = {}
    for go_term in top_k_predictions(go_scores, k=5):
        saliency = compute_gradcam(model, protein, go_term)
        saliency_maps[go_term] = saliency

    return Prediction(protein.id, go_scores, saliency_maps)
```

**Optimization**: Grad-CAM adds ~30% inference time. For batch runs, it is disabled by default and enabled with `--saliency`. For targeted analysis, `--saliency-top-k 3` computes saliency only for the top 3 GO terms per protein.

### 8.2 Functional Site Annotation

Map saliency peaks to known functional annotations:

1. **Active site residues**: Cross-reference high-saliency residues with UniProt active site annotations for the structural template (if available). If saliency peaks overlap with known catalytic residues, report this as supporting evidence.

2. **Domain boundaries**: Map saliency to Pfam domain boundaries. If a GO term prediction is driven by saliency within a known Pfam domain, report the domain name.

3. **Conservation scoring**: For Tier A/B predictions, align the query to the structural template and compute per-residue conservation. High saliency at conserved positions increases biological plausibility.

### 8.3 Output Format for Interpretability

```json
{
  "protein_id": "UHGP_00001",
  "predictions": [
    {
      "go_term": "GO:0004553",
      "go_name": "hydrolase activity, hydrolyzing O-glycosyl compounds",
      "score": 0.92,
      "confidence_tier": "HIGH",
      "evidence": {
        "structural_template": "3WL2_A",
        "template_identity": 0.73,
        "top_saliency_residues": [148, 152, 205, 210, 315],
        "overlapping_active_sites": [148, 205],
        "pfam_domain": "PF00150 (Cellulase)",
        "interpretation": "Prediction driven by residues 148 and 205, which correspond to known catalytic glutamates in the GH5 cellulase family."
      }
    }
  ]
}
```

### 8.4 Biological Verification Workflow

For biologists who want to verify predictions:

1. **Quick check**: Look at confidence tier. Tier A predictions with score > 0.8 are generally reliable.
2. **Deeper check**: Examine saliency residues. Do they map to known functional motifs?
3. **Cross-reference**: Compare GO term predictions with EggNOG-mapper or InterProScan results for the same protein. Concordance increases confidence.
4. **Structure inspection**: For Tier A/B predictions, visualize the structural template in a molecular viewer (PyMOL, ChimeraX) with saliency residues highlighted. The pipeline outputs a PyMOL script for this.

---

## 9. CLI and Packaging

### 9.1 Installation

```bash
pip install mdeepfri
```

The package uses conditional dependencies in `pyproject.toml`:

```toml
[project]
name = "mdeepfri"
dependencies = [
    "click>=8.0",
    "biopython>=1.80",
    "numpy>=1.21",
    "pyopal>=0.5",
    "biotite>=0.36",
]

[project.optional-dependencies]
gpu = ["onnxruntime-gpu>=1.15"]
cpu = ["onnxruntime>=1.15"]
foldseek = ["prostt5>=0.1"]  # Optional Foldseek integration

[project.scripts]
mDeepFRI = "mdeepfri.cli:main"
```

Platform-specific ONNX runtime selection:
- Linux x86_64 with CUDA: `pip install mdeepfri[gpu]`
- macOS / Linux ARM / no GPU: `pip install mdeepfri[cpu]`
- Auto-detect at install time via `setup.py` platform check

MMseqs2 binaries are bundled via platform-specific wheels or downloaded on first run.

### 9.2 CLI Commands

```bash
# Setup (one-time)
mDeepFRI setup-database --db pdb100 alphafold_swissprot_v4 esmatlas_v2023_02
mDeepFRI get-models

# Basic usage (biologist-friendly)
mDeepFRI predict-function -i proteins.fasta -o results/

# Advanced usage (bioinformatician)
mDeepFRI predict-function \
    -i proteins.fasta \
    -o results/ \
    -d pdb100 \
    -d alphafold_swissprot_v4 \
    -d esmatlas_v2023_02 \
    --min-identity 0.3 \
    --threads 16 \
    --batch-size 128 \
    --saliency \
    --saliency-top-k 3 \
    --output-format tsv json gff3 \
    --confidence-filter HIGH MEDIUM \
    --device gpu

# Database management
mDeepFRI setup-database --db alphafold_swissprot_v4 --overwrite
mDeepFRI check-database  # Staleness detection
mDeepFRI list-databases   # Show available and installed databases

# Utility
mDeepFRI version
mDeepFRI validate-input -i proteins.fasta  # Check input before long runs
```

### 9.3 Progress Reporting

For long-running batch jobs, use `tqdm` progress bars:

```
[Stage 1/4] Searching PDB100...           ████████████████████ 200000/200000 [03:22]
[Stage 1/4] Searching AlphaFold SwissProt  ████████████████████ 140000/140000 [02:45]
[Stage 1/4] Searching ESMFold clusters     ████████████████████  40000/40000  [01:12]
[Stage 2/4] Generating contact maps...     ████████████████████ 180000/180000 [15:30]
[Stage 3/4] Running GCN inference (MF)...  ████████████████████ 180000/180000 [08:45]
[Stage 3/4] Running GCN inference (BP)...  ████████████████████ 180000/180000 [09:12]
[Stage 3/4] Running CNN inference (MF)...  ████████████████████  20000/20000  [01:05]
...
[Stage 4/4] Writing results...             ████████████████████ 200000/200000 [00:30]
```

### 9.4 Input Validation

Before starting the pipeline, validate the input FASTA:

```python
def validate_fasta(fasta_path: Path) -> ValidationResult:
    issues = []
    valid_count = 0
    for record in SeqIO.parse(fasta_path, "fasta"):
        seq = str(record.seq).upper()
        # Check for selenocysteine
        if 'U' in seq:
            issues.append(f"{record.id}: contains selenocysteine (U), will be excluded")
            continue
        # Check for non-standard characters
        non_standard = set(seq) - set("ACDEFGHIKLMNPQRSTVWY")
        if non_standard:
            issues.append(f"{record.id}: non-standard residues {non_standard}, will be substituted")
        # Check sequence length
        if len(seq) > 10000:
            issues.append(f"{record.id}: very long sequence ({len(seq)} residues), may be slow")
        if len(seq) < 30:
            issues.append(f"{record.id}: very short sequence ({len(seq)} residues), predictions may be unreliable")
        valid_count += 1
    return ValidationResult(valid_count, issues)
```

---

## 10. Workflow Integration

### 10.1 Standard Bioinformatics Pipeline Position

```
Raw reads → Assembly → Gene calling → Protein prediction
                                          │
                                          ▼
                              ┌──── Annotation ────┐
                              │                     │
                              ├─ EggNOG-mapper      │
                              ├─ InterProScan       │
                              ├─ mDeepFRI  ◄────────┤  (drop-in)
                              ├─ HUMAnN             │
                              └─ KEGG/KOfam         │
                                          │
                                          ▼
                              Functional profiling
```

### 10.2 GFF3 Output for Genome Browsers

```gff3
##gff-version 3
UHGP_00001	mDeepFRI	protein_match	1	350	0.92	.	.	ID=UHGP_00001_MF_1;Name=GO:0004553;Ontology_term=GO:0004553;score=0.92;confidence=HIGH;Note=hydrolase activity hydrolyzing O-glycosyl compounds
```

### 10.3 TSV Output Compatible with EggNOG-mapper

```tsv
#query	seed_ortholog	GO_terms	confidence_tier	structural_template	template_identity
UHGP_00001	3WL2_A	GO:0004553,GO:0005975	HIGH	3WL2_A	0.73
UHGP_00002	AF-Q9Y2I1	GO:0016787	MEDIUM	AF-Q9Y2I1	0.38
UHGP_00003	-	GO:0005524	LOW	-	-
```

### 10.4 Nextflow / Snakemake Integration

Provide a Nextflow DSL2 module:

```nextflow
process MDEEPFRI {
    conda 'mdeepfri'
    container 'ghcr.io/bioinf-mcb/mdeepfri:latest'

    input:
    path proteins_fasta

    output:
    path "results/*.tsv", emit: annotations
    path "results/*.json", emit: detailed

    script:
    """
    mDeepFRI predict-function -i ${proteins_fasta} -o results/ --output-format tsv json
    """
}
```

### 10.5 Docker Image

```dockerfile
FROM python:3.10-slim
RUN pip install mdeepfri[cpu]
RUN mDeepFRI get-models
# Databases downloaded at runtime to avoid bloating the image
ENTRYPOINT ["mDeepFRI"]
```

For GPU: `FROM nvidia/cuda:11.8-runtime-ubuntu22.04` base with `mdeepfri[gpu]`.

---

## 11. Modularity and Extensibility

### 11.1 Plugin Architecture for Search Backends

```python
# Registry pattern for search backends
class SearchBackendRegistry:
    _backends: dict[str, type[HomologSearcher]] = {}

    @classmethod
    def register(cls, name: str, backend: type[HomologSearcher]):
        cls._backends[name] = backend

    @classmethod
    def get(cls, name: str) -> HomologSearcher:
        return cls._backends[name]()

# Built-in backends
SearchBackendRegistry.register("mmseqs2", MMseqs2Searcher)
SearchBackendRegistry.register("foldseek", FoldseekSearcher)  # Optional

# Future backends
# SearchBackendRegistry.register("diamond", DiamondSearcher)
```

### 11.2 Model Backend Abstraction

```python
class ModelBackend(Protocol):
    def load(self, model_path: Path, device: str) -> None: ...
    def predict(self, features: np.ndarray, adjacency: np.ndarray | None) -> np.ndarray: ...
    def compute_saliency(self, features: np.ndarray, adjacency: np.ndarray | None, target_class: int) -> np.ndarray: ...

class OnnxBackend(ModelBackend):
    """Current ONNX Runtime backend."""
    ...

class TorchBackend(ModelBackend):
    """Future PyTorch backend for models like TransFun."""
    ...
```

### 11.3 Feature Extension Points

For future protein-protein interaction (PPI) features:

```python
@dataclass
class ProteinInput:
    id: str
    sequence: str
    contact_map: np.ndarray | None = None
    ppi_graph: np.ndarray | None = None  # Future: PPI adjacency matrix
    expression_context: dict | None = None  # Future: transcriptomic context

class FeatureAugmenter(Protocol):
    def augment(self, protein: ProteinInput, context: dict) -> ProteinInput: ...

# Future PPI augmenter
class PPIAugmenter:
    def augment(self, protein: ProteinInput, context: dict) -> ProteinInput:
        ppi_graph = self.fetch_ppi(protein.id, context["ppi_database"])
        protein.ppi_graph = ppi_graph
        return protein
```

---

## 12. Testing and Validation

### 12.1 Unit Tests

| Component | Test Strategy | Key Cases |
|-----------|--------------|-----------|
| FASTA validation | Synthetic inputs | Selenocysteine, non-standard AA, empty sequences, very long proteins |
| Contact map generation | Known PDB structures | Compare computed contacts to published contact maps |
| Alignment quality metrics | Synthetic alignments | Gap fractions, contiguous gaps, edge cases |
| Batching logic | Parameterized tests | Single protein, max batch, memory overflow guard |
| Staleness detection | Mock databases | Changed hash, changed count, missing manifest |
| Output formatting | Snapshot tests | TSV, JSON, GFF3 for known prediction sets |

### 12.2 Integration Tests

1. **Reference genome test**: Run pipeline on 14,895 proteins from 10 well-characterized bacteria. Compare GO term predictions to UniProt annotations. Target: Fmax ≥ 0.50 for MF, ≥ 0.40 for BP.

2. **UHGP subsample test**: Run pipeline on 10,000 randomly sampled UHGP proteins. Verify:
   - Structural coverage > 85% at 50% identity
   - No crashes or hangs
   - Runtime < 15 min on GPU, < 2 hours on CPU
   - All output formats parseable

3. **CNN-only test**: Run pipeline on 1,000 proteins with artificially removed structural hits. Verify CNN fallback produces valid predictions with correct Tier C labeling.

4. **Cross-tool concordance**: Compare mDeepFRI GO predictions with EggNOG-mapper predictions on the same 10,000 proteins. Measure overlap (Jaccard similarity of GO term sets). Expected: > 0.3 Jaccard for MF terms.

### 12.3 Regression Tests

- Pin a set of 100 proteins with known predictions as regression test fixtures
- On every code change, verify predictions match within floating-point tolerance (rtol=1e-5)
- Track prediction stability across ONNX Runtime versions

### 12.4 Benchmarking

Automated benchmarks tracked in CI:

```python
@pytest.mark.benchmark
def test_throughput_gpu():
    """Process 10K proteins on GPU in < 10 minutes."""
    result = run_pipeline("benchmark_10k.fasta", device="gpu")
    assert result.wall_time < 600
    assert result.proteins_processed == 10000

@pytest.mark.benchmark
def test_throughput_cpu():
    """Process 1K proteins on CPU in < 5 minutes."""
    result = run_pipeline("benchmark_1k.fasta", device="cpu")
    assert result.wall_time < 300
    assert result.proteins_processed == 1000
```

---

## 13. Resource Requirements and Performance Targets

### 13.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|-------------|
| CPU | 4 cores (Intel i5 / Apple M1+) |
| RAM | 8 GB minimum, 16 GB recommended |
| Disk | 30 GB (databases + models) |
| GPU | None required |
| OS | macOS 12+, Ubuntu 20.04+, Windows 10+ (WSL2) |

**Performance targets for 200K proteins on minimal hardware:**
- Database search: ~2 hours (MMseqs2 on 4 threads)
- Contact map generation: ~4 hours
- Inference: ~16 hours (CPU, batch size 16)
- **Total: ~22-24 hours**

### 13.2 Full Configuration (HPC/Workstation)

| Resource | Requirement |
|----------|-------------|
| CPU | 16+ cores |
| RAM | 32 GB |
| Disk | 50 GB (databases + intermediate files) |
| GPU | NVIDIA with ≥ 4 GB VRAM (RTX 2060+) |
| CUDA | 11.8+ |

**Performance targets for 200K proteins on full hardware:**
- Database search: ~30 min (MMseqs2 on 16 threads)
- Contact map generation: ~1 hour (parallelized across 16 cores)
- Inference: ~2 hours (GPU, batch size 64)
- **Total: ~3.5-4 hours**

### 13.3 Memory Budget

| Stage | Peak Memory |
|-------|------------|
| MMseqs2 search | ~4 GB (index loading) |
| FoldComp decompression | ~500 MB (streaming) |
| Contact map computation | ~2 GB (largest protein: 5000² × 4 = 100 MB; batch of 20) |
| ONNX inference (GPU) | ~2 GB VRAM per model |
| ONNX inference (CPU) | ~4 GB RAM per model |
| Output generation | ~1 GB (200K results in memory) |

**Total peak**: ~8 GB RAM (CPU mode), ~6 GB RAM + 2 GB VRAM (GPU mode).

---

## 14. Implementation Phases

### Phase 1: Core Pipeline (Weeks 1-4)

**Goal**: End-to-end pipeline that processes FASTA → GO predictions

1. ONNX model conversion from TensorFlow 1.x (Week 1)
   - Convert all 4 ontology models (MF, BP, CC, EC)
   - Validate output equivalence with original TF models (rtol=1e-5)
   - Benchmark speedup on CPU and GPU

2. MMseqs2 integration with shrinking query (Week 1-2)
   - Database creation from FoldComp
   - Search with configurable sensitivity and identity threshold
   - Hit parsing and query filtering

3. Contact map alignment pipeline (Week 2-3)
   - PyOpal alignment
   - Cython contact map generation with gc=2
   - Quality metrics computation
   - Long-insertion masking (gc override for gaps > 10)

4. Batch inference engine (Week 3-4)
   - Length-sorted batching with memory guards
   - GPU/CPU auto-detection
   - Sequential ontology model processing

**Deliverable**: `mDeepFRI predict-function -i proteins.fasta -o results/` works end-to-end.

### Phase 2: Quality and Usability (Weeks 5-8)

5. Confidence stratification (Week 5)
   - Three-tier system implementation
   - Quality metrics propagation to output
   - Summary report generation

6. CLI polish (Week 5-6)
   - Click-based CLI with all flags
   - Input validation
   - Progress reporting with tqdm
   - Database management subcommands

7. Output formats (Week 6-7)
   - TSV (EggNOG-compatible)
   - JSON (with saliency data)
   - GFF3 (genome browser)

8. Packaging and distribution (Week 7-8)
   - pyproject.toml with conditional dependencies
   - Platform-specific wheels
   - Docker images (CPU and GPU)
   - PyPI publication

**Deliverable**: `pip install mdeepfri` works. Biologist-friendly CLI.

### Phase 3: Interpretability and Integration (Weeks 9-12)

9. Grad-CAM saliency (Week 9-10)
   - ONNX-compatible Grad-CAM implementation
   - Top-k saliency per protein
   - Functional site cross-referencing

10. Quality-aware re-search (Week 10-11)
    - Two-pass database search
    - Q-score composite metric
    - Staleness detection

11. Workflow integration (Week 11-12)
    - Nextflow module
    - Snakemake rule
    - Documentation and tutorials

12. Validation suite (Week 12)
    - Reference genome benchmarks
    - UHGP subsample tests
    - Cross-tool concordance

**Deliverable**: Production-ready pipeline with interpretability and workflow integration.

### Phase 4: Advanced Features (Weeks 13-16, Optional)

13. Foldseek integration (experimental)
14. PPI feature extension points
15. Adaptive identity threshold (auto-select based on database coverage)
16. Web API for small-scale queries

---

## 15. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| ONNX conversion produces different outputs than TF | Medium | High | Regression test suite with 100 proteins; validate rtol<1e-5 |
| FoldComp database version change breaks indices | Medium | Medium | Staleness detection (Section 2.4); `--overwrite` rebuild |
| Large proteins (>5000 residues) cause OOM | Low | High | Individual processing; CPU fallback for very large proteins |
| MMseqs2 binary incompatibility on exotic platforms | Medium | Medium | Docker fallback; conda-forge package as alternative |
| PDB download failure during setup | High | Medium | Retry logic with exponential backoff; resumable downloads |
| GCN hallucination on insertion-rich proteins | Medium | Medium | Gap fraction tracking; long-insertion masking (Section 2.3) |
| CNN fallback quality degradation for novel metagenomes | Medium | Medium | Confidence stratification; user guidance on Tier C interpretation |
| PyOpal/Cython segfault on malformed structures | Low | High | Error ID picklist from FoldComp; try/except with per-protein recovery |
| ONNX Runtime GPU provider unavailable despite CUDA install | Medium | Low | Graceful fallback to CPU with warning message |
| Predicted structure (AlphaFold) at high identity outperforms PDB at low identity but is skipped | Medium | Medium | Two-pass quality-aware re-search (Section 2.2) |
| GO ontology version mismatch between model training and user's annotation DB | Low | Medium | Ship GO version used for training; warn on mismatch |
| Deterministic reproducibility across runs | Medium | Low | Fix random seeds; document ONNX Runtime threading non-determinism |

---

## Appendix A: Key Parameters Reference

| Parameter | Default | Range | Effect |
|-----------|---------|-------|--------|
| `--min-identity` | 0.5 | 0.3-1.0 | Minimum sequence identity for contact map transfer |
| `--min-coverage` | 0.9 | 0.5-1.0 | Minimum alignment coverage |
| `--sensitivity` | 5.7 | 1.0-7.5 | MMseqs2 search sensitivity |
| `--batch-size` | 64 | 1-256 | Proteins per inference batch |
| `--threads` | auto | 1-128 | CPU threads for search and alignment |
| `--generated-contacts` | 2 | 0-5 | Synthetic contacts per gap position |
| `--max-gap-for-gc` | 10 | 1-50 | Max contiguous gap length for synthetic contacts |
| `--saliency-top-k` | 0 (off) | 0-20 | GO terms per protein for saliency computation |
| `--device` | auto | cpu/gpu | Force execution device |
| `--contact-threshold` | 6.0 | 4.0-10.0 | Cα distance threshold in Angstroms |

## Appendix B: Foldseek Integration Design (Experimental)

For proteins in Tier C (no MMseqs2 hit above threshold), an optional Foldseek-mediated rescue:

```
Tier C proteins (no structural hit)
  │
  ├─ ProstT5: predict 3Di sequence from amino acid sequence
  │   (requires ~8 GB VRAM or ~32 GB RAM for CPU mode)
  │
  ├─ Foldseek: search predicted 3Di against structure databases
  │   (finds remote structural homologs invisible to sequence search)
  │
  ├─ If hit found: extract contact map from matched structure
  │   Tag as Tier B* (Foldseek-mediated, additional uncertainty)
  │
  └─ If no hit: remain Tier C (CNN fallback)
```

**Expected recovery rate**: 30-50% of Tier C proteins may find structural homologs via Foldseek, potentially reducing CNN fallback from ~10% to ~5-7% of total queries. This estimate is based on Foldseek finding 3.4x more cross-kingdom hits than MMseqs2 in published benchmarks.

**Caution**: ProstT5 3Di prediction accuracy varies by protein family. Errors in predicted 3Di sequences can lead to incorrect structural matches. All Foldseek-mediated predictions carry a `B*` tier designation (distinct from sequence-identity-based Tier B) to reflect this additional source of uncertainty.
