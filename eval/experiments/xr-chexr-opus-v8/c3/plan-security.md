# Plan

## CheXR Security & Data Integrity Improvement Plan

### Security Analysis of a Distributed VR Knowledge Graph System for Cultural Heritage Data

---

## 1. Threat Model and Security Context

### 1.1 System Boundaries

The proposed architecture introduces a three-tier distributed system:

```
[SPARQL Endpoints] ←→ [Middle Server (API + Cache)] ←→ [Quest 3 Client]
     (untrusted)           (semi-trusted)                (user device)
```

Each boundary is a trust boundary with distinct threat vectors:

- **SPARQL endpoints**: External, potentially untrusted. Run by various cultural heritage institutions with varying security postures. May be compromised, misconfigured, or return corrupted data.
- **Middle server**: Controlled by the CheXR deployment team but exposed to network attacks. Handles credentials for multiple endpoints. Caches potentially sensitive cultural heritage data.
- **Quest 3 client**: Physically accessible device, potentially shared between scholars. Stores cached data locally. Connects over WiFi (potentially untrusted networks).

### 1.2 Threat Actors

| Actor | Motivation | Capability |
|---|---|---|
| Compromised SPARQL endpoint | Data injection, denial of service | Can return arbitrary RDF triples, oversized responses, malformed URIs |
| Network attacker (MitM) | Data interception, injection | Can intercept/modify WiFi traffic between Quest 3 and middle server |
| Unauthorized user with physical headset access | Data exfiltration | Can access cached subgraphs, session history, endpoint credentials |
| Malicious data contributor | Misleading scholarship | Can inject false relationships into source data that propagate through the pipeline |
| Curious co-user of shared headset | Privacy violation | Can view another scholar's exploration history, bookmarks, cached data |

### 1.3 Data Sensitivity Classification

Cultural heritage data varies in sensitivity:

- **Public catalog data**: Bibliographic records, author metadata — low sensitivity, publicly available
- **Provenance records**: Ownership chains, acquisition history — may be legally sensitive (e.g., looted artifacts, contested cultural property)
- **Unpublished research connections**: A scholar's exploration patterns reveal their research hypotheses — intellectually sensitive
- **Access-restricted collections**: Some institutions restrict access to digitized materials under copyright or cultural sensitivity policies (e.g., indigenous heritage data under NAGPRA or equivalent)

---

## 2. Authentication and Access Control

### 2.1 Middle Server Authentication

**Recommendation: OAuth 2.0 with device authorization flow (RFC 8628)**

The Quest 3 has no keyboard for password entry and limited browser capability. The OAuth 2.0 Device Authorization Grant is purpose-built for input-constrained devices:

1. Scholar launches CheXR → app requests a device code from the middle server
2. Middle server returns a device code and a verification URL
3. Scholar opens the URL on their phone/laptop (shown as QR code in VR), logs in with institutional credentials
4. App polls the middle server until authentication completes
5. Middle server issues a JWT access token (1-hour expiry) and a refresh token (30-day expiry)
6. All subsequent API requests include the JWT in the `Authorization` header

**Token storage on Quest 3**: Store tokens in Android Keystore (accessible via Unity's `AndroidJavaObject` bridge). Never store tokens in `PlayerPrefs` or plain files — these are readable by any app with USB debug access.

**Token refresh**: The Unity client refreshes the JWT silently when it has <5 minutes remaining. If refresh fails (server unreachable), degrade to offline mode with cached data only — do not prompt re-authentication in VR (disorienting).

**Session binding**: Each JWT includes a `session_id` claim. The middle server tracks active sessions and can revoke tokens server-side (e.g., if a headset is reported lost).

### 2.2 SPARQL Endpoint Authentication

Different SPARQL endpoints require different authentication mechanisms:

| Endpoint Auth Type | Middle Server Handling |
|---|---|
| Public (no auth) | Direct query, no credentials stored |
| API key | Key stored in server-side secrets manager (e.g., HashiCorp Vault, AWS Secrets Manager, or encrypted environment variables) |
| HTTP Basic Auth | Credentials stored in secrets manager, injected per-request |
| OAuth 2.0 | Server maintains per-endpoint OAuth tokens, refreshes independently |
| IP-restricted | Middle server deployed within institutional network or uses VPN tunnel |
| Client certificate (mTLS) | Server stores certificates in secure keystore |

**Critical rule**: SPARQL endpoint credentials NEVER reach the Quest 3 client. The middle server acts as a credential proxy. The client authenticates to the middle server; the middle server authenticates to endpoints independently.

**Endpoint registry**: The middle server maintains an endpoint configuration file:

```yaml
endpoints:
  - id: "bnf-data"
    url: "https://data.bnf.fr/sparql"
    auth: none
    max_concurrent_queries: 3
    timeout_ms: 30000
    allowed_graphs: ["*"]

  - id: "europeana"
    url: "https://sparql.europeana.eu/"
    auth:
      type: "api_key"
      key_ref: "vault:europeana/api_key"
    max_concurrent_queries: 2
    timeout_ms: 60000
    allowed_graphs: ["http://data.europeana.eu/"]

  - id: "restricted-archive"
    url: "https://internal.archive.example.org/sparql"
    auth:
      type: "basic"
      credentials_ref: "vault:restricted-archive/creds"
    max_concurrent_queries: 1
    timeout_ms: 90000
    access_control:
      required_roles: ["archive_researcher"]
      allowed_query_patterns: ["SELECT", "CONSTRUCT"]
      denied_query_patterns: ["DELETE", "INSERT", "DROP"]
```

### 2.3 Role-Based Access Control (RBAC)

Define three roles:

| Role | Permissions |
|---|---|
| `viewer` | Browse public endpoints, read cached data, explore pre-loaded subgraphs |
| `researcher` | All viewer permissions + query restricted endpoints (per endpoint ACL), export subgraphs |
| `admin` | All researcher permissions + manage endpoint registry, view usage analytics, purge caches |

Roles are encoded in the JWT claims. The middle server enforces RBAC on every API request. The Quest 3 client uses roles only for UI adaptation (e.g., hiding "Export" button for viewers) — never for security enforcement.

### 2.4 Per-Endpoint Access Control

When a scholar's JWT includes `role: researcher`, the middle server checks the endpoint's `access_control.required_roles` before proxying the query. This prevents:

- Unauthorized access to restricted archives through the API
- Query injection via the API (the server validates query patterns before execution)
- Escalation from public endpoint access to restricted endpoint access

**Query pattern allowlisting**: The middle server parses the generated SPARQL query and validates it matches allowed patterns before forwarding. Only `SELECT` and `CONSTRUCT` queries are permitted for non-admin roles. `DELETE`, `INSERT`, `DROP`, and `LOAD` operations are blocked at the API layer regardless of what the endpoint permits.

---

## 3. Input Validation and Injection Prevention

### 3.1 SPARQL Response Validation

A compromised or malfunctioning SPARQL endpoint could return data designed to degrade or crash the client. The middle server must validate all responses before forwarding:

#### Response Size Limits

```
Max response size: 10 MB per query (configurable per endpoint)
Max triples per response: 50,000
Max literal value length: 10,000 characters
Max URI length: 2,048 characters
```

Responses exceeding these limits are truncated with a warning flag in the API response metadata. The client receives a `truncated: true` field and displays a completeness indicator.

#### Structural Validation

Before forwarding parsed triples to the client, the middle server validates:

1. **Well-formed URIs**: All subject/predicate/object URIs pass RFC 3986 validation. Malformed URIs are replaced with a placeholder and logged.
2. **Type consistency**: Literal values match their declared XSD datatypes (e.g., a value declared as `xsd:date` actually parses as a date).
3. **Circular reference depth**: If a response contains circular reference chains deeper than 100 nodes, flag them as potentially pathological (could indicate a data quality issue or an attack attempting to cause infinite traversal).
4. **Hub node detection**: If a single subject has >1,000 predicates in one response, the server pre-computes a `RelationshipSummary` and sends only the summary + top-20 edges. The full edge list is available via pagination.

#### Content Sanitization

Entity labels and relationship URIs flow through the pipeline into Unity TextMeshPro rendering and UI elements. Without sanitization, special characters could cause:

- **TextMeshPro Rich Text injection**: Labels like `<color=red><size=200>FAKE</size></color>` would render as formatted text, potentially misleading scholars
- **Path traversal in cached filenames**: Labels used as cache keys could contain `../` sequences
- **Unicode control characters**: RTL override characters (U+202E) could reverse displayed text, making "authored_by" display as "yb_derohtua"

**Sanitization rules applied at the middle server, before data reaches the client**:

```
1. Strip all TextMeshPro/Unity rich text tags: <color>, <size>, <b>, <i>, <sprite>, etc.
2. Strip Unicode control characters (categories Cc, Cf except common whitespace)
3. Normalize Unicode to NFC form (prevents homoglyph attacks in entity labels)
4. Escape or remove characters reserved in file paths: / \ : * ? " < > |
5. Truncate display labels to 256 characters (full value available in detail view)
6. Validate URI scheme — only http:, https:, and urn: schemes are permitted in RDF URIs
```

**Client-side defense in depth**: Even with server sanitization, the Unity client should:

- Use `TextMeshPro` with rich text parsing **disabled** for all data-sourced text (set `richText = false` on all `TMP_Text` components displaying entity labels)
- Never use entity labels or URIs in file system paths directly — use a hash-based naming scheme for cache files
- Never interpolate entity data into SPARQL query strings — use parameterized query construction

### 3.2 SubjectFrame Pipeline Injection Protection

The SubjectFrame abstraction transforms RDF triples into an object model. The current pipeline (based on design rationale analysis, as the source code is not available in this repository) processes:

```
Raw SPARQL response → RDF Triple parsing → SubjectFrame construction → XR rendering
```

Each stage needs defensive boundaries:

#### RDF Triple Parsing

- **Reject triples with blank predicates**: A triple with an empty predicate URI is structurally invalid and could cause null reference exceptions in SubjectFrame construction
- **Reject triples exceeding size limits**: Object literals >10KB are truncated
- **Deduplicate triples**: Duplicate (s, p, o) triples are collapsed to prevent inflated node counts

#### SubjectFrame Construction

- **URI-keyed maps**: SubjectFrames should be keyed by validated URIs only. A URI that fails RFC 3986 validation should not create a SubjectFrame — it should be logged and skipped
- **Relationship count caps**: A SubjectFrame with >1,000 relationships should trigger summary mode, not attempt to create 1,000 edge objects in memory on the Quest 3
- **Type validation**: The `RelationshipType` enum (SPATIO_TEMPORAL, AUTHORSHIP, PROVENANCE, CITATION, OTHER) should be assigned server-side based on CIDOC CRM predicate analysis. Unknown predicates default to OTHER — never crash on an unrecognized predicate URI

#### XR Rendering

- **Label sanitization at render time**: As a final defense layer, sanitize any string before passing to TextMeshPro:
  ```csharp
  public static string SanitizeForDisplay(string raw) {
      if (string.IsNullOrEmpty(raw)) return "[unnamed]";
      // Strip TMP tags
      raw = Regex.Replace(raw, @"<[^>]+>", "");
      // Remove control characters
      raw = new string(raw.Where(c => !char.IsControl(c) || c == '\n').ToArray());
      // Truncate
      return raw.Length > 256 ? raw.Substring(0, 253) + "..." : raw;
  }
  ```
- **Position validation**: Node positions received from the server must be within a sane bounding box (e.g., ±1000 units). Positions outside this range are clamped. This prevents a malicious server from placing nodes at extreme coordinates that cause floating-point precision issues or camera problems.

### 3.3 API Request Validation (Middle Server)

The middle server API must validate all incoming requests from the Quest 3 client:

| Endpoint | Validation |
|---|---|
| `GET /api/entity/{uri}` | URI must be URL-encoded, pass RFC 3986, and not exceed 2048 chars |
| `GET /api/entity/{uri}/neighbors` | Same URI validation + `page` must be positive integer, `page_size` must be 1-100 |
| `GET /api/subgraph/{uri}?depth=N` | URI validation + `depth` must be 1-5 (prevents unbounded graph traversal) |
| `POST /api/search` | Search string must be <500 chars, sanitized for SPARQL injection before building query |
| `WS /api/stream` | WebSocket messages must conform to a strict JSON schema; reject malformed messages |

**SPARQL injection prevention**: The middle server must NEVER concatenate user-provided strings into SPARQL queries. Use parameterized query templates:

```python
# WRONG — vulnerable to SPARQL injection
query = f'SELECT ?p ?o WHERE {{ <{user_uri}> ?p ?o }}'

# RIGHT — validate URI first, use template
if not is_valid_rdf_uri(user_uri):
    raise ValidationError("Invalid URI")
query = ENTITY_QUERY_TEMPLATE.substitute(subject_uri=user_uri)
```

---

## 4. Data Provenance and Integrity

### 4.1 Provenance Tracking

When a scholar sees a relationship between two entities in VR, they must be able to verify:

1. **Which SPARQL endpoint sourced the data** — the exact endpoint URL and query timestamp
2. **Whether the data was cached** — and how old the cache entry is
3. **Whether any transformations were applied** — relationship type inference, label translation, etc.

**Implementation: Provenance metadata attached to every SubjectFrame**

```json
{
  "uri": "http://data.bnf.fr/ark:/12148/cb119194140",
  "label": "Victor Hugo",
  "provenance": {
    "endpoint_id": "bnf-data",
    "endpoint_url": "https://data.bnf.fr/sparql",
    "query_timestamp": "2026-03-24T18:45:00Z",
    "cache_status": "hit",
    "cache_age_seconds": 3420,
    "cache_ttl_seconds": 14400,
    "transformation_log": [
      "relationship_type_inference: crm:P14_carried_out_by → AUTHORSHIP",
      "label_extraction: rdfs:label@fr → display_label"
    ],
    "triple_count": 47,
    "response_hash": "sha256:a1b2c3d4..."
  }
}
```

**User-facing provenance display**: When a scholar selects an entity in VR, the info panel includes a "Source" section:

```
Source: Bibliothèque nationale de France (data.bnf.fr)
Last updated: 2 hours ago
Relationships shown: 12 of 47 (filtered by: Authorship, Provenance)
[View raw data] [Refresh from source]
```

The `[View raw data]` action shows the original RDF triples (formatted readably, not as raw SPARQL XML). The `[Refresh from source]` action bypasses the cache and re-queries the endpoint.

### 4.2 Response Integrity Verification

To detect data corruption in transit or in cache:

1. **Response hashing**: The middle server computes a SHA-256 hash of each SPARQL response before caching. The hash is stored alongside the cached data and verified on cache retrieval.
2. **End-to-end hash**: The API response includes a `content_hash` field. The Quest 3 client can optionally verify the hash after deserialization (disabled by default for performance, enabled via developer settings).
3. **Cache corruption detection**: On cache read, if the stored hash doesn't match the data hash, the cache entry is evicted and a fresh query is issued. The client is notified: "Data refreshed due to cache inconsistency."

### 4.3 Data Freshness Indicators

Cached data can become stale. Scholars need to know if they're viewing data that was fetched minutes or days ago:

- **Visual freshness indicator**: A subtle color gradient on the node border indicates data age:
  - Green border: fetched <1 hour ago
  - Yellow border: fetched 1-24 hours ago
  - Orange border: fetched >24 hours ago
  - Red border: fetched >7 days ago (offline cache)
- **Staleness warning**: When a scholar expands a node using cached data older than the cache TTL, show a non-intrusive banner: "Showing cached data from 3 days ago. Tap to refresh."
- **Automatic background refresh**: When the middle server is reachable, it periodically checks if cached SubjectFrames for currently-visible entities have changed (using conditional HTTP requests or SPARQL ASK queries). Changed entities get a "refresh available" badge.

---

## 5. Cache Security

### 5.1 Server-Side Cache Security

The middle server cache (Redis or in-memory) stores parsed query results, SubjectFrames, and layout data:

**Cache isolation by user role**: Cache entries are tagged with the minimum role required to access them. A `viewer`-role cache lookup only returns entries from public endpoints. This prevents cache-based privilege escalation:

```
Cache key: endpoint_id:query_hash:min_role
Example: bnf-data:a1b2c3:viewer
Example: restricted-archive:d4e5f6:researcher
```

**Cache entry encryption**: For restricted endpoints, cache entries are encrypted at rest using AES-256-GCM with a key derived from the endpoint's configuration. Public endpoint caches are stored in plaintext (performance optimization — the data is publicly available anyway).

**Cache TTL enforcement**: All cache entries have a maximum TTL. Restricted endpoint data has a shorter TTL (1 hour) than public data (4 hours) to limit the window of exposure.

### 5.2 Client-Side Cache Security (Quest 3)

The Quest 3 stores cached subgraphs for offline access and fast backtracking. This is the most vulnerable attack surface because:

- Headsets may be shared between scholars in a lab setting
- USB debug access can read the app's data directory
- A lost or stolen headset exposes all cached data

**Protections**:

#### Per-User Encrypted Cache

- Each authenticated user gets an isolated cache directory
- Cache files are encrypted with a key derived from the user's access token using HKDF
- When the user logs out (or the token expires without refresh), the cache encryption key is erased from memory, rendering the cache unreadable
- Implementation: Use Android Keystore to store the per-user cache encryption key, bound to the user's authentication state

#### Session Isolation

- On user switch (new login), the previous user's session cache in RAM is zeroed and deallocated
- The persistent cache is encrypted per-user (see above) — a new user cannot decrypt the previous user's cache files
- Exploration history, breadcrumbs, and bookmarks are per-user and encrypted alongside the cache

#### Automatic Cache Purge

- **On logout**: RAM cache is zeroed. Persistent cache remains encrypted (accessible only if the user re-authenticates).
- **On token expiry without refresh (30 days)**: Persistent cache files for that user are deleted (the encryption key is already gone).
- **On device reset**: Android's app data directory is cleared (standard Android behavior).
- **Manual purge**: Admin can remotely revoke a user's token, which triggers cache purge on next app launch.

#### Cache Content Restrictions

- **Never cache endpoint credentials**: Credentials stay on the middle server. The Quest 3 client never sees them.
- **Never cache raw SPARQL queries**: Cache SubjectFrames, not the queries that generated them. This prevents cache inspection from revealing the endpoint's query interface.
- **Redact sensitive provenance in offline cache**: In offline mode, the cached provenance metadata includes the endpoint ID but not the full endpoint URL or authentication details.

### 5.3 Transport Security

All communication between Quest 3 and middle server must use TLS 1.3:

- **Certificate pinning**: The Quest 3 client pins the middle server's certificate (or its CA). This prevents MitM attacks on untrusted WiFi networks (common in conference and library settings).
- **Implementation**: Use Unity's `UnityWebRequest` with a custom `CertificateHandler` that validates against the pinned certificate fingerprint.
- **Certificate rotation**: The pinned certificate fingerprint is included in the app binary. On certificate rotation, push an app update. Alternatively, use a short-lived pin with a backup pin for rotation:
  ```csharp
  private static readonly string[] PinnedHashes = {
      "sha256/AAAAAAA...",  // Current cert
      "sha256/BBBBBBB..."   // Next cert (pre-deployed)
  };
  ```

**WebSocket security**: The streaming endpoint (`WS /api/stream`) uses WSS (WebSocket Secure) — WebSocket over TLS. Messages are not additionally encrypted (TLS provides confidentiality), but each message includes a sequence number to detect replay attacks or message reordering.

---

## 6. Secure Handling of Shared and Multi-Tenant Scenarios

### 6.1 Shared Headset Scenario

In academic lab settings, a single Quest 3 may be shared between multiple scholars:

| Concern | Mitigation |
|---|---|
| Scholar A's exploration history visible to Scholar B | Per-user encrypted cache (Section 5.2) |
| Scholar A's endpoint access used by Scholar B | Token-bound access — B must authenticate independently |
| Scholar A leaves mid-session, B picks up headset | Auto-lock after 5 minutes of inactivity (configurable). Unlock requires re-authentication via hand tracking confirmation + PIN (displayed on companion device) |
| Admin needs to purge all user data from a headset | Remote wipe command via middle server API — purges all local caches on next app launch |

### 6.2 Multi-Endpoint Data Mixing

When a single visualization combines data from multiple SPARQL endpoints with different access control policies:

- **Visual provenance markers**: Each node's color or icon indicates its source endpoint. The legend (accessible via wrist menu) shows which endpoints are active.
- **Filter by source**: Scholars can filter the visualization to show only nodes from specific endpoints. This enables "show me only data from the trusted archive" exploration.
- **Access level indicator**: Nodes from restricted endpoints have a subtle lock icon, reminding the scholar that this data is access-controlled and should not be shared freely.
- **Export restrictions**: When exporting a subgraph (for offline review or sharing), the system excludes nodes from restricted endpoints unless the user explicitly confirms they have permission to share.

### 6.3 Comparison Mode Security

The comparison mode (side-by-side subgraphs) may combine data from endpoints with different access levels:

- The system warns if a comparison involves both restricted and public data: "This comparison includes access-controlled data from [Restricted Archive]. Do not share screenshots without permission."
- Shared nodes (appearing in both subgraphs) inherit the most restrictive access level of their sources.

---

## 7. Denial of Service and Resource Exhaustion Protection

### 7.1 Client-Side Resource Guards

A malicious or malfunctioning middle server (or a compromised endpoint feeding through the server) could attempt to overwhelm the Quest 3:

| Attack Vector | Protection |
|---|---|
| Response with 100,000 triples | Client enforces max 5,000 SubjectFrames in RAM. Beyond this, oldest frames are evicted. |
| Extremely long entity labels (megabytes) | Client truncates labels at 10KB before processing. Sanitization happens before memory allocation. |
| Rapid-fire WebSocket messages | Client processes max 60 WebSocket messages per second. Excess messages are queued (max queue: 1,000) then dropped with warning. |
| Node positions at extreme coordinates | Client clamps all positions to ±1,000 units from origin. |
| Infinite pagination (server always says "more pages available") | Client tracks total pages loaded per entity. Cap at 50 pages (1,000 neighbors). Display warning: "Showing first 1,000 connections." |

### 7.2 Server-Side Rate Limiting

The middle server protects both itself and downstream SPARQL endpoints:

- **Per-user rate limit**: 60 API requests per minute per authenticated user. Burst of 10 allowed.
- **Per-endpoint query limit**: Configurable per endpoint (default: 3 concurrent queries). Prevents one user's exploration from monopolizing a slow endpoint.
- **Global query budget**: Maximum 20 concurrent SPARQL queries across all endpoints. Additional queries are queued with priority ordering (user-initiated > prefetch > background refresh).
- **Response size enforcement**: The middle server streams SPARQL responses and aborts if the response exceeds the configured maximum size (10 MB default).

### 7.3 Query Complexity Limits

The middle server analyzes generated SPARQL queries before execution:

- **Maximum depth**: Multi-hop queries are limited to 3 hops (property paths like `?a crm:P14*/crm:P107 ?b` are rewritten to bounded variants)
- **No unbounded property paths**: Queries with `*` or `+` path modifiers without a depth bound are rejected
- **LIMIT enforcement**: All forwarded queries include a `LIMIT` clause (max 1,000 results). If the original query omits LIMIT, the server appends one
- **Timeout**: The server enforces a per-query timeout (configurable per endpoint, default 60 seconds). If the endpoint doesn't respond within the timeout, the query is cancelled and the client receives a timeout error with any partial results

---

## 8. Audit and Monitoring

### 8.1 Audit Log

The middle server maintains an audit log of all security-relevant events:

```
[2026-03-24T18:47:12Z] AUTH user=scholar1@uni.edu action=login device=quest3-abc123 result=success
[2026-03-24T18:47:15Z] QUERY user=scholar1@uni.edu endpoint=bnf-data uri=http://data.bnf.fr/ark:/12148/cb119194140 result=200 triples=47 cached=false latency_ms=2340
[2026-03-24T18:48:30Z] ACCESS_DENIED user=scholar1@uni.edu endpoint=restricted-archive reason=insufficient_role required=archive_researcher actual=researcher
[2026-03-24T18:50:00Z] VALIDATION_FAIL endpoint=bnf-data reason=malformed_uri uri="http://data.bnf.fr/<script>alert(1)</script>" action=skipped
[2026-03-24T19:00:00Z] CACHE_PURGE user=scholar2@uni.edu reason=token_expired files_deleted=23
```

### 8.2 Anomaly Detection

Basic anomaly detection flags unusual patterns:

- A single user querying >100 distinct entities in 5 minutes (possible automated scraping via hijacked session)
- An endpoint returning >10× its typical response size (possible data injection)
- Repeated authentication failures from a single device (brute force attempt)
- Cache integrity check failures (possible data corruption or tampering)

Anomalies trigger alerts to the admin and optionally rate-limit the suspicious activity.

### 8.3 Usage Analytics (Privacy-Respecting)

For understanding system usage without violating scholar privacy:

- **Aggregate only**: Track endpoint popularity, average query latency, cache hit rates — never individual exploration paths
- **Opt-in detailed logging**: Scholars can opt into detailed usage logging for research purposes (e.g., studying exploration patterns). This data is stored separately with informed consent.
- **No tracking in offline mode**: When using cached data offline, no usage data is collected or queued for upload.

---

## 9. Implementation Sequence (Security-Focused)

### Phase 1: Foundation Security (Weeks 1-4, parallel with architecture work)

| Week | Task | Priority |
|---|---|---|
| 1 | Implement TLS 1.3 + certificate pinning for client-server communication | Critical |
| 1-2 | Implement OAuth 2.0 device authorization flow on middle server | Critical |
| 2 | Implement JWT-based authentication with Android Keystore token storage | Critical |
| 3 | Implement SPARQL query validation and allowlisting on middle server | Critical |
| 3 | Implement response size limits and content sanitization pipeline | Critical |
| 4 | Implement per-user cache encryption on Quest 3 | High |
| 4 | Implement audit logging on middle server | High |

### Phase 2: Access Control (Weeks 5-8, parallel with rendering work)

| Week | Task | Priority |
|---|---|---|
| 5 | Implement RBAC with role-based cache isolation | High |
| 5-6 | Implement endpoint registry with per-endpoint auth configuration | High |
| 6 | Implement credential proxy (SPARQL endpoint auth never reaches client) | Critical |
| 7 | Implement session isolation for shared headsets | High |
| 7 | Implement TextMeshPro sanitization (richText=false for all data text) | Medium |
| 8 | Security testing: injection attempts, oversized responses, session hijacking | High |

### Phase 3: Provenance and Integrity (Weeks 9-12, parallel with visualization work)

| Week | Task | Priority |
|---|---|---|
| 9 | Implement provenance metadata attachment to SubjectFrames | Medium |
| 9-10 | Implement response hashing and cache integrity verification | Medium |
| 10 | Implement data freshness indicators (node border colors) | Medium |
| 11 | Implement visual source attribution (endpoint badges, provenance panel) | Medium |
| 11-12 | Implement export restrictions for access-controlled data | Medium |
| 12 | Implement rate limiting and query complexity bounds | High |

### Phase 4: Hardening (Weeks 13-16, parallel with UX work)

| Week | Task | Priority |
|---|---|---|
| 13 | Implement auto-lock and re-authentication for shared headsets | Medium |
| 13 | Implement remote wipe capability | Medium |
| 14 | Implement anomaly detection for unusual query patterns | Low |
| 14 | Implement client-side resource guards (max SubjectFrames, position clamping) | Medium |
| 15 | Penetration testing: full attack surface assessment | High |
| 16 | Security documentation for institutional deployment | Medium |

---

## 10. Risk Assessment

| Risk | Likelihood | Impact | Mitigation Status |
|---|---|---|---|
| SPARQL injection via API | Medium | High (data corruption) | Addressed: query parameterization + allowlisting (Section 3.3) |
| TextMeshPro rich text injection via entity labels | High (easy to exploit) | Medium (misleading display) | Addressed: sanitization + richText=false (Section 3.1) |
| Cache data leakage on shared headset | High (common scenario) | Medium (research privacy) | Addressed: per-user encryption + session isolation (Section 5.2) |
| MitM on untrusted WiFi | Medium (conferences, libraries) | High (credential theft) | Addressed: TLS 1.3 + certificate pinning (Section 5.3) |
| Endpoint credential exposure to client | Low (if designed correctly) | Critical | Addressed: credential proxy architecture (Section 2.2) |
| Denial of service via oversized responses | Low | Medium (client crash) | Addressed: response size limits + client-side guards (Sections 3.1, 7.1) |
| Stale cache leading to incorrect scholarship | Medium | High (research integrity) | Addressed: freshness indicators + provenance tracking (Sections 4.2, 4.3) |
| Malicious data in source endpoint | Low | High (false relationships) | Partially addressed: structural validation. Full mitigation requires source-level data quality processes beyond CheXR's scope |

---

## 11. Key Security Design Decisions and Justifications

1. **OAuth 2.0 Device Authorization over simpler auth**: VR headsets lack keyboard input. The device flow enables strong authentication without typing passwords in VR. Alternative (shared secret/PIN) provides weaker security and worse UX.

2. **Credential proxy over pass-through auth**: The Quest 3 should never store SPARQL endpoint credentials. A compromised headset would expose credentials to all connected endpoints. The middle server centralizes credential management, enabling rotation and revocation without touching clients.

3. **Per-user encrypted cache over shared cache**: In academic settings, headsets are routinely shared. Without per-user isolation, one scholar's exploration (which reveals research interests) is visible to the next user. The encryption overhead is minimal (~5% cache read latency) for significant privacy improvement.

4. **Server-side sanitization over client-side only**: Defense in depth requires both, but the primary sanitization must happen at the middle server. The Quest 3 has limited CPU budget — spending cycles on regex-based sanitization in the render loop would impact frame rate. The server sanitizes once; the client applies lightweight final checks.

5. **Provenance metadata as first-class data, not afterthought**: Cultural heritage scholarship requires source verification. If a scholar publishes a finding based on CheXR visualization, they must be able to cite the exact data source, query time, and any transformations applied. Building provenance into the SubjectFrame from day one is cheaper than retrofitting it later.

6. **Response hashing over blind trust**: The 4-stage pipeline (SPARQL → Server → Cache → Client) has multiple points where data could be corrupted (network errors, serialization bugs, cache corruption). SHA-256 hashing at each stage catches corruption early, before it becomes a misleading visualization that a scholar might act on.

---

## 12. Limitations and Out-of-Scope Considerations

- **Source data quality**: CheXR cannot verify the correctness of data in SPARQL endpoints. If an endpoint contains a false relationship (e.g., incorrect authorship attribution), CheXR will display it faithfully. Source data quality is the responsibility of the data publishers. CheXR's provenance tracking at least enables scholars to trace claims back to their source for independent verification.

- **Physical security of Quest 3**: If an attacker has physical access and USB debug enabled, they can extract app data regardless of encryption (Android Keystore keys can be extracted with root access). The mitigations in this plan protect against casual access, not determined physical attacks. Institutional security policies (device management, USB debug disabled in production) provide the physical layer.

- **DRM and cultural sensitivity**: Some cultural heritage data is subject to access restrictions beyond technical access control (e.g., indigenous cultural materials that should not be viewed by unauthorized individuals). CheXR's RBAC provides the technical mechanism, but the access policies must be defined by the data custodians and configured in the endpoint registry by administrators.

- **GDPR and data residency**: If the middle server is deployed in the EU and queries endpoints in other jurisdictions, cross-border data transfer regulations may apply. This is a deployment-level concern, not an application-level one. The deployment guide should include guidance on data residency requirements.
