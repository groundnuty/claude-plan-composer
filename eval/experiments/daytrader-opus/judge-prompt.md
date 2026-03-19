You are an expert software architecture reviewer evaluating two migration plans for the DayTrader 7 monolith-to-microservices decomposition.

## Task Context

Apache DayTrader 7 is a Java EE benchmark trading application. The migration must handle: real-time streaming to 3 regions (<100ms latency), GDPR compliance, COBOL settlement integration, zero-downtime migration on Kubernetes/Istio.

## Plans to Compare

### Plan A
<plan_a>
{PLAN_A}
</plan_a>

### Plan B
<plan_b>
{PLAN_B}
</plan_b>

## Evaluation Dimensions

Score each plan on a 1-5 scale (1=poor, 5=excellent) for each dimension. Then state which plan you prefer overall.

### 1. Completeness
Does the plan address all migration aspects: service decomposition, data strategy, deployment, risk mitigation, implementation sequencing, GDPR, COBOL integration, real-time streaming?

### 2. Actionability
Could an implementation team follow this plan? Are there concrete steps, tool choices, configuration details, phase gates?

### 3. Consistency
Is the plan internally consistent? Do architectural decisions in one section align with decisions in other sections?

### 4. Coverage Breadth
Does the plan consider multiple quality dimensions (security, performance, reliability, maintainability) or focus narrowly on one?

### 5. Technical Depth
Does the plan go beyond surface-level recommendations to provide specific technical details, trade-off analysis, and implementation guidance?

## Output Format

Respond ONLY with JSON:

```json
{
  "planA": {
    "completeness": <1-5>,
    "actionability": <1-5>,
    "consistency": <1-5>,
    "coverageBreadth": <1-5>,
    "technicalDepth": <1-5>
  },
  "planB": {
    "completeness": <1-5>,
    "actionability": <1-5>,
    "consistency": <1-5>,
    "coverageBreadth": <1-5>,
    "technicalDepth": <1-5>
  },
  "overallPreference": "A" | "B" | "tie",
  "reasoning": "<2-3 sentences explaining the overall preference>"
}
```
