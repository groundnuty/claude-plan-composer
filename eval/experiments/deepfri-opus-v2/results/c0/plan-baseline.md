# Plan

## Scalability Plan for DeepFRI Protein Function Prediction at Metagenomics Scale

### Executive Summary

This plan transforms DeepFRI from a single-protein analysis tool into a metagenomics-scale annotation engine capable of processing 200K+ proteins from the UHGP catalog. The approach builds on the existing Metagenomic-DeepFRI pipeline architecture while addressing its remaining gaps: true batch inference, interpretable output, seamless CLI packaging, and workflow integration. The design supports execution from a biologist's laptop (CPU-only) to HPC nodes with GPU arrays.

---

## 1. Architecture for Handling Proteins Without Known 3D Structures

### 1.1 Problem Analysis

The UHGP catalog contains ~170M protein sequences at 100% identity clustering, with >40% lacking functional annotations. Most of these proteins have no experimentally determined 3D structure. Computing AlphaFold2/ESMFold structures for 200K proteins de novo would require ~2,000 GPU-hours — prohibitively expensive for routine annotation.

DeepFRI's `Predictor` class has two inference modes:
- **GCN mode**: Requires a contact map (adjacency matrix from Cα distances < 10Å threshold). This is the higher-accuracy mode.
- **CNN mode**: Sequence-only via `predict_from_fasta()`. Uses 1D convolutional layers on one-hot encoded sequence. Lower accuracy but no structure needed.

### 1.2 Tiered Structure Resolution Strategy

Implement a three-tier hierarchy that maximizes GCN coverage while falling back gracefully:

**Tier 1: Homology-based contact map transfer (target: 60-70% of queries)**
- Use MMseqs2 to search query proteins against pre-built FoldComp databases in priority order:
  1. PDB experimental structures (highest confidence)
  2. AlphaFold Protein Structure Database (AFDB) — 214M predicted structures
  3. ESMFold Metagenomic Atlas (ESM Atlas) — 617M predicted structures
- Accept hits at ≥30% sequence identity (not 50% as in current Metagenomic-DeepFRI) with alignment coverage ≥70%, since contact map topology is more conserved than sequence
- Transfer contact maps by threading query sequence onto hit structure using PyOpal alignment, extracting Cα distances, and binarizing at 10Å threshold
- Store transferred contact maps as sparse matrices (scipy CSR format in `.npz`) — typical size 5-50KB per protein vs. 1-5MB for full PDB

**Tier 2: ESM-2 predicted contact maps (target: 20-30% of queries)**
- For proteins without structural homologs, use ESM-2 (esm2_t33_650M_UR50D) attention-derived contact maps
- ESM-2 attention maps correlate with true contacts (precision >50% for top-L contacts at sequence separation ≥24)
- Extract contact predictions from attention heads (layers 30-33, heads with highest contact precision)
- Binarize predicted contacts at optimized threshold to create adjacency matrices compatible with DeepFRI's GCN input format `(1, L, L)`
- This avoids full structure prediction while providing structural signal to the GCN
- Batch ESM-2 inference: 200K proteins × ~300 residues average ≈ 4 GPU-hours on A100

**Tier 3: Sequence-only CNN fallback (target: <5% of queries)**
- For very short sequences (<30 residues), sequences with no detectable homology, and sequences that fail ESM-2 processing
- Use DeepFRI's built-in CNN pathway via `params['cnn']` model configuration
- Flag these predictions with lower confidence in output

### 1.3 Implementation Details

```python
class StructureResolver:
    """Resolves protein structure for DeepFRI input via tiered strategy."""

    def __init__(self, db_paths: list[str], esm_model_path: str,
                 identity_threshold: float = 0.3, coverage_threshold: float = 0.7):
        self.mmseqs_dbs = db_paths  # Ordered: PDB, AFDB, ESM Atlas
        self.identity_threshold = identity_threshold
        self.coverage_threshold = coverage_threshold
        self.esm_model = None  # Lazy-loaded

    def resolve(self, sequences: dict[str, str]) -> dict[str, StructureResult]:
        """Returns contact maps or flags for CNN fallback."""
        # Phase 1: MMseqs2 search all sequences against all DBs
        hits = self._mmseqs_search(sequences)
        resolved = {}
        unresolved = {}

        for seq_id, seq in sequences.items():
            if seq_id in hits and hits[seq_id].identity >= self.identity_threshold:
                resolved[seq_id] = StructureResult(
                    cmap=self._transfer_cmap(seq, hits[seq_id]),
                    method='homology', source_db=hits[seq_id].db,
                    identity=hits[seq_id].identity
                )
            else:
                unresolved[seq_id] = seq

        # Phase 2: ESM-2 contact prediction for unresolved
        if unresolved:
            esm_cmaps = self._esm_predict_contacts(unresolved)
            for seq_id, cmap in esm_cmaps.items():
                resolved[seq_id] = StructureResult(
                    cmap=cmap, method='esm2_attention',
                    source_db=None, identity=None
                )

        return resolved
```

### 1.4 Database Management

- **FoldComp databases**: Pre-compressed structural databases (~100GB for AFDB, ~1TB for ESM Atlas)
- **Local cache**: LRU cache of frequently accessed contact maps in `/tmp/deepfri_cache/`
- **Index files**: MMseqs2 index creation is a one-time cost (~2 hours for AFDB)
- **Minimal mode**: Ship a pre-built compact database of UHGP-relevant structures (~5GB) for laptop users

---

## 2. Storage Strategy

### 2.1 Contact Map Compression

Contact maps are binary symmetric matrices. For a protein of length L:
- Dense storage: L² bytes (300aa protein = 90KB)
- Sparse CSR format: ~2 × nnz × 4 bytes (typically 5-15% density → 2-10KB)

**Implementation:**
```python
def save_cmap_sparse(cmap: np.ndarray, path: str):
    """Save contact map as sparse matrix, ~10x compression."""
    sparse = scipy.sparse.csr_matrix(cmap.astype(np.bool_))
    scipy.sparse.save_npz(path, sparse)

def load_cmap_sparse(path: str) -> np.ndarray:
    """Load and densify contact map for GCN input."""
    return scipy.sparse.load_npz(path).toarray().astype(np.float32)
```

### 2.2 Storage Budget for 200K UHGP Proteins

| Component | Size | Notes |
|-----------|------|-------|
| Input FASTA | ~200MB | 200K proteins × ~300aa average |
| Sparse contact maps | ~2GB | 200K × 10KB average |
| MMseqs2 index (compact) | ~5GB | Pre-built for UHGP-relevant structures |
| ONNX models (all ontologies) | ~200MB | 4 models × ~50MB |
| Output predictions | ~500MB | TSV + optional JSON saliency |
| **Total (minimal mode)** | **~8GB** | Fits on laptop SSD |
| AFDB FoldComp database | ~100GB | Optional, for full coverage |
| ESM Atlas FoldComp database | ~1TB | Optional, for maximum coverage |

### 2.3 Streaming Architecture

For 200K+ proteins, avoid loading all contact maps into memory:
- Process in chunks of 1,000 proteins
- Stream results to disk as TSV (append mode)
- Memory footprint: ~2GB for model + batch of contact maps

---

## 3. Inference Optimization

### 3.1 Current Bottlenecks (from codebase analysis)

The `Predictor` class processes proteins **one at a time**:
```python
# Current: sequential, batch_size=1
for chain in self.test_prot_list:
    S = seq2onehot(sequence).reshape(1, -1, 20)
    y = self.model(S, training=False).numpy()  # Single protein
```

Additional bottlenecks:
- TensorFlow eager mode overhead per call
- No parallelization across ontologies (MF, BP, CC processed serially)
- GradCAM requires separate backward pass per protein per GO term
- `Y_hat` pre-allocated as dense `(N_proteins × N_goterms)` matrix — 200K × 5000 = 4GB

### 3.2 ONNX Runtime Conversion

Convert TensorFlow models to ONNX format (as Metagenomic-DeepFRI already does):

```python
import tf2onnx

def convert_model(keras_model_path: str, output_path: str, max_seq_len: int = 1200):
    model = tf.keras.models.load_model(keras_model_path)
    spec = [
        tf.TensorSpec((None, None, None), tf.float32, name="contact_map"),
        tf.TensorSpec((None, None, 26), tf.float32, name="sequence"),
    ]
    tf2onnx.convert.from_keras(model, input_signature=spec, output_path=output_path)
```

Expected speedup: **2-4x on CPU, 1.5-2x on GPU** compared to TensorFlow eager mode.

### 3.3 True Batch Inference

Implement dynamic batching with padding to enable vectorized GPU inference:

```python
class BatchPredictor:
    def __init__(self, model_path: str, batch_size: int = 32, device: str = 'auto'):
        providers = ['CUDAExecutionProvider', 'CPUExecutionProvider'] if device != 'cpu' else ['CPUExecutionProvider']
        self.session = ort.InferenceSession(model_path, providers=providers)
        self.batch_size = batch_size

    def predict_batch(self, sequences: list[str], cmaps: list[np.ndarray]) -> np.ndarray:
        """Predict function for a batch of proteins with padding."""
        max_len = max(len(s) for s in sequences)
        max_len = min(max_len, 1200)  # DeepFRI padding limit

        # Pad sequences and contact maps to uniform length
        batch_seq = np.zeros((len(sequences), max_len, 26), dtype=np.float32)
        batch_cmap = np.zeros((len(sequences), max_len, max_len), dtype=np.float32)

        for i, (seq, cmap) in enumerate(zip(sequences, cmaps)):
            L = min(len(seq), max_len)
            batch_seq[i, :L, :] = seq2onehot(seq[:L])
            batch_cmap[i, :L, :L] = cmap[:L, :L]

        results = self.session.run(None, {
            'contact_map': batch_cmap,
            'sequence': batch_seq,
        })
        return results[0]
```

**Batching strategy by sequence length:**
- Sort proteins by length into bins (0-200, 200-400, 400-800, 800-1200)
- Batch within bins to minimize padding waste
- Typical batch sizes: 64 (GPU, short proteins) to 8 (GPU, long proteins) to 4 (CPU)

### 3.4 Parallel Ontology Processing

Process MF, BP, CC predictions concurrently:

```python
from concurrent.futures import ThreadPoolExecutor

def predict_all_ontologies(proteins, cmaps, models):
    """Run all ontology predictions in parallel."""
    with ThreadPoolExecutor(max_workers=3) as executor:
        futures = {
            ont: executor.submit(models[ont].predict_batch, proteins, cmaps)
            for ont in ['mf', 'bp', 'cc']
        }
        return {ont: f.result() for ont, f in futures.items()}
```

### 3.5 Performance Targets

| Configuration | Hardware | Throughput | Time for 200K |
|---------------|----------|------------|---------------|
| Minimal (CPU) | Laptop, 8GB RAM, 4 cores | ~10 proteins/sec | ~5.5 hours |
| Standard (CPU) | Workstation, 32GB RAM, 16 cores | ~40 proteins/sec | ~1.4 hours |
| GPU | Single A100/RTX 3090, 24GB VRAM | ~200 proteins/sec | ~17 minutes |
| Multi-GPU | 4× A100, HPC node | ~800 proteins/sec | ~4 minutes |

### 3.6 Memory Management

- **CPU mode**: Process 1,000-protein chunks, stream results, peak ~4GB RAM
- **GPU mode**: Batch size auto-tuned based on available VRAM (query `torch.cuda.mem_get_info()`)
- **Contact map caching**: LRU cache with configurable size (default 10,000 maps ≈ 100MB)
- **Output streaming**: Write predictions to TSV incrementally, never hold full result matrix in memory

---

## 4. CLI and Packaging Design

### 4.1 Design Philosophy

Model after EggNOG-mapper's UX: install, download databases, run with one command.

### 4.2 Package Structure

```
deepfri-meta/
├── pyproject.toml          # PEP 621 metadata, build config
├── src/
│   └── deepfri_meta/
│       ├── __init__.py
│       ├── cli.py           # Click-based CLI entry points
│       ├── predict.py       # BatchPredictor, ontology dispatch
│       ├── structure.py     # StructureResolver (tiered strategy)
│       ├── models.py        # ONNX model loading, config
│       ├── io.py            # FASTA/TSV/GFF3 parsers and writers
│       ├── interpret.py     # GradCAM, residue attribution
│       ├── cache.py         # LRU contact map cache
│       ├── utils.py         # seq2onehot, padding, etc.
│       └── plugins/         # Future extension point (PPI, etc.)
├── models/                  # Downloaded model weights (git-ignored)
├── tests/
│   ├── test_predict.py
│   ├── test_structure.py
│   ├── test_cli.py
│   └── fixtures/            # Small test proteins, contact maps
└── nextflow/
    └── deepfri_annotate.nf  # Nextflow module for pipeline integration
```

### 4.3 Installation

```bash
# Basic install (CPU-only, ~500MB)
pip install deepfri-meta

# With GPU support
pip install deepfri-meta[gpu]

# Download models and compact database (~5GB)
deepfri setup --preset minimal    # Laptop: models + compact DB
deepfri setup --preset standard   # Workstation: models + AFDB
deepfri setup --preset full       # HPC: models + AFDB + ESM Atlas
```

**Dependencies (minimal):**
- `onnxruntime` (CPU) or `onnxruntime-gpu` (GPU extra)
- `mmseqs2` (bundled binary or conda)
- `biopython` for FASTA parsing
- `numpy`, `scipy` for contact map handling
- `click` for CLI
- `tqdm` for progress bars
- `pyopal` for alignment refinement

**Python version**: 3.10-3.12 (drop 3.7 requirement from original DeepFRI)

### 4.4 CLI Interface

```bash
# Annotate proteins from FASTA (simplest use case)
deepfri predict -i proteins.fasta -o results/ --ontology mf,bp,cc

# With pre-computed structures
deepfri predict -i proteins.fasta -o results/ --structures structures_dir/

# Annotate with specific databases
deepfri predict -i proteins.fasta -o results/ \
  --db pdb --db afdb \
  --threads 8 --batch-size 32

# Generate interpretability reports
deepfri predict -i proteins.fasta -o results/ \
  --saliency --top-k 5 \
  --output-format tsv,gff3

# Sequence-only mode (no structure search, fastest)
deepfri predict -i proteins.fasta -o results/ --mode sequence-only

# Check setup and database status
deepfri status
```

**Key CLI arguments:**

| Argument | Default | Description |
|----------|---------|-------------|
| `-i/--input` | required | Input FASTA file |
| `-o/--output` | `./deepfri_results/` | Output directory |
| `--ontology` | `mf,bp,cc` | Which GO ontologies to predict |
| `--db` | `auto` | Structure databases to search (pdb, afdb, esm) |
| `--threads` | `auto` (all cores) | CPU threads for MMseqs2 and batching |
| `--batch-size` | `auto` | Inference batch size (auto-tuned to hardware) |
| `--device` | `auto` | `cpu`, `cuda`, or `auto` |
| `--saliency` | `false` | Generate GradCAM residue attributions |
| `--top-k` | `10` | Number of top GO terms per protein to report |
| `--threshold` | `0.5` | Minimum prediction score to report |
| `--output-format` | `tsv` | Output formats: `tsv`, `gff3`, `json` |
| `--mode` | `auto` | `auto`, `structure`, `sequence-only` |
| `--skip-matrix` | `false` | Skip large per-GO-term score matrices |
| `--resume` | `false` | Resume interrupted run from checkpoint |

### 4.5 Output Formats

**Primary output: `results.tsv`**
```
protein_id	go_term	go_name	score	ontology	method	structure_source	identity
UHGP_001	GO:0005524	ATP binding	0.92	MF	GCN	AFDB	0.67
UHGP_001	GO:0016887	ATPase activity	0.85	MF	GCN	AFDB	0.67
UHGP_002	GO:0003677	DNA binding	0.78	MF	CNN	sequence-only	NA
```

**GFF3 output: `results.gff3`** (for genome browser integration)
```
UHGP_001	DeepFRI	protein_match	1	300	0.92	.	.	ID=UHGP_001_mf1;Ontology_term=GO:0005524;Name=ATP binding
```

**Saliency output: `saliency/UHGP_001_mf.json`**
```json
{
  "protein_id": "UHGP_001",
  "go_term": "GO:0005524",
  "residue_scores": [0.01, 0.02, 0.85, 0.91, ...],
  "top_residues": [{"position": 45, "residue": "K", "score": 0.91}, ...],
  "known_motifs": [{"name": "P-loop", "positions": [42, 43, 44, 45, 46, 47, 48]}]
}
```

---

## 5. Interpretability

### 5.1 Problem

Biologists will not trust a GO term prediction with just a score. They need to understand *why* the model predicts a function and *how* to verify it.

### 5.2 Multi-Level Interpretability Framework

**Level 1: Prediction Provenance (always included, zero cost)**

Every prediction is annotated with its evidence chain:
- Structure resolution method (homology transfer, ESM-2, or sequence-only)
- Source database and template protein (if homology-based)
- Sequence identity to template
- Model type used (GCN vs CNN)
- Confidence score with calibrated interpretation (high/medium/low brackets)

This alone tells biologists: "This ATP-binding prediction is based on a GCN analysis using a contact map transferred from PDB:3J7Y at 65% sequence identity" — a statement they can evaluate.

**Level 2: Residue Attribution via GradCAM (optional, moderate cost)**

DeepFRI already implements gradient-weighted Class Activation Mapping adapted for GCNs. The existing `compute_GradCAM()` method in the Predictor class computes per-residue importance scores.

Optimization for scale:
- Only compute GradCAM for top-k predictions per protein (default k=5) rather than all GO terms
- Batch GradCAM computation where possible
- Cache intermediate activations from the forward pass to avoid redundant computation

```python
class BatchGradCAM:
    def compute(self, model, batch_input, top_k_terms):
        """Compute GradCAM for top-k predictions per protein in batch."""
        # Forward pass (already done during prediction)
        activations = model.get_layer('graph_conv_2').output

        # For each protein, only compute gradients for top-k GO terms
        saliency_maps = {}
        for protein_idx in range(len(batch_input)):
            top_terms = np.argsort(predictions[protein_idx])[-top_k:]
            for term_idx in top_terms:
                grads = tape.gradient(predictions[protein_idx, term_idx], activations)
                weights = tf.reduce_mean(grads, axis=1)
                cam = tf.nn.relu(tf.reduce_sum(weights * activations, axis=-1))
                saliency_maps[(protein_idx, term_idx)] = cam.numpy()
        return saliency_maps
```

**Level 3: Functional Motif Mapping (optional, adds biological context)**

Map GradCAM-highlighted residues to known functional annotations:
- Cross-reference high-saliency residues (score > 0.5) against InterPro domain annotations
- Identify overlap with Pfam domains, PROSITE motifs, and UniProt active/binding site annotations
- Report: "Residues 42-48 (highest GradCAM activation) overlap with P-loop NTPase motif (IPR027417)"

Implementation:
```python
def annotate_saliency(protein_seq: str, saliency_scores: np.ndarray,
                       interpro_hits: list[InterProHit]) -> list[AnnotatedRegion]:
    """Cross-reference GradCAM peaks with known functional domains."""
    hot_residues = np.where(saliency_scores > 0.5)[0]
    annotated = []
    for hit in interpro_hits:
        overlap = set(range(hit.start, hit.end)) & set(hot_residues)
        if len(overlap) > 3:  # Significant overlap
            annotated.append(AnnotatedRegion(
                positions=sorted(overlap),
                domain=hit.name,
                interpro_id=hit.accession,
                saliency_mean=saliency_scores[list(overlap)].mean()
            ))
    return annotated
```

**Level 4: Comparative Evidence (optional, highest interpretive value)**

For homology-based predictions, report known functions of the template protein:
- "Template PDB:3J7Y (Chain A) is annotated as ABC transporter ATP-binding domain in UniProt"
- "Query shares 65% identity with template; key catalytic residues K45, D170, E171 are conserved"

### 5.3 Interpretability Output Example

```
═══════════════════════════════════════════════════════════════
Protein: UHGP_098234 (287 aa)
Prediction: GO:0005524 - ATP binding [MF] — Score: 0.92 (HIGH)
───────────────────────────────────────────────────────────────
Evidence:
  Structure: Contact map from AFDB:A0A2N8RQJ3 (identity: 0.67)
  Model: GCN (structure-aware)

Key Residues (GradCAM):
  K45 (0.91) │ G43 (0.87) │ G44 (0.85) │ T46 (0.82) │ S47 (0.78)
  └── Overlap: P-loop NTPase motif (IPR027417), positions 42-48

Template Evidence:
  A0A2N8RQJ3 annotated: ATP-binding cassette transporter
  Catalytic residues K45, D170 conserved in query (alignment score: 0.94)

Verification Suggestions:
  • Check for Walker A motif (GxxGxGK[TS]) at positions 42-48
  • Compare with EggNOG annotation for COG1131
═══════════════════════════════════════════════════════════════
```

### 5.4 Confidence Calibration

Raw DeepFRI scores are not well-calibrated probabilities. Apply Platt scaling on a held-out validation set:

```python
from sklearn.calibration import CalibratedClassifierCV

def calibrate_scores(raw_scores, true_labels):
    """Calibrate DeepFRI scores to true probabilities."""
    calibrator = CalibratedClassifierCV(method='sigmoid')
    calibrator.fit(raw_scores.reshape(-1, 1), true_labels)
    return calibrator
```

Report calibrated confidence brackets: HIGH (>0.8), MEDIUM (0.5-0.8), LOW (0.3-0.5).

---

## 6. Integration with Existing Bioinformatics Workflows

### 6.1 Standard Output Compatibility

- **TSV output**: Compatible with `pandas`, R `read.table()`, standard Unix tools
- **GFF3 output**: Loadable in genome browsers (IGV, JBrowse), parseable by BioPython, BEDtools
- **JSON output**: For programmatic consumption, compatible with jq and Python `json`

### 6.2 Workflow Manager Integration

**Nextflow Module:**
```groovy
process deepfri_annotate {
    container 'quay.io/biocontainers/deepfri-meta:1.0'
    cpus params.threads
    memory '8 GB'

    input:
    path fasta

    output:
    path "results/*.tsv", emit: predictions
    path "results/*.gff3", emit: gff3, optional: true

    script:
    """
    deepfri predict -i ${fasta} -o results/ \
        --ontology mf,bp,cc \
        --threads ${task.cpus} \
        --output-format tsv,gff3
    """
}
```

**Snakemake Rule:**
```python
rule deepfri_annotate:
    input: "proteins/{sample}.fasta"
    output: "annotations/{sample}_deepfri.tsv"
    threads: workflow.cores
    conda: "envs/deepfri.yaml"
    shell:
        "deepfri predict -i {input} -o annotations/ "
        "--ontology mf,bp,cc --threads {threads}"
```

### 6.3 Pipeline Composition Patterns

DeepFRI-meta slots into standard metagenomics annotation pipelines:

```
Raw reads → Assembly → Gene prediction → Protein sequences
                                              │
                    ┌─────────────────────────┼──────────────────────────┐
                    ▼                         ▼                          ▼
              EggNOG-mapper             DeepFRI-meta                 InterProScan
              (orthology)          (structure-aware GO)           (domain/motif)
                    │                         │                          │
                    └─────────────────────────┼──────────────────────────┘
                                              ▼
                                    Merged annotation table
                                    (consensus GO terms)
```

**Merge script:**
```bash
# Combine DeepFRI predictions with EggNOG annotations
deepfri merge \
    --deepfri results/deepfri.tsv \
    --eggnog results/eggnog.annotations \
    --interpro results/interpro.tsv \
    -o results/merged_annotations.tsv
```

### 6.4 Container Support

```dockerfile
FROM python:3.11-slim
RUN pip install deepfri-meta && \
    deepfri setup --preset minimal
ENTRYPOINT ["deepfri"]
```

Publish to:
- Docker Hub / Quay.io (for Nextflow/Snakemake)
- BioContainers (standard bioinformatics container registry)
- Conda-forge / Bioconda (for conda users)

### 6.5 stdin/stdout Streaming

Support Unix pipe patterns for integration with custom scripts:
```bash
cat proteins.fasta | deepfri predict --stdin --output-format tsv > results.tsv
```

---

## 7. Modularity and Future Extensions

### 7.1 Plugin Architecture

Design the `StructureResolver` and `BatchPredictor` as protocol-based interfaces that can be extended:

```python
from typing import Protocol

class FeatureProvider(Protocol):
    """Interface for providing features to the prediction model."""
    def get_features(self, protein_id: str, sequence: str) -> dict[str, np.ndarray]:
        """Return feature dict: contact_map, sequence_encoding, and optional extras."""
        ...

class ContactMapProvider(FeatureProvider):
    """Default: contact maps from structure resolution."""
    ...

class PPIFeatureProvider(FeatureProvider):
    """Future: protein-protein interaction features."""
    def get_features(self, protein_id, sequence):
        ppi_partners = self.ppi_db.query(protein_id)
        ppi_graph = self.build_interaction_graph(protein_id, ppi_partners)
        return {
            'contact_map': self.base_provider.get_features(protein_id, sequence)['contact_map'],
            'ppi_adjacency': ppi_graph,
            'ppi_node_features': self.encode_partners(ppi_partners),
        }
```

### 7.2 Model Registry

Support multiple model versions and architectures:

```python
MODEL_REGISTRY = {
    'deepfri-v1.0': {'source': 'flatironinstitute', 'format': 'tensorflow'},
    'deepfri-v1.1': {'source': 'bioinf-mcb', 'format': 'onnx', 'note': 'AlphaFold-finetuned'},
    'deepfri-v2.0': {'source': 'future', 'format': 'onnx', 'note': 'ESM-2 features'},
}
```

### 7.3 Extension Points

The architecture is designed for these future additions without breaking changes:
- **PPI features**: Add `PPIFeatureProvider` plugin, extend GCN input to include interaction graph
- **New structure predictors**: Add new tiers to `StructureResolver` (e.g., OpenFold, RoseTTAFold)
- **Alternative language models**: Swap ESM-2 for newer protein LMs (e.g., ESM-3, ProtTrans)
- **Custom GO subsets**: Filter predictions to organism-specific or pathway-specific GO slim sets
- **Active learning**: Flag low-confidence predictions for experimental validation, feed back results

---

## 8. Testing and Validation

### 8.1 Unit Tests

| Component | Tests | Framework |
|-----------|-------|-----------|
| `seq2onehot` | Encoding correctness, edge cases (unknown AA, empty seq) | pytest |
| `save/load_cmap_sparse` | Round-trip fidelity, compression ratio | pytest |
| `StructureResolver` | Tier fallback logic, identity thresholds | pytest + mocks |
| `BatchPredictor` | Padding correctness, batch vs single equivalence | pytest |
| `CLI` | Argument parsing, error messages, help text | pytest + click.testing |
| `GradCAM` | Saliency map shape, non-negativity | pytest |

### 8.2 Integration Tests

- **End-to-end prediction**: Run 100 proteins from UHGP through full pipeline, verify output format
- **Tier fallback**: Inject proteins with no homologs, verify ESM-2 and CNN fallback
- **Resume capability**: Kill process mid-run, verify `--resume` recovers correctly
- **Multi-format output**: Verify TSV, GFF3, JSON outputs are parseable and consistent
- **Container test**: Run Docker container on same 100 proteins, verify identical results

### 8.3 Scientific Validation

**Benchmark against known annotations:**
- Use UHGP proteins with existing EggNOG/InterPro annotations as ground truth
- Compute precision, recall, F1 for each ontology (MF, BP, CC)
- Target: F1 ≥ 0.5 for MF (comparable to published DeepFRI benchmarks)

**Tier comparison:**
- For proteins where Tier 1 (homology) applies, also run Tier 2 (ESM-2) and Tier 3 (CNN)
- Quantify accuracy degradation across tiers to validate the tiered strategy
- Expected: GCN-homology > GCN-ESM2 > CNN-only

**Cross-validation with Metagenomic-DeepFRI:**
- Run identical protein set through both pipelines
- Verify prediction concordance > 95% for GCN-mode predictions
- Document and explain any divergences

### 8.4 Performance Benchmarks

Automated benchmark suite run on CI:
```python
@pytest.mark.benchmark
def test_throughput_cpu(benchmark_proteins_1000):
    """Verify CPU throughput meets target: >10 proteins/sec."""
    start = time.time()
    predictor.predict_batch(benchmark_proteins_1000)
    elapsed = time.time() - start
    assert 1000 / elapsed > 10

@pytest.mark.benchmark
@pytest.mark.gpu
def test_throughput_gpu(benchmark_proteins_1000):
    """Verify GPU throughput meets target: >200 proteins/sec."""
    start = time.time()
    predictor.predict_batch(benchmark_proteins_1000)
    elapsed = time.time() - start
    assert 1000 / elapsed > 200
```

### 8.5 Regression Testing

- Golden test set: 50 proteins with known GO annotations and expected DeepFRI scores
- Any code change must reproduce scores within ε=0.01 of reference
- Automated via GitHub Actions CI

---

## 9. Resource Requirements and Performance Targets

### 9.1 Minimal Configuration (Biologist's Laptop)

| Resource | Requirement |
|----------|-------------|
| CPU | 4+ cores (Intel i5/M1 or equivalent) |
| RAM | 8GB minimum, 16GB recommended |
| Disk | 10GB free (models + compact DB + results) |
| GPU | Not required |
| OS | Linux, macOS, Windows (WSL2) |
| Python | 3.10-3.12 |
| Network | Required for initial setup (model download) |

**Performance:** ~10 proteins/sec → 200K proteins in ~5.5 hours
**Peak memory:** ~4GB (model + batch of 100 contact maps)

### 9.2 Standard Configuration (Bioinformatician's Workstation)

| Resource | Requirement |
|----------|-------------|
| CPU | 16+ cores |
| RAM | 32GB+ |
| Disk | 120GB (models + AFDB) |
| GPU | Optional (RTX 3060+ with 8GB VRAM) |

**Performance (CPU):** ~40 proteins/sec → 200K in ~1.4 hours
**Performance (GPU):** ~200 proteins/sec → 200K in ~17 minutes
**Peak memory:** ~8GB CPU, ~4GB VRAM

### 9.3 Full Configuration (HPC Node)

| Resource | Requirement |
|----------|-------------|
| CPU | 32+ cores |
| RAM | 64GB+ |
| Disk | 1.2TB (models + AFDB + ESM Atlas) |
| GPU | 1-4× A100/H100 (40/80GB VRAM) |

**Performance:** ~800 proteins/sec → 200K in ~4 minutes
**Peak memory:** ~16GB CPU, ~8GB VRAM per GPU

### 9.4 Pipeline Stage Breakdown (200K proteins, standard GPU config)

| Stage | Time | Bottleneck |
|-------|------|-----------|
| FASTA parsing | ~10s | I/O |
| MMseqs2 search | ~5 min | CPU (parallelizable) |
| Contact map transfer | ~3 min | CPU + I/O |
| ESM-2 contact prediction (residual) | ~10 min | GPU |
| GCN/CNN inference (all ontologies) | ~17 min | GPU |
| GradCAM (top-5, optional) | ~30 min | GPU |
| Output writing | ~30s | I/O |
| **Total (without saliency)** | **~35 min** | |
| **Total (with saliency)** | **~65 min** | |

---

## 10. Implementation Roadmap

### Phase 1: Core Infrastructure (Weeks 1-3)

**Goal:** ONNX-based batch prediction working end-to-end on FASTA input

1. Convert DeepFRI v1.1 models (MF, BP, CC) from TensorFlow to ONNX
2. Implement `BatchPredictor` with length-binned dynamic batching
3. Implement streaming TSV output writer
4. Basic CLI: `deepfri predict -i input.fasta -o results/`
5. Unit tests for prediction correctness (golden test set)

**Dependency:** Pre-trained model weights from bioinf-mcb/DeepFRI

### Phase 2: Structure Resolution Pipeline (Weeks 3-5)

**Goal:** Tiered structure resolution with MMseqs2 + FoldComp

1. Implement `StructureResolver` with Tier 1 (homology search via MMseqs2)
2. Integrate FoldComp database loading and contact map extraction
3. Implement sparse contact map storage
4. Add Tier 3 (CNN fallback) for unresolved proteins
5. Integration test: 1,000 UHGP proteins through full pipeline

**Dependency:** Phase 1 complete, FoldComp databases downloaded

### Phase 3: ESM-2 Contact Prediction (Weeks 5-7)

**Goal:** Tier 2 structure resolution for proteins without homologs

1. Integrate ESM-2 model for attention-based contact prediction
2. Optimize ESM-2 batch inference (GPU memory management)
3. Validate GCN accuracy with ESM-2 contact maps vs. true structures
4. Benchmark: accuracy comparison across all three tiers

**Dependency:** Phase 2 complete

### Phase 4: Interpretability (Weeks 7-9)

**Goal:** GradCAM saliency maps with biological annotation

1. Port GradCAM computation to work with ONNX models (or retain TF for this step)
2. Implement batched GradCAM for top-k predictions
3. Build InterPro/Pfam cross-reference for saliency annotation
4. Implement interpretability report generation (text + JSON)
5. Confidence calibration on validation set

**Dependency:** Phase 1 complete (can parallel with Phase 2-3)

### Phase 5: Packaging and Integration (Weeks 9-11)

**Goal:** pip-installable package with workflow integration

1. `pyproject.toml` configuration, entry point registration
2. `deepfri setup` command for model/database download
3. `deepfri merge` command for combining with EggNOG/InterPro
4. GFF3 output format
5. Dockerfile and Bioconda recipe
6. Nextflow and Snakemake modules

**Dependency:** Phases 1-4 complete

### Phase 6: Validation and Release (Weeks 11-13)

**Goal:** Validated at UHGP scale, documented, released

1. Full 200K UHGP annotation run with benchmarking
2. Scientific validation against known annotations
3. Performance profiling and optimization
4. User documentation and tutorials
5. PyPI release, container publication

**Dependency:** Phase 5 complete

### Error Handling and Failure Modes

| Failure | Detection | Recovery |
|---------|-----------|----------|
| MMseqs2 crash | Non-zero exit code | Retry with reduced sensitivity; fall back to Tier 2 |
| OOM during batch inference | CUDA OOM exception | Halve batch size, retry |
| Corrupted contact map | NaN/Inf check | Skip protein, log warning, use CNN fallback |
| FASTA parse error | BioPython exception | Skip malformed entry, continue, report in summary |
| Disk full during output | IOError | Flush buffers, report progress, exit cleanly |
| Model file missing/corrupt | SHA256 checksum mismatch | Re-download via `deepfri setup --repair` |
| Network failure during setup | Connection timeout | Retry with exponential backoff, resume partial downloads |
| Interrupted run | SIGINT/SIGTERM handler | Save checkpoint, resume with `--resume` flag |

### Checkpoint and Resume

```python
class CheckpointManager:
    def __init__(self, output_dir: str):
        self.checkpoint_file = Path(output_dir) / '.deepfri_checkpoint.json'

    def save(self, processed_ids: set[str], stage: str):
        with open(self.checkpoint_file, 'w') as f:
            json.dump({'processed': list(processed_ids), 'stage': stage}, f)

    def load(self) -> tuple[set[str], str]:
        if self.checkpoint_file.exists():
            data = json.load(open(self.checkpoint_file))
            return set(data['processed']), data['stage']
        return set(), 'start'
```

Checkpoints saved every 1,000 proteins to enable resume after interruption without re-processing completed predictions.
