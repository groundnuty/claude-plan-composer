# Plan

## Scalability Plan for DeepFRI Protein Function Prediction — Critical Review Lens

### Executive Summary

This plan transforms DeepFRI from a single-protein annotation tool into a metagenomics-scale pipeline capable of annotating 200K+ proteins from the UHGP catalog. It follows the mDeepFRI approach — hierarchical homolog search via MMseqs2, FoldComp-compressed structure databases, PyOpal-based contact map alignment, and ONNX inference — while subjecting every key design decision to critical scrutiny. The plan identifies fragile assumptions (the 50% identity threshold, the 6 Å contact distance, the generated_contacts gap heuristic, FoldComp header parsing, hierarchical vs. unified search, and ONNX numerical fidelity) and proposes concrete mitigations, fallbacks, and validation protocols for each.

---

## 1. Critical Examination of the Contact Map Transfer Threshold

### 1.1 The 50% Sequence Identity Assumption

The mDeepFRI pipeline uses a 50% sequence identity threshold (measured by MMseqs2) as the cutoff for accepting a structural homolog's contact map. This threshold is borrowed from structural biology conventions where proteins above 50% identity share >80% structural similarity (TM-score > 0.5). However, several issues undermine its reliability at metagenomics scale:

**Problem 1: MMseqs2 vs. PyOpal identity divergence.** MMseqs2 computes identity from a local alignment using a reduced amino acid alphabet for prefiltering, while PyOpal performs full Smith-Waterman alignment with VTML80 scoring. For the same protein pair, MMseqs2 may report 52% identity (passing the filter) while PyOpal's global alignment yields 46% identity (which would fail), or vice versa. This creates a consistency gap: the filtering decision is made by MMseqs2, but the alignment actually used for contact map transfer is from PyOpal. The two identity values can diverge by 5-15% for pairs in the twilight zone (30-60% identity), especially for proteins with domain rearrangements or large insertions.

**Mitigation:**
1. After PyOpal alignment, **re-check identity against a secondary threshold** (e.g., PyOpal identity ≥ 45%) rather than assuming MMseqs2's identity is authoritative. Log cases where MMseqs2 and PyOpal identity diverge by >10%.
2. Report both identities in the output metadata so users can filter downstream.
3. For proteins in the "disagreement zone" (MMseqs2 says ≥50%, PyOpal says <45%), fall through to the next database tier or CNN fallback rather than using a potentially unreliable contact map.

**Problem 2: Identity alone is insufficient.** Two proteins at 55% identity may have completely different contact patterns if the divergence is concentrated in loop regions that form functional contacts. The Maranga et al. paper's 70% concordance rate with eggNOG suggests ~30% of predictions may be affected by such cases.

**Mitigation:**
1. Augment the identity threshold with a **contact map overlap score** for a validation subset: for proteins where both a transferred contact map and a predicted structure (from AlphaFold/ESMFold) are available, compute F1 overlap and establish empirically whether the 50% threshold is appropriate for the UHGP dataset specifically.
2. Consider a **graduated confidence scheme**: identity ≥70% = high structural confidence, 50-70% = moderate, <50% = CNN fallback. This is more informative than a binary cutoff.

### 1.2 The 90% Coverage Threshold

The 90% bidirectional coverage threshold ensures the structural homolog covers nearly the full query protein. This is appropriate but may be too stringent for metagenomic proteins with domain accretion or N/C-terminal extensions common in microbial proteins.

**Mitigation:** For UHGP specifically, evaluate whether lowering target coverage to 80% (while keeping query coverage at 90%) increases GCN annotation rate without degrading prediction quality. The key constraint is that the query protein must be well-covered — missing residues in the contact map lead to an incomplete graph — but the template can have extra residues that are simply ignored.

---

## 2. The 6-Ångström Contact Threshold: Justified or Too Restrictive?

### 2.1 Background

The original DeepFRI paper (Gligorijević et al. 2021) used a **10 Å** Cα-Cα distance threshold for constructing contact maps from experimental PDB structures. The mDeepFRI implementation uses **6 Å** (configurable via `--angstrom-contact-thresh`). This is a significant difference that has not been publicly justified.

### 2.2 Critical Analysis

**Arguments for 6 Å:**
- At 6 Å, contacts represent direct physical interactions between residues (van der Waals contact range for Cα is ~3.8 Å; 6 Å captures close backbone contacts plus some sidechain interactions).
- Sparser contact maps (fewer edges in the GCN graph) reduce computational cost and memory usage — important for scaling to 200K proteins.
- For predicted structures (AlphaFold/ESMFold), coordinate accuracy decreases with distance from the backbone; nearby contacts are more reliable than distant ones.

**Arguments against 6 Å for predicted structures:**
- Predicted structures, especially from ESMFold for poorly characterized microbial proteins, may have lower coordinate accuracy (pLDDT < 70 in loop regions). At 6 Å, small coordinate errors (~1-2 Å) can cause contacts to appear or disappear, creating noisy contact maps.
- At 10 Å, the contact map is more robust to coordinate uncertainty because the threshold is further from the noise floor.
- Long-range contacts (8-12 Å) encode information about protein fold topology that may be important for GO term prediction, especially for molecular function terms involving binding and catalysis.
- The GCN was **trained** on 10 Å contact maps; using 6 Å at inference time means the model sees sparser graphs than it was trained on, potentially degrading performance.

### 2.3 Recommendation

**This is a high-priority validation target.** The plan must include:

1. **Empirical comparison on a validation set:** Run predictions on 1,000 UHGP proteins at both 6 Å and 10 Å thresholds. Compare Fmax scores against available eggNOG/UniProt annotations. If 10 Å performs comparably or better, switch to it (accepting the ~4x increase in contact map density and corresponding memory cost).

2. **Adaptive threshold based on structure source:**
   - Experimental PDB structures: 6 Å (high coordinate accuracy, sparse map is sufficient)
   - AlphaFold structures with pLDDT > 80: 6 Å
   - AlphaFold/ESMFold structures with pLDDT 50-80: 10 Å (more robust to coordinate noise)
   - This requires extracting pLDDT from the structure metadata, which FoldComp stores.

3. **Memory impact:** At 10 Å, a 500-residue protein has ~4x more contacts than at 6 Å. For 200K proteins, this increases peak memory for contact map storage. Mitigate by keeping contact maps in sparse format (`np.argwhere`) and only densifying them in the ONNX input batch.

---

## 3. The `generated_contacts=2` Gap Heuristic

### 3.1 What It Does

When aligning a contact map from a structural template to a query protein, insertions in the query (positions not present in the template) have no structural information. The `generated_contacts=2` heuristic fills these gap positions by connecting each inserted residue to its 2 nearest aligned neighbors in the contact map. This is a topology-preserving heuristic: it keeps the graph connected through insertion regions.

### 3.2 The Problem for Metagenomic Proteins

Metagenomic proteins — especially from uncultured organisms in the UHGP — frequently have:
- **Large insertions** relative to their closest structural homologs (domain insertions, loop extensions, lineage-specific additions)
- **Multiple insertion regions** scattered across the alignment
- **Insertions in functional regions** (active sites evolve through loop elaboration)

For a protein with a 50-residue insertion, `generated_contacts=2` creates 50 artificial contact edges, each connecting to the 2 nearest aligned residues. This creates a **linear chain** through the insertion — a topology that is biologically implausible for a loop of that length, which might fold back on itself or form a subdomain. The GCN then propagates features through these artificial edges, potentially injecting systematic noise.

### 3.3 Quantifying the Risk

For UHGP proteins aligned to AlphaFold SwissProt templates:
- Estimate ~20-30% of alignments will have insertions totaling >10 residues
- Estimate ~5-10% will have single insertions >20 residues
- For these proteins, `generated_contacts=2` creates a significant fraction of artificial contacts (e.g., a 300-residue protein with 50 artificial contacts from insertions: ~17% of edges are heuristic)

### 3.4 Mitigations

1. **Track and report artificial contact fraction.** For each protein, compute `n_generated_contacts / n_total_contacts`. Include in output metadata. Flag proteins where this ratio exceeds 20% as "low structural confidence" regardless of sequence identity.

2. **Alternative gap-filling strategies to evaluate:**
   - `generated_contacts=0`: Leave gaps disconnected. The GCN handles disconnected subgraphs, though it was not trained on them. This is the safest option for very long insertions.
   - `generated_contacts=1`: Minimal connectivity — each gap residue connects only to its immediate aligned neighbor. Less topology injection.
   - **Adaptive heuristic**: Use `generated_contacts=2` for short insertions (≤5 residues) and `generated_contacts=0` for long insertions (>10 residues). This requires modifying the Cython `align_contact_map` function.

3. **Validation:** Compare GCN predictions for proteins with high artificial contact ratios against CNN-only predictions for the same proteins. If the GCN predictions are not significantly better (by Fmax or concordance), the heuristic contacts are not helping and may be hurting.

4. **Long-term fix:** For proteins with insertions >20 residues relative to the template, consider using the CNN branch instead of GCN with a heavily interpolated contact map. The CNN may produce more reliable predictions than a GCN operating on a partially artificial graph.

---

## 4. FoldComp Database Header Fragility

### 4.1 The Current Problem

The mDeepFRI pipeline contains per-database special-casing for FoldComp header parsing. ESM Atlas databases require `sed`-based header correction. The code warns that database directories must NOT be renamed because the pipeline uses directory names to determine parsing behavior (mmseqs.py lines 772-776). This is inherently fragile.

### 4.2 Failure Modes

- **New FoldComp database versions** (e.g., `afdb_swissprot_v5`, `esmatlas_v2024_01`) may use different header formats, breaking the hardcoded name-matching logic.
- **User-renamed directories** (e.g., `my_alphafold_db/`) will silently fail the header detection, potentially producing corrupted MMseqs2 databases.
- **Custom databases** (e.g., a lab's own ColabFold predictions) have no established header format and will not work without code modifications.

### 4.3 Mitigation Strategy

1. **Database manifest file.** Instead of inferring format from directory name, require (or auto-generate) a `manifest.json` alongside each FoldComp database:
   ```json
   {
     "name": "afdb_swissprot_v4",
     "source": "alphafold",
     "header_format": "alphafold_v4",
     "version": "4.0",
     "contact_threshold_angstrom": 6.0,
     "entry_count": 542380
   }
   ```
   The pipeline reads `header_format` to select the correct parser. Unknown formats trigger a clear error message.

2. **Header format auto-detection.** Sample 10 entries from the database, apply regex patterns for known formats (UniProt accession, PDB chain, ESM Atlas MGnify ID), and infer the format. Log the detected format and warn if confidence is low.

3. **Pluggable header parsers.** Define a `HeaderParser` interface:
   ```python
   class HeaderParser(Protocol):
       def parse(self, header: str) -> StructureID: ...
       def requires_sed_correction(self) -> bool: ...
   ```
   Register parsers for known database types. Users can register custom parsers for their databases.

4. **Graceful degradation.** If header parsing fails for a specific entry, log the error and skip that entry rather than crashing the entire search. Track skip rates; warn if >5% of entries in a database are unparseable.

---

## 5. Hierarchical Database Search vs. Unified Structure Index

### 5.1 Current Approach: Hierarchical Search

The mDeepFRI pipeline searches databases sequentially: PDB100 → AlphaFold SwissProt → ESM Atlas → highquality_clust30. Each search uses MMseqs2, and a "shrinking query" mechanism removes matched proteins before searching the next database. This achieves 99% annotation coverage (Maranga et al. 2023).

**Advantages:**
- Prioritizes higher-quality structures (experimental > predicted)
- Shrinking query reduces computation at each tier
- Well-validated in the published paper

**Disadvantages:**
- Complexity: 4+ MMseqs2 database builds, 4+ search invocations, query file management between tiers
- Brittleness: adding a new database requires understanding the shrinking-query mechanism and insertion order
- Redundancy: the same protein may have homologs in multiple databases, but only the first-found is used (which may not be the best match)
- Per-database special-casing for FoldComp headers (see Section 4)

### 5.2 Alternative: Foldseek Unified Index

Foldseek (van Kempen et al., Nature Biotechnology 2023) provides structure-aware protein search that is 4-5 orders of magnitude faster than traditional structural alignment. It encodes 3D structure as a 1D sequence over a structural alphabet, enabling MMseqs2-like search speeds.

**A unified Foldseek index** could combine PDB, AlphaFold, and ESM Atlas structures into a single searchable database. Benefits:
- Single search invocation instead of 4+
- Structure-aware scoring (not just sequence identity) — finds structural homologs that sequence search misses
- Automatic best-match selection across all databases
- No shrinking-query complexity
- Foldseek can operate from sequence alone using its language model mode, eliminating the need for query structures

**Risks of switching:**
- Foldseek's structural alphabet scoring may not correlate perfectly with contact map transferability
- Building a unified Foldseek index requires significant upfront work and storage
- The 99% coverage claim from Maranga et al. was validated with the hierarchical approach; switching introduces regression risk
- Foldseek does not directly produce the sequence alignments needed for contact map transfer — a PyOpal alignment step would still be required after finding hits

### 5.3 Recommendation

**Do not replace the hierarchical approach in v1.** Instead:

1. **Add Foldseek as an experimental alternative search backend** (`--search-backend foldseek`), maintaining the hierarchical approach as default.
2. **Run a side-by-side comparison** on the UHGP 200K set: hierarchical MMseqs2 vs. unified Foldseek. Measure:
   - Annotation coverage (target: ≥99%)
   - Concordance with hierarchical results (target: ≥95% same GO terms)
   - Wall-clock time (Foldseek should be significantly faster)
   - Quality of structural matches (average TM-score of found homologs)
3. If Foldseek achieves equivalent coverage and quality, migrate to it in v2 and retire the hierarchical search.

**Architectural preparation:** Abstract the search step behind a `StructureSearchBackend` interface:
```python
class StructureSearchBackend(Protocol):
    def search(self, query_fasta: Path, databases: List[Path],
               threads: int) -> SearchResults: ...
```
Both the hierarchical MMseqs2 backend and the Foldseek backend implement this interface. The pipeline is agnostic to the search method.

---

## 6. ONNX Numerical Fidelity

### 6.1 The Risk

Converting the TensorFlow GCN to ONNX format introduces potential numerical divergence. The DeepFRI GCN uses:
- Custom `GraphConv`/`MultiGraphConv` layers with sparse matrix multiplication
- LSTM language model features as input embeddings
- `SumPooling` aggregation
- Sigmoid activation for multi-label classification

ONNX conversion via `tf2onnx` must faithfully reproduce all these operations. Numerical differences arise from:
- **Floating-point operation ordering:** TensorFlow and ONNX Runtime may fuse or reorder operations differently, changing rounding behavior.
- **Sparse-to-dense conversion:** If the ONNX model handles the adjacency matrix differently (e.g., converting sparse to dense at a different point), intermediate precision may differ.
- **Platform differences:** CPU vs. GPU, x86 vs. ARM (Apple Silicon), and different BLAS libraries produce slightly different float32 results.

### 6.2 Impact on Predictions Near the Score Threshold

DeepFRI uses a score threshold of 0.1 for including GO term predictions. The sigmoid function is most sensitive near its inflection point. A numerical divergence of 0.01 in the pre-sigmoid logit can shift a score from 0.09 (excluded) to 0.11 (included) or vice versa. For proteins near the threshold:
- ~5-10% of predicted GO terms per protein may be threshold-adjacent (score 0.08-0.12)
- A systematic bias in one direction could affect thousands of predictions across 200K proteins

### 6.3 Validation Protocol

1. **Reference comparison on a test set.** Convert models and run inference on 100 diverse proteins using both the original TensorFlow model and the ONNX model. Compute:
   - Maximum absolute difference in prediction scores across all GO terms and proteins
   - Number of GO terms that change threshold-crossing status (appear or disappear at score=0.1)
   - Pearson correlation of full prediction vectors
   - **Acceptance criteria:** Max absolute difference < 0.005, threshold-crossing changes < 1% of total predictions, correlation > 0.9999

2. **Platform-specific validation.** Repeat the comparison on:
   - Linux x86_64 (CPU)
   - Linux x86_64 (CUDA GPU)
   - macOS ARM (Apple Silicon, CPU only)
   - **Acceptance criteria:** Cross-platform max absolute difference < 0.01

3. **Edge-case proteins.** Include in the test set:
   - Very short proteins (30-50 residues): minimal graph, edge effects
   - Very long proteins (>1000 residues): large adjacency matrix, precision accumulation
   - Proteins with unusual amino acid composition (high glycine, high cysteine)
   - Proteins where many GO terms are near the 0.1 threshold

4. **Mitigation for threshold sensitivity.** Instead of a hard 0.1 threshold, report all predictions with score ≥ 0.05 in the full output, and mark predictions in the 0.05-0.15 range as "threshold-adjacent" in the metadata. This makes the output robust to small numerical differences.

5. **Hash-based model integrity.** Store SHA-256 hashes for ONNX model files. Verify on load to detect corruption during download or storage.

---

## 7. Architecture for Handling Proteins Without Known 3D Structures

### 7.1 Tiered Strategy: Homolog-Based Structure Transfer

**Tier 1: Experimental structures (PDB100)**
- Search query sequences against PDB100 using MMseqs2 (sensitivity=5.7, e-value≤1e-3)
- Filter: sequence identity ≥50% (MMseqs2) AND PyOpal re-verified ≥45%, query and target coverage ≥90%
- Keep top-5 hits by bitscore; PyOpal selects best alignment
- Expected UHGP coverage: ~5%
- Note: PDB100 is searched first but NOT excluded from re-search if hits have high PDB formatting failure rate (~10%)

**Tier 2: AlphaFold DB (afdb_swissprot_v4)**
- Search remaining unaligned queries
- Same parameters as Tier 1
- Expected additional coverage: ~40-55%
- Adaptive contact threshold: 6 Å for pLDDT>80, 10 Å for pLDDT 50-80

**Tier 3: ESMFold / high-quality clustered (highquality_clust30)**
- Search remaining unaligned queries
- Pre-filter using known error ID blocklist (`highquality_clust30_error_ids.pkl`)
- Expected additional coverage: ~20-35%

**Tier 4: CNN fallback (sequence-only)**
- Proteins without acceptable structural homologs
- CNN branch uses one-hot encoded sequence (Nx26 matrix)
- Expected coverage: ~5-15% of proteins
- These predictions are inherently less specific but still useful (Maranga et al. showed 99% coverage at score≥0.2)

### 7.2 Shrinking Query Mechanism

After each database search, remove matched queries from the set for subsequent searches. PDB100 is exempted from removal (its ~10% failure rate means proteins that found PDB hits may still need predicted-structure fallback).

**Critical consideration for correctness:** The shrinking query must handle the case where a protein finds a hit in Tier 1 (PDB100) but the contact map extraction fails. This protein must be re-added to the query set for Tier 2. Implementation: maintain a `failed_ids` set alongside `matched_ids`, and include `failed_ids` in subsequent searches.

### 7.3 Known Hard Problems

- **PDB formatting inconsistencies (~10% failure rate):** Catch `IndexError` during `align_contact_map`, fall through to next tier
- **FoldComp header inconsistencies:** Use manifest-based parsing (Section 4)
- **Broken structures in highquality_clust30:** Pre-filter using error ID blocklist, validate using SHA-256 of blocklist file
- **Non-standard amino acids:** 193-entry substitution table from OpenMM/pdbfixer (e.g., MSE→MET, HYP→PRO)
- **Selenoproteins:** Remove sequences containing U before alignment (U not in PyOpal alphabet)
- **UniProt headers:** Detect pipe-delimited format, extract accession
- **Gzip vs bgzip:** Re-encode via `tabix_compress` for pysam compatibility

---

## 8. Inference Optimization for Processing 200K+ Proteins

### 8.1 ONNX Conversion

Convert TensorFlow models to ONNX via `tf2onnx` (opset 13). Automatic CUDA detection: `["CUDAExecutionProvider", "CPUExecutionProvider"]`. Expected 2-12x speedup over TensorFlow.

**Validation requirement (Section 6):** Must pass numerical fidelity tests before deployment.

### 8.2 Batch Processing

- **Sort by sequence length** before prediction to minimize padding waste
- **Per-protein inference** with ONNX session reuse (mDeepFRI pattern)
- **Chunk-based processing:** 10K-50K proteins per chunk, write intermediates to disk
- **Thread control:** `intra_op_num_threads` and `inter_op_num_threads` set to user-specified count
- **Memory management:** Load models per-mode (MF, BP, CC), delete after use

### 8.3 Parallelism Coordination

| Component | Mechanism | Notes |
|-----------|-----------|-------|
| MMseqs2 search | `--threads` | Built-in parallelism |
| PyOpal alignment | `multiprocessing.Pool` | CPU-bound |
| Contact map alignment | `multiprocessing.Pool` | Cython + OpenMP |
| FoldComp decompression | Sequential per-entry | Pipeline with contact map computation |
| ONNX inference | `intra_op_num_threads` | Set to match allocated cores |

**Thread oversubscription risk:** Multiple `multiprocessing.Pool` instances plus OpenMP `prange` in Cython can oversubscribe CPUs. Mitigation: use a global thread budget; set `OMP_NUM_THREADS=1` when using multiprocessing pools, and use OpenMP only in single-process mode.

### 8.4 Memory Management for Large Contact Maps

Dense NxN contact maps for proteins with >1000 residues consume >4 MB each (float32). At batch sizes of 1000+, this exceeds RAM.

**Strategy:**
- Store contact maps in sparse format (`np.argwhere`) until inference time
- Densify only the current batch
- For proteins >2000 residues, process individually rather than in batches
- Use `--skip-matrix` to avoid writing full prediction matrices to disk

### 8.5 Overlapping I/O and Compute

Pipeline FoldComp decompression with downstream contact map computation:
1. Decompress next batch of structures while current batch computes contact maps
2. Compute contact maps while current batch runs ONNX inference
3. Use a producer-consumer pattern with bounded queues (queue size = 2-3 batches)

### 8.6 Performance Targets

| Configuration | Hardware | 200K proteins | Per-protein |
|---------------|----------|---------------|-------------|
| Minimal | Laptop, 4 cores, no GPU, 16 GB RAM | ~24-48 hours | ~0.4-0.9 sec |
| Standard | Workstation, 16 cores, 64 GB RAM | ~6-12 hours | ~0.1-0.2 sec |
| Full | HPC, 32 cores, A100 GPU, 128 GB RAM | ~2-4 hours | ~0.04-0.07 sec |

---

## 9. CLI and Packaging Design

### 9.1 Installation

Target: `pip install mdeepfri && mdeepfri predict-function -i proteins.fasta -o results/`

**Dependencies:**
- Python >=3.11, <3.13
- Click ~=8.0, numpy ~=2.3, biotite >=1.3, pysam >=0.18
- pyopal ~=0.7, foldcomp, onnxruntime (CPU) or onnxruntime-gpu
- obonet >=0.3, networkx >=2.6, tqdm
- Build: setuptools >=80, cython ~=3.0

**External binaries:** MMseqs2 and FoldComp bundled or auto-downloaded on first run.

### 9.2 CLI Commands

```bash
# Full workflow
mdeepfri predict-function \
  -i proteins.fasta -o results/ \
  -w /path/to/weights \
  -d /path/to/afdb_swissprot_v4 \
  -p mf -p bp -p cc -t 8 --skip-matrix

# Download models
mdeepfri get-models -o weights/ -v 1.1

# Search databases only
mdeepfri search-databases -i proteins.fasta -o search_results/ -d db/ -t 16

# Generate contact maps
mdeepfri make-cmaps -i structures/ -o cmaps/ -t 6.0
```

### 9.3 Key CLI Parameters

| Parameter | Default | Purpose |
|-----------|---------|---------|
| `--mmseqs-sensitivity` | 5.7 | MMseqs2 search sensitivity |
| `--mmseqs-min-identity` | 0.5 | Minimum sequence identity |
| `--mmseqs-min-coverage` | 0.9 | Minimum coverage |
| `--angstrom-contact-thresh` | 6.0 | Contact map threshold |
| `--generate-contacts` | 2 | Gap-fill contacts |
| `--threads` | 1 | Thread count |
| `--skip-matrix` | False | Save disk space |
| `--search-backend` | mmseqs2 | Search method (mmseqs2 or foldseek) |
| `--adaptive-contact-thresh` | False | Use pLDDT-dependent threshold |

### 9.4 Quick-Start for Biologists

```bash
pip install mdeepfri
mdeepfri get-models -o ~/mdeepfri_weights/ -v 1.1
mdeepfri predict-function \
  -i my_proteins.fasta -o my_results/ \
  -w ~/mdeepfri_weights/ -p mf -p bp -p cc -t 4
```

Minimal disk: ~2.5 GB (weights + PDB100 FASTA). For better coverage, add `afdb_swissprot_v4` (~3 GB).

---

## 10. Interpretability

### 10.1 Two-Tier Approach

**Tier 1 — Always computed (lightweight):**
- Prediction score per GO term (threshold ≥0.1 for inclusion)
- Network type (GCN vs CNN) — indicates structural evidence availability
- Alignment metadata: template ID, database, sequence identity (both MMseqs2 and PyOpal), coverage
- Artificial contact fraction (generated_contacts / total_contacts)
- Information content (IC) of predicted GO terms
- Confidence tier: High (≥0.5), Standard (0.2-0.5), Low (0.1-0.2), Threshold-adjacent (0.05-0.15 flagged)

**Tier 2 — On-demand (GradCAM saliency):**
- Per-residue saliency maps for high-scoring predictions (score ≥0.5) or user-selected proteins
- Requires original TensorFlow model (not ONNX) — saliency is a post-hoc analysis step
- Output: JSON with per-residue saliency vectors, PyMOL coloring script, heatmap images

### 10.2 Verification Features

- **Cross-reference with eggNOG:** Report concordance rate (target: ~70% at score≥0.2)
- **Structural evidence:** Report template PDB/AlphaFold ID for inspection
- **GO propagation:** True-path rule via obonet ensures ontology consistency
- **IC reporting:** Calibrate expectation — DeepFRI annotations are less specific than eggNOG

### 10.3 Critical Note on GradCAM with ONNX

GradCAM requires gradient computation, which ONNX Runtime does not support. Saliency maps must use the original TensorFlow model. This creates a dependency on TensorFlow for interpretability, even though inference uses ONNX. Options:
1. Make TensorFlow an optional dependency (`pip install mdeepfri[interpretability]`)
2. Pre-compute saliency for a reference set and provide lookup
3. Long-term: implement gradient-free attribution (e.g., occlusion-based) that works with ONNX

---

## 11. Workflow Integration

### 11.1 Output Format

Primary: `results.tsv` (tab-delimited):
```
protein  network_type  prediction_mode  go_term  score  go_name  aligned  target_id  db_name  query_identity_mmseqs2  query_identity_pyopal  query_coverage  target_coverage  artificial_contact_frac  confidence_tier
```

### 11.2 Pipeline Positioning

```
Gene prediction (Prodigal) → Clustering (CD-HIT)
  → eggNOG-mapper (orthology, 12% GO coverage)
  → mDeepFRI (structure-based, 99% GO coverage)  ← THIS TOOL
  → InterProScan (domain-based)
```

### 11.3 Container and Workflow Manager Support

- **Docker/Singularity:** `FROM python:3.12-slim`, pre-installed models
- **Nextflow module:** Published process with configurable CPU/memory
- **Snakemake rule:** Provided in documentation

### 11.4 Programmatic API

```python
from mDeepFRI.pipeline import load_query_file, hierarchical_database_search, predict_protein_function
```

---

## 12. Modularity and Future Extension

### 12.1 Plugin Architecture

Define `FeatureProvider` and `StructureSearchBackend` interfaces:

```python
class FeatureProvider(Protocol):
    def search(self, query_sequences: dict[str, str]) -> dict[str, Any]: ...
    def extract_features(self, search_results: Any) -> dict[str, np.ndarray]: ...

class StructureSearchBackend(Protocol):
    def search(self, query_fasta: Path, databases: list[Path],
               threads: int) -> SearchResults: ...
```

### 12.2 PPI Extension Path

1. **Immediate (v1):** Post-hoc PPI context — use STRING/IntAct to re-rank predictions
2. **Future (v2):** Multi-graph GCN with separate structure and PPI branches, merged at pooling layer
3. The `MultiGraphConv` layer in DeepFRI already supports multiple adjacency matrices

### 12.3 Database Abstraction

Each structure database is described by a manifest (Section 4.3) and a pluggable header parser. Adding a new database requires only:
1. Place the FoldComp files in a directory
2. Create or auto-generate a `manifest.json`
3. Register any custom header parser (optional — auto-detection handles standard formats)

---

## 13. Testing and Validation

### 13.1 Unit Tests

| Component | Key Test | Acceptance |
|-----------|----------|------------|
| Contact map | Symmetry, binary, diagonal zero | `np.allclose(cmap, cmap.T)` |
| Alignment | Known alignment → expected mapped contacts | Manual verification |
| Non-standard AA | MSE→MET, HYP→PRO | Table lookup |
| ONNX vs TF | 100 proteins, same predictions | Max diff < 0.005 |
| Header parsing | All known formats + malformed | No crashes, correct IDs |

### 13.2 Integration Tests

| Test | Input | Expected |
|------|-------|----------|
| End-to-end | 10 known PDB proteins | Predictions match known GO terms |
| CNN fallback | 10 proteins, no structural homologs | Valid CNN predictions |
| Shrinking query | 100 proteins, 3 databases | Correct query reduction |
| Failed PDB re-search | Protein matching problematic PDB | Falls through to Tier 2 |
| FoldComp header detection | Multiple database formats | Correct parsing for each |

### 13.3 Validation Benchmarks

1. **ONNX numerical fidelity** (Section 6.3): 100 proteins, cross-platform
2. **Contact threshold comparison** (Section 2.3): 1,000 UHGP proteins at 6 Å vs 10 Å
3. **Identity threshold validation** (Section 1.1): PyOpal vs MMseqs2 identity agreement rate
4. **Gap heuristic impact** (Section 3.4): GCN vs CNN for high-artificial-contact proteins
5. **UHGP full run:** 200K proteins, concordance with eggNOG (target: ≥70% at score≥0.2)
6. **CAFA-style:** Fmax ≥0.5 for MF-GO on held-out PDB proteins

### 13.4 Performance Benchmarks

- Wall-clock time at 1K, 10K, 100K, 200K proteins
- Peak memory usage at each scale
- GPU utilization (if available)
- Scaling curves: threads vs. speedup

---

## 14. Resource Requirements

### 14.1 Minimal (Biologist's Laptop)

| Resource | Requirement |
|----------|------------|
| CPU | 4+ cores |
| RAM | 16 GB |
| Disk | 2.5 GB min, 15 GB with databases |
| GPU | Not required |
| OS | Linux, macOS (including Apple Silicon) |

200K proteins: ~24-48 hours. Recommend running overnight with `--skip-matrix --remove-intermediate`.

### 14.2 Full (HPC)

| Resource | Requirement |
|----------|------------|
| CPU | 16-64 cores |
| RAM | 64-128 GB |
| Disk | 50-100 GB |
| GPU | NVIDIA ≥8 GB VRAM |

200K proteins: ~2-4 hours. Use `--tmpdir` for fast local scratch.

---

## 15. Implementation Sequencing

### Phase 1: Core Pipeline + Critical Validations (Weeks 1-4)

1. ONNX model conversion + numerical fidelity validation (Section 6)
2. Cython modules (contact_map_utils.pyx, predict.pyx)
3. MMseqs2 integration with shrinking query + failed-ID re-search
4. FoldComp database management with manifest system (Section 4)
5. PyOpal alignment with dual-identity reporting (Section 1)
6. Pipeline orchestration
7. **Validation gate:** ONNX fidelity tests must pass before proceeding

### Phase 2: CLI + Packaging (Weeks 4-5)

1. Click CLI with all parameters
2. PyPI packaging with Cython build
3. Model weight distribution
4. Error handling and help text

### Phase 3: Interpretability + Quality (Weeks 5-7)

1. Confidence stratification with threshold-adjacent flagging
2. Artificial contact fraction tracking (Section 3)
3. GO propagation
4. GradCAM saliency (optional TF dependency)

### Phase 4: Critical Threshold Validation (Weeks 7-9)

1. 6 Å vs 10 Å empirical comparison (Section 2)
2. Identity threshold validation — MMseqs2 vs PyOpal agreement (Section 1)
3. Gap heuristic impact assessment (Section 3)
4. Contact map quality stratified by identity bins

### Phase 5: Workflow Integration + Scale Validation (Weeks 9-12)

1. Docker/Singularity container
2. Nextflow/Snakemake modules
3. Full UHGP 200K run
4. eggNOG concordance validation
5. Foldseek experimental backend (Section 5)

---

## 16. Risk Register

| Risk | Severity | Mitigation |
|------|----------|------------|
| ONNX numerical divergence at score threshold | High | Validation protocol (Section 6), threshold-adjacent flagging |
| 6 Å threshold discards useful contacts | Medium | Empirical comparison, adaptive threshold by pLDDT |
| generated_contacts=2 noise for insertion-rich proteins | Medium | Artificial contact fraction tracking, adaptive heuristic |
| FoldComp header format changes | Medium | Manifest system, auto-detection, pluggable parsers |
| MMseqs2/PyOpal identity disagreement | High | Dual-identity reporting, secondary PyOpal threshold |
| Memory exhaustion for large proteins | Medium | Sparse contact maps, individual processing for >2000 residues |
| Thread oversubscription | Low | Global thread budget, OMP_NUM_THREADS=1 with multiprocessing |
| PDB formatting failures propagating silently | Medium | Explicit error catching, failed-ID re-search mechanism |
| Hierarchical search complexity limiting maintainability | Low | StructureSearchBackend abstraction, Foldseek experiment |
