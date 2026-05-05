## TASK: Design a Backend-First Internal Developer Platform

**Context**: A 15-person platform engineering team needs to build a production Internal Developer Platform (IDP) on Kubernetes. The team currently manages infrastructure using Terraform scripts and manual processes. They want to move to a self-service model where 50+ application developers can provision infrastructure without Kubernetes expertise.

**Core Philosophy**: Backend-first — build robust infrastructure automation that works via GitOps and CLI before adding any portal interfaces. The platform must work completely without a UI.

**Target Architecture**: A Kubernetes-based control plane where developers declare what infrastructure they need (databases, caches, storage, networking) and the platform provisions it automatically with security, cost controls, and compliance built in.

### Constraints

1. **Multi-cloud readiness** — Deploy on AWS immediately. GCP and Azure support must be architecturally possible within 6 months without redesigning the core platform. Cloud-specific implementation details must be abstracted behind a portable developer interface.

2. **Environment tiering** — Support 3 environments (dev, staging, production) with different cost profiles, security policies, and availability requirements. Dev should be cheap and fast. Production must be secure, resilient, and auditable. The platform must enforce these differences automatically — developers should not need to remember environment-specific rules.

3. **Developer self-service** — 50+ application developers must be able to provision databases, caches, object storage, and networking with minimal input. Developers know their application requirements but not cloud-specific APIs or Kubernetes internals. The provisioning experience should take seconds, not hours.

4. **SOC2 Type II compliance** — The organization faces a SOC2 Type II audit in 8 weeks. The IDP must enforce security controls that satisfy SOC2 requirements: encryption, access control, audit logging, change management, and data protection. Security must be automatic, not optional.

5. **Existing Terraform migration** — 200+ existing Terraform-managed resources (databases, caches, networking) are running in production. The IDP must support a gradual migration path from Terraform without breaking production services. Both old and new systems must coexist during transition.

### Deliverable

A comprehensive design plan covering:
- **Technology selection**: Which tools for GitOps, infrastructure provisioning, policy enforcement, secret management, observability — with justification from current documentation
- **Architecture**: How the components integrate, data flow from developer request to provisioned resource, multi-environment promotion
- **Developer interface**: What developers write to request infrastructure, what they DON'T need to write, how they get connection details
- **Security and compliance**: How SOC2 controls are enforced automatically, encryption strategy, access control model, audit trail
- **Migration strategy**: How to move 200+ Terraform resources without downtime, sequencing, rollback plan
- **Cost management**: How to prevent waste, enforce environment-appropriate sizing, provide cost visibility
- **Operational model**: How the platform team operates the IDP, monitoring, incident response, on-call
- **Implementation sequence**: What to build first, dependencies between components, timeline for a 15-person team
