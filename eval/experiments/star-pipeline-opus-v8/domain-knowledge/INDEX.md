# STAR Pipeline Domain Knowledge (Rationale Only — Policy B)

Read in this order:

1. **kica2025-accelerating-cloud-transcriptomics.pdf** — "Accelerating Cloud-Based Transcriptomics: Performance Analysis and Optimization of the STAR Aligner Workflow" (Kica et al., ICCS 2025, arXiv:2506.12611). Most comprehensive paper: early stopping (23% alignment time reduction), instance type evaluation across families, Spot instance suitability analysis, parallelism optimization within single node, STAR index distribution strategies, large-scale experiment validating all optimizations together.

2. **kica2024-star-cloud-optimization.pdf** — "Optimizing STAR Aligner for High Throughput Computing in the Cloud" (Kica et al., IEEE Cluster 2024, arXiv:2409.05886). Cloud-native architecture: EC2 with AutoScaling Groups, SQS job queue, genome Release 111 vs 108 (12x speedup, 85 GiB → 29.5 GiB index), early stopping at 10% of reads if mapping rate < 30% (19.5% compute savings), r6a.4xlarge instance sizing (16 vCPU, 128GB RAM), pre-computed STAR index on NFS.

3. **kica2025-serverless-star.pdf** — "Serverless Approach to Running Resource-Intensive STAR Aligner" (Kica et al., CCGrid 2025, arXiv:2504.05078). ECS Fargate vs EC2 comparison: 207h (Fargate) vs 138.6h (EC2) for 1,000 SRA files. Serverless service evaluation table (Lambda/Cloud Run/Azure Functions can't run STAR — insufficient RAM/storage/execution time). EFS for shared STAR index, EBS for FASTQ storage, DynamoDB for metadata, CloudWatch for monitoring.

NOTE: These are published research papers describing architectural decisions and experimental results for migrating THIS specific pipeline to AWS. They contain the WHY (benchmarks, trade-off analyses, performance comparisons) that should inspire planning, not dictate specific solutions. Plans should use these as domain rationale, not as implementation blueprints.

No solution source code is included. The problem source code (SLURM scripts, R scripts) is in the main work_dir. The `papers/` directory from the original repo has been replaced by this `domain-knowledge/` directory for consistency with the experiment standard.
