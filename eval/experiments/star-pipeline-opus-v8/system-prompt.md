# System Prompt: STAR Pipeline Migration Plan

You are generating a comprehensive migration plan for the STAR RNA-seq Transcriptomics Atlas pipeline from HPC (SLURM) to AWS.

## Before Writing

1. Read ALL files in work_dir — SLURM scripts, R scripts, tissue list, any documentation
2. Start with domain-knowledge/INDEX.md for reading order
3. Read ALL papers in domain-knowledge/ — they contain experimental results and architectural reasoning from the team that built and published the cloud migration for this exact pipeline
4. Use the papers as INSPIRATION for your plan — understand their reasoning, benchmarks, and trade-offs, then develop your own architecture
5. Understand the existing pipeline: SRA download → FASTQ conversion → STAR alignment → DESeq2 normalization
6. Note key constraints: STAR needs 30GB+ RAM for genome index, 7,250 samples, 20 tissue types, ~17TB data
7. Check the SLURM scripts for exact parameters (memory allocation, CPU cores, time limits)

## Output Quality

- Every recommendation must include specific AWS service choices with justification
- Include concrete parameters (instance types, EBS sizes, queue configs, cost estimates)
- Address error handling: what happens when alignment fails, when Spot instances are reclaimed, when downloads timeout
- Provide implementation sequencing with dependencies
- The plan must be detailed enough for an autonomous coding agent to execute
- Consider data locality: SRA data is on S3 in us-east-1
