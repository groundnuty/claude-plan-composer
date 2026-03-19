# Plan Diff: C3-simple vs C3-teams

Descriptive comparison of merged plans. Plan A = simple single-pass merge.
Plan B = multi-agent debate merge (teams). NOT a quality judgment.

## Summary Statistics

| Category | STAR | DayTrader | Total |
|----------|------|-----------|-------|
| B adds detail (teams) | 6 | 9 | 15 |
| A adds detail (simple) | 2 | 3 | 5 |
| Different approach | 4 | 4 | 8 |
| B adds reasoning | 1 | 1 | 2 |
| A adds reasoning | 1 | 0 | 1 |
| Structural difference | 6 | 4 | 10 |
| **Total differences** | **20** | **21** | **41** |

## Recurring Patterns

### STAR patterns

Plan B is structured more like a final, standalone report, with an executive summary and consolidated sections for major themes like Security and Performance. It tends to provide more explanatory reasoning ('the why') for its technical choices and includes slightly more detail in areas like risk management and quality control configuration. Plan A is structured as a two-part document (analysis then plan) and provides more concrete, self-contained artifacts like the full Dockerfile and a project timeline. While both plans cover the same core content, they differ on a few specific technical implementations, such as the STAR RAM limit, early stopping logic, and S3 folder structure.

### DayTrader patterns

The primary pattern is that Plan B is structured to be transparent about its synthesis process. It frequently exposes the 'why' behind decisions by summarizing debates, explicitly stating trade-offs, and attributing ideas to their sources (e.g., [Source: critical-review]). It also adds significant project management and governance artifacts, such as a 'Debate Summary', a 'Definition of Done' checklist, a team structure plan, and a more structured ADR format. Plan A presents as a more direct, unified final proposal, and while it contains much of the same technical detail, it sometimes provides more concrete implementation examples (like specific API endpoint lists or cutover procedures) without the surrounding meta-discussion.

## STAR Differences

### Overall document structure
**Classification:** structural_difference
- **Plan A (simple):** Structured in two main parts: 'Phase 1 - Comparative Analysis' which is a detailed, tabular breakdown of the source plans, and 'Phase 2 - Synthesized Merged Plan' which is the final plan.
- **Plan B (teams):** Begins with a high-level summary of the comparison ('Comparison Table: Winner Per Dimension') and an Executive Summary, then presents the integrated plan as a single, cohesive document. It moves detailed source attribution to an appendix.

### Executive Summary
**Classification:** B_adds_detail
- **Plan A (simple):** Does not contain an executive summary.
- **Plan B (teams):** Includes an Executive Summary section that provides a high-level overview of the project, goals, key design principles, cost, and timeline.

### STAR command parameters
**Classification:** different_approach
- **Plan A (simple):** Specifies `--limitBAMsortRAM 10000000000` (10 GB) and omits several other detailed filtering parameters.
- **Plan B (teams):** Specifies `--limitBAMsortRAM 20000000000` (20 GB) and includes many additional parameters for fine-tuning alignment, such as `--outFilterMultimapNmax`, `--alignSJoverhangMin`, and `--outFilterMismatchNoverReadLmax`.

### Early stopping logic
**Classification:** different_approach
- **Plan A (simple):** Proposes a single threshold: kill STAR if mapping rate is < 30% after 10% of reads are processed. Provides a sample implementation in a bash script.
- **Plan B (teams):** Proposes a two-tier threshold: abort immediately if rate < 10%, but complete alignment and flag as LOW_QUALITY if rate is between 10-30%. Provides a Python function skeleton for this logic.

### Security section organization
**Classification:** structural_difference
- **Plan A (simple):** Security topics are broken into specific sections: 'Network Security', 'IAM', 'Supply Chain Integrity', and 'Data Protection and Compliance'.
- **Plan B (teams):** Consolidates all security topics into a single, comprehensive 'Security and Compliance' section (Section 11) with subsections for Confidentiality, Integrity, Auth/Authz, Auditing, Supply Chain, and Compliance.

### Inclusion of Dockerfile
**Classification:** A_adds_detail
- **Plan A (simple):** Includes the complete, ready-to-use Dockerfile within the document.
- **Plan B (teams):** Describes the contents and purpose of the Dockerfile but does not include the file's code in the plan.

### Project timeline
**Classification:** A_adds_detail
- **Plan A (simple):** Includes a 5-week timeline table with specific milestones for each week.
- **Plan B (teams):** Does not include a projected timeline.

### S3 bucket structure for results
**Classification:** different_approach
- **Plan A (simple):** Uses a flat structure within the tissue directory: `s3://.../counts/{TISSUE}/{SRA_ID}_ReadsPerGene.out.tab`.
- **Plan B (teams):** Uses an additional subdirectory per sample: `s3://.../counts/{tissue}/{SRA_ID}/ReadsPerGene.out.tab`.

### Error handling presentation
**Classification:** structural_difference
- **Plan A (simple):** Presents failure modes in two separate tables for 'Download Failures' and 'Alignment Failures'.
- **Plan B (teams):** Presents all failure modes in a single, comprehensive 'Failure Taxonomy and Responses' table, which also includes an 'Expected Frequency' column.

### Quality thresholds YAML configuration
**Classification:** B_adds_detail
- **Plan A (simple):** Provides a YAML configuration with several high-level thresholds for metadata, early stopping, and post-alignment.
- **Plan B (teams):** Provides a more detailed YAML configuration with more specific thresholds, such as `abort_mapping_rate` vs `flag_mapping_rate`, `max_multimapped_pct`, and `max_mismatch_rate_per_base`.

### Risk Register content
**Classification:** B_adds_detail
- **Plan A (simple):** Includes a risk register with 8 items, focusing on operational and scientific risks.
- **Plan B (teams):** Includes a risk register with 10 items, adding security-specific risks like 'SQS queue poisoning' and 'Terraform state file compromise'.

### Normalization trigger logic
**Classification:** B_adds_detail
- **Plan A (simple):** Mentions a Lambda function trigger that queries DynamoDB for completed samples.
- **Plan B (teams):** Adds a specific 'staleness check' to the trigger logic: if a sample has been in the RUNNING state for >3 hours, it is marked as FAILED to prevent blocking the normalization step.

### NFS Server resilience
**Classification:** B_adds_detail
- **Plan A (simple):** Mentions the NFS server and its role but integrates its security and failure modes into other sections.
- **Plan B (teams):** Has a dedicated subsection 'NFS Server Resilience' that explicitly discusses placing it in the same AZ, its security group, and automated re-provisioning on failure.

### BAM retention cost justification
**Classification:** A_adds_reasoning
- **Plan A (simple):** Justifies discarding BAMs by stating that re-computation is cheaper than storage unless BAMs are needed more than once every 3.5 months.
- **Plan B (teams):** States that re-computation is cheaper than storage but does not include the breakeven time calculation (e.g., 'once every 3.5 months').

### Justification for Ensembl Release 111
**Classification:** B_adds_reasoning
- **Plan A (simple):** States that Release 111 produces a smaller index (29.5 GiB vs 85 GiB) and is faster.
- **Plan B (teams):** Adds the technical reason for the size difference: 'Between releases 109 and 110, many unlocalized scaffolds were assigned to chromosomes, simplifying the index.'

### Performance and Resource Utilization sections
**Classification:** structural_difference
- **Plan A (simple):** Has a separate 'Resource Utilization Analysis' section (15) at the end of the plan.
- **Plan B (teams):** Consolidates this analysis into a larger 'Performance Analysis and Bottleneck Identification' section (13) earlier in the document.

### Final plan review section
**Classification:** structural_difference
- **Plan A (simple):** Ends with a 'Phase 3 - Constitutional Review' section, checking the plan against 5 principles.
- **Plan B (teams):** Includes a similar check in 'Appendix B: Quality Principles Verification'.

## DayTrader Differences

### Overall Document Structure and Meta-Information
**Classification:** structural_difference
- **Plan A (simple):** Presents a unified plan with a header detailing the synthesis method and a list of sources consulted at the end. It includes a dedicated 'Minimum Viable Migration' section.
- **Plan B (teams):** Frames the plan as a 'debate merge'. It includes a 'Debate Summary' table, inline source attributions (e.g., [Source: performance]), a 'Definition of Done' checklist, and an appendix summarizing unique insights from each source plan. It lacks a single 'Sources Consulted' list.

### Project Timeline Recommendation
**Classification:** different_approach
- **Plan A (simple):** Recommends a 24-month timeline, arguing that shorter estimates systematically underestimate COBOL, GDPR, and saga complexity.
- **Plan B (teams):** Recommends a 36-40 week timeline, justifying it as achievable for a benchmark application with a dedicated team, while acknowledging 24 months would be correct for a full production system.

### Saga Pattern Implementation
**Classification:** different_approach
- **Plan A (simple):** Proposes a 'Choreography-Orchestrated Hybrid' saga, with the Order Service maintaining explicit state and driving compensations deterministically.
- **Plan B (teams):** Explicitly debates Choreography vs. Orchestration and decisively chooses Orchestration, arguing that traceability and auditability in a financial system outweigh the simplicity of choreography. This is captured in ADR-001.

### Initial Service Extraction Order
**Classification:** different_approach
- **Plan A (simple):** Recommends extracting the Quote Service first to capture immediate scaling benefits, mitigated by running it in shadow mode for 4 weeks.
- **Plan B (teams):** Recommends extracting the Market Simulation service first as a low-risk exercise to validate the platform pattern, followed by the Quote Service.

### Architecture Decision Record (ADR) Format and Content
**Classification:** structural_difference
- **Plan A (simple):** Includes 9 ADRs presented in a prose format, explaining the decision and rationale.
- **Plan B (teams):** Includes 12 ADRs presented in a structured table with columns for 'Decision', 'Rationale', 'Alternative Considered', and 'Why Rejected', making the trade-offs more explicit.

### Inclusion of a 'Definition of Done'
**Classification:** B_adds_detail
- **Plan A (simple):** The plan does not contain a specific 'Definition of Done' section or checklist.
- **Plan B (teams):** Includes a detailed, multi-category 'Definition of Done' checklist covering functional, performance, compliance, settlement, resilience, observability, and security criteria.

### Inclusion of a Team Structure Plan
**Classification:** B_adds_detail
- **Plan A (simple):** Does not outline a proposed team structure for executing the migration.
- **Plan B (teams):** Provides a 'Team Structure' table mapping specific teams (Platform, Quote, Identity, Order, etc.) to their responsibilities and the phases during which they are active.

### Detailing of API Contracts
**Classification:** A_adds_detail
- **Plan A (simple):** Provides specific, formatted lists of REST endpoints for each service (e.g., 'GET /v1/quotes/{symbol} → QuoteDTO').
- **Plan B (teams):** Describes the service APIs in prose within each service's responsibility list, without listing the exact endpoint paths and methods.

### Handling of Stateful Sessions and Raw JDBC
**Classification:** B_adds_detail
- **Plan A (simple):** The 'Coupling Hotspots' table does not mention `TradeSFSB` (stateful sessions) or `TradeJEEDirect` (raw JDBC path).
- **Plan B (teams):** The 'Coupling Hotspots' table explicitly identifies `TradeSFSB` and `TradeJEEDirect` as risks, noting that stateful sessions must be externalized and the raw JDBC path must be preserved for benchmark comparability.

### Visualization of Service Communication
**Classification:** B_adds_detail
- **Plan A (simple):** Describes service interactions within the saga section and other prose, but lacks a summary diagram or table.
- **Plan B (teams):** Includes a 'Communication Matrix' table that clearly shows which services communicate with each other and whether the communication is synchronous or asynchronous (Kafka).

### Failure Mode Analysis for Real-Time Streaming
**Classification:** B_adds_detail
- **Plan A (simple):** Focuses on the architecture and latency budget for the streaming pipeline but does not discuss the business implications of a regional network partition.
- **Plan B (teams):** Explicitly raises the business-rule question of what to do during a market data partition (e.g., reject orders, accept with stale price), identifying it as a decision for business owners.

### Security Gates in Implementation Plan
**Classification:** B_adds_detail
- **Plan A (simple):** The implementation plan includes security-related tasks but does not structure them as formal, explicit gates between phases.
- **Plan B (teams):** The implementation plan explicitly includes 'Security gate' checkpoints at the end of key phases, such as a 'Red team review of cluster baseline' in Phase 0.

### Justification for Dual-Write Risks
**Classification:** B_adds_reasoning
- **Plan A (simple):** Describes the three-phase data decoupling approach including dual writes.
- **Plan B (teams):** Describes the same three-phase approach but adds a trade-off box explicitly warning that the dual-write phase will double the write load on the shared database, requiring pre-validation.

### Detail of HPA Configuration
**Classification:** B_adds_detail
- **Plan A (simple):** Provides an HPA example for the Quote Service that triggers scaling based only on CPU utilization.
- **Plan B (teams):** Provides an HPA example for the Quote Service that uses two metrics (CPU utilization and requests per second) for more responsive scaling.

### Risk Register Format
**Classification:** B_adds_detail
- **Plan A (simple):** Presents the risk register in a table with ID, Risk, Likelihood, Impact, Mitigation, and Owner.
- **Plan B (teams):** Presents a similar risk register but adds a 'Source' column, attributing each risk to the input plan(s) that originally identified it.

### Specific Procedure for Write-Path Cutover
**Classification:** A_adds_detail
- **Plan A (simple):** Includes a detailed, step-by-step 'Safe cutover procedure for Order Service' that specifies a maintenance window, draining in-flight orders, and an automated rollback trigger.
- **Plan B (teams):** Addresses the Order Service cutover within a 'Canary Rollout Percentages' table, noting it's the strictest gate, but does not provide a detailed procedural checklist.

### Discussion of Istio Circuit Breaker Limitations
**Classification:** A_adds_detail
- **Plan A (simple):** Adds a note explicitly stating that Istio circuit breakers protect against failing services but not slow services, requiring application-level timeouts as well.
- **Plan B (teams):** Describes the circuit breaker configuration but does not include this specific limitation warning in its Istio section.
