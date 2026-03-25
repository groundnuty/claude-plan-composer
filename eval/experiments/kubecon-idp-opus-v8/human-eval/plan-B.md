# Plan

## Backend-First Internal Developer Platform — Comprehensive Design

### Executive Summary

This plan designs a Kubernetes-native Internal Developer Platform (IDP) for a 15-person platform engineering team serving 50+ application developers. The platform follows a backend-first philosophy: robust GitOps-driven infrastructure automation that works entirely via CLI and declarative manifests before any portal UI is considered. The architecture uses Crossplane as the infrastructure control plane, ArgoCD for GitOps delivery, Kyverno for policy enforcement, and External Secrets Operator for secrets management — all running on AWS EKS with a clear abstraction layer enabling multi-cloud expansion within 6 months.

---

## 1. Technology Selection

### 1.1 Infrastructure Provisioning: Crossplane

**Choice**: Crossplane v2.x (CNCF Incubating project)

**Justification**:
- **Kubernetes-native**: Extends the Kubernetes API with Custom Resource Definitions (CRDs) to manage cloud resources. Developers and platform engineers use the same tooling (kubectl, Helm, ArgoCD) for both applications and infrastructure.
- **Continuous reconciliation**: Unlike Terraform's "plan and apply" model, Crossplane continuously monitors infrastructure state and auto-corrects drift — critical for SOC2 compliance (CC7.1 configuration management).
- **Composable abstractions**: Composite Resource Definitions (XRDs) and Compositions let the platform team build high-level, opinionated APIs that hide cloud-specific complexity from developers. A developer requests a "Database" — the platform decides RDS configuration, encryption, networking, and sizing based on environment tier.
- **Multi-cloud architecture**: Provider packages (provider-aws, provider-gcp, provider-azure) are swappable behind the same XRD API. Developers write claims against the platform's API, not against cloud-specific resources.
- **Terraform coexistence**: Crossplane's provider-terraform allows wrapping existing Terraform modules as Crossplane managed resources, enabling gradual migration without rewriting everything.

### 1.2 GitOps Delivery: ArgoCD

**Choice**: ArgoCD v2.x

**Justification**:
- **Declarative, Git-as-source-of-truth**: All infrastructure changes flow through Git pull requests — providing the change management audit trail SOC2 requires (CC8.1).
- **Proven Crossplane integration**: ArgoCD's annotation-based resource tracking and configurable QPS settings handle Crossplane's large CRD footprint. The App-of-Apps pattern manages the full platform stack.
- **Multi-environment promotion**: ApplicationSets with Git generators enable automated promotion from dev → staging → production with environment-specific overlays.
- **RBAC and SSO**: ArgoCD's built-in RBAC integrates with OIDC/SAML providers, restricting who can sync what to which environment.

### 1.3 Policy Enforcement: Kyverno

**Choice**: Kyverno (CNCF Incubating project)

**Justification**:
- **YAML-native policies**: Platform engineers write policies in YAML — the same language as every other Kubernetes manifest. No Rego learning curve. This matters for a 15-person team where everyone needs to contribute policies.
- **Validate, mutate, and generate**: Kyverno can reject non-compliant resources (validation), auto-inject required fields like encryption settings (mutation), and auto-create companion resources like NetworkPolicies (generation).
- **Retroactive enforcement**: Policies apply to existing resources, not just new admissions — essential for auditing the current cluster state against SOC2 controls.
- **Rich policy library**: Pre-built policies for Pod Security Standards, best practices, and common compliance patterns accelerate time-to-compliance for the 8-week SOC2 deadline.

### 1.4 Secret Management: External Secrets Operator + AWS Secrets Manager

**Choice**: External Secrets Operator (ESO) syncing from AWS Secrets Manager

**Justification**:
- **Cloud-native backend**: AWS Secrets Manager provides automatic rotation, encryption with AWS KMS, and CloudTrail audit logging — all SOC2 requirements handled by a managed service.
- **Kubernetes-native sync**: ESO creates native Kubernetes Secrets from external stores, making them consumable by any workload without application changes.
- **Multi-cloud portable**: ESO supports AWS Secrets Manager, GCP Secret Manager, Azure Key Vault, and HashiCorp Vault. Switching backends requires only a SecretStore configuration change — no application modifications.
- **No self-hosted Vault overhead**: Running production Vault requires dedicated operational expertise. AWS Secrets Manager offloads this to AWS while ESO provides the Kubernetes integration layer.

### 1.5 Observability: Prometheus + Grafana + Loki + Falco

| Component | Purpose |
|-----------|---------|
| **Prometheus + Grafana** | Metrics collection and dashboards for platform health, Crossplane reconciliation latency, resource provisioning time |
| **Loki** | Log aggregation for audit trails, Crossplane controller logs, ArgoCD sync events |
| **Falco** | Runtime security monitoring — detects anomalous behavior in the platform control plane (SOC2 CC6.8) |
| **Kubernetes Audit Logs** | API server audit logging forwarded to Loki for SOC2 access monitoring (CC6.1) |

### 1.6 Cost Management: Kubecost

**Choice**: Kubecost (open-source tier for initial deployment)

**Justification**: Provides per-namespace, per-label cost allocation. Integrates with Crossplane-managed resources via cloud billing APIs. Enables showback reports per team and per environment.

### Technology Stack Summary

| Layer | Tool | License |
|-------|------|---------|
| Kubernetes | AWS EKS | Managed |
| Infrastructure Provisioning | Crossplane v2.x | Apache 2.0 |
| GitOps | ArgoCD v2.x | Apache 2.0 |
| Policy Enforcement | Kyverno | Apache 2.0 |
| Secret Management | External Secrets Operator + AWS Secrets Manager | Apache 2.0 / Managed |
| Metrics & Dashboards | Prometheus + Grafana | Apache 2.0 |
| Logging | Loki | AGPL 3.0 |
| Runtime Security | Falco | Apache 2.0 |
| Cost Management | Kubecost | Apache 2.0 |
| Container Registry | AWS ECR | Managed |
| DNS | AWS Route 53 + ExternalDNS | Managed / Apache 2.0 |
| TLS | cert-manager + AWS ACM | Apache 2.0 / Managed |

---

## 2. Architecture

### 2.1 High-Level Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                        Git Repositories                         │
│  ┌──────────────┐  ┌──────────────┐  ┌───────────────────────┐  │
│  │ platform-     │  │ infra-       │  │ app-team-*            │  │
│  │ config        │  │ claims       │  │ (per-team repos)      │  │
│  │ (XRDs,        │  │ (developer   │  │ (app manifests +      │  │
│  │  Compositions,│  │  infra        │  │  infra claims)        │  │
│  │  Policies)    │  │  requests)   │  │                       │  │
│  └──────┬───────┘  └──────┬───────┘  └───────────┬───────────┘  │
│         │                 │                       │              │
└─────────┼─────────────────┼───────────────────────┼──────────────┘
          │                 │                       │
          ▼                 ▼                       ▼
┌─────────────────────────────────────────────────────────────────┐
│                    Management EKS Cluster                        │
│                                                                  │
│  ┌──────────────┐  ┌──────────────┐  ┌───────────────────────┐  │
│  │   ArgoCD     │  │  Crossplane  │  │      Kyverno          │  │
│  │              │◄─┤  Control     │◄─┤  (Policy Engine)      │  │
│  │  (GitOps     │  │  Plane       │  │                       │  │
│  │   Engine)    │  │              │  │  - Validate claims    │  │
│  │              │  │  - XRDs      │  │  - Mutate defaults    │  │
│  │  - Sync Git  │  │  - Comps     │  │  - Generate audit     │  │
│  │    to cluster│  │  - Providers │  │    resources          │  │
│  └──────────────┘  └──────┬───────┘  └───────────────────────┘  │
│                           │                                      │
│  ┌──────────────┐  ┌──────┴───────┐  ┌───────────────────────┐  │
│  │   ESO        │  │  Cloud       │  │   Observability       │  │
│  │  (Secrets)   │  │  Providers   │  │   Stack               │  │
│  │              │  │              │  │                       │  │
│  │  AWS Secrets │  │  - AWS       │  │  Prometheus, Grafana, │  │
│  │  Manager     │  │  - (GCP)     │  │  Loki, Falco          │  │
│  │  ──► K8s     │  │  - (Azure)   │  │                       │  │
│  │    Secrets   │  │              │  │                       │  │
│  └──────────────┘  └──────┬───────┘  └───────────────────────┘  │
│                           │                                      │
└───────────────────────────┼──────────────────────────────────────┘
                            │
                            ▼
┌─────────────────────────────────────────────────────────────────┐
│                      AWS Cloud Resources                         │
│                                                                  │
│   ┌────────┐  ┌────────────┐  ┌─────┐  ┌─────────┐  ┌──────┐  │
│   │ RDS    │  │ ElastiCache│  │ S3  │  │ VPC/    │  │ SQS/ │  │
│   │        │  │            │  │     │  │ Subnets │  │ SNS  │  │
│   └────────┘  └────────────┘  └─────┘  └─────────┘  └──────┘  │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
```

### 2.2 Repository Structure

```
platform-config/                    # Owned by platform team
├── crossplane/
│   ├── providers/                  # Cloud provider installations
│   │   ├── provider-aws.yaml
│   │   ├── provider-terraform.yaml # For migration period
│   │   └── provider-configs/
│   ├── xrds/                       # API definitions
│   │   ├── database.yaml           # XDatabase XRD
│   │   ├── cache.yaml              # XCache XRD
│   │   ├── objectstore.yaml        # XObjectStore XRD
│   │   ├── messagequeue.yaml       # XMessageQueue XRD
│   │   └── network.yaml            # XNetwork XRD
│   └── compositions/               # Implementation per cloud/env
│       ├── aws/
│       │   ├── database-dev.yaml
│       │   ├── database-staging.yaml
│       │   ├── database-prod.yaml
│       │   ├── cache-dev.yaml
│       │   ├── cache-staging.yaml
│       │   ├── cache-prod.yaml
│       │   └── ...
│       └── gcp/                    # Added in Phase 3
│           └── ...
├── policies/
│   ├── compliance/
│   │   ├── require-encryption.yaml
│   │   ├── require-labels.yaml
│   │   ├── restrict-public-access.yaml
│   │   └── enforce-backup-policy.yaml
│   ├── cost/
│   │   ├── dev-instance-limits.yaml
│   │   ├── staging-instance-limits.yaml
│   │   └── prod-minimum-ha.yaml
│   └── security/
│       ├── network-policy-generation.yaml
│       ├── pod-security-standards.yaml
│       └── image-policy.yaml
├── argocd/
│   ├── app-of-apps.yaml
│   ├── applicationsets/
│   │   ├── platform-components.yaml
│   │   └── team-claims.yaml
│   └── projects/
│       ├── platform.yaml
│       ├── dev.yaml
│       ├── staging.yaml
│       └── production.yaml
├── observability/
│   ├── prometheus/
│   ├── grafana/
│   ├── loki/
│   └── falco/
└── secrets/
    └── external-secrets/
        ├── secret-stores.yaml
        └── cluster-external-secrets.yaml

infra-claims/                       # Developers submit PRs here
├── dev/
│   ├── team-payments/
│   │   ├── database.yaml           # XDatabase claim
│   │   ├── cache.yaml              # XCache claim
│   │   └── kustomization.yaml
│   └── team-identity/
│       └── ...
├── staging/
│   └── ...
└── production/
    └── ...
```

### 2.3 Data Flow: Developer Request to Provisioned Resource

```
Developer writes claim YAML
        │
        ▼
Developer opens PR in infra-claims repo
        │
        ▼
CI checks run:
  - YAML lint
  - Kyverno CLI dry-run (policy pre-check)
  - Cost estimation (Infracost or similar)
  - Required reviewers based on environment
        │
        ▼
PR approved and merged
  - dev: 1 peer reviewer
  - staging: 1 peer + 1 platform engineer
  - production: 2 platform engineers + team lead
        │
        ▼
ArgoCD detects Git change (webhook or polling)
        │
        ▼
ArgoCD syncs claim to management cluster namespace
        │
        ▼
Kyverno admission webhook:
  - Validates claim against policies
  - Mutates: injects environment defaults (encryption, sizing, tags)
  - Generates: NetworkPolicy, audit annotation
        │
        ▼
Crossplane XR controller processes claim:
  - Matches claim to Composition (based on environment label)
  - Creates managed resources (e.g., RDS instance, subnet group, security group)
        │
        ▼
Crossplane AWS provider provisions cloud resources
  - Creates RDS instance with encryption, backups, monitoring
  - Creates security groups, parameter groups
  - Writes connection details to Kubernetes Secret
        │
        ▼
ESO syncs connection secret to application namespace
        │
        ▼
Developer's application reads connection string from mounted Secret
```

### 2.4 Multi-Environment Promotion Model

Environments are modeled as:
1. **Separate directories** in the infra-claims repo (`dev/`, `staging/`, `production/`)
2. **Separate ArgoCD Projects** with different sync policies and RBAC
3. **Separate Crossplane Compositions** with environment-appropriate settings
4. **Separate Kyverno policies** that enforce tier-appropriate constraints

Promotion is a **new PR** copying the claim from one environment directory to the next, potentially with overrides. This is deliberate — production changes must go through the full PR review process.

| Aspect | Dev | Staging | Production |
|--------|-----|---------|------------|
| **ArgoCD Sync** | Auto-sync enabled | Manual sync + auto-prune | Manual sync, no auto-prune |
| **PR Reviewers** | 1 peer | 1 peer + 1 platform | 2 platform + lead |
| **Crossplane Composition** | Single-AZ, small instances, no HA | Multi-AZ optional, medium | Multi-AZ required, HA, large |
| **Kyverno Policies** | Allow db.t3.micro-small | Allow db.r6g.large-xlarge | Require db.r6g.xlarge+ |
| **Encryption** | Enforced (default KMS) | Enforced (env-specific KMS) | Enforced (dedicated KMS, CMK) |
| **Backups** | Daily, 1-day retention | Daily, 7-day retention | Hourly, 35-day retention, cross-region |
| **Deletion Protection** | Off | On | On + manual approval |

---

## 3. Developer Interface

### 3.1 What Developers Write

A developer requesting a PostgreSQL database writes this claim and submits it as a PR:

```yaml
# infra-claims/dev/team-payments/database.yaml
apiVersion: platform.example.com/v1alpha1
kind: Database
metadata:
  name: payments-db
  namespace: team-payments
  labels:
    team: payments
    environment: dev
spec:
  engine: postgresql
  version: "15"
  size: small          # t-shirt size: small | medium | large | xlarge
  storage: 20          # GB
```

That's it. **19 lines**. No VPC configuration, no security groups, no parameter groups, no KMS keys, no subnet groups, no CloudWatch alarms, no backup windows.

A Redis cache request:

```yaml
apiVersion: platform.example.com/v1alpha1
kind: Cache
metadata:
  name: payments-session-cache
  namespace: team-payments
  labels:
    team: payments
    environment: dev
spec:
  engine: redis
  version: "7"
  size: small
```

An S3 bucket:

```yaml
apiVersion: platform.example.com/v1alpha1
kind: ObjectStore
metadata:
  name: payments-receipts
  namespace: team-payments
  labels:
    team: payments
    environment: dev
spec:
  versioning: true
  lifecycleDeleteAfterDays: 365
```

### 3.2 What Developers Don't Write

The Composition and Kyverno policies handle ALL of the following automatically:

- **Encryption**: KMS key selection/creation, encryption-at-rest and in-transit configuration
- **Networking**: VPC placement, subnet group creation, security group rules
- **High availability**: Multi-AZ configuration, replica count (based on environment)
- **Backups**: Automated backup schedule, retention period, cross-region replication
- **Monitoring**: CloudWatch alarms, Prometheus exporters, dashboard provisioning
- **Tagging**: Cost allocation tags, ownership tags, environment tags
- **Instance sizing**: T-shirt sizes map to cloud-specific instance types per environment
- **Security groups**: Least-privilege network rules generated automatically
- **Parameter groups**: Engine-optimized parameter groups per environment tier
- **Deletion protection**: Enforced in staging/production
- **DNS records**: Internal DNS entries via ExternalDNS
- **Audit labels**: Creation timestamp, requesting user, PR reference

### 3.3 How Developers Get Connection Details

Connection details are automatically written to a Kubernetes Secret in the developer's namespace:

```bash
# Check provisioning status
kubectl get database payments-db -n team-payments
# NAME          READY   SYNCED   ENGINE       SIZE    AGE
# payments-db   True    True     postgresql   small   5m

# View connection details (secret auto-created by Crossplane)
kubectl get secret payments-db-conn -n team-payments -o yaml
# data:
#   host: payments-db-abc123.cluster-xyz.us-east-1.rds.amazonaws.com
#   port: "5432"
#   username: app_payments
#   password: <auto-generated>
#   database: payments
#   connectionString: postgresql://app_payments:...@payments-db-abc123...

# Use in application deployment
env:
  - name: DATABASE_URL
    valueFrom:
      secretKeyRef:
        name: payments-db-conn
        key: connectionString
```

### 3.4 CLI Helpers

The platform team provides a thin CLI wrapper (shell script or Go binary) for common operations:

```bash
# Scaffold a new claim
idp create database --name orders-db --engine postgresql --size medium --env dev

# Check resource status across environments
idp status --team payments

# Estimate cost before PR
idp cost-estimate infra-claims/dev/team-payments/database.yaml

# Promote a claim to the next environment
idp promote database payments-db --from dev --to staging
```

These are convenience wrappers — they generate YAML and open PRs. The platform works without them.

---

## 4. Security and Compliance (SOC2 Type II)

### 4.1 SOC2 Control Mapping

| SOC2 Control | Requirement | Platform Implementation |
|---|---|---|
| **CC6.1** Access Control | Restrict access to authorized users | OIDC SSO for kubectl/ArgoCD, RBAC per namespace, PR-based approval gates |
| **CC6.2** Authentication | Unique user IDs, MFA | OIDC integration with corporate IdP (Okta/Azure AD), MFA enforced at IdP level |
| **CC6.3** Authorization | Role-based access | Kubernetes RBAC: developers can only create claims in their namespace; platform team manages compositions |
| **CC6.6** Encryption in Transit | Protect data in motion | Kyverno policy enforces TLS on all database connections; service mesh mTLS for in-cluster traffic |
| **CC6.7** Encryption at Rest | Protect stored data | Kyverno policy rejects any resource without encryption; Compositions hardcode KMS encryption on all storage resources |
| **CC6.8** Threat Detection | Monitor for anomalies | Falco runtime monitoring; CloudTrail integration; anomaly alerts via Prometheus |
| **CC7.1** Configuration Management | Maintain secure configs | Crossplane continuous reconciliation auto-corrects drift; Kyverno audits existing resources |
| **CC7.2** Change Management | Controlled changes | All changes via Git PR with required reviews; ArgoCD audit log of every sync; no kubectl apply in production |
| **CC7.3** Vulnerability Management | Patch and update | Automated image scanning in CI; Kyverno blocks images without scan results |
| **CC8.1** Audit Trail | Log all changes | Git history, ArgoCD events, Kubernetes audit logs, CloudTrail — all forwarded to Loki with 1-year retention |
| **A1.2** Availability | Redundancy and failover | Production Compositions enforce Multi-AZ; backup policies automated per environment |

### 4.2 Encryption Strategy

**At Rest**:
- All RDS instances: AES-256 via AWS KMS (enforced by Composition — not optional)
- All S3 buckets: SSE-S3 or SSE-KMS (enforced by Kyverno mutation policy)
- All EBS volumes: Encrypted by default (AWS account-level setting + Kyverno validation)
- All ElastiCache: In-transit and at-rest encryption enabled
- Kubernetes Secrets: Encrypted at rest in etcd via AWS KMS envelope encryption on EKS

**In Transit**:
- RDS: `require_ssl` parameter group setting enforced in all Compositions
- ElastiCache: Transit encryption enabled in all Compositions
- S3: Bucket policy denying non-HTTPS access (generated by Composition)
- In-cluster: Istio/Linkerd mTLS or Cilium encryption for pod-to-pod traffic

**Key Management**:
- Dev: Shared AWS-managed KMS key per resource type
- Staging: Environment-specific customer-managed KMS keys
- Production: Per-team, per-resource-type customer-managed KMS keys with automatic rotation

### 4.3 Access Control Model

```
┌──────────────────────────────────────────────────────┐
│                  Identity Provider                    │
│              (Okta / Azure AD / etc.)                │
│                   MFA Enforced                       │
└──────────┬───────────────────────────┬───────────────┘
           │                           │
    OIDC Token                  OIDC Token
           │                           │
           ▼                           ▼
┌──────────────────┐        ┌──────────────────┐
│   ArgoCD RBAC    │        │  Kubernetes RBAC │
│                  │        │                  │
│  Platform Team:  │        │  Platform Team:  │
│  - All projects  │        │  - cluster-admin │
│  - Sync prod     │        │  - crossplane ns │
│                  │        │                  │
│  Dev Team:       │        │  Dev Team:       │
│  - Own project   │        │  - Own namespace │
│  - View only     │        │  - Create claims │
│  - No prod sync  │        │  - Read secrets  │
└──────────────────┘        └──────────────────┘
```

**Namespace isolation**: Each team gets a dedicated namespace. Kubernetes RBAC restricts claim creation to the team's namespace. Network policies isolate namespace traffic.

**Production lockdown**: Developers cannot directly kubectl apply to production. All production changes must go through Git PR → ArgoCD sync. ArgoCD production project requires manual sync by platform team member.

**Break-glass procedure**: Emergency access via temporary RBAC role binding with automatic expiration (2-hour TTL), logged in audit trail, requires VP approval via PagerDuty.

### 4.4 Audit Trail Architecture

```
Git History ──────────► Who changed what, when, why (PR description)
ArgoCD Events ────────► What was synced, by whom, sync result
K8s Audit Logs ───────► All API server requests (especially secrets access)
CloudTrail ───────────► All AWS API calls from Crossplane
Crossplane Events ────► Resource lifecycle events (create, update, delete)
Kyverno Policy Reports► Policy violations and enforcement actions
         │
         ▼
    Loki (Central Log Store)
         │
         ▼
    Grafana Dashboards + Alerting
    - SOC2 compliance dashboard
    - Policy violation trends
    - Access anomaly detection
    - Change frequency reports
```

**Retention**: All audit logs retained for 1 year (SOC2 requirement). Archived to S3 Glacier after 90 days.

---

## 5. Migration Strategy

### 5.1 Principles

1. **No big bang** — migrate one resource type at a time
2. **No downtime** — use Crossplane's observe-then-manage pattern
3. **Reversible** — every step has a rollback plan
4. **Coexistence** — Terraform and Crossplane manage different resources simultaneously during transition

### 5.2 Migration Phases

#### Phase M1: Inventory and Categorize (Week 1-2)

1. Export full Terraform state inventory: `terraform state list` across all workspaces
2. Categorize all 200+ resources by type, criticality, and environment:
   - **Low risk**: S3 buckets, SQS queues, SNS topics (~80 resources)
   - **Medium risk**: ElastiCache clusters, non-production RDS (~70 resources)
   - **High risk**: Production RDS, VPC networking (~50 resources)
3. Map each Terraform resource to its Crossplane equivalent Managed Resource
4. Identify resources with no native Crossplane provider support → these use provider-terraform

#### Phase M2: Shadow Mode — Observe Only (Week 3-4)

For each resource category, starting with low-risk:

```yaml
# Import existing S3 bucket into Crossplane as observe-only
apiVersion: s3.aws.upbound.io/v1beta1
kind: Bucket
metadata:
  name: payments-receipts-imported
  annotations:
    crossplane.io/external-name: payments-receipts-prod-bucket
spec:
  managementPolicies: ["Observe"]   # READ ONLY - Crossplane does not modify
  forProvider:
    region: us-east-1
  providerConfigRef:
    name: aws-production
```

- Crossplane observes and reports status but makes NO changes
- Terraform continues to manage the resource
- Compare Crossplane's observed state with Terraform state for validation
- Run for 2+ weeks to build confidence

#### Phase M3: Transfer Management (Week 5-8)

For validated resources, transfer management from Terraform to Crossplane:

1. **Freeze Terraform changes** for the specific resource (remove from Terraform state)
2. **Switch Crossplane management policy** from `Observe` to `*` (full management)
3. **Verify Crossplane reconciliation** — resource remains stable, no unexpected changes
4. **Remove resource from Terraform code** (keep in version control history)

```bash
# Step 1: Remove from Terraform state (does NOT destroy the resource)
terraform state rm aws_s3_bucket.payments_receipts

# Step 2: Update Crossplane manifest
# Change managementPolicies from ["Observe"] to ["*"]

# Step 3: Verify (automated check)
kubectl wait --for=condition=Synced bucket/payments-receipts-imported --timeout=300s
```

**Rollback procedure**: If Crossplane causes issues:
1. Switch management policy back to `Observe`
2. Re-import into Terraform state: `terraform import aws_s3_bucket.payments_receipts payments-receipts-prod-bucket`
3. Terraform resumes management

#### Phase M4: Wrap in Compositions (Week 6-10)

After raw managed resources are verified, wrap them in XRDs and Compositions:

1. Create XRD claim for the resource type
2. Create a Composition that matches the existing resource configuration
3. Create a claim that references the imported managed resource
4. Verify the Composition-managed resource matches the raw import

#### Phase M5: Legacy Terraform via provider-terraform (Parallel)

For resources without native Crossplane providers or complex Terraform modules:

```yaml
apiVersion: tf.upbound.io/v1beta1
kind: Workspace
metadata:
  name: legacy-vpc-module
spec:
  forProvider:
    module: |
      module "vpc" {
        source  = "terraform-aws-modules/vpc/aws"
        version = "5.0.0"
        # ... existing module configuration
      }
    source: Inline
  providerConfigRef:
    name: terraform-aws
```

This wraps existing Terraform modules as Crossplane-managed resources, enabling them to participate in the XRD/Composition abstraction without rewriting.

### 5.3 Migration Sequencing

| Week | Resources | Count | Risk | Strategy |
|------|-----------|-------|------|----------|
| 3-4 | S3 buckets, SQS, SNS | ~80 | Low | Observe → Manage |
| 5-6 | Dev/staging ElastiCache | ~30 | Medium | Observe → Manage |
| 5-6 | Dev/staging RDS | ~25 | Medium | Observe → Manage |
| 7-8 | Production ElastiCache | ~15 | Medium-High | Observe (2 weeks) → Manage |
| 8-10 | Production RDS | ~25 | High | Observe (3 weeks) → Manage with senior review |
| 8-10 | VPC/Networking | ~25+ | High | provider-terraform wrapper |

---

## 6. Cost Management

### 6.1 T-Shirt Size Mapping

Developers request t-shirt sizes. The Composition maps them to environment-appropriate instance types:

| Size | Dev | Staging | Production |
|------|-----|---------|------------|
| **small** (database) | db.t3.micro (free tier) | db.t3.small | db.r6g.large (Multi-AZ) |
| **medium** (database) | db.t3.small | db.r6g.large | db.r6g.xlarge (Multi-AZ) |
| **large** (database) | db.t3.medium | db.r6g.xlarge | db.r6g.2xlarge (Multi-AZ) |
| **small** (cache) | cache.t3.micro | cache.t3.small | cache.r6g.large (cluster mode) |

### 6.2 Policy-Enforced Cost Controls

```yaml
# policies/cost/dev-instance-limits.yaml
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata:
  name: dev-instance-size-limits
spec:
  validationFailureAction: Enforce
  rules:
    - name: restrict-dev-database-size
      match:
        any:
          - resources:
              kinds: ["Database"]
              namespaceSelector:
                matchLabels:
                  environment: dev
      validate:
        message: "Dev databases are limited to 'small' or 'medium' size"
        pattern:
          spec:
            size: "small | medium"
    - name: restrict-dev-storage
      match:
        any:
          - resources:
              kinds: ["Database"]
              namespaceSelector:
                matchLabels:
                  environment: dev
      validate:
        message: "Dev databases are limited to 50GB storage"
        pattern:
          spec:
            storage: "<=50"
```

### 6.3 Automated Cost Practices

| Practice | Implementation |
|----------|---------------|
| **Dev auto-shutdown** | CronJob stops non-essential dev databases nightly (8PM-8AM), weekends. Developers opt-in to 24/7 via label. |
| **TTL on dev resources** | Kyverno mutating policy adds `expiry: 30d` label to dev claims. CronJob deletes expired resources with 48-hour warning. |
| **Cost estimation in PR** | CI job runs Infracost on Crossplane claims, posts estimated monthly cost as PR comment. |
| **Kubecost dashboards** | Per-team, per-environment cost dashboards. Monthly cost reports sent to team leads. |
| **Right-sizing alerts** | CloudWatch + Prometheus metrics detect under-utilized resources. Weekly report to platform team. |
| **Reserved instance management** | Platform team manages RI/Savings Plans centrally based on aggregate usage across all teams. |

### 6.4 Budget Guardrails

- Per-team monthly budget defined in namespace annotations
- Kyverno policy blocks new resource creation when team exceeds 80% of budget
- Alert at 60%, 80%, 90% thresholds to team lead and platform team
- Production exempted from hard blocks (alert only)

---

## 7. Operational Model

### 7.1 Platform Team Structure (15 people)

| Role | Count | Responsibilities |
|------|-------|------------------|
| **Platform Lead** | 1 | Architecture decisions, stakeholder management, roadmap |
| **Crossplane Engineers** | 4 | XRDs, Compositions, provider management, migration |
| **GitOps/CI Engineers** | 3 | ArgoCD, pipeline configuration, developer tooling (CLI) |
| **Security/Compliance** | 2 | Kyverno policies, SOC2 evidence collection, access control |
| **Observability** | 2 | Prometheus, Grafana, Loki, Falco, alerting, dashboards |
| **Developer Experience** | 2 | Documentation, onboarding, developer support, feedback loops |
| **SRE/On-call** | 1 | Incident response lead, runbook creation, reliability engineering |

Note: All engineers participate in on-call rotation. Roles are primary focus areas, not silos.

### 7.2 On-Call Model

- **Primary on-call**: 1 platform engineer (weekly rotation across all 15)
- **Secondary on-call**: Platform Lead or senior engineer (escalation)
- **Scope**: Management cluster health, Crossplane controller health, ArgoCD sync failures, provider authentication issues
- **Out of scope**: Application-level issues (owned by dev teams)

### 7.3 Monitoring and Alerting

**Critical alerts (page immediately)**:
- Crossplane controller crash loop
- ArgoCD unable to sync for >15 minutes
- Kyverno webhook failure (blocks all admissions)
- Management cluster node not ready
- Cloud provider authentication failure

**Warning alerts (Slack notification)**:
- Crossplane resource stuck in "not ready" for >10 minutes
- ArgoCD sync drift detected
- Policy violation rate spike
- Cost anomaly (>20% increase day-over-day)

**Dashboards**:
- Platform health: Controller status, reconciliation queue depth, sync status
- Developer experience: Claim-to-ready latency (p50, p95, p99), error rate
- Compliance: Policy violation count, encryption coverage, access audit summary
- Cost: Daily/weekly/monthly spend per team, per environment, trend lines

### 7.4 Incident Response

```
Incident Detected (alert or developer report)
        │
        ▼
On-call acknowledges (PagerDuty, 5-min SLA)
        │
        ▼
Triage: Is it platform or application?
        │
   ┌────┴────┐
   │         │
Platform   Application
   │         │
   ▼         ▼
Assess      Redirect to
impact      app team with
   │        context
   ▼
Mitigate (rollback ArgoCD sync, scale controllers, failover)
   │
   ▼
Resolve and document
   │
   ▼
Post-incident review (blameless, within 48 hours)
   │
   ▼
Action items tracked in backlog
```

### 7.5 Change Management Process

All platform changes follow this process (SOC2 CC8.1):

1. **Propose**: PR to platform-config repo with description of change and risk assessment
2. **Review**: Minimum 2 platform engineer approvals for any policy or composition change
3. **Test**: Changes deploy to dev environment first via ArgoCD; automated tests validate
4. **Stage**: After 24 hours in dev with no issues, promote to staging
5. **Deploy**: After 48 hours in staging, promote to production during change window
6. **Verify**: Automated smoke tests + manual spot check
7. **Document**: PR description, ArgoCD sync record, and Slack thread serve as change record

---

## 8. Implementation Sequence

### Phase 0: Foundation (Weeks 1-2)

**Goal**: Management cluster running with core tools installed.

| Task | Owner | Duration |
|------|-------|----------|
| Provision EKS management cluster (Terraform — last Terraform we write) | Crossplane team | 2 days |
| Install ArgoCD with OIDC SSO | GitOps team | 2 days |
| Install Crossplane with AWS provider | Crossplane team | 2 days |
| Install Kyverno with baseline policies | Security team | 2 days |
| Install ESO with AWS Secrets Manager | Security team | 1 day |
| Set up Git repo structure (platform-config, infra-claims) | GitOps team | 1 day |
| Configure ArgoCD App-of-Apps for platform components | GitOps team | 2 days |
| Install observability stack (Prometheus, Grafana, Loki) | Observability team | 3 days |
| Enable Kubernetes audit logging to Loki | Observability team | 1 day |

**Milestone**: ArgoCD managing its own configuration and all platform components via GitOps.

### Phase 1: First XRD — Database (Weeks 3-4)

**Goal**: Developers can provision a PostgreSQL database by submitting a claim.

| Task | Owner | Duration |
|------|-------|----------|
| Design Database XRD schema (API contract with dev teams) | Crossplane + DevEx | 2 days |
| Build Database Composition for dev environment | Crossplane team | 3 days |
| Build Database Composition for staging environment | Crossplane team | 2 days |
| Build Database Composition for production environment | Crossplane team | 3 days |
| Write Kyverno policies: encryption, sizing, backup enforcement | Security team | 3 days |
| Write Kyverno mutation: auto-inject defaults per environment | Security team | 2 days |
| Configure ArgoCD ApplicationSet for infra-claims | GitOps team | 2 days |
| PR-based CI checks (lint, policy dry-run, cost estimate) | GitOps team | 2 days |
| Connection secret propagation to app namespaces | Crossplane team | 1 day |
| Documentation and developer onboarding guide | DevEx team | 2 days |
| Pilot with 1 application team (payments team) | DevEx + Crossplane | 3 days |

**Milestone**: Payments team self-service provisions a dev PostgreSQL database in <5 minutes via PR.

### Phase 2: SOC2 Controls + Core Resource Types (Weeks 5-8)

**Goal**: All SOC2 controls automated. Cache, ObjectStore, and MessageQueue XRDs available.

| Task | Owner | Duration |
|------|-------|----------|
| Cache XRD + Compositions (Redis/Memcached) | Crossplane team | 5 days |
| ObjectStore XRD + Compositions (S3) | Crossplane team | 3 days |
| MessageQueue XRD + Compositions (SQS/SNS) | Crossplane team | 3 days |
| Complete Kyverno SOC2 policy set (see Section 4.1) | Security team | 5 days |
| Falco runtime security rules for platform components | Security team | 3 days |
| SOC2 compliance Grafana dashboard | Observability team | 3 days |
| Audit log pipeline: K8s audit → Loki → 1-year retention | Observability team | 3 days |
| CloudTrail integration for all Crossplane-provisioned resources | Observability team | 2 days |
| Access control hardening: namespace RBAC, ArgoCD projects | Security team | 3 days |
| Break-glass emergency access procedure | Security + SRE | 2 days |
| Cost management: Kubecost install, per-team dashboards | Observability team | 3 days |
| Developer CLI tool (scaffold, status, promote) | DevEx team | 5 days |
| Onboard 3 more application teams | DevEx team | 5 days |

**Milestone**: SOC2 audit-ready. 4 teams using self-service. All resource types available.

### Phase 3: Terraform Migration (Weeks 5-14, parallel with Phase 2)

**Goal**: All 200+ Terraform resources migrated to Crossplane management.

This runs in parallel with Phase 2, following the migration strategy in Section 5.

| Task | Owner | Duration |
|------|-------|----------|
| Resource inventory and categorization | Crossplane team | 1 week |
| Install provider-terraform for legacy modules | Crossplane team | 2 days |
| Low-risk imports (S3, SQS, SNS) — observe mode | Crossplane team | 2 weeks |
| Low-risk transfer to Crossplane management | Crossplane team | 1 week |
| Medium-risk imports (dev/staging caches, databases) | Crossplane team | 2 weeks |
| Medium-risk transfer | Crossplane team | 1 week |
| High-risk imports (production databases, VPC) | Crossplane team | 2 weeks |
| High-risk transfer (with extended observation) | Crossplane team | 2 weeks |
| Decommission Terraform pipelines | Crossplane + GitOps | 1 week |

**Milestone**: Terraform fully decommissioned. All resources under Crossplane management.

### Phase 4: Multi-Cloud Preparation (Weeks 12-16)

**Goal**: Architecture validated for GCP. First GCP Composition implemented.

| Task | Owner | Duration |
|------|-------|----------|
| Install Crossplane GCP provider | Crossplane team | 2 days |
| Build Database Composition for GCP (Cloud SQL) | Crossplane team | 5 days |
| Build Cache Composition for GCP (Memorystore) | Crossplane team | 3 days |
| Build ObjectStore Composition for GCP (Cloud Storage) | Crossplane team | 2 days |
| Validate XRD API unchanged — same claim works on both clouds | Crossplane team | 3 days |
| GCP-specific Kyverno policies | Security team | 3 days |
| ESO SecretStore for GCP Secret Manager | Security team | 1 day |
| End-to-end test: same claim → different cloud | Crossplane + DevEx | 3 days |

**Milestone**: Developer writes identical claim YAML; platform provisions on AWS or GCP based on composition selector.

### Phase 5: Scale and Harden (Weeks 14-20)

| Task | Owner | Duration |
|------|-------|----------|
| Onboard remaining application teams (50+ developers) | DevEx team | 4 weeks |
| Load testing: 100+ concurrent claims | SRE + Crossplane | 1 week |
| Crossplane controller HA (multiple replicas, PDB) | Crossplane team | 3 days |
| ArgoCD HA configuration | GitOps team | 2 days |
| Disaster recovery: management cluster backup/restore procedure | SRE | 1 week |
| Runbook library for common issues | All teams | 2 weeks |
| Developer satisfaction survey and feedback incorporation | DevEx team | Ongoing |

### Timeline Summary

```
Week  1  2  3  4  5  6  7  8  9 10 11 12 13 14 15 16 17 18 19 20
      ├──┤                                                         Phase 0: Foundation
         ├─────┤                                                   Phase 1: First XRD
               ├───────────┤                                       Phase 2: SOC2 + Resources
               ├───────────────────────────────────┤               Phase 3: TF Migration
                                       ├──────────┤               Phase 4: Multi-Cloud
                                             ├─────────────────┤   Phase 5: Scale
                        ▲
                        │
                   SOC2 Audit Ready
                    (Week 8)
```

### Key Dependencies

```
Phase 0 ──► Phase 1 ──► Phase 2 ──► Phase 5
                    └──► Phase 3 ──► Phase 5
                              └──► Phase 4
```

- Phase 1 depends on Phase 0 (management cluster must exist)
- Phase 2 depends on Phase 1 (validates XRD pattern before building more)
- Phase 3 can start during Phase 2 (independent migration workstream)
- Phase 4 depends on Phase 2 (XRD APIs must be stable before multi-cloud)
- Phase 5 depends on Phases 2 and 3 (core platform must be complete)

### Risk Mitigations

| Risk | Impact | Mitigation |
|------|--------|------------|
| Crossplane provider bugs | Resource provisioning failures | Pin provider versions; test in dev before staging/prod; maintain provider-terraform fallback |
| SOC2 audit readiness | Failed audit | Prioritize compliance policies in Phase 2; weekly compliance dashboard review; engage auditor early |
| Terraform migration breaks production | Service outage | Extended observe-only period; per-resource rollback plan; freeze production migrations during SOC2 audit |
| Developer adoption resistance | Low platform utilization | Early pilot with friendly team; fast feedback loops; DevEx team dedicated to support |
| Management cluster failure | All infrastructure management down | EKS managed control plane; Velero backups; documented disaster recovery; Crossplane resources survive cluster rebuild |
| ArgoCD webhook/sync failure | Delayed deployments | HA ArgoCD; polling fallback; manual sync procedure documented |

---

## Appendix A: Example Crossplane XRD

```yaml
apiVersion: apiextensions.crossplane.io/v1
kind: CompositeResourceDefinition
metadata:
  name: xdatabases.platform.example.com
spec:
  group: platform.example.com
  names:
    kind: XDatabase
    plural: xdatabases
  claimNames:
    kind: Database
    plural: databases
  versions:
    - name: v1alpha1
      served: true
      referenceable: true
      schema:
        openAPIV3Schema:
          type: object
          properties:
            spec:
              type: object
              properties:
                engine:
                  type: string
                  enum: ["postgresql", "mysql"]
                  description: "Database engine type"
                version:
                  type: string
                  description: "Engine version"
                size:
                  type: string
                  enum: ["small", "medium", "large", "xlarge"]
                  description: "T-shirt size — mapped to instance types per environment"
                storage:
                  type: integer
                  minimum: 10
                  maximum: 1000
                  description: "Storage in GB"
              required: ["engine", "size", "storage"]
            status:
              type: object
              properties:
                host:
                  type: string
                port:
                  type: integer
                database:
                  type: string
                ready:
                  type: boolean
```

## Appendix B: Example Kyverno Policy (Encryption Enforcement)

```yaml
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata:
  name: require-database-encryption
  annotations:
    policies.kyverno.io/title: Require Database Encryption
    policies.kyverno.io/category: SOC2 Compliance
    policies.kyverno.io/severity: high
    policies.kyverno.io/description: >-
      All databases must have encryption at rest enabled.
      This satisfies SOC2 CC6.7 (Encryption at Rest).
spec:
  validationFailureAction: Enforce
  background: true
  rules:
    - name: require-rds-encryption
      match:
        any:
          - resources:
              kinds:
                - "rds.aws.upbound.io/v1beta1/Instance"
      validate:
        message: "RDS instances must have storage encryption enabled (SOC2 CC6.7)"
        pattern:
          spec:
            forProvider:
              storageEncrypted: true
    - name: mutate-encryption-default
      match:
        any:
          - resources:
              kinds:
                - "rds.aws.upbound.io/v1beta1/Instance"
      mutate:
        patchStrategicMerge:
          spec:
            forProvider:
              storageEncrypted: true
```

## Appendix C: SOC2 Evidence Collection Checklist

The following evidence is automatically generated by the platform and available for auditors:

| Evidence | Source | Location | Frequency |
|----------|--------|----------|-----------|
| Change management records | Git PR history | GitHub/GitLab API | Every change |
| Access control configuration | RBAC manifests in Git | platform-config repo | Every change |
| Encryption configuration | Kyverno policy reports | `kubectl get polr` | Continuous |
| Infrastructure state | Crossplane resource status | `kubectl get managed` | Real-time |
| Access logs | Kubernetes audit logs | Loki | Continuous |
| Cloud API audit trail | AWS CloudTrail | S3 + Loki | Continuous |
| Policy violation reports | Kyverno background scans | Grafana dashboard | Hourly |
| Incident records | PagerDuty + post-incident docs | PagerDuty API + Wiki | Per incident |
| Backup verification | Automated restore tests | CI pipeline logs | Weekly |
| Vulnerability scans | Container image scans in CI | CI artifacts | Every build |
