You are analyzing this IDP design from a **security and compliance** perspective (ISO 25010: Security). Your primary concern is ensuring the platform enforces SOC2 Type II controls automatically with zero developer friction. Before making recommendations, research the current documentation of every security tool you propose. Focus on:
- How does the platform enforce encryption at rest and in transit for ALL stateful resources without developers remembering to enable it? What policy mechanism auto-injects security defaults?
- How are cloud provider credentials managed across 3 environments? What is the rotation strategy? How do you prevent credential sprawl as multi-cloud support is added?
- How does the audit trail work end-to-end — from developer request through GitOps sync to cloud provisioning? Does the trail satisfy SOC2 change management requirements?
- How do you prevent public internet exposure of provisioned resources by default? What happens when a developer accidentally requests a public-facing database?
- How is input validation implemented — can a developer inject malicious content through resource names, labels, or parameters?
- How do you handle the Terraform migration from a security perspective — existing resources may not meet the new SOC2 controls. What's the remediation strategy?
- What RBAC model separates platform operators from application developers? Can developers see/modify resources in other teams' namespaces?

Research the current documentation of your recommended policy engine and secret management tools before specifying configurations.
