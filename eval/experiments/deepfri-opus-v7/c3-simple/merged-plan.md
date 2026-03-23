# Merged Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

### Executive Summary

This plan transforms DeepFRI from a single-protein annotation tool into a metagenomics-scale pipeline capable of annotating 200K+ proteins from the UHGP catalog. The architecture follows the proven mDeepFRI approach — hierarchical MMseqs2 homolog search, FoldComp-compressed structure databases, PyOpal alignment, contact map transfer, and ONNX inference — while incorporating: (1) critical scrutiny of key thresholds and heuristics with empirical validation protocols, (2) clean stage separation with typed data contracts and swappable components, (3) performance optimizations for memory, threading, and I/O at scale, and (4) robust data integrity validation, input sanitization, and provenance verification.

The plan is grounded in the actual DeepFRI codebase (TensorFlow GCN with LSTM-LM features, GradCAM saliency, CNN fallback branch) and the mDeepFRI reference implementation (pipeline.py, mmseqs.py, alignment.py, predict.pyx, contact_map_utils.pyx).

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 Problem Analysis

The original DeepFRI requires a protein 3D structure (PDB format) to construct a C-alpha contact map (NxN binary matrix, thresholded at 6–10 Å) for GCN input. Most metagenomic proteins lack experimental structures. Computing structures de novo via AlphaFold2 or ESMFold for 200K proteins is prohibitively expensive (~280–700 GPU-hours for AlphaFold2).

### 1.2 Tiered Strategy: Homolog-Based Structure Transfer

The core insight from mDeepFRI (Maranga et al. 2023) is that **the query protein's own structure is not needed** — a structural homolog's contact map can be transferred via sequence alignment. This achieves 99% annotation coverage versus 12% for orthology-only methods.

**Tier 1: Experimental structures (PDB100)**
- Search query sequences against PDB100 using MMseqs2 (sensitivity=5.7, e-value≤1e-3)
- Filter: sequence identity ≥50% (MMseqs2) AND PyOpal re-verified ≥45%, query and target coverage ≥90%
- Keep top-5 hits per query by bitscore; PyOpal selects the best alignment
- Expected UHGP coverage: ~5%
- Note: PDB100 is searched first but NOT excluded from re-search if hits have high PDB formatting failure rate (~10%)

**Tier 2: AlphaFold DB predicted structures (afdb_swissprot_v4)**
- Search remaining unaligned queries against AlphaFold SwissProt (FoldComp-compressed)
- Same MMseqs2 parameters as Tier 1
- Expected additional coverage: ~40–55%
- Rationale: AlphaFold SwissProt predictions are high-confidence (median pLDDT > 80)
- Adaptive contact threshold: 6 Å for pLDDT>80, 10 Å for pLDDT 50–80 (see Section 2.3)

**Tier 3: ESMFold Atlas / high-quality clustered structures (highquality_clust30)**
- Search remaining unaligned queries against clustered high-quality predictions
- Pre-filter using known error ID blocklist (`highquality_clust30_error_ids.json` — JSON, not pickle; see Section 9.4)
- Expected additional coverage: ~20–35%

**Tier 4: CNN fallback (sequence-only)**
- Proteins without acceptable structural homologs are annotated using DeepFRI's CNN branch
- CNN takes only the one-hot encoded sequence (Nx26 matrix) — no contact map required
- Expected coverage: ~5–15% of proteins
- Biological justification: Gligorijević et al. 2021 Fig. 2a shows LSTM-LM features carry the largest weight; CNN still provides useful annotations at lower specificity

### 1.3 Shrinking Query Mechanism

After searching each database, sequences that found hits are removed from the query set for subsequent databases. PDB100 is **exempted** because its structures have a ~10% contact map failure rate due to PDB formatting inconsistencies — proteins that fail PDB contact map extraction must fall through to predicted structure databases.

**Performance impact for 200K proteins:**
- If PDB100 covers 5% (10K proteins) and AlphaFold covers 55% (110K), the ESM/highquality search operates on only ~80K proteins (40% of dataset)
- MMseqs2 search time scales roughly linearly with query set size, yielding ~2.5x total speedup versus searching all 200K against every database

**Critical correctness constraint:** The shrinking query must handle the case where a protein finds a hit in Tier 1 (PDB100) but contact map extraction fails. Maintain a `failed_ids` set alongside `matched_ids`, and include `failed_ids` in subsequent searches. Implementation uses the `allows_shrinking_query` property from `StructureDatabaseRegistry` (Section 3.3) rather than fragile string matching.

### 1.4 Contact Map Alignment from Homolog to Query

For each query with a structural homolog:
1. Extract C-alpha coordinates from the homolog structure (biotite for PDB/mmCIF, FoldComp decompression for predicted structures)
2. Compute contact map from C-alpha coordinates at configurable threshold (Cython-optimized `pairwise_sqeuclidean` with OpenMP `prange`)
3. Sparsify contact map: `np.argwhere(cmap == 1)` — store only non-zero entries
4. Align contact map from target to query using gapped alignment strings from PyOpal (Cython `align_contact_map` with `generated_contacts=2` gap-fill heuristic)
5. Result: query-length NxN binary contact map suitable for GCN input

### 1.5 Contact Map Data Integrity Validation [Source: security]

Contact maps transferred from structural homologs may be silently corrupted. A corrupted contact map passed to the GCN will produce confidently wrong predictions without any error signal. Defense-in-depth validation:

**Layer 1 — Coordinate extraction validation (before contact map computation):**
```python
class ValidatedCAlphaCoordinates(CAlphaCoordinates):
    def __init__(self, structure_id: str, coords: np.ndarray):
        super().__init__(structure_id, coords)
        if coords.shape[0] < 10:
            raise ContactMapIntegrityError(
                f"Structure {structure_id}: only {coords.shape[0]} C-alpha atoms — likely truncated")
        if not np.all(np.isfinite(coords)):
            raise ContactMapIntegrityError(
                f"Structure {structure_id}: non-finite coordinate values detected")
        coord_range = np.ptp(coords, axis=0)
        if np.any(coord_range > 2000) or np.all(coord_range < 1.0):
            raise ContactMapIntegrityError(
                f"Structure {structure_id}: coordinate range {coord_range} outside plausible bounds")
```

**Layer 2 — Contact map geometric validation (after computation):**
```python
def validate_contact_map(cmap: np.ndarray, seq_length: int, structure_id: str):
    if cmap.shape[0] != seq_length or cmap.shape[1] != seq_length:
        raise ContactMapIntegrityError(f"{structure_id}: shape mismatch")
    if not np.allclose(cmap, cmap.T):
        raise ContactMapIntegrityError(f"{structure_id}: not symmetric")
    if not np.all(np.isin(cmap, [0, 1])):
        raise ContactMapIntegrityError(f"{structure_id}: non-binary values")
    if not np.all(np.diag(cmap) == 1):
        raise ContactMapIntegrityError(f"{structure_id}: diagonal not all 1s")
    contact_density = np.sum(cmap) / (seq_length * seq_length)
    if contact_density < 0.001 or contact_density > 0.5:
        raise ContactMapIntegrityError(f"{structure_id}: density {contact_density:.4f} outside [0.001, 0.5]")
```

**Layer 3 — Post-alignment validation:** Verify aligned contact map has at least `min(10, 0.01 * seq_length)` non-diagonal contacts.

**Layer 4 — Database-level monitoring:** Track per-database contact map failure rates; abort if exceeding 25% (configurable). Write all failures to `contact_map_failures.tsv` audit log.

### 1.6 Handling Known Hard Problems

- **PDB formatting inconsistencies (~10% failure rate):** Catch `IndexError` and `ContactMapIntegrityError` during `align_contact_map`, log warning, fall through to predicted structure databases or CNN
- **FoldComp header inconsistencies:** Use manifest-based parsing (Section 3.4) instead of directory name matching
- **Broken structures in highquality_clust30:** Pre-filter using JSON error ID list with integrity verification (Section 9.4)
- **Non-standard amino acids:** 193-entry substitution table from OpenMM/pdbfixer (e.g., MSE→MET, HYP→PRO, CSO→CYS)
- **Selenoproteins:** Remove sequences containing selenocysteine (U) before alignment (U not in PyOpal alphabet)
- **UniProt header parsing:** Detect pipe-delimited format (`sp|P12345|PROT_HUMAN`), extract accession with input sanitization (Section 9.2)
- **Gzip vs bgzip:** pysam's FastaFile requires bgzip; silently re-encode standard gzip via `tabix_compress`

---

## 2. Critical Examination of Key Thresholds and Heuristics [Source: critical-review]

### 2.1 The 50% Sequence Identity Assumption

**Problem 1: MMseqs2 vs. PyOpal identity divergence.** MMseqs2 computes identity from local alignment with a reduced amino acid alphabet for prefiltering, while PyOpal performs full Smith-Waterman with VTML80 scoring. For the same protein pair, identity values can diverge by 5–15% in the twilight zone (30–60% identity).

**Mitigation:**
1. After PyOpal alignment, re-check identity against a secondary threshold (PyOpal identity ≥ 45%) rather than assuming MMseqs2's identity is authoritative
2. Report both identities in output metadata so users can filter downstream
3. For proteins in the "disagreement zone" (MMseqs2 ≥50%, PyOpal <45%), fall through to the next database tier or CNN fallback

**Problem 2: Identity alone is insufficient.** Two proteins at 55% identity may have different contact patterns if divergence is concentrated in loop regions. The Maranga et al. concordance rate of ~70% with eggNOG suggests ~30% of predictions may be affected.

**Mitigation:** Graduated confidence scheme: identity ≥70% = high structural confidence, 50–70% = moderate, <50% = CNN fallback. More informative than a binary cutoff.

### 2.2 The 90% Coverage Threshold for Metagenomic Proteins [Source: critical-review]

The 90% bidirectional coverage threshold ensures the structural homolog covers nearly the full query protein. This is appropriate for well-characterized proteins but may be too stringent for metagenomic proteins with domain accretion or N/C-terminal extensions common in microbial proteins.

**The asymmetric coverage consideration:** Query coverage (how much of the query is aligned) and target coverage (how much of the template is aligned) serve different purposes. High query coverage ensures the contact map covers the full query; high target coverage ensures the template structure is representative. For metagenomic proteins with novel N/C-terminal extensions:

- **Query coverage at 90%:** Appropriate — ensures most of the query gets a structure-based prediction
- **Target coverage at 80%:** May be acceptable — the template's core domain is still well-represented even if the query has extensions the template lacks

**Recommendation:** For UHGP specifically, evaluate whether lowering target coverage to 80% (while keeping query coverage at 90%) increases GCN annotation rate without degrading prediction quality. This is particularly relevant for Tiers 2–3 where predicted structures may themselves be shorter than the full-length metagenomic ORFs.

**Validation protocol:**
1. Run the pipeline on 10K UHGP proteins at 90%/90% (current) and 90%/80% (relaxed target)
2. Compare: annotation coverage increase, Fmax score distribution, eggNOG concordance
3. If coverage increases >5% with Fmax degradation <0.02, adopt the relaxed threshold as default for metagenomic inputs
4. Expose as `--min-query-coverage` and `--min-target-coverage` CLI parameters (both default 0.9)

### 2.3 The 6-Ångström Contact Threshold

The original DeepFRI used **10 Å** for contact maps; mDeepFRI uses **6 Å**. This is a significant undocumented change with important implications:

**Arguments for 6 Å:** Sparser graphs reduce memory; contacts represent direct physical interactions; more reliable for predicted structures.

**Arguments against 6 Å:** The GCN was **trained** on 10 Å maps — using 6 Å at inference means sparser graphs than training data. For predicted structures with lower pLDDT, small coordinate errors (~1–2 Å) cause contacts to appear/disappear at 6 Å but not at 10 Å.

**Recommendation — Adaptive threshold based on structure source:**
- Experimental PDB structures: 6 Å (high coordinate accuracy)
- AlphaFold structures with pLDDT > 80: 6 Å
- AlphaFold/ESMFold structures with pLDDT 50–80: 10 Å (more robust to coordinate noise)
- Configurable via `--angstrom-contact-thresh` (default: 6.0) and `--adaptive-contact-thresh` flag

**Validation requirement:** Run predictions on 1,000 UHGP proteins at both 6 Å and 10 Å. Compare Fmax scores against eggNOG/UniProt annotations. If 10 Å performs comparably or better, reconsider the default.

**Memory impact at 10 Å:** ~4x more contacts for a 500-residue protein. Mitigate by keeping contact maps in sparse format (`np.argwhere`) and densifying only at ONNX input time (Section 4.2).

### 2.4 The `generated_contacts=2` Gap Heuristic

When aligning a contact map from a template to a query, insertions in the query have no structural information. The `generated_contacts=2` heuristic connects each inserted residue to its 2 nearest aligned neighbors. For metagenomic proteins with large insertions (common in UHGP), this creates biologically implausible linear chains through insertion regions.

**Quantified risk:** ~20–30% of alignments will have insertions >10 residues; ~5–10% will have single insertions >20 residues. For a 300-residue protein with 50 artificial contacts, ~17% of edges are heuristic.

**Mitigations:**
1. **Track and report artificial contact fraction** (`n_generated_contacts / n_total_contacts`). Flag proteins where ratio exceeds 20% as "low structural confidence"
2. **Adaptive heuristic:** `generated_contacts=2` for short insertions (≤5 residues), `generated_contacts=0` for long insertions (>10 residues)
3. **Validation:** Compare GCN predictions for high-artificial-contact proteins against CNN-only predictions. If GCN is not significantly better, the heuristic contacts are not helping

---

## 3. Maintainability Architecture: Stage Separation and Extensibility [Source: maintainability]

### 3.1 Pipeline Stage Interfaces

The pipeline is decomposed into five stages, each communicating through explicit, typed data contracts:

```
Stage 1: Search      → produces SearchResult
Stage 2: Align       → produces AlignmentResult
Stage 3: ContactMap  → produces ContactMapResult
Stage 4: Predict     → produces PredictionResult
Stage 5: Output      → produces results.tsv, alignment_summary.tsv
```

**Formal data contracts:**

```python
@dataclass(frozen=True)
class SearchHit:
    query_id: str
    target_id: str
    identity: float
    query_coverage: float
    target_coverage: float
    evalue: float
    bitscore: float
    database_name: str

@dataclass
class SearchResult:
    hits: Dict[str, List[SearchHit]]  # query_id -> top-k hits
    unmatched_queries: Set[str]

@dataclass
class AlignmentResult:
    query_name: str
    query_sequence: str  # ungapped
    target_name: str
    target_sequence: str  # ungapped
    gapped_query: str
    gapped_target: str
    query_identity: float
    query_coverage: float
    target_coverage: float
    db_name: str
    coords: Optional[np.ndarray] = None  # C-alpha coordinates

@dataclass(frozen=True)
class ContactMapResult:
    alignment: AlignmentResult
    contact_map: Optional[np.ndarray]  # NxN binary, None if alignment failed
    artificial_contact_frac: float = 0.0  # generated_contacts / total_contacts

@dataclass
class PredictionResult:
    protein_id: str
    network_type: str  # "gcn" or "cnn"
    mode: str  # "mf", "bp", "cc"
    go_terms: List[Tuple[str, str, float]]  # (GO ID, name, score)
    alignment_info: Optional[AlignmentResult]
    cmap_validated: bool = True
```

**Key maintainability property:** Each stage depends ONLY on the output dataclass of the previous stage. MMseqs2 can be replaced with Foldseek without changing alignment or prediction code. The predictor can be tested with synthetic `ContactMapResult` objects.

### 3.2 Swappable Contact Map Alignment Strategy

```python
class ContactMapAligner(Protocol):
    def align(self, alignment: AlignmentResult,
              threshold: float,
              generated_contacts: int) -> ContactMapResult: ...
```

**Current implementation — `CythonContactMapAligner`:** Extracts coordinates, computes pairwise distances, aligns via Cython `align_contact_map`. Catches `IndexError` and `ContactMapIntegrityError`, returning `ContactMapResult(contact_map=None)` on failure.

**Alternative implementations:** `FoldseekContactMapAligner`, `PrecomputedContactMapAligner`, `ESMFoldContactMapAligner`.

### 3.3 Extensible Structure Database Abstraction

```python
@dataclass
class DatabaseConfig:
    name: str
    foldcomp_path: Path
    header_correction: Optional[str] = None  # sed command, or None
    error_ids_path: Optional[Path] = None    # blocklist JSON, or None
    allows_shrinking_query: bool = True       # False for PDB100
    evidence_tier: int = 1                    # 1=experimental, 2=predicted high, 3=predicted variable

class StructureDatabaseRegistry:
    _KNOWN_DATABASES = {
        "pdb100": DatabaseConfig(
            name="pdb100", foldcomp_path=Path("pdb100"),
            allows_shrinking_query=False, evidence_tier=1),
        "afdb_swissprot_v4": DatabaseConfig(
            name="afdb_swissprot_v4", foldcomp_path=Path("afdb_swissprot_v4"),
            evidence_tier=2),
        "highquality_clust30": DatabaseConfig(
            name="highquality_clust30", foldcomp_path=Path("highquality_clust30"),
            error_ids_path=Path("assets/highquality_clust30_error_ids.json"),
            evidence_tier=2),
        "esmatlas_v2023_02": DatabaseConfig(
            name="esmatlas_v2023_02", foldcomp_path=Path("esmatlas_v2023_02"),
            header_correction=r"sed -i 's/^>\(ESMFOLD V0 PREDICTION FOR \)\(.*\)/>\2/'",
            evidence_tier=3),
    }

    @classmethod
    def get_config(cls, db_name: str) -> DatabaseConfig:
        if db_name in cls._KNOWN_DATABASES:
            return cls._KNOWN_DATABASES[db_name]
        return DatabaseConfig(name=db_name, foldcomp_path=Path(db_name), evidence_tier=3)

    @classmethod
    def register(cls, config: DatabaseConfig):
        cls._KNOWN_DATABASES[config.name] = config
```

Adding a new database requires ONLY a new `DatabaseConfig` entry — no changes to search, alignment, or prediction code. The `allows_shrinking_query` boolean replaces the fragile `if 'pdb100' not in db.name` string check.

### 3.4 FoldComp Database Header Management [Source: critical-review]

Instead of inferring format from directory name, use a database manifest system:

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

**Header format auto-detection:** Sample 10 entries from the database, apply regex patterns for known formats (UniProt accession, PDB chain, ESM Atlas MGnify ID), and infer the format. Log the detected format and warn if confidence is low.

**Pluggable header parsers:**
```python
class HeaderParser(Protocol):
    def parse(self, header: str) -> StructureID: ...
    def requires_sed_correction(self) -> bool: ...
```

**Graceful degradation:** If header parsing fails for a specific entry, log the error and skip that entry. Track skip rates; warn if >5% are unparseable.

### 3.5 Hierarchical Search vs. Foldseek Unified Index [Source: critical-review]

**Do not replace the hierarchical approach in v1.** Instead:

1. Abstract search behind a `StructureSearchBackend` interface:
```python
class StructureSearchBackend(Protocol):
    def search(self, query_fasta: Path, databases: List[Path],
               threads: int) -> SearchResults: ...
```

2. Add Foldseek as an experimental alternative (`--search-backend foldseek`), maintaining hierarchical MMseqs2 as default

3. Run side-by-side comparison on UHGP 200K: hierarchical MMseqs2 vs. unified Foldseek. Measure coverage (target: ≥99%), concordance (target: ≥95%), wall-clock time, and TM-score of matches

4. If Foldseek achieves equivalent coverage and quality, migrate to it in v2

### 3.6 Scoring Matrix and GO Ontology Upgrade Strategy [Source: maintainability]

**Scoring matrix (VTML80):** Exposed as CLI parameter `--scoring-matrix`. PyOpal accepts any `ScoringMatrix` from the `scoring_matrices` package. Changing the matrix requires revalidating only the alignment stage — contact maps and predictions are unaffected.

**Concrete revalidation protocol for scoring matrix change:**
```bash
# 1. Run alignment with old and new matrix on 1000 test proteins
mdeepfri search-databases -i test_1000.fasta -o old/ --scoring-matrix VTML80
mdeepfri search-databases -i test_1000.fasta -o new/ --scoring-matrix VTML200
# 2. Compare alignment identity distributions
python compare_alignments.py old/alignment_summary.tsv new/alignment_summary.tsv
# 3. End-to-end prediction comparison
mdeepfri predict-function -i test_1000.fasta -o old_pred/ --scoring-matrix VTML80
mdeepfri predict-function -i test_1000.fasta -o new_pred/ --scoring-matrix VTML200
python compare_predictions.py old_pred/results.tsv new_pred/results.tsv
```

**GO ontology upgrade:** GO propagation is an **optional post-processing step** (`--propagate-go-terms`). Core predictions output raw GO term IDs/scores independent of ontology version. Upgrading the ontology never requires rerunning the expensive search/alignment/inference pipeline.

**Concrete revalidation protocol for GO ontology update:**
```bash
# 1. Download old and new OBO files
wget -O go-basic-old.obo "https://release.geneontology.org/2024-01-17/ontology/go-basic.obo"
wget -O go-basic-new.obo "https://release.geneontology.org/2025-01-15/ontology/go-basic.obo"
# 2. Run propagation with both on existing results
python go_propagation.py --obo go-basic-old.obo --input results.tsv --output propagated_old.tsv
python go_propagation.py --obo go-basic-new.obo --input results.tsv --output propagated_new.tsv
# 3. Diff: added/removed GO terms, changed relationships
python compare_go_propagation.py propagated_old.tsv propagated_new.tsv
```

---

## 4. Inference Optimization for Processing 200K+ Proteins [Source: performance]

### 4.1 ONNX Conversion and Numerical Fidelity

Convert all DeepFRI models (GCN and CNN, for MF/BP/CC/EC — 8 models) from TensorFlow to ONNX via `tf2onnx` (opset 13). Automatic CUDA detection: `["CUDAExecutionProvider", "CPUExecutionProvider"]`. Expected 2–12x speedup.

**Numerical fidelity validation protocol [Source: critical-review]:**

1. **Reference comparison:** Run inference on 100 diverse proteins through both TF and ONNX. Acceptance criteria:
   - Maximum absolute difference < 0.005
   - Threshold-crossing changes (at score=0.1) < 1% of total predictions
   - Pearson correlation of full prediction vectors > 0.9999

2. **Platform-specific validation:** Repeat on Linux x86_64 (CPU), Linux x86_64 (CUDA GPU), macOS ARM. Cross-platform max absolute difference < 0.01.

3. **Edge-case proteins:** Very short (30–50 residues), very long (>1000), unusual composition, many GO terms near 0.1 threshold.

4. **Threshold-adjacent flagging:** Report all predictions with score ≥0.05 in full output. Mark predictions in the 0.05–0.15 range as "threshold-adjacent" in metadata, making output robust to small numerical differences.

5. **Hash-based model integrity:** Store SHA-256 hashes for ONNX model files. Verify on load (Section 9.3).

**Validation gate:** ONNX fidelity tests must pass before proceeding to deployment.

### 4.2 Addressing Quadratic Memory Cost of Dense NxN Contact Maps

Dense NxN contact maps: L=1000 → 4 MB; L=2000 → 16 MB; L=5000 → 100 MB per protein (float32).

**Strategy: Sparse representation with lazy densification**

1. Store contact maps as sparse coordinate lists `np.argwhere(cmap == 1)` throughout the pipeline (10–20x reduction)
2. Convert to dense NxN only at ONNX `forward_pass()`, one protein at a time
3. Per-protein inference (current mDeepFRI approach) is memory-optimal — never holds multiple dense NxN matrices
4. Proteins exceeding 5000 residues: CNN-only processing (contact map >100 MB, alignment quality degrades)
5. Memory budget enforcement: before densifying, check `L² × 4 bytes` against 500 MB limit (configurable); fall back to CNN if exceeded

### 4.3 GPU Utilization Balancing: GCN vs CNN Branches

**Sequential mode processing with GPU memory recycling:**
1. Load GCN model for mode X (e.g., MF) → process all structure-aligned proteins → `del gcn_session`
2. Load CNN model for mode X → process all unaligned proteins → `del cnn_session`
3. Repeat for BP, CC, EC
4. Only one model (~2 GB VRAM) loaded at any time

**For workstations with ≥16 GB VRAM:** Load GCN and CNN simultaneously (~4 GB), interleave predictions.

**CUDA provider configuration:**
```python
cuda_options = {
    "cudnn_conv_algo_search": "DEFAULT",
    "gpu_mem_limit": int(2 * 1024**3),
    "arena_extend_strategy": "kSameAsRequested"
}
```

### 4.4 Length-Sorted Batching

**Sort all proteins by sequence length** (already in mDeepFRI pipeline.py lines 528–532). Bucket into length-homogeneous groups: [0–200], [200–500], [500–1000], [1000–2000], [2000–5000]. Process from shortest to longest for early progress feedback.

**Adaptive batch sizing for GPU:**
```python
def compute_batch_size(max_length: int, vram_budget_mb: int = 2000) -> int:
    per_protein_mb = (max_length**2 * 4 + max_length * 26 * 4) / (1024**2)
    return max(1, int(vram_budget_mb / per_protein_mb))
```
- L=200: batch_size ≈ 32; L=500: batch_size ≈ 4; L=1000: batch_size ≈ 1

**GPU mini-batching opportunity [Source: performance]:** The current mDeepFRI implementation performs per-protein inference (batch_size=1). For GPU deployments, true mini-batching within length buckets can significantly improve throughput by amortizing kernel launch overhead. Recommended batch sizes: 8–32 for proteins <500 residues, 1–4 for proteins >1000 residues. This requires padding shorter sequences within a bucket to the bucket's max length, which is acceptable given the length-homogeneous bucketing above. CPU deployments should retain per-protein inference to minimize memory pressure.

### 4.5 Multiprocessing Coordination

**Centralized thread budget with phase-based allocation:**

| Phase | Component | Thread allocation | Notes |
|-------|-----------|-------------------|-------|
| 1. Search | MMseqs2 `--threads` | TOTAL_THREADS | I/O + compute bound |
| 2. Align | PyOpal `Pool(TOTAL_THREADS)` | TOTAL_THREADS | CPU bound, SIMD |
| 3. Contact maps | `Pool(TOTAL_THREADS/2)` + OpenMP `prange(nthreads=2)` | TOTAL_THREADS | Nested parallelism |
| 4. Inference | ONNX `intra_op_num_threads=TOTAL_THREADS` | TOTAL_THREADS | Compute bound |

**OpenMP control:** `OMP_NUM_THREADS=1` when using multiprocessing pools; `OMP_WAIT_POLICY=PASSIVE`. Never have two active `Pool` instances simultaneously.

### 4.6 Overlapping FoldComp Decompression with Contact Map Computation

**Producer-consumer pipeline with prefetching:**
```
[FoldComp decompression workers] → Queue(maxsize=100) → [Contact map computation workers]
```
- Stage 1 (I/O-bound): N/4 workers decompress FoldComp entries, extract C-alpha coordinates
- Stage 2 (CPU-bound): 3N/4 workers compute pairwise distances, generate contact maps
- Prefetch buffer hides decompression latency
- For <1000 proteins, use simpler sequential approach (overhead exceeds benefit)
- Expected savings: ~15–25% wall time reduction for contact map phase

### 4.7 Disk I/O Management

1. **Default: `--skip-matrix`** for large runs — write only filtered results (score ≥0.1) to `results.tsv`
2. **Streaming writes:** Open output file once, write incrementally, flush every 1000 proteins
3. **Compressed output:** `--compress-output` writes gzipped TSV (~5x reduction, minimal CPU overhead with `gzip.open(level=1)`)
4. **Chunked matrix output (when requested):** Process in chunks of 10K, write separate files, provide merge utility
5. **Temp file management:** `--tmpdir` for fast local scratch; warn if available space <5 GB

### 4.8 Checkpoint/Resume [Source: performance]

Track processed protein IDs in `checkpoint.json`. On restart, skip already-processed proteins. Atomic writes prevent checkpoint corruption on interruption. Validate checkpoint on resume.

### 4.9 Performance Targets

| Configuration | Hardware | 200K proteins | Per-protein | Bottleneck |
|---------------|----------|---------------|-------------|------------|
| **Minimal** | Laptop, 4 cores, no GPU, 16 GB RAM | ~24–48 hours | ~0.4–0.9 sec | ONNX CPU inference |
| **Standard** | Workstation, 16 cores, 64 GB RAM | ~6–12 hours | ~0.1–0.2 sec | MMseqs2 search + alignment |
| **Full** | HPC, 32 cores, A100 GPU, 128 GB RAM | ~2–4 hours | ~0.04–0.07 sec | MMseqs2 search |

**Bottleneck breakdown (200K proteins, standard hardware):**
- MMseqs2 search (3 databases): ~30% wall time
- PyOpal alignment + contact map alignment: ~25%
- FoldComp decompression + coordinate extraction: ~15%
- ONNX inference (GCN + CNN, 3 modes): ~20%
- I/O and formatting: ~10%

**Key performance indicators:**
- Proteins processed per minute (target: >140/min standard, >830/min full)
- GPU utilization during inference (target: >70% on full hardware)
- Peak memory usage (target: <12 GB standard, <32 GB full)

**Memory budget by phase (standard: 64 GB RAM):**

| Phase | Peak memory | Notes |
|-------|-------------|-------|
| MMseqs2 search | ~8–16 GB | Database index in memory |
| PyOpal alignment | ~2–4 GB | Pool workers × alignment buffers |
| Contact map computation | ~4–8 GB | Dense NxN matrices, one at a time |
| ONNX inference (GCN) | ~4–6 GB (CPU) / ~2 GB VRAM (GPU) | Model + input tensors |
| ONNX inference (CNN) | ~2–3 GB (CPU) / ~2 GB VRAM (GPU) | Model + sequence tensor only |

---

## 5. Strategies for Leveraging Protein Structures for Novel Microbial Targets

### 5.1 Hierarchical FoldComp Database Strategy

| Database | Coverage | Quality | Size (compressed) |
|----------|----------|---------|-------------------|
| PDB100 (ColabFold) | ~200K experimental chains | Gold standard | ~2 GB |
| afdb_swissprot_v4 | ~540K AlphaFold structures | High (pLDDT>80) | ~3 GB |
| highquality_clust30 | Clustered high-quality subset | High | ~8 GB |
| esmatlas_v2023_02 | ~770M ESMFold structures | Variable | ~100+ GB |

**Recommended database chain for UHGP gut microbiome proteins:** PDB100 → afdb_swissprot_v4 → highquality_clust30.

### 5.2 FoldComp Structure Validation Guards [Source: security]

```python
def safe_foldcomp_decompress(db_path: str, entry_id: str) -> str:
    import foldcomp
    try:
        with foldcomp.open(db_path) as db:
            pdb_string = db[entry_id]
    except (KeyError, RuntimeError, IndexError) as e:
        raise FoldCompDecompressionError(
            f"FoldComp decompression failed for {entry_id} in {db_path}: {e}")

    if not pdb_string or len(pdb_string) < 100:
        raise FoldCompDecompressionError(
            f"FoldComp entry {entry_id}: decompressed output empty or truncated")

    atom_lines = [l for l in pdb_string.split('\n') if l.startswith('ATOM')]
    if len(atom_lines) < 10:
        raise FoldCompDecompressionError(
            f"FoldComp entry {entry_id}: only {len(atom_lines)} ATOM records")

    ca_lines = [l for l in atom_lines if l[12:16].strip() == 'CA']
    if len(ca_lines) < 5:
        raise FoldCompDecompressionError(
            f"FoldComp entry {entry_id}: only {len(ca_lines)} C-alpha atoms")

    return pdb_string
```

**Database-level integrity check:** `mdeepfri validate-database -d /path/to/db --sample-size 200` spot-checks entries for corruption. Warn if failure rate >5%.

### 5.3 Database Selection for Novel Microbial Targets

For gut microbiome proteins from UHGP, many targets come from poorly characterized taxa:
1. PDB100 for proteins with close experimental homologs
2. AlphaFold SwissProt for proteins from model organisms (Bacteroides, E. coli, etc.)
3. highquality_clust30 for truly novel proteins from uncultured organisms
4. CNN fallback for "dark matter" proteins — Maranga et al. showed 99% annotation coverage at score≥0.2

---

## 6. CLI and Packaging Design

### 6.1 Installation

Target: `pip install mdeepfri && mdeepfri predict-function -i proteins.fasta -o results/`

**Package structure:**
```
mdeepfri/
├── __init__.py
├── cli.py              # Click-based CLI entry point
├── pipeline.py          # Orchestration logic
├── alignment.py         # PyOpal alignment with multiprocessing.Pool
├── bio_utils.py         # Structure loading, coordinate extraction, AA substitution
├── contact_map.py       # ContactMap / DistanceMap classes + validation
├── contact_map_utils.pyx # Cython: pairwise_sqeuclidean, align_contact_map
├── database.py          # FoldComp database management + StructureDatabaseRegistry
├── mmseqs.py            # MMseqs2 bindings, QueryFile, search
├── predict.pyx          # Cython ONNX predictor: seq2onehot, forward_pass
├── pdb.py               # PDB100 handling with multiprocessing
├── go_propagation.py    # GO-term true-path propagation via obonet
├── security.py          # Input validation, provenance checks
├── utils.py             # Shell commands, FASTA I/O, bgzip handling
└── assets/
    ├── highquality_clust30_error_ids.json  # JSON blocklist (not pickle)
    └── model_checksums.json                 # SHA-256 hashes for ONNX models
```

**Dependencies:**
- Python >=3.11, <3.13
- Click ~=8.0, numpy ~=2.3, biotite >=1.3, pysam >=0.18
- pyopal ~=0.7 (SIMD-accelerated alignment), foldcomp (latest)
- onnxruntime (CPU) or onnxruntime-gpu (GPU, Linux x86_64)
- obonet >=0.3, networkx >=2.6, tqdm
- Build: setuptools >=80, cython ~=3.0, archspec ~=0.2.0

**External binaries:** MMseqs2 and FoldComp, bundled or auto-downloaded on first run.

### 6.2 CLI Design (Click-based)

```bash
# Complete workflow
mdeepfri predict-function \
  -i proteins.fasta -o results/ \
  -w /path/to/weights \
  -d /path/to/afdb_swissprot_v4 \
  -d /path/to/highquality_clust30 \
  -p mf -p bp -p cc -t 8 --skip-matrix

# Download models (with automatic checksum verification)
mdeepfri get-models -o weights/ -v 1.1

# Validate database integrity
mdeepfri validate-database -d /path/to/afdb_swissprot_v4 --sample-size 200

# Search databases only (for pipeline integration)
mdeepfri search-databases -i proteins.fasta -o search_results/ -d db/ -t 16

# Compute contact maps from structures
mdeepfri make-cmaps -i structures/ -o cmaps/ -t 6.0
```

**Key CLI parameters:**

| Parameter | Default | Purpose |
|-----------|---------|---------|
| `-s` / `--mmseqs-sensitivity` | 5.7 | MMseqs2 search sensitivity (1.0–7.5) |
| `--mmseqs-min-identity` | 0.5 | Minimum sequence identity |
| `--mmseqs-min-query-coverage` | 0.9 | Minimum query coverage |
| `--mmseqs-min-target-coverage` | 0.9 | Minimum target coverage |
| `--mmseqs-max-evalue` | 0.001 | Maximum e-value |
| `--top-k` | 5 | Top hits per query |
| `-t` / `--threads` | 1 | Thread count |
| `--skip-pdb` | False | Skip PDB100 search |
| `--skip-matrix` | False | Omit full prediction matrices |
| `-a` / `--angstrom-contact-thresh` | 6.0 | Contact map distance threshold |
| `--adaptive-contact-thresh` | False | Use pLDDT-dependent threshold |
| `--generate-contacts` | 2 | Gap-fill contacts during alignment |
| `--scoring-matrix` | VTML80 | PyOpal scoring matrix |
| `--propagate-go-terms` | False | Apply GO true-path propagation |
| `--search-backend` | mmseqs2 | Search method (mmseqs2 or foldseek) |
| `--tmpdir` | system temp | Temp directory (fast local storage on HPC) |
| `--remove-intermediate` | False | Clean up after prediction |
| `--compress-output` | False | Gzip output files |
| `--secure-tmpdir` | False | Restrict temp directory permissions |
| `--verify-checksums` | True | Verify ONNX model checksums |
| `--max-protein-length` | 5000 | Max length for GCN (longer → CNN) |
| `--debug` | False | Verbose logging |
| `--output-format` | tsv | Output format (tsv or gaf) |

### 6.3 Quick-Start for Biologists

```bash
# Install
pip install mdeepfri

# Download model weights (~500 MB)
mdeepfri get-models -o ~/mdeepfri_weights/ -v 1.1

# Minimal run (PDB100 + CNN fallback, ~2.5 GB disk)
mdeepfri predict-function \
  -i my_proteins.fasta -o my_results/ \
  -w ~/mdeepfri_weights/ -p mf -p bp -p cc -t 4

# Full run (with structure databases, higher coverage)
mdeepfri predict-function \
  -i my_proteins.fasta -o my_results/ \
  -w ~/mdeepfri_weights/ \
  -d ~/databases/afdb_swissprot_v4 \
  -d ~/databases/highquality_clust30 \
  -p mf -p bp -p cc -t 8 --skip-matrix
```

### 6.4 Progress Reporting and Observability [Source: performance]

- tqdm progress bars for each phase (search, align, predict)
- Estimated time to completion based on current throughput
- Per-phase timing breakdown logged at completion
- Protein count summary: total, GCN-processed, CNN-processed, failed
- Distribution of prediction scores (histogram in log output)
- Peak RSS memory logged per phase

---

## 7. Interpretability: Making GCN Predictions Biologically Meaningful

### 7.1 GradCAM Saliency Maps

DeepFRI includes GradCAM adapted for GCNs:
1. Build gradient model from inputs to `GCNN_concatenate` layer output
2. For each predicted GO term, compute gradients of prediction with respect to feature map
3. Weight feature map channels by mean gradients
4. Sum weighted feature maps → per-residue activation score, normalized to [0, 1]

**Critical note on GradCAM with ONNX [Source: critical-review]:** GradCAM requires gradient computation, which ONNX Runtime does not support. Saliency maps must use the original TensorFlow model. Options:
1. Make TensorFlow an optional dependency: `pip install mdeepfri[interpretability]`
2. Pre-compute saliency for a reference set and provide lookup
3. Long-term: implement gradient-free attribution (e.g., occlusion-based) that works with ONNX

### 7.2 Two-Tier Interpretability at Scale

**Tier 1 — Lightweight metadata (always computed, zero overhead):**
- Prediction score per GO term (threshold ≥0.1 for inclusion)
- Network type (GCN vs CNN)
- Alignment metadata: template ID, database name, sequence identity (both MMseqs2 and PyOpal), coverage
- Artificial contact fraction (generated_contacts / total_contacts)
- Information Content (IC) of predicted GO terms from GO DAG
- Contact map validation status
- Confidence tier: High (≥0.5), Standard (0.2–0.5), Low (0.1–0.2), Threshold-adjacent (0.05–0.15 flagged)

**Tier 2 — Deep interpretability (on-demand):**
- GradCAM saliency maps for selected proteins
- Requires TF model (not ONNX) — post-hoc analysis step
- CLI: `--saliency --saliency-top-n 100`
- Output: JSON with per-residue saliency vectors; PyMOL coloring script; heatmap images
- Window-averaged saliency (default window=3)

### 7.3 Verification Features

**a) Cross-reference with eggNOG:** Report concordance rate (target: ~70% at score≥0.2, ~73% at score≥0.5)

**b) Structural evidence reporting:** Template PDB/AlphaFold ID, sequence identity, database source

**c) GO propagation:** True-path rule via obonet/networkx (`--propagate-go-terms`)

**d) IC reporting:** Calibrate expectations — DeepFRI annotations tend to be less specific than eggNOG

**e) Saliency validation:** For proteins with known catalytic residues (UniProt active site annotations), verify GradCAM highlights correct residues. Compute precision@k on ~100 well-characterized enzymes. [Source: performance]

---

## 8. Integration with Existing Bioinformatics Annotation Workflows

### 8.1 Output Format

**Primary output: `results.tsv`** (tab-delimited):
```
protein  network_type  prediction_mode  go_term  score  go_name  aligned  target_id  db_name  query_identity_mmseqs2  query_identity_pyopal  query_coverage  target_coverage  artificial_contact_frac  confidence_tier  cmap_validated
```

**Secondary outputs:**
- `alignment_summary.tsv`: Per-protein alignment metadata
- `prediction_matrix_{mode}.tsv`: Full score matrix (optional)
- `results_propagated.tsv`: GO-propagated results (optional)
- `contact_map_failures.tsv`: Audit log of failed validations

**GAF format option [Source: performance]:** `--output-format gaf` for GO Annotation File format, compatible with GO enrichment tools (GOATOOLS, topGO).

### 8.2 Pipeline Positioning

```
Raw reads → QC (fastp) → Assembly (MegaHIT) → Gene prediction (Prodigal)
         → Clustering (CD-HIT 95%)
         → Annotation:
             ├── eggNOG-mapper (orthology-based, 12% GO coverage)
             ├── mDeepFRI (structure-based, 99% GO coverage)  ← THIS TOOL
             └── InterProScan (domain-based)
         → Downstream: GO enrichment, pathway analysis
```

### 8.3 Container and Workflow Manager Support

**Docker/Singularity:**
```dockerfile
FROM python:3.12-slim
RUN pip install mdeepfri
RUN mdeepfri get-models -o /models -v 1.1
RUN useradd -m mdeepfri
USER mdeepfri
ENTRYPOINT ["mdeepfri"]
```

Singularity-compatible (no root required on HPC). Bioconda recipe for conda workflows.

**Nextflow module:**
```nextflow
process deepfri_annotate {
    container 'quay.io/mdeepfri/mdeepfri:latest'
    cpus params.threads
    memory '16 GB'
    input: path proteins_fasta; path weights_dir; path db_swissprot
    output: path "results/results.tsv", emit: annotations
    script:
    """
    mdeepfri predict-function \
      -i ${proteins_fasta} -o results/ -w ${weights_dir} \
      -d ${db_swissprot} -p mf -p bp -p cc \
      -t ${task.cpus} --skip-matrix --secure-tmpdir
    """
}
```

**Snakemake rule:** Provided in documentation.

### 8.4 Programmatic API

```python
from mDeepFRI.pipeline import load_query_file, hierarchical_database_search, predict_protein_function

query_file = load_query_file("proteins.fasta", min_length=30, max_length=5000)
dbs = hierarchical_database_search(
    query_file, output_path="./search", databases=["afdb_swissprot_v4"], threads=8)
predict_protein_function(
    query_file, databases=dbs, weights="./weights", output_path="./results",
    deepfri_processing_modes=["mf", "bp", "cc"], skip_matrix=True, threads=8)
```

---

## 9. Security: Data Integrity, Input Sanitization, and Provenance [Source: security]

### 9.1 Threat Model Summary

| Threat | Impact | Mitigation |
|--------|--------|------------|
| Corrupted contact maps (PDB ~10% failure) | Wrong GO predictions (silent) | 4-layer validation (Section 1.5) |
| Shell injection via FASTA headers | Arbitrary code execution | Input sanitization, `subprocess.run()` with arg lists |
| Tampered ONNX models | Biased predictions | SHA-256 checksums, HTTPS-only download |
| Pickle deserialization | Arbitrary code execution | JSON format with hash verification |
| Intermediate file exposure (HPC) | Sequence data leakage | Restricted permissions, `--secure-tmpdir` |
| Adversarial sequences | Crash, memory exhaustion | Length limits, alphabet validation |

### 9.2 Input Sanitization

```python
import re, shlex
from pathlib import Path

SAFE_SEQID_PATTERN = re.compile(r'^[A-Za-z0-9_.\-|:]+$')
MAX_SEQID_LENGTH = 512
MAX_SEQUENCE_LENGTH = 50000
VALID_AA_PATTERN = re.compile(r'^[ACDEFGHIKLMNPQRSTVWYBJOUXZ\-]+$', re.IGNORECASE)

def sanitize_fasta_header(header: str) -> str:
    seq_id = header.lstrip('>').split()[0]
    if '|' in seq_id:
        parts = seq_id.split('|')
        seq_id = parts[1] if len(parts) >= 2 else parts[0]
    if not SAFE_SEQID_PATTERN.match(seq_id):
        raise FASTAValidationError(f"Disallowed characters in header: '{seq_id[:50]}'")
    if len(seq_id) > MAX_SEQID_LENGTH:
        raise FASTAValidationError(f"Header exceeds max length: {len(seq_id)}")
    return seq_id

def sanitize_sequence(seq: str, seq_id: str) -> str:
    seq = seq.upper().strip()
    if len(seq) == 0:
        raise FASTAValidationError(f"Empty sequence for {seq_id}")
    if len(seq) > MAX_SEQUENCE_LENGTH:
        raise FASTAValidationError(f"Sequence {seq_id} exceeds max length: {len(seq)}")
    if not VALID_AA_PATTERN.match(seq):
        invalid_chars = set(seq) - set('ACDEFGHIKLMNPQRSTVWYBJOUXZ-')
        raise FASTAValidationError(f"Sequence {seq_id} invalid characters: {invalid_chars}")
    return seq
```

**Critical fix — replace `os.system()` with `subprocess.run()`:**
```python
# BEFORE (vulnerable):
os.system(fr"sed -i 's/^>\(ESMFOLD V0 PREDICTION FOR \)\(.*\)/>\2/' {output_file}")

# AFTER (safe):
subprocess.run(
    ["sed", "-i", r"s/^>\(ESMFOLD V0 PREDICTION FOR \)\(.*\)/>\2/", str(output_file)],
    check=True, capture_output=True, timeout=300)
```

**Also replace `run_command()` with argument-list `subprocess.run()`:**
```python
# BEFORE (vulnerable):
run_command(f"{FOLDCOMP_PATH} extract --fasta -t {threads} {foldcomp_db} {output_file}")

# AFTER (safe):
subprocess.run(
    [str(FOLDCOMP_PATH), "extract", "--fasta", "-t", str(threads),
     str(foldcomp_db), str(output_file)],
    check=True, capture_output=True, timeout=3600)
```

### 9.3 ONNX Model Weight Provenance Verification

SHA-256 checksums pinned in `assets/model_checksums.json` (shipped with package). Download via HTTPS only. Verification at download time and optionally at load time (`--verify-checksums`, default: True).

```python
def verify_model_checksum(model_path: str, expected_sha256: str) -> bool:
    sha256 = hashlib.sha256()
    with open(model_path, "rb") as f:
        for chunk in iter(lambda: f.read(8192), b""):
            sha256.update(chunk)
    actual = sha256.hexdigest()
    if actual != expected_sha256:
        raise ModelProvenanceError(
            f"Checksum mismatch for {model_path}: expected {expected_sha256}, got {actual}")
    return True
```

### 9.4 Error-ID Blocklist: JSON Instead of Pickle

Replace `highquality_clust30_error_ids.pkl` (pickle = arbitrary code execution risk) with `highquality_clust30_error_ids.json`. Load with SHA-256 integrity check. Hash pinned in Python source code (not a separate file that could be co-tampered).

```python
def load_error_ids(data_path: Path) -> set:
    error_ids_path = data_path / "highquality_clust30_error_ids.json"
    if not error_ids_path.exists():
        logger.warning("Error ID blocklist not found. Broken structures will not be filtered.")
        return set()
    with open(error_ids_path, "rb") as f:
        content = f.read()
    actual_hash = hashlib.sha256(content).hexdigest()
    if actual_hash != EXPECTED_ERROR_IDS_HASH:
        raise SecurityError(f"Error ID blocklist integrity check failed")
    error_ids = json.loads(content)
    if not isinstance(error_ids, list) or not all(isinstance(x, str) for x in error_ids):
        raise SecurityError("Error ID blocklist has invalid structure")
    return set(error_ids)
```

### 9.5 Intermediate File Security for Shared-Compute

When `--secure-tmpdir` is enabled:
- Temp directories created with 700 permissions (owner only)
- Intermediate files created with 600 permissions
- Cleanup via `finally` blocks on success or failure
- `--remove-intermediate` deletes all intermediate files after prediction

---

## 10. Modularity: Supporting Future Extension to PPI Features

### 10.1 Current Architecture

```
Input (FASTA) → Validate → Search (MMseqs2) → Align (PyOpal) → Contact Map → Validate → Predict (ONNX) → Output (TSV)
```

Each stage communicates via typed dataclasses (Section 3.1).

### 10.2 Extension Points

**a) Plugin architecture:**
```python
class FeatureProvider(Protocol):
    def search(self, query_sequences: Dict[str, str]) -> Dict[str, Any]: ...
    def extract_features(self, search_results: Any) -> Dict[str, np.ndarray]: ...
    def validate_features(self, features: Dict[str, np.ndarray]) -> bool: ...
```

**b) Graph construction layer:** The `MultiGraphConv` layer in DeepFRI already supports multiple adjacency matrices. PPI extension: multi-protein graphs with intra-protein edges (contact map) + inter-protein edges (interactions).

**c) Immediate (v1):** Post-hoc PPI context — use STRING/IntAct to re-rank predictions. **Future (v2):** Multi-graph GCN with separate structure and PPI branches, merged at pooling layer.

### 10.3 Independently Testable Predictor [Source: maintainability]

```python
class DeepFRIPredictor:
    def __init__(self, weights_path: str, mode: str, threads: int = 1):
        self._load_gcn_model(weights_path, mode)
        self._load_cnn_model(weights_path, mode)

    def predict_with_structure(self, sequence: str, contact_map: np.ndarray) -> np.ndarray:
        S = seq2onehot(sequence).reshape(1, -1, 26).astype(np.float32)
        A = contact_map.reshape(1, *contact_map.shape).astype(np.float32)
        return self.gcn_session.run(None, {
            self.gcn_input_names[0]: A, self.gcn_input_names[1]: S
        })[0][:, :, 0].reshape(-1)

    def predict_sequence_only(self, sequence: str) -> np.ndarray:
        S = seq2onehot(sequence).reshape(1, -1, 26).astype(np.float32)
        return self.cnn_session.run(None, {
            self.cnn_input_names[0]: S
        })[0][:, :, 0].reshape(-1)
```

No alignment pipeline, no database search, no FoldComp — the predictor is tested purely on its own inputs.

---

## 11. Storage Strategy

### 11.1 FoldComp Compression

| Database | Uncompressed | Compressed | Required? |
|----------|-------------|------------|-----------|
| PDB100 FASTA | ~2 GB | N/A | Yes (auto-downloaded) |
| afdb_swissprot_v4 | ~60 GB | ~3 GB | Recommended |
| highquality_clust30 | ~160 GB | ~8 GB | Optional |
| esmatlas_v2023_02 | ~2 TB | ~100 GB | Optional (large) |

### 11.2 Storage Configurations

| Config | Components | Total |
|--------|-----------|-------|
| **Minimal** | Weights (~500 MB) + PDB100 (~2 GB) | ~2.5 GB |
| **Full** | All databases + intermediates | ~25 GB peak, ~15 GB after cleanup |

### 11.3 Storage Optimization

- `--skip-matrix`: avoids 50+ MB per ontology mode
- `--remove-intermediate`: deletes MMseqs2 databases after use
- `--compress-output`: gzip output (~5x reduction)
- Checkpoint file: ~1 MB JSON

---

## 12. Testing and Validation

### 12.1 Unit Tests — Per-Stage Isolation

| Stage | Component | Test | Acceptance |
|-------|-----------|------|------------|
| Search | `QueryFile.search` | Known query against known DB | Correct hit count, identity |
| Search | `QueryFile.remove_sequences` | Remove known IDs | Remaining correct |
| Search | Selenocysteine removal | Sequence with U | Removed and logged |
| Align | `_pyopal_align` | Known sequence pair | Identity matches expected |
| CMap | `seq2onehot` | Known sequence | Correct 26-char encoding |
| CMap | `ContactMap` | Synthetic matrix | Symmetry, binary, diagonal |
| CMap | `pairwise_sqeuclidean` | Known coords | Match scipy.spatial.distance |
| CMap | `align_contact_map` | Known alignment + contacts | Manual verification |
| CMap | Non-standard AA | MSE, HYP, CSO | Correct substitution |
| Predict | `forward_pass` (GCN) | Synthetic cmap + sequence | Valid shape, range [0,1] |
| Predict | `forward_pass` (CNN) | Sequence only | Valid shape, range [0,1] |
| DB | `StructureDatabaseRegistry` | Known + unknown names | Correct config |
| ONNX | ONNX vs TF | 100 proteins | Max diff < 0.005 |
| Header | All known formats + malformed | Parse correctly | No crashes, correct IDs |

### 12.2 Interface Contract Tests [Source: maintainability]

```python
def test_search_result_feeds_alignment():
    search_result = SearchResult(
        hits={"query1": [SearchHit("query1", "target1", 0.7, 0.95, 0.92, 1e-10, 200.0, "pdb100")]},
        unmatched_queries=set())
    alignment = align_from_search_result(search_result, sequence_db, threads=1)
    assert isinstance(alignment[0], AlignmentResult)

def test_alignment_result_feeds_contact_map():
    aln = AlignmentResult(
        query_name="q1", query_sequence="MAKA", target_name="t1",
        target_sequence="MAKV", gapped_query="MAKA", gapped_target="MAKV",
        query_identity=0.75, query_coverage=1.0, target_coverage=1.0,
        db_name="pdb100", coords=np.random.randn(4, 3).astype(np.float32))
    aligner = CythonContactMapAligner()
    result = aligner.align(aln)
    assert isinstance(result, ContactMapResult)

def test_contact_map_result_feeds_predictor():
    cmap = np.eye(50, dtype=np.float32)
    predictor = DeepFRIPredictor("weights/", mode="mf")
    result = predictor.predict_with_structure("M" * 50, cmap)
    assert result.shape[0] == predictor.num_go_terms
```

### 12.3 Component Swappability Tests [Source: maintainability]

```python
def test_alternative_contact_map_aligner():
    class MockAligner:
        def align(self, alignment, threshold=6.0, generated_contacts=2):
            n = len(alignment.query_sequence)
            return ContactMapResult(alignment=alignment, contact_map=np.eye(n, dtype=np.float32))
    aligner = MockAligner()
    aln = make_test_alignment(length=50)
    result = aligner.align(aln)
    predictor = DeepFRIPredictor("weights/", mode="mf")
    pred = predictor.predict_with_structure(aln.query_sequence, result.contact_map)
    assert pred.shape[0] == predictor.num_go_terms

def test_shrinking_query_with_new_database():
    StructureDatabaseRegistry.register(DatabaseConfig(
        name="test_new_db", foldcomp_path=Path("test_new_db"),
        allows_shrinking_query=True, evidence_tier=2))
    config = StructureDatabaseRegistry.get_config("test_new_db")
    assert config.allows_shrinking_query is True
```

### 12.4 Security-Specific Tests [Source: security]

| Test | Input | Expected |
|------|-------|----------|
| Shell injection via FASTA header | `>prot; rm -rf /tmp/test` | `FASTAValidationError`, command not executed |
| Shell injection via database path | Path with `$(command)` | `shlex.quote()` prevents execution |
| Pickle deserialization attack | Crafted pickle with payload | JSON-only loading, pickle rejected |
| Model weight tampering | ONNX file with 1 flipped bit | `ModelProvenanceError` |
| Truncated FoldComp structure | Entry with <10 ATOM records | `FoldCompDecompressionError` |
| Corrupted contact map | NaN values in coords | `ContactMapIntegrityError` |
| Non-HTTPS model download | HTTP URL | `ModelProvenanceError` |
| Temp directory permissions | Shared filesystem | 700 permissions confirmed |
| Overlength sequence | 100K residue protein | `FASTAValidationError` |
| Empty FASTA file | 0-byte file | Graceful error, no crash |

### 12.5 Integration Tests

| Test | Input | Expected |
|------|-------|----------|
| End-to-end small batch | 10 known PDB proteins | Predictions match known GO terms |
| CNN fallback | 10 proteins, no homologs | CNN predictions produced |
| PDB failure handling | Known problematic PDB | Falls through to Tier 2 |
| Multi-database hierarchy | 100 proteins, 3 databases | Correct query reduction |
| Failed PDB re-search | Protein matching bad PDB | Re-added to query set |
| Checkpoint/resume | Interrupt at 50%, restart | Resumes correctly |
| Very large protein | >3000 residues | Memory-safe or CNN fallback |
| Contact map validation pipeline | Mix valid + corrupted | Valid predicted, corrupted skipped |

### 12.6 Validation Benchmarks

1. **ONNX numerical fidelity** (Section 4.1): 100 proteins, cross-platform
2. **Coverage threshold comparison** (Section 2.2): 10K UHGP proteins at 90%/90% vs 90%/80%
3. **Contact threshold comparison** (Section 2.3): 1,000 UHGP proteins at 6 Å vs 10 Å
4. **Identity threshold validation** (Section 2.1): PyOpal vs MMseqs2 identity agreement rate
5. **Gap heuristic impact** (Section 2.4): GCN vs CNN for high-artificial-contact proteins
6. **UHGP full run:** 200K proteins, concordance with eggNOG (target: ≥70% at score≥0.2)
7. **CAFA-style:** Held-out PDB proteins (≤30% identity to training), Fmax ≥0.5 for MF-GO
8. **Contact map quality:** F1 overlap stratified by identity bins (>0.9, 0.7–0.9, 0.5–0.7)

### 12.7 Performance Benchmarking

- Wall-clock time at 1K, 10K, 100K, 200K proteins
- Peak memory (RSS) at each scale
- GPU utilization during inference (nvidia-smi sampling)
- Scaling curve: threads vs. speedup per phase
- Security overhead measurement (target: <5% overhead from validation/sanitization)

---

## 13. Resource Requirements

### 13.1 Minimal (Biologist's Laptop)

| Resource | Requirement |
|----------|-------------|
| CPU | 4+ cores (Intel/AMD or Apple Silicon) |
| RAM | 16 GB minimum |
| Disk | 2.5 GB min, 15 GB with databases |
| GPU | Not required |
| OS | Linux, macOS (including ARM) |
| Python | 3.11 or 3.12 |

200K proteins: ~24–48 hours. Recommend: `--skip-matrix --remove-intermediate`, run overnight.

### 13.2 Full (HPC)

| Resource | Requirement |
|----------|-------------|
| CPU | 16–64 cores |
| RAM | 64–128 GB |
| Disk | 50–100 GB |
| GPU | NVIDIA ≥8 GB VRAM (A100, V100, RTX 3090+) |
| OS | Linux x86_64 |

200K proteins: ~2–4 hours. Use `--tmpdir` for NVMe scratch, `--secure-tmpdir` on shared clusters.

---

## 14. Implementation Sequencing

### Phase 1: Core Pipeline + Security Foundation + Critical Validations (Weeks 1–4)

**Dependencies: None. De-risk first: ONNX conversion numerical fidelity.**

1. Input sanitization module (`security.py`) — FASTA validation, safe shell path escaping
2. Replace `os.system()` with `subprocess.run()` throughout mmseqs.py
3. Define data contract dataclasses (`SearchHit`, `SearchResult`, `AlignmentResult`, `ContactMapResult`, `PredictionResult`)
4. ONNX model conversion + numerical fidelity validation + SHA-256 hash generation
5. Error ID blocklist migration: pickle → JSON with integrity hash
6. Cython modules: `contact_map_utils.pyx`, `predict.pyx`
7. `StructureDatabaseRegistry` with known database configs
8. MMseqs2 integration with shrinking query + failed-ID re-search
9. FoldComp database management with manifest system and decompression validation
10. PyOpal alignment with dual-identity reporting
11. `ContactMapAligner` protocol + `CythonContactMapAligner` with validation layers
12. Pipeline orchestration with explicit stage boundaries

**Validation gate:** ONNX fidelity tests must pass before proceeding.

### Phase 2: CLI + Packaging (Weeks 4–5)

**Dependencies: Phase 1**

1. Click CLI with all commands (`predict-function`, `get-models`, `validate-database`, `search-databases`, `make-cmaps`)
2. PyPI packaging with Cython build, JSON blocklist
3. Model weight download with provenance verification
4. Error handling, help text, tqdm progress bars, checkpoint/resume

### Phase 3: Interpretability + Quality (Weeks 5–7)

**Dependencies: Phase 2**

1. Confidence stratification with threshold-adjacent flagging
2. Artificial contact fraction tracking
3. GO term propagation (obonet)
4. GradCAM saliency (optional TF dependency)
5. Alignment metadata + validation status in output
6. IC reporting per GO term

### Phase 4: Performance Optimization (Weeks 7–9)

**Dependencies: Phases 1–3**

1. Length-sorted batching with adaptive batch sizes
2. Producer-consumer FoldComp decompression pipeline
3. Centralized thread budget with phase-based allocation
4. Streaming output writes with checkpointing
5. Memory budget enforcement for large proteins
6. `--compress-output`, `--tmpdir`, `--remove-intermediate` optimization
7. GPU mini-batching within length buckets (Section 4.4)

### Phase 5: Workflow Integration + Scale Validation (Weeks 9–12)

**Dependencies: Phase 2**

1. Docker/Singularity container (non-root, pre-verified models)
2. Nextflow/Snakemake modules
3. GAF output format
4. Full UHGP 200K run
5. Asymmetric coverage threshold evaluation (90%/80% vs 90%/90%, Section 2.2)
6. eggNOG concordance validation
7. Contact threshold empirical comparison (6 Å vs 10 Å)
8. Identity threshold validation (MMseqs2 vs PyOpal)
9. Gap heuristic impact assessment
10. Foldseek experimental backend
11. CAFA benchmarking

---

## 15. Risk Register

| Risk | Severity | Probability | Mitigation |
|------|----------|-------------|------------|
| ONNX numerical divergence at score threshold | High | Low | Validation protocol (Section 4.1), threshold-adjacent flagging |
| MMseqs2/PyOpal identity disagreement | High | Medium | Dual-identity reporting, secondary PyOpal threshold (Section 2.1) |
| Shell injection via FASTA headers | High | Low | Input sanitization, subprocess.run() with arg lists (Section 9.2) |
| Tampered ONNX models | High | Low | SHA-256 checksums, HTTPS-only download (Section 9.3) |
| Pickle deserialization attack | High | Low | JSON format with hash verification (Section 9.4) |
| 90% coverage too stringent for metagenomic proteins | Medium | Medium | Asymmetric coverage evaluation, configurable thresholds (Section 2.2) |
| 6 Å threshold discards useful contacts | Medium | Medium | Empirical comparison, adaptive threshold by pLDDT (Section 2.3) |
| `generated_contacts=2` noise for insertion-rich proteins | Medium | Medium | Artificial contact fraction tracking, adaptive heuristic (Section 2.4) |
| FoldComp header format changes | Medium | Low | Manifest system, auto-detection, pluggable parsers (Section 3.4) |
| Memory exhaustion for large proteins | Medium | Medium | Sparse contact maps, CNN fallback for >5000 residues (Section 4.2) |
| Thread oversubscription | Medium | High | Phase-based allocation, OMP_NUM_THREADS control (Section 4.5) |
| PDB formatting failures propagating silently | Medium | High | 4-layer validation, failed-ID re-search (Section 1.5) |
| Disk exhaustion on large runs | Medium | Medium | Monitor space, warn at 5 GB, `--remove-intermediate` |
| Intermediate file exposure on shared HPC | Medium | Medium | `--secure-tmpdir`, restricted permissions (Section 9.5) |
| Checkpoint corruption on interruption | Low | Low | Atomic writes, validate on resume |

---

## Comparison Notes

### Disagreement Classifications

| Topic | Classification | Resolution |
|-------|---------------|------------|
| 6 Å vs 10 Å contact threshold | GENUINE TRADE-OFF | Adaptive threshold with empirical validation (Section 2.3) |
| Stage interfaces/data contracts | COMPLEMENTARY | Merged maintainability's typed contracts with all plans |
| Thread coordination detail | ARBITRARY DIVERGENCE | Used performance plan's detailed phase-based approach |
| Security hardening | COMPLEMENTARY | Added security's input sanitization and provenance to core pipeline |
| Pickle vs JSON blocklist | ARBITRARY DIVERGENCE | Used security's JSON approach (strictly safer) |
| FoldComp header handling | COMPLEMENTARY | Combined critical-review's manifest + maintainability's registry |
| Foldseek alternative | ARBITRARY DIVERGENCE | Used critical-review's treatment (most detailed) |
| Checkpoint/resume | COMPLEMENTARY | Included from performance (unique contribution) |
| GAF output format | COMPLEMENTARY | Included from performance (unique contribution) |
| GradCAM ONNX limitation | COMPLEMENTARY | Critical-review uniquely identified this; included with options |
| Scoring matrix upgrade strategy | COMPLEMENTARY | Included from maintainability with concrete revalidation protocol |

### Unique Insights by Plan

**Critical-review unique insights included:**
- MMseqs2 vs PyOpal identity divergence quantification (5–15% in twilight zone)
- Asymmetric coverage threshold analysis for metagenomic proteins (Section 2.2)
- Adaptive contact threshold by pLDDT (Section 2.3)
- `generated_contacts=2` quantified risk for metagenomic proteins (Section 2.4)
- GradCAM incompatibility with ONNX Runtime (Section 7.1)
- Threshold-adjacent flagging for ONNX numerical sensitivity (Section 4.1)
- Foldseek side-by-side comparison protocol (Section 3.5)

**Maintainability unique insights included:**
- Typed data contracts between all stages (Section 3.1)
- Interface contract tests and component swappability tests (Section 12.2–12.3)
- Scoring matrix and GO ontology upgrade strategy with concrete revalidation protocols (Section 3.6)
- `StructureDatabaseRegistry` with runtime registration (Section 3.3)

**Performance unique insights included:**
- Adaptive batch size formula based on VRAM budget (Section 4.4)
- GPU mini-batching opportunity for throughput improvement (Section 4.4)
- Producer-consumer FoldComp decompression pipeline (Section 4.6)
- Memory budget by phase table (Section 4.9)
- Checkpoint/resume mechanism (Section 4.8)
- GAF output format (Section 8.1)
- Bottleneck breakdown percentages (Section 4.9)
- Monitoring and observability section (Section 6.4)

**Security unique insights included:**
- 4-layer contact map validation with code (Section 1.5)
- FASTA header sanitization with specific attack vector analysis (Section 9.2)
- `os.system()` → `subprocess.run()` remediation with specific vulnerable code points (Section 9.2)
- JSON blocklist with pinned hash in source (Section 9.4)
- `--secure-tmpdir` for multi-tenant HPC (Section 9.5)
- Container runs as non-root user (Section 8.3)
- FoldComp decompression validation guards (Section 5.2)

### Excluded Content

- **Security's full audit logging module:** Over-engineered for a bioinformatics tool. `contact_map_failures.tsv` and standard logging cover practical needs.
- **Performance's Bioconda recipe details:** Mentioned but not elaborated — standard packaging concern.
