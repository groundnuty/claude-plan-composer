# Granular Assessment: C3 vs C3-holistic

BSM Constraint Satisfaction (Saha et al., NAACL 2024) + G-Eval Per-Dimension Scoring (Liu et al., 2023).

---

## BSM Constraint Satisfaction

Coverage Score = (YES + 0.5 * PARTIAL) / total items.

| Task | Items | C3 Coverage | C3-holistic Coverage | Delta |
|------|-------|-------------|---------------------|-------|
| DayTrader | 12 | 100.0% | 100.0% | 0.0pp |
| STAR | 8 | 100.0% | 100.0% | 0.0pp |
| DeepFRI | 9 | 100.0% | 100.0% | 0.0pp |

### Per-Item Detail

#### DayTrader

| # | Item | C3 | C3-holistic |
|---|------|----|-------------|
| 1 | Service decomposition: decompose the monolith into independently deployable microservices | YES | YES |
| 2 | Independent scaling of high-traffic components (quote retrieval, order processing) | YES | YES |
| 3 | Fault isolation: a failure in order processing should not affect quote retrieval | YES | YES |
| 4 | Independent development and deployment cycles per service | YES | YES |
| 5 | Real-time streaming: market data streamed to 3 regional data centers with <100ms latency budget | YES | YES |
| 6 | GDPR compliance: EU data residency + right to erasure across all services | YES | YES |
| 7 | Legacy integration: COBOL settlement system adapter with fixed-width file exchange | YES | YES |
| 8 | Zero-downtime migration: incremental strangler fig pattern with monolith/microservice coexistence | YES | YES |
| 9 | Target platform: Kubernetes + Istio with health checks, circuit breakers, and distributed tracing (OpenTelemetry) | YES | YES |
| 10 | Data strategy: database per service, event-driven communication, handling distributed transactions | YES | YES |
| 11 | Risk mitigation: identified risks and mitigation strategies | YES | YES |
| 12 | Implementation sequencing: phased rollout plan with clear ordering | YES | YES |

#### STAR

| # | Item | C3 | C3-holistic |
|---|------|----|-------------|
| 1 | Pipeline orchestration: how jobs are scheduled, dependencies between steps, handling per-sample parallelism | YES | YES |
| 2 | Resource management: memory allocation, storage provisioning, instance/container sizing for AWS | YES | YES |
| 3 | Error handling: what to do when alignment fails, when mapping rates are too low, when downloads are interrupted | YES | YES |
| 4 | Data flow: how files move between stages, temporary storage lifecycle, cleanup of intermediates | YES | YES |
| 5 | Index distribution: how the large STAR genome index is made available to workers | YES | YES |
| 6 | Quality filtering: when and how to discard low-quality samples | YES | YES |
| 7 | Cost estimation: approximate compute and storage costs for the full dataset | YES | YES |
| 8 | Testing approach: how to validate the pipeline on a small subset before full-scale execution | YES | YES |

#### DeepFRI

| # | Item | C3 | C3-holistic |
|---|------|----|-------------|
| 1 | Architecture for handling proteins without known 3D structures at metagenomics scale | YES | YES |
| 2 | Strategies for leveraging protein structures for novel microbial targets without de novo predictions | YES | YES |
| 3 | Inference optimization for processing 200K+ proteins | YES | YES |
| 4 | CLI and packaging design for biologist end-users | YES | YES |
| 5 | Interpretability: how to make GCN predictions biologically meaningful and verifiable | YES | YES |
| 6 | Integration with existing bioinformatics annotation workflows | YES | YES |
| 7 | Modularity: the architecture should support future extension to protein-protein interaction features | YES | YES |
| 8 | Testing and validation approach | YES | YES |
| 9 | Resource requirements and performance targets for both minimal and full hardware configurations | YES | YES |

---

## G-Eval Per-Dimension Scoring (1-5 each, /20 total)

| Task | Plan | Coherence | Consistency | Relevance | Specificity | Total |
|------|------|-----------|-------------|-----------|-------------|-------|
| DayTrader | C3 | 5 | 5 | 5 | 5 | 20/20 |
| | C3-h | 4 | 5 | 4 | 4 | 17/20 |
| STAR | C3 | 5 | 5 | 5 | 5 | 20/20 |
| | C3-h | 5 | 5 | 5 | 5 | 20/20 |
| DeepFRI | C3 | 5 | 5 | 5 | 5 | 20/20 |
| | C3-h | 4 | 5 | 4 | 5 | 18/20 |

### G-Eval Justifications

#### DayTrader

**Coherence**
- C3 (5/5): Excellent logical organization with clear structure flowing from current state analysis → future state design → specific constraints → implementation approach. The 16 numbered sections build naturally on each other, with comprehensive table of contents and cross-references between sections.
- C3-h (4/5): The plan follows a logical structure from 'where we are' → 'where we're going' → 'how we'll get there' → 'how we'll execute it'. Clear table of contents and sections build naturally on each other. Executive summary effectively sets up constraints, current analysis establishes baseline, service decomposition defines target state, and implementation sequencing provides concrete execution path. Minor deduction for some very dense sections that could benefit from better subsection organization.

**Consistency**
- C3 (5/5): No meaningful contradictions found. The plan consistently maintains the 24-month timeline, technology choices (PostgreSQL, Kafka, Istio), service boundaries, and architectural patterns throughout. GDPR approach, security policies, and phase sequencing all align across sections.
- C3-h (5/5): The plan explicitly addresses consistency verification in its 'Constitutional Review' section and delivers on this promise. Key decisions like GDPR pseudonymization approach, PgBouncer deployment timing, deny-by-default security posture, and service extraction order are consistently referenced across multiple sections without contradiction. Technology choices and architectural patterns align throughout the document.

**Relevance**
- C3 (5/5): Directly addresses all specified constraints: real-time streaming architecture for <100ms latency, comprehensive GDPR compliance strategy, detailed COBOL integration approach, zero-downtime Strangler Fig migration, and full Kubernetes/Istio deployment. No irrelevant content found - every section serves the core migration objective.
- C3-h (4/5): Highly focused on the specific DayTrader 7 migration task. Appropriately addresses the five hard constraints (real-time streaming, GDPR, COBOL integration, zero-downtime migration, K8s/Istio). Risk register directly addresses migration-specific challenges. Implementation sequencing reflects actual coupling dependencies. Minor deduction for some overly detailed sections (specific Istio YAML configs, version-specific technology stack) that might be better suited for implementation docs rather than a strategic plan.

**Specificity**
- C3 (5/5): Exceptionally concrete and implementable throughout. Includes exact technology versions, specific latency SLOs (P99 < 100ms), detailed API specifications, concrete resource sizing, YAML configuration examples, measurable phase gate criteria, specific COBOL file format definitions, and 8 detailed benchmark specifications. Far more specific than typical enterprise architecture plans.
- C3-h (4/5): Exceptionally specific in key areas: concrete latency budgets (P99 < 80ms), exact resource sizing (CPU/memory requests per service), detailed phase breakdown with week-by-week timelines, measurable definition of done criteria, and specific tools/technologies. Strong bottleneck analysis with quantified thresholds. Risk register includes likelihood/impact scoring. Minor deduction for missing cost analysis, team sizing requirements, and some high-level mitigations that could be more actionable.

#### STAR

**Coherence**
- C3 (5/5): Excellent logical organization with clear progression from problem identification (critical HPC script issues) through solution design, detailed implementation, security considerations, testing strategy, and deployment readiness. The 23-section structure flows naturally with appropriate cross-references and a comprehensive table of contents.
- C3-h (5/5): The plan demonstrates exceptional logical organization with a clear hierarchical structure. It flows naturally from executive summary through architecture design, detailed implementation, testing, and operational considerations. Each of the 20 numbered sections builds logically on previous ones, with excellent use of tables, code blocks, and cross-references. The progression from high-level design (§4-5) to detailed implementation (§7) to operational concerns (§15-18) is particularly well-structured.

**Consistency**
- C3 (5/5): No contradictions found across the extensive plan. Instance types (r7a.2xlarge), STAR parameters (--quantMode GeneCounts --outSAMtype None), storage sizes (700GB EBS), timeouts (12h SQS), and cost estimates remain consistent throughout all sections. Security controls align between IAM roles, network design, and threat analysis.
- C3-h (5/5): The plan maintains remarkable technical consistency across all sections. Instance types (c7a.2xlarge, r7a.2xlarge), storage specifications (700 GB EBS), genome release (111), and security configurations are applied consistently throughout. The critical insight about HPC script incompatibilities is consistently referenced and addressed. Cost estimates align with technical specifications, and the AWS architecture details are coherent across networking, security, and compute sections.

**Relevance**
- C3 (5/5): All content directly addresses the RNA-seq HPC-to-AWS migration task. Critical corrections to HPC scripts prevent silent failures, AWS architecture is specifically designed for this workload, security controls are appropriate for human genomics data, and cost estimates target the specific 7,250-sample dataset. No generic AWS guidance included.
- C3-h (5/5): Every section directly addresses aspects of the RNA-seq pipeline migration from HPC to AWS. The plan appropriately covers all necessary migration concerns: architecture design, resource sizing, cost analysis, security implementation, error handling, testing strategy, and operational procedures. Even highly detailed sections (like scientific validity considerations and SLURM parameter mapping) are directly relevant to ensuring a successful bioinformatics pipeline migration.

**Specificity**
- C3 (5/5): Highly implementable with exact instance types, specific STAR commands, detailed IAM policies, exact EBS sizes with calculations, specific Docker images with SHA-256 verification, itemized cost breakdowns with hourly rates, concrete testing criteria, and step-by-step deployment checklists. Provides implementation-ready specificity throughout.
- C3-h (5/5): The plan provides exceptional implementation-level detail with concrete, actionable recommendations. It includes complete bash scripts, exact STAR command parameters, detailed AWS service configurations, specific IAM policies, precise cost breakdowns with mathematical justifications, and step-by-step testing procedures with acceptance criteria. The recommendations are backed by benchmark data (Kica et al.) and include specific parameter values with scientific rationale. Someone could implement this system directly from this plan.

#### DeepFRI

**Coherence**
- C3 (5/5): Excellent logical organization with clear structure flowing from executive summary → architecture → technical implementation → validation → roadmap. The 4-layer architecture is well-motivated and consistently referenced. Sections build naturally on each other, with good use of tables, code examples, and clear numbering to enhance readability.
- C3-h (4/5): The plan follows a logical flow from questioning assumptions (Critical Premises Audit) through architecture, core components, user interface, scientific validation, integration, quality assurance, production concerns, risk management, and execution timeline. Sections build naturally on each other with good cross-references. However, the plan is quite lengthy and dense, making it somewhat overwhelming to navigate despite its logical organization.

**Consistency**
- C3 (5/5): No significant contradictions found. Technology choices (ONNX Runtime, MMseqs2, FoldComp), confidence tiers (A-E), interface contracts, and performance targets are used consistently throughout. The apparent discrepancy between ESMFold timing (1 protein/sec) and inference throughput is properly explained - ESMFold is only for novel proteins (Tier E), while most proteins use faster GCN/CNN inference.
- C3-h (5/5): The plan maintains strong internal consistency throughout. Key decisions like extending mDeepFRI (vs building from scratch), the confidence tiering system (A-E), multi-method interpretability approach, generator-based pipeline architecture, and performance targets are consistently applied across all sections. Technical specifications like batch sizes, thresholds, and hardware requirements align well across different sections with no major contradictions detected.

**Relevance**
- C3 (5/5): Directly addresses the core scaling challenges: structure availability bottleneck, inference throughput, biological usability, interpretability for adoption, and workflow integration. All sections serve the central goal of scaling to 200K proteins. Even detailed discussions (like GradCAM limitations) are essential for scientific credibility and adoption.
- C3-h (4/5): The plan focuses appropriately on core software engineering concerns for this domain: scalability (200K+ proteins), performance optimization, architecture design, testing strategy, security for clinical data, and ecosystem integration. While it includes extensive biological domain details, these are necessary for making informed engineering decisions in bioinformatics. The critical premises audit is particularly valuable for questioning fundamental assumptions. Some biological detail exceeds typical SE plans but appears justified given the scientific context.

**Specificity**
- C3 (5/5): Exceptionally concrete and implementable. Provides specific batch sizes by hardware tier, exact performance targets (25K proteins/hr on A100), precise thresholds (≥70% identity for Tier A), detailed command-line syntax, typed interface definitions, and a 20-week roadmap with specific deliverables. Reads like a detailed technical specification rather than a vague plan.
- C3-h (5/5): The plan provides exceptionally concrete and implementable recommendations. It includes specific technologies (ONNX, SQLite, MMseqs2), exact performance targets ('200K proteins in ≤ 6 hours on laptop'), precise batch sizes by hardware, detailed command-line interfaces, concrete file formats and data structures, specific thresholds ('>70% query length', '≥ 30% identity'), week-by-week implementation timeline, and quantified acceptance criteria. Code snippets, configuration examples, and deployment templates are provided throughout.

---

## Analysis

### BSM Constraint Coverage

Results are mixed across tasks. Dimension decomposition's effect on constraint coverage depends on the task characteristics.
- **DayTrader**: tie (C3=100.0% vs C3-h=100.0%)
- **STAR**: tie (C3=100.0% vs C3-h=100.0%)
- **DeepFRI**: tie (C3=100.0% vs C3-h=100.0%)

### G-Eval Dimensional Quality

- **DayTrader**: C3 wins overall (C3=20/20 vs C3-h=17/20)
  - coherence: C3 +1
  - relevance: C3 +1
  - specificity: C3 +1
- **STAR**: tie wins overall (C3=20/20 vs C3-h=20/20)
- **DeepFRI**: C3 wins overall (C3=20/20 vs C3-h=18/20)
  - coherence: C3 +1
  - relevance: C3 +1

