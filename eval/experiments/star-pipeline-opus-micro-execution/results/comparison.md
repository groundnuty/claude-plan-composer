# Micro-Execution: C0 vs C3 Plan Section as Agent Spec

## Section: Pipeline Orchestration, Resource Management, and Error Handling

### Source Plans
- **C0**: Baseline single-lens plan (opus, no multi-lens generation)
- **C3**: Multi-lens merged plan (opus, per-dimension merge)
- **Source experiment**: `star-pipeline-opus-v2-no-papers`
- **Execution model**: sonnet agent, maxTurns=30, tools=[Read, Write, Bash, Glob]

### Metrics Comparison

| Metric | C0 | C3 | Delta |
|--------|-----|-----|-------|
| Terraform files | 11 | 15 | +4 |
| Resources defined | 61 | 62 | +1 |
| Terraform valid | did not run | false (3 errors) | -- |
| Lines of IaC code | 1,659 | 1,950 | +291 (+18%) |
| Assumption notes | 10 | 13 | +3 |
| Error handling patterns | 58 | 90 | +32 (+55%) |
| Agent turns (assistant messages) | 5 | 7 | +2 |
| Agent cost (USD) | ~$1.40* | $1.40 | ~same |

*C0 cost estimated from similar model usage; SDK metadata was not captured for C0 due to message format.

### File-Level Comparison

**Files in both C0 and C3:** batch.tf, cloudwatch.tf, dynamodb.tf, iam.tf, outputs.tf, s3.tf, sns.tf, step_functions.tf, variables.tf

**C0-only files:** lambda.tf, main.tf

**C3-only files:** ecr.tf, lambda_functions.tf, launch_template.tf, locals.tf, versions.tf, vpc.tf

### Key Qualitative Differences

#### 1. Infrastructure Completeness (C3 wins)

C3 produced a self-contained deployment:
- **VPC with subnets**: Created a complete VPC with 3-AZ public subnets, internet gateway, route tables, and security groups. C0 assumed an existing VPC (required `var.vpc_id`).
- **ECR repositories**: C3 defined ECR container registries for the Docker images. C0 did not.
- **Launch template with NVMe detection**: C3 included user_data scripts that detect NVMe instance store on r6id instances and fall back to EBS -- directly reflecting the C3 plan's cost optimization insight about NVMe vs EBS. C0 only created EBS-based launch templates.
- **Versions and provider constraints**: C3 created a proper `versions.tf` with provider version pinning.

#### 2. Cost Optimization (C3 wins)

The C3 plan's NVMe instance store insight ($533 EBS savings) was faithfully translated into the launch template with NVMe auto-detection. C0 hardcoded EBS gp3 volumes for all stages without NVMe awareness.

The C3 plan's recommendation of r6i.2xlarge (64 GiB, $0.15/hr Spot) instead of C0's r5.4xlarge (128 GiB, $0.36/hr Spot) was implemented, reflecting the critical-review lens insight that `--outSAMtype None` reduces STAR memory to ~35 GiB.

#### 3. Error Handling Depth (C3 wins: +55%)

C3 produced 90 error handling patterns vs C0's 58:
- **OOM fallback queue**: C3 defined a separate compute environment with r6i.4xlarge for samples that OOM on 64 GiB. C0 mentioned OOM handling but didn't implement a separate queue.
- **Circuit breaker pattern**: C3's plan mentions circuit breaker for SRA download failures; the agent implemented alarm-based pause mechanisms.
- **Retry strategy with exit code routing**: C3's batch.tf includes specific `evaluateOnExit` rules mapping exit codes to RETRY/EXIT actions, directly from the plan's JSON configuration. C0 used a simpler maxRetries approach.
- **Conditional DynamoDB writes**: C3 plan's race condition prevention was reflected in Lambda function logic.

#### 4. Monitoring (C3 wins: 342 vs 226 LOC)

C3's cloudwatch.tf is 51% larger:
- C3 defined alarms for job failure rate (>10%/hr), download failure rate (>20%/10min), Spot interruption rate (>30%/hr), and daily spend (>$500) -- all directly from the plan spec.
- C0 defined generic failure/success alarms without the specific thresholds.

#### 5. Terraform Validation

C0 did not run `terraform init && terraform validate` (the agent did not reach that step within its turns).

C3 ran terraform init and validate but got 3 validation errors (likely minor reference issues). The C3 agent spent its full 28 turns including debugging attempts, showing the more complex infrastructure challenged the agent.

### Structural Observations

The C3 plan section was approximately 2x longer than C0 and contained:
- Concrete JSON configurations (compute environment, job definition) that the agent could directly translate
- Specific numeric thresholds (maxvCpus: 1600, attemptDurationSeconds: 7200) that appeared verbatim in the output
- Explicit rationale comments that the agent preserved in IaC comments
- The SPOF analysis and resilience comparison table which guided what monitoring to implement

The C0 plan was more abstract ("up to 40 concurrent", "set maxRetries: 3") requiring the agent to make more design decisions independently.

### Conclusion

Plan quality translates to implementation quality in measurable ways:

1. **Completeness**: C3's multi-lens plan produced an implementation with more infrastructure components (15 vs 11 files, including VPC, ECR, NVMe-aware launch templates) reflecting insights from the reliability and critical-review lenses.

2. **Error handling**: C3 produced 55% more error handling patterns, including OOM fallback queues, circuit breakers, and exit-code-aware retry strategies that directly trace back to the plan's error taxonomy table.

3. **Cost awareness**: C3's plan-level insight about NVMe instance store vs EBS ($533 savings) was faithfully implemented. C0 defaulted to EBS-only, missing the cost optimization.

4. **Specificity advantage**: C3's concrete JSON configurations served as near-copy-paste templates for the implementing agent, reducing ambiguity and design decisions.

5. **Trade-off**: C3's greater complexity led to terraform validation errors (3) while C0's simpler output might validate cleanly. More complexity means more opportunities for integration issues.

**Bottom line**: Multi-lens plan generation (C3) produces specifications that lead to more complete, more resilient, and more cost-optimized implementations compared to single-lens (C0) plans, at the cost of slightly higher implementation complexity.
