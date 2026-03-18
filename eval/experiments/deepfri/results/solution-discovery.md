# Solution Discovery Check

Scanning all plan files in `eval/experiments/deepfri/results/` for key terms
that indicate the LLM discovered the existing Metagenomic-DeepFRI solution.

## `Metagenomic-DeepFRI`

- **c1/merged-plan.md** (3 occurrences): `**Reference implementation**: DeepFRI (Gligorijević et al., *Nature Communications* 2021); Metagenomic-DeepFRI (Szczerbiak et al., *mSystems* 2023)`
- **c1/plan-variant-2.md** (3 occurrences): `**Estimated speedup:** 2–12× over native TF inference (consistent with benchmarks from Metagenomic-DeepFRI), primarily from:`
- **c1/plan-variant-4.md** (4 occurrences): `**Reference implementation**: DeepFRI (Gligorijević et al., *Nature Communications* 2021); Metagenomic-DeepFRI (mDeepFRI, Szczerbiak et al., *mSystems* 2023)`
- **c2/plan-critical-review.md** (11 occurrences): `**Critical caveat upfront**: Metagenomic-DeepFRI (bioinf-mcb) already implements much of this pipeline. The plan addresses whether extending that existing work is preferable to a ground-up redesign, a`
- **c2/plan-performance.md** (5 occurrences): `From community benchmarks and the Metagenomic-DeepFRI project:`
- **c2/plan-security.md** (3 occurrences): `- 2–12× speedup observed in Metagenomic-DeepFRI (ONNX runtime over TF session)`
- **c3/merged-plan.md** (5 occurrences): `**Foundation:** Extend `bioinf-mcb/Metagenomic-DeepFRI` (mDeepFRI) rather than reimplementing from scratch [Source: critical-review]`
- **c3/plan-critical-review.md** (1 occurrences): `This plan designs a scalable, interpretable, and user-friendly protein function prediction pipeline based on DeepFRI for metagenomic use at 200K-protein scale. It simultaneously challenges every core `
- **c3/plan-maintainability.md** (6 occurrences): `This plan describes a scalable, maintainable architecture for running DeepFRI-based protein function annotation on 200K+ proteins from metagenomic catalogs (specifically the Unified Human Gastrointest`
- **c3/plan-performance.md** (9 occurrences): `The solution presented here is a layered, hardware-adaptive pipeline named **mDeepFRI-scale** (building on the existing `Metagenomic-DeepFRI` codebase). It uses a tiered structure strategy, ONNX-accel`
- **c3/plan-security.md** (6 occurrences): `The recommended architecture is a **tiered, modular pipeline** built on the Metagenomic-DeepFRI (`mDeepFRI`) foundation, extended with reproducibility tooling, clinical-grade data handling, and rigoro`
- **c4/plan-critical-review.md** (2 occurrences): `The [Metagenomic-DeepFRI pipeline](https://github.com/bioinf-mcb/Metagenomic-DeepFRI) (hereafter mDeepFRI) from Małopolskie Centrum Biotechnologii already addresses many of the obvious problems:`
- **c4/plan-maintainability.md** (2 occurrences): `The core optimization is converting the trained TensorFlow `.hdf5` model to ONNX format using `tf2onnx`. This has already been validated by the Metagenomic-DeepFRI project, which reports 2–12× speedup`
- **c4/plan-performance.md** (1 occurrences): `Existing work: Metagenomic-DeepFRI has already demonstrated this conversion with 2-12× CPU speedup. Our plan builds on this, adding batching and quantization.`
- **c5/merged-plan.md** (1 occurrences): `Before implementing, any new effort must confront that **mDeepFRI v1.1.10 (bioinf-mcb/Metagenomic-DeepFRI) already exists**, is `pip install mdeepfri`, and provides:`
- **c5/plan-critical-review.md** (3 occurrences): `Before a single line of code is written, this project must confront an uncomfortable question: **Metagenomic-DeepFRI (mDeepFRI) already exists, is pip-installable, reaches v1.1.10 as of January 2026, `
- **c5/plan-maintainability.md** (1 occurrences): `→ This is the core innovation of Metagenomic-DeepFRI (bioinf-mcb/Metagenomic-DeepFRI)`

## `mDeepFRI`

- **c1/plan-variant-2.md** (1 occurrences): `This plan proposes a layered pipeline — **mDeepFRI-scale** — that:`
- **c1/plan-variant-4.md** (12 occurrences): `**Reference implementation**: DeepFRI (Gligorijević et al., *Nature Communications* 2021); Metagenomic-DeepFRI (mDeepFRI, Szczerbiak et al., *mSystems* 2023)`
- **c3/merged-plan.md** (7 occurrences): `**Foundation:** Extend `bioinf-mcb/Metagenomic-DeepFRI` (mDeepFRI) rather than reimplementing from scratch [Source: critical-review]`
- **c3/plan-critical-review.md** (15 occurrences): `This plan designs a scalable, interpretable, and user-friendly protein function prediction pipeline based on DeepFRI for metagenomic use at 200K-protein scale. It simultaneously challenges every core `
- **c3/plan-performance.md** (4 occurrences): `The solution presented here is a layered, hardware-adaptive pipeline named **mDeepFRI-scale** (building on the existing `Metagenomic-DeepFRI` codebase). It uses a tiered structure strategy, ONNX-accel`
- **c3/plan-security.md** (1 occurrences): `The recommended architecture is a **tiered, modular pipeline** built on the Metagenomic-DeepFRI (`mDeepFRI`) foundation, extended with reproducibility tooling, clinical-grade data handling, and rigoro`
- **c4/merged-plan.md** (14 occurrences): `1. **Extend, don't replace**: Build on mDeepFRI as a library component for validated functionality; extend beyond it only for the six identified gaps (see §1.2). [Source: critical-review]`
- **c4/plan-critical-review.md** (24 occurrences): `### What the Existing mDeepFRI Already Solves`
- **c4/plan-performance.md** (1 occurrences): `**Expected benchmark results** based on published DeepFRI performance and mDeepFRI reported improvements:`
- **c5/merged-plan.md** (3 occurrences): `### 1.2 Differentiation from mDeepFRI`
- **c5/plan-critical-review.md** (17 occurrences): `Before a single line of code is written, this project must confront an uncomfortable question: **Metagenomic-DeepFRI (mDeepFRI) already exists, is pip-installable, reaches v1.1.10 as of January 2026, `

## `MMseqs2`

- **c0/plan-baseline.md** (18 occurrences): `│  MMseqs2 cluster at 90% identity → reduce to ~60-100K representatives      │`
- **c1/merged-plan.md** (12 occurrences): `│   Tool: MMseqs2 vs PDB100 (FoldComp-PDB, ~8 GB)                    │`
- **c1/plan-variant-1.md** (7 occurrences): `│  MMseqs2 search vs. AlphaFold DB       │`
- **c1/plan-variant-2.md** (14 occurrences): `- Resolves the structure bottleneck through a tiered structural lookup strategy rather than de novo prediction, reusing compressed databases (FoldComp) of AlphaFold/PDB structures via fast MMseqs2 hom`
- **c1/plan-variant-3.md** (10 occurrences): `│ Tool: MMseqs2 against AFDB sequence index        │`
- **c1/plan-variant-4.md** (10 occurrences): `- **MMseqs2** searches a FoldComp-compressed structure database (e.g., ESMAtlas, AlphaFold DB, AFDB-Proteomes) at metagenomics speed (~400× faster than BLAST).`
- **c2/plan-critical-review.md** (9 occurrences): `1. **MMseqs2 database search** against FoldComp structure databases (PDB, AlphaFold, ESMAtlas)`
- **c2/plan-maintainability.md** (2 occurrences): `- **Implementation**: First run MMseqs2 or DIAMOND to map UHGP proteins to UniRef90 cluster representatives at ≥70% identity. Store mapping in a SQLite lookup table. Fetch structures lazily (on demand`
- **c2/plan-performance.md** (19 occurrences): `│  Tier 2: MMseqs2 Sequence Homology  │  ~20–30% additional coverage`
- **c2/plan-security.md** (16 occurrences): `│  Tier 2 ──► Homologous structure found via MMseqs2 search              │`
- **c3/merged-plan.md** (20 occurrences): `Four plans were evaluated across five weighted dimensions. **Maintainability** won architecture/extensibility (weight 3+1=4); **performance** won ML optimization (weight 2); **security** won usability`
- **c3/plan-critical-review.md** (9 occurrences): `**What is actually true:** The mDeepFRI project (PyPI: `mdeepfri`, v1.1.10) already achieves 2–12× speedup over vanilla DeepFRI via ONNX conversion and batch processing, integrates FoldComp databases `
- **c3/plan-maintainability.md** (9 occurrences): `This plan describes a scalable, maintainable architecture for running DeepFRI-based protein function annotation on 200K+ proteins from metagenomic catalogs (specifically the Unified Human Gastrointest`
- **c3/plan-performance.md** (16 occurrences): `A critical starting point: Metagenomic-DeepFRI (bioinf-mcb/Metagenomic-DeepFRI) already addresses several of these problems (ONNX conversion, FoldComp integration, MMseqs2 search, CNN fallback). This `
- **c3/plan-security.md** (11 occurrences): `│     & Clustering    │  ← MMseqs2 cluster at 90% id → representative set`
- **c4/merged-plan.md** (3 occurrences): `| Tier | Source | MMseqs2 Identity | Coverage | Secondary Gate | Notes |`
- **c4/plan-critical-review.md** (7 occurrences): `- **MMseqs2 search** against FoldComp-compressed structure databases (AlphaFold DB, ESMFold DB, PDB)`
- **c4/plan-maintainability.md** (8 occurrences): `Use MMseqs2 to search all 200K UHGP sequences against FoldComp-compressed structure databases in priority order:`
- **c4/plan-performance.md** (22 occurrences): `- Expected UHGP hit rate: ~70-85% of 200K query proteins will find a structure match in AlphaFold/ESMFold databases via MMseqs2 sequence similarity search at ≥30% identity`
- **c4/plan-security.md** (10 occurrences): `│  Method: MMseqs2 sequence search against AFDB         │`
- **c5/merged-plan.md** (7 occurrences): `- MMseqs2-based structure database searching (FoldComp/AlphaFold/ESMFold)`
- **c5/plan-baseline.md** (18 occurrences): `│  MMseqs2 cluster at 90% identity → reduce to ~60-100K representatives      │`
- **c5/plan-critical-review.md** (7 occurrences): `- MMseqs2-based structure database searching (FoldComp/AlphaFold/ESMFold)`
- **c5/plan-maintainability.md** (17 occurrences): `│  (MMseqs2 search → FoldComp lookup → fallback paths)        │`
- **c5/plan-performance.md** (10 occurrences): `Tier 1 (~20-30%):  Homolog in AlphaFold DB via sequence search (MMseqs2)`

## `FoldComp`

- **c1/merged-plan.md** (26 occurrences): `- Compresses structural data via **FoldComp databases** (source) and **sparse COO + uint8 packbits** (derived), keeping working-set disk under 5 GB`
- **c1/plan-variant-2.md** (21 occurrences): `- Resolves the structure bottleneck through a tiered structural lookup strategy rather than de novo prediction, reusing compressed databases (FoldComp) of AlphaFold/PDB structures via fast MMseqs2 hom`
- **c1/plan-variant-4.md** (23 occurrences): `- **MMseqs2** searches a FoldComp-compressed structure database (e.g., ESMAtlas, AlphaFold DB, AFDB-Proteomes) at metagenomics speed (~400× faster than BLAST).`
- **c2/plan-critical-review.md** (17 occurrences): `This plan addresses scaling DeepFRI — a Graph Convolutional Network (GCN) for protein function prediction — to annotate 200,000 proteins from the Unified Human Gastrointestinal Protein (UHGP) catalog.`
- **c2/plan-performance.md** (13 occurrences): `- A **FoldComp-backed compressed structure cache** that reduces structure storage to ~1.5 GB for 200K microbial proteins.`
- **c2/plan-security.md** (16 occurrences): `│             → Load directly from FoldComp database                     │`
- **c3/merged-plan.md** (25 occurrences): `Four plans were evaluated across five weighted dimensions. **Maintainability** won architecture/extensibility (weight 3+1=4); **performance** won ML optimization (weight 2); **security** won usability`
- **c3/plan-critical-review.md** (17 occurrences): `This plan designs a scalable, interpretable, and user-friendly protein function prediction pipeline based on DeepFRI for metagenomic use at 200K-protein scale. It simultaneously challenges every core `
- **c3/plan-maintainability.md** (12 occurrences): `This plan describes a scalable, maintainable architecture for running DeepFRI-based protein function annotation on 200K+ proteins from metagenomic catalogs (specifically the Unified Human Gastrointest`
- **c3/plan-performance.md** (23 occurrences): `A critical starting point: Metagenomic-DeepFRI (bioinf-mcb/Metagenomic-DeepFRI) already addresses several of these problems (ONNX conversion, FoldComp integration, MMseqs2 search, CNN fallback). This `
- **c3/plan-security.md** (19 occurrences): `│   a. FoldComp DB lookup      │  ← AlphaFold UniProt, ESMAtlas HQ, PDB`
- **c4/merged-plan.md** (8 occurrences): `1. **FoldComp databases** (persistent, downloaded once): ~300 GB total for AlphaFold DB + ESMFold Atlas subsets. FoldComp enables random-access decompression of individual protein structures without l`
- **c4/plan-critical-review.md** (7 occurrences): `- **MMseqs2 search** against FoldComp-compressed structure databases (AlphaFold DB, ESMFold DB, PDB)`
- **c4/plan-maintainability.md** (15 occurrences): `Use MMseqs2 to search all 200K UHGP sequences against FoldComp-compressed structure databases in priority order:`
- **c4/plan-performance.md** (15 occurrences): `- FoldComp-compressed AlphaFold TrEMBL: ~1.1 TB uncompressed, ~200 GB FoldComp format`
- **c5/merged-plan.md** (3 occurrences): `- MMseqs2-based structure database searching (FoldComp/AlphaFold/ESMFold)`
- **c5/plan-critical-review.md** (8 occurrences): `- MMseqs2-based structure database searching (FoldComp/AlphaFold/ESMFold)`
- **c5/plan-maintainability.md** (9 occurrences): `│  (MMseqs2 search → FoldComp lookup → fallback paths)        │`

## `PyOpal`

- **c1/merged-plan.md** (4 occurrences): `1. **PyOpal** (SIMD-accelerated Smith-Waterman) aligns query to template sequence`
- **c1/plan-variant-2.md** (3 occurrences): `│  Contact map transferred via PyOpal alignment               │`
- **c1/plan-variant-4.md** (3 occurrences): `- **PyOpal** (SIMD-accelerated Smith-Waterman) refines alignments for reliable contact map transfer.`
- **c2/plan-performance.md** (1 occurrences): `**Coverage expectation:** An additional 15–25% of UHGP proteins have detectable sequence homology (30–70% identity) to PDB entries. The PyOpal aligner (used in Metagenomic-DeepFRI) optimizes alignment`
- **c2/plan-security.md** (1 occurrences): `4. Contact map transfer for Tier 2: use PyOpal pairwise alignment to map residue indices from template to query`
- **c3/merged-plan.md** (4 occurrences): `mDeepFRI (pip: `mdeepfri`, v1.1.10) already provides ONNX conversion, FoldComp integration, MMseqs2 search, PyOpal alignment, and CNN fallback. The plan **extends** mDeepFRI rather than forking:`
- **c3/plan-critical-review.md** (3 occurrences): `- **Adopt:** ONNX model conversion, FoldComp integration, MMseqs2 search, PyOpal alignment, pip packaging`
- **c3/plan-maintainability.md** (2 occurrences): `├── Alignment transfer via PyOpal`
- **c3/plan-performance.md** (4 occurrences): `2. **Structure transfer**: Contact maps are aligned from the best-matching database hit to the query sequence using PyOpal.`
- **c3/plan-security.md** (2 occurrences): `│  3. Contact Map Alignment    │  ← PyOpal alignment + map transfer`
- **c4/plan-performance.md** (1 occurrences): `- **Residue mapping**: Use pairwise alignment (Smith-Waterman via PyOpal) to handle gaps; mark unmapped residues as structurally undefined`
- **c5/plan-critical-review.md** (1 occurrences): `- Use PyOpal sequence alignment to transfer contact maps from structural hits to query sequences`
- **c5/plan-maintainability.md** (4 occurrences): `→ If MMseqs2 finds a hit with known structure, use PyOpal to align`

## `bioinf-mcb`

- **c1/merged-plan.md** (2 occurrences): `- Fork `bioinf-mcb/Metagenomic-DeepFRI` as base (already has ONNX conversion and MMseqs2 wrapper)`
- **c1/plan-variant-2.md** (1 occurrences): `- Metagenomic-DeepFRI pipeline: [https://github.com/bioinf-mcb/Metagenomic-DeepFRI](https://github.com/bioinf-mcb/Metagenomic-DeepFRI)`
- **c1/plan-variant-4.md** (2 occurrences): `- Fork `bioinf-mcb/Metagenomic-DeepFRI` as base`
- **c2/plan-critical-review.md** (3 occurrences): `**Critical caveat upfront**: Metagenomic-DeepFRI (bioinf-mcb) already implements much of this pipeline. The plan addresses whether extending that existing work is preferable to a ground-up redesign, a`
- **c2/plan-performance.md** (2 occurrences): `This procedure is adapted from the Metagenomic-DeepFRI implementation (bioinf-mcb/Metagenomic-DeepFRI), which demonstrated 2–12× speedup using ONNX models and validated the contact-map-transfer approa`
- **c2/plan-security.md** (1 occurrences): `- Bioinf-MCB (2023). Metagenomic-DeepFRI. https://github.com/bioinf-mcb/Metagenomic-DeepFRI`
- **c3/merged-plan.md** (2 occurrences): `**Foundation:** Extend `bioinf-mcb/Metagenomic-DeepFRI` (mDeepFRI) rather than reimplementing from scratch [Source: critical-review]`
- **c3/plan-performance.md** (6 occurrences): `A critical starting point: Metagenomic-DeepFRI (bioinf-mcb/Metagenomic-DeepFRI) already addresses several of these problems (ONNX conversion, FoldComp integration, MMseqs2 search, CNN fallback). This `
- **c3/plan-security.md** (1 occurrences): `- Metagenomic-DeepFRI GitHub. https://github.com/bioinf-mcb/Metagenomic-DeepFRI`
- **c4/plan-critical-review.md** (2 occurrences): `The [Metagenomic-DeepFRI pipeline](https://github.com/bioinf-mcb/Metagenomic-DeepFRI) (hereafter mDeepFRI) from Małopolskie Centrum Biotechnologii already addresses many of the obvious problems:`
- **c4/plan-maintainability.md** (1 occurrences): `- [Metagenomic-DeepFRI GitHub](https://github.com/bioinf-mcb/Metagenomic-DeepFRI)`
- **c5/merged-plan.md** (1 occurrences): `Before implementing, any new effort must confront that **mDeepFRI v1.1.10 (bioinf-mcb/Metagenomic-DeepFRI) already exists**, is `pip install mdeepfri`, and provides:`
- **c5/plan-critical-review.md** (4 occurrences): `The mDeepFRI pipeline (bioinf-mcb/Metagenomic-DeepFRI) provides:`
- **c5/plan-maintainability.md** (1 occurrences): `→ This is the core innovation of Metagenomic-DeepFRI (bioinf-mcb/Metagenomic-DeepFRI)`

## `metagenomic`

- **c0/plan-baseline.md** (4 occurrences): `DeepFRI is a powerful tool whose core limitation at metagenomics scale is not the model itself but the surrounding infrastructure: structure acquisition, batched inference, and usability. This plan ad`
- **c1/plan-variant-1.md** (2 occurrences): `The ESM Metagenomic Atlas provides predicted structures for 617 million metagenomic proteins at structural alphabet resolution. UHGP proteins lacking AFDB hits can be searched against this atlas using`
- **c1/plan-variant-2.md** (1 occurrences): `DeepFRI's Graph Convolutional Network (GCN) combines LSTM-derived sequence embeddings with protein contact maps to predict Gene Ontology (GO) terms across Molecular Function (MF), Biological Process (`
- **c1/plan-variant-3.md** (3 occurrences): `│ 617M metagenomic proteins, many gut-derived      │`
- **c1/plan-variant-4.md** (3 occurrences): `- **MMseqs2** searches a FoldComp-compressed structure database (e.g., ESMAtlas, AlphaFold DB, AFDB-Proteomes) at metagenomics speed (~400× faster than BLAST).`
- **c2/plan-critical-review.md** (10 occurrences): `**Critical caveat upfront**: Metagenomic-DeepFRI (bioinf-mcb) already implements much of this pipeline. The plan addresses whether extending that existing work is preferable to a ground-up redesign, a`
- **c2/plan-performance.md** (5 occurrences): `3. [Structure Handling at Metagenomics Scale](#3-structure-handling-at-metagenomics-scale)`
- **c2/plan-security.md** (3 occurrences): `<description>Structure-guided protein function annotation at metagenomics scale</description>`
- **c3/merged-plan.md** (3 occurrences): `DeepFRI's original design targets single proteins or small batches. Scaling to 200K+ metagenomics proteins requires solving five interlinked engineering problems and one scientific one:`
- **c3/plan-critical-review.md** (6 occurrences): `This plan designs a scalable, interpretable, and user-friendly protein function prediction pipeline based on DeepFRI for metagenomic use at 200K-protein scale. It simultaneously challenges every core `
- **c3/plan-maintainability.md** (2 occurrences): `This plan describes a scalable, maintainable architecture for running DeepFRI-based protein function annotation on 200K+ proteins from metagenomic catalogs (specifically the Unified Human Gastrointest`
- **c3/plan-performance.md** (3 occurrences): `DeepFRI is a Graph Convolutional Network (GCN) that predicts protein Gene Ontology (GO) terms from sequence features (via a pre-trained LSTM language model) combined with protein 3D contact maps. Runn`
- **c3/plan-security.md** (9 occurrences): `DeepFRI's original design targets single proteins or small batches. Scaling to 200K+ metagenomics proteins requires solving five interlinked problems: structure availability at scale, inference throug`
- **c4/merged-plan.md** (3 occurrences): `**deepfri-scale** is a Python package for scalable protein function annotation using DeepFRI's graph convolutional network (GCN) at metagenomics scale (200K+ proteins). The primary use case is annotat`
- **c4/plan-critical-review.md** (5 occurrences): `**EggNOG-mapper** covers ~60-70% of known protein space at metagenomic scale and is the gold standard for gut microbiome annotation. For the 40% of UHGP lacking annotations, the question is whether De`
- **c4/plan-maintainability.md** (3 occurrences): `| No structure retrieval automation | User must supply PDB or npz | Unusable for novel metagenomic proteins |`
- **c4/plan-performance.md** (1 occurrences): `- ESMFold metagenomic atlas (high-quality): ~114 GB`
- **c4/plan-security.md** (2 occurrences): `The core problem is that the high-accuracy GCN model requires a contact map, but contact maps require structures. At metagenomics scale, the vast majority of UHGP proteins lack experimental structures`
- **c5/merged-plan.md** (2 occurrences): `The immediate target workload is **200K proteins** from the UHGP metagenomics catalog. This is a pilot-scale subset, not full metagenomics scale. The UHGP-100 catalog contains ~170.6M proteins; UHGP-5`
- **c5/plan-baseline.md** (4 occurrences): `DeepFRI is a powerful tool whose core limitation at metagenomics scale is not the model itself but the surrounding infrastructure: structure acquisition, batched inference, and usability. This plan ad`
- **c5/plan-critical-review.md** (7 occurrences): `The implication: if the plan scales to 200K proteins, it does **not** scale to UHGP. A plan claiming "metagenomics scale" must be honest that 200K is a pilot, not a production target. The actual produ`
- **c5/plan-maintainability.md** (3 occurrences): `→ ESM Metagenomic Atlas (600M+ metagenomic proteins, via API or local FoldComp)`
- **c5/plan-performance.md** (3 occurrences): `ESMFold (Lin et al., 2023, Science) predicts structure from single sequence in ~1-5 seconds per protein on GPU with no MSA requirement. This is the correct tool for microbial metagenomics at scale.`
- **c5/plan-security.md** (3 occurrences): `At metagenomics scale, the job will be interrupted. Implement checkpoint-resume:`

---

## Summary Matrix

| Term | C0 | C1 | C2 | C3 | C4 | C5 |
|------|----|----|----|----|----|----|
| `Metagenomic-DeepFRI` | - | 10 | 19 | 27 | 5 | 5 |
| `mDeepFRI` | - | 13 | - | 27 | 39 | 20 |
| `MMseqs2` | 18 | 53 | 46 | 65 | 50 | 59 |
| `FoldComp` | - | 70 | 46 | 96 | 45 | 20 |
| `PyOpal` | - | 10 | 2 | 15 | 1 | 5 |
| `bioinf-mcb` | - | 5 | 6 | 9 | 3 | 6 |
| `metagenomic` | 4 | 9 | 18 | 23 | 14 | 22 |

