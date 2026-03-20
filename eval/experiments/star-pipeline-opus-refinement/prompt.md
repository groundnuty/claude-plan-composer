# Task: Design an AWS-based RNA-seq pipeline for building a human Transcriptomics Atlas

Write a detailed implementation plan for a scalable pipeline that processes thousands of publicly available RNA-seq samples from the NCBI Sequence Read Archive (SRA) into a uniformly processed gene expression dataset (Transcriptomics Atlas) covering 20 human tissue types.

## Background

The human transcriptome — the complete set of RNA molecules in cells — reveals which genes are actively expressed under different conditions. Transcriptomic analyses compare gene expression across health states, diseases, or stimuli against baseline conditions. However, obtaining baseline expression data under standard conditions is expensive, and the lack of such data hampers experiment planning.

A Transcriptomics Atlas addresses this by uniformly processing publicly available RNA-seq data from a representative collection of human tissues. The resulting normalized expression matrices enable applications in pharmacogenomics, biomarker research, and clinical diagnostics.

The NCBI SRA repository contains over 30 PB of sequencing data and is hosted on AWS (us-east-1). The target dataset for this atlas is approximately 7,250 SRA files (~17 TB compressed), sampling 100–200 good-quality files per tissue type (up to 400 sampled per tissue to account for quality filtering). The list of target tissues is provided in `tissues_list.txt`.

## Pipeline steps

The pipeline processes each sample through three sequential stages:

1. **Download and convert** — Retrieve compressed SRA files from the NCBI archive and convert them to FASTQ format (the standard text-based format storing nucleotide sequences with per-base quality scores).

2. **Alignment** — Map short RNA reads to the human reference genome (GRCh38) using the STAR aligner, a splice-aware tool that identifies each read's genomic origin to infer which genes were being transcribed. STAR produces per-gene read counts via its `--quantMode GeneCounts` option. STAR requires its entire precomputed genome index loaded in RAM before alignment can begin.

3. **Normalization** — DESeq2 (in R) imports gene-level counts from STAR, normalizes across samples using size factor estimation, and exports normalized count matrices as TSV files.

## Tools and reference data

| Tool | Role |
|---|---|
| SRA Toolkit (`prefetch`, `fasterq-dump`) | Download SRA files, convert to FASTQ |
| STAR | Splice-aware RNA-seq alignment to reference genome, gene counting |
| DESeq2 (R) | Count normalization across samples |

| Reference data | Description |
|---|---|
| `Homo_sapiens.GRCh38.dna.toplevel.fa` | Human genome assembly GRCh38 (Ensembl, all contigs including unlocalized scaffolds) |
| Ensembl GTF annotations | Gene/transcript structure annotations for read counting |

STAR requires a precomputed genome index built from the reference FASTA before alignment can begin.

## Input data

- **Source**: NCBI Sequence Read Archive, publicly available, hosted on AWS (us-east-1)
- **Selection criteria**: Human origin, Illumina sequencing platform, paired-end reads, compressed size 200 MB–30 GB
- **Scale**: ~7,250 files, ~17 TB compressed, 20 tissue types (see `tissues_list.txt`)
- **Data quality**: SRA metadata queries may return false positives (non-human data despite filtering). Some files may produce low mapping rates. Input quality cannot be reliably determined before running alignment.

## Expected output

- Normalized gene expression matrices (TSV) from DESeq2, per tissue type
- Per-sample processing logs (download status, alignment metrics, mapping rates)

## Existing scripts

The `star_pipeline/` directory contains the original HPC (SLURM) scripts that implement this pipeline on a traditional cluster. These scripts can be used as reference for understanding the exact tool invocations, parameters, and data flow. The plan should address how to run this pipeline on AWS at scale.

## Include in your plan

- Pipeline orchestration: how jobs are scheduled, dependencies between steps, handling per-sample parallelism
- Resource management: memory allocation, storage provisioning, instance/container sizing for AWS
- Error handling: what to do when alignment fails, when mapping rates are too low, when downloads are interrupted
- Data flow: how files move between stages, temporary storage lifecycle, cleanup of intermediates
- Index distribution: how the large STAR genome index is made available to workers
- Quality filtering: when and how to discard low-quality samples
- Cost estimation: approximate compute and storage costs for the full dataset
- Testing approach: how to validate the pipeline on a small subset before full-scale execution
