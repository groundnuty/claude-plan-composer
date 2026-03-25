# Plan

## Security & Compliance Perspective — Backend-First Internal Developer Platform

### Executive Summary

This plan addresses how the IDP enforces SOC2 Type II controls automatically across all provisioned infrastructure with zero developer friction. The core principle: **security is embedded in the platform abstractions, not delegated to developers**. Every resource provisioned through the platform is encrypted, network-isolated, audit-logged, and access-controlled by default. Developers cannot opt out of security — they can only choose *what* to provision, not *how* it is secured.

---

## 1. Technology Selection (Security-Focused Justification)

### 1.1 Infrastructure Provisioning — Crossplane v2.2

**Why (security rationale):** Crossplane Compositions allow the platform team to embed mandatory security controls (encryption, network isolation, tagging) into every resource abstraction. Developers interact with simplified XRDs that expose only application-level parameters. Security settings are hardcoded in Compositions and invisible to developers — they literally cannot provision an unencrypted database because the Composition doesn't expose an `encryption: false` option.

- **Namespace-scoped XRDs** (default in v2) provide tenant isolation via Kubernetes RBAC
- **ProviderConfig per environment** isolates credentials — dev, staging, and prod use separate AWS accounts/roles
- gRPC communication between composition functions is encrypted by default

### 1.2 Policy Enforcement — Kyverno (primary) + OPA Gatekeeper (complex logic)

**Why Kyverno over Gatekeeper alone:** Kyverno provides both validation AND mutation using native YAML — no Rego learning curve. This is critical for security because:

- **Mutating policies** auto-inject security defaults (labels, encryption flags, network policies) into any resource that reaches the API server, acting as a safety net even if a Composition has a gap
- **Generate policies** auto-create NetworkPolicy (default-deny) and ResourceQuotas when namespaces are created
- **Validate policies** block resources that violate SOC2 controls (public endpoints, missing encryption, oversized instances in dev)

OPA Gatekeeper is retained for complex cross-resource validation logic (e.g., "this service in namespace A cannot reference a database in namespace B") where Rego's expressiveness is needed.

### 1.3 Secret Management — External Secrets Operator + AWS Secrets Manager

**Why:** ESO syncs secrets from AWS Secrets Manager into Kubernetes Secrets with configurable refresh intervals, enabling automatic rotation without developer intervention.

- **Tiered refresh intervals:** Production secrets refresh every 5 minutes; dev secrets every 1 hour
- **No static credentials in Git** — connection strings, passwords, and API keys live only in Secrets Manager
- **Multi-cloud ready:** ESO supports AWS Secrets Manager, GCP Secret Manager, Azure Key Vault, and HashiCorp Vault through a unified `SecretStore` CRD — adding a cloud provider doesn't change the developer interface

### 1.4 GitOps Engine — Argo CD

**Why (audit trail):** Every infrastructure change flows through Git → Argo CD → Kubernetes → Crossplane → Cloud Provider. This creates an immutable, Git-backed audit trail that satisfies SOC2 CC8 (Change Management):

- Git commit history = who changed what, when, and why (commit messages + PR approvals)
- Argo CD sync events = when changes were applied to which environment
- Argo CD RBAC + SSO integration restricts who can sync to production

### 1.5 Runtime Security — Falco

**Why:** Falco provides runtime threat detection using eBPF-based syscall monitoring. It detects container escapes, privilege escalation, and unauthorized file access in real-time — catching threats that static policy cannot prevent.

- Alerts on anomalous behavior in the control plane (e.g., unexpected `exec` into Crossplane pods)
- Integrates with alerting pipelines for SOC2 CC7 (System Operations monitoring)

### 1.6 Credential Management for Cloud Providers — EKS Pod Identity

**Why over IRSA:** EKS Pod Identity (launched 2023, matured 2025) provides simpler credential management with less OIDC configuration overhead. For multi-cloud readiness, this maps to:

- **AWS:** EKS Pod Identity for Crossplane provider-aws
- **GCP (future):** Workload Identity Federation
- **Azure (future):** Workload Identity

No static AWS access keys anywhere in the system. Crossplane pods assume IAM roles through Pod Identity, with separate roles per environment (dev/staging/prod) and per-provider least-privilege policies.

### 1.7 Audit & Observability — Kubernetes Audit Logs + Loki + Grafana

- Kubernetes API audit logs capture every resource creation/modification
- Shipped to Loki (or S3 for long-term SOC2 retention) with immutable storage
- Grafana dashboards for real-time compliance posture monitoring

---

## 2. Architecture — Security Data Flow

### 2.1 End-to-End Request Flow (Security Lens)

```
Developer writes Claim YAML
        │
        ▼
Git PR created ──── [Branch protection: requires 1 reviewer]
        │              [CI runs: Kyverno CLI policy check + input validation]
        ▼
PR merged to env branch (dev/staging/main)
        │
        ▼
Argo CD detects change ──── [RBAC: only platform-admins can sync to prod]
        │                    [Audit: sync event logged with user identity]
        ▼
Kubernetes API Server
        │
        ├── Kyverno Mutating Webhook ──── [Auto-injects: encryption=true,
        │                                   network-isolation labels,
        │                                   cost-center tags,
        │                                   environment tier labels]
        │
        ├── Kyverno Validating Webhook ── [Blocks: public endpoints,
        │                                   missing encryption,
        │                                   cross-namespace refs,
        │                                   prod-sized resources in dev]
        │
        ├── OPA Gatekeeper ────────────── [Complex cross-resource validation]
        │
        ▼
Crossplane Composition resolves Claim → Managed Resources
        │
        ├── Encryption at rest: ALWAYS enabled (hardcoded in Composition)
        ├── Encryption in transit: TLS/SSL ALWAYS required
        ├── Network: private subnets only (no public IPs)
        ├── Tags: environment, team, cost-center, compliance
        ▼
Cloud Provider API (via Pod Identity — no static credentials)
        │
        ▼
Resource provisioned ──── Connection details → External Secrets → K8s Secret
                          Audit event → Kubernetes audit log → Loki/S3
```

### 2.2 Multi-Environment Credential Isolation

```
┌─────────────────────────────────────────────────────┐
│  EKS Control Plane Cluster                          │
│                                                     │
│  ┌──────────────┐  ┌──────────────┐  ┌───────────┐ │
│  │ dev namespace │  │ stg namespace│  │prod ns    │ │
│  │              │  │              │  │           │ │
│  │ ProviderConfig│  │ ProviderConfig│  │ProviderCfg│ │
│  │ → dev IAM    │  │ → stg IAM    │  │→ prod IAM │ │
│  │   role       │  │   role       │  │  role     │ │
│  └──────────────┘  └──────────────┘  └───────────┘ │
│                                                     │
│  Each role has LEAST PRIVILEGE for its environment  │
│  Dev: create/delete small instances only            │
│  Staging: create/delete medium instances            │
│  Prod: create/modify, delete requires approval      │
└─────────────────────────────────────────────────────┘
```

Each environment's ProviderConfig references a different IAM role via Pod Identity. The IAM roles are scoped with least-privilege policies:

- **Dev IAM role:** Can only create `db.t3.micro`, `cache.t3.micro`; cannot create public subnets; tagged resources auto-expire after 7 days
- **Staging IAM role:** Medium instance classes; no public access; 30-day expiry
- **Production IAM role:** Full instance class range; no public access; no expiry; delete operations require MFA/approval

---

## 3. Developer Interface — What They Write vs. What They Don't

### 3.1 What a Developer Writes (Database Example)

```yaml
apiVersion: platform.example.com/v1alpha1
kind: Database
metadata:
  name: orders-db
  namespace: team-orders
spec:
  engine: postgresql
  version: "15"
  size: small          # Abstracted: dev=t3.micro, staging=t3.medium, prod=r6g.large
  highAvailability: true  # Ignored in dev (cost savings), enforced in staging/prod
```

**That's it.** 4 meaningful fields.

### 3.2 What the Developer Does NOT Write (Enforced by Platform)

The Composition and policies automatically handle ALL of the following — developers cannot override these:

| Security Control | How Enforced | SOC2 Mapping |
|---|---|---|
| Encryption at rest (AES-256/KMS) | Hardcoded in Composition: `storageEncrypted: true`, `kmsKeyId: <env-specific-key>` | CC6.1 |
| Encryption in transit (TLS) | Hardcoded: `ssl: true`, Security Group allows only port 5432/TLS | CC6.1 |
| Private networking (no public IP) | Hardcoded: `publiclyAccessible: false`, Kyverno validates | CC6.6 |
| Automated backups | Hardcoded: `backupRetentionPeriod: 7` (dev), `35` (prod) | CC6.5, A1.2 |
| Deletion protection | Hardcoded for prod: `deletionProtection: true` | CC6.5 |
| Audit logging | Hardcoded: CloudWatch/CloudTrail audit log enabled | CC7.2 |
| Resource tagging | Kyverno mutation injects: `environment`, `team`, `cost-center`, `managed-by: crossplane` | CC6.1, CC7.1 |
| Network isolation | Composition places DB in private subnet; Kyverno generates default-deny NetworkPolicy | CC6.6 |
| IAM authentication | Hardcoded: `iamDatabaseAuthentication: true` for RDS | CC6.1 |
| Multi-AZ (prod) | Composition: `multiAZ: true` when `spec.highAvailability: true` and env=prod | A1.1 |

### 3.3 How Developers Get Connection Details

```yaml
# Crossplane publishes connection details to a Kubernetes Secret
# ESO syncs credentials from Secrets Manager with automatic rotation
# Developer references the secret in their app deployment:

env:
  - name: DATABASE_URL
    valueFrom:
      secretKeyRef:
        name: orders-db-connection
        key: endpoint
  - name: DATABASE_PASSWORD
    valueFrom:
      secretKeyRef:
        name: orders-db-connection
        key: password
```

The secret lifecycle is fully automated:
1. Crossplane creates the database and publishes credentials to AWS Secrets Manager
2. ESO's `ExternalSecret` syncs the credentials into a Kubernetes Secret in the team's namespace
3. Password rotation happens in Secrets Manager; ESO picks up new values within the refresh interval
4. Applications using environment variables or mounted secrets get new credentials on next pod restart

---

## 4. Security and Compliance — SOC2 Type II Controls

### 4.1 Encryption Strategy

#### Encryption at Rest
Every stateful resource Composition hardcodes encryption. There is no `encryption` field in the XRD — developers cannot disable it:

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

**Per-environment KMS keys:**
- Dev: AWS-managed key (cost-effective)
- Staging: Customer-managed KMS key (shared)
- Production: Customer-managed KMS key (dedicated, with automatic annual rotation)

Kyverno validation policy as a safety net:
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

#### Encryption in Transit
- **Database connections:** TLS enforced via `require_ssl` parameter group settings (hardcoded in Composition)
- **Cache connections:** `transitEncryptionEnabled: true` (hardcoded)
- **Object storage:** Bucket policies deny non-HTTPS requests (hardcoded)
- **Internal cluster traffic:** mTLS via service mesh (Linkerd or Istio) — optional but recommended for SOC2

### 4.2 Preventing Public Internet Exposure

**Defense in depth — 3 layers prevent accidental public exposure:**

**Layer 1 — Composition:** All network-attached resources are hardcoded to private subnets:
```yaml
# In every Composition that creates cloud resources:
publiclyAccessible: false
subnetGroupName: private-subnet-group  # References only private subnets
```

**Layer 2 — Kyverno validation (blocks anything that slips through):**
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
              # Validated in conjunction with BucketPublicAccessBlock
              blockPublicAcls: true
              blockPublicPolicy: true
```

**Layer 3 — AWS Service Control Policies (SCPs):** At the AWS Organization level, SCPs deny `rds:CreateDBInstance` with `PubliclyAccessible=true` and deny `s3:PutBucketPolicy` with public principal. This catches anything that bypasses Kubernetes entirely.

**What happens when a developer accidentally requests a public-facing database?**
1. The XRD doesn't have a `public` field — so they literally can't request it through the platform interface
2. If someone manually creates a Crossplane managed resource (bypassing the XRD), Kyverno rejects it with a clear error message
3. If someone bypasses Kubernetes entirely and uses the AWS console, the SCP blocks it
4. AWS Config rules detect and auto-remediate any public resources that somehow exist

### 4.3 Input Validation — Preventing Injection

**Threat model:** Developers provide values for resource names, labels, and parameters. Malicious or careless input could:
- Inject YAML/JSON payloads through resource names
- Create resources in unauthorized namespaces via label manipulation
- Trigger cloud API injection through specially crafted parameter values

**Mitigation — 4 layers:**

**Layer 1 — XRD OpenAPI validation (schema-level):**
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

**Layer 2 — Kyverno validation (semantic-level):**
```yaml
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata:
  name: validate-resource-names
spec:
  validationFailureAction: Enforce
  rules:
    - name: safe-resource-names
      match:
        resources:
          kinds:
            - platform.example.com/v1alpha1/Database
            - platform.example.com/v1alpha1/Cache
            - platform.example.com/v1alpha1/Bucket
      validate:
        message: "Resource names must be alphanumeric with hyphens, 3-40 chars"
        pattern:
          metadata:
            name: "?*"
            labels:
              team: "?*"  # Team label is required
```

**Layer 3 — Composition parameterization:** Compositions use `patches` to map developer input to cloud parameters. Developers never write raw cloud API parameters — the Composition templates them:
```yaml
patches:
  - type: FromCompositeFieldPath
    fromFieldPath: spec.engine
    toFieldPath: spec.forProvider.engine
    transforms:
      - type: map
        map:
          postgresql: postgres  # Controlled mapping, not passthrough
          mysql: mysql
```

**Layer 4 — Kubernetes admission control:** The Kubernetes API server itself validates all resources against their CRD schemas before any webhook processes them.

### 4.4 RBAC Model — Platform Operators vs. Application Developers

```
┌────────────────────────────────────────────────────────────┐
│                    RBAC Hierarchy                           │
│                                                            │
│  platform-admin (ClusterRole)                              │
│  ├── Full access to Crossplane resources                   │
│  ├── Can create/modify Compositions, XRDs                  │
│  ├── Can sync Argo CD apps to any environment              │
│  ├── Can view all namespaces                               │
│  └── Cannot bypass policy (Kyverno runs as webhook)        │
│                                                            │
│  team-developer (Role, per-namespace)                      │
│  ├── Can create Claims (Database, Cache, Bucket)           │
│  │   in their team's namespace ONLY                        │
│  ├── Can read Secrets in their namespace                   │
│  ├── Can view Claim status (provisioned, failed)           │
│  ├── CANNOT see/modify CompositeResources                  │
│  ├── CANNOT see/modify ManagedResources                    │
│  ├── CANNOT access other team's namespaces                 │
│  └── CANNOT modify Compositions or policies                │
│                                                            │
│  team-lead (Role, per-namespace)                           │
│  ├── Everything team-developer can do                      │
│  ├── Can approve PRs for staging/prod promotion            │
│  └── Can view cost reports for their team                  │
│                                                            │
│  auditor (ClusterRole, read-only)                          │
│  ├── Read-only access to all resources                     │
│  ├── Can view audit logs, policy reports                   │
│  ├── Can view Kyverno PolicyReports                        │
│  └── CANNOT modify anything                                │
└────────────────────────────────────────────────────────────┘
```

**Namespace isolation enforcement:**
```yaml
# Kyverno policy: prevent cross-namespace resource references
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata:
  name: restrict-cross-namespace-refs
spec:
  validationFailureAction: Enforce
  rules:
    - name: claims-must-match-namespace
      match:
        resources:
          kinds:
            - platform.example.com/v1alpha1/Database
      validate:
        message: "Resources must be created in your team's namespace only"
        deny:
          conditions:
            - key: "{{ request.namespace }}"
              operator: AnyNotIn
              value: "{{ request.userInfo.groups }}"
```

### 4.5 Audit Trail — End-to-End for SOC2 Change Management (CC8)

The audit trail spans 5 systems, creating an unbreakable chain:

| Stage | System | What's Logged | Retention |
|---|---|---|---|
| 1. Developer request | **GitHub/GitLab** | PR author, reviewers, approval timestamp, diff | Indefinite (Git history) |
| 2. CI validation | **GitHub Actions** | Policy check results, schema validation pass/fail | 90 days (configurable) |
| 3. GitOps sync | **Argo CD** | Sync initiator, source commit, target cluster/namespace, sync status | 1 year (Argo CD → Loki) |
| 4. Admission control | **Kubernetes Audit Log** | Resource creation, mutating webhook actions, validating webhook decisions | 1 year (S3 immutable) |
| 5. Cloud provisioning | **AWS CloudTrail** | API calls made by Crossplane IAM roles, resource ARNs, timestamps | 1 year (S3 immutable) |

**SOC2 auditor can trace any resource from developer intent to cloud reality:**
1. "Who requested this database?" → Git PR author + approver
2. "Was it reviewed?" → PR approval + CI policy check log
3. "When was it deployed?" → Argo CD sync event timestamp
4. "Did it pass security checks?" → Kyverno PolicyReport in Kubernetes
5. "What was actually created in AWS?" → CloudTrail event with Crossplane role ARN

**Immutable storage:** Audit logs in S3 use Object Lock (WORM compliance) — no one can delete or modify them, satisfying SOC2 CC7.2 evidence retention requirements.

### 4.6 Cloud Credential Management Across Environments

**Current state (AWS):**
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

**Preventing credential sprawl for multi-cloud:**

When GCP/Azure are added, the architecture remains the same:
```yaml
# ProviderConfig for each cloud — same pattern
apiVersion: aws.upbound.io/v1beta1        # AWS
kind: ProviderConfig
metadata:
  name: aws-prod
spec:
  credentials:
    source: InjectedIdentity  # Pod Identity — no static keys

---
apiVersion: gcp.upbound.io/v1beta1        # GCP (future)
kind: ProviderConfig
metadata:
  name: gcp-prod
spec:
  credentials:
    source: InjectedIdentity  # Workload Identity Federation

---
apiVersion: azure.upbound.io/v1beta1      # Azure (future)
kind: ProviderConfig
metadata:
  name: azure-prod
spec:
  credentials:
    source: InjectedIdentity  # Workload Identity
```

**Key design principle:** No static credentials exist anywhere. Every cloud provider uses workload identity, which means:
- Credentials are short-lived (1-hour sessions, auto-rotated)
- No secrets to store, rotate, or risk leaking
- Adding a new cloud provider = adding a new ProviderConfig + workload identity binding — no new secret management complexity

**Rotation strategy:**
- Workload identity tokens: Auto-rotated by cloud provider (transparent)
- Database passwords (created by Crossplane): Stored in Secrets Manager with 90-day rotation; ESO refreshes every 5 minutes in prod
- KMS keys: Annual automatic rotation (AWS-managed)
- TLS certificates: cert-manager with Let's Encrypt or ACM, 60-day rotation

---

## 5. Migration Strategy — Security Perspective

### 5.1 Security Risk Assessment of Existing Resources

The 200+ Terraform-managed resources likely have security gaps:

| Risk | Likelihood | Impact | Detection |
|---|---|---|---|
| Databases without encryption at rest | Medium | Critical (SOC2 failure) | AWS Config rule scan |
| Public-facing resources | Low-Medium | Critical | AWS Config + VPC flow log analysis |
| Missing audit logging | Medium | High (SOC2 evidence gap) | CloudTrail analysis |
| Overly permissive security groups | High | High | AWS Security Hub scan |
| Missing backup configurations | Medium | High | AWS Backup audit |
| Stale IAM credentials/access keys | Medium | Critical | IAM Credential Report |

### 5.2 Pre-Migration Security Remediation

**Before importing any resource into Crossplane, remediate SOC2-critical gaps:**

**Week 1-2: Audit and remediate**
1. Run AWS Config conformance pack for SOC2
2. Enable encryption at rest on all unencrypted databases (requires brief downtime for RDS — schedule maintenance windows)
3. Remove all public accessibility flags
4. Enable audit logging (CloudTrail, RDS audit logs) on all resources
5. Enable automated backups where missing
6. Rotate any static credentials older than 90 days

**This is critical for the SOC2 audit in 8 weeks** — these controls must be in place regardless of whether migration is complete.

### 5.3 Migration Approach Using provider-terraform

**Phase 1 (Weeks 1-3): Coexistence**
- Existing Terraform continues managing current resources
- New resources are created through Crossplane with full security controls
- Kyverno policies enforced on all NEW resources immediately

**Phase 2 (Weeks 3-6): Gradual import using Crossplane's import mechanism**
```yaml
# Import existing RDS instance
apiVersion: rds.aws.upbound.io/v1beta1
kind: Instance
metadata:
  name: legacy-orders-db
  annotations:
    crossplane.io/external-name: "legacy-orders-db-identifier"
spec:
  forProvider:
    # Match existing configuration exactly
    storageEncrypted: true  # Must already be true after remediation
    publiclyAccessible: false
    ...
```

**Security safeguards during migration:**
- Import as `managementPolicies: ["Observe"]` first — Crossplane observes but doesn't modify
- Validate imported resource matches security baseline before switching to full management
- Terraform state is not deleted until Crossplane management is verified
- Rollback: If Crossplane management causes issues, revert `managementPolicies` to `Observe` and resume Terraform management

**Phase 3 (Weeks 6-8): Cleanup**
- Remove Terraform state for fully migrated resources
- Archive Terraform code (don't delete — audit trail)
- All resources now under Crossplane management with full policy enforcement

### 5.4 Migration Sequencing (Security Priority)

1. **First:** Non-production resources (dev, staging) — lower risk, validates process
2. **Second:** Production stateless resources (S3 buckets, SNS topics) — lower blast radius
3. **Third:** Production networking (VPCs, security groups) — careful validation required
4. **Fourth:** Production databases and caches — highest risk, most testing
5. **Last:** IAM resources — most sensitive, require thorough review

---

## 6. Cost Management (Security Intersection)

### 6.1 Environment-Tier Enforcement

Kyverno policies prevent cost waste AND enforce security-appropriate sizing:

```yaml
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata:
  name: enforce-environment-sizing
spec:
  validationFailureAction: Enforce
  rules:
    - name: dev-small-instances-only
      match:
        resources:
          kinds:
            - platform.example.com/v1alpha1/Database
          namespaceSelector:
            matchLabels:
              environment: dev
      validate:
        message: "Dev databases must use 'small' size"
        pattern:
          spec:
            size: small
```

The Compositions map `size` to cloud-appropriate instance classes per environment, preventing developers from running production-sized (expensive) instances in dev.

### 6.2 Cost Visibility Without Exposing Cloud Details

- Mandatory `cost-center` and `team` tags (injected by Kyverno mutation, not developer-specified)
- AWS Cost Explorer reports grouped by tags
- Monthly cost reports per team namespace (automated via CronJob)
- Alerts when team spend exceeds threshold

---

## 7. Operational Model

### 7.1 Platform Team Security Responsibilities

| Role | Security Duty | Cadence |
|---|---|---|
| Security Champion (1 person) | Review Kyverno/Gatekeeper policy changes, audit log review, SOC2 evidence collection | Daily |
| On-call platform engineer | Respond to Falco alerts, failed syncs, policy violations | 24/7 rotation |
| Platform team lead | Approve Composition changes (security-impacting) | Per PR |
| All platform engineers | Review and merge developer resource PRs | Business hours |

### 7.2 Monitoring & Alerting for Security

| Signal | Tool | Alert Condition | Severity |
|---|---|---|---|
| Policy violation attempt | Kyverno PolicyReport | Any `Enforce` mode violation | P2 (investigate) |
| Runtime anomaly | Falco | Container escape, privilege escalation | P1 (immediate) |
| Sync drift | Argo CD | Resource differs from Git for > 5 minutes | P2 |
| Credential expiry | ESO | Secret refresh failure | P1 |
| Audit log gap | CloudWatch | Missing CloudTrail events | P1 |
| Unauthorized API call | CloudTrail + GuardDuty | IAM role used from unexpected source | P1 |

### 7.3 Incident Response for Security Events

1. **Falco alert fires** → PagerDuty → On-call engineer investigates
2. **Policy violation blocked** → Logged in PolicyReport → Developer notified via Slack webhook → No action needed (platform prevented the issue)
3. **Drift detected** → Argo CD auto-syncs (self-healing) → If persistent, alert platform team
4. **Credential rotation failure** → ESO retry → If persistent, P1 alert → Manual rotation and pod restart

---

## 8. Implementation Sequence (15-Person Team, 8-Week SOC2 Deadline)

### Week 1-2: Foundation + Immediate SOC2 Remediation

**Security priority: Get audit trail and existing resource remediation in place before the SOC2 audit.**

| Task | People | Security Outcome |
|---|---|---|
| Deploy EKS cluster with Pod Identity | 2 | No static credentials from day 1 |
| Install Argo CD with SSO + RBAC | 2 | Change management audit trail operational |
| Install Kyverno with core policies (encryption, no-public) | 2 | Policy enforcement live |
| Audit existing 200+ Terraform resources for SOC2 gaps | 3 | Know what needs remediation |
| Enable Kubernetes audit logging → S3 (immutable) | 1 | Audit log retention for SOC2 |
| Enable CloudTrail in all accounts | 1 | Cloud API audit trail |
| Remediate unencrypted databases | 2 | Critical SOC2 control |

### Week 3-4: Core Platform + Secret Management

| Task | People | Security Outcome |
|---|---|---|
| Install Crossplane + provider-aws with Pod Identity | 3 | Infrastructure provisioning without static keys |
| Build first Compositions (Database, Cache) with security hardcoded | 4 | Secure-by-default abstractions |
| Install External Secrets Operator + Secrets Manager integration | 2 | Automated secret lifecycle |
| Set up namespace RBAC for 3 pilot teams | 2 | Tenant isolation proven |
| Build CI pipeline with Kyverno CLI validation | 2 | Pre-commit security checks |
| Install Falco for runtime detection | 2 | Runtime threat monitoring for SOC2 CC7 |

### Week 5-6: Developer Onboarding + Migration Start

| Task | People | Security Outcome |
|---|---|---|
| Onboard 3 pilot teams to self-service | 3 | Validate developer experience doesn't bypass security |
| Begin Terraform migration (dev resources first) | 4 | Gradual secure migration |
| Build OPA Gatekeeper policies for complex validation | 2 | Deep cross-resource security rules |
| Build compliance dashboard (Grafana) | 2 | SOC2 evidence visualization |
| Document security controls for SOC2 auditor | 2 | Audit preparation |
| Pen-test the platform (input injection, RBAC bypass attempts) | 2 | Validate security before audit |

### Week 7-8: SOC2 Audit Prep + Production Migration

| Task | People | Security Outcome |
|---|---|---|
| Complete SOC2 evidence package | 3 | Audit-ready documentation |
| Migrate production stateless resources | 4 | Expand platform coverage |
| Add cost management policies and alerting | 2 | Prevent waste |
| Conduct tabletop security incident exercise | 2 | Validate incident response |
| Harden platform (review all policies, close gaps) | 4 | Final security posture review |

### Post-8-Weeks: Ongoing

- Complete production database migration (Weeks 9-12)
- Add GCP provider support (Weeks 10-14) — same security architecture, new ProviderConfig
- Expand to all 50+ developers (Weeks 8-16)
- Continuous policy refinement based on audit findings

---

## 9. SOC2 Control Mapping Summary

| SOC2 Control | IDP Implementation | Evidence |
|---|---|---|
| **CC6.1** Access Control | Kubernetes RBAC + namespace isolation + Argo CD SSO | RBAC configs, SSO logs |
| **CC6.1** Encryption | Crossplane Compositions (hardcoded) + Kyverno validation | Compositions in Git, PolicyReports |
| **CC6.5** Data Protection | Automated backups, deletion protection (prod) | Crossplane resource configs |
| **CC6.6** Network Isolation | Private subnets (Composition) + no-public policy + SCP | Network configs, policy reports, SCP |
| **CC7.1** Monitoring | Falco + Kubernetes audit logs + CloudWatch + Grafana | Dashboards, alert history |
| **CC7.2** Incident Detection | Falco alerts + Argo CD drift detection + GuardDuty | Alert logs, incident records |
| **CC8.1** Change Management | Git PR workflow + Argo CD sync + branch protection | Git history, sync logs |
| **A1.1** Availability | Multi-AZ (prod Compositions) + automated failover | Composition configs, availability metrics |
| **A1.2** Backup & Recovery | Automated backups (hardcoded in Compositions) | Backup configs, restore test results |

---

## 10. Key Security Design Decisions & Rationale

1. **Kyverno over OPA Gatekeeper as primary policy engine:** Mutation support for auto-injecting security defaults is critical. Gatekeeper's Assign feature is less mature than Kyverno's mutate rules. Kyverno's `generate` policies auto-create NetworkPolicies — Gatekeeper cannot do this.

2. **EKS Pod Identity over IRSA:** Simpler credential management, native cross-account support (June 2025), fewer moving parts for the 15-person team to manage. Multi-cloud extensible via workload identity pattern.

3. **Crossplane Compositions as the primary security enforcement point (not just policy):** Policy is a safety net. The primary enforcement is that the Composition simply doesn't expose insecure options. You can't disable encryption if there's no encryption field in the XRD.

4. **Separate AWS accounts per environment:** IAM role blast radius is limited to one environment. A compromised dev credential cannot affect production. This is table stakes for SOC2.

5. **Immutable audit log storage (S3 Object Lock):** SOC2 auditors need assurance that logs cannot be tampered with. Object Lock provides WORM compliance.

6. **Pre-migration remediation before Crossplane import:** Importing an unencrypted database into Crossplane would create a "managed" resource that violates policy. Fix first, import second.

7. **Three-layer public access prevention (Composition + Kyverno + SCP):** Defense in depth. Any single layer might have a gap; three layers make accidental public exposure nearly impossible.

---

## Appendix A: Kyverno Policy Library (Priority Order for SOC2)

1. `require-encryption-at-rest` — Block unencrypted stateful resources
2. `deny-public-resources` — Block publicly accessible databases, caches, buckets
3. `require-resource-tags` — Enforce mandatory compliance tags
4. `enforce-environment-sizing` — Prevent prod-sized resources in dev
5. `generate-default-deny-networkpolicy` — Auto-create network isolation per namespace
6. `restrict-cross-namespace-refs` — Prevent cross-team resource access
7. `validate-resource-names` — Input sanitization for resource names
8. `require-backup-configuration` — Enforce automated backups on all stateful resources
9. `require-deletion-protection-prod` — Prevent accidental deletion of production resources
10. `enforce-tls-connections` — Require TLS for all database/cache connections

## Appendix B: Research Sources

- [Crossplane v2.2 Documentation — Providers](https://docs.crossplane.io/latest/packages/providers/)
- [Crossplane v2.2 — Import Existing Resources](https://docs.crossplane.io/latest/guides/import-existing-resources/)
- [Crossplane v2.2 — Composite Resource Definitions](https://docs.crossplane.io/latest/composition/composite-resource-definitions/)
- [Kyverno — Mutation Documentation](https://open-policy-agent.github.io/gatekeeper/website/docs/mutation/)
- [Kyverno — Generate NetworkPolicy](https://kyverno.io/policies/best-practices/add-network-policy/add-network-policy/)
- [Kyverno — Generating Policy](https://kyverno.io/docs/policy-types/generating-policy/)
- [OPA Gatekeeper — Introduction](https://open-policy-agent.github.io/gatekeeper/website/docs/)
- [External Secrets Operator — GitHub](https://github.com/external-secrets/external-secrets)
- [ESO Secret Rotation with Refresh Intervals](https://oneuptime.com/blog/post/2026-02-09-secret-rotation-external-secrets-refresh/view)
- [Falco — Cloud Native Runtime Security](https://falco.org/docs/)
- [Argo CD — Security Documentation](https://argo-cd.readthedocs.io/en/stable/operator-manual/security/)
- [SOC2 Control Mapping for Kubernetes](https://oneuptime.com/blog/post/2026-02-09-soc2-control-mapping-kubernetes/view)
- [Kubernetes SOC 2 Compliance — Practical Guide](https://www.plural.sh/blog/soc2-compliance-kubernetes-workloads/)
- [Migrating to Crossplane with provider-terraform](https://blog.upbound.io/migrating-with-provider-terraform)
- [Crossplane with Workload Identity](https://docs.crossplane.io/latest/guides/crossplane-with-workload-identity/)
- [EKS Pod Identity vs IRSA (2025)](https://www.kubeblogs.com/eks-irsa-vs-eks-pod-identity-two-ways-to-grant-application-access-to-aws-resources/)
- [Kyverno vs OPA/Gatekeeper Comparison](https://nirmata.com/2025/02/07/kubernetes-policy-comparison-kyverno-vs-opa-gatekeeper/)
- [Building SOC 2 Compliant Infrastructure with Kubernetes](https://www.harpoon.io/post/building-soc-2-compliant-infrastructure-with-kubernetes)
