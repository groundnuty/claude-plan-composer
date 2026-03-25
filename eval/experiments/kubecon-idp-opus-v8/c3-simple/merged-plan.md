# Merged Plan

## Backend-First Internal Developer Platform: Kubernetes-Based IDP for 15-Person Team on AWS with SOC2 Compliance

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [The SOC2 Timeline Reality](#2-soc2-timeline-reality)
3. [Technology Selection](#3-technology-selection)
4. [Architecture](#4-architecture)
5. [Developer Interface](#5-developer-interface)
6. [Security and Compliance — SOC2 Type II Controls](#6-security-and-compliance)
7. [Migration Strategy for 200+ Terraform Resources](#7-migration-strategy)
8. [Cost Management and Operations](#8-cost-management)
9. [Operational Model](#9-operational-model)
10. [Implementation Sequence](#10-implementation-sequence)
11. [Risk Register](#11-risk-register)
12. [Decision Records](#12-decision-records)
13. [Sources](#13-sources)

---

## 1. Executive Summary <a name="1-executive-summary"></a>

This plan designs a Kubernetes-based Internal Developer Platform (IDP) using Crossplane, ArgoCD, Kyverno, External Secrets Operator, and OpenCost for a 15-person platform team serving 50+ backend developers on AWS, with multi-cloud readiness within 6–12 months.

**Five critical truths the team must accept before starting:**

1. **SOC2 Type II cannot be completed in 8 weeks.** The minimum observation period is 3 months. The SOC2 effort must be decoupled from the IDP build. Use existing Terraform + manual controls for the first audit. [Source: critical-review]
2. **Multi-cloud "within 6 months" is optimistic.** Crossplane providers exist for AWS/GCP/Azure, but Compositions (the abstraction layer) must be rewritten per cloud. Realistic timeline: 9–12 months from project start. [Source: critical-review]
3. **Security is embedded in abstractions, not delegated to developers.** Developers cannot opt out of encryption, network isolation, or audit logging — the platform simply doesn't expose insecure options. [Source: security]
4. **The platform overhead is ~30 seconds; cloud APIs dominate provisioning latency.** Optimization efforts target parallel resource creation and pre-warmed pools, not the control plane. [Source: performance]
5. **The biggest risk is organizational, not technical.** An IDP is a product, not an infrastructure project. Developer adoption requires investment in error messages, documentation, and support. [Source: critical-review]

---

## 2. The SOC2 Timeline Reality <a name="2-soc2-timeline-reality"></a>

### Why 8 Weeks Is Insufficient for Type II

SOC2 Type II requires an audit of controls operating effectively **over a period of time**. The minimum observation period accepted by auditors is typically 3 months, with 6 months recommended for first-time reports ([source: secureframe.com](https://secureframe.com/hub/soc-2/audit-timeline), [source: a-lign.com](https://www.a-lign.com/articles/blog-how-long-does-it-take-to-complete-soc-2-audit)).

| Phase | Minimum Duration | Notes |
|-------|-----------------|-------|
| Gap analysis & readiness | 4–6 weeks | Often skipped, always regretted |
| Control implementation | 4–8 weeks | Deploying and configuring tools |
| Observation period | 12–26 weeks | **Auditor hard requirement** |
| Audit fieldwork | 1–5 weeks | Depends on scope |
| Report delivery | 2–6 weeks | Auditor writes report |

**Total realistic timeline: 6–12 months from zero.**

### Recommended Approach: Decouple SOC2 from IDP

**Option A (Recommended): Parallel tracks.**
- Use existing Terraform infrastructure with manual controls (documented procedures, access reviews, encryption verification) to satisfy the auditor for the observation period.
- Build the IDP in parallel. The IDP becomes the automated enforcement mechanism for the *next* audit cycle.
- 5 engineers dedicated to SOC2 compliance, 10 engineers build the IDP.

**Option B: SOC2 Type I first.**
- A Type I report evaluates control *design* at a point in time, not effectiveness over time. Achievable in 8 weeks.
- Use this if customers accept Type I while Type II observation period runs.

**Option C: Negotiate the audit start date.**
- Push audit start by 3 months. Use the 8 weeks to implement automated controls, then begin the observation period.

### What Automation Cannot Cover

SOC2 Type II requires evidence beyond technical controls:
- Documented policies and procedures (board-approved)
- Periodic access reviews (quarterly, typically manual)
- Incident response documentation from actual incidents
- Risk assessment documentation (annual)
- Vendor management records (AWS, GitHub, Vault, etc.)
- Employee security awareness training records

No amount of Kyverno policies replaces these organizational controls.

---

## 3. Technology Selection <a name="3-technology-selection"></a>

### 3.1 Infrastructure Provisioning: Crossplane v2.2

**Why Crossplane over Pulumi/CDK/raw Terraform operators:**

- **Kubernetes-native reconciliation loop** — Infrastructure declared as YAML, reconciled continuously, self-heals on drift. Eliminates the "run once" problem.
- **Composition Functions** (since v1.11) — Decoupled from core release cycle. Logic in Go, Python, or KCL. Adding a new resource type means a new Composition + Function, not modifying core code. [Source: maintainability]
- **XRD versioning** with Kubernetes API conventions — `v1alpha1 → v1beta1 → v1` progression. Multiple versions served simultaneously.
- **Provider family architecture** — Per-service packages (e.g., `provider-aws-rds`, `provider-aws-s3`) reduce memory footprint and blast radius.
- **Security-as-abstraction** — Compositions embed mandatory security controls (encryption, network isolation). Developers interact with simplified XRDs that don't expose insecure options. [Source: security]
- **`crossplane render` for dry-run testing** — Compositions rendered locally without a cluster, enabling CI validation. [Source: maintainability]
- **v1 → v2 upgrade path is non-breaking** — Existing v1 resources continue working on v2.

**Known limitations (production reality):**

- **Error propagation to Claims is poor.** [Issue #5829](https://github.com/crossplane/crossplane/issues/5829) — Developers see "cannot compose resources" rather than "your database password was too short." [Source: critical-review]
- **Provider upgrades can pause reconciliation.** [Issue #887](https://github.com/crossplane-contrib/provider-upjet-aws/issues/887) — Upgrading the AWS provider can cause resources to appear paused.
- **XRD schema migrations lack automated tooling.** Crossplane does NOT support conversion webhooks for XRDs ([Issue #2608](https://github.com/crossplane/crossplane/issues/2608)). Breaking changes require new XRDs, not in-place mutation. [Source: maintainability]
- **Circuit breaker can mask real failures.** v2.x token-bucket circuit breaker (burst capacity 100, refill 1/s per XR) protects stability but can silently throttle legitimate provisioning under load.

**Multi-cloud provider maturity:**

| Provider | Status | Resource Count | Production Readiness |
|----------|--------|---------------|---------------------|
| provider-upjet-aws | Active, well-maintained | 1000+ | Production-ready for common resources |
| provider-upjet-gcp | Active | 483 managed resources | Production-ready, less battle-tested |
| provider-upjet-azure | Active | 647 managed resources | Production-ready, less battle-tested |

**Critical note:** Compositions don't port between clouds. An RDS Composition must be completely rewritten for Cloud SQL. The XRD (developer interface) stays the same, but the Composition (implementation) is cloud-specific. Realistic multi-cloud timeline: 6 months after AWS Compositions are stable = 9–12 months from project start. [Source: critical-review]

### 3.2 GitOps Engine: Argo CD v3.x

**Why Argo CD:**

- **Webhook-driven sync** — Near-instant on git push (< 5 seconds from push to sync start with webhooks). [Source: performance]
- **ApplicationSets** for templating multi-environment, multi-cluster deployments.
- **Sync waves and hooks** for ordering infrastructure provisioning.
- **RBAC + SSO integration** satisfies SOC2 access control requirements.
- **Immutable audit trail** — Every sync event logged with user identity, source commit, target. [Source: security]

**Performance tuning** ([source: ArgoCD docs](https://argo-cd.readthedocs.io/en/stable/user-guide/auto_sync/)):
- Status processors: 50 (up from default 10 for ~200 apps)
- Operation processors: 25 (up from default 10)
- Reconciliation timeout: 300s (5 min) steady-state; webhooks handle real-time
- Exclude volatile resources (Events, EndpointSlices) from tracking

**Known risks:**
- **Single point of failure for deployment pipeline.** If ArgoCD controller crashes, all reconciliation stops. HA mode mitigates but adds complexity. [Source: critical-review]
- **Git repository as SPOF.** GitHub outage blocks all provisioning. Build a manual `kubectl apply` runbook for emergencies. [Source: critical-review]
- **v2.14 → v3.0 breaking changes:** RBAC defaults for logs, metric renames (`argocd_app_sync_status` removed), Dex claim changes. Audit dashboards/alerts before upgrade. [Source: maintainability]

**Resource budget** ([source: ArgoCD tuning](https://oneuptime.com/blog/post/2026-02-26-argocd-optimize-resource-consumption/view)):

| Component | Replicas | CPU Request | Memory Request |
|---|---|---|---|
| Application Controller | 1 | 1000m | 2Gi |
| Repo Server | 2 | 500m | 1Gi |
| Redis | 1 | 200m | 256Mi |
| Server (API/UI) | 2 | 250m | 512Mi |
| **Subtotal** | | **2,700m** | **5.3Gi** |

### 3.3 Policy Enforcement: Kyverno 1.16 (primary) + OPA Gatekeeper (complex logic)

**Why Kyverno as primary:**

- **Policy-as-YAML** — No Rego learning curve for the 15-person team.
- **Mutation + validation + generation** — Can inject defaults, enforce standards, AND auto-create resources (e.g., NetworkPolicy on namespace creation). [Source: security]
- **CEL-based policies** (v1beta1 in 1.16) — Kubernetes-native expression language, reducing vendor lock-in. [Source: maintainability]
- **`kyverno test` CLI** — CI-based policy testing before deployment. [Source: maintainability]
- **Lower resource footprint** than OPA/Gatekeeper for Kubernetes-specific workloads ([source: nirmata.com](https://nirmata.com/2025/02/07/kubernetes-policy-comparison-kyverno-vs-opa-gatekeeper/)).

**OPA Gatekeeper retained for** complex cross-resource validation (e.g., "this service in namespace A cannot reference a database in namespace B") where Rego's expressiveness is needed. [Source: security]

**Fail mode configuration:**
- **Fail-closed** for SOC2-mandatory security controls (encryption, public access).
- **Fail-open** for non-security-critical policies (cost sizing, labels).
- Accept the risk that fail-open creates a compliance gap during Kyverno outages.

**Resource budget:**

| Component | CPU Request | Memory Request |
|---|---|---|
| Kyverno admission controller | 500m | 512Mi |
| Kyverno background controller | 250m | 256Mi |
| **Subtotal** | **750m** | **768Mi** |

### 3.4 Secret Management: External Secrets Operator (ESO) + AWS Secrets Manager

**Why ESO + Secrets Manager (not Vault initially):**

- **Decouples secret storage from consumption** — Developers reference `ExternalSecret` CRs; ESO syncs into Kubernetes Secrets.
- **Multi-provider support** built-in — Switching cloud providers means changing `SecretStore`, not application code.
- **Avoids Vault circular dependency** — Vault's K8s auth calls the API server. During cluster incidents, Vault auth fails, making recovery secrets inaccessible. [Source: critical-review]
- **Simpler initial deployment** — AWS Secrets Manager is managed; Vault adds 3 HA nodes and operational burden.

**Performance tuning** ([source: ESO docs](https://external-secrets.io/latest/introduction/overview/)):
- Production secrets: `refreshInterval: 5m`
- Dev/stable secrets: `refreshInterval: 1h`
- Use `ClusterExternalSecret` instead of per-namespace `ExternalSecret` to reduce API calls by ~60%. [Source: performance]

**Known pain point:** ESO updates Kubernetes Secrets, but running pods don't pick up new values unless restarted. Requires Reloader or similar tool for automatic pod restarts on secret rotation. [Source: critical-review]

### 3.5 Runtime Security: Falco [Source: security]

**Why:** eBPF-based syscall monitoring detects container escapes, privilege escalation, and unauthorized file access in real-time — catching threats that static policy cannot prevent.
- Alerts on anomalous behavior in the control plane (e.g., unexpected `exec` into Crossplane pods)
- Integrates with alerting pipelines for SOC2 CC7 (System Operations monitoring)

### 3.6 Cost Visibility: OpenCost + Custom Kyverno Policies

**Why OpenCost over Kubecost Enterprise:**
- CNCF sandbox project, open-source cost allocation engine
- Kubernetes-native cost allocation with namespace/label breakdown

**Limitations:**
- Does NOT account for Reserved Instance/Savings Plan pricing
- Does NOT show costs for non-Kubernetes resources (standalone RDS provisioned by Crossplane)
- Infracost does NOT support Crossplane CRDs ([open issue #937](https://github.com/infracost/infracost/issues/937)) [Source: performance]

**Gap mitigation:** AWS Cost Explorer API integration + mandatory resource tagging (enforced by Kyverno) for complete cost visibility.

### 3.7 Observability Stack

| Component | Tool | Justification |
|-----------|------|---------------|
| Metrics | Prometheus + Grafana | Crossplane and Argo CD expose Prometheus metrics natively |
| Logging | Loki + Promtail | Log aggregation without indexing cost; correlated controller logs |
| Tracing | OpenTelemetry Collector | Future-proof; not day-1 critical but architecturally reserved |
| Alerting | Alertmanager | Integrated with Prometheus; policies-as-code for alert routing |
| Runtime security | Falco | eBPF syscall monitoring for SOC2 CC7 |

### 3.8 Additional Components

| Component | Tool | Justification |
|-----------|------|---------------|
| CI for platform | GitHub Actions | Compositions, policies, configs tested in CI before merge |
| Schema validation | `crossplane beta validate` | Validates compositions against provider schemas in CI [Source: maintainability] |
| Local rendering | `crossplane render` | Dry-run compositions locally; no cluster needed [Source: maintainability] |
| Certificate management | cert-manager | SOC2 TLS requirements; Kubernetes-native |
| Dependency updates | Renovate Bot | Automated PRs for provider/chart version updates [Source: maintainability] |
| Cloud credentials | EKS Pod Identity | Simpler than IRSA, no OIDC overhead, native cross-account support [Source: security] |

---

## 4. Architecture <a name="4-architecture"></a>

### 4.1 Control Plane Topology

**Single control plane cluster** (initially AWS-only, architected for multi-cloud):

```
┌─────────────────────────────────────────────────────────────┐
│                   Platform Git Repos                         │
│                                                             │
│  platform-control-plane/         app-team-infra/             │
│  ├── crossplane/                 ├── team-alpha/             │
│  │   ├── xrds/                   │   ├── claims/             │
│  │   ├── compositions/           │   │   ├── database.yaml   │
│  │   ├── functions/              │   │   ├── cache.yaml      │
│  │   └── providers/              │   │   └── storage.yaml    │
│  ├── policies/                   │   └── kustomization.yaml  │
│  │   ├── security/               ├── team-beta/              │
│  │   ├── cost/                   │   └── claims/             │
│  │   └── compliance/             └── ...                     │
│  ├── environments/                                           │
│  │   ├── dev/                                                │
│  │   ├── staging/                                            │
│  │   └── production/                                         │
│  └── observability/                                          │
└──────────────┬────────────────────────────────┬──────────────┘
               │ GitOps Sync                    │ GitOps Sync
               ▼                                ▼
┌────────────────────────────────┐  ┌──────────────────────────┐
│   EKS Management Cluster       │  │  Argo CD ApplicationSet  │
│   (3x m6i.2xlarge, HA)        │  │  (per-team, per-env)     │
│                                │  └──────────┬───────────────┘
│  ┌──────────────────────────┐  │             │
│  │ Crossplane v2.2          │  │             ▼
│  │  ├── XRDs                │  │  ┌──────────────────────────┐
│  │  ├── Compositions        │  │  │ Kyverno Policies         │
│  │  ├── Functions           │  │  │  ├── Validate claims     │
│  │  └── Provider Families   │  │  │  ├── Mutate defaults     │
│  ├──────────────────────────┤  │  │  └── Generate resources  │
│  │ External Secrets Op      │  │  └──────────────────────────┘
│  ├──────────────────────────┤  │
│  │ Kyverno 1.16             │  │
│  ├──────────────────────────┤  │
│  │ Argo CD v3.x (HA)       │  │
│  ├──────────────────────────┤  │
│  │ Falco (runtime security) │  │
│  └──────────────────────────┘  │
└────────────┬───────────────────┘
             │ Cloud API Calls (Pod Identity — no static credentials)
             ▼
┌────────────────────────────────────────────┐
│          Cloud Providers                    │
│  ┌──────────┐ ┌──────────┐ ┌────────────┐ │
│  │   AWS    │ │   GCP    │ │   Azure    │ │
│  │ (day 1)  │ │(month 9) │ │(month 12+) │ │
│  └──────────┘ └──────────┘ └────────────┘ │
└────────────────────────────────────────────┘
```

**Why single control plane:** For 200 managed resources growing to ~500 (6-month target), a single control plane is sufficient. [Upbound documentation](https://docs.upbound.io/manuals/spaces/howtos/self-hosted/deployment-reqs/) indicates a single control plane handles 1000+ resources on a 16-core machine. [Source: performance]

**When to split:** If any single cloud exceeds 1000 managed resources or cross-cloud API latency exceeds 500ms p99.

### 4.2 Crossplane Performance Tuning [Source: performance]

Key Crossplane reconciliation parameters that must be configured for this deployment:

| Parameter | Default | Recommended | Rationale |
|---|---|---|---|
| `--poll-interval` | 10 min | 10 min | Poll interval for READY resources; keep default — drift detection every 10 min is sufficient |
| Non-ready reconciliation | 15s | 15s (default) | Resources not yet READY re-reconcile every 15s — fast enough for provisioning |
| `--max-reconcile-rate` | 10/s | 5/s | Reduce from default to avoid AWS API rate limiting with 200+ resources |
| Circuit breaker burst | 100 | 100 (default) | Allows burst of 100 concurrent reconciliations; sufficient for our scale |
| Circuit breaker refill | 1/s per XR | 1/s (default) | Token refill rate; no change needed |

**Memory scaling characteristics** ([source: Upbound docs](https://docs.upbound.io/manuals/spaces/howtos/self-hosted/deployment-reqs/)):
- Idle control plane baseline: ~640MB
- Memory scales with CRD count, not managed resource count (+100MB from 100→1000 resources)
- Creating 100 AWS resources concurrently: ~1.5 CPU cores
- Steady-state reconciliation of 100 READY resources: ~0.5 CPU cores

### 4.3 End-to-End Provisioning Flow with Latency Budget

```
Developer writes Claim YAML
        │
        ▼ (git push)
    Git Repository
        │
        ▼ (webhook: ~2s)
    Argo CD detects change
        │
        ▼ (sync: ~5-10s)
    Claim applied to cluster
        │
        ├── Kyverno Mutating Webhook (<100ms)
        │   └── Auto-injects: encryption=true, network-isolation labels,
        │       cost-center tags, environment tier labels
        │
        ├── Kyverno Validating Webhook (<100ms)
        │   └── Blocks: public endpoints, missing encryption,
        │       cross-namespace refs, prod-sized resources in dev
        │
        ├── OPA Gatekeeper (if configured, <100ms)
        │   └── Complex cross-resource validation
        │
        ▼ (Crossplane XR reconciliation: ~15s first loop)
    Composite Resource created → Managed Resources created
        │
        ├── Encryption at rest: ALWAYS enabled (hardcoded in Composition)
        ├── Encryption in transit: TLS/SSL ALWAYS required
        ├── Network: private subnets only (no public IPs)
        ├── Tags: environment, team, cost-center, managed-by
        │
        ▼ (Cloud API provisioning: VARIABLE)
    AWS resource created
        │
        ▼ (Connection details: next reconcile ~15s)
    Secret available in namespace → Developer notified via Slack
```

**Latency breakdown by resource type** [Source: performance]:

| Resource Type | Platform Overhead | Cloud API Time | Total End-to-End |
|---|---|---|---|
| S3 Bucket | ~30s | ~30s | **~1 min** |
| Security Group / VPC | ~30s | ~15s | **~1 min** |
| ElastiCache Redis | ~30s | ~5–8 min | **~6–9 min** |
| RDS PostgreSQL (dev, small) | ~30s | ~8–15 min | **~9–16 min** |
| RDS PostgreSQL (prod, Multi-AZ) | ~30s | ~15–40 min | **~16–41 min** |

**Performance optimization strategies:**
1. **Parallel resource creation** in Compositions (network + database subnet group concurrently)
2. **Pre-warmed resource pools** for dev environments (maintain 3–5 small RDS instances ready to assign) [Source: performance]
3. **Async status reporting** — Immediate confirmation of claim acceptance; Slack webhook when READY

### 4.4 Multi-Environment Architecture

Three namespaces per team, one per environment tier, with Kyverno mutation for environment-appropriate defaults:

```yaml
# environments/dev/kustomization.yaml
patches:
  - target:
      kind: PostgresDatabase
    patch: |
      spec:
        size: small
        highAvailability: false
        backupRetention: 1
        deletionPolicy: Delete

# environments/production/kustomization.yaml
patches:
  - target:
      kind: PostgresDatabase
    patch: |
      spec:
        size: large
        highAvailability: true
        backupRetention: 35
        deletionPolicy: Orphan
        encryption:
          atRest: true
          inTransit: true
```

**Promotion flow:** `dev → staging → production` via PR-based promotion. Environment overlays apply constraints automatically. No manual sizing decisions needed. [Source: maintainability]

### 4.5 Multi-Environment Credential Isolation [Source: security]

```
EKS Cluster
├── crossplane-system namespace
│   ├── provider-aws pod → EKS Pod Identity → IAM Role: crossplane-dev
│   ├── provider-aws pod → EKS Pod Identity → IAM Role: crossplane-staging
│   └── provider-aws pod → EKS Pod Identity → IAM Role: crossplane-prod
│
└── Each IAM role:
    ├── Scoped to specific AWS account (dev/staging/prod separate accounts)
    ├── Least-privilege policy (only needed service permissions)
    ├── Session duration: 1 hour (auto-rotated by Pod Identity)
    └── CloudTrail logging of all API calls
```

**Separate AWS accounts per environment is table stakes for SOC2.** A compromised dev credential cannot affect production. IAM role blast radius is limited to one environment. [Source: security]

- **Dev IAM role:** Only `db.t4g.micro`, `cache.t4g.micro`; no public subnets; resources auto-expire 7 days
- **Staging IAM role:** Medium instance classes; no public access; 30-day expiry
- **Production IAM role:** Full instance range; no public access; no expiry; delete requires approval

### 4.6 What Happens When the Platform Goes Down [Source: critical-review]

| Component Down | Impact | Recovery | Manual Fallback |
|---------------|--------|----------|-----------------|
| ArgoCD | No new provisioning, existing resources unaffected | Restart pods / HA failover | `kubectl apply` with RBAC |
| Crossplane | No reconciliation, drift accumulates | Restart controller, resources re-reconcile | Manual AWS console / Terraform |
| Kyverno | Policies not enforced (fail-open) or all blocked (fail-closed) | Restart controller | Remove webhook temporarily |
| Secrets Manager | No new secrets, existing secrets cached | AWS service recovery | Manual secret injection |
| etcd | Total platform failure | Restore from Velero backup | Full manual operation |

**Critical requirement:** The platform team needs a tested, documented "break glass" procedure for provisioning infrastructure when the platform is down. This procedure involves Terraform or raw AWS CLI — the very tools the platform replaces. Budget time for this documentation and quarterly testing.

### 4.7 Control Plane Sizing [Source: performance]

| Component | CPU Request | Memory Request |
|---|---|---|
| Argo CD (all components) | 2,700m | 5.3Gi |
| Crossplane core + AWS providers (6 sub-providers) | 2,500m | 4.5Gi |
| provider-terraform (migration, temporary) | 500m | 1.0Gi |
| Kyverno | 750m | 768Mi |
| External Secrets Operator | 200m | 256Mi |
| OpenCost | 200m | 256Mi |
| Prometheus + Grafana + Loki | 1,000m | 2.0Gi |
| Falco | 300m | 512Mi |
| Velero | 500m | 512Mi |
| System overhead (kube-system, CoreDNS) | 1,000m | 1.5Gi |
| **Total** | **9,650m** | **16.6Gi** |
| **With 20% buffer** | **~11.6 cores** | **~19.9Gi** |

**Recommended cluster:**

| Phase | Node Type | Count | Total CPU | Total Memory | Monthly Cost (on-demand) |
|---|---|---|---|---|---|
| Migration (Months 1–4) | m6i.2xlarge (8 vCPU, 32GB) | 3 | 24 vCPU | 96 GB | ~$830 |
| Steady-state (Month 5+) | m6i.xlarge (4 vCPU, 16GB) | 3 | 12 vCPU | 48 GB | ~$415 |

Three nodes for HA across availability zones. Use Karpenter for autoscaling with a **cap of 5 nodes** to prevent runaway costs. [Source: performance]

---

## 5. Developer Interface <a name="5-developer-interface"></a>

### 5.1 What Developers Write

```yaml
# A complete developer-facing claim for a PostgreSQL database
apiVersion: idp.example.com/v1alpha1
kind: PostgresDatabase
metadata:
  name: orders-db
  namespace: team-alpha
spec:
  version: "15"           # PostgreSQL version
  size: medium             # small | medium | large (platform-defined)
  purpose: "Order service primary datastore"
```

**That's it.** 6 lines of meaningful configuration. The developer specifies what they need (PostgreSQL), what version, a t-shirt size, and a purpose string for audit.

### 5.2 What Developers Do NOT Write

The Composition Function automatically handles:

| Parameter | Dev/Small | Staging/Medium | Prod/Large |
|---|---|---|---|
| Instance class | db.t4g.micro | db.t4g.medium | db.r6g.xlarge |
| Storage | 20 GB gp3 | 50 GB gp3 | 200 GB io2 |
| Multi-AZ | false | false | true |
| Backup retention | 1 day | 7 days | 35 days |
| Encryption at rest | AES-256 (AWS-managed key) | AES-256 (AWS-managed key) | AES-256 (customer-managed KMS) |
| Encryption in transit | TLS required | TLS required | TLS required |
| Deletion protection | false | true | true |
| Performance Insights | off | off | on |
| Monitoring interval | 0 | 60s | 5s |
| Max connections | 50 | 200 | 1000 |
| Public access | **false (hardcoded)** | **false (hardcoded)** | **false (hardcoded)** |
| Audit logging | enabled | enabled | enabled |
| IAM auth | enabled | enabled | enabled |
| Network isolation | private subnet | private subnet | private subnet |
| Tags | auto-injected | auto-injected | auto-injected |

### 5.3 How Developers Get Connection Details

```yaml
# Automatically created by the platform in the team's namespace
apiVersion: v1
kind: Secret
metadata:
  name: orders-db-connection
  namespace: team-alpha
data:
  host: <base64>
  port: <base64>
  username: <base64>
  password: <base64>
  database: <base64>
  connectionString: <base64>
```

Developers reference in pod specs:
```yaml
envFrom:
  - secretRef:
      name: orders-db-connection
```

For non-Kubernetes consumers, ESO mirrors secrets to AWS Secrets Manager under: `platform/{environment}/{team}/{resource-name}`.

### 5.4 The Debugging Experience — The Abstraction Tax [Source: critical-review]

**Happy path:** Developer pushes Claim, waits 5–10 minutes, database appears. Connection secret populated.

**Unhappy path (20–30% of the time in early adoption):**

1. Developer pushes Claim. Nothing happens for 10 minutes.
2. Developer asks in Slack: "Is the platform broken?"
3. Platform engineer runs `kubectl describe postgresdb orders-db -n team-alpha`
4. Status shows cryptic: `conditions: [{type: Ready, status: False, reason: ReconcileError, message: "cannot compose resources"}]`
5. Platform engineer traces XR → MR hierarchy to find that AWS rejected the instance type for the selected AZ
6. Total resolution time: 30–90 minutes

**The abstraction paradox:** The more you abstract away, the more dependent developers become on the platform team for debugging. At 50+ developers, this creates an unsustainable support bottleneck.

### 5.5 Required Developer Experience Mitigations

- **Status CLI tool:** `platform status <claim-name>` traverses XR → MR hierarchy and presents human-readable status. Budget 2–4 weeks. [Source: critical-review]
- **Slack notifications:** When a Claim fails, notify the developer with plain-English error + top 3 likely causes. Requires event watcher + message translation.
- **Self-service debugging docs:** Runbooks for the top 10 provisioning failures, written for developers (not platform engineers).
- **Escalation SLA:** P1 (prod): 15 min response. P2 (staging/dev): 1 hr. P3 (degraded): next business day.

### 5.6 Designing the Abstraction Layer for Extensibility [Source: maintainability]

**The core maintainability question: How does adding a new resource type take hours, not weeks?**

Each new resource type requires exactly three artifacts:

1. **XRD** — Developer-facing API schema
2. **Composition** — Wires XRD to composition function and managed resources
3. **Composition Function** — Logic for environment-aware defaults, security injection, provider mapping

**Inside the Composition Function — Environment-Aware Sizing** [Source: maintainability]:

```python
# Composition function (Python example) — centralized size mapping
SIZE_MAP = {
    "dev": {
        "small":  {"instanceClass": "db.t4g.micro",  "storage": 20,  "multiAZ": False},
        "medium": {"instanceClass": "db.t4g.small",  "storage": 50,  "multiAZ": False},
        "large":  {"instanceClass": "db.t4g.medium", "storage": 100, "multiAZ": False},
    },
    "staging": {
        "small":  {"instanceClass": "db.t4g.small",   "storage": 50,  "multiAZ": False},
        "medium": {"instanceClass": "db.r6g.large",   "storage": 200, "multiAZ": False},
        "large":  {"instanceClass": "db.r6g.xlarge",  "storage": 500, "multiAZ": True},
    },
    "production": {
        "small":  {"instanceClass": "db.r6g.large",   "storage": 100, "multiAZ": True},
        "medium": {"instanceClass": "db.r6g.xlarge",  "storage": 500, "multiAZ": True},
        "large":  {"instanceClass": "db.r6g.2xlarge", "storage": 1000,"multiAZ": True},
    },
}

# Security controls injected unconditionally — not configurable by developers
SECURITY_DEFAULTS = {
    "storageEncrypted": True,
    "publiclyAccessible": False,
    "iamDatabaseAuthentication": True,
    "enablePerformanceInsights": lambda env: env == "production",
    "deletionProtection": lambda env: env in ("staging", "production"),
}
```

This shared library is reused across all resource types, so adding ElastiCache after RDS means adding a new `SIZE_MAP` entry and reusing `SECURITY_DEFAULTS`.

**Template directory:**

```
new-resource-type/
├── xrd.yaml                    # API definition (v1alpha1)
├── composition.yaml            # Wires XRD to function
├── function/                   # Composition function (Go or Python)
│   ├── main.go
│   ├── fn_test.go              # Unit tests
│   └── Dockerfile
├── examples/
│   ├── claim-dev.yaml
│   ├── claim-staging.yaml
│   └── claim-production.yaml
├── tests/
│   ├── render-dev.yaml         # crossplane render test fixtures
│   ├── render-prod.yaml
│   └── expected/               # Expected outputs for assertion
└── README.md
```

**Process for adding a resource type:**
1. Copy template directory
2. Define XRD schema (developer-facing fields only)
3. Implement composition function (reuse shared libraries for env mapping, security, tagging)
4. Write render tests (`crossplane render` + diff against expected output)
5. Write Kyverno test cases for policy compliance
6. PR → CI validates → merge → Argo CD deploys

**Target time: 4–8 hours** for a resource similar to existing ones.

### 5.7 API Versioning Strategy [Source: maintainability]

```
v1alpha1 (initial release)
  │  Additive-only changes (new optional fields)
  │  No removal of fields, no semantic changes
  ▼
v1beta1 (after 2+ months production use by 3+ teams)
  │  Schema frozen. Only bug fixes.
  │  3-month support overlap with v1alpha1.
  ▼
v1 (after 3+ months at v1beta1 with no schema changes)
     Stable. Breaking changes require new XRD.
```

**Critical Crossplane limitation:** No conversion webhook support for XRDs. All versions must have compatible schemas ("None" conversion strategy). New optional fields are safe; removed/renamed fields require a new XRD. This is the most important maintainability constraint — design schemas carefully upfront. [Source: maintainability]

---

## 6. Security and Compliance — SOC2 Type II Controls <a name="6-security-and-compliance"></a>

### 6.1 Core Principle: Security Embedded in Abstractions

**Security is the platform's job, not the developer's.** The Composition doesn't expose an `encryption: false` option. There is no `publiclyAccessible` field in the XRD. Developers cannot opt out of security — they can only choose *what* to provision, not *how* it is secured. [Source: security]

### 6.2 SOC2 Control Mapping

| SOC2 Criterion | Control | Implementation | Evidence |
|---|---|---|---|
| **CC6.1** Logical Access | RBAC + Namespace isolation | K8s RBAC per namespace, Argo CD SSO via corporate IdP, Crossplane claims scoped to namespace | RBAC configs, SSO logs |
| **CC6.1** Encryption at Rest | KMS encryption on all stateful resources | Hardcoded in Compositions: `storageEncrypted: true` + per-env KMS key. Kyverno validates as safety net | Composition source in Git, PolicyReports |
| **CC6.3** Access Revocation | SSO + automated deprovisioning | Argo CD SSO via Dex → corporate IdP. Namespace access tied to team membership | SSO config, deprovisioning logs |
| **CC6.5** Data Protection | Automated backups + deletion protection | Compositions enforce backup retention per env (1/7/35 days). Prod: `deletionProtection: true` | Composition configs in Git |
| **CC6.6** Network Isolation | Private subnets + no public access | 3-layer defense: Composition hardcodes `publiclyAccessible: false` + Kyverno validates + AWS SCPs deny public creation | Network configs, PolicyReports, SCP |
| **CC6.7** Encryption in Transit | TLS everywhere | Compositions set `requireSSL: true`. Kyverno validates. cert-manager for internal TLS | Parameter groups, PolicyReports |
| **CC7.1** Monitoring | Prometheus + Falco + CloudWatch + GuardDuty | Infrastructure metrics, provisioning events, policy violations, runtime anomalies, unauthorized API call detection | Dashboards, alert history, GuardDuty findings |
| **CC7.2** Incident Detection | Falco + ArgoCD drift + GuardDuty | Runtime syscall monitoring, GitOps drift detection, AWS anomaly detection | Alert logs, incident records |
| **CC8.1** Change Management | GitOps audit trail | ALL changes through Git PRs. Branch protection + required reviews. ArgoCD sync logs | Git history, sync logs, K8s audit logs |
| **A1.1** Availability | Multi-AZ for production | Composition: `multiAZ: true` when env=prod | Composition configs, availability metrics |
| **A1.2** Backup & Recovery | Automated backups with tested restores | Compositions enforce retention. Quarterly restore testing documented | Backup configs, restore test results |

### 6.3 Three-Layer Public Access Prevention [Source: security]

**Layer 1 — Composition (primary enforcement):**
```yaml
# In every Composition — developers never see this
publiclyAccessible: false
subnetGroupName: private-subnet-group
```

**Layer 2 — Kyverno validation (safety net):**
```yaml
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata:
  name: deny-public-resources
spec:
  validationFailureAction: Enforce
  rules:
    - name: no-public-rds
      match:
        resources:
          kinds:
            - rds.aws.upbound.io/v1beta1/Instance
      validate:
        message: "Public databases are prohibited. All databases must be in private subnets."
        deny:
          conditions:
            - key: "{{ request.object.spec.forProvider.publiclyAccessible }}"
              operator: Equals
              value: true
    - name: no-public-s3
      match:
        resources:
          kinds:
            - s3.aws.upbound.io/v1beta1/Bucket
      validate:
        message: "S3 buckets must block public access"
        pattern:
          spec:
            forProvider:
              blockPublicAcls: true
              blockPublicPolicy: true
```

**Layer 3 — AWS Service Control Policies (organization-level):**
- SCP denies `rds:CreateDBInstance` with `PubliclyAccessible=true`
- SCP denies `s3:PutBucketPolicy` with public principal
- Catches anything that bypasses Kubernetes entirely (console, CLI)

**Layer 4 — AWS Config rules** detect and auto-remediate any public resources that somehow exist despite Layers 1–3. [Source: security]

### 6.4 Encryption Strategy

**At rest — enforced in Compositions (developers cannot disable):**

```yaml
# Inside Composition (platform team only) — encryption hardcoded
- name: rds-instance
  base:
    apiVersion: rds.aws.upbound.io/v1beta1
    kind: Instance
    spec:
      forProvider:
        storageEncrypted: true
        kmsKeyId: ""  # Patched per-environment from ProviderConfig
```

Per-environment KMS keys:
- Dev/staging: AWS-managed key (cost-effective)
- Production: Customer-managed KMS key (dedicated, with automatic annual rotation)

**Kyverno safety net — `require-encryption-at-rest` policy** (Priority #1 in Kyverno library) [Source: security]:

```yaml
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata:
  name: require-encryption-at-rest
spec:
  validationFailureAction: Enforce
  rules:
    - name: rds-must-be-encrypted
      match:
        resources:
          kinds:
            - rds.aws.upbound.io/v1beta1/Instance
      validate:
        message: "All RDS instances must have encryption at rest enabled"
        pattern:
          spec:
            forProvider:
              storageEncrypted: true
    - name: elasticache-must-be-encrypted
      match:
        resources:
          kinds:
            - elasticache.aws.upbound.io/v1beta1/ReplicationGroup
      validate:
        message: "All ElastiCache clusters must have encryption enabled"
        pattern:
          spec:
            forProvider:
              atRestEncryptionEnabled: true
              transitEncryptionEnabled: true
```

**In transit:**
- Database connections: TLS enforced via parameter group `require_ssl` (hardcoded)
- Cache connections: `transitEncryptionEnabled: true` (hardcoded)
- S3: Bucket policy denies non-HTTPS (hardcoded)
- Internal cluster: mTLS optional (service mesh, not required for SOC2)

**Secrets:**
- Connection passwords generated by Crossplane, stored in Kubernetes Secrets
- etcd encrypted at rest; mirrored to AWS Secrets Manager via ESO
- No plaintext secrets in Git ever

**Rotation strategy:**
- Workload identity tokens: Auto-rotated by cloud provider (transparent)
- Database passwords: 90-day rotation in Secrets Manager; ESO refreshes every 5 min (prod)
- KMS keys: Annual automatic rotation (AWS-managed)
- TLS certificates: cert-manager, 60-day rotation

### 6.5 Input Validation — Preventing Injection [Source: security]

**Layer 1 — XRD OpenAPI validation (schema-level):**
```yaml
openAPIV3Schema:
  properties:
    spec:
      properties:
        engine:
          type: string
          enum: ["postgresql", "mysql", "mariadb"]  # Allowlist only
        version:
          type: string
          pattern: "^[0-9]+\\.[0-9]+$"             # Strict regex
        size:
          type: string
          enum: ["small", "medium", "large"]        # No freeform input
        name:
          type: string
          maxLength: 40
          pattern: "^[a-z][a-z0-9-]*$"             # Alphanumeric + hyphens only
```

**Layer 2 — Kyverno semantic validation** (team label required, safe naming).

**Layer 3 — Composition parameterization** — Developers never write raw cloud parameters; Compositions use controlled mappings:
```yaml
transforms:
  - type: map
    map:
      postgresql: postgres  # Controlled mapping, not passthrough
      mysql: mysql
```

**Layer 4 — Kubernetes API server** validates all resources against CRD schemas.

### 6.6 Access Control Model

```
Platform Admin (15 people):
  ├── Full access to management cluster
  ├── Crossplane Composition management
  ├── Kyverno policy management
  ├── Can sync Argo CD apps to any environment
  └── Cannot bypass policy (Kyverno runs as webhook)

Team Lead (per application team):
  ├── Approve PRs for staging/prod promotion
  ├── Create/delete Claims in team namespace
  ├── Read connection secrets in team namespace
  └── View cost reports for team

Developer (50+ people):
  ├── Create Claims in team namespace (via Git only)
  ├── Read connection secrets in team namespace
  ├── Optional: read-only kubectl for status checking
  ├── No direct cluster write access
  ├── No cross-namespace access
  └── No Composition or policy modification

Auditor (read-only):
  ├── Read-only access to all resources
  ├── View audit logs, PolicyReports
  └── Cannot modify anything

CI/CD Service Accounts:
  └── Read connection secrets in team namespaces only
```

Production claims require PR approval by both team lead AND platform engineer (branch protection + Argo CD sync windows).

**SOC2 risk:** "All changes through Git" is the ideal. In practice, platform engineers will `kubectl apply` during debugging. Every such action is a potential finding unless documented as an authorized emergency procedure. [Source: critical-review]

### 6.7 Audit Trail — Five-System Chain [Source: security]

| Stage | System | What's Logged | Retention |
|---|---|---|---|
| 1. Developer request | **GitHub** | PR author, reviewers, approval, diff | Indefinite (Git history) |
| 2. CI validation | **GitHub Actions** | Policy check results, schema validation | 90 days |
| 3. GitOps sync | **Argo CD** | Sync initiator, source commit, target, status | 1 year (→ Loki) |
| 4. Admission control | **K8s Audit Log** | Resource creation, webhook actions, decisions | 1 year (S3 immutable) |
| 5. Cloud provisioning | **AWS CloudTrail** | API calls, resource ARNs, timestamps | 1 year (S3 immutable) |

**Immutable storage:** Audit logs in S3 use Object Lock (WORM compliance). No one can delete or modify them. [Source: security]

**Additional AWS detection services:**
- **GuardDuty:** Detects unauthorized API calls from unexpected sources, compromised credentials, and anomalous behavior. Alerts route through Alertmanager → PagerDuty. [Source: security]
- **AWS Config:** Conformance packs for SOC2 detect and auto-remediate configuration drift on cloud resources outside the platform's control. [Source: security]

**SOC2 auditor can trace any resource from developer intent to cloud reality:**
1. "Who requested this database?" → Git PR author + approver
2. "Was it reviewed?" → PR approval + CI policy check log
3. "When was it deployed?" → Argo CD sync event timestamp
4. "Did it pass security checks?" → Kyverno PolicyReport
5. "What was actually created in AWS?" → CloudTrail event with Crossplane role ARN

### 6.8 Kyverno Policy Library (Priority Order for SOC2) [Source: security]

1. `require-encryption-at-rest` — Block unencrypted stateful resources (CC6.1)
2. `deny-public-resources` — Block publicly accessible databases, caches, buckets (CC6.6)
3. `require-resource-tags` — Enforce mandatory compliance tags (CC7.1)
4. `enforce-environment-sizing` — Prevent prod-sized resources in dev (cost + security)
5. `generate-default-deny-networkpolicy` — Auto-create network isolation per namespace (CC6.6)
6. `restrict-cross-namespace-refs` — Prevent cross-team resource access (CC6.1)
7. `validate-resource-names` — Input sanitization (security hygiene)
8. `require-backup-configuration` — Enforce automated backups (A1.2)
9. `require-deletion-protection-prod` — Prevent accidental production deletion (CC6.5)
10. `enforce-tls-connections` — Require TLS for all connections (CC6.7)

---

## 7. Migration Strategy for 200+ Terraform Resources <a name="7-migration-strategy"></a>

### 7.1 The Fundamental Problem [Source: critical-review]

200+ Terraform-managed resources have state in S3 + DynamoDB. When Crossplane adopts these resources, **who owns the state?**

**Scenario that causes an outage:**
1. Import an RDS instance into Crossplane
2. Crossplane detects "drift" (parameter differs from Composition spec)
3. Crossplane "corrects" the drift by modifying the RDS instance
4. RDS restarts during parameter group change → unexpected downtime

This is not hypothetical. Crossplane's reconciliation loop attempts to make reality match spec. If the Composition doesn't perfectly match every existing parameter, Crossplane will "fix" it.

### 7.2 Pre-Migration Security Remediation [Source: security]

**Before importing any resource, remediate SOC2-critical gaps (Weeks 1–2):**
1. Run AWS Config conformance pack for SOC2
2. Enable encryption at rest on all unencrypted databases (requires maintenance window for RDS)
3. Remove all public accessibility flags
4. Enable audit logging (CloudTrail, RDS audit logs) on all resources
5. Enable automated backups where missing
6. Rotate static credentials older than 90 days

This is critical for SOC2 regardless of migration status.

### 7.3 Migration Approach: Observe-Only First (Lowest Risk)

**Phase 1: Observe-Only Import (Weeks 3–6)**

```yaml
apiVersion: rds.aws.crossplane.io/v1alpha1
kind: Instance
metadata:
  name: orders-db-imported
  annotations:
    crossplane.io/external-name: "orders-db-prod-abc123"
spec:
  managementPolicies: ["Observe"]
  forProvider:
    region: us-east-1
  providerConfigRef:
    name: aws-provider
```

- Crossplane reads state but makes NO changes. Terraform remains source of truth.
- Validates provider connectivity and IAM permissions
- Performance impact: +500MB memory + 0.5 CPU cores for read-only reconciliation [Source: performance]
- **Zero production impact**

**Phase 2: Migrate Stateless Resources (Weeks 7–10)**

Start with S3 buckets, IAM roles, security groups (~80 resources):
1. Create native Crossplane managed resource with `managementPolicies: ["Observe"]`
2. Verify observed state matches exactly
3. Switch to `managementPolicies: ["*"]` (full management)
4. Remove from Terraform state: `terraform state rm`
5. Delete the provider-terraform Workspace resource
- **Batch size:** 10–20 resources per week [Source: performance]

**Phase 3: Migrate Stateful Resources (Weeks 11–18)**

Databases, ElastiCache clusters (~120 resources):
- Same process but with additional safeguards:
  - Enable deletion protection before migration
  - Take manual snapshots before each batch
  - Migrate during maintenance windows
  - Verify connection strings remain unchanged
- **Batch size:** 5–10 resources per week
- **Extended observation:** 4+ weeks per critical resource before switching to full management [Source: critical-review]

**Phase 4: Decommission and Long Tail (Week 19+)**

- Remove all Workspace resources, uninstall provider-terraform
- Reclaim ~1Gi memory + 0.5 CPU cores
- Remaining resources migrated opportunistically
- Terraform access maintained for emergency rollback for 3+ months [Source: critical-review]

### 7.4 Performance Impact During Migration [Source: performance]

| Phase | Native MRs | TF Provider MRs | Est. CPU | Est. Memory |
|---|---|---|---|---|
| Start (Week 3) | 0 | 200 | 3.0 cores | 5.5Gi |
| Mid (Week 10) | 100 | 100 | 3.5 cores | 5.0Gi |
| End (Week 18) | 200 | 0 | 2.5 cores | 4.5Gi |

`provider-terraform` is heavier per-resource than native providers (runs `terraform plan` on each reconciliation). Budget **500m CPU + 1Gi memory** per 50 TF-managed resources.

### 7.5 State Conflict Prevention [Source: critical-review]

**Hard rules:**
1. A resource is managed by Terraform XOR Crossplane, NEVER both simultaneously
2. A `migration-owner` label on each resource tracks ownership
3. Terraform runs include a check: if `migration_owner == "crossplane"`, skip the resource
4. Crossplane Compositions include annotation tracking migration source
5. Weekly reconciliation report compares Terraform state and Crossplane state to detect overlaps

### 7.6 Rollback Plan

For each migrated resource:
1. Terraform state file backed up (not deleted) with versioning
2. Terraform code preserved in `deprecated/` directory
3. Rollback: re-import into Terraform state, run `terraform plan` to verify, set Crossplane management policy back to Observe
4. Maximum 2-hour rollback window (tested in staging first) [Source: performance]
5. Cloud resource snapshot (RDS snapshot, ElastiCache backup) taken pre-migration

### 7.7 Using provider-terraform for Complex Modules [Source: maintainability]

For Terraform modules too complex to rewrite immediately (e.g., VPC with dozens of resources):

```yaml
apiVersion: tf.crossplane.io/v1alpha1
kind: Workspace
metadata:
  name: legacy-vpc
spec:
  forProvider:
    source: Remote
    module: "git::https://github.com/org/terraform-modules//vpc?ref=v2.1.0"
    vars:
      - key: vpc_name
        value: production-vpc
```

**Important:** `provider-terraform` is frozen at Terraform 1.5.7 (pre-BSL). For long-term, plan to use `provider-opentofu` or migrate to native Crossplane providers. This is a **bridge**, not a destination.

---

## 8. Cost Management <a name="8-cost-management"></a>

### 8.1 Environment-Tier Sizing Enforcement (Kyverno)

```yaml
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata:
  name: enforce-environment-sizing
spec:
  validationFailureAction: Enforce
  rules:
  - name: dev-sizing
    match:
      resources:
        kinds: ["PostgreSQLClaim"]
        namespaces: ["*-dev"]
    validate:
      message: "Dev databases must use 'small' size. Got {{request.object.spec.size}}"
      pattern:
        spec:
          size: small
  - name: prod-requires-ha
    match:
      resources:
        kinds: ["PostgreSQLClaim"]
        namespaces: ["*-prod"]
    validate:
      message: "Production databases require high availability"
      pattern:
        spec:
          highAvailability: true
```

### 8.2 Environment Size Limits [Source: performance]

| Resource Type | Dev (Max) | Staging (Max) | Production (Max) |
|---|---|---|---|
| PostgreSQL | small (db.t4g.micro, 20GB) | medium (db.t4g.medium, 100GB) | large (db.r6g.2xlarge, 1TB) |
| Redis | small (cache.t4g.micro, 1GB) | medium (cache.r6g.large, 13GB) | large (cache.r6g.2xlarge, 52GB) |
| S3 Bucket | 10GB soft quota | 100GB soft quota | Unlimited |
| Resource count per team | 5 | 10 | 20 |

### 8.3 Cost Estimation and Budget Controls [Source: performance]

Since Infracost does not support Crossplane CRDs ([issue #937](https://github.com/infracost/infracost/issues/937)):

1. Compositions inject `platform.example.com/estimated-monthly-cost-usd` annotation based on size+environment matrix
2. Kyverno mutates claims to add this annotation automatically
3. Kyverno validates per-team monthly budget limits:
   - Dev: $500/team/month max
   - Staging: $2,000/team/month max
   - Production: $10,000/team/month max (alerts at $7,500)
4. Lightweight controller aggregates claimed costs per team → Prometheus metric

### 8.4 Cost Visibility Architecture

```
OpenCost (in-cluster workload costs)
  + AWS Cost Explorer API (Crossplane-provisioned resources via tags)
  + Custom cost attribution via mandatory tags
  ──────────────────────────────────────────────────
  = Unified cost dashboard per team/environment (Grafana)
```

**Mandatory tags** (enforced by Composition + Kyverno):
- `team`, `environment`, `service`, `cost-center`, `managed-by: crossplane`

### 8.5 Automatic Dev Environment Cleanup [Source: performance]

CronJob runs daily:
- Identifies dev resources older than 7 days with no recent connections
- After 14 days of inactivity: RDS stopped, ElastiCache snapshot + delete
- Developers can re-provision in minutes

### 8.6 S3 Storage Lifecycle (Cost Optimization) [Source: performance]

Applied automatically by Crossplane Compositions:

**Production:** STANDARD → STANDARD_IA (30d, 40% cheaper) → GLACIER_IR (90d, 68% cheaper) → DEEP_ARCHIVE (365d, 95% cheaper). Non-current versions expire after 90d.

**Staging:** STANDARD → STANDARD_IA (30d). Non-current versions expire after 30d.

**Dev:** STANDARD only. Objects expire after 30 days (configurable override).

### 8.7 The Hidden Cost: Running the Platform Itself [Source: critical-review]

| Component | Monthly Cost Estimate |
|-----------|----------------------|
| EKS management cluster (3x m6i.2xlarge, migration phase) | ~$830 |
| EKS management cluster (3x m6i.xlarge, steady-state) | ~$415 |
| Monitoring stack storage | ~$100 |
| Velero backup storage | ~$70 |
| Platform team salaries (15 people × $200K–360K/yr) | **$250K–$450K/mo** |

**The real cost is people, not infrastructure.** Infrastructure costs are a rounding error. If this platform saves each of 50 developers 2 hours/week, that's $30K/month in productivity gains. The platform needs to save significantly MORE than that to justify 15 full-time engineers.

**Staffing challenge:** Does this need 15 people? A well-designed platform might need 8–10 for initial build and 4–6 for steady-state. Consider whether some team members should transition to other roles after the build phase. [Source: critical-review]

---

## 9. Operational Model <a name="9-operational-model"></a>

### 9.1 Platform Team Structure (15 people) [Source: maintainability]

| Role | Count | Responsibilities |
|------|-------|-----------------|
| Platform Lead | 1 | Architecture, roadmap, stakeholder management |
| Core Platform Engineers | 4 | XRDs, compositions, functions, provider management |
| GitOps/CI Engineers | 2 | Argo CD, GitHub Actions, promotion workflows |
| Security/Compliance Engineers | 2 | Kyverno/OPA policies, SOC2, audit, ESO config |
| Reliability Engineers | 3 | Monitoring, alerting, incident response, capacity |
| Developer Experience Engineers | 2 | CLI tools, documentation, onboarding, feedback loops |
| Migration Engineer | 1 | Terraform migration (transitions to core after) |

### 9.2 On-Call Model

```
Primary on-call: 1 platform engineer (weekly rotation)
Secondary on-call: 1 backup

Escalation:
  P1 (production provisioning broken): Page primary → 15min response
  P2 (staging/dev broken): Page primary → 1hr response
  P3 (degraded but functional): Next business day
```

With 15 people: 1-week primary + 1-week secondary = each person on primary every ~15 weeks (sustainable). With right-sized team of 6–8, each person on primary every 6–8 weeks (borderline). [Source: critical-review]

### 9.3 Monitoring and Alerting

**Critical Alerts (page on-call):**

| Metric | Alert Threshold | Source |
|---|---|---|
| Crossplane controller not running | 0 ready pods | Prometheus |
| ArgoCD sync failures | > 5 minutes | ArgoCD metrics |
| Kyverno webhook failures | Any timeout | Kyverno metrics |
| Vault/SecretsManager unreachable | ESO sync failure | ESO metrics |
| Provider authentication failures | Any | Provider logs |
| Runtime anomaly | Container escape, privilege escalation | Falco |
| Audit log gap | Missing CloudTrail events | CloudWatch |
| Unauthorized API call | IAM role from unexpected source | GuardDuty |

**Warning Alerts (Slack):**

| Metric | Threshold |
|---|---|
| Reconciliation time | > 10 minutes |
| Resource drift detected | > 10/hour |
| Certificate expiry | < 7 days |
| Team cost approaching budget | > 80% |
| Kyverno policy violations | > 20/hour (education needed) |

**Provisioning SLAs** [Source: performance]:

| Metric | Target |
|---|---|
| Claim acceptance (admission + sync) | < 60 seconds |
| S3/networking provisioning | < 3 minutes |
| Cache provisioning (ElastiCache) | < 15 minutes |
| Database provisioning (RDS) | < 45 minutes |
| Drift detection | < 10 minutes |
| Drift remediation | < 2 minutes |

### 9.4 Platform Change Testing Pipeline [Source: maintainability]

All platform changes (XRDs, Compositions, policies) follow this CI/CD flow:

```
PR to platform-control-plane repo
  │
  ├─→ Lint (yamllint, kubeval)
  ├─→ Schema validation (crossplane beta validate)
  ├─→ Render tests (crossplane render + diff against expected)
  ├─→ Kyverno policy tests (kyverno test)
  ├─→ Unit tests for composition functions (go test / pytest)
  │
  ├─→ Deploy to dev cluster (ephemeral or long-lived)
  │   ├─→ Apply XRDs, Compositions, Policies
  │   ├─→ Create sample claims
  │   ├─→ Wait for Ready
  │   ├─→ Verify managed resources match expectations
  │   └─→ Tear down sample claims
  │
  ├─→ Deploy to staging cluster
  │   └─→ Same verification against real cloud resources
  │
  └─→ Merge → Argo CD syncs to production
```

The platform team eats its own dogfood — platform changes follow the **same GitOps promotion flow** as application infrastructure.

### 9.5 Upgrade Lifecycle [Source: maintainability]

| Tool | Release Frequency | Upgrade Effort | Strategy |
|------|-------------------|----------------|----------|
| Crossplane | Every 3–4 months | 2–4 days | Quarterly, one minor at a time |
| AWS Provider Family | Monthly | 1–2 days | Per-service upgrades (limited blast radius) |
| ArgoCD | Every 3–4 months | 1–2 days | Quarterly, staging first |
| Kyverno | Every 3–4 months | 1 day | Preflight checks built-in |
| ESO | Every 2–3 months | 0.5–1 day | One minor at a time |
| Kubernetes (EKS) | Every 4 months | 2–5 days | Managed upgrades |

**Total annual upgrade burden:** ~40–60 engineer-days. [Source: critical-review]

**Upgrade safeguards:**
- Pin all versions in Git (Helm charts, provider packages)
- Renovate Bot for automated upgrade PRs with changelog diffs [Source: maintainability]
- Staging-first upgrades with 1-week bake time
- Provider revisions allow instant rollback (change package version)

### 9.6 Diagnostic Path: When a Resource Fails [Source: maintainability]

```
1. Developer reports: "My database is stuck in 'Provisioning'"

2. Check claim status:
   kubectl describe postgresdb orders-db -n team-alpha
   → Conditions and Events

3. Check composite resource (XR):
   kubectl get composite -l crossplane.io/claim-name=orders-db
   kubectl describe <xr-name>

4. Check managed resources:
   kubectl get managed -l crossplane.io/claim-name=orders-db
   kubectl describe <managed-resource>
   → "Synced" and "Ready" conditions
   → Events show cloud API errors

5. Check provider logs:
   kubectl logs -n crossplane-system deployment/provider-aws-rds
   → Common: IAM denied, quota exceeded, invalid parameter

6. Check composition function logs:
   kubectl logs -n crossplane-system deployment/function-<name>

7. Remediate:
   → Fix cloud-side issue (IAM, quota) → Crossplane auto-retries
   → Fix composition bug → PR → merge → ArgoCD syncs → auto-retries
   → Fix claim spec → developer updates claim → reconciliation restarts
```

### 9.7 Platform Self-Monitoring [Source: maintainability]

1. **Argo CD manages itself** — App-of-apps pattern for management cluster components
2. **Kyverno policies on platform namespace** — Validate platform components match expected configs
3. **Helm version pinning** — All components via Helm with exact version pins in Git
4. **Renovate Bot** — Automated PRs for dependency updates
5. **Drift detection alerts** — ArgoCD `OutOfSync` for platform components triggers PagerDuty

---

## 10. Implementation Sequence <a name="10-implementation-sequence"></a>

### Phase 0: SOC2 Compliance Track (Weeks 1–8) — 5 engineers dedicated

**Goal:** Satisfy SOC2 auditor using existing Terraform + manual controls.

**Note:** This is an ambitious scope for 5 engineers. The 2 security/compliance engineers from the platform team (Section 9.1) assist with technical remediation tasks (CloudTrail, encryption, audit logging) while the dedicated 5 focus on documentation, process, and compliance automation. [Source: critical-review]

| Week | Deliverable |
|------|------------|
| 1–2 | Gap analysis of existing infrastructure. Enable CloudTrail, K8s audit logs. Remediate unencrypted databases (maintenance windows required). Document existing controls. Set up compliance automation (Vanta/Drata). |
| 3–4 | Implement missing manual controls. Access review documentation. Incident response procedures. Vendor management records. Security awareness training. |
| 5–6 | Automated evidence collection running. SOC2 dry run with mock auditor. Address gaps. |
| 7–8 | SOC2 evidence package finalized. Begin observation period with existing controls. |

### Phase 1: Platform Foundation (Weeks 1–3) — 10 engineers (parallel with Phase 0)

| Week | Deliverable | People |
|------|------------|--------|
| 1 | EKS management cluster (3x m6i.2xlarge, 3 AZs) | 2 |
| 1 | Argo CD v3.x installed, SSO configured, app-of-apps pattern | 2 |
| 1 | Crossplane v2.2 + provider-family-aws installed | 2 |
| 1 | Kyverno 1.16 + baseline security policies (encryption, no-public) | 1 |
| 1 | ESO + AWS Secrets Manager SecretStore configured | 1 |
| 1 | Monitoring stack (Prometheus, Grafana, Loki, Falco) | 2 |
| 2 | First XRD: `PostgresDatabase` (v1alpha1) + composition function | 3 |
| 2 | Environment overlays (dev/staging/prod) with Kustomize | 1 |
| 2 | CI pipeline: `crossplane beta validate` + `crossplane render` + `kyverno test` | 2 |
| 2 | K8s audit logging → S3 (immutable, Object Lock) | 1 |
| 2 | Git repo structure (platform-control-plane/ + app-team-infra/) | 1 |
| 3 | E2E test: claim → provisioned RDS → connection secret → Slack notification | 3 |
| 3 | SOC2 Kyverno policies (all 10 from priority list) | 2 |
| 3 | Developer documentation + onboarding guide | 2 |
| 3 | On-call setup, runbooks, alerting rules | 1 |
| 3 | `platform status` CLI tool (skeleton) | 2 |

**Milestone:** One app team can provision a PostgreSQL database via GitOps with automatic encryption, audit trail, and Slack notification.

### Phase 2: Expand Resources + Begin Migration (Weeks 4–6) — 12 engineers

| Week | Deliverable | People |
|------|------------|--------|
| 4 | `RedisCache` XRD + Composition (all tiers) | 2 |
| 4 | `ObjectStorage` (S3) XRD + Composition | 2 |
| 4 | Terraform inventory + classification (200+ resources by tier) | 1 |
| 4 | Begin Observe-only import of Tier 1 resources | 2 |
| 4 | Cost management: OpenCost, tagging policies, budget alerts | 2 |
| 4 | Onboard 2 more app teams | 2 |
| 4 | Complete `platform status` CLI tool | 1 |
| 5 | `NetworkEndpoint` XRD (VPC Endpoint / PrivateLink) | 2 |
| 5 | Migrate Tier 1 stateless resources (80 resources, Observe → full) | 2 |
| 5 | Multi-environment promotion workflow validated E2E | 2 |
| 5 | Cost visibility Grafana dashboard per team | 1 |
| 5 | Additional Kyverno policies from SOC2 gap analysis | 2 |
| 5 | Platform change testing pipeline operational | 2 |
| 5 | Pen-test the platform (input injection, RBAC bypass) [Source: security] | 1 |
| 6 | Begin Tier 2 migration (dev/staging databases) | 3 |
| 6 | Onboard remaining app teams (batch) | 2 |
| 6 | Break-glass runbook tested (manual provisioning when platform is down) | 1 |
| 6 | Incident response drill | 1 |
| 6 | Dev auto-cleanup CronJob + pre-warmed resource pools | 2 |
| 6 | Refinements and bug fixes from early adoption | 3 |

**Milestone:** 4 resource types available. 50% of teams onboarded. Tier 1 migration complete.

### Phase 3: Production Migration + Maturity (Weeks 7–12) — 15 engineers

| Week | Deliverable | People |
|------|------------|--------|
| 7–8 | Begin Tier 2 stateful migration (dev/staging databases) | 4 |
| 7–8 | All app teams onboarded | 2 |
| 7–8 | XRD API review — promote stable APIs to v1beta1 | 2 |
| 7–8 | Platform hardening based on operational experience | 3 |
| 7–8 | Developer satisfaction survey + iteration | 2 |
| 7–8 | Tabletop security incident exercise [Source: security] | 2 |
| 9–12 | Tier 3 migration (production databases — one at a time, maintenance windows) | 4 |
| 9–12 | Performance tuning (reconciliation, API optimization) | 2 |
| 9–12 | Cost chargeback dashboards | 2 |
| 9–12 | GCP Composition design begins (proof of concept) | 3 |
| 9–12 | Advanced resource types (Kafka, MongoDB) | 4 |

**Milestone:** Full self-service IDP operational. Terraform migration substantially complete.

### Phase 4: Multi-Cloud + Portal (Months 4–6+)

| Feature | Timeline | Notes |
|---------|----------|-------|
| GCP Compositions | Month 4–6 | Same security architecture, new ProviderConfig + Compositions |
| Backstage developer portal | Month 5–6 | UI layer on top of working backend (ADR-003) |
| Azure evaluation | Month 6+ | Install when needed; accept more frequent breaking changes |
| API promotion: v1beta1 → v1 | Month 4+ | Based on stability data |
| Service mesh (mTLS) | Month 6+ | Adds complexity; start with network policies |
| Self-service namespace provisioning | Month 4+ | Start with platform-team-provisioned |

### What Gets Explicitly Deferred [Source: critical-review]

| Feature | Deferred Until | Reason |
|---------|---------------|--------|
| UI/Portal (Backstage) | Month 5+ | Backend-first; Backstage is its own 3-month project |
| Azure support | Month 6+ | GCP is already a stretch |
| Service mesh (mTLS) | Month 6+ | Massive complexity; start with network policies |
| Advanced FinOps (RI/SP analysis) | Month 4+ | OpenCost + basic tagging first |

---

## 11. Risk Register <a name="11-risk-register"></a>

| # | Risk | Likelihood | Impact | Mitigation |
|---|------|-----------|--------|------------|
| 1 | SOC2 audit fails due to insufficient observation period | **High** | **Critical** | Decouple SOC2 from IDP. Use existing Terraform + manual controls for first audit. |
| 2 | Crossplane Composition causes production modification during migration | **Medium** | **Critical** | Observe-only mode. Extended validation. Per-resource change management. |
| 3 | Developer frustration with poor error messages delays adoption | **High** | **High** | Invest in CLI tool, Slack integration, dedicated DX engineers, runbooks. |
| 4 | Platform team burnout from simultaneous build + SOC2 + migration | **High** | **High** | Dedicate 5 to SOC2, 10 to IDP. Prioritize ruthlessly. |
| 5 | ArgoCD outage blocks all provisioning | **Medium** | **High** | HA mode. Documented manual fallback. Tested quarterly. |
| 6 | Crossplane provider upgrade breaks existing resources | **Medium** | **High** | Staging-first. 1-week bake. Pinned versions. Provider revisions for rollback. |
| 7 | Multi-cloud GCP misses 6-month deadline | **High** | **Medium** | Accept 9-month timeline. Start GCP after AWS is stable. |
| 8 | Vault/SecretsManager circular dependency during cluster incident | **Low** | **Critical** | Use AWS Secrets Manager (not self-hosted Vault). Break-glass secrets outside cluster. |
| 9 | Team cannot hire/retain Crossplane expertise | **Medium** | **High** | Internal training. Consider Upbound support contract. |
| 10 | Simpler Terraform Cloud approach would have been better | **Medium** | **High** | 3-month evaluation checkpoint. Be willing to pivot. |
| 11 | XRD schema painted into a corner | **High** | **High** | Start v1alpha1. Keep schemas minimal. Breaking changes = new XRD. [Source: maintainability] |
| 12 | Crossplane provider-aws API rate limiting | **Medium** | **Medium** | Set `--max-reconcile-rate` to 5/s. Separate credentials per sub-provider. [Source: performance] |

---

## 12. Decision Records <a name="12-decision-records"></a>

### ADR-001: Crossplane over Terraform Cloud + Atlantis

**Context:** Terraform Cloud + Atlantis delivers value in weeks with the team's existing skills. Crossplane delivers value in months but provides continuous reconciliation and Kubernetes-native abstractions. [Source: critical-review]

**Decision:** Crossplane, with a 3-month evaluation checkpoint.

**Rationale:**
- Continuous reconciliation (drift auto-correction) is a hard requirement for production SOC2 compliance
- Composition functions enable security-by-default abstractions that TF modules cannot enforce as strictly
- XRDs create proper Kubernetes APIs with RBAC, validation, and status
- Provider family architecture limits blast radius

**Trade-off acknowledged:** 3–6 month delay in developer self-service compared to Terraform Cloud. Mitigated by aggressive Phase 1 (3-week E2E target).

**Pivot criteria:** If at month 3, fewer than 3 teams have adopted the platform and provisioning reliability is below 80%, evaluate Terraform Cloud + Atlantis as an alternative.

### ADR-002: Kyverno (Primary) + OPA Gatekeeper (Complex Logic)

**Context:** Both enforce policies on Kubernetes resources.

**Decision:** Kyverno primary, OPA Gatekeeper for complex cross-resource validation only.

**Rationale:**
- Kyverno mutation support is critical for "developers don't configure security" model
- YAML-based policies match team's existing skills
- Generate policies auto-create NetworkPolicies
- CEL-based policies (1.16) align with Kubernetes direction
- OPA retained for Rego-expressiveness in edge cases [Source: security]

### ADR-003: Backend-First, Portal Later [Source: maintainability]

**Context:** Backstage adds developer UI but is itself a 3-month project.

**Decision:** GitOps + CLI first. Backstage in month 5+.

**Rationale:**
- Forces good API design (if YAML is painful, fix the abstraction)
- Reduces scope for 8-week SOC2 deadline
- Portal is a consumer of the API, not the API itself
- GitOps satisfies SOC2 CC8 without a portal

### ADR-004: AWS Secrets Manager over HashiCorp Vault (Initially)

**Context:** Vault provides more features but adds operational complexity and creates circular dependency risks.

**Decision:** Start with AWS Secrets Manager + ESO. Evaluate Vault at month 6+.

**Rationale:**
- AWS Secrets Manager is managed (zero operational overhead)
- Avoids Vault circular dependency during cluster incidents [Source: critical-review]
- ESO's SecretStore abstraction means switching to Vault later requires only config changes
- 15-person team already has enough new tools to learn

### ADR-005: EKS Pod Identity over IRSA [Source: security]

**Context:** Both provide workload identity for Crossplane pods.

**Decision:** EKS Pod Identity.

**Rationale:**
- Simpler credential management, less OIDC configuration
- Native cross-account support (June 2025)
- Multi-cloud extensible (same pattern: GCP Workload Identity Federation, Azure Workload Identity)
- No static credentials anywhere in the system

---

## 13. Sources <a name="13-sources"></a>

### Crossplane
- [Crossplane v2.2 Documentation](https://docs.crossplane.io/latest/)
- [Crossplane v2.2 — What's New](https://docs.crossplane.io/latest/whats-new/)
- [Crossplane v2 Upgrade Guide](https://docs.crossplane.io/latest/guides/upgrade-to-crossplane-v2/)
- [Crossplane Import Existing Resources](https://docs.crossplane.io/latest/guides/import-existing-resources/)
- [Crossplane Troubleshooting Guide](https://docs.crossplane.io/latest/guides/troubleshoot-crossplane/)
- [Crossplane CLI Command Reference](https://docs.crossplane.io/latest/cli/command-reference/)
- [Crossplane Metrics Documentation](https://docs.crossplane.io/latest/guides/metrics/)
- [Crossplane Composition Revisions](https://docs.crossplane.io/latest/composition/composition-revisions/)
- [Crossplane GitHub Issues — Error propagation #5829](https://github.com/crossplane/crossplane/issues/5829)
- [Crossplane GitHub Issues — Ugly condition messages #6247](https://github.com/crossplane/crossplane/issues/6247)
- [Provider-upjet-aws — Reconciliation pauses #887](https://github.com/crossplane-contrib/provider-upjet-aws/issues/887)
- [Crossplane Graduated CNCF](https://www.infoq.com/news/2025/11/crossplane-grad/)
- [Upbound — 100% Cloud Service Coverage](https://blog.upbound.io/cloud-service-coverage)
- [Upbound — Migrating from Terraform to Crossplane](https://blog.upbound.io/migrating-from-terraform-to-crossplane)
- [Upbound Deployment Requirements](https://docs.upbound.io/manuals/spaces/howtos/self-hosted/deployment-reqs/)
- [New Crossplane Providers — 4x Cost Savings](https://blog.crossplane.io/new-providers-for-crossplane-donated-by-upbound-bring-up-to-4x-cost-savings/)
- [Crossplane with Workload Identity](https://docs.crossplane.io/latest/guides/crossplane-with-workload-identity/)
- [XRD Conversion Support Discussion #2608](https://github.com/crossplane/crossplane/issues/2608)
- [XRD Schema Version Migration #6964](https://github.com/crossplane/crossplane/issues/6964)
- [Crossplane v2 XRD and Composition Version Management](https://tinfoilcipher.co.uk/2025/10/28/crossplane-v2-xrd-and-composition-version-management/)
- [Crossplane Rate Limiting Design](https://github.com/crossplane/crossplane/blob/main/design/one-pager-rate-limiting.md)
- [Crossplane provider-terraform](https://github.com/crossplane-contrib/provider-terraform)
- [Crossplane vs Terraform — Spacelift](https://spacelift.io/blog/crossplane-vs-terraform)

### Argo CD
- [Argo CD Auto Sync Policy](https://argo-cd.readthedocs.io/en/stable/user-guide/auto_sync/)
- [Argo CD v2.14 to 3.0 Migration](https://argo-cd.readthedocs.io/en/stable/operator-manual/upgrading/2.14-3.0/)
- [Argo CD Upgrade Overview](https://argo-cd.readthedocs.io/en/latest/operator-manual/upgrading/overview/)
- [Argo CD Security Documentation](https://argo-cd.readthedocs.io/en/stable/operator-manual/security/)
- [ArgoCD HA Mode](https://oneuptime.com/blog/post/2026-02-26-argocd-deploy-high-availability-mode/view)
- [ArgoCD Outage Prevention](https://onsitereliability.com/How-to-avoid-ArgoCD-related-outages/)
- [ArgoCD Tune Fastest Sync Times](https://oneuptime.com/blog/post/2026-02-26-argocd-tune-fastest-sync-times/view)
- [ArgoCD Optimize Resource Consumption](https://oneuptime.com/blog/post/2026-02-26-argocd-optimize-resource-consumption/view)

### Kyverno & OPA
- [Kyverno 1.16 Release](https://kyverno.io/blog/2025/11/10/announcing-kyverno-release-1.16/)
- [Kyverno Releases and Support Policy](https://kyverno.io/docs/releases/)
- [Kyverno vs OPA/Gatekeeper Comparison](https://nirmata.com/2025/02/07/kubernetes-policy-comparison-kyverno-vs-opa-gatekeeper/)
- [OPA Gatekeeper Introduction](https://open-policy-agent.github.io/gatekeeper/website/docs/)

### Secrets & Security
- [External Secrets Operator Overview](https://external-secrets.io/latest/introduction/overview/)
- [ESO Stability and Support](https://external-secrets.io/latest/introduction/stability-support/)
- [ESO Secret Rotation](https://oneuptime.com/blog/post/2026-02-09-secret-rotation-external-secrets-refresh/view)
- [External Secrets + Vault Production Issues](https://oneuptime.com/blog/post/2026-01-19-kubernetes-external-secrets-vault-integration/view)
- [Falco Documentation](https://falco.org/docs/)
- [EKS Pod Identity vs IRSA](https://www.kubeblogs.com/eks-irsa-vs-eks-pod-identity-two-ways-to-grant-application-access-to-aws-resources/)

### SOC2
- [SOC2 Audit Timeline — Secureframe](https://secureframe.com/hub/soc-2/audit-timeline)
- [SOC2 Audit Timeline — A-LIGN](https://www.a-lign.com/articles/blog-how-long-does-it-take-to-complete-soc-2-audit)
- [SOC2 Control Mapping for Kubernetes](https://oneuptime.com/blog/post/2026-02-09-soc2-control-mapping-kubernetes/view)
- [Kubernetes SOC2 Compliance — Practical Guide](https://www.plural.sh/blog/soc2-compliance-kubernetes-workloads/)
- [Building SOC2 Compliant Infrastructure with Kubernetes](https://www.harpoon.io/post/building-soc-2-compliant-infrastructure-with-kubernetes)

### Cost & Operations
- [OpenCost GitHub](https://github.com/opencost/opencost)
- [OpenCost 2025 Retrospective](https://www.cncf.io/blog/2026/01/12/opencost-reflecting-on-2025-and-looking-ahead-to-2026/)
- [Infracost Crossplane Support Issue #937](https://github.com/infracost/infracost/issues/937)
- [Kubecost vs OpenCost](https://www.apptio.com/topics/kubernetes/cost-optimization/kubecost-vs-opencost/)

### Platform Engineering
- [IDP Failure Patterns](https://platformengineering.org/blog/why-companies-fail-at-internal-developer-platforms)
- [IDP Failure Reasons — The New Stack](https://thenewstack.io/7-reasons-internal-developer-platforms-fail-so-yours-wont/)

---

## Appendix A: Resource Type Catalog (Day 1 Target)

```yaml
# PostgresDatabase — Managed PostgreSQL
apiVersion: idp.example.com/v1alpha1
kind: PostgresDatabase
spec:
  version: "15" | "16"
  size: small | medium | large
  purpose: string

# RedisCache — Managed Redis
apiVersion: idp.example.com/v1alpha1
kind: RedisCache
spec:
  version: "7"
  size: small | medium | large
  purpose: string

# ObjectStorage — S3 Bucket
apiVersion: idp.example.com/v1alpha1
kind: ObjectStorage
spec:
  access: private | public-read
  versioning: true | false
  purpose: string

# NetworkEndpoint — VPC Endpoint / PrivateLink
apiVersion: idp.example.com/v1alpha1
kind: NetworkEndpoint
spec:
  service: s3 | dynamodb | secretsmanager | rds
  purpose: string
```

## Appendix B: Backup Retention and Storage Lifecycle [Source: performance]

| Environment | Database Backup | S3 Versioning | Velero Cluster Backup | Log Retention |
|---|---|---|---|---|
| Dev | 1 day, auto-delete | Disabled | Daily, 3-day TTL | 7 days |
| Staging | 7 days | Enabled, 30-day lifecycle | Daily, 7-day TTL | 30 days |
| Production | 35 days | Enabled, 90-day lifecycle | Hourly(24h) + Daily(30d) + Weekly(90d) | 1 year |

## Appendix C: The "Boring" Alternative Evaluated [Source: critical-review]

Before committing to Crossplane, the team should have evaluated Terraform Cloud + Atlantis + OPA:

| Dimension | Crossplane IDP | Terraform Cloud + Atlantis |
|-----------|---------------|--------------------------|
| Learning curve | High (K8s + Crossplane + CRDs) | Low (team knows Terraform) |
| Continuous reconciliation | Yes (drift auto-corrected) | No (drift on next plan) |
| Multi-cloud | Provider per cloud | Provider per cloud (same) |
| Operational complexity | High (K8s cluster) | Medium (Atlantis server) |
| Migration effort | Import into new system | Resources already in Terraform |
| Time to value | Months | Weeks |

**Decision:** Crossplane chosen (ADR-001) because continuous reconciliation and security-by-default abstractions outweigh the time-to-value delay. But the 3-month pivot checkpoint is mandatory. If adoption is poor, switch to Terraform Cloud.
