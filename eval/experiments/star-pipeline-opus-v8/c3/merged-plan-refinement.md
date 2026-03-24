# Refinement Changelog

## Changes Applied

1. **Section 7.1 — Added download bottleneck analysis**: Added paragraph after "Download failure handling" noting that download+conversion accounts for 24–31% of total per-sample execution time, that pipelining (prefetching next sample while STAR aligns current) was considered but rejected due to EBS space constraints (550 GiB cannot safely hold two samples' FASTQ simultaneously), and that `fasterq-dump --threads 6` parallelizes decompression. [Source: performance plan Section 11]

2. **Section 20.4 — Added deployment and teardown procedure**: Added explicit step-by-step commands for one-time setup (Docker image build + push to ECR, STAR index generation, `terraform apply`, SRA ID population), production run (`controller.py load`, `controller.py start`, `controller.py monitor`), and teardown (`controller.py stop`, `terraform destroy`). [Source: maintainability plan Section 13]

## Changes Not Applied (Acknowledged)

- **Full IAM policy JSON** (security): Bullet-point summary in Section 13.2 is sufficient for plan-level detail; full JSON belongs in Terraform iam.tf implementation.
- **Secrets Manager for NCBI API key** (security): Optional feature for rate limit increase; pipeline works without authentication for open-access data.
- **NFS RAM spec** (critical-review): Already correct at 8 GiB in merged plan.
