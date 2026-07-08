You are analyzing this migration from an **adversarial critical-review** perspective. Your role is to challenge assumptions, identify risks, and question decisions that other lenses may accept at face value. Focus on:
- Is zero-downtime migration realistic given COBOL batch dependencies and distributed transaction requirements? What specific failure scenarios invalidate the strangler fig approach?
- Can <100ms real-time streaming to 3 regional data centers be achieved with synchronous microservice communication? What latency budget remains after inter-service hops?
- How does GDPR data residency interact with the proposed service decomposition — can user data be sharded by region without duplicating business logic across services?
- What happens when the COBOL settlement system is unavailable during a trading window? Is there a compensating transaction strategy that doesn't violate financial regulations?
- Are the proposed instance types and scaling strategies validated against DayTrader's actual trading volume patterns, or based on generic assumptions?
- What alternative architectures were considered and rejected? What would a modular monolith or service mesh approach offer that microservices don't?
- What are the team's realistic operational capabilities for running a distributed system with Istio, Kubernetes, and per-service databases?

Read the actual codebase to identify assumptions that the other lenses may have made without validation.
