# Plan

## Backend-First Internal Developer Platform — Performance & Cost Efficiency Perspective

### Executive Summary

This plan designs a Kubernetes-based Internal Developer Platform (IDP) for a 15-person platform engineering team serving 50+ developers. The primary lens is **performance efficiency** (ISO 25010): minimizing provisioning latency, enforcing environment-appropriate resource sizing, preventing cost waste, and ensuring the control plane itself is right-sized. Every technology choice and architectural decision is evaluated against its latency contribution, resource overhead, and cost impact.

---

## 1. Technology Selection

### 1.1 GitOps Engine: Argo CD v2.13+

**Justification**: Argo CD provides webhook-driven sync (near-instant on git push) plus configurable poll intervals. With webhooks configured, the poll interval becomes a safety net rather than the primary sync trigger.

**Performance characteristics** (from [current documentation](https://argo-cd.readthedocs.io/en/stable/user-guide/auto_sync/)):
- Default reconciliation timeout: 180s (120s + 60s jitter)
- With webhooks: effective sync trigger latency drops to **< 5 seconds** from git push to sync start
- Status processors default: 10; for our ~200 apps target, set to **50**
- Operation processors default: 10; increase to **25**

**Resource budget for Argo CD** (based on [tuning guides](https://oneuptime.com/blog/post/2026-02-26-argocd-optimize-resource-consumption/view)):

| Component | Replicas | CPU Request | Memory Request | CPU Limit | Memory Limit |
|---|---|---|---|---|---|
| Application Controller | 1 | 1000m | 2Gi | 2000m | 4Gi |
| Repo Server | 2 | 500m | 1Gi | 2000m | 2Gi |
| Redis | 1 | 200m | 256Mi | 500m | 512Mi |
| Server (API/UI) | 2 | 250m | 512Mi | 1000m | 1Gi |
| **Subtotal** | | **2.7 cores** | **5.3Gi** | | |

**Tuning for latency**:
- Set `timeout.reconciliation: 300` (5 min) for steady-state poll — webhooks handle real-time changes
- Enable server-side diff to reduce repo-server load
- Exclude volatile resources (Events, EndpointSlices) from tracking to avoid [thundering herd effects](https://oneuptime.com/blog/post/2026-02-26-argocd-tune-fastest-sync-times/view)

### 1.2 Infrastructure Provisioner: Crossplane v2.x with Upbound Provider Families

**Justification**: Crossplane provides continuous reconciliation (drift detection), Kubernetes-native API, and composition functions for abstraction — critical for multi-cloud readiness. The provider-family architecture (provider-aws-rds, provider-aws-s3, etc.) avoids the massive memory footprint of monolithic providers.

**Performance characteristics** (from [Upbound sizing docs](https://docs.upbound.io/manuals/spaces/howtos/self-hosted/deployment-reqs/)):
- Idle control plane baseline: **~640MB memory**
- Memory scales with CRD count, not managed resource count (only +100MB from 100→1000 resources)
- Creating 100 AWS resources concurrently: ~1.5 CPU cores
- Steady-state reconciliation of 100 READY resources: ~0.5 CPU cores
- Default poll interval for READY resources: **10 minutes** (configurable via `--poll-interval`)
- Non-ready resource reconciliation: **every 15 seconds**
- Max reconcile rate default: **10/s** (configurable via `--max-reconcile-rate`)
- Circuit breaker: burst capacity of 100, refill rate 1/s per XR

**Resource budget for Crossplane + providers**:

| Component | CPU Request | Memory Request | CPU Limit | Memory Limit |
|---|---|---|---|---|
| Crossplane core | 500m | 512Mi | 1000m | 1Gi |
| provider-family-aws (6 sub-providers) | 1500m | 3Gi | 3000m | 6Gi |
| provider-terraform (migration) | 500m | 1Gi | 1000m | 2Gi |
| **Subtotal** | **2.5 cores** | **4.5Gi** | | |

### 1.3 Policy Engine: Kyverno v1.12+

**Justification**: Kyverno policies are native YAML (no Rego learning curve for the 15-person team), support mutation+generation (auto-inject labels, defaults), and have [lower resource footprint than OPA/Gatekeeper](https://nirmata.com/2025/02/07/kubernetes-policy-comparison-kyverno-vs-opa-gatekeeper/) for Kubernetes-specific workloads. Critical for enforcing environment-tier sizing limits at admission time — **zero latency penalty to the developer** because invalid requests are rejected in <100ms rather than failing after minutes of provisioning.

**Resource budget**:

| Component | CPU Request | Memory Request |
|---|---|---|
| Kyverno admission controller | 500m | 512Mi |
| Kyverno background controller | 250m | 256Mi |
| **Subtotal** | **750m** | **768Mi** |

### 1.4 Secret Management: External Secrets Operator (ESO) + AWS Secrets Manager

**Justification**: ESO syncs secrets from AWS Secrets Manager into Kubernetes Secrets with configurable refresh intervals. Connection details from Crossplane-provisioned resources (DB passwords, endpoints) are written to Kubernetes Secrets, then optionally mirrored to AWS Secrets Manager for cross-service access.

**Performance tuning** (from [ESO docs](https://external-secrets.io/latest/introduction/overview/)):
- Set `refreshInterval: 1h` for stable secrets (TLS certs, API keys)
- Set `refreshInterval: 5m` for dynamic secrets (rotated credentials)
- Use `ClusterExternalSecret` instead of per-namespace `ExternalSecret` to reduce API calls by ~60%

### 1.5 Cost Visibility: OpenCost + Kubecost + Custom Kyverno Policies

**Justification**: [OpenCost](https://github.com/opencost/opencost) (CNCF sandbox) provides the open-source cost allocation engine. Kubecost free tier adds namespace/label-based cost breakdown per team and environment. Infracost does **not** currently support Crossplane CRDs ([open issue #937](https://github.com/infracost/infracost/issues/937)), so pre-provision cost estimation must be implemented via Kyverno policies with annotation-based cost hints.

### 1.6 Observability: Prometheus + Grafana + Loki

Standard CNCF stack. Crossplane emits reconciliation metrics; Argo CD emits sync metrics. Both feed into Grafana dashboards for provisioning latency tracking.

---

## 2. Architecture

### 2.1 End-to-End Provisioning Flow and Latency Budget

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
        ▼ (Kyverno admission: <100ms)
    Policy validation (size limits, quotas, labels)
        │
        ▼ (Crossplane XR reconciliation: ~15s first loop)
    Composite Resource created → Managed Resources created
        │
        ▼ (Cloud API provisioning: VARIABLE)
    AWS resource created
        │
        ▼ (Connection details written: next reconcile ~15s)
    Secret available in namespace
```

**Latency breakdown by resource type**:

| Resource Type | Platform Overhead | Cloud API Time | Total End-to-End |
|---|---|---|---|
| S3 Bucket | ~30s | ~30s | **~1 min** |
| ElastiCache Redis | ~30s | ~5-8 min | **~6-9 min** |
| RDS PostgreSQL (dev, small) | ~30s | ~8-15 min | **~9-16 min** |
| RDS PostgreSQL (prod, Multi-AZ) | ~30s | ~15-40 min | **~16-41 min** |
| Security Group / VPC resources | ~30s | ~15s | **~1 min** |

**Bottleneck analysis**: The cloud API provisioning step dominates (>90% of total time for databases). Platform overhead (GitOps sync + admission + reconciliation) is consistently ~30 seconds. Optimization efforts should focus on:
1. **Parallel resource creation** in compositions (network + database subnet group created in parallel, not sequentially)
2. **Pre-warmed resource pools** for dev environments (maintain a pool of 3-5 small RDS instances ready to assign)
3. **Async status reporting** — developers get immediate confirmation their claim was accepted; a Slack/webhook notification fires when the resource becomes READY

### 2.2 Control Plane Topology

**Single control plane for all clouds** (initially AWS-only, but architected for multi-cloud):

- One Kubernetes cluster running the IDP control plane
- Crossplane providers installed per cloud (start with AWS only)
- Separate `ProviderConfig` per cloud account/region
- Argo CD manages all environments from one instance using ApplicationSets

**Why single control plane**: For 200 managed resources (current) growing to ~500 (6-month target), a single control plane is sufficient. The [Upbound documentation](https://docs.upbound.io/manuals/spaces/howtos/self-hosted/deployment-reqs/) indicates a single control plane can handle 1000+ resources on a 16-core machine. Splitting to per-cloud control planes adds operational complexity without performance benefit at this scale.

**When to split**: If any single cloud exceeds 1000 managed resources or cross-cloud API latency exceeds 500ms p99, introduce dedicated control planes per cloud connected via Argo CD's multi-cluster support.

### 2.3 Multi-Environment Architecture

Three namespaces in the control plane cluster, one per environment tier:

```
idp-dev/        → ProviderConfig pointing to AWS dev account
idp-staging/    → ProviderConfig pointing to AWS staging account
idp-production/ → ProviderConfig pointing to AWS production account
```

Promotion flow: Developer merges to `main` → Argo CD syncs dev claim. After testing, promote by copying claim to staging directory in git. After staging approval, promote to production directory. Each environment directory has its own Kyverno policies and Crossplane compositions.

---

## 3. Developer Interface

### 3.1 What Developers Write (Claim Example)

```yaml
apiVersion: platform.example.com/v1alpha1
kind: PostgreSQLClaim
metadata:
  name: orders-db
  namespace: team-orders
  labels:
    app: orders-service
    team: orders
    cost-center: engineering
spec:
  version: "15"
  size: small          # small | medium | large — NOT instance types
  environment: dev     # dev | staging | production
```

**That's it.** 8 lines of meaningful configuration. The developer specifies:
- What they need (PostgreSQL)
- What version
- A t-shirt size
- Which environment

### 3.2 What Developers Do NOT Write

The Crossplane composition automatically determines based on `size` + `environment`:

| Parameter | Dev/Small | Staging/Medium | Prod/Large |
|---|---|---|---|
| Instance class | db.t4g.micro | db.t4g.medium | db.r6g.xlarge |
| Storage | 20 GB gp3 | 50 GB gp3 | 200 GB io2 |
| Multi-AZ | false | false | true |
| Backup retention | 1 day | 7 days | 35 days |
| Encryption | AES-256 (default key) | AES-256 (default key) | AES-256 (CMK) |
| Deletion protection | false | true | true |
| Performance Insights | off | off | on |
| Auto minor upgrade | true | true | false (controlled) |
| Monitoring interval | 0 | 60s | 5s |
| Max connections | 50 | 200 | 1000 |

### 3.3 How Developers Get Connection Details

Crossplane writes connection details to a Kubernetes Secret in the claim's namespace:

```yaml
# Automatically created by the platform
apiVersion: v1
kind: Secret
metadata:
  name: orders-db-connection
  namespace: team-orders
data:
  endpoint: <base64>
  port: <base64>
  username: <base64>
  password: <base64>
  database: <base64>
```

Developers reference this secret in their pod specs:
```yaml
envFrom:
  - secretRef:
      name: orders-db-connection
```

For non-Kubernetes consumers, ESO mirrors these secrets to AWS Secrets Manager under a predictable path: `platform/{environment}/{team}/{resource-name}`.

---

## 4. Environment-Specific Resource Sizing and Cost Controls

### 4.1 Kyverno Enforcement Policies

These policies run at **admission time** (<100ms), preventing invalid resources from ever reaching Crossplane:

**Policy: dev-size-limits**
```yaml
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata:
  name: dev-size-limits
spec:
  validationFailureAction: Enforce
  rules:
    - name: restrict-dev-sizes
      match:
        resources:
          namespaces: ["idp-dev"]
          kinds: ["PostgreSQLClaim", "RedisClaim"]
      validate:
        message: "Dev environment only allows 'small' size. Got {{request.object.spec.size}}"
        pattern:
          spec:
            size: "small"
```

**Policy: production-requires-labels**
```yaml
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata:
  name: production-requires-labels
spec:
  validationFailureAction: Enforce
  rules:
    - name: require-cost-labels
      match:
        resources:
          namespaces: ["idp-production"]
      validate:
        message: "Production resources must have team and cost-center labels"
        pattern:
          metadata:
            labels:
              team: "?*"
              cost-center: "?*"
```

### 4.2 Environment Size Limits (Enforced by Kyverno)

| Resource Type | Dev (Max) | Staging (Max) | Production (Max) |
|---|---|---|---|
| PostgreSQL | small (db.t4g.micro, 20GB) | medium (db.t4g.medium, 100GB) | large (db.r6g.2xlarge, 1TB) |
| Redis | small (cache.t4g.micro, 1GB) | medium (cache.r6g.large, 13GB) | large (cache.r6g.2xlarge, 52GB) |
| S3 Bucket | 10GB soft quota | 100GB soft quota | Unlimited |
| Resource count per team | 5 | 10 | 20 |

### 4.3 Cost Estimation (Pre-Provision)

Since Infracost does not support Crossplane natively, implement a **custom cost annotation system**:

1. Crossplane compositions inject a `platform.example.com/estimated-monthly-cost-usd` annotation based on the size+environment matrix
2. Kyverno **mutates** claims to add this annotation automatically
3. A Kyverno **validate** policy enforces per-team monthly budget limits:
   - Dev: $500/team/month max
   - Staging: $2,000/team/month max
   - Production: $10,000/team/month max (alerts at $7,500)

4. A lightweight controller aggregates claimed costs per team and exposes them via a Prometheus metric

**Cost visibility dashboard** (Grafana):
- Real-time cost per team, per environment, per resource type (via OpenCost/Kubecost labels)
- Estimated vs actual cost comparison
- Idle resource detection (dev databases with no connections for >48h)
- Month-to-date burn rate with projection

### 4.4 Automatic Dev Environment Cleanup

A CronJob runs daily to identify and flag dev resources older than 7 days with no recent connections. After 14 days of inactivity, resources are automatically scaled to zero (RDS stopped, ElastiCache snapshot + delete). Developers can re-provision in minutes.

---

## 5. Security and Compliance (SOC2 Type II)

### 5.1 Automated Controls Mapped to SOC2

| SOC2 Control | Implementation | Enforcement |
|---|---|---|
| **CC6.1** Encryption at rest | Crossplane compositions force `storageEncrypted: true` + KMS key | Kyverno blocks any claim missing encryption |
| **CC6.1** Encryption in transit | Compositions set `requireSSL: true` for all databases | Hardcoded in composition, not developer-configurable |
| **CC6.3** Access control | RBAC: devs can only create Claims in their team namespace | Kubernetes RBAC + Kyverno namespace isolation |
| **CC7.2** Change management | All changes via git (auditable PRs) | Branch protection + required reviews for staging/prod |
| **CC7.2** Audit trail | Argo CD audit log + Kubernetes audit log + CloudTrail | Centralized in CloudWatch Logs, 1-year retention |
| **CC8.1** Backup & recovery | Compositions enforce backup retention per environment | Kyverno validates minimum retention: prod=35d, staging=7d |
| **CC6.6** Network segmentation | Compositions create dedicated security groups per resource | No public access by default; VPC-only endpoints |

### 5.2 Encryption Strategy

- **At rest**: All databases, caches, and S3 buckets encrypted with AES-256. Dev/staging use AWS-managed keys. Production uses customer-managed KMS keys with automatic rotation.
- **In transit**: TLS enforced on all database connections. S3 bucket policies deny non-HTTPS requests. Internal cluster communication secured via mTLS (Istio/Linkerd optional, not required for SOC2).
- **Secrets**: Connection passwords generated by Crossplane, stored in Kubernetes Secrets (etcd encrypted at rest), optionally mirrored to AWS Secrets Manager via ESO. No plaintext secrets in git ever.

### 5.3 Access Control Model

```
Platform Engineers (15) → Full RBAC to idp-* namespaces, Crossplane XRDs, Compositions
Team Leads (10)         → RBAC to create/delete Claims in their team namespace + prod approval
Developers (50+)        → RBAC to create Claims in their team namespace (dev/staging only)
CI/CD Service Accounts  → RBAC to read connection Secrets in team namespaces
```

Production claims require a PR approved by both the team lead and a platform engineer (enforced via branch protection rules + Argo CD sync windows).

---

## 6. Migration Strategy for 200+ Terraform Resources

### 6.1 Performance Impact Assessment

Running both Terraform (via `provider-terraform`) and native Crossplane providers simultaneously doubles the reconciliation load on the control plane:

| Phase | Managed Resources (Native) | Managed Resources (TF Provider) | Estimated CPU | Estimated Memory |
|---|---|---|---|---|
| Start (Week 1) | 0 | 200 | 3.0 cores | 5.5Gi |
| Mid (Week 8) | 100 | 100 | 3.5 cores | 5.0Gi |
| End (Week 16) | 200 | 0 | 2.5 cores | 4.5Gi |

The `provider-terraform` is heavier per-resource than native providers because it runs `terraform plan` on each reconciliation cycle. Budget **500m CPU + 1Gi memory** per 50 Terraform-managed resources.

### 6.2 Migration Sequence (Performance-Optimized)

**Phase 1: Import with ObserveOnly (Weeks 1-4)**
- Install `provider-terraform` alongside native providers
- Import all 200 resources using `managementPolicies: ["Observe"]` — Crossplane reads state but makes NO changes
- This adds ~500MB memory + 0.5 CPU cores (read-only reconciliation)
- Validate that Crossplane's observed state matches Terraform state for every resource
- **Zero production impact**: Terraform remains the source of truth

**Phase 2: Migrate Simple Resources (Weeks 5-8)**
- Start with stateless resources: S3 buckets, IAM roles, security groups (~80 resources)
- For each resource:
  1. Create native Crossplane managed resource with `managementPolicies: ["Observe"]`
  2. Verify observed state matches
  3. Switch to `managementPolicies: ["*"]` (full management)
  4. Remove from Terraform state: `terraform state rm`
  5. Delete the `provider-terraform` Workspace resource
- **Batch size**: 10-20 resources per week to limit blast radius
- **Rollback**: If issues arise, re-import into Terraform state from the cloud resource ID

**Phase 3: Migrate Stateful Resources (Weeks 9-16)**
- Databases, ElastiCache clusters, and other stateful resources (~120 resources)
- Same process as Phase 2 but with additional safeguards:
  - Enable deletion protection before migration
  - Take manual snapshots before each batch
  - Migrate during maintenance windows
  - Verify connection strings remain unchanged post-migration
- **Batch size**: 5-10 resources per week

**Phase 4: Decommission provider-terraform (Week 17)**
- Remove all Workspace resources
- Uninstall `provider-terraform`
- Reclaim ~1Gi memory + 0.5 CPU cores

### 6.3 Rollback Plan

Every migration batch includes:
1. Pre-migration Terraform state backup (`terraform state pull > backup-{date}.tfstate`)
2. Cloud resource snapshot (RDS snapshot, ElastiCache backup)
3. Documented rollback procedure: `terraform import {resource_type}.{name} {cloud_id}`
4. Maximum 2-hour rollback window (tested in staging first)

---

## 7. Backup Retention and Storage Lifecycle

### 7.1 Retention Policies by Environment

| Environment | Database Backup | S3 Versioning | Velero Cluster Backup | Log Retention |
|---|---|---|---|---|
| Dev | 1 day, auto-delete | Disabled | Daily, 3-day TTL | 7 days |
| Staging | 7 days, auto-delete | Enabled, 30-day lifecycle | Daily, 7-day TTL | 30 days |
| Production | 35 days, auto-delete | Enabled, 90-day lifecycle | Hourly(24h) + Daily(30d) + Weekly(90d) | 1 year |

### 7.2 S3 Storage Lifecycle Rules (Cost Optimization)

Applied automatically by Crossplane compositions:

```
Production S3 buckets:
  - Current version: STANDARD
  - After 30 days: STANDARD_IA (40% cheaper)
  - After 90 days: GLACIER_IR (68% cheaper)
  - After 365 days: DEEP_ARCHIVE (95% cheaper)
  - Non-current versions expire after 90 days

Staging S3 buckets:
  - Current version: STANDARD
  - After 30 days: STANDARD_IA
  - Non-current versions expire after 30 days

Dev S3 buckets:
  - Current version: STANDARD (no tiering — short-lived data)
  - Objects expire after 30 days (configurable override)
```

### 7.3 Velero Backup Cost Optimization

- Enable gzip compression (reduces backup size 30-50%)
- Exclude ephemeral resources (Events, Endpoints, Pods managed by Deployments)
- Backup storage: S3 with lifecycle transitions to GLACIER_IR after 30 days
- Estimated storage cost: ~$5/month for dev, ~$15/month for staging, ~$50/month for production

---

## 8. Control Plane Sizing

### 8.1 Total Resource Budget

| Component | CPU Request | Memory Request |
|---|---|---|
| Argo CD (all components) | 2,700m | 5.3Gi |
| Crossplane core + AWS providers | 2,500m | 4.5Gi |
| provider-terraform (migration, temporary) | 500m | 1.0Gi |
| Kyverno | 750m | 768Mi |
| External Secrets Operator | 200m | 256Mi |
| OpenCost | 200m | 256Mi |
| Prometheus + Grafana | 1,000m | 2.0Gi |
| Velero | 500m | 512Mi |
| System overhead (kube-system, CoreDNS) | 1,000m | 1.5Gi |
| **Total** | **9,350m** | **16.1Gi** |
| **With 20% buffer** | **~11.2 cores** | **~19.3Gi** |

### 8.2 Recommended Cluster Sizing

**AWS EKS with managed node groups:**

| Phase | Node Type | Count | Total CPU | Total Memory | Monthly Cost |
|---|---|---|---|---|---|
| Migration (Months 1-4) | m6i.2xlarge (8 vCPU, 32GB) | 3 | 24 vCPU | 96 GB | ~$830 |
| Steady-state (Month 5+) | m6i.xlarge (4 vCPU, 16GB) | 3 | 12 vCPU | 48 GB | ~$415 |

Three nodes for HA across availability zones. Migration phase needs larger nodes to accommodate both provider-terraform and native providers simultaneously.

### 8.3 Autoscaling Strategy

- Use Karpenter for node autoscaling with a **cap of 5 nodes** (prevents runaway costs)
- Set PodDisruptionBudgets for all control plane components
- Crossplane controllers are single-replica by design; ensure they run on separate nodes via anti-affinity

---

## 9. Operational Model

### 9.1 Provisioning SLAs

Based on measured performance characteristics:

| Metric | Target | Measurement |
|---|---|---|
| Claim acceptance (admission + sync) | < 60 seconds | Time from git merge to Claim visible in cluster |
| S3/networking provisioning | < 3 minutes | Time from Claim to READY status |
| Cache provisioning (ElastiCache) | < 15 minutes | Time from Claim to READY status |
| Database provisioning (RDS) | < 45 minutes | Time from Claim to READY status |
| Drift detection | < 10 minutes | Crossplane poll interval for READY resources |
| Drift remediation | < 2 minutes | Time from drift detection to corrective API call |

### 9.2 Monitoring and Alerting

**Key metrics to track** (all available from Crossplane and Argo CD Prometheus metrics):

| Metric | Alert Threshold | Meaning |
|---|---|---|
| `crossplane_managed_resource_ready_duration_seconds` | > 2x SLA | Provisioning is slower than expected |
| `crossplane_managed_resource_drift_detected_total` | > 10/hour | Something is modifying resources outside the platform |
| `argocd_app_sync_total{status="failed"}` | > 0 | Failed syncs need investigation |
| `kyverno_policy_results_total{rule_result="fail"}` | > 20/hour | Developers hitting policy limits too often (education needed) |
| `idp_estimated_cost_per_team` | > 80% of budget | Team approaching cost limit |
| `crossplane_reconcile_rate` | > 80% of max | Control plane approaching saturation |

### 9.3 On-Call Model

- **Tier 1** (platform engineer on-call): Responds to control plane alerts, stuck provisioning, failed syncs
- **Tier 2** (senior platform engineer): Crossplane composition bugs, provider issues, cloud API failures
- **Escalation**: Cloud provider issues → AWS support ticket
- **Rotation**: 1-week rotations, 2-person buddy system (15-person team → 7-8 rotation cycles before repeat)

### 9.4 Incident Response for Provisioning Failures

```
Resource stuck in "Creating" > 2x SLA
  → Check Crossplane managed resource events (kubectl describe)
  → Check cloud provider console for API errors
  → If cloud API rate limit: increase provider-aws --max-reconcile-rate backoff
  → If cloud outage: notify developer, set manual override
  → If composition bug: hotfix composition, Argo CD syncs within 5s
```

---

## 10. Implementation Sequence

### Phase 0: Foundation (Weeks 1-2) — 4 engineers

| Task | Duration | Dependencies |
|---|---|---|
| Provision EKS cluster (3x m6i.2xlarge) | 1 day | None |
| Install Argo CD + configure webhook + RBAC | 2 days | EKS |
| Install Crossplane + provider-family-aws | 2 days | EKS |
| Install Kyverno + baseline policies | 1 day | EKS |
| Install ESO + connect to AWS Secrets Manager | 1 day | EKS |
| Install Prometheus/Grafana/OpenCost | 2 days | EKS |
| Set up git repo structure (environments/dev,staging,prod) | 1 day | None |

### Phase 1: First Compositions (Weeks 3-5) — 6 engineers

| Task | Duration | Dependencies |
|---|---|---|
| PostgreSQLClaim XRD + Composition (all 3 envs) | 5 days | Phase 0 |
| RedisClaim XRD + Composition (all 3 envs) | 3 days | Phase 0 |
| S3BucketClaim XRD + Composition (all 3 envs) | 2 days | Phase 0 |
| Kyverno policies: size limits, labels, cost budgets | 3 days | Phase 0 |
| E2E testing in dev environment | 3 days | Compositions |
| Developer documentation + CLI helper scripts | 2 days | Compositions |

### Phase 2: SOC2 Hardening (Weeks 5-7) — 5 engineers

| Task | Duration | Dependencies |
|---|---|---|
| Encryption policies (enforced in compositions + Kyverno) | 2 days | Phase 1 |
| Audit logging (CloudTrail + K8s audit → CloudWatch) | 3 days | Phase 0 |
| RBAC model (team namespaces, approval workflows) | 3 days | Phase 0 |
| Backup/retention policies (enforced in compositions) | 2 days | Phase 1 |
| Network segmentation (security groups, no public access) | 2 days | Phase 1 |
| SOC2 evidence collection automation | 3 days | All above |

**SOC2 audit readiness: Week 8** ✓

### Phase 3: Terraform Migration (Weeks 5-17) — 4 engineers (parallel track)

| Task | Duration | Dependencies |
|---|---|---|
| Install provider-terraform + import all 200 resources (ObserveOnly) | 2 weeks | Phase 0 |
| Migrate stateless resources (80 resources, 10-20/week) | 4 weeks | Import |
| Migrate stateful resources (120 resources, 5-10/week) | 8 weeks | Stateless done |
| Decommission provider-terraform + downsize nodes | 1 week | All migrated |

### Phase 4: Cost Optimization & Maturity (Weeks 8-12) — 4 engineers

| Task | Duration | Dependencies |
|---|---|---|
| Cost dashboard (Grafana + OpenCost + custom metrics) | 3 days | Phase 1 |
| Dev environment auto-cleanup CronJob | 2 days | Phase 1 |
| Pre-warmed resource pools for dev | 3 days | Phase 1 |
| Provisioning latency dashboard + SLA tracking | 2 days | Phase 1 |
| Developer self-service CLI tool (wraps kubectl + git) | 5 days | Phase 1 |

### Phase 5: Multi-Cloud Preparation (Weeks 12-24) — 3 engineers

| Task | Duration | Dependencies |
|---|---|---|
| Abstract compositions into cloud-agnostic XRDs | 2 weeks | Phase 1 stable |
| Install provider-family-gcp (if needed) | 1 week | Abstraction done |
| Test GCP compositions in dev | 2 weeks | Provider installed |
| Document cloud-specific composition patterns | 1 week | Testing done |

---

## 11. Key Performance Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Crossplane provider-aws API rate limiting | Provisioning delays >1hr | Set `--max-reconcile-rate` to 5/s; use separate AWS credentials per provider sub-package |
| Argo CD repo-server OOM on large git repos | Sync failures | Keep infrastructure repo under 100MB; use Helm charts instead of rendered YAML |
| provider-terraform + native providers competing for cloud API quota | Both systems slow | Migrate in small batches; monitor AWS API throttling via CloudTrail |
| Single control plane failure | All provisioning stops | 3-node HA cluster + Velero hourly backups; RPO < 1hr, RTO < 30min |
| Kyverno admission webhook latency spike | Developer requests timeout | Set webhook timeout to 10s with `failurePolicy: Fail`; monitor p99 latency |

---

## Sources

- [Crossplane Metrics Documentation](https://docs.crossplane.io/latest/guides/metrics/)
- [Crossplane Reconciler Performance Issue #2256](https://github.com/crossplane/crossplane/issues/2256)
- [Crossplane Rate Limiting Design](https://github.com/crossplane/crossplane/blob/main/design/one-pager-rate-limiting.md)
- [Upbound Deployment Requirements](https://docs.upbound.io/manuals/spaces/howtos/self-hosted/deployment-reqs/)
- [Argo CD Auto Sync Policy](https://argo-cd.readthedocs.io/en/stable/user-guide/auto_sync/)
- [ArgoCD Tune Fastest Sync Times](https://oneuptime.com/blog/post/2026-02-26-argocd-tune-fastest-sync-times/view)
- [ArgoCD Optimize Resource Consumption](https://oneuptime.com/blog/post/2026-02-26-argocd-optimize-resource-consumption/view)
- [ArgoCD Tune Controller for Large Application Counts](https://oneuptime.com/blog/post/2026-02-26-argocd-tune-controller-large-application-counts/view)
- [Kyverno vs OPA/Gatekeeper Comparison](https://nirmata.com/2025/02/07/kubernetes-policy-comparison-kyverno-vs-opa-gatekeeper/)
- [OpenCost GitHub](https://github.com/opencost/opencost)
- [Kubecost vs OpenCost](https://www.apptio.com/topics/kubernetes/cost-optimization/kubecost-vs-opencost/)
- [Infracost Crossplane Support Issue #937](https://github.com/infracost/infracost/issues/937)
- [External Secrets Operator Overview](https://external-secrets.io/latest/introduction/overview/)
- [Migrating from Terraform to Crossplane](https://blog.upbound.io/migrating-from-terraform-to-crossplane)
- [Crossplane Import Existing Resources](https://docs.crossplane.io/latest/guides/import-existing-resources/)
- [Crossplane provider-terraform](https://github.com/crossplane-contrib/provider-terraform)
- [New Crossplane Providers 4x Cost Savings](https://blog.crossplane.io/new-providers-for-crossplane-donated-by-upbound-bring-up-to-4x-cost-savings/)
- [Crossplane Graduates CNCF](https://www.infoq.com/news/2025/11/crossplane-grad/)
