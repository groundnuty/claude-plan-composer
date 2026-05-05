# Merged Plan

## Backend-First Internal Developer Platform for 15-Person Team on AWS with SOC2 Compliance

### Executive Summary

This merged plan designs a Kubernetes-based Internal Developer Platform (IDP) using Crossplane v2.2, Argo CD v3.x, Kyverno 1.16, External Secrets Operator, and a CNCF observability stack. It serves a 15-person platform engineering team supporting 50+ developers, with SOC2 Type II compliance as a hard constraint and migration of 200+ existing Terraform-managed resources.

**Critical framing [Source: critical-review]:** The 8-week SOC2 deadline and IDP build are partially decoupled. SOC2 Type II requires a minimum 3-month observation period; the team cannot pass a Type II audit in 8 weeks from zero. The merged plan pursues a dual-track strategy: (1) establish automated SOC2 controls on existing infrastructure immediately using Terraform + compliance tooling, and (2) build the IDP in parallel so it becomes the enforcement mechanism for the next audit cycle. If the requirement is actually SOC2 Type I (point-in-time assessment), the 8-week timeline is achievable.

---

## 1. Technology Selection

### 1.1 Infrastructure Abstraction: Crossplane v2.2

**Rationale [Source: maintainability]:** Crossplane extends the Kubernetes API with Custom Resources, providing continuous reconciliation (drift auto-correction), Composition Functions for extensible abstraction, and XRD versioning following Kubernetes API conventions (v1alpha1 -> v1beta1 -> v1). The provider-family architecture (per-service packages like `provider-aws-rds`, `provider-aws-s3`) limits blast radius of upgrades and reduces memory footprint vs. monolithic providers.

**Performance characteristics [Source: performance]** (from [Upbound sizing docs](https://docs.upbound.io/manuals/spaces/howtos/self-hosted/deployment-reqs/)):
- Idle control plane baseline: ~640MB memory
- Memory scales with CRD count, not managed resource count (+100MB from 100->1000 resources)
- Creating 100 AWS resources concurrently: ~1.5 CPU cores
- Steady-state reconciliation of 100 READY resources: ~0.5 CPU cores
- Default poll interval for READY resources: 10 minutes (configurable via `--poll-interval`)
- Non-ready resource reconciliation: every 15 seconds
- Max reconcile rate default: 10/s (configurable via `--max-reconcile-rate`)
- Circuit breaker: burst capacity of 100, refill rate 1/s per XR

**Known risks [Source: critical-review]:**
- Error propagation from managed resources to Claims is poor ([issue #5829](https://github.com/crossplane/crossplane/issues/5829)). Developers see cryptic messages like "cannot compose resources" rather than actionable descriptions.
- Provider upgrades can pause reconciliation of all managed resources ([issue #887](https://github.com/crossplane-contrib/provider-upjet-aws/issues/887)).
- The circuit breaker can mask legitimate provisioning attempts under load.
- XRD schema migrations lack automated tooling -- mitigated by starting with v1alpha1 and keeping schemas additive-only.

**Resource budget:**

| Component | CPU Request | Memory Request | CPU Limit | Memory Limit |
|---|---|---|---|---|
| Crossplane core | 500m | 512Mi | 1000m | 1Gi |
| provider-family-aws (6 sub-providers) | 1500m | 3Gi | 3000m | 6Gi |
| provider-terraform (migration, temporary) | 500m | 1Gi | 1000m | 2Gi |
| **Subtotal** | **2.5 cores** | **4.5Gi** | | |

### 1.2 GitOps Engine: Argo CD v3.x

**Rationale [Source: maintainability]:** Argo CD v3.x (GA February 2026) provides ApplicationSets for templating multi-environment deployments, sync waves for ordering infrastructure provisioning, and an RBAC model that maps to SOC2 access control requirements. The v2.14 -> v3.0 migration is documented as low-risk.

**Performance tuning [Source: performance]** (from [ArgoCD tuning guides](https://oneuptime.com/blog/post/2026-02-26-argocd-optimize-resource-consumption/view)):
- Configure webhooks for near-instant sync (< 5s from git push to sync start)
- Set status processors to 50 (default 10) for ~200 app target
- Set operation processors to 25 (default 10)
- Set `timeout.reconciliation: 300` (5 min) as safety net; webhooks handle real-time
- Enable server-side diff to reduce repo-server load
- Exclude volatile resources (Events, EndpointSlices) from tracking

**Resilience [Source: critical-review]:** Argo CD is a single point of failure for the deployment pipeline. Required mitigations:
- Deploy in HA mode across 3 availability zones
- Build a documented `kubectl apply` "glass break" runbook for emergency provisioning
- Separate Argo CD instances for platform components vs. application infrastructure (optional, evaluate at scale)

**Resource budget:**

| Component | Replicas | CPU Request | Memory Request |
|---|---|---|---|
| Application Controller | 1 | 1000m | 2Gi |
| Repo Server | 2 | 500m | 1Gi |
| Redis | 1 | 200m | 256Mi |
| Server (API/UI) | 2 | 250m | 512Mi |
| **Subtotal** | | **2.7 cores** | **5.3Gi** |

### 1.3 Policy Enforcement: Kyverno 1.16

**Rationale [Source: maintainability]:** Kyverno provides validation, mutation, AND generation using native YAML -- no Rego learning curve for the 15-person team. Key capabilities:
- **Mutating policies** auto-inject security defaults (labels, encryption flags, network policies)
- **Generate policies** auto-create NetworkPolicy (default-deny) and ResourceQuotas on namespace creation [Source: security]
- **Validate policies** block resources violating SOC2 controls
- **CEL-based policies** (v1beta1 in 1.16) align with Kubernetes-native expression language
- **`kyverno test` CLI** enables CI-based policy testing before deployment [Source: maintainability]

**Fail-mode configuration [Source: critical-review]:**
- SOC2-mandatory controls (encryption, public access denial): `failurePolicy: Fail` (fail-closed)
- Non-security-critical policies (cost labels, size recommendations): `failurePolicy: Ignore` (fail-open)
- Webhook timeout: 10s with monitoring on p99 latency [Source: performance]

**Decision: Kyverno-only (no OPA Gatekeeper)** [Debate resolution]: The security plan proposed adding OPA Gatekeeper for complex cross-resource validation (e.g., preventing cross-namespace references). However, the debate concluded that Kyverno 1.16's CEL-based policies and `deny` conditions with `preconditions` handle these scenarios adequately for the initial platform scope. Adding Gatekeeper increases operational complexity (two webhook chains, Rego learning curve) without proportional benefit. Revisit if specific policy requirements exceed Kyverno's capabilities.

**Resource budget:**

| Component | CPU Request | Memory Request |
|---|---|---|
| Kyverno admission controller | 500m | 512Mi |
| Kyverno background controller | 250m | 256Mi |
| **Subtotal** | **750m** | **768Mi** |

### 1.4 Secret Management: External Secrets Operator (ESO) + AWS Secrets Manager

**Rationale [Source: security]:** ESO syncs secrets from AWS Secrets Manager into Kubernetes Secrets with configurable refresh intervals. No static credentials in Git. Multi-cloud ready (supports GCP Secret Manager, Azure Key Vault through unified `SecretStore` CRD).

**Configuration [Source: performance]:**
- Production secrets: `refreshInterval: 5m` (supports automatic rotation)
- Dev/staging secrets: `refreshInterval: 1h` (reduces API call volume)
- Use `ClusterExternalSecret` instead of per-namespace `ExternalSecret` to reduce API calls by ~60%

**Known limitation [Source: critical-review]:** ESO updates the Kubernetes Secret, but running pods don't pick up the new value unless restarted. Add [Reloader](https://github.com/stakater/Reloader) to automatically restart pods when secrets change.

### 1.5 Cloud Credential Management: EKS Pod Identity

**Rationale [Source: security]:** EKS Pod Identity (matured 2025) provides simpler credential management than IRSA with less OIDC configuration overhead. No static AWS access keys anywhere. Credentials are short-lived (1-hour sessions, auto-rotated).

Per-environment IAM roles with least privilege:
- **Dev IAM role:** Can only create small instances (db.t4g.micro, cache.t4g.micro); tagged resources auto-expire after 7 days
- **Staging IAM role:** Medium instance classes; no public access; 30-day expiry
- **Production IAM role:** Full instance class range; no public access; delete operations require approval

Multi-cloud extensible: AWS (Pod Identity) -> GCP (Workload Identity Federation) -> Azure (Workload Identity) -- all using `source: InjectedIdentity` in ProviderConfig.

### 1.6 Runtime Security: Falco

**Rationale [Source: security]:** Falco provides runtime threat detection using eBPF-based syscall monitoring. Detects container escapes, privilege escalation, and unauthorized file access in real-time -- catching threats that static policy cannot prevent. Required for SOC2 CC7.1 (Monitoring) and CC7.2 (Incident Detection).

**Resource budget [Source: performance estimate]:**

| Component | CPU Request | Memory Request |
|---|---|---|
| Falco (DaemonSet, per node) | 200m | 512Mi |
| Falcosidekick (event router) | 100m | 128Mi |

### 1.7 Observability Stack

| Component | Tool | Justification |
|---|---|---|
| Metrics | Prometheus + Grafana | Crossplane and Argo CD expose Prometheus metrics natively [Source: performance] |
| Logging | Loki + Promtail | Log aggregation without indexing cost [Source: maintainability] |
| Alerting | Alertmanager + PagerDuty | Unified alert routing for platform and security events |
| Cost | OpenCost + custom Kyverno annotations | OpenCost for in-cluster costs; Kyverno-injected `estimated-monthly-cost-usd` annotations for Crossplane resources (Infracost does not support Crossplane CRDs -- [issue #937](https://github.com/infracost/infracost/issues/937)) [Source: performance] |
| Runtime Security | Falco | eBPF-based syscall monitoring [Source: security] |
| Dependency Updates | Renovate Bot | Automated PRs for provider versions, Helm charts, base images [Source: maintainability] |
| Certificate Management | cert-manager | SOC2 TLS requirements, 60-day rotation [Source: security] |

---

## 2. Architecture

### 2.1 End-to-End Provisioning Flow

```
Developer writes Claim YAML (6-8 lines of config)
        |
        v (git push)
    Git Repository
        |
        +-- CI Pipeline (GitHub Actions) [Source: maintainability]
        |   +-- crossplane render (dry-run composition)
        |   +-- crossplane beta validate (schema check)
        |   +-- kyverno test (policy check)
        |   +-- Cost estimation
        |
        v (PR merged)
    Argo CD detects change (webhook: ~2s)
        |
        v (sync: ~5-10s)
    Kubernetes API Server
        |
        +-- Kyverno Mutating Webhook (<100ms) [Source: security]
        |   +-- Auto-injects: encryption=true, network-isolation labels,
        |       cost-center tags, environment tier labels
        |
        +-- Kyverno Validating Webhook (<100ms) [Source: security]
        |   +-- Blocks: public endpoints, missing encryption,
        |       cross-namespace refs, prod-sized resources in dev
        |
        v
    Crossplane Composition Function resolves Claim
        |
        +-- Selects environment-appropriate sizing
        +-- Applies security controls (encryption, VPC, IAM)
        +-- Generates managed resources
        +-- Creates connection secret references
        |
        v (Cloud API provisioning: VARIABLE)
    AWS resource created via Pod Identity (no static credentials)
        |
        v (Connection details: next reconcile ~15s)
    Secret available -> ESO syncs to team namespace
        |
        v
    Developer notified via Slack webhook [Source: performance]
```

### 2.2 Latency Budget by Resource Type [Source: performance]

| Resource Type | Platform Overhead | Cloud API Time | Total End-to-End |
|---|---|---|---|
| S3 Bucket | ~30s | ~30s | **~1 min** |
| Security Group / VPC resources | ~30s | ~15s | **~1 min** |
| ElastiCache Redis | ~30s | ~5-8 min | **~6-9 min** |
| RDS PostgreSQL (dev, small) | ~30s | ~8-15 min | **~9-16 min** |
| RDS PostgreSQL (prod, Multi-AZ) | ~30s | ~15-40 min | **~16-41 min** |

**Bottleneck analysis:** Cloud API provisioning dominates (>90% of total time for databases). Platform overhead (GitOps sync + admission + reconciliation) is consistently ~30 seconds. Optimization focus:
1. Parallel resource creation in compositions (network + subnet group in parallel)
2. **Pre-warmed resource pools for dev environments** [Source: performance] -- Maintain a pool of 3-5 pre-provisioned `db.t4g.micro` RDS instances in the dev account. A custom controller watches for new `PostgreSQLClaim` resources in `idp-dev/` and assigns an available pooled instance to the Claim instead of provisioning from scratch. When the pool drops below 3, the controller creates new instances to replenish it. **Estimated cost:** 3-5 db.t4g.micro instances = ~$45-75/month. **Trade-off:** Near-instant dev database provisioning at modest cost. This is a **Phase 4 optimization** -- not needed for initial launch.
3. Async status reporting -- developers get immediate Slack confirmation their claim was accepted; notification fires when READY

### 2.3 Control Plane Topology

**Single control plane** for all environments (initially AWS-only, architected for multi-cloud):
- One EKS cluster running the IDP control plane
- Crossplane providers installed per cloud (start with AWS only)
- Separate `ProviderConfig` per environment -> separate AWS accounts (dev/staging/prod) [Source: security]
- Argo CD manages all environments from one instance using ApplicationSets

**Scaling threshold [Source: performance]:** Single control plane handles 1000+ resources on 16 cores ([Upbound docs](https://docs.upbound.io/manuals/spaces/howtos/self-hosted/deployment-reqs/)). Split to per-cloud control planes if any single cloud exceeds 1000 managed resources or cross-cloud API latency exceeds 500ms p99.

### 2.4 Multi-Environment Architecture

Three namespaces in the control plane cluster, one per environment tier:

```
idp-dev/        -> ProviderConfig -> dev AWS account (least-privilege IAM)
idp-staging/    -> ProviderConfig -> staging AWS account
idp-production/ -> ProviderConfig -> production AWS account
```

**Promotion flow [Source: maintainability]:** Environments are implemented as separate Argo CD AppProjects with Kustomize overlays per namespace. Developer merges to `main` -> Argo CD syncs dev claim. Promote by copying claim to staging directory; environment overlay applies constraints automatically. Each environment has its own Kyverno policies and Crossplane compositions.

### 2.5 Git Repository Structure [Source: maintainability]

```
platform-control-plane/          app-team-infra/
+-- crossplane/                  +-- team-alpha/
|   +-- xrds/                    |   +-- claims/
|   +-- compositions/            |   |   +-- database.yaml
|   +-- functions/               |   |   +-- cache.yaml
|   +-- providers/               |   |   +-- storage.yaml
+-- policies/                    |   +-- kustomization.yaml
|   +-- security/                +-- team-beta/
|   +-- cost/                    |   +-- claims/
|   +-- compliance/              +-- ...
+-- environments/
|   +-- dev/
|   +-- staging/
|   +-- production/
+-- observability/
```

---

## 3. Developer Interface

### 3.1 What Developers Write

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
  size: small          # small | medium | large -- NOT instance types
  environment: dev     # dev | staging | production
```

**8 lines of meaningful configuration.** The developer specifies what they need (PostgreSQL), what version, a t-shirt size, and which environment. Everything else is handled by the platform.

### 3.2 What Developers Do NOT Write [Source: performance + security]

The Crossplane Composition Function automatically determines based on `size` + `environment`:

| Parameter | Dev/Small | Staging/Medium | Prod/Large |
|---|---|---|---|
| Instance class | db.t4g.micro | db.t4g.medium | db.r6g.xlarge |
| Storage | 20 GB gp3 | 50 GB gp3 | 200 GB io2 |
| Multi-AZ | false | false | true |
| Backup retention | 1 day | 7 days | 35 days |
| Encryption at rest | AES-256 (AWS-managed key) | AES-256 (AWS-managed key) | AES-256 (customer-managed KMS, annual rotation) |
| Encryption in transit | TLS required | TLS required | TLS required |
| Public accessibility | false (hardcoded) | false (hardcoded) | false (hardcoded) |
| Deletion protection | false | true | true |
| Performance Insights | off | off | on |
| IAM DB authentication | enabled | enabled | enabled |
| Monitoring interval | 0 | 60s | 5s |
| Max connections | 50 | 200 | 1000 |
| Network isolation | Private subnet only | Private subnet only | Private subnet only |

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
  connectionString: <base64>
```

Developers reference this secret in their deployments:
```yaml
envFrom:
  - secretRef:
      name: orders-db-connection
```

For non-Kubernetes consumers, ESO mirrors secrets to AWS Secrets Manager under: `platform/{environment}/{team}/{resource-name}` [Source: performance].

### 3.4 Abstraction Layer Extensibility [Source: maintainability]

**Adding a new resource type requires exactly three artifacts:**

1. **XRD** -- Developer-facing API schema (what fields developers see)
2. **Composition** -- References composition functions and maps XRD to managed resources
3. **Composition Function** -- Logic for environment-aware defaults, security injection, provider mapping (Go or Python)

**SIZE_MAP reference implementation [Source: maintainability]:** The Composition Function uses a centrally-defined mapping of every size x environment combination. For PostgreSQL:

```python
# Inside composition function (Python example)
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
```

This is the single source of truth for sizing. Each resource type (Redis, S3, etc.) has its own SIZE_MAP. The table in Section 3.2 shows only the diagonal (Dev/Small, Staging/Medium, Prod/Large) -- the full 3x3 matrix is implemented here.

**Template directory structure:**
```
new-resource-type/
+-- xrd.yaml                    # API definition (v1alpha1)
+-- composition.yaml            # Wires XRD to function
+-- function/                   # Composition function (Go or Python)
|   +-- main.go
|   +-- fn_test.go              # Unit tests
|   +-- Dockerfile
+-- examples/
|   +-- claim-dev.yaml
|   +-- claim-staging.yaml
|   +-- claim-production.yaml
+-- tests/
|   +-- render-dev.yaml         # crossplane render test fixtures
|   +-- render-prod.yaml
|   +-- expected/               # Expected render outputs for assertion
+-- README.md
```

**Time estimate:** First 3 resource types: 1-2 weeks each (team learning curve). Subsequent types: 4-8 hours each, reusing shared libraries for environment mapping, security injection, and tagging.

### 3.5 API Versioning Strategy [Source: maintainability]

```
v1alpha1 (initial release)
  |  Additive-only changes (new optional fields)
  v
v1beta1 (after 2+ months production use by 3+ teams)
  |  Schema frozen. 3-month overlap with v1alpha1.
  v
v1 (after 3+ months at v1beta1 with no schema changes)
     Stable. Breaking changes require new XRD.
```

**Critical constraint:** Crossplane does not support conversion webhooks for XRDs. New optional fields are safe. Removed, renamed, or semantically changed fields require a new XRD. Design schemas carefully upfront.

### 3.6 Developer Debugging Experience [Source: critical-review + maintainability]

**The abstraction paradox [Source: critical-review]:** The more you abstract from developers, the more dependent they become on the platform team for debugging. In early platform adoption, 20-30% of provisioning attempts will hit the unhappy path.

**Required mitigations (in priority order):**

1. **`platform status` CLI tool** [Source: critical-review] -- Custom kubectl plugin that traverses Claim -> XR -> MR hierarchy and presents human-readable status. Budget 2-3 weeks engineering time. Phase 4 deliverable.

2. **Event-driven notifications** -- When a Claim transitions to READY or FAILED, automatically notify the developer via Slack with plain-English status and, for failures, actionable next steps [Source: performance].

3. **Kyverno mutation annotations** [Source: security] -- All mutations are logged in a `platform.example.com/mutations-applied` annotation on the resource, making silent changes visible via `kubectl describe`.

4. **Self-service debugging docs** [Source: critical-review] -- Curated runbooks for the top 10 provisioning failures, written for developers not platform engineers.

5. **Escalation SLAs** -- P1 (production broken): 15-min response. P2 (staging/dev broken): 1-hr response. P3 (degraded): next business day.

6. **CI pre-validation** [Source: maintainability] -- `crossplane render` + `kyverno test` in PR pipeline catches errors before they reach the cluster.

---

## 4. Security and Compliance (SOC2 Type II)

### 4.1 SOC2 Timeline Reality [Source: critical-review]

**Hard constraint:** SOC2 Type II requires an observation period of controls operating effectively over time (minimum 3 months, 6 months recommended for first-time reports). An 8-week timeline cannot produce a SOC2 Type II report.

**Dual-track approach:**
- **Track 1 (Weeks 1-8): SOC2 readiness with existing infrastructure.** Use current Terraform-managed resources + compliance automation platform (Vanta/Drata/Secureframe). Implement manual controls where automated controls don't exist. Begin the observation period immediately with existing controls. This track uses 5 engineers.
- **Track 2 (Weeks 1-8+): Build IDP in parallel.** The IDP becomes the automated enforcement mechanism that replaces manual controls for the next audit cycle. This track uses 10 engineers.

**If the requirement is SOC2 Type I** (point-in-time assessment of control design), the 8-week timeline is achievable for the IDP-based controls alone.

### 4.2 Automated Controls Mapped to SOC2 [Source: security + performance]

| SOC2 Control | Implementation | Enforcement | Evidence |
|---|---|---|---|
| **CC6.1** Logical Access | K8s RBAC + namespace isolation + Argo CD SSO | Crossplane Claims scoped to team namespace | RBAC configs, SSO logs |
| **CC6.1** Encryption at rest | Compositions hardcode `storageEncrypted: true` + per-env KMS keys | Kyverno validates encryption on all stateful resources | Compositions in Git, PolicyReports |
| **CC6.1** Encryption in transit | Compositions set `requireSSL: true` for all databases | Hardcoded in composition, not developer-configurable | Parameter group configs |
| **CC6.3** Access Revocation | SSO via Dex -> corporate IdP | Namespace access tied to team membership | SSO logs, RBAC audit |
| **CC6.5** Data Protection | Automated backups, deletion protection (prod) | Compositions enforce retention; Kyverno validates minimums | Crossplane resource configs |
| **CC6.6** Network Isolation | Private subnets (hardcoded), default-deny NetworkPolicy | 3-layer: Composition + Kyverno + AWS SCPs | Network configs, SCP, PolicyReports |
| **CC7.1** Monitoring | Prometheus + Falco + CloudWatch + Grafana | Infrastructure and runtime metrics | Dashboards, alert history |
| **CC7.2** Change Management | Git PR workflow + Argo CD sync + branch protection | All changes through Git; audit trail across 5 systems | Git history, sync logs |
| **CC7.2** Audit Trail Integrity | S3 Object Lock (WORM) for audit logs | Immutable storage -- logs cannot be deleted or modified | S3 Object Lock config |
| **CC8.1** Backup & Recovery | Compositions enforce per-environment retention | Kyverno validates: prod=35d, staging=7d, dev=1d | Backup configs, restore test results |
| **A1.1** Availability | Multi-AZ for production compositions | Composition enforces `multiAZ: true` for prod | Composition configs, availability metrics |

### 4.3 Four-Layer Public Access Prevention [Source: security]

**Layer 1 -- Composition:** All network-attached resources hardcoded to private subnets:
```yaml
publiclyAccessible: false
subnetGroupName: private-subnet-group
```

**Layer 2 -- Kyverno validation** (blocks anything that bypasses compositions):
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
```

**Layer 3 -- AWS Service Control Policies (SCPs):** At the AWS Organization level, SCPs deny `rds:CreateDBInstance` with `PubliclyAccessible=true` and deny `s3:PutBucketPolicy` with public principal. Catches anything bypassing Kubernetes entirely.

**Layer 4 -- AWS Config (detective) [Source: security]:** AWS Config rules provide auto-remediation as a final safety net. Rules such as `rds-instance-public-access-check` and `s3-bucket-public-read-prohibited` run continuously. When a non-compliant resource is detected, an SSM Automation document automatically remediates it (e.g., disabling public access). This catches any resource that was created outside all three preventive layers.

**What happens when a developer accidentally requests a public-facing database? [Source: security]**
1. The XRD does not have a `public` field -- so they literally cannot request it through the platform interface
2. If someone manually creates a Crossplane managed resource (bypassing the XRD), Kyverno rejects it with a clear error message
3. If someone bypasses Kubernetes entirely and uses the AWS console, the SCP blocks it
4. AWS Config rules detect and auto-remediate any public resources that somehow exist

### 4.4 Four-Layer Input Validation [Source: security]

1. **XRD OpenAPI validation** -- Enum-only fields, strict regex patterns, max length constraints
2. **Kyverno semantic validation** -- Resource name sanitization, required labels, cross-field checks
3. **Composition parameterization** -- Controlled mapping via `transforms`, not passthrough
4. **Kubernetes admission control** -- CRD schema validation before any webhook

**XRD OpenAPI schema validation example [Source: security]:**
```yaml
# In the XRD spec
openAPIV3Schema:
  properties:
    spec:
      properties:
        engine:
          type: string
          enum: ["postgresql", "mysql", "mariadb"]  # Allowlist only
        version:
          type: string
          pattern: "^[0-9]+\\.[0-9]+$"  # Strict regex, no special chars
        size:
          type: string
          enum: ["small", "medium", "large"]  # No freeform input
        name:
          type: string
          maxLength: 40
          pattern: "^[a-z][a-z0-9-]*$"  # Lowercase alphanumeric + hyphens only
```

This schema-level validation runs before any webhook, rejecting malformed input at the earliest possible stage. Enum constraints prevent injection through fields like `engine` and `size`. Regex patterns on `name` and `version` prevent YAML/JSON injection through resource names.

### 4.5 Encryption Strategy

**At rest:**
- All databases, caches, S3 buckets: AES-256 mandatory (hardcoded in Composition, no opt-out)
- Dev/staging: AWS-managed KMS keys (cost-effective)
- Production: Customer-managed KMS keys with automatic annual rotation
- Kubernetes Secrets: etcd encrypted at rest
- Kyverno safety-net policy rejects any unencrypted stateful resource

**Composition YAML showing hardcoded encryption [Source: security]:**
```yaml
# Inside Composition (platform team only)
- name: rds-instance
  base:
    apiVersion: rds.aws.upbound.io/v1beta1
    kind: Instance
    spec:
      forProvider:
        storageEncrypted: true
        kmsKeyId: ""  # Patched per-environment from ProviderConfig
```

**Kyverno encryption enforcement policy [Source: security]:**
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
- All database connections: TLS required via parameter group (hardcoded)
- S3 bucket policies deny non-HTTPS requests (hardcoded)
- Internal cluster: mTLS optional (service mesh), NetworkPolicies mandatory

**Rotation strategy [Source: security]:**
- Workload identity tokens: auto-rotated (transparent)
- Database passwords: Secrets Manager with 90-day rotation; ESO refreshes every 5m in prod
- KMS keys: annual automatic rotation
- TLS certificates: cert-manager with 60-day rotation

### 4.6 RBAC Model [Source: security + maintainability]

```
Platform Admin (15 people)
  +-- Full access to management cluster
  +-- Can modify XRDs, Compositions, Policies
  +-- Can sync Argo CD apps to any environment
  +-- Access via SSO + MFA + short-lived credentials

Team Lead (per application team)
  +-- Can create/delete Claims in their team namespace
  +-- Can approve PRs for staging/prod promotion
  +-- Can view cost reports for their team
  +-- Cannot modify platform components

Developer (50+ people)
  +-- Create Claims in team namespace (via Git only)
  +-- Read connection Secrets in team namespace
  +-- No direct cluster access for production changes
  +-- Optional: read-only kubectl for status checking

Auditor (read-only)
  +-- Read-only access to all resources
  +-- View audit logs, Kyverno PolicyReports
  +-- Cannot modify anything

CI/CD Service Accounts
  +-- Read connection Secrets in team namespaces
```

**Namespace isolation enforcement:** Kyverno policy prevents cross-namespace resource references. Each team namespace is an isolation boundary.

### 4.7 Audit Trail Architecture [Source: security]

The audit trail spans 5 systems with immutable storage:

| Stage | System | What's Logged | Retention |
|---|---|---|---|
| 1. Developer request | GitHub/GitLab | PR author, reviewers, approval, diff | Indefinite (Git history) |
| 2. CI validation | GitHub Actions | Policy check results, schema validation | 90 days |
| 3. GitOps sync | Argo CD -> Loki | Sync initiator, source commit, target namespace, status | 1 year |
| 4. Admission control | K8s Audit Log -> S3 (Object Lock) | Resource creation, webhook actions, decisions | 1 year (immutable) |
| 5. Cloud provisioning | AWS CloudTrail -> S3 (Object Lock) | API calls, resource ARNs, timestamps | 1 year (immutable) |

### 4.8 What Automation Cannot Cover [Source: critical-review]

SOC2 Type II also requires organizational controls that no amount of Kyverno policies replaces:
- Documented policies and procedures (human-written, board-approved)
- Evidence of periodic access reviews (quarterly, typically manual)
- Incident response documentation from actual incidents during observation period
- Risk assessment documentation (annual, human-driven)
- Vendor management records (for AWS, GitHub, etc.)
- Employee security awareness training records

---

## 5. Migration Strategy for 200+ Terraform Resources

### 5.1 Pre-Migration Security Remediation [Source: security]

**Before importing any resource into Crossplane, remediate SOC2-critical gaps (Weeks 1-2):**

1. Run AWS Config conformance pack for SOC2 to identify gaps
2. Enable encryption at rest on all unencrypted databases (requires snapshot + restore for RDS -- schedule 1-2 hour maintenance windows per database) [Source: security]
3. Remove all public accessibility flags
4. Enable audit logging (CloudTrail, RDS audit logs) on all resources
5. Enable automated backups where missing
6. Rotate any static credentials older than 90 days

**This is critical regardless of IDP timeline** -- these controls must be in place for SOC2.

### 5.2 Resource Classification [Source: maintainability]

```bash
# Enumerate all Terraform-managed resources
terraform state list | wc -l  # Expected: 200+
```

Classify into migration tiers:
- **Tier 1 -- Stateless/recreatable:** S3 buckets, security groups, IAM roles (~80 resources) -> Migrate first
- **Tier 2 -- Stateful non-critical:** Dev/staging databases, caches (~40 resources) -> Migrate second
- **Tier 3 -- Production stateful:** Production databases, critical caches (~80 resources) -> Migrate last with extreme care

### 5.3 Migration Approach: Observe-Only First [Source: performance + critical-review]

**Phase 1: Import with ObserveOnly (Weeks 5-8)**
- Install `provider-terraform` alongside native providers
- Import all 200 resources using `managementPolicies: ["Observe"]`
- Crossplane reads state but makes NO changes
- Additional resource cost: ~500MB memory + 0.5 CPU cores
- Validate Crossplane's observed state matches Terraform state for every resource
- **Zero production impact**: Terraform remains source of truth

**Phase 2: Migrate Tier 1 -- Stateless Resources (Weeks 9-12)**
- For each resource batch (10-20/week):
  1. Add `lifecycle { prevent_destroy = true }` in Terraform [Source: maintainability]
  2. Create native Crossplane managed resource with `managementPolicies: ["Observe"]`
  3. Verify observed state matches
  4. Switch to `managementPolicies: ["*"]` (full management)
  5. Remove from Terraform state: `terraform state rm`
  6. Delete the provider-terraform Workspace resource
- **Batch size**: 10-20 resources per week

**Phase 3: Migrate Tier 2+3 -- Stateful Resources (Weeks 13-24)**
- Same process with additional safeguards:
  - Enable deletion protection before migration
  - Take manual snapshots before each batch
  - Migrate during maintenance windows
  - Verify connection strings remain unchanged
- **Batch size**: 5-10 resources per week for Tier 2; 3-5 per week for Tier 3 (production)
- **Extended observation**: 2 weeks observe-only for production databases before switching to full management [Debate resolution: compromise between performance plan's pace and critical-review's conservatism]

**Phase 4: Decommission provider-terraform (Week 25)**
- Remove all Workspace resources
- Uninstall provider-terraform
- Reclaim ~1Gi memory + 0.5 CPU cores
- Archive Terraform code (don't delete -- audit trail)

### 5.4 Migration Sequencing -- Security Priority [Source: security]

Within each tier, migrate in this security-priority order:
1. Non-production resources (dev, staging) -- lower risk, validates process
2. Production stateless (S3, SNS) -- lower blast radius
3. Production networking (VPCs, security groups) -- careful validation
4. Production databases and caches -- highest risk, most testing
5. IAM resources -- most sensitive, migrate last, require thorough review

### 5.5 Critical Invariant [Source: maintainability + critical-review]

**A resource is managed by Terraform XOR Crossplane, never both.**

Enforcement:
- `crossplane.io/external-name` annotation and Terraform state are sources of truth for ownership
- A `managed-by` tag on each cloud resource tracks current owner (`terraform` or `crossplane`)
- Weekly reconciliation report compares Terraform state and Crossplane state to detect overlaps [Source: critical-review]

### 5.6 Rollback Plan [Source: performance + critical-review]

For every migration batch:
1. Pre-migration Terraform state backup: `terraform state pull > backup-{date}.tfstate`
2. Cloud resource snapshot (RDS snapshot, ElastiCache backup)
3. Documented rollback: `terraform import {resource_type}.{name} {cloud_id}`
4. Rollback tested in staging first
5. Maximum 2-hour rollback window
6. Terraform code preserved in `deprecated/` directory -- never deleted [Source: critical-review]

### 5.7 Performance Impact During Migration [Source: performance]

| Phase | Native MRs | TF Provider MRs | Est. CPU | Est. Memory |
|---|---|---|---|---|
| Start (Week 5) | 0 | 200 | 3.0 cores | 5.5Gi |
| Mid (Week 16) | 100 | 100 | 3.5 cores | 5.0Gi |
| End (Week 25) | 200 | 0 | 2.5 cores | 4.5Gi |

Budget 500m CPU + 1Gi memory per 50 Terraform-managed resources (heavier than native due to `terraform plan` on each reconciliation).

### 5.8 Complex Terraform Modules [Source: maintainability]

For Terraform modules too complex to rewrite as native Crossplane compositions immediately (e.g., VPC with dozens of resources), use `provider-terraform` as a bridge:

```yaml
apiVersion: tf.crossplane.io/v1alpha1
kind: Workspace
metadata:
  name: legacy-vpc
spec:
  forProvider:
    source: Remote
    module: "git::https://github.com/org/terraform-modules//vpc?ref=v2.1.0"
```

**Note:** `provider-terraform` is frozen at Terraform 1.5.7 (pre-BSL). For long-term, plan to migrate to native Crossplane providers. The bridge is temporary, not a destination.

---

## 6. Cost Management

### 6.1 Environment-Tier Sizing Enforcement [Source: performance]

Sizes are defined centrally in the Composition Function and enforced by Kyverno:

| Resource Type | Dev (Max) | Staging (Max) | Production (Max) |
|---|---|---|---|
| PostgreSQL | small (db.t4g.micro, 20GB) | medium (db.t4g.medium, 100GB) | large (db.r6g.2xlarge, 1TB) |
| Redis | small (cache.t4g.micro, 1GB) | medium (cache.r6g.large, 13GB) | large (cache.r6g.2xlarge, 52GB) |
| S3 Bucket | 10GB soft quota | 100GB soft quota | Unlimited |
| Resource count per team | 5 | 10 | 20 |

**Representative Kyverno sizing enforcement policy [Source: performance]:**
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

### 6.2 Cost Controls [Source: performance + maintainability]

| Control | Implementation |
|---|---|
| Per-team budget limits | Kyverno validates: Dev $500/team/mo, Staging $2,000/team/mo, Prod $10,000/team/mo (alerts at $7,500) |
| Cost annotations | Compositions inject `platform.example.com/estimated-monthly-cost-usd` based on size+environment matrix |
| Dev auto-cleanup | CronJob: flag dev resources with no connections for >7 days; auto-stop after 14 days of inactivity |
| Dev auto-shutdown | Kyverno generates CronJob to stop dev databases nightly [Source: maintainability] |
| Idle resource detection | Prometheus queries for databases with 0 connections for >7 days; alert to team |
| Mandatory cost tags | Composition functions inject `team`, `environment`, `service`, `cost-center` on all resources |
| S3 lifecycle rules | Prod: STANDARD -> STANDARD_IA (30d) -> GLACIER_IR (90d) -> DEEP_ARCHIVE (365d). Non-current expire after 90d. [Source: performance] |

### 6.3 Cost Visibility Dashboard (Grafana) [Source: performance]

- Real-time cost per team, per environment, per resource type (OpenCost + tag-based)
- Estimated vs actual cost comparison
- Idle resource detection
- Month-to-date burn rate with projection

**Limitation [Source: critical-review]:** OpenCost does not account for Reserved Instance/Savings Plan pricing or non-Kubernetes resources. For complete cost visibility of Crossplane-provisioned cloud resources, cross-reference with AWS Cost Explorer via CUR processing.

### 6.4 Platform Infrastructure Cost [Source: performance + critical-review]

**Platform running cost:**

| Phase | Node Type | Count | Total CPU | Total Memory | Monthly Cost |
|---|---|---|---|---|---|
| Migration (Months 1-6) | m6i.2xlarge (8 vCPU, 32GB) | 3 | 24 vCPU | 96 GB | ~$830 |
| Steady-state (Month 7+) | m6i.xlarge (4 vCPU, 16GB) | 3 | 12 vCPU | 48 GB | ~$415 |

Three nodes for HA across availability zones. Migration phase needs larger nodes to accommodate both provider-terraform and native providers simultaneously.

**People cost reality [Source: critical-review]:** 15 senior platform engineers at $200K-360K/year = $250K-$450K/month in team cost. Infrastructure costs are a rounding error. The platform needs to save >2 hours/week per developer across 50 developers to justify the investment. Build ROI tracking into the cost dashboard.

### 6.5 Staffing ROI [Source: critical-review]

The merged plan assumes all 15 engineers are needed for the build phase. However:
- **Build phase (Months 1-6):** 15 engineers across IDP build + SOC2 + migration
- **Steady-state (Month 7+):** Evaluate reduction to 8-10 engineers. Migration Engineer transitions to Core Platform. One DX Engineer may suffice after initial onboarding.
- **Track developer productivity gains** to justify continued investment

---

## 7. Operational Model

### 7.1 Platform Team Structure [Source: maintainability]

| Role | Count | Responsibilities |
|---|---|---|
| Platform Lead | 1 | Architecture decisions, roadmap, stakeholder management |
| Core Platform Engineers | 4 | Crossplane XRDs, compositions, functions. Provider management. |
| GitOps/CI Engineers | 2 | Argo CD, GitHub Actions pipelines, promotion workflows |
| Security/Compliance Engineers | 2 | Kyverno policies, SOC2 controls, audit, ESO config. Security Champion rotation between them [Source: security] |
| Reliability Engineers | 3 | Monitoring, alerting, incident response, capacity planning |
| Developer Experience Engineers | 2 | CLI tools, documentation, onboarding, feedback loops |
| Migration Engineer | 1 | Terraform migration (transitions to Core Platform after migration) |

### 7.2 Provisioning SLAs [Source: performance]

| Metric | Target | Measurement |
|---|---|---|
| Claim acceptance (admission + sync) | < 60 seconds | Time from git merge to Claim visible in cluster |
| S3/networking provisioning | < 3 minutes | Time from Claim to READY status |
| Cache provisioning (ElastiCache) | < 15 minutes | Time from Claim to READY status |
| Database provisioning (RDS) | < 45 minutes | Time from Claim to READY status |
| Drift detection | < 10 minutes | Crossplane poll interval for READY resources |
| Drift remediation | < 2 minutes | Time from detection to corrective API call |

### 7.3 Unified Monitoring and Alerting [Source: performance + security]

**Critical Alerts (page on-call):**

| Metric | Alert Threshold | Source |
|---|---|---|
| Crossplane controller not running | Pod not ready > 2 min | Prometheus |
| `argocd_app_sync_total{status="failed"}` | > 0 | Argo CD metrics |
| Kyverno webhook failures | Webhook error rate > 1% | Kyverno metrics |
| Provider authentication failures | Any auth error | Provider logs |
| Runtime anomaly (container escape, privilege escalation) | Any Falco critical alert | Falco -> PagerDuty [Source: security] |
| Credential expiry / ESO refresh failure | Any sync failure | ESO metrics |
| Audit log gap | Missing CloudTrail events | CloudWatch |
| Unauthorized API call | IAM role from unexpected source | GuardDuty [Source: security] |

**Warning Alerts (Slack):**

| Metric | Alert Threshold |
|---|---|
| `crossplane_managed_resource_ready_duration_seconds` | > 2x SLA |
| `crossplane_managed_resource_drift_detected_total` | > 10/hour |
| `kyverno_policy_results_total{rule_result="fail"}` | > 20/hour |
| `idp_estimated_cost_per_team` | > 80% of budget |
| `crossplane_reconcile_rate` | > 80% of max |
| Certificate expiration | < 7 days |
| Secret sync delays | > 2x refresh interval |

### 7.4 On-Call Model [Source: performance + maintainability]

- **Primary on-call**: 1 platform engineer (1-week rotation)
- **Secondary on-call**: 1 platform engineer (backup)
- **Rotation**: With 15 people, each person on primary every 15 weeks (sustainable)
- **Escalation**: P1 -> 15min response; P2 -> 1hr; P3 -> next business day
- **Runbooks**: Stored in Git alongside alert definitions, co-located for easy discovery [Source: maintainability]

### 7.5 Incident Response [Source: security + critical-review]

1. **Falco alert fires** -> PagerDuty -> On-call investigates
2. **Policy violation blocked** -> Logged in PolicyReport -> Developer notified via Slack -> No action needed
3. **Drift detected** -> Argo CD auto-syncs -> If persistent, alert platform team
4. **Credential rotation failure** -> ESO retry -> If persistent, P1 alert -> Manual rotation
5. **Platform outage** -> "Glass break" procedure: manual `kubectl apply` with documented RBAC [Source: critical-review]

### 7.6 Platform Self-Monitoring [Source: maintainability]

1. **App-of-apps pattern**: Argo CD manages its own configuration
2. **Helm version pinning**: All platform components with exact versions in Git
3. **Renovate Bot**: Automated PRs for dependency updates with changelog diffs
4. **Drift detection**: Argo CD `OutOfSync` on any platform component -> PagerDuty alert

### 7.7 Upgrade Strategy [Source: maintainability + critical-review]

**Cadence:**
- Crossplane: Quarterly (align with minor releases), one minor at a time
- Crossplane AWS Providers: Monthly, per-service upgrades (blast radius limited by family architecture)
- Argo CD: Quarterly
- Kyverno: Quarterly
- Kubernetes: Every 4 months

**Annual upgrade burden: ~40-60 engineer-days/year** [Source: critical-review] for keeping tools current, including staging-first testing.

**Pre-upgrade checklist [Source: maintainability]:**
- Read release notes and breaking changes
- Check provider compatibility matrix
- Run `crossplane beta validate` against all compositions
- Test upgrade in dev -> staging -> production (1-week bake per environment)
- Verify all managed resources show Ready=True post-upgrade

### 7.8 Diagnostic Path: When a Resource Fails to Provision [Source: maintainability]

When a developer reports a stuck or failed resource, follow this 8-step diagnostic procedure:

```
1. Developer reports: "My database is stuck in 'Provisioning'"

2. Operator checks claim status:
   kubectl describe postgresdb orders-db -n team-alpha
   -> Look at Conditions and Events

3. Check composite resource (XR):
   kubectl get composite -l crossplane.io/claim-name=orders-db
   kubectl describe <xr-name>
   -> Look at composed resource statuses

4. Check managed resources:
   kubectl get managed -l crossplane.io/claim-name=orders-db
   kubectl describe <managed-resource>
   -> Look at "Synced" and "Ready" conditions
   -> Events show cloud API errors

5. Check provider logs:
   kubectl logs -n crossplane-system deployment/provider-aws-rds -f
   -> Search for resource name
   -> Common: IAM permission denied, quota exceeded, invalid parameter

6. Check composition function logs (if function errored):
   kubectl logs -n crossplane-system deployment/function-<name>

7. (v2.2) Use pipeline inspector (alpha):
   -> Intercepts function request/response for detailed debugging

8. Remediate:
   -> Fix cloud-side issue (IAM, quota) -> Crossplane auto-retries
   -> Fix composition bug -> PR -> merge -> Argo CD syncs -> auto-retries
   -> Fix claim spec -> developer updates claim -> reconciliation restarts
```

---

## 8. Backup Retention and Storage Lifecycle [Source: performance]

### 8.1 Retention Policies by Environment

| Environment | Database Backup | S3 Versioning | Velero Cluster Backup | Log Retention |
|---|---|---|---|---|
| Dev | 1 day, auto-delete | Disabled | Daily, 3-day TTL | 7 days |
| Staging | 7 days, auto-delete | Enabled, 30-day lifecycle | Daily, 7-day TTL | 30 days |
| Production | 35 days, auto-delete | Enabled, 90-day lifecycle | Hourly(24h) + Daily(30d) + Weekly(90d) | 1 year |

### 8.2 Velero Backup Optimization [Source: performance]

- Enable gzip compression (30-50% size reduction)
- Exclude ephemeral resources (Events, Endpoints, Pods managed by Deployments)
- Backup storage: S3 with lifecycle transitions to GLACIER_IR after 30 days
- Estimated cost: ~$5/mo dev, ~$15/mo staging, ~$50/mo production

---

## 9. Control Plane Sizing [Source: performance]

### 9.1 Total Resource Budget

| Component | CPU Request | Memory Request |
|---|---|---|
| Argo CD (all components) | 2,700m | 5.3Gi |
| Crossplane core + AWS providers | 2,500m | 4.5Gi |
| provider-terraform (temporary) | 500m | 1.0Gi |
| Kyverno | 750m | 768Mi |
| External Secrets Operator | 200m | 256Mi |
| OpenCost | 200m | 256Mi |
| Prometheus + Grafana | 1,000m | 2.0Gi |
| Velero | 500m | 512Mi |
| Falco (3 nodes) | 600m | 1.5Gi |
| System overhead (kube-system, CoreDNS) | 1,000m | 1.5Gi |
| **Total** | **~10.0 cores** | **~17.6Gi** |
| **With 20% buffer** | **~12.0 cores** | **~21.1Gi** |

### 9.2 Autoscaling Strategy [Source: performance]

- Use Karpenter for node autoscaling with a **cap of 5 nodes** (prevents runaway costs)
- PodDisruptionBudgets for all control plane components
- Crossplane controllers on separate nodes via anti-affinity

---

## 10. Implementation Sequence

### Phase 0: SOC2 Readiness + Foundation (Weeks 1-2) -- All 15 engineers

**Track 1: SOC2 Immediate (5 engineers)**

| Task | Duration | SOC2 Outcome |
|---|---|---|
| Audit existing 200+ Terraform resources for SOC2 gaps | 3 days | Know what needs remediation |
| Remediate unencrypted databases (snapshot + restore with encryption) | 5 days | CC6.1 compliance |
| Remove all public accessibility flags | 2 days | CC6.6 compliance |
| Enable CloudTrail in all accounts + K8s audit logging -> S3 (Object Lock) | 3 days | CC7.2 audit trail |
| Document existing controls for auditor | 3 days | Observation period evidence |
| Set up compliance automation (Vanta/Drata) | 2 days | Continuous evidence collection |

**Track 2: Platform Foundation (10 engineers)**

| Task | Duration | Dependencies |
|---|---|---|
| Provision EKS cluster (3x m6i.2xlarge) with Pod Identity | 1 day | None |
| Install Argo CD v3.x + configure webhook + SSO + RBAC | 2 days | EKS |
| Install Crossplane v2.2 + provider-family-aws | 2 days | EKS |
| Install Kyverno 1.16 + baseline SOC2 policies | 2 days | EKS |
| Install ESO + connect to AWS Secrets Manager | 1 day | EKS |
| Install Prometheus/Grafana/Loki/OpenCost | 2 days | EKS |
| Install Falco for runtime detection | 1 day | EKS |
| Set up git repo structure (platform + app-team repos) | 1 day | None |
| Set up CI pipeline (crossplane render + validate + kyverno test) | 2 days | Git repos |

### Phase 1: First Compositions + SOC2 Hardening (Weeks 3-5) -- All 15 engineers

**Note:** Weeks 3-5 are dedicated to building XRD schemas, Composition Functions, and Kyverno policies. These Compositions must exist before any Terraform resource can be imported into Crossplane's native management (Phase 2 onward), because the import process requires a matching Composition to reconcile the resource. This is why the Observe-only import does not begin until Week 6 -- Crossplane is installed in Week 2 but the Compositions it needs are not ready until Week 5.

**Platform Build (8 engineers)**

| Task | Duration | Dependencies |
|---|---|---|
| PostgreSQLClaim XRD + Composition Function (all 3 envs) | 5 days | Phase 0 |
| RedisClaim XRD + Composition Function (all 3 envs) | 3 days | Phase 0 |
| S3BucketClaim XRD + Composition Function (all 3 envs) | 2 days | Phase 0 |
| Kyverno policies: size limits, labels, cost budgets, encryption | 3 days | Phase 0 |
| E2E testing in dev environment | 3 days | Compositions |
| Developer documentation + onboarding guide | 2 days | Compositions |

**SOC2 Hardening (5 engineers)**

| Task | Duration | SOC2 Outcome |
|---|---|---|
| RBAC model (team namespaces, approval workflows) | 3 days | CC6.1 |
| Encryption policies (enforced in compositions + Kyverno) | 2 days | CC6.1 |
| Network segmentation (security groups, no public access, SCPs) | 2 days | CC6.6 |
| Backup/retention policies (enforced in compositions) | 2 days | CC8.1 |
| SOC2 evidence collection automation | 3 days | All controls |
| Audit logging pipeline verification (immutable storage) | 2 days | CC7.2 |

**SOC2 audit readiness: Week 6** (for Type I or beginning of Type II observation period)

### Phase 2: Developer Onboarding + Migration Start (Weeks 6-8) -- All 15 engineers

| Task | People | Duration |
|---|---|---|
| Onboard 3 pilot teams to self-service | 3 | 2 weeks |
| Begin Terraform Observe-only import (all 200 resources) | 4 | 2 weeks |
| Build compliance dashboard (Grafana) | 2 | 1 week |
| Developer Slack notifications for provisioning events | 1 | 3 days |
| Pen-test the platform (input injection, RBAC bypass) | 2 | 1 week |
| Document security controls for SOC2 auditor | 2 | 1 week |
| Incident response tabletop exercise | 1 | 1 day |

### Phase 3: Terraform Migration (Weeks 9-24) -- 4 dedicated engineers + rotation

| Phase | Duration | Batch Size | Resources |
|---|---|---|---|
| Tier 1: Stateless (S3, IAM, security groups) | 4 weeks | 10-20/week | ~80 resources |
| Tier 2: Stateful non-critical (dev/staging DBs) | 4 weeks | 5-10/week | ~40 resources |
| Tier 3: Production stateful (prod DBs, caches) | 8 weeks | 3-5/week | ~80 resources |
| Decommission provider-terraform | 1 week | N/A | Cleanup |

### Phase 4: Cost Optimization & DX Maturity (Weeks 8-16) -- 4 engineers (parallel with Phase 3)

| Task | Duration |
|---|---|
| Cost dashboard (Grafana + OpenCost + custom metrics) | 3 days |
| Dev environment auto-cleanup CronJob | 2 days |
| Pre-warmed resource pools for dev | 3 days |
| Provisioning latency dashboard + SLA tracking | 2 days |
| `platform status` CLI tool (kubectl plugin) | 2-3 weeks |
| Onboard remaining developer teams | ongoing |

### Phase 5: Multi-Cloud Preparation (Weeks 16-24+) -- 3 engineers

| Task | Duration |
|---|---|
| Abstract compositions into cloud-agnostic XRDs | 2 weeks |
| Install provider-family-gcp (if needed) | 1 week |
| Test GCP compositions in dev | 2 weeks |
| Document cloud-specific composition patterns | 1 week |

**Realistic multi-cloud timeline [Source: critical-review]:** 6 months after AWS compositions are stable in production (so 9-12 months from project start, not 6). Compositions don't port between clouds -- XRD interface stays the same but implementation is cloud-specific.

---

## 11. Risk Register [Source: critical-review + all plans]

| # | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| 1 | SOC2 Type II fails due to insufficient observation period | **High** | **Critical** | Dual-track: SOC2 on existing infra + IDP build in parallel. Consider Type I first. |
| 2 | Crossplane Composition modifies production resource during migration | **Medium** | **Critical** | Observe-only first. Extended validation. Per-resource change management. `prevent_destroy` in Terraform. |
| 3 | Developer frustration with poor error messages delays adoption | **High** | **High** | Invest in CLI tooling, Slack notifications, DX engineers, self-service docs. |
| 4 | Platform team burnout from simultaneous build + SOC2 + migration | **High** | **High** | Dual-track staffing. Ruthless prioritization. SOC2 on existing tooling first. |
| 5 | ArgoCD outage blocks all provisioning | **Medium** | **High** | HA mode. Documented glass-break fallback. |
| 6 | Crossplane provider upgrade breaks existing resources | **Medium** | **High** | Staging-first upgrades. 1-week bake. Pinned versions. Provider family limits blast radius. |
| 7 | Multi-cloud GCP misses 6-month target | **High** | **Medium** | Accept 9-12 month timeline. Focus on AWS stability first. |
| 8 | Kyverno webhook failure blocks all resource creation | **Medium** | **High** | Fail-open for non-security policies. Fail-closed only for SOC2-mandatory. Monitor p99. |
| 9 | provider-terraform + native providers compete for AWS API quota | **Medium** | **Medium** | Migrate in small batches. Monitor CloudTrail for throttling. Separate IAM credentials per provider. |
| 10 | The simpler Terraform Cloud approach would have been better | **Medium** | **High** | Evaluate at month 3 checkpoint. Be willing to pivot. Track developer adoption metrics. |

---

## 12. Key Design Decisions (ADR Summary) [Source: maintainability]

### ADR-001: Crossplane over Terraform Operator
**Decision:** Crossplane, because continuous reconciliation, Composition Functions for abstraction, XRDs as proper K8s APIs, and provider family architecture.
**Trade-off:** Team must learn Crossplane. XRD schema evolution is more constrained than Terraform variable changes.

### ADR-002: Kyverno over OPA Gatekeeper
**Decision:** Kyverno only, because mutation support for security defaults, YAML policies matching team skills, generate policies for auto-creating NetworkPolicies, CEL alignment with Kubernetes direction.
**Trade-off:** Less flexible than Rego for complex logic. Acceptable for current scope. Revisit if needed.

### ADR-003: Backend-First, Portal Later
**Decision:** GitOps + CLI first. Add Backstage in month 4-5.
**Rationale:** Forces good API design. Reduces initial scope. Portal consumes the API, it isn't the API. GitOps satisfies SOC2 change management without a portal.

### ADR-004: Composition Functions over YAML Patches [Debate resolution]
**Decision:** Composition Functions (Go/Python) as the primary composition approach, with YAML patches acceptable for simple cases.
**Rationale:** Functions enable reusable shared libraries for environment mapping, security injection, and tagging. `crossplane render` enables local dry-run testing. The initial learning curve (2-3 weeks) pays off in 4-8 hour new resource type development. YAML patch compositions are acceptable for very simple resources (e.g., S3 buckets) where function overhead isn't justified.

### ADR-005: Dual-Track SOC2 + IDP [Debate resolution]
**Decision:** Decouple SOC2 observation period from IDP delivery. Use existing Terraform + manual controls for initial SOC2 evidence. IDP provides automated enforcement for subsequent audits.
**Rationale:** SOC2 Type II requires 3-month minimum observation period. Building a new IDP in 8 weeks and using it as SOC2 evidence is unrealistic. The IDP enhances compliance posture but shouldn't be the sole basis for the first audit.

### ADR-006: EKS Pod Identity over IRSA [Source: security]
**Decision:** Pod Identity for all Crossplane provider authentication.
**Rationale:** Simpler configuration, native cross-account support, no OIDC configuration overhead. Multi-cloud extensible via workload identity pattern (GCP WIF, Azure WI).

---

## 13. The Alternative Not Considered [Source: critical-review]

**Terraform Cloud + Atlantis + OPA** delivers 80% of the value at 20% of the complexity for teams with:
- Imminent SOC2 deadline
- 200+ resources already in Terraform
- Existing Terraform expertise
- No existing Kubernetes control plane

| Dimension | Crossplane IDP | Terraform Cloud + Atlantis |
|---|---|---|
| Learning curve | High (K8s + Crossplane + CRDs) | Low (team already knows Terraform) |
| Continuous reconciliation | Yes (drift auto-corrected) | No (drift detected on next plan) |
| Self-service speed | Seconds (if pre-cached) | Minutes (terraform plan + apply) |
| Team ramp-up | 2-4 months | 2-4 weeks |
| Migration effort | Import into new system | Resources already there |

**Hybrid recommendation [Source: critical-review]:** If the Crossplane approach falls behind at the month 3 checkpoint, pivot to Terraform Cloud/Atlantis for immediate self-service and continue Crossplane development in parallel. Build this decision checkpoint into the project plan explicitly.

---

## Appendix A: Kyverno Policy Library (Priority Order) [Source: security]

1. `require-encryption-at-rest` -- Block unencrypted stateful resources (CC6.1)
2. `deny-public-resources` -- Block publicly accessible databases, caches, buckets (CC6.6)
3. `require-resource-tags` -- Enforce mandatory compliance tags (CC7.1)
4. `enforce-environment-sizing` -- Prevent prod-sized resources in dev
5. `generate-default-deny-networkpolicy` -- Auto-create network isolation per namespace (CC6.6)
6. `restrict-cross-namespace-refs` -- Prevent cross-team resource access (CC6.1)
7. `validate-resource-names` -- Input sanitization for resource names
8. `require-backup-configuration` -- Enforce automated backups on stateful resources (CC8.1)
9. `require-deletion-protection-prod` -- Prevent accidental deletion of production resources (CC6.5)
10. `enforce-tls-connections` -- Require TLS for all database/cache connections (CC6.1)

## Appendix B: Day-1 Resource Type Catalog [Source: maintainability]

```yaml
# PostgreSQLClaim -- Managed PostgreSQL
apiVersion: platform.example.com/v1alpha1
kind: PostgreSQLClaim
spec:
  version: "15" | "16"
  size: small | medium | large
  environment: dev | staging | production
  purpose: string          # for audit/documentation

# RedisClaim -- Managed Redis
apiVersion: platform.example.com/v1alpha1
kind: RedisClaim
spec:
  version: "7"
  size: small | medium | large
  environment: dev | staging | production
  purpose: string          # for audit/documentation

# S3BucketClaim -- Object Storage
apiVersion: platform.example.com/v1alpha1
kind: S3BucketClaim
spec:
  access: private | public-read
  versioning: true | false
  environment: dev | staging | production
  purpose: string          # for audit/documentation

# NetworkEndpoint -- VPC Endpoint / PrivateLink [Source: maintainability]
apiVersion: platform.example.com/v1alpha1
kind: NetworkEndpoint
spec:
  service: s3 | dynamodb | secretsmanager | rds
  environment: dev | staging | production
  purpose: string          # for audit/documentation
```

## Appendix C: Comparison Table -- Debate Winners by Dimension

| Dimension | Weight | Winner(s) | Justification |
|---|---|---|---|
| Infrastructure Architecture | 3 | Performance + Maintainability | Performance: detailed resource budgets, tuning parameters, latency analysis. Maintainability: Composition Functions, versioning strategy, upgrade procedures. |
| Security and Compliance | 3 | Security + Critical Review | Security: 3-layer defense-in-depth, complete SOC2 control mapping, Pod Identity, Falco. Critical Review: SOC2 timeline reality, dual-track approach, organizational controls gap. |
| Migration and Rollout | 2 | Performance + Critical Review | Performance: batch sizing, resource impact modeling, specific timelines. Critical Review: conservative pace for stateful, rollback rigor, "glass break" procedures. |
| Developer Experience | 1 | Critical Review + Maintainability | Critical Review: debugging reality, abstraction paradox, CLI tool, escalation SLAs. Maintainability: DX engineers, CI pre-validation, resource type templates, API versioning. |
| Cost Optimization & Operations | 1 | Performance + Critical Review | Performance: infrastructure sizing, S3 lifecycle, auto-cleanup, budget enforcement. Critical Review: staffing ROI, upgrade burden quantification, team right-sizing. |

## Appendix D: Sources

- [Crossplane v2.2 Documentation](https://docs.crossplane.io/latest/)
- [Crossplane Import Existing Resources](https://docs.crossplane.io/latest/guides/import-existing-resources/)
- [Crossplane Metrics Documentation](https://docs.crossplane.io/latest/guides/metrics/)
- [Crossplane v2 Upgrade Guide](https://docs.crossplane.io/latest/guides/upgrade-to-crossplane-v2/)
- [Upbound Deployment Requirements](https://docs.upbound.io/manuals/spaces/howtos/self-hosted/deployment-reqs/)
- [Upbound Provider Families](https://docs.upbound.io/manuals/packages/providers/provider-families/)
- [Crossplane GitHub -- Error propagation #5829](https://github.com/crossplane/crossplane/issues/5829)
- [Provider-upjet-aws -- Reconciliation pause on upgrade #887](https://github.com/crossplane-contrib/provider-upjet-aws/issues/887)
- [Argo CD Auto Sync Policy](https://argo-cd.readthedocs.io/en/stable/user-guide/auto_sync/)
- [Argo CD v2.14->3.0 Migration](https://argo-cd.readthedocs.io/en/stable/operator-manual/upgrading/2.14-3.0/)
- [ArgoCD Tune Fastest Sync Times](https://oneuptime.com/blog/post/2026-02-26-argocd-tune-fastest-sync-times/view)
- [ArgoCD HA Mode](https://oneuptime.com/blog/post/2026-02-26-argocd-deploy-high-availability-mode/view)
- [ArgoCD Outage Prevention](https://onsitereliability.com/How-to-avoid-ArgoCD-related-outages/)
- [Kyverno 1.16 Release](https://kyverno.io/blog/2025/11/10/announcing-kyverno-release-1.16/)
- [Kyverno vs OPA/Gatekeeper](https://nirmata.com/2025/02/07/kubernetes-policy-comparison-kyverno-vs-opa-gatekeeper/)
- [External Secrets Operator Overview](https://external-secrets.io/latest/introduction/overview/)
- [ESO Secret Rotation](https://oneuptime.com/blog/post/2026-02-09-secret-rotation-external-secrets-refresh/view)
- [Falco Documentation](https://falco.org/docs/)
- [EKS Pod Identity vs IRSA](https://www.kubeblogs.com/eks-irsa-vs-eks-pod-identity-two-ways-to-grant-application-access-to-aws-resources/)
- [OpenCost GitHub](https://github.com/opencost/opencost)
- [Infracost Crossplane Support #937](https://github.com/infracost/infracost/issues/937)
- [SOC2 Audit Timeline -- Secureframe](https://secureframe.com/hub/soc-2/audit-timeline)
- [SOC2 Audit Timeline -- A-LIGN](https://www.a-lign.com/articles/blog-how-long-does-it-take-to-complete-soc-2-audit)
- [SOC2 Compliance for Kubernetes](https://www.plural.sh/blog/soc2-compliance-kubernetes-workloads/)
- [Migrating from Terraform to Crossplane](https://blog.upbound.io/migrating-from-terraform-to-crossplane)
- [Crossplane provider-terraform](https://github.com/crossplane-contrib/provider-terraform)
- [Crossplane New Providers -- 4x Cost Savings](https://blog.crossplane.io/new-providers-for-crossplane-donated-by-upbound-bring-up-to-4x-cost-savings/)
