# Plan

## Backend-First Internal Developer Platform — Maintainability & Extensibility Architecture

### Perspective: ISO 25010 Maintainability

This plan is written from the lens of **maintainability and extensibility**: how a 15-person platform team can operate, extend, and evolve this IDP without accumulating technical debt. Every technology choice includes justification based on current (2025–2026) documentation regarding versioning, upgrade paths, composition patterns, and breaking-change management.

---

## 1. Technology Selection

### 1.1 Infrastructure Abstraction Layer: Crossplane v2.2

**Why Crossplane over Pulumi/CDK/raw Terraform operators:**

- **Kubernetes-native reconciliation loop** — Crossplane extends the Kubernetes API with Custom Resources. Infrastructure is declared as YAML, reconciled continuously, and self-heals on drift. This eliminates the "run once" problem of imperative tools.
- **Composition Functions** — Decoupled from the core release cycle (since v1.11), composition logic can be written in Go, Python, or KCL. Adding a new resource type means writing a new Composition + Function, not modifying core platform code. This is the key extensibility primitive.
- **XRD versioning with Kubernetes API conventions** — XRDs support `v1alpha1 → v1beta1 → v1` progression. Multiple versions can be served simultaneously. Breaking changes require new XRDs (not in-place mutation), which prevents silent breakage of existing claims.
- **Provider family architecture** — AWS, GCP, and Azure providers are split into per-service packages (e.g., `provider-aws-rds`, `provider-aws-s3`), reducing memory footprint and blast radius of upgrades.
- **`crossplane render` for dry-run testing** — Compositions can be rendered locally without a cluster (`crossplane render xr.yaml composition.yaml functions.yaml`), enabling CI-based validation before merge.
- **v1 → v2 upgrade path is non-breaking** — Existing v1 resources continue working on v2. New resources use namespaced style (`*.m.crossplane.io`). The upgrade path is v1.19 → v1.20 → v2.0 → v2.1 → v2.2, one minor version at a time.

**Current version:** v2.2 (latest stable, March 2026)

**Key maintainability risk:** XRD schema migrations lack automated tooling. Mitigated by starting with `v1alpha1` APIs, keeping schemas additive-only until `v1beta1`, and using the "new XRD" strategy for breaking changes.

### 1.2 GitOps Engine: Argo CD v3.x

**Why Argo CD:**

- **ApplicationSets** for templating multi-environment, multi-cluster deployments from a single definition.
- **Sync waves and hooks** for ordering infrastructure provisioning (e.g., namespace → secrets → database → application).
- **RBAC model** maps to SOC2 access control requirements — projects, roles, and SSO integration.
- **Upgrade path:** v2.14 → v3.0 is documented as "low-risk" with minor breaking changes (RBAC defaults for logs, metric renames, Dex claim changes). Patch releases maintained for N-2 minor versions.

**Current version:** v3.3 GA (February 2026)

**Key maintainability consideration:** Argo CD 3.0 removed deprecated metrics (`argocd_app_sync_status`, `argocd_app_health_status`). Platform team must update dashboards/alerts during upgrade. RBAC changes (logs enforcement by default) require pre-upgrade audit of policies.

### 1.3 Policy Enforcement: Kyverno 1.16

**Why Kyverno over OPA/Gatekeeper:**

- **Policy-as-YAML** — Platform engineers write policies in the same language as everything else. No Rego learning curve.
- **Mutation + validation + generation** — Can enforce defaults (inject labels, set resource limits, add encryption flags) not just reject violations.
- **CEL-based policies (v1beta1)** — New in 1.16, with clear promotion path: v1beta1 → v1 (1.17) → GA (1.18). CEL is the Kubernetes-native expression language, reducing vendor lock-in.
- **Preflight checks** — Built-in upgrade verification scans existing policies for deprecated fields before upgrading.
- **N-2 support policy** aligned with Kubernetes release cadence.

**Key maintainability feature:** Kyverno policies can be tested with `kyverno test` CLI against sample resources in CI, catching policy regressions before deployment.

### 1.4 Secret Management: External Secrets Operator (ESO) + AWS Secrets Manager

**Why ESO:**

- **Decouples secret storage from secret consumption** — Developers reference `ExternalSecret` CRs; ESO syncs from AWS Secrets Manager (and later GCP Secret Manager, Azure Key Vault) into Kubernetes Secrets.
- **Multi-provider support** built-in — switching cloud providers means changing `SecretStore` configuration, not application code.
- **Upgrade path:** One minor version at a time. The v1beta1 → v1 API migration is well-documented with a two-phase approach (upgrade to bridge version supporting both APIs, migrate manifests, then upgrade past the breaking version).

**Current version:** v0.17+ (v1 API, Helm chart v2.2.0)

### 1.5 Observability Stack

| Component | Tool | Justification |
|-----------|------|---------------|
| Metrics | Prometheus + Grafana | Standard, well-understood. Crossplane and Argo CD expose Prometheus metrics natively. |
| Logging | Loki + Promtail | Log aggregation without indexing cost. Platform debugging requires correlated logs from Crossplane controllers, providers, and Argo CD. |
| Tracing | OpenTelemetry Collector | Future-proof instrumentation. Not day-1 critical but architecturally reserved. |
| Alerting | Alertmanager | Integrated with Prometheus. Policies-as-code for alert routing. |
| Cost | Kubecost / OpenCost | Kubernetes-native cost allocation. Tags Crossplane resources for per-team cost attribution. |

### 1.6 Additional Components

| Component | Tool | Justification |
|-----------|------|---------------|
| CI/CD for platform | GitHub Actions | Platform team's compositions, policies, and configurations tested in CI before merge. |
| Schema validation | `crossplane beta validate` | Validates compositions against provider schemas in CI. |
| Local rendering | `crossplane render` | Dry-run compositions locally with Docker. No cluster needed. |
| Certificate management | cert-manager | SOC2 TLS requirements. Well-maintained, Kubernetes-native. |
| Ingress | External DNS + AWS LB Controller | Cloud-native ingress with DNS automation. |

---

## 2. Architecture

### 2.1 Control Plane Architecture

```
┌─────────────────────────────────────────────────────────┐
│                   Platform Git Repos                     │
│                                                         │
│  platform-control-plane/    app-team-infra/              │
│  ├── crossplane/            ├── team-alpha/              │
│  │   ├── xrds/              │   ├── claims/              │
│  │   ├── compositions/      │   │   ├── database.yaml    │
│  │   ├── functions/         │   │   ├── cache.yaml       │
│  │   └── providers/         │   │   └── storage.yaml     │
│  ├── policies/              │   └── kustomization.yaml   │
│  │   ├── security/          ├── team-beta/               │
│  │   ├── cost/              │   └── claims/              │
│  │   └── compliance/        └── ...                      │
│  ├── environments/                                       │
│  │   ├── dev/                                            │
│  │   ├── staging/                                        │
│  │   └── production/                                     │
│  └── observability/                                      │
└────────────────┬────────────────────────────┬────────────┘
                 │ GitOps Sync                │ GitOps Sync
                 ▼                            ▼
┌────────────────────────────┐  ┌─────────────────────────┐
│   Management Cluster       │  │  Argo CD ApplicationSet │
│                            │  │  (per-team, per-env)    │
│  ┌──────────────────────┐  │  └──────────┬──────────────┘
│  │ Crossplane v2.2      │  │             │
│  │  ├── XRDs            │  │             │
│  │  ├── Compositions    │  │             ▼
│  │  ├── Functions       │  │  ┌──────────────────────┐
│  │  └── Providers       │  │  │ Kyverno Policies     │
│  ├──────────────────────┤  │  │  ├── Validate claims │
│  │ External Secrets Op  │  │  │  ├── Mutate defaults │
│  ├──────────────────────┤  │  │  └── Generate audits │
│  │ Kyverno 1.16         │  │  └──────────────────────┘
│  ├──────────────────────┤  │
│  │ Argo CD v3.x         │  │
│  └──────────────────────┘  │
└────────────┬───────────────┘
             │ Cloud API Calls
             ▼
┌─────────────────────────────────────────┐
│          Cloud Providers                 │
│  ┌─────────┐ ┌─────────┐ ┌───────────┐ │
│  │   AWS   │ │  GCP    │ │   Azure   │ │
│  │ (day 1) │ │(month 3)│ │ (month 6) │ │
│  └─────────┘ └─────────┘ └───────────┘ │
└─────────────────────────────────────────┘
```

### 2.2 Data Flow: Developer Request → Provisioned Resource

```
1. Developer creates claim YAML (e.g., PostgresDatabase)
   └─→ Commits to app-team-infra/ repo

2. CI Pipeline (GitHub Actions)
   ├─→ crossplane render (dry-run composition)
   ├─→ crossplane beta validate (schema check)
   ├─→ kyverno test (policy check)
   └─→ Cost estimation (kubecost predict)

3. PR Review + Merge
   └─→ Kyverno admission policies validate/mutate on apply

4. Argo CD detects change in Git
   └─→ Syncs claim to management cluster

5. Crossplane reconciliation
   ├─→ XRD validates claim schema
   ├─→ Composition Function runs
   │   ├─→ Selects environment-appropriate sizing
   │   ├─→ Applies security policies (encryption, VPC, IAM)
   │   ├─→ Generates managed resources
   │   └─→ Creates connection secret references
   └─→ Provider controllers provision cloud resources

6. Resource ready
   ├─→ Connection details written to ExternalSecret/K8s Secret
   ├─→ Status updated on claim (kubectl get postgresdb)
   └─→ Prometheus metrics emitted (provision time, status)

7. Developer reads connection details
   └─→ kubectl get secret myapp-db-conn -o jsonpath=...
       (or via ESO push to application namespace)
```

### 2.3 Multi-Environment Promotion

Environments are implemented as **separate Argo CD AppProjects** with **Kyverno policies per namespace**:

```yaml
# environments/dev/kustomization.yaml
# Patches applied to all dev claims:
patches:
  - target:
      kind: PostgresDatabase
    patch: |
      spec:
        size: small          # Override to smallest instance
        highAvailability: false
        backupRetention: 1   # 1 day
        deletionPolicy: Delete

# environments/production/kustomization.yaml
patches:
  - target:
      kind: PostgresDatabase
    patch: |
      spec:
        size: large
        highAvailability: true
        backupRetention: 30
        deletionPolicy: Orphan
        encryption:
          atRest: true
          inTransit: true
```

Promotion flow: `dev → staging → production` via PR-based promotion (copy claim, environment overlay applies constraints). No manual sizing decisions needed.

---

## 3. Developer Interface — The Abstraction Layer

### 3.1 What Developers Write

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

**That's it.** 6 lines of meaningful configuration. Everything else is handled by the platform.

### 3.2 What Developers Do NOT Write

The Composition Function automatically handles:

- Cloud provider selection (AWS RDS in region X)
- Instance class mapping (`medium` → `db.r6g.xlarge` in prod, `db.t4g.medium` in dev)
- VPC/subnet/security group configuration
- Encryption at rest (KMS key) and in transit (TLS)
- IAM roles and policies
- Backup configuration and retention
- Monitoring and alerting setup
- Parameter groups and engine configuration
- Multi-AZ deployment (production only)
- CloudWatch log export
- Tags for cost allocation

### 3.3 How Developers Get Connection Details

```bash
# Check status
kubectl get postgresdb orders-db -n team-alpha
# NAME        STATUS   SIZE    VERSION   AGE
# orders-db   Ready    medium  15        5m

# Get connection details (synced by ESO from Secrets Manager)
kubectl get secret orders-db-conn -n team-alpha -o json | jq '.data | map_values(@base64d)'
# {
#   "host": "orders-db-abc123.cluster-xyz.us-east-1.rds.amazonaws.com",
#   "port": "5432",
#   "username": "app_orders",
#   "password": "...",
#   "database": "orders",
#   "connectionString": "postgresql://app_orders:...@orders-db-abc123..."
# }
```

### 3.4 Designing the Abstraction Layer for Extensibility

**The core maintainability question: How does adding a new resource type (e.g., Kafka, MongoDB) take hours, not weeks?**

#### Pattern: XRD + Composition Function + Provider Resource

Each new resource type requires exactly three artifacts:

1. **XRD** — The developer-facing API schema (what fields developers see)
2. **Composition** — References composition functions and maps XRD to managed resources
3. **Composition Function** — Logic for environment-aware defaults, security injection, and provider mapping

#### Template for new resource types:

```
new-resource-type/
├── xrd.yaml                    # API definition (v1alpha1)
├── composition.yaml            # Wires XRD to function
├── function/                   # Composition function (Go or Python)
│   ├── main.go
│   ├── fn_test.go              # Unit tests
│   └── Dockerfile
├── examples/
│   ├── claim-dev.yaml          # Example claims for each env
│   ├── claim-staging.yaml
│   └── claim-production.yaml
├── tests/
│   ├── render-dev.yaml         # crossplane render test fixtures
│   ├── render-prod.yaml
│   └── expected/               # Expected render outputs for assertion
└── README.md
```

**Adding a new resource type follows this process:**

1. Copy the template directory
2. Define the XRD schema (developer-facing fields only)
3. Implement the composition function (map developer intent → cloud resources)
4. Write render tests (`crossplane render` + diff against expected output)
5. Write Kyverno test cases for policy compliance
6. PR → CI validates → merge → Argo CD deploys

**Target time: 4–8 hours** for a resource type similar to existing ones (e.g., adding ElastiCache after RDS is done), because the composition function can reuse shared libraries for environment mapping, security injection, and tagging.

### 3.5 API Versioning Strategy

```
v1alpha1 (initial release)
  │
  │  Additive-only changes (new optional fields)
  │  No removal of fields, no semantic changes
  │
  ▼
v1beta1 (after 2+ months of production use by 3+ teams)
  │
  │  Schema frozen. Only bug fixes.
  │  Minimum 3-month support overlap with v1alpha1.
  │  v1alpha1 claims continue to work (served as v1beta1 internally).
  │
  ▼
v1 (after 3+ months at v1beta1 with no schema changes)
  │
  │  Stable. Breaking changes require new XRD.
  │  Indefinite support.
```

**Breaking change strategy:** When a breaking change is needed (e.g., restructuring the `PostgresDatabase` API), create a new XRD (`PostgresDatabaseV2` or new API group `idp.example.com/v2alpha1`). Old XRD continues to work. Deprecation notice via Kyverno warning policy. Migration guide provided. Old XRD removed after all claims migrated (tracked via `kubectl get` counts).

**Crossplane-specific limitation:** Crossplane does not support conversion webhooks for XRDs. All versions must have compatible schemas (the "None" conversion strategy). This means:
- New optional fields: safe to add at any version
- Removed fields: NOT safe — requires new XRD
- Renamed fields: NOT safe — requires new XRD
- Changed field semantics: NOT safe — requires new XRD

This is the most important maintainability constraint. The platform team must design XRD schemas carefully upfront, because changing them is expensive.

---

## 4. Security and Compliance (SOC2 Type II)

### 4.1 SOC2 Control Mapping

| SOC2 Criterion | Control | Implementation |
|----------------|---------|----------------|
| CC6.1 — Logical Access | RBAC + Namespace isolation | Argo CD projects per team, K8s RBAC per namespace, Crossplane claims scoped to namespace |
| CC6.3 — Access Revocation | SSO integration + automated deprovisioning | Argo CD SSO via Dex → corporate IdP. Namespace access tied to team membership. |
| CC6.6 — Encryption in Transit | TLS everywhere | Kyverno policy enforces `encryption.inTransit: true` on all claims. cert-manager for internal TLS. |
| CC6.7 — Encryption at Rest | KMS encryption | Composition functions inject KMS key references. Kyverno policy rejects claims without encryption in staging/production. |
| CC7.1 — Monitoring | Prometheus + Alertmanager | Infrastructure metrics, provisioning events, policy violations all monitored. |
| CC7.2 — Incident Response | PagerDuty integration + runbooks | Alertmanager routes to PagerDuty. Runbooks in Git alongside alert definitions. |
| CC8.1 — Change Management | GitOps | ALL changes go through Git PRs. No kubectl apply in production. Argo CD enforces Git as single source of truth. |
| A1.2 — Availability | Multi-AZ, backups | Composition functions enforce multi-AZ and backup retention in production. Kyverno validates. |

### 4.2 Automatic Security Enforcement via Kyverno

```yaml
# Policy: All databases in staging/production must have encryption
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata:
  name: require-database-encryption
spec:
  validationFailureAction: Enforce
  rules:
    - name: require-encryption-at-rest
      match:
        any:
          - resources:
              kinds:
                - PostgresDatabase
                - MySQLDatabase
              namespaceSelector:
                matchLabels:
                  environment: production
          - resources:
              kinds:
                - PostgresDatabase
                - MySQLDatabase
              namespaceSelector:
                matchLabels:
                  environment: staging
      validate:
        message: "Databases in staging/production must have encryption enabled"
        pattern:
          spec:
            encryption:
              atRest: true

# Policy: Mutate all dev databases to use smallest size
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata:
  name: enforce-dev-sizing
spec:
  rules:
    - name: cap-dev-database-size
      match:
        resources:
          kinds:
            - PostgresDatabase
          namespaceSelector:
            matchLabels:
              environment: dev
      mutate:
        patchStrategicMerge:
          spec:
            size: small
            highAvailability: false
```

### 4.3 Audit Trail

1. **Git history** — Every infrastructure change has a commit, PR, reviewer, and timestamp.
2. **Argo CD audit log** — Syncs, rollbacks, and manual interventions logged with user identity.
3. **Kubernetes audit log** — API server audit policy captures all Crossplane claim operations.
4. **CloudTrail** — AWS API calls from Crossplane providers logged in CloudTrail.
5. **Kyverno policy reports** — `PolicyReport` CRs provide a snapshot of compliance state at any point.

### 4.4 Access Control Model

```
Platform Team (15 people)
  └─→ Full access to management cluster
  └─→ Can modify XRDs, Compositions, Policies
  └─→ Access via SSO + MFA + short-lived credentials

App Team Leads
  └─→ Approve PRs for their team's claims
  └─→ Read access to management cluster (their namespace only)
  └─→ Cannot modify platform components

App Developers (50+)
  └─→ Create/modify claims in their team's Git repo
  └─→ Read connection secrets in their namespace
  └─→ No direct cluster access (GitOps-only workflow)
  └─→ Optional: read-only kubectl for status checking
```

---

## 5. Migration Strategy: 200+ Terraform Resources

### 5.1 Phased Approach

**Phase 0: Inventory and Classification (Week 1)**

```bash
# Enumerate all Terraform-managed resources
terraform state list | wc -l  # Expected: 200+

# Classify by type
terraform state list | sed 's/\[.*//; s/\..*$//' | sort | uniq -c | sort -rn
# Example output:
#  45 aws_db_instance
#  38 aws_elasticache_cluster
#  30 aws_s3_bucket
#  25 aws_security_group
#  20 aws_iam_role
#  ...
```

Classify each resource into:
- **Tier 1 — Stateless/recreatable:** S3 buckets (empty), security groups, IAM roles → Migrate first
- **Tier 2 — Stateful but non-critical:** Dev/staging databases, caches → Migrate second
- **Tier 3 — Production stateful:** Production databases, critical caches → Migrate last, with extreme care

**Phase 1: Observe-Only Import (Weeks 2–4)**

Use Crossplane's `Observe` management policy to import existing resources without taking control:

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

This creates a Crossplane managed resource that **reads** the current state from AWS but **never modifies or deletes** it. Terraform remains the source of truth.

**Benefits:**
- Validates that Crossplane can correctly observe the resource
- Tests provider connectivity and IAM permissions
- No risk to production

**Phase 2: Dual-Management with Terraform Lock (Weeks 4–8)**

For each resource being migrated:

1. Add `lifecycle { prevent_destroy = true }` to Terraform
2. Create Crossplane claim pointing to the existing resource
3. Switch Crossplane management policy from `Observe` to `*` (full management)
4. Remove resource from Terraform state: `terraform state rm aws_db_instance.orders_db`
5. Verify Crossplane reconciliation shows no drift
6. Remove Terraform configuration file for the resource

**Rollback plan:** If Crossplane shows unexpected drift or issues:
1. Re-import into Terraform: `terraform import aws_db_instance.orders_db <resource-id>`
2. Remove Crossplane claim
3. Investigate and fix before retrying

**Phase 3: New Resources via Crossplane Only (Week 4+)**

All new infrastructure requests go through the IDP from week 4 onward. This forces real usage of the platform while legacy migration continues in parallel.

### 5.2 Coexistence Architecture

```
┌──────────────────────────────────────────────┐
│            Infrastructure State               │
│                                              │
│  ┌─────────────────┐  ┌──────────────────┐   │
│  │  Terraform       │  │  Crossplane      │   │
│  │  (legacy, shrink)│  │  (new, growing)  │   │
│  │                  │  │                  │   │
│  │  - Prod DBs      │  │  - All new infra │   │
│  │  - Legacy VPCs   │  │  - Migrated DBs  │   │
│  │  - Old IAM       │  │  - New caches    │   │
│  └─────────────────┘  └──────────────────┘   │
│                                              │
│  Shared: AWS account, VPCs, subnets          │
│  Rule: No resource managed by BOTH systems   │
└──────────────────────────────────────────────┘
```

**Critical invariant:** A resource is managed by Terraform XOR Crossplane, never both. The `crossplane.io/external-name` annotation and Terraform state file are the sources of truth for ownership.

### 5.3 Using provider-terraform for Complex Modules

For Terraform modules that are too complex to rewrite as native Crossplane compositions immediately (e.g., VPC with dozens of resources), use `provider-terraform` (or `provider-opentofu` for BSL-free operation):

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

**Important:** `provider-terraform` is frozen at Terraform 1.5.7 (pre-BSL). For long-term maintainability, plan to use `provider-opentofu` or migrate to native Crossplane providers. The provider-terraform approach is a **bridge**, not a destination.

---

## 6. Cost Management

### 6.1 Environment-Appropriate Sizing

Sizes are defined centrally in the Composition Function and enforced by Kyverno:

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

### 6.2 Cost Controls

| Control | Implementation |
|---------|----------------|
| Dev auto-shutdown | Kyverno generates a CronJob to stop dev databases nightly |
| Size caps per environment | Kyverno rejects `large` in dev, mutates to `small` |
| Mandatory cost tags | Composition functions inject `team`, `environment`, `service` tags on all resources |
| Budget alerts | OpenCost tracks per-team spend; Alertmanager fires when threshold exceeded |
| Idle resource detection | Prometheus queries for databases with 0 connections for >7 days; alert to team |
| PR cost preview | CI step estimates monthly cost diff using Infracost or Kubecost prediction |

### 6.3 Cost Visibility

```bash
# CLI cost query (via kubectl plugin or script)
kubectl cost --namespace team-alpha --period monthly
# RESOURCE          TYPE           MONTHLY COST
# orders-db         PostgresDB     $450.00
# sessions-cache    RedisCache     $120.00
# uploads-bucket    ObjectStorage  $15.00
# TOTAL                            $585.00
```

---

## 7. Operational Model

### 7.1 Platform Team Structure (15 people)

| Role | Count | Responsibilities |
|------|-------|-----------------|
| Platform Lead | 1 | Architecture decisions, roadmap, stakeholder management |
| Core Platform Engineers | 4 | Crossplane XRDs, compositions, functions. Provider management. |
| GitOps/CI Engineers | 2 | Argo CD, GitHub Actions pipelines, promotion workflows |
| Security/Compliance Engineers | 2 | Kyverno policies, SOC2 controls, audit, ESO configuration |
| Reliability Engineers | 3 | Monitoring, alerting, incident response, capacity planning |
| Developer Experience Engineers | 2 | CLI tools, documentation, onboarding, feedback loops |
| Migration Engineer | 1 | Terraform migration (temporary role, transitions to core after migration) |

### 7.2 Diagnostic Path: When a Resource Fails to Provision

```
1. Developer reports: "My database is stuck in 'Provisioning'"

2. Operator checks claim status:
   kubectl describe postgresdb orders-db -n team-alpha
   → Look at Conditions and Events

3. Check composite resource (XR):
   kubectl get composite -l crossplane.io/claim-name=orders-db
   kubectl describe <xr-name>
   → Look at composed resource statuses

4. Check managed resources:
   kubectl get managed -l crossplane.io/claim-name=orders-db
   kubectl describe <managed-resource>
   → Look at "Synced" and "Ready" conditions
   → Events show cloud API errors

5. Check provider logs:
   kubectl logs -n crossplane-system deployment/provider-aws-rds -f
   → Search for resource name
   → Common: IAM permission denied, quota exceeded, invalid parameter

6. Check composition function logs (if function errored):
   kubectl logs -n crossplane-system deployment/function-<name>

7. (v2.2) Use pipeline inspector (alpha):
   → Intercepts function request/response for detailed debugging

8. Remediate:
   → Fix cloud-side issue (IAM, quota) → Crossplane auto-retries
   → Fix composition bug → PR → merge → Argo CD syncs → auto-retries
   → Fix claim spec → developer updates claim → reconciliation restarts
```

### 7.3 Platform Self-Monitoring

**Preventing configuration drift of platform components themselves:**

1. **Argo CD manages its own configuration** — Argo CD Application for the management cluster's own components (app-of-apps pattern).
2. **Kyverno policies on platform namespace** — Validate that platform components match expected configurations.
3. **Helm chart version pinning** — All platform components installed via Helm with exact version pins in Git.
4. **Renovate Bot** — Automated PRs for dependency updates (provider versions, Helm charts, base images). PRs include changelog diffs for review.
5. **Drift detection alerts** — Argo CD `OutOfSync` status for any platform component triggers PagerDuty alert.

### 7.4 On-Call Model

```
Primary on-call: 1 platform engineer (weekly rotation)
Secondary on-call: 1 platform engineer (backup)

Escalation:
  P1 (production provisioning broken): Page primary → 15min response
  P2 (staging/dev broken): Page primary → 1hr response
  P3 (degraded but functional): Next business day

Runbooks: Stored in Git alongside alert definitions
  alerts/
  ├── crossplane-provider-unhealthy.yaml
  ├── crossplane-provider-unhealthy.md    # Runbook
  ├── argocd-sync-failed.yaml
  ├── argocd-sync-failed.md               # Runbook
  └── ...
```

---

## 8. Platform Upgrade and Lifecycle Management

### 8.1 Crossplane Upgrade Strategy

```
Upgrade cadence: Quarterly (align with Crossplane minor releases)
Upgrade path: Always one minor version at a time

Pre-upgrade checklist:
  □ Read release notes and breaking changes
  □ Check provider compatibility matrix
  □ Run crossplane beta validate against all compositions
  □ Test upgrade in dev cluster first
  □ Test upgrade in staging cluster
  □ Schedule production upgrade during maintenance window
  □ Verify all managed resources show Ready=True post-upgrade

Rollback plan:
  □ Helm rollback crossplane (keeps CRDs, rolls back controllers)
  □ Provider revisions allow instant rollback (change package version)
  □ XRDs and compositions are in Git — revert commit to roll back
```

### 8.2 Provider Version Management

```yaml
# Pin provider versions explicitly in Git
apiVersion: pkg.crossplane.io/v1
kind: Provider
metadata:
  name: provider-aws-rds
spec:
  package: xpkg.crossplane.io/upbound/provider-aws-rds:v1.18.0
  # Crossplane creates ProviderRevision objects for each version
  # Old revisions are retained for rollback
  # Only one revision is ACTIVE at a time
```

**Multi-cloud provider lifecycle:**

| Provider | Maturity | Strategy |
|----------|----------|----------|
| AWS | Stable | Pin to latest stable. Quarterly upgrades. |
| GCP | Beta (for IDP) | Start with core services only. Track stable releases. |
| Azure | Alpha (for IDP) | Install when needed. Accept more frequent breaking changes. |

Provider family architecture means upgrading `provider-aws-rds` does NOT affect `provider-aws-s3`. Blast radius is limited to one service per upgrade.

### 8.3 Testing Pipeline for Platform Changes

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
  │   └─→ Same verification, against real cloud resources
  │
  └─→ Merge → Argo CD syncs to production
```

Platform changes follow the **same GitOps promotion flow** as application infrastructure. The platform team eats its own dogfood.

---

## 9. Implementation Sequence

### Phase 1: Foundation (Weeks 1–3) — 8 people

**Goal:** Management cluster running, GitOps operational, first resource type working end-to-end.

| Week | Deliverable | People |
|------|-------------|--------|
| 1 | EKS management cluster provisioned (Terraform, ironically — but this is the last Terraform we write) | 2 |
| 1 | Argo CD v3.x installed, SSO configured, app-of-apps pattern | 2 |
| 1 | Crossplane v2.2 installed, AWS provider family configured | 2 |
| 1 | Kyverno 1.16 installed, baseline security policies | 1 |
| 1 | ESO installed, AWS Secrets Manager SecretStore configured | 1 |
| 2 | First XRD: `PostgresDatabase` (v1alpha1) with composition function | 3 |
| 2 | Environment overlays (dev/staging/prod) with Kustomize | 1 |
| 2 | CI pipeline for platform repo (validate, render, test) | 2 |
| 2 | Monitoring stack deployed (Prometheus, Grafana, Loki) | 2 |
| 3 | End-to-end test: developer claim → provisioned RDS → connection secret | 3 |
| 3 | SOC2 policies: encryption, access control, audit logging | 2 |
| 3 | Developer documentation and onboarding guide | 2 |
| 3 | On-call setup, runbooks, alerting | 1 |

**Milestone:** One app team can provision a PostgreSQL database via GitOps with automatic encryption and audit trail.

### Phase 2: Expand Resource Types + Begin Migration (Weeks 4–6) — 12 people

| Week | Deliverable | People |
|------|-------------|--------|
| 4 | Second XRD: `RedisCache` (v1alpha1) | 2 |
| 4 | Third XRD: `ObjectStorage` (S3, v1alpha1) | 2 |
| 4 | Terraform inventory + classification of 200+ resources | 1 |
| 4 | Begin Observe-only import of Tier 1 resources | 2 |
| 4 | Cost management: OpenCost, tagging policies, budget alerts | 2 |
| 4 | Onboard 2 more app teams | 2 |
| 4 | SOC2 audit preparation: evidence collection, policy documentation | 1 |
| 5 | Fourth XRD: `NetworkPolicy` / VPC peering | 2 |
| 5 | Migrate Tier 1 resources (stateless) from Terraform to Crossplane | 2 |
| 5 | Multi-environment promotion workflow validated end-to-end | 2 |
| 5 | Cost visibility dashboard per team | 1 |
| 5 | Additional Kyverno policies from SOC2 gap analysis | 2 |
| 5 | Developer CLI tooling (kubectl plugins for common operations) | 1 |
| 5 | Platform change testing pipeline operational | 2 |
| 6 | Begin Tier 2 migration (dev/staging databases) | 3 |
| 6 | Onboard remaining app teams (batch) | 2 |
| 6 | SOC2 audit dry run | 2 |
| 6 | Incident response drill | 1 |
| 6 | Remaining refinements and bug fixes | 4 |

**Milestone:** 4 resource types available. 50% of teams onboarded. Tier 1 Terraform migration complete. SOC2 controls demonstrated.

### Phase 3: Production Migration + SOC2 Audit (Weeks 7–8) — 15 people

| Week | Deliverable | People |
|------|-------------|--------|
| 7 | Begin Tier 3 migration (production databases) — one at a time, during maintenance windows | 4 |
| 7 | SOC2 Type II audit begins — present controls, evidence, audit trail | 3 |
| 7 | All app teams onboarded and using self-service | 2 |
| 7 | XRD API review — promote stable APIs from v1alpha1 to v1beta1 | 2 |
| 7 | GCP provider evaluation and proof-of-concept | 2 |
| 7 | Platform reliability improvements based on operational experience | 2 |
| 8 | Complete Tier 3 migration (all production resources under Crossplane) | 4 |
| 8 | SOC2 audit evidence finalization | 2 |
| 8 | Decommission Terraform state files (archive, don't delete) | 1 |
| 8 | Retrospective and roadmap for months 3–6 | 2 |
| 8 | Documentation and knowledge base updates | 2 |
| 8 | Begin GCP multi-cloud composition design | 4 |

**Milestone:** Full self-service IDP operational. SOC2 audit underway. Terraform migration complete. Multi-cloud design started.

### Post-Phase 3 Roadmap (Months 3–6)

- GCP provider integration (month 3–4)
- Azure provider integration (month 5–6)
- Backstage developer portal (month 4–5) — adds UI on top of the working backend
- Advanced resource types (Kafka, MongoDB, custom VPCs)
- API promotion: v1alpha1 → v1beta1 → v1 based on stability
- Self-service namespace provisioning
- Service mesh integration

---

## 10. Key Maintainability Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| XRD schema painted into a corner | High | High | Start v1alpha1. Keep schemas minimal. Document that breaking changes = new XRD. |
| Crossplane provider bugs | Medium | High | Pin versions. Test in dev/staging first. Provider revisions enable instant rollback. |
| Composition function complexity growth | High | Medium | Shared libraries for common patterns (env mapping, security injection). Unit tests mandatory. Code review by 2+ platform engineers. |
| Argo CD major version upgrade breaks workflows | Low | Medium | Quarterly upgrade cadence. Test in dev cluster. Read all migration guides. |
| Team knowledge concentration (bus factor) | Medium | High | Pair programming on compositions. Rotate on-call. Document everything in Git. |
| Terraform migration causes production incident | Medium | Critical | Observe-only first. One resource at a time for Tier 3. Maintenance windows. Terraform import as rollback. |
| SOC2 audit finds gaps in controls | Medium | High | Week 6 dry run. Gap analysis with compliance team. Kyverno PolicyReports as evidence. |
| Developer adoption resistance | Medium | Medium | DX engineers embedded with app teams during onboarding. Feedback loop → rapid iteration on XRD schemas. |

---

## 11. Decision Records

### ADR-001: Crossplane over Terraform Operator

**Context:** Both can manage cloud resources from Kubernetes. Terraform Operator runs Terraform plans; Crossplane uses native Kubernetes controllers.

**Decision:** Crossplane, because:
- Continuous reconciliation (not run-once)
- Composition functions enable abstraction without a scripting layer
- XRDs create proper Kubernetes APIs with validation, RBAC, and status
- Provider family architecture limits blast radius
- Active CNCF project with clear v2 roadmap

**Consequence:** Team must learn Crossplane's composition model. XRD schema evolution is more constrained than Terraform variable changes.

### ADR-002: Kyverno over OPA Gatekeeper

**Context:** Both enforce policies on Kubernetes resources.

**Decision:** Kyverno, because:
- Mutation support (inject defaults, enforce standards) — critical for our "developers don't configure security" model
- YAML-based policies match team's existing skills
- Generate policies create audit resources automatically
- CEL-based policies (1.16) align with Kubernetes direction
- Testing CLI (`kyverno test`) enables CI validation

**Consequence:** Kyverno is less flexible than Rego for very complex logic. Accepted trade-off for maintainability.

### ADR-003: Backend-First, Portal Later

**Context:** Backstage or similar portals provide developer UIs but add operational burden.

**Decision:** Build the entire platform as GitOps + CLI first. Add Backstage in month 4–5.

**Rationale:**
- Forces good API design (if the YAML is painful, fix the abstraction, don't hide it behind a form)
- Reduces initial scope for a 15-person team with 8-week SOC2 deadline
- Portal is a consumer of the API, not the API itself
- GitOps workflow satisfies SOC2 change management requirements without a portal

**Consequence:** Initial developer experience is YAML + Git. Some developers will find this unfamiliar. Mitigated by examples, templates, and DX engineers.

---

## Appendix A: Example Resource Type Catalog (Day 1 Target)

```yaml
# PostgresDatabase — Managed PostgreSQL
apiVersion: idp.example.com/v1alpha1
kind: PostgresDatabase
spec:
  version: "15" | "16"
  size: small | medium | large
  purpose: string (for audit/documentation)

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

## Appendix B: Sources and Documentation References

- [Crossplane v2.2 Composition Revisions](https://docs.crossplane.io/latest/composition/composition-revisions/)
- [Crossplane v2.2 XRD Documentation](https://docs.crossplane.io/latest/composition/composite-resource-definitions/)
- [Crossplane v2 — What's New](https://docs.crossplane.io/latest/whats-new/)
- [Crossplane v2 Upgrade Guide](https://docs.crossplane.io/latest/guides/upgrade-to-crossplane-v2/)
- [Crossplane Import Existing Resources](https://docs.crossplane.io/latest/guides/import-existing-resources/)
- [Crossplane Troubleshooting Guide](https://docs.crossplane.io/latest/guides/troubleshoot-crossplane/)
- [Crossplane CLI Command Reference](https://docs.crossplane.io/latest/cli/command-reference/)
- [Crossplane v2 XRD and Composition Version Management](https://tinfoilcipher.co.uk/2025/10/28/crossplane-v2-xrd-and-composition-version-management/)
- [Migrating to Crossplane with Provider-Terraform](https://blog.upbound.io/migrating-with-provider-terraform)
- [Crossplane Provider Families (Upbound)](https://docs.upbound.io/manuals/packages/providers/provider-families/)
- [Argo CD Upgrade Overview](https://argo-cd.readthedocs.io/en/latest/operator-manual/upgrading/overview/)
- [Argo CD v2.14 to 3.0 Migration](https://argo-cd.readthedocs.io/en/stable/operator-manual/upgrading/2.14-3.0/)
- [Kyverno 1.16 Release Announcement](https://kyverno.io/blog/2025/11/10/announcing-kyverno-release-1.16/)
- [Kyverno Releases and Support Policy](https://kyverno.io/docs/releases/)
- [External Secrets Operator Stability and Support](https://external-secrets.io/latest/introduction/stability-support/)
- [XRD Conversion Support Discussion](https://github.com/crossplane/crossplane/issues/2608)
- [XRD Schema Version Migration Discussion](https://github.com/crossplane/crossplane/issues/6964)
