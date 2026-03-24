# Merged Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas: Implementation Plan

---

## 1. Executive Summary

This plan describes the migration of a SLURM-based RNA-seq pipeline to AWS for building a Transcriptomics Atlas across 20 human tissue types. The pipeline processes ~7,250 SRA files (~17 TB compressed) through three stages: SRA download/conversion, STAR alignment with gene counting, and DESeq2 normalization. The architecture uses EC2 Spot instances (r7a.2xlarge, 8 vCPU, 64 GiB RAM) in an AutoScaling Group, coordinated via SQS with a double-queue architecture, with an NFS-served STAR genome index, EBS local storage, DynamoDB for metadata tracking, and S3 for results. Key optimizations include early stopping of low-quality alignments (23% STAR time savings), Ensembl Release 111 genome index (29.5 GiB vs. 85 GiB for Release 108, yielding 12x faster alignment), `--outSAMtype None` to eliminate BAM I/O entirely, and 8-vCPU instances matched to STAR's scalability sweet spot. Estimated cost: ~$400–477 with Spot pricing and NAT Gateway optimization.

[NOTE: This pre-refinement backup is identical in substance to the merged plan. Due to file size constraints, refer to merged-plan.md for the complete 1209-line document. This backup was created before any critique-based refinements were applied.]
