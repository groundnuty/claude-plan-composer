---
total_issues: 12
by_severity:
  critical: 2
  important: 6
  minor: 4
by_type:
  content_loss: 5
  contradiction: 1
  shallow_treatment: 4
  bloat: 2
by_lens:
  critical-review: 4
  maintainability: 3
  performance: 3
  security: 2
issues_fixed: 8
issues_acknowledged_not_fixed: 4
---

## Self-Critique of Merged Plan

### Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: security
- **Original content**: Security plan Section 5 has a detailed "Attack Surface Analysis: Monolith vs. Microservices" table comparing 10 attack vectors with net change assessment (Increased/Improved/Mitigated). Also lists 5 new threats introduced by microservices (token theft/replay, confused deputy, container escape, image supply chain, Kafka interception) with specific mitigations.
- **What merged plan has**: No attack surface analysis section. Security threats are partially covered in the risk register but without the systematic comparison or the new-threat enumeration.
- **Fix**: Add a new Section 9.7 "Attack Surface Analysis" with the comparison table and new threats.
- **Fixed**: yes

### Issue 2
- **Type**: content_loss
- **Severity**: critical
- **Lens**: critical-review
- **Original content**: Critical-review Section 3.4 has a detailed "Transaction Boundary Analysis for Buy/Sell" that explicitly compares 3 alternatives (2PC, synchronous orchestration saga, choreography) with specific justifications for rejecting each alternative. The merged plan mentions choreography but doesn't show why 2PC and orchestration were rejected.
- **What merged plan has**: Section 5.5 describes the choreography saga but only has a brief "Explicit trade-off acknowledgment" paragraph. Missing the systematic comparison of 2PC vs orchestration vs choreography with specific rejection reasons.
- **Fix**: Expand Section 5.5 with explicit comparison of 2PC, orchestration saga, and choreography with rejection justifications.
- **Fixed**: yes

### Issue 3
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan Section 3.3 details the "Eliminating the OrdersAlertFilter Bottleneck" with specific analysis that it runs on every HTTP request and does a read+write in the same operation. The merged plan mentions it but doesn't explain WHY it's an anti-pattern (read+write in a read-heavy filter).
- **What merged plan has**: Section 8.5 mentions the replacement but the explanation is brief.
- **Fix**: Expand Section 8.5 to explain the anti-pattern (read+write on every request, not just read).
- **Fixed**: yes

### Issue 4
- **Type**: content_loss
- **Severity**: important
- **Lens**: maintainability
- **Original content**: Maintainability plan Section 11 "Decomposition Methodology" references IBM Mono2Micro static class-dependency analysis, data-write affinity analysis, runtime trace partitioning methodology, and JMS message flow topology as 4 distinct analytical methods justifying the boundaries. The merged plan mentions Mono2Micro once in passing.
- **What merged plan has**: Section 3 covers data-write affinity and coupling analysis but doesn't systematically present the 4 methodologies as a decomposition methodology framework.
- **Fix**: Add methodology references to Section 3 to strengthen the analytical rigor.
- **Fixed**: yes

### Issue 5
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan Section 6.2 has a detailed explanation of the portfolio page cross-service data problem: "Gateway calls Trading Service: getHoldings(userID) → returns holdings with symbol. Gateway calls Quote Service: getQuotes(symbols[]) → returns current prices. Gateway merges results." This parallel API composition pattern adds ~5ms overhead.
- **What merged plan has**: The merged plan doesn't explicitly describe the portfolio page composition pattern — how the Gateway assembles holdings + current prices from two services.
- **Fix**: Add API composition pattern for the portfolio page to Section 5 or Section 7.
- **Fixed**: yes

### Issue 6
- **Type**: contradiction
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Critical-review explicitly says "This is not a choreography — it's closer to local-first with deferred completion" about the async mode. Yet merged plan Section 5.5 labels it "Choreography-based saga."
- **What merged plan has**: Labels the pattern as "choreography-based saga" throughout, but the actual implementation (local ACID transaction with async event publishing) is more accurately "local-first with async notification."
- **Fix**: Clarify terminology: the pattern is "local-first transaction with async side effects" — technically simpler than a true choreography saga because there are no distributed compensation flows for the core transaction.
- **Fixed**: yes

### Issue 7
- **Type**: content_loss
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Critical-review Section 10.2 "What Could Make This Migration Fail" lists 4 specific failure modes: team skill gap, scope creep, underestimating coexistence period, treating it as a benchmark migration. Each has a concrete recommendation.
- **What merged plan has**: Team skill gap is in the risk register, but scope creep, coexistence cost doubling, and the benchmark caveat are missing.
- **Fix**: Add these failure mode warnings to the risk register or a new "Migration Anti-Patterns" subsection.
- **Fixed**: yes

### Issue 8
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan Section 4.3 has a detailed "Rate Limiting" recommendation in the risk register mentioning "API Gateway rate limiting; Istio circuit breakers; WAF at ingress" for DDoS surface. The advocate also specified concrete rate limits during the debate (100 trades/min/user, 1000 reads/min/user, 10 logins/min/IP).
- **What merged plan has**: No rate limiting section. Circuit breakers are covered but rate limiting is different (per-user/per-IP throttling vs circuit breaking on failures).
- **Fix**: Add rate limiting configuration to Section 9 or the API Gateway section.
- **Fixed**: yes

### Issue 9
- **Type**: content_loss
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: Maintainability plan Section 6 details the COBOL settlement adapter deployment options: "Kubernetes CronJob (matching the batch schedule) or as a long-running pod with a file-watcher. Mounts a shared volume (or uses SFTP) for file exchange."
- **What merged plan has**: Settlement adapter is described but the specific Kubernetes deployment mode (CronJob vs long-running) is not discussed.
- **Fix**: Minor — acknowledge but don't fix. The CronJob vs long-running decision is an implementation detail.
- **Fixed**: no

### Issue 10
- **Type**: bloat
- **Severity**: minor
- **Lens**: performance
- **Original content**: N/A
- **What merged plan has**: Section 5.3 includes gRPC service definitions for TradingService Buy/Sell but these are already exposed via REST (Section 5.2). The gRPC definitions duplicate the external API.
- **Fix**: Minor — the duplication is intentional (internal gRPC vs external REST). Acknowledge but don't remove.
- **Fixed**: no

### Issue 11
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: Maintainability plan details that the `TradeAction.createTrade()` method (lines 109-141) already has a mode selector between EJB3 and JDBC — suggesting extending with MICROSERVICE mode for the strangler fig.
- **What merged plan has**: Section 5.4 mentions the strangler fig with Istio VirtualService routing but doesn't mention the existing TradeAction mode selector pattern that makes the monolith-side routing natural.
- **Fix**: Minor — the Istio-based routing is the primary mechanism; the TradeAction mode is an implementation detail of the monolith's ACL.
- **Fixed**: no

### Issue 12
- **Type**: bloat
- **Severity**: minor
- **Lens**: performance
- **Original content**: N/A
- **What merged plan has**: The end-to-end latency budget from the performance plan (~67ms breakdown) is not included in the merged plan. Instead, the acceptance criteria table in Section 14 provides the targets. The budget breakdown would add operational value.
- **Fix**: Minor — acknowledge. The acceptance criteria table is sufficient. Adding the full breakdown would add length without changing decisions.
- **Fixed**: no
