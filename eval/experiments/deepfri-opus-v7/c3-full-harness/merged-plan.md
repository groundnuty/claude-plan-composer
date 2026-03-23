# DeepFRI Scalability Plan — Full Harness Synthesis

## Executive Summary

This plan transforms DeepFRI from a single-protein annotation tool into a metagenomics-scale pipeline capable of annotating 200K+ proteins from the UHGP catalog. It synthesizes four analytical perspectives — Critical Review, Maintainability, Performance, and Security — into a single actionable blueprint that works on both biologist laptops (no GPU, 16 GB RAM) and HPC environments (multi-GPU, 128 GB RAM).

The architecture follows the proven mDeepFRI approach (Maranga et al. 2023, mSystems): hierarchical MMseqs2 homolog search, FoldComp-compressed structure databases, PyOpal alignment, contact map transfer, and ONNX inference. It adds:

- **Typed stage interfaces** with formal data contracts between every pipeline stage [Source: maintainability]
- **Critical threshold validation** — dual-identity reporting, adaptive 6/10 Å contact threshold by pLDDT, artificial contact fraction tracking [Source: critical-review]
- **4-layer contact map data integrity validation** with programmatic guards at every stage [Source: security]
- **Performance engineering** — adaptive batch sizing, phase-based thread budget, producer-consumer FoldComp pipeline, checkpoint/resume [Source: performance]
- **Security hardening** — shell injection remediation, ONNX model provenance verification, pickle→JSON migration, secure temp directories [Source: security]

---

## 1. Structure Resolution Architecture: Hierarchical Database Search

### 1.1 Tiered Homolog-Based Structure Transfer

The core insight from mDeepFRI is that the query protein's own structure is not needed — a structural homolog's contact map can be transferred via sequence alignment. This achieves 99% annotation coverage versus 12% for orthology-only methods (eggNOG-mapper).

**Tier 1: Experimental structures (PDB100)**
- Search query sequences against PDB100 using MMseqs2 (sensitivity=5.7, e-value ≤ 1e-3)
- Filter: sequence identity ≥50% (MMseqs2) AND PyOpal re-verified ≥45%, query and target coverage ≥90%
- Keep top-5 hits per query by bitscore; PyOpal selects best alignment
- Expected UHGP coverage: ~5%
- PDB100 is searched first but NOT excluded from re-search if contact map extraction fails (~10% PDB formatting failure rate)
- Rationale: Experimental structures are highest evidence [Source: critical-review]

**Tier 2: AlphaFold DB predicted structures (afdb_swissprot_v4)**
- Search remaining unaligned queries against AlphaFold SwissProt (FoldComp-compressed)
- Same MMseqs2 parameters as Tier 1
- Expected additional coverage: ~40–55%
- Adaptive contact threshold: 6 Å for pLDDT > 80, 10 Å for pLDDT 50–80 [Source: critical-review]
- Rationale: AlphaFold SwissProt predictions are high-confidence (median pLDDT > 80)

**Tier 3: ESMFold Atlas / high-quality clustered (highquality_clust30)**
- Search remaining unaligned queries
- Pre-filter using known error ID blocklist (loaded from JSON with SHA-256 integrity verification) [Source: security]
- Expected additional coverage: ~20–35%
- Rationale: ESMFold covers more taxonomic diversity for microbial proteins

**Tier 4: CNN fallback (sequence-only)**
- Proteins without acceptable structural homologs
- CNN branch uses one-hot encoded sequence (Nx26 matrix) — no contact map required
- Expected coverage: ~5–15% of proteins
- Biological justification: Gligorijević et al. 2021 Fig. 2a shows LSTM-LM features carry the largest weight; CNN still provides useful annotations at lower specificity
- Maranga et al. showed 99% coverage at score ≥ 0.2 even with CNN fallback

### 1.2 Shrinking Query Mechanism

After searching each database, sequences with successful hits are removed from the query set for subsequent databases. PDB100 is exempted via the `allows_shrinking_query` boolean in `DatabaseConfig` (replacing the fragile `if 'pdb100' not in db.name` string check) because experimental structures have a ~10% contact map failure rate — proteins that fail PDB contact map extraction must fall through to predicted structure databases. [Source: maintainability]

**Implementation:**
```python
matched_ids: Set[str] = set()
failed_ids: Set[str] = set()

for db in databases:
    # Re-include proteins that matched a previous tier but failed contact map extraction
    if failed_ids:
        query_file.add_sequences(failed_ids)
        failed_ids.clear()

    hits = search(query_file, db)
    config = StructureDatabaseRegistry.get_config(db.name)

    # Attempt contact map extraction for hits
    for protein_id in hits:
        try:
            extract_and_validate_contact_map(protein_id, db)
            matched_ids.add(protein_id)
        except (ContactMapIntegrityError, IndexError) as e:
            failed_ids.add(protein_id)
            logger.warning("Contact map failed for %s in %s: %s", protein_id, db.name, e)

    if config.allows_shrinking_query:
        query_file.remove_sequences(matched_ids - failed_ids)
```

**Critical correctness invariant:** Maintain a `failed_ids` set alongside `matched_ids`. Proteins that find a hit in Tier 1 (PDB100) but fail contact map extraction must be re-added to the query set for Tier 2. [Source: critical-review]

**Performance impact for 200K proteins:** If PDB100 covers 5% (10K) and AlphaFold covers 55% (110K), the ESM/highquality search operates on only ~80K proteins (40%), yielding ~2.5x total speedup. [Source: performance]

### 1.3 Hierarchical FoldComp Database Strategy

| Database | Coverage | Quality | Size (compressed) |
|----------|----------|---------|-------------------|
| PDB100 (ColabFold) | ~200K experimental chains | Gold standard | ~2 GB |
| afdb_swissprot_v4 | ~540K AlphaFold structures | High (pLDDT > 80 median) | ~3 GB |
| highquality_clust30 | Clustered high-quality subset | High | ~8 GB |
| esmatlas_v2023_02 | ~770M ESMFold structures | Variable | ~100+ GB |

**Recommended database order for UHGP gut microbiome proteins:** PDB100 → afdb_swissprot_v4 → highquality_clust30. This ordering maximizes quality-per-search-cost.

### 1.4 Search Backend Abstraction

Abstract the search step behind a `StructureSearchBackend` protocol to enable future migration: [Source: critical-review]

```python
class StructureSearchBackend(Protocol):
    def search(self, query_fasta: Path, databases: list[Path],
               threads: int) -> SearchResult: ...
```

Both the hierarchical MMseqs2 backend (default) and the Foldseek backend implement this interface. Keep hierarchical MMseqs2 as default (validated by Maranga et al.); add Foldseek as experimental alternative (`--search-backend foldseek`).

**Foldseek evaluation protocol:** Run side-by-side comparison on UHGP 200K set. Measure annotation coverage (target: ≥99%), concordance with hierarchical results (target: ≥95%), wall-clock time, average TM-score of found homologs. If Foldseek achieves equivalent coverage and quality, migrate in v2. [Source: critical-review]

---

## 2. Contact Map Pipeline with Validation and Fallback Strategies

### 2.1 The 50% Sequence Identity Threshold — MMseqs2 vs PyOpal Divergence

**Problem:** MMseqs2 uses a reduced amino acid alphabet for prefiltering and computes identity from local alignment, while PyOpal performs full Smith-Waterman with VTML80. For the same protein pair, identities can diverge by 5–15% in the twilight zone (30–60% identity). The filtering decision (MMseqs2 at ≥50%) and the alignment actually used (PyOpal) may be inconsistent. [Source: critical-review]

**Mitigation:**
1. After PyOpal alignment, re-check identity against a secondary threshold (PyOpal identity ≥ 45%) rather than assuming MMseqs2's identity is authoritative
2. Report **both** identities in the output metadata so users can filter downstream
3. For proteins in the "disagreement zone" (MMseqs2 says ≥50%, PyOpal says <45%), fall through to the next database tier or CNN fallback
4. Log cases where MMseqs2 and PyOpal identity diverge by >10%

**Graduated confidence scheme:** [Source: critical-review]
- Identity ≥ 70%: high structural confidence
- Identity 50–70%: moderate
- Identity < 50%: CNN fallback

**Coverage threshold analysis for UHGP:** Consider lowering target coverage to 80% (while keeping query coverage at 90%) for UHGP-specific runs. The key constraint is that the query protein must be well-covered — missing residues in the contact map lead to an incomplete graph — but the template can have extra residues that are simply ignored. Evaluate on a 1000-protein UHGP subset whether this asymmetric relaxation increases GCN annotation rate without degrading prediction quality. [Source: critical-review]

### 2.2 The 6 Å vs 10 Å Contact Threshold

**Background:** The original DeepFRI paper (Gligorijević et al. 2021) used **10 Å** Cα-Cα distance threshold. The mDeepFRI implementation uses **6 Å** (configurable via `--angstrom-contact-thresh`). [Source: critical-review]

**Arguments for 6 Å:**
- Represents direct physical interactions (van der Waals range ~3.8 Å + sidechain interactions)
- Sparser contact maps reduce memory and compute cost
- For high-confidence predicted structures, nearby contacts are more reliable

**Arguments for 10 Å (especially for predicted structures):**
- The GCN was **trained** on 10 Å contact maps — using 6 Å creates distribution shift
- At 6 Å, small coordinate errors (~1–2 Å) in low-pLDDT regions cause contacts to appear/disappear
- Long-range contacts (8–12 Å) encode fold topology information important for function prediction
- At 10 Å, contact maps are more robust to coordinate uncertainty

**Adaptive threshold based on structure source:** [Source: critical-review]
- Experimental PDB structures: 6 Å (high coordinate accuracy)
- AlphaFold structures with pLDDT > 80: 6 Å
- AlphaFold/ESMFold structures with pLDDT 50–80: 10 Å (more robust to coordinate noise)
- Requires extracting pLDDT from FoldComp metadata

**Memory impact:** At 10 Å, a 500-residue protein has ~4x more contacts than at 6 Å. Mitigate by keeping contact maps in sparse format (`np.argwhere`) and only densifying at ONNX input time. [Source: performance]

**Validation requirement (HIGH PRIORITY):** Empirical comparison on 1,000 UHGP proteins at both 6 Å and 10 Å. Compare Fmax scores against available eggNOG/UniProt annotations. [Source: critical-review]

### 2.3 The `generated_contacts=2` Gap Heuristic

**What it does:** When aligning a contact map from a template to a query, insertions in the query have no structural information. The heuristic fills gap positions by connecting each inserted residue to its 2 nearest aligned neighbors.

**Problem for metagenomic proteins:** [Source: critical-review]
- ~20–30% of UHGP alignments will have insertions totaling >10 residues
- ~5–10% will have single insertions >20 residues
- For a 300-residue protein with 50 artificial contacts from insertions: ~17% of edges are heuristic
- Creates biologically implausible linear chains through long insertion regions

**Mitigations:**
1. **Track artificial contact fraction** per protein: `n_generated_contacts / n_total_contacts`. Include in output metadata. Flag proteins where ratio exceeds 20% as "low structural confidence"
2. **Adaptive heuristic:** `generated_contacts=2` for short insertions (≤5 residues), `generated_contacts=0` for long insertions (>10 residues). Requires modifying the Cython `align_contact_map` function
3. **Validation:** Compare GCN predictions for high-artificial-contact proteins against CNN-only predictions. If GCN is not significantly better (by Fmax), the heuristic contacts are not helping
4. **Long-term:** For insertions >20 residues, prefer CNN branch over GCN with heavily interpolated contact map

### 2.4 Contact Map Alignment from Homolog to Query

For each query with a structural homolog:
1. Extract C-alpha coordinates from the homolog structure (biotite for PDB/mmCIF, FoldComp decompression for predicted structures)
2. **Validate coordinates** (Layer 1): ≥10 atoms, all finite, physically plausible range [Source: security]
3. Compute contact map from C-alpha coordinates at threshold (Cython-optimized `pairwise_sqeuclidean` with OpenMP `prange`)
4. Sparsify contact map: `np.argwhere(cmap == 1)` — store only non-zero entries
5. Align contact map from target to query using gapped alignment strings from PyOpal (Cython `align_contact_map` with adaptive `generated_contacts`)
6. **Validate aligned contact map** (Layers 2–3): symmetry, binary, density, minimum contacts [Source: security]
7. Result: query-length NxN binary contact map suitable for GCN input

### 2.5 Multi-Layer Contact Map Data Integrity Validation

**Layer 1 — Coordinate extraction validation:** [Source: security]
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

**Layer 2 — Contact map geometric validation:** [Source: security]
```python
def validate_contact_map(cmap: np.ndarray, seq_length: int, structure_id: str):
    if cmap.shape != (seq_length, seq_length):
        raise ContactMapIntegrityError(f"shape mismatch: {cmap.shape} != ({seq_length}, {seq_length})")
    if not np.allclose(cmap, cmap.T):
        raise ContactMapIntegrityError(f"not symmetric")
    if not np.all(np.isin(cmap, [0, 1])):
        raise ContactMapIntegrityError(f"non-binary values")
    if not np.all(np.diag(cmap) == 1):
        raise ContactMapIntegrityError(f"diagonal not all 1s")
    contact_density = np.sum(cmap) / (seq_length * seq_length)
    if contact_density < 0.001 or contact_density > 0.5:
        raise ContactMapIntegrityError(f"density {contact_density:.4f} outside [0.001, 0.5]")
```

**Layer 3 — Alignment-level validation:**
- Aligned contact map must have ≥ min(10, 0.01 × seq_length) non-diagonal contacts
- If fewer contacts than expected given alignment identity, log warning and flag

**Layer 4 — Database-level monitoring:**
- Track per-database contact map failure rates in real-time
- If any database exceeds 25% failure rate, halt and alert
- Write `contact_map_failures.tsv` audit log: query_id, target_id, db_name, failure_type, failure_message, timestamp

### 2.6 FoldComp Structure Validation

**Validation at decompression time:** [Source: security]
```python
def safe_foldcomp_decompress(db_path: str, entry_id: str) -> str:
    try:
        with foldcomp.open(db_path) as db:
            pdb_string = db[entry_id]
    except (KeyError, RuntimeError, IndexError) as e:
        raise FoldCompDecompressionError(f"Failed for {entry_id}: {e}")
    if not pdb_string or len(pdb_string) < 100:
        raise FoldCompDecompressionError(f"{entry_id}: output empty or truncated")
    atom_lines = [l for l in pdb_string.split('\n') if l.startswith('ATOM')]
    if len(atom_lines) < 10:
        raise FoldCompDecompressionError(f"{entry_id}: only {len(atom_lines)} ATOM records")
    ca_lines = [l for l in atom_lines if l[12:16].strip() == 'CA']
    if len(ca_lines) < 5:
        raise FoldCompDecompressionError(f"{entry_id}: only {len(ca_lines)} C-alpha atoms")
    return pdb_string
```

**Database-level spot-check (run once at initialization):** Sample 100 entries, validate decompression, warn if >5% failure rate. [Source: security]

### 2.7 FoldComp Database Header Management

**Problem:** Per-database special-casing for header parsing. ESM databases require `sed` header correction. Directory names determine parsing behavior — inherently fragile. [Source: critical-review]

**Solution — Database manifest + registry:**

Manifest file (`manifest.json`) per database: [Source: critical-review]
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

Code-level abstraction (`DatabaseConfig` + `StructureDatabaseRegistry`): [Source: maintainability]
```python
@dataclass
class DatabaseConfig:
    name: str
    foldcomp_path: Path
    header_correction: Optional[str] = None
    error_ids_path: Optional[Path] = None
    allows_shrinking_query: bool = True  # False for PDB100
    evidence_tier: int = 1  # 1=experimental, 2=predicted high, 3=predicted variable

class StructureDatabaseRegistry:
    _KNOWN_DATABASES = {
        "pdb100": DatabaseConfig(name="pdb100", foldcomp_path=Path("pdb100"),
                                  allows_shrinking_query=False, evidence_tier=1),
        "afdb_swissprot_v4": DatabaseConfig(name="afdb_swissprot_v4",
                                             foldcomp_path=Path("afdb_swissprot_v4"), evidence_tier=2),
        "highquality_clust30": DatabaseConfig(name="highquality_clust30",
                                               foldcomp_path=Path("highquality_clust30"),
                                               error_ids_path=Path("assets/highquality_clust30_error_ids.json"),
                                               evidence_tier=2),
        "esmatlas_v2023_02": DatabaseConfig(name="esmatlas_v2023_02",
                                             foldcomp_path=Path("esmatlas_v2023_02"),
                                             header_correction=r"s/^>\(ESMFOLD V0 PREDICTION FOR \)\(.*\)/>\2/",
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

**Header auto-detection fallback:** Sample 10 entries, apply regex patterns for known formats (UniProt accession, PDB chain, ESM Atlas MGnify ID), infer format. Log detected format and warn if confidence low. [Source: critical-review]

**Pluggable header parsers:** [Source: critical-review]
```python
class HeaderParser(Protocol):
    def parse(self, header: str) -> StructureID: ...
    def requires_sed_correction(self) -> bool: ...
```

### 2.8 Handling Known Hard Problems

- **PDB formatting inconsistencies (~10% failure rate):** Catch `IndexError` and `ContactMapIntegrityError` during `align_contact_map`, log, fall through to next tier [Source: security]
- **FoldComp header inconsistencies:** Use manifest-based parsing + header auto-detection
- **Broken structures in highquality_clust30:** Pre-filter using JSON error ID blocklist with SHA-256 integrity verification [Source: security]
- **Non-standard amino acids:** 193-entry substitution table from OpenMM/pdbfixer (e.g., MSE→MET, HYP→PRO, CSO→CYS)
- **Selenoproteins:** Remove sequences containing U before alignment (U not in PyOpal alphabet)
- **UniProt headers:** Detect pipe-delimited format (`sp|P12345|PROT_HUMAN`), extract accession with sanitization [Source: security]
- **Gzip vs bgzip:** Re-encode via `tabix_compress` for pysam compatibility

---

## 3. ONNX Inference Optimization for CPU and GPU Paths

### 3.1 TensorFlow to ONNX Conversion

Convert all DeepFRI models (GCN and CNN, for MF/BP/CC/EC — 8 models total) from TensorFlow to ONNX:
```bash
python -m tf2onnx.convert --saved-model ./model --output model.onnx --opset 13
```

**Measured speedup: 2–12x** over TensorFlow inference. ONNX Runtime provides:
- Automatic graph optimization (operator fusion, constant folding)
- Execution provider abstraction: `["CUDAExecutionProvider", "CPUExecutionProvider"]`
- Thread-level control: `intra_op_num_threads` and `inter_op_num_threads`

### 3.2 ONNX Numerical Fidelity Validation

**Risk:** Converting the TensorFlow GCN to ONNX introduces potential numerical divergence. The DeepFRI GCN uses custom `GraphConv`/`MultiGraphConv` layers, LSTM-LM features, `SumPooling`, and sigmoid activation. At the score threshold of 0.1, a divergence of 0.01 in pre-sigmoid logit can flip GO term inclusion/exclusion. ~5–10% of predicted GO terms per protein may be threshold-adjacent (score 0.08–0.12). [Source: critical-review]

**Validation protocol:**

1. **Reference comparison on 100 diverse proteins** using both TF and ONNX:
   - Per-prediction typical deviation: **< 1e-5** (most predictions should match to this precision)
   - Maximum absolute difference across all GO terms and proteins: **< 0.005** (a small fraction may exceed 1e-5 but none should exceed 0.005)
   - Number of GO terms that change threshold-crossing status (appear/disappear at 0.1): **< 1% of total**
   - Pearson correlation of full prediction vectors: **> 0.9999**

2. **Cross-platform validation** (repeat on each target): [Source: critical-review]
   - Linux x86_64 (CPU)
   - Linux x86_64 (CUDA GPU)
   - macOS ARM (Apple Silicon, CPU only)
   - Cross-platform max absolute difference: **< 0.01**

3. **Edge-case proteins in test set:** [Source: critical-review]
   - Very short (30–50 residues): minimal graph
   - Very long (>1000 residues): large adjacency matrix, precision accumulation
   - Unusual amino acid composition
   - Proteins with many GO terms near 0.1 threshold

4. **Threshold-adjacent mitigation:** Report all predictions with score ≥ 0.05 in full output. Mark predictions in 0.05–0.15 range as "threshold-adjacent" in metadata. [Source: critical-review]

5. **Model integrity:** SHA-256 checksums for ONNX files, verified on load. [Source: security]

### 3.3 ONNX Model Weight Provenance Verification

**Threat:** Downloaded ONNX models could be tampered with via MITM, compromised server, or DNS hijack. [Source: security]

```python
# assets/model_checksums.json — shipped with package
{
    "version": "1.1",
    "models": {
        "GCN_MF_model.onnx": {
            "sha256": "a1b2c3d4...pinned_hash...",
            "size_bytes": 52428800,
            "source_url": "https://users.flatironinstitute.org/~renfrew/DeepFRI/..."
        }
    }
}
```

```python
def verify_model_checksum(model_path: str, expected_sha256: str) -> bool:
    """Verify SHA-256 checksum of a downloaded model file."""
    sha256 = hashlib.sha256()
    with open(model_path, "rb") as f:
        for chunk in iter(lambda: f.read(8192), b""):
            sha256.update(chunk)
    actual = sha256.hexdigest()
    if actual != expected_sha256:
        raise ModelProvenanceError(
            f"Model checksum mismatch for {model_path}:\n"
            f"  Expected: {expected_sha256}\n"
            f"  Actual:   {actual}\n"
            f"Re-download with: mdeepfri get-models --overwrite")
    return True

def download_models_secure(output_dir: str, version: str = "1.1", verify: bool = True):
    """Download model weights with integrity verification."""
    with open(CHECKSUM_FILE) as f:
        checksums = json.load(f)
    for model_name, info in checksums["models"].items():
        url = info["source_url"]
        if not url.startswith("https://"):
            raise ModelProvenanceError(f"Refusing non-HTTPS URL: {url}")
        model_path = Path(output_dir) / model_name
        urllib.request.urlretrieve(url, model_path)
        if verify:
            # Phase 1: Fast size check
            if model_path.stat().st_size != info["size_bytes"]:
                raise ModelProvenanceError(f"Size mismatch for {model_name}")
            # Phase 2: Full SHA-256
            verify_model_checksum(model_path, info["sha256"])
```

**Two-phase verification:** Fast size check first, then full SHA-256 hash. HTTPS-only enforcement for downloads. `--verify-checksums` (default True) on `get-models` command. `--no-verify` for air-gapped environments. [Source: security]

### 3.4 GPU Utilization Balancing: GCN vs CNN

**Strategy: Sequential mode processing with GPU memory recycling** [Source: performance]

1. Process all GCN proteins first, then all CNN proteins, per ontology mode:
   - Load GCN model for mode X (e.g., MF) → process all structure-aligned proteins → `del gcn_session`
   - Load CNN model for mode X → process all unaligned proteins → `del cnn_session`
   - Repeat for BP, CC, EC
   - Ensures only one model (~2 GB VRAM) is loaded at any time

2. For workstations with ≥16 GB VRAM (e.g., A100):
   - Load GCN and CNN models simultaneously (~4 GB)
   - Interleave predictions for higher GPU utilization
   - Use separate CUDA streams if ONNX Runtime supports it for concurrent GCN/CNN execution

3. For CPU-only (laptop):
   - Sequential processing
   - `intra_op_num_threads` = CPU core count
   - `inter_op_num_threads=1` to avoid oversubscription

4. CUDA provider configuration:
   ```python
   cuda_options = {
       "cudnn_conv_algo_search": "DEFAULT",
       "gpu_mem_limit": int(2 * 1024**3),
       "arena_extend_strategy": "kSameAsRequested"
   }
   ```

### 3.5 Addressing Quadratic Memory Cost of Dense NxN Contact Maps

**Memory cost:** L=1000 → 4 MB; L=2000 → 16 MB; L=5000 → 100 MB per contact map. [Source: performance]

**Strategy: Sparse representation with lazy densification**

1. Store contact maps as sparse coordinate lists throughout pipeline — 10–20x storage reduction
2. Convert to dense NxN only at ONNX `forward_pass()`, one protein at a time
3. Flag proteins >5000 residues for CNN-only (GCN map >100 MB, alignment quality degrades)
4. Memory budget enforcement: check `L² × 4 bytes` before densifying; fall back to CNN if >500 MB (configurable)

### 3.6 Length-Sorted Batching with Adaptive Batch Sizing

**Sort-then-bucket strategy:** [Source: performance]

1. Sort all proteins by sequence length
2. Bucket into length-homogeneous groups: [0–200], [200–500], [500–1000], [1000–2000], [2000–5000]
3. Process shortest-first for early progress feedback

**Adaptive batch sizing formula:** [Source: performance]
```python
def compute_batch_size(max_length: int, vram_budget_mb: int = 2000) -> int:
    per_protein_mb = (max_length**2 * 4 + max_length * 26 * 4) / (1024**2)
    return max(1, int(vram_budget_mb / per_protein_mb))
```
- L=200: batch_size ≈ 32
- L=500: batch_size ≈ 4
- L=1000: batch_size ≈ 1

### 3.7 Centralized Thread Budget with Phase-Based Allocation

**Global thread budget:** `TOTAL_THREADS = int(os.environ.get("MDEEPFRI_THREADS", os.cpu_count()))` [Source: performance]

| Phase | Component | Thread allocation | Notes |
|-------|-----------|-------------------|-------|
| 1. Search | MMseqs2 `--threads` | TOTAL_THREADS | I/O + compute |
| 2. Align | PyOpal `Pool(TOTAL_THREADS)` | TOTAL_THREADS | CPU, SIMD |
| 3. Contact maps | `Pool(TOTAL_THREADS/2)` + OpenMP `prange(nthreads=2)` | TOTAL_THREADS | Nested parallelism |
| 4. Inference | ONNX `intra_op_num_threads=TOTAL_THREADS` | TOTAL_THREADS | Compute |

**Critical rules:**
- Never have two active `multiprocessing.Pool` instances simultaneously
- `OMP_NUM_THREADS=2` with `OMP_WAIT_POLICY=PASSIVE`
- For Cython `prange` in `pairwise_sqeuclidean`: `num_threads=min(2, TOTAL_THREADS / pool_size)` within Pool workers

### 3.8 Producer-Consumer FoldComp Pipeline

**Overlapping I/O-bound decompression with CPU-bound contact map computation:** [Source: performance]

```
[FoldComp decompression workers] → Queue(maxsize=100) → [Contact map computation workers]
```
- Stage 1 (I/O-bound): N/4 workers decompress, extract C-alpha coordinates
- Stage 2 (CPU-bound): 3N/4 workers compute pairwise distances, generate contact maps

```python
with ProcessPoolExecutor(max_workers=io_workers) as decompress_pool:
    with ProcessPoolExecutor(max_workers=compute_workers) as cmap_pool:
        decompress_futures = {
            decompress_pool.submit(decompress_and_extract, protein): protein
            for protein in batch
        }
        for future in as_completed(decompress_futures):
            coords = future.result()
            cmap_pool.submit(compute_contact_map, coords)
```

**Fallback:** Sequential for <1000 proteins (pipeline overhead exceeds benefit).

**Expected savings:** FoldComp ~1–5 ms/protein; contact map ~5–50 ms/protein. Estimated 15–25% wall time reduction for contact map phase.

### 3.9 Disk I/O Management

**Streaming writes:** [Source: performance]
- Open output file once at pipeline start
- Write results incrementally after each prediction
- Flush every 1000 proteins; 64 KB buffer size
- When `--skip-matrix` is active, use `io.StringIO` buffers instead of disk files for intermediate score computations

**Chunked matrix output (when requested):**
- Process in chunks of 10K proteins
- Write each chunk separately: `prediction_matrix_mf_chunk001.tsv`
- Provide merge utility: `mdeepfri merge-matrices -i chunks/ -o combined.tsv`

**Compressed output:** `--compress-output` with `gzip.open(level=1)` — ~5x reduction, minimal CPU overhead [Source: performance]

**Temporary file management:**
- `--tmpdir` for fast local NVMe scratch on HPC
- `--remove-intermediate` deletes search databases after prediction
- Monitor disk usage; warn if available space <5 GB

---

## 4. CLI Design for Biologist End-Users

### 4.1 Installation

Target: `pip install mdeepfri && mdeepfri predict-function -i proteins.fasta -o results/`

**Package structure:**
```
mdeepfri/
├── __init__.py
├── cli.py              # Click-based CLI
├── pipeline.py          # Orchestration logic
├── alignment.py         # PyOpal alignment
├── bio_utils.py         # Structure loading, coordinate extraction
├── contact_map.py       # Contact map classes + validation
├── contact_map_utils.pyx # Cython: pairwise_sqeuclidean, align_contact_map
├── database.py          # FoldComp database management + registry
├── mmseqs.py            # MMseqs2 bindings
├── predict.pyx          # Cython ONNX predictor
├── pdb.py               # PDB100 handling
├── go_propagation.py    # GO-term true-path propagation
├── security.py          # Input validation, provenance checks [Source: security]
├── utils.py             # Shell commands, FASTA I/O
└── assets/
    ├── highquality_clust30_error_ids.json  # JSON blocklist [Source: security]
    └── model_checksums.json                 # SHA-256 hashes [Source: security]
```

**Dependencies:**
- Python ≥ 3.11, < 3.13
- Click ~= 8.0, numpy ~= 2.3, biotite ≥ 1.3, pysam ≥ 0.18
- pyopal ~= 0.7, foldcomp (latest), onnxruntime (CPU) or onnxruntime-gpu
- obonet ≥ 0.3, networkx ≥ 2.6, tqdm
- Build: setuptools ≥ 80, cython ~= 3.0, archspec ~= 0.2.0
- Optional: `pip install mdeepfri[interpretability]` for TensorFlow (GradCAM saliency) [Source: critical-review]

**External binaries:** MMseqs2 and FoldComp, bundled or auto-downloaded on first run.

### 4.2 CLI Commands

```bash
# Full workflow
mdeepfri predict-function \
  -i proteins.fasta -o results/ \
  -w /path/to/weights \
  -d /path/to/afdb_swissprot_v4 \
  -d /path/to/highquality_clust30 \
  -p mf -p bp -p cc -t 8 --skip-matrix

# Download models with provenance verification
mdeepfri get-models -o weights/ -v 1.1 --verify-checksums

# Search databases only
mdeepfri search-databases -i proteins.fasta -o search_results/ -d db/ -t 16

# Generate contact maps
mdeepfri make-cmaps -i structures/ -o cmaps/ -t 6.0

# Validate database integrity [Source: security]
mdeepfri validate-database -d /path/to/afdb_swissprot_v4 --sample-size 200
```

### 4.3 Key CLI Parameters

| Parameter | Default | Purpose |
|-----------|---------|---------|
| `-s` / `--mmseqs-sensitivity` | 5.7 | MMseqs2 search sensitivity (1.0–7.5) |
| `--mmseqs-min-identity` | 0.5 | Minimum sequence identity |
| `--mmseqs-min-coverage` | 0.9 | Minimum query/target coverage |
| `--mmseqs-max-evalue` | 0.001 | Maximum e-value |
| `--top-k` | 5 | Top hits per query |
| `-t` / `--threads` | 1 | Thread count |
| `-a` / `--angstrom-contact-thresh` | 6.0 | Contact map threshold |
| `--adaptive-contact-thresh` | False | Use pLDDT-dependent threshold [Source: critical-review] |
| `--generate-contacts` | 2 | Gap-fill contacts |
| `--scoring-matrix` | VTML80 | PyOpal scoring matrix [Source: maintainability] |
| `--skip-pdb` | False | Skip PDB100 search |
| `--skip-matrix` | False | Save disk space |
| `--propagate-go-terms` | False | GO true-path propagation |
| `--search-backend` | mmseqs2 | Search method (mmseqs2 or foldseek) [Source: critical-review] |
| `--verify-checksums` | True | Verify ONNX model checksums [Source: security] |
| `--secure-tmpdir` | False | Restrict temp directory permissions [Source: security] |
| `--tmpdir` | system temp | Temporary file directory [Source: performance] |
| `--remove-intermediate` | False | Clean up after prediction |
| `--compress-output` | False | Gzip output files [Source: performance] |
| `--max-protein-length` | 5000 | Max length for GCN (longer → CNN) [Source: performance] |
| `--output-format` | tsv | Output format (tsv or gaf) [Source: performance] |
| `--debug` | False | Verbose logging |

### 4.4 Quick-Start for Biologists

```bash
# Install
pip install mdeepfri

# Download model weights (~500 MB, checksums verified automatically)
mdeepfri get-models -o ~/mdeepfri_weights/ -v 1.1

# Minimal run (PDB100 + CNN fallback, ~2.5 GB disk)
mdeepfri predict-function \
  -i my_proteins.fasta -o my_results/ \
  -w ~/mdeepfri_weights/ -p mf -p bp -p cc -t 4

# Full run (with structure databases for higher coverage, ~15 GB disk)
mdeepfri predict-function \
  -i my_proteins.fasta -o my_results/ \
  -w ~/mdeepfri_weights/ \
  -d ~/databases/afdb_swissprot_v4 \
  -d ~/databases/highquality_clust30 \
  -p mf -p bp -p cc -t 8 --skip-matrix
```

---

## 5. Batch Processing Architecture with Checkpointing and Resume

### 5.1 Chunk-Based Processing

For 200K proteins, process in chunks of 10,000–50,000:
- Write intermediate results to disk between chunks
- Use `--skip-matrix` to avoid writing full prediction matrices (>50 MB per ontology mode)
- Track per-protein provenance: which database provided the structural template

### 5.2 Checkpoint/Resume

Track processed protein IDs in `checkpoint.json`, skip on restart: [Source: performance]
```json
{
    "version": "1.0",
    "input_fasta_sha256": "abc123...",
    "processed_ids": ["protein_1", "protein_2", ...],
    "last_checkpoint_time": "2026-03-23T10:30:00",
    "phase": "predict",
    "chunk_index": 5
}
```

**Atomic writes:** Write checkpoint to temporary file, then rename (prevents corruption on interruption). Validate checkpoint integrity on resume.

### 5.3 Progress Reporting

- tqdm progress bars for each phase (search, align, predict) [Source: performance]
- Estimated time to completion based on current throughput
- Per-phase timing breakdown logged at completion
- Protein count summary: total, GCN-processed, CNN-processed, failed

---

## 6. Error Handling for All Failure Modes

### 6.1 Failure Mode Catalog

| Failure Mode | Frequency | Detection | Recovery |
|-------------|-----------|-----------|----------|
| PDB formatting errors | ~10% of PDB hits | `IndexError` in `align_contact_map` | Fall through to Tier 2 |
| FoldComp decompression failure | ~1–2% | `FoldCompDecompressionError` | Skip entry, log, next hit |
| Truncated C-alpha coordinates | ~1% | Layer 1 validation (< 10 atoms) | Fall through or CNN |
| Non-finite coordinates | Rare | Layer 1 validation (`np.isfinite`) | Fall through or CNN |
| Asymmetric contact map | Rare | Layer 2 validation | Skip, re-extract |
| Extreme contact density | ~2% | Layer 2 validation (density check) | CNN fallback |
| MMseqs2/PyOpal identity divergence | ~5–10% in twilight zone | Dual-identity comparison | Fall through if PyOpal < 45% |
| Non-standard amino acids | ~5% of proteins | Substitution table (193 entries) | Auto-substitute |
| Selenocysteine (U) | ~0.1% | Alphabet check | Remove before alignment |
| GPU OOM during inference | Varies | ONNX Runtime exception | Fall back to CPU |
| Disk exhaustion | Varies | Monitor available space | Warn at < 5 GB, halt at < 1 GB |
| Checkpoint corruption | Rare | Atomic writes + validation | Re-process from last good checkpoint |

### 6.2 Shell Injection Prevention

**Replace all `os.system()` with `subprocess.run()` throughout codebase:** [Source: security]

```python
# BEFORE (vulnerable):
os.system(fr"sed -i 's/^>\(ESMFOLD V0 PREDICTION FOR \)\(.*\)/>\2/' {output_file}")

# AFTER (safe):
subprocess.run(
    ["sed", "-i", r"s/^>\(ESMFOLD V0 PREDICTION FOR \)\(.*\)/>\2/", str(output_file)],
    check=True, capture_output=True, timeout=300)
```

**FASTA input sanitization (`security.py`):** [Source: security]
```python
SAFE_SEQID_PATTERN = re.compile(r'^[A-Za-z0-9_.\-|:]+$')
MAX_SEQID_LENGTH = 512
MAX_SEQUENCE_LENGTH = 50000

def sanitize_fasta_header(header: str) -> str:
    seq_id = header.lstrip('>').split()[0]
    if '|' in seq_id:
        parts = seq_id.split('|')
        seq_id = parts[1] if len(parts) >= 2 else parts[0]
    if not SAFE_SEQID_PATTERN.match(seq_id):
        raise FASTAValidationError(f"Disallowed characters: '{seq_id[:50]}'")
    if len(seq_id) > MAX_SEQID_LENGTH:
        raise FASTAValidationError(f"Header exceeds max length: {len(seq_id)}")
    return seq_id
```

### 6.3 Error-ID Blocklist: Pickle → JSON Migration

**Critical vulnerability:** `pickle.load()` for `highquality_clust30_error_ids.pkl` can execute arbitrary code. [Source: security]

**Solution:** Migrate to JSON with SHA-256 integrity verification:
```python
EXPECTED_ERROR_IDS_HASH = "abc123...pinned_hash..."

def load_error_ids(data_path: Path) -> set:
    error_ids_path = data_path / "highquality_clust30_error_ids.json"
    content = error_ids_path.read_bytes()
    actual_hash = hashlib.sha256(content).hexdigest()
    if actual_hash != EXPECTED_ERROR_IDS_HASH:
        raise SecurityError("Blocklist integrity check failed")
    error_ids = json.loads(content)
    if not isinstance(error_ids, list) or not all(isinstance(x, str) for x in error_ids):
        raise SecurityError("Invalid blocklist structure")
    return set(error_ids)
```

### 6.4 Secure Temporary Directories for HPC

On shared HPC clusters, intermediate files may be readable by other users. [Source: security]

```python
def create_secure_tmpdir(base_dir: str = None) -> str:
    tmpdir = tempfile.mkdtemp(dir=base_dir, prefix="mdeepfri_")
    os.chmod(tmpdir, stat.S_IRWXU)  # 700: owner only
    return tmpdir
```

```python
def secure_write(filepath: str, content: str, mode: str = "w"):
    """Write a file with restricted permissions (600)."""
    fd = os.open(filepath, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, mode) as f:
        f.write(content)
```

**Pipeline integration:** When `--secure-tmpdir` is enabled, the `secure_tmpdir` flag propagates through `hierarchical_database_search()` → MMseqs2 search → all temporary file creation. FASTA query files written to secure tmpdir use `secure_write()` with 600 permissions.

Enable via `--secure-tmpdir` flag. All intermediate files created with 600 permissions.

---

## 7. Interpretability: Per-Residue Importance and GO Term Contextualization

### 7.1 Two-Tier Interpretability at Scale

**Tier 1 — Lightweight metadata (always computed, zero overhead):**
- Prediction score per GO term (threshold ≥ 0.1 for inclusion)
- Network type (GCN vs CNN) — indicates structural evidence availability
- Alignment metadata: template ID, database name, sequence identity (both MMseqs2 and PyOpal), coverage [Source: critical-review]
- Artificial contact fraction (`n_generated_contacts / n_total_contacts`) [Source: critical-review]
- Contact map integrity flag (`cmap_validated`: boolean) [Source: security]
- Information Content (IC) of predicted GO terms from GO DAG
- Confidence tier: [Source: critical-review]
  - **High** (score ≥ 0.5)
  - **Standard** (0.2–0.5)
  - **Low** (0.1–0.2)
  - **Threshold-adjacent** (0.05–0.15, flagged for ONNX numerical sensitivity)

**Tier 2 — Deep interpretability (on-demand, GradCAM saliency):**
- Per-residue saliency maps for high-scoring predictions (score ≥ 0.5) or user-selected proteins
- Requires original TensorFlow model (not ONNX) — saliency is a post-hoc analysis step
- CLI flag: `--saliency --saliency-top-n 100`
- Output: JSON with per-residue saliency vectors per GO term
- Make TensorFlow an optional dependency: `pip install mdeepfri[interpretability]` [Source: critical-review]

**Long-term GradCAM alternatives:** [Source: critical-review]
1. Pre-compute saliency for a reference set of well-characterized proteins and provide as lookup table
2. Implement gradient-free attribution (e.g., occlusion-based saliency) that works directly with ONNX Runtime, eliminating the TensorFlow dependency entirely

### 7.2 GradCAM for GCNs

DeepFRI includes GradCAM adapted for GCNs (Predictor.py `GradCAM` class):
1. Build gradient model from inputs to GCNN_concatenate layer output
2. For each predicted GO term, compute gradients via `tf.GradientTape()`
3. Weight feature map channels by mean gradients
4. Sum weighted feature maps → per-residue activation score
5. Normalize to [0, 1]

**Biological meaning:** High-activation residues correspond to functional sites — binding pockets, catalytic residues, interaction interfaces (validated in Gligorijević et al. 2021, Fig. 2c).

### 7.3 Verification Features for Biologists

- **Cross-reference with eggNOG:** Report concordance rate (target: ~70% at score ≥ 0.2, ~73% at score ≥ 0.5 per Maranga et al.)
- **Structural evidence:** Report template PDB/AlphaFold ID for inspection
- **GO propagation:** True-path rule via obonet/networkx ensures ontology consistency (`--propagate-go-terms`)
- **IC reporting:** Information content per GO term based on UniProt frequency — calibrate expectation (DeepFRI annotations tend to be less specific than eggNOG) [Source: critical-review]

### 7.4 Visualization Output

- PyMOL script: alter B-factor column with saliency values, color by blue-white-red spectrum
- Seaborn heatmap images for per-residue saliency
- Window-averaged saliency (default window=3) for smoother visualization

### 7.5 Validation of Interpretability

- For proteins with known catalytic residues (UniProt active site annotations), verify GradCAM highlights correct residues [Source: performance]
- Compute precision@k: fraction of top-k saliency residues overlapping known functional sites
- Use curated set of ~100 well-characterized enzymes

---

## 8. Pipeline Stage Interfaces and Data Contracts

### 8.1 Typed Data Contracts

The pipeline is decomposed into five stages communicating through explicit, typed data contracts: [Source: maintainability]

```
Stage 1: Search      → produces SearchResult
Stage 2: Align       → produces AlignmentResult
Stage 3: ContactMap  → produces ContactMapResult
Stage 4: Predict     → produces PredictionResult
Stage 5: Output      → produces results.tsv, alignment_summary.tsv
```

```python
@dataclass(frozen=True)
class SearchHit:
    query_id: str
    target_id: str
    identity: float           # MMseqs2 identity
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
    query_sequence: str         # ungapped
    target_name: str
    target_sequence: str        # ungapped
    gapped_query: str
    gapped_target: str
    query_identity_mmseqs2: float   # MMseqs2 identity [Source: critical-review]
    query_identity_pyopal: float    # PyOpal identity [Source: critical-review]
    query_coverage: float
    target_coverage: float
    db_name: str
    coords: Optional[np.ndarray] = None  # C-alpha coordinates

@dataclass(frozen=True)
class ContactMapResult:
    alignment: AlignmentResult
    contact_map: Optional[np.ndarray]   # NxN binary, None if alignment failed
    validated: bool = False              # passed integrity checks [Source: security]
    artificial_contact_fraction: float = 0.0  # generated/total [Source: critical-review]
    contact_threshold_angstrom: float = 6.0   # threshold used [Source: critical-review]

@dataclass
class PredictionResult:
    protein_id: str
    network_type: str   # "gcn" or "cnn"
    mode: str           # "mf", "bp", "cc"
    go_terms: List[Tuple[str, str, float]]  # (GO ID, name, score)
    alignment_info: Optional[AlignmentResult]
```

**Key property:** Each stage depends ONLY on the output dataclass of the previous stage. This enables:
- Replacing MMseqs2 with Foldseek without changing alignment code
- Swapping contact map aligner without touching predictor
- Testing predictor with synthetic ContactMapResult objects

### 8.2 Swappable Contact Map Aligner Protocol

```python
class ContactMapAligner(Protocol):
    def align(self, alignment: AlignmentResult,
              threshold: float,
              generated_contacts: int) -> ContactMapResult: ...
```

**Current implementation — `CythonContactMapAligner`:** [Source: maintainability]
```python
class CythonContactMapAligner:
    def align(self, alignment: AlignmentResult,
              threshold: float = 6.0,
              generated_contacts: int = 2) -> ContactMapResult:
        coords = ValidatedCAlphaCoordinates(alignment.target_name, alignment.coords)
        cmap = coords.calculate_contact_map(threshold=threshold)
        sparse_cmap = cmap.sparsify()
        try:
            aligned_cmap = align_contact_map(
                alignment.gapped_query, alignment.gapped_target,
                sparse_cmap, generated_contacts=generated_contacts)
            validate_contact_map(aligned_cmap, len(alignment.query_sequence), alignment.target_name)
            return ContactMapResult(alignment=alignment, contact_map=aligned_cmap,
                                     validated=True, contact_threshold_angstrom=threshold)
        except (IndexError, ContactMapIntegrityError) as e:
            logger.warning("Contact map alignment failed for %s: %s", alignment.query_name, e)
            return ContactMapResult(alignment=alignment, contact_map=None)
```

### 8.3 Independently Testable Predictor

```python
class DeepFRIPredictor:
    def __init__(self, weights_path: str, mode: str, threads: int = 1): ...

    def predict_with_structure(self, sequence: str, contact_map: np.ndarray) -> np.ndarray:
        """GCN branch: sequence + contact map → prediction vector."""
        S = seq2onehot(sequence).reshape(1, -1, 26).astype(np.float32)
        A = contact_map.reshape(1, *contact_map.shape).astype(np.float32)
        return self.gcn_session.run(None, {
            self.gcn_input_names[0]: A, self.gcn_input_names[1]: S
        })[0][:, :, 0].reshape(-1)

    def predict_sequence_only(self, sequence: str) -> np.ndarray:
        """CNN branch: sequence only → prediction vector."""
        S = seq2onehot(sequence).reshape(1, -1, 26).astype(np.float32)
        return self.cnn_session.run(None, {
            self.cnn_input_names[0]: S
        })[0][:, :, 0].reshape(-1)
```

```python
# Testing predictor in isolation — no alignment pipeline needed:
def test_gcn_predictor_known_protein():
    predictor = DeepFRIPredictor("weights/", mode="mf")
    # Synthetic 100-residue contact map (identity + nearest neighbors)
    cmap = np.eye(100, dtype=np.float32)
    for i in range(99):
        cmap[i, i+1] = cmap[i+1, i] = 1
    sequence = "M" + "A" * 98 + "K"
    result = predictor.predict_with_structure(sequence, cmap)
    assert result.shape == (predictor.num_go_terms,)
    assert np.all(result >= 0) and np.all(result <= 1)

def test_cnn_predictor_known_protein():
    predictor = DeepFRIPredictor("weights/", mode="mf")
    sequence = "MSKGEELFTGVVPILVELDGDVNGHKFSVSGEGEGDATYG"  # GFP fragment
    result = predictor.predict_sequence_only(sequence)
    assert result.shape == (predictor.num_go_terms,)
```

### 8.4 Scoring Matrix and GO Ontology Upgrade Strategy

**Scoring matrix upgrade (VTML80 → e.g. VTML200):** [Source: maintainability]
```bash
mdeepfri search-databases -i test_1000.fasta -o old/ --scoring-matrix VTML80
mdeepfri search-databases -i test_1000.fasta -o new/ --scoring-matrix VTML200
python compare_alignments.py old/alignment_summary.tsv new/alignment_summary.tsv
```
Validation scope: Only alignment stage needs revalidation. Contact map and predictor unaffected.

**GO ontology upgrade:** [Source: maintainability]
```bash
wget -O go-basic-old.obo "https://release.geneontology.org/2024-01-17/ontology/go-basic.obo"
wget -O go-basic-new.obo "https://release.geneontology.org/2025-01-15/ontology/go-basic.obo"
python go_propagation.py --obo go-basic-old.obo --input results.tsv --output propagated_old.tsv
python go_propagation.py --obo go-basic-new.obo --input results.tsv --output propagated_new.tsv
python compare_go_propagation.py propagated_old.tsv propagated_new.tsv
```
Key insight: GO propagation is separate and optional — upgrading the ontology never requires rerunning search/alignment/inference.

---

## 9. Integration with Bioinformatics Workflows

### 9.1 Output Format

**Primary output: `results.tsv`** (tab-delimited)
```
protein  network_type  prediction_mode  go_term  score  go_name  aligned  target_id  db_name  query_identity_mmseqs2  query_identity_pyopal  query_coverage  target_coverage  artificial_contact_frac  confidence_tier  cmap_validated
```

**Secondary outputs:**
- `alignment_summary.tsv`: Per-protein alignment metadata
- `prediction_matrix_{mode}.tsv`: Full score matrix (optional, `--skip-matrix` to omit)
- `results_propagated.tsv`: GO-propagated results (optional)
- `contact_map_failures.tsv`: Audit log of validation failures [Source: security]

**GAF format option:** `--output-format gaf` for GO Annotation File format, compatible with GO enrichment tools (GOATOOLS, topGO) [Source: performance]

### 9.2 Pipeline Positioning

```
Raw reads → QC (fastp) → Assembly (MegaHIT) → Gene prediction (Prodigal)
         → Clustering (CD-HIT 95%)
         → Annotation:
             ├── eggNOG-mapper (orthology-based, 12% GO coverage)
             ├── mDeepFRI (structure-based, 99% GO coverage)  ← THIS TOOL
             └── InterProScan (domain-based)
         → Downstream: GO enrichment, pathway analysis
```

### 9.3 Nextflow Module

```nextflow
process deepfri_annotate {
    container 'quay.io/mdeepfri/mdeepfri:latest'
    cpus params.threads
    memory '16 GB'

    input:
    path proteins_fasta
    path weights_dir
    path db_swissprot

    output:
    path "results/results.tsv", emit: annotations

    script:
    """
    mdeepfri predict-function \
      -i ${proteins_fasta} -o results/ \
      -w ${weights_dir} -d ${db_swissprot} \
      -p mf -p bp -p cc -t ${task.cpus} --skip-matrix
    """
}
```

### 9.4 Snakemake Rule

```python
rule deepfri_annotate:
    input:
        fasta="proteins.fasta",
        weights="weights/",
        db="databases/afdb_swissprot_v4"
    output: "results/results.tsv"
    threads: 8
    shell:
        "mdeepfri predict-function -i {input.fasta} -o results/ "
        "-w {input.weights} -d {input.db} -p mf -p bp -p cc "
        "-t {threads} --skip-matrix"
```

### 9.5 Docker/Singularity Container

```dockerfile
FROM python:3.12-slim
RUN pip install mdeepfri
RUN mdeepfri get-models -o /models -v 1.1 --verify-checksums
# Non-root user for security [Source: security]
RUN useradd -m mdeepfri
USER mdeepfri
ENTRYPOINT ["mdeepfri"]
```

Singularity-compatible (no root required on HPC). Bioconda recipe for conda-based workflows. [Source: performance]

### 9.6 Programmatic API

```python
from mDeepFRI.pipeline import load_query_file, hierarchical_database_search, predict_protein_function

query_file = load_query_file("proteins.fasta", min_length=30, max_length=5000)
dbs = hierarchical_database_search(
    query_file, output_path="./search_results",
    databases=["afdb_swissprot_v4"], threads=8)
predict_protein_function(
    query_file, databases=dbs, weights="./weights",
    output_path="./results", deepfri_processing_modes=["mf", "bp", "cc"],
    skip_matrix=True, threads=8)
```

---

## 10. Modularity: Plugin Architecture and PPI Extension

### 10.1 Plugin Architecture

```python
class FeatureProvider(ABC):
    @abstractmethod
    def search(self, query_sequences: Dict[str, str]) -> Dict[str, Any]: ...
    @abstractmethod
    def extract_features(self, search_results: Any) -> Dict[str, np.ndarray]: ...
    @abstractmethod
    def validate_features(self, features: Dict[str, np.ndarray]) -> bool: ...  # [Source: security]
```

Current structural homolog search implements this interface. Future PPI feature provider implements the same interface. Pipeline orchestrator calls all registered providers and merges features.

### 10.2 PPI Extension Path

1. **Immediate (v1):** Post-hoc PPI context — use STRING/IntAct to re-rank predictions [Source: critical-review]
2. **Future (v2):** Multi-graph GCN with separate structure and PPI branches, merged at pooling layer
3. The `MultiGraphConv` layer in DeepFRI already supports multiple adjacency matrices — natural extension point

### 10.3 Database Extension

Adding a new structure database requires only: [Source: maintainability]
1. Place FoldComp files in a directory
2. Create or auto-generate `manifest.json`
3. Register in `StructureDatabaseRegistry` (or use auto-detection for standard formats)
4. Optionally register a custom `HeaderParser`

---

## 11. Testing and Validation Strategy with Biological Benchmarks

### 11.1 Unit Tests — Per-Stage Isolation

| Stage | Component | Test | Acceptance |
|-------|-----------|------|------------|
| Search | `QueryFile.search` | Known query against known DB | Correct hit count, identity |
| Search | `QueryFile.remove_sequences` | Remove known IDs | Remaining sequences correct |
| Search | `QueryFile.remove_selenocysteine` | Sequence with U | Removed and logged |
| Align | `_pyopal_align` | Known sequence pair | Identity matches expected |
| Align | `insert_gaps` | Known alignment string | CIGAR-like M/I/D correct |
| CMap | `seq2onehot` | Known sequence | Alphabet: `-DGULNTKHYWCPVSOIEFXQABZRM` (26 chars) |
| CMap | `ContactMap` | Synthetic matrix | `np.allclose(cmap, cmap.T)`, binary, diagonal |
| CMap | `pairwise_sqeuclidean` | Known coordinates | Match `scipy.spatial.distance` |
| CMap | `align_contact_map` | Known alignment + contacts | Manual verification |
| CMap | Non-standard AA | MSE→MET, HYP→PRO, CSO→CYS | Table lookup correct |
| Predict | `forward_pass` (GCN) | Synthetic cmap + sequence | Valid shape, range [0,1] |
| Predict | `forward_pass` (CNN) | Sequence only | Valid shape, range [0,1] |
| DB | `StructureDatabaseRegistry` | Known + unknown DB names | Correct config returned |
| DB | `allows_shrinking_query` | PDB100 vs others | False for PDB100 |
| Validate | `validate_contact_map` | Valid + corrupted cmaps | Correct accept/reject |
| Validate | Coordinate validation | Finite + NaN coords | Correct accept/reject |
| Security | `sanitize_fasta_header` | Valid + malicious headers | Correct accept/reject [Source: security] |
| Security | `verify_model_checksum` | Correct + tampered files | Correct pass/fail [Source: security] |
| Security | `load_error_ids` | Valid + tampered JSON | Correct pass/fail [Source: security] |

### 11.2 Interface Contract Tests

Verify that data contracts between stages are respected: [Source: maintainability]

```python
def test_search_result_feeds_alignment():
    search_result = SearchResult(
        hits={"q1": [SearchHit("q1", "t1", 0.7, 0.95, 0.92, 1e-10, 200.0, "pdb100")]},
        unmatched_queries=set())
    alignment = align_from_search_result(search_result, sequence_db, threads=1)
    assert isinstance(alignment[0], AlignmentResult)

def test_alignment_result_feeds_contact_map():
    aln = AlignmentResult(query_name="q1", query_sequence="MAKA", target_name="t1",
        target_sequence="MAKV", gapped_query="MAKA", gapped_target="MAKV",
        query_identity_mmseqs2=0.75, query_identity_pyopal=0.73,
        query_coverage=1.0, target_coverage=1.0,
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

### 11.3 Component Swappability Tests

```python
def test_alternative_contact_map_aligner():
    """Different aligner produces valid ContactMapResult for downstream."""
    class MockAligner:
        def align(self, alignment, threshold=6.0, generated_contacts=2):
            n = len(alignment.query_sequence)
            return ContactMapResult(alignment=alignment, contact_map=np.eye(n, dtype=np.float32), validated=True)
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

### 11.4 Security-Specific Tests

| Test | Input | Expected |
|------|-------|----------|
| Shell injection via FASTA header | `>prot; rm -rf /tmp/test` | `FASTAValidationError` raised |
| Shell injection via database path | Path with `$(command)` | `shlex.quote()` prevents execution |
| Pickle deserialization attack | Crafted pickle with `os.system()` | JSON-only loading, pickle rejected |
| Model weight tampering | ONNX file with 1 flipped bit | `ModelProvenanceError` raised |
| Truncated FoldComp structure | Entry with <10 ATOM records | `FoldCompDecompressionError` raised |
| Non-HTTPS model download | HTTP URL | `ModelProvenanceError` raised |
| Temp directory permissions | Shared filesystem | Confirms 700 permissions |

### 11.5 Integration Tests

| Test | Input | Expected |
|------|-------|----------|
| End-to-end small batch | 10 known PDB proteins | Predictions match known GO terms at score ≥ 0.5 |
| CNN fallback | 10 proteins, no structural homologs | Valid CNN predictions |
| Shrinking query | 100 proteins, 3 databases | Correct query reduction |
| Failed PDB re-search | Protein matching problematic PDB | Falls through to Tier 2 |
| Checkpoint/resume | Interrupt at 50%, restart | Resumes, same final result [Source: performance] |
| Very large protein | >3000 residues | Memory-safe processing or CNN fallback [Source: performance] |
| FoldComp header detection | Multiple database formats | Correct parsing for each |
| Contact map validation pipeline | Mix of valid + corrupted | Valid predicted, corrupted logged [Source: security] |

### 11.6 Validation Benchmarks

1. **ONNX numerical fidelity** (Section 3.2): 100 proteins, cross-platform [Source: critical-review]
2. **Contact threshold comparison**: 1,000 UHGP proteins at 6 Å vs 10 Å — compare Fmax [Source: critical-review]
3. **Identity threshold validation**: PyOpal vs MMseqs2 identity agreement rate on 10K proteins [Source: critical-review]
4. **Gap heuristic impact**: GCN vs CNN for proteins with >20% artificial contacts [Source: critical-review]
5. **Contact map quality by identity bins**: [Source: performance]
   - 0.9–1.0: F1 > 0.95
   - 0.7–0.9: F1 > 0.80
   - 0.5–0.7: F1 > 0.60
6. **UHGP full run**: 200K proteins, concordance with eggNOG (target: ≥70% at score ≥ 0.2) [Source: critical-review]
7. **CAFA-style**: Held-out PDB proteins (≤30% identity to training), Fmax ≥ 0.5 for MF-GO
8. **Benchmark vs established tools**: mDeepFRI vs eggNOG-mapper vs InterProScan — coverage, specificity (mean IC), concordance [Source: performance]

### 11.7 Performance Benchmarks

- Wall-clock time at 1K, 10K, 100K, 200K proteins [Source: performance]
- Peak memory (RSS) at each scale
- GPU utilization during inference (nvidia-smi sampling)
- Scaling curve: threads vs speedup for each phase
- Disk I/O profile: intermediate sizes, write throughput
- Security overhead measurement (target: <5%) [Source: security]

**Key Performance Indicators (KPIs):** [Source: performance]
- Proteins processed per minute: >140/min on standard, >830/min on full
- GPU utilization during inference: >70%
- Peak memory: <12 GB on standard, <32 GB on full
- Disk intermediates: <10 GB peak

---

## 12. Performance Targets

### 12.1 Hardware Configurations

| Configuration | Hardware | 200K proteins | Per-protein | Bottleneck |
|---------------|----------|---------------|-------------|------------|
| **Minimal** | Laptop, 4 cores, no GPU, 16 GB RAM | ~24–48 hours | ~0.4–0.9 sec | ONNX CPU inference |
| **Standard** | Workstation, 16 cores, 64 GB RAM | ~6–12 hours | ~0.1–0.2 sec | MMseqs2 search + alignment |
| **Full** | HPC, 32 cores, A100 GPU, 128 GB RAM | ~2–4 hours | ~0.04–0.07 sec | MMseqs2 search |

### 12.2 Bottleneck Breakdown (Standard Hardware, 200K Proteins)

| Phase | % Wall time |
|-------|------------|
| MMseqs2 search (3 databases) | ~30% |
| PyOpal alignment + contact map alignment | ~25% |
| FoldComp decompression + coordinate extraction | ~15% |
| ONNX inference (GCN + CNN, 3 modes) | ~20% |
| I/O (FASTA reading, result writing, intermediates) | ~10% |

### 12.3 Memory Budget per Phase (Standard: 64 GB RAM)

| Phase | Peak memory | Notes |
|-------|-------------|-------|
| MMseqs2 search | ~8–16 GB | Database index in memory |
| PyOpal alignment | ~2–4 GB | Pool workers × alignment buffers |
| Contact map computation | ~4–8 GB | Dense NxN, one at a time |
| ONNX inference GCN | ~4–6 GB CPU / ~2 GB VRAM GPU | Model + input tensors |
| ONNX inference CNN | ~2–3 GB CPU / ~2 GB VRAM GPU | Model + sequence tensor |

### 12.4 Storage Requirements

| Component | Minimal (laptop) | Full (HPC) |
|-----------|------------------|-------------|
| Model weights | ~500 MB | ~500 MB |
| PDB100 FASTA | ~2 GB | ~2 GB |
| afdb_swissprot_v4 | — | ~3 GB |
| highquality_clust30 | — | ~8 GB |
| MMseqs2 intermediates | ~1 GB | ~5–10 GB |
| Prediction output | ~200 MB | ~200 MB–10 GB |
| **Total** | **~3.5 GB** | **~25 GB peak, ~15 GB after cleanup** |

---

## 13. Implementation Sequencing with Dependencies and Effort Estimates

### Phase 1: Core Pipeline + Security Foundation (Weeks 1–4)

**Dependencies: None. De-risk first: ONNX conversion numerical parity.**

| Task | Effort | Dependencies |
|------|--------|-------------|
| Input sanitization module (`security.py`) | 3 days | None |
| Replace `os.system()` with `subprocess.run()` | 2 days | None |
| ONNX model conversion + checksum generation | 3 days | None |
| ONNX numerical fidelity validation (100 proteins, 3 platforms) | 5 days | ONNX conversion |
| Error-ID blocklist pickle → JSON migration | 1 day | None |
| Cython modules: `contact_map_utils.pyx`, `predict.pyx` | 5 days | None |
| Define data contract dataclasses | 2 days | None |
| `StructureDatabaseRegistry` + `DatabaseConfig` | 3 days | None |
| FoldComp database management with manifest + validation | 3 days | Registry |
| MMseqs2 integration producing `SearchResult` | 5 days | Data contracts |
| PyOpal alignment producing `AlignmentResult` with dual-identity | 4 days | Data contracts |
| `ContactMapAligner` protocol + `CythonContactMapAligner` | 4 days | Cython, data contracts |
| Contact map validation (4 layers) | 3 days | ContactMapAligner |
| Pipeline orchestration with stage boundaries | 5 days | All above |

**Deliverable:** Working pipeline with security hardening, validated ONNX models, typed stage interfaces.
**Validation gate:** ONNX fidelity tests must pass before proceeding.

### Phase 2: CLI + Packaging (Weeks 4–5)

**Dependencies: Phase 1**

| Task | Effort | Dependencies |
|------|--------|-------------|
| Click CLI with all commands and parameters | 4 days | Phase 1 |
| PyPI packaging with Cython build | 3 days | Phase 1 |
| Model weight distribution with provenance verification | 2 days | Checksums |
| Error handling, help text, progress bars | 2 days | CLI |
| `validate-database` command | 1 day | FoldComp validation |

**Deliverable:** `pip install mdeepfri` works end-to-end.

### Phase 3: Interpretability + Quality (Weeks 5–7)

**Dependencies: Phase 2**

| Task | Effort | Dependencies |
|------|--------|-------------|
| Confidence stratification with threshold-adjacent flagging | 2 days | Phase 2 |
| Artificial contact fraction tracking | 2 days | ContactMapAligner |
| Dual-identity and cmap_validated in output | 1 day | Phase 2 |
| GO propagation via obonet | 3 days | Phase 2 |
| GradCAM saliency (optional TF dependency) | 5 days | Phase 2 |
| IC reporting per GO term | 2 days | GO propagation |

**Deliverable:** Interpretable output with confidence tiers, saliency, quality flags.

### Phase 4: Performance Optimization (Weeks 7–9)

**Dependencies: Phases 1–3**

| Task | Effort | Dependencies |
|------|--------|-------------|
| Length-sorted batching with adaptive batch sizes | 3 days | Phase 1 |
| Producer-consumer FoldComp pipeline | 4 days | Phase 1 |
| Centralized thread budget with phase-based allocation | 3 days | Phase 1 |
| Streaming output writes with checkpointing | 3 days | Phase 2 |
| Memory budget enforcement for large proteins | 2 days | Phase 1 |
| `--compress-output`, `--remove-intermediate`, `--tmpdir` | 2 days | Phase 2 |

**Deliverable:** Pipeline meeting performance targets at 200K scale.

### Phase 5: Critical Threshold Validation (Weeks 7–9, parallel with Phase 4)

**Dependencies: Phase 1**

| Task | Effort | Dependencies |
|------|--------|-------------|
| 6 Å vs 10 Å empirical comparison (1000 UHGP proteins) | 5 days | Phase 1 |
| MMseqs2 vs PyOpal identity agreement analysis | 3 days | Phase 1 |
| Gap heuristic impact assessment (GCN vs CNN) | 3 days | Phase 1 |
| Contact map quality by identity bins | 2 days | Phase 1 |
| Adaptive contact threshold implementation | 3 days | Validation results |

**Deliverable:** Empirically validated threshold choices, adaptive thresholds implemented.

### Phase 6: Workflow Integration + Scale Validation (Weeks 9–12)

**Dependencies: Phases 1–5**

| Task | Effort | Dependencies |
|------|--------|-------------|
| Docker/Singularity container (non-root) | 2 days | Phase 2 |
| Nextflow/Snakemake modules | 3 days | Phase 2 |
| GAF output format | 2 days | Phase 2 |
| Bioconda recipe | 2 days | Phase 2 |
| Programmatic API documentation | 2 days | Phase 2 |
| Full UHGP 200K annotation run | 5 days | Phase 4 |
| eggNOG concordance validation | 2 days | Full run |
| CAFA-style benchmarking | 3 days | Phase 1 |
| Foldseek experimental backend | 5 days | SearchBackend protocol |
| `FeatureProvider` plugin architecture | 3 days | Phase 1 |
| Security test suite (injection, tampering, permissions) | 3 days | Phase 1 |
| Interface contract + swappability test suite | 3 days | Phase 1 |
| Performance benchmarking at all scales | 3 days | Phase 4 |
| Scoring matrix and GO ontology upgrade protocols | 2 days | Phase 3 |

**Deliverable:** Validated, benchmarked release ready for publication.

---

## 14. Risk Register

| Risk | Severity | Probability | Mitigation |
|------|----------|-------------|------------|
| ONNX numerical divergence at score threshold | High | Low | Validation protocol (Section 3.2), threshold-adjacent flagging, cross-platform testing |
| 6 Å threshold discards useful contacts | Medium | Medium | Empirical comparison (Section 2.2), adaptive threshold by pLDDT |
| `generated_contacts=2` noise for insertion-rich proteins | Medium | Medium | Artificial contact fraction tracking, adaptive heuristic (Section 2.3) |
| MMseqs2/PyOpal identity disagreement | High | Medium | Dual-identity reporting, secondary PyOpal ≥45% threshold (Section 2.1) |
| FoldComp header format changes | Medium | Low | Manifest system, auto-detection, pluggable parsers (Section 2.7) |
| Memory exhaustion on large proteins | Medium | Medium | Sparse maps, memory budget enforcement, CNN fallback (Section 3.5) |
| Thread oversubscription | Medium | High | Phase-based allocation, OMP_NUM_THREADS control (Section 3.7) |
| PDB formatting failures (~10%) | Low | High | 4-layer validation, fall-through to next tier (Section 2.5) |
| Shell injection via FASTA headers | High | Low | Input sanitization, subprocess.run() (Section 6.2) |
| Pickle deserialization attack | Critical | Low | JSON migration with hash verification (Section 6.3) |
| Tampered ONNX models | High | Low | SHA-256 checksums, HTTPS-only (Section 3.3) |
| Intermediate file exposure on HPC | Medium | Medium | Secure tmpdir (700/600 permissions) (Section 6.4) |
| GPU OOM during inference | Medium | Medium | Adaptive batch sizing, VRAM limit (Section 3.6) |
| Disk exhaustion on large runs | Medium | Medium | Monitor space, --remove-intermediate (Section 3.9) |
| Checkpoint corruption | Low | Low | Atomic writes, validation on resume (Section 5.2) |
| Hierarchical search complexity | Low | Low | StructureSearchBackend abstraction, Foldseek experiment (Section 1.4) |

---

## 15. Comparison Table — Debate Resolution

| Dimension | Winner | Justification |
|-----------|--------|---------------|
| **Architecture and Scalability** | Maintainability + Critical Review (COMPLEMENTARY) | Maintainability's typed stage interfaces provide the structural backbone; Critical Review's threshold analysis and search backend abstraction provide the scientific rigor. Both are essential. |
| **Usability and Biologist Experience** | All converge (ARBITRARY DIVERGENCE resolved) | CLI designs are nearly identical. Merged by taking the union of flags from all plans: Performance's --compress-output, --tmpdir, checkpoint/resume; Security's --verify-checksums, --secure-tmpdir; Critical Review's confidence tiers. |
| **ML Pipeline Optimization** | Performance + Critical Review (COMPLEMENTARY) | Performance provides the engineering (batch sizing formula, thread budget, producer-consumer pipeline); Critical Review provides the scientific validation (ONNX fidelity protocol, threshold analysis). |
| **Integration and Extensibility** | Maintainability + Security (COMPLEMENTARY) | Maintainability's FeatureProvider protocol + DatabaseRegistry provide extensibility; Security's validate_features() and integrity checks ensure extensions don't break safety properties. |
| **Testing and Validation** | All contribute (COMPLEMENTARY) | Maintainability: interface contract tests. Critical Review: scientific benchmarks. Security: injection/tampering tests. Performance: KPIs and scaling curves. Each covers a unique testing dimension. |

### Genuine Trade-offs Preserved

1. **6 Å vs 10 Å contact threshold**: GENUINE TRADE-OFF between memory/compute (6 Å: 4x fewer contacts) and prediction quality for low-confidence structures (10 Å: more robust). Resolved via adaptive threshold by pLDDT with mandatory empirical validation.

2. **Security overhead vs performance**: GENUINE TRADE-OFF. Contact map validation, input sanitization, and checksum verification add CPU cycles. Target: <5% overhead (Security plan Section 10.5). Must measure and optimize.

3. **Hierarchical search vs unified Foldseek**: GENUINE TRADE-OFF between validation/reproducibility (hierarchical, proven) and simplicity/speed (Foldseek, experimental). Resolved via backend abstraction with hierarchical as default.

---

## 16. Monitoring and Observability

### 16.1 Progress Reporting
- tqdm progress bars for each phase
- Estimated time to completion based on current throughput
- Per-phase timing breakdown logged at completion
- Protein count summary: total, GCN-processed, CNN-processed, failed

### 16.2 Resource Monitoring
- Peak RSS memory logged per phase [Source: performance]
- GPU utilization sampled during inference
- Disk usage warnings approaching limits
- Thread utilization logging in debug mode

### 16.3 Quality Monitoring
- Distribution of prediction scores (histogram in log)
- Fraction GCN vs CNN
- Alignment identity distribution across databases
- Per-database failure rates [Source: security]
- Number of proteins failing each pipeline stage with reasons

### 16.4 Security Audit Logging
Optional audit log (`--audit-log path`) for compliance environments: [Source: security]
- FASTA input validation events
- Model checksum verification results
- Contact map validation failures
- Temporary directory creation/cleanup
- Database integrity spot-check results
