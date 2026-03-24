# Plan

## CheXR Maintainability & Extensibility Improvement Plan

*ISO 25010: Maintainability perspective — ensuring CheXR's architecture can evolve as ontology types, visualization methods, and VR hardware change.*

---

## 1. Current Architecture Assessment: Coupling Points and Component Boundaries

### 1.1 The Four-Layer Pipeline Today

The current SPARQL → RDF → Onto → XR pipeline runs entirely on the Quest 3 headset (~2,700 lines of C#). Based on the design rationale and system description, the key coupling points are:

| Coupling Point | Problem | Maintainability Impact |
|---|---|---|
| SPARQL layer is directly coupled to Unity client | Adding a new endpoint requires client-side code changes and redeployment to headset | High — every endpoint change requires a full app update |
| SubjectFrame is both data model AND rendering input | Layout algorithms must understand SubjectFrame internals | High — can't add layouts without touching the data model |
| RDF parsing is custom (dotNetRDF rejected) | Custom parser must be maintained for every RDF edge case | Medium — maintenance burden but performance justified |
| XR layer likely uses individual GameObjects per node | Rendering pipeline is tightly coupled to Unity scene graph | High — scaling requires fundamental rendering change |
| No interface boundaries between layers | Layers call each other directly; no contracts or abstractions | High — any change cascades across layers |

### 1.2 What Works and Should Be Preserved

- **RDF layer abstractions** (URI, Literal, Blank node, namespace): These are correct models of the domain. They map 1:1 to W3C standards and should remain unchanged.
- **SubjectFrame as local entity abstraction**: For entity-centric exploration (the primary scholar workflow), SubjectFrame correctly captures "one subject with its predicate-object pairs." This is the right granularity for local context.
- **The pipeline concept itself**: A layered pipeline is the right architectural pattern for data transformation. The issue is missing interface contracts between layers, not the pipeline design.

### 1.3 What Must Change for Maintainability

1. **Explicit interface contracts between every layer** — Currently, layer coupling is implicit. Each boundary needs a defined interface (C# interface or abstract class) that can be tested and versioned independently.
2. **Strategy pattern for visualization layouts** — The XR layer must accept layout algorithms as pluggable strategies, not hardcoded positioning logic.
3. **Middle-server with versioned API** — Decouple data acquisition from the Unity client so endpoints can be added/changed without client redeployment.
4. **Ontology-agnostic data model** — The Onto layer should not assume CIDOC CRM. It should work with any ontology that produces RDF triples.
5. **Configuration-driven endpoint management** — SPARQL endpoints, their schemas, and query patterns should be declarative configuration, not code.

---

## 2. SubjectFrame Evaluation: Keep, Extend, or Replace?

### 2.1 SubjectFrame's Strengths at Current Scale

SubjectFrame represents one RDF subject with its (predicate, object) pairs. For a heritage scholar clicking on "Author X" and wanting to see their books, publishers, and dates, this is the natural abstraction — it mirrors how scholars think about entities.

**Key insight**: SubjectFrame is an entity-centric view, which is correct for the primary use case. The problem is not SubjectFrame itself but that it has no complementary abstraction for *global* graph structure.

### 2.2 Alternatives Evaluated

| Abstraction | Strengths | Weaknesses | Verdict |
|---|---|---|---|
| **SubjectFrame (current)** | Natural for entity exploration; maps to RDF; scholars understand it | No global structure; hub nodes explode; no clustering | Keep for local context |
| **Property Graph (Neo4j model)** | Fast traversal; native edge properties; industry standard | Requires translating from RDF; loses formal semantics; new dependency | Reject — adds translation complexity without sufficient benefit for this use case |
| **Hypergraph** | Can represent n-ary relationships (e.g., "Author X published Book Y through Publisher Z in 1985") | Complex implementation; no mature C# libraries; scholars don't think in hyperedges | Reject — complexity not justified |
| **Semantic Cluster Graph** | Groups related SubjectFrames; provides overview-then-detail; scales to thousands | Must be computed (not inherent in RDF); needs server-side support | Add as complementary layer |
| **Faceted SubjectFrame** | SubjectFrame + typed facets (temporal, spatial, relational) enabling filtered views | Extension of current model; backward compatible | Add as extension |

### 2.3 Recommended Approach: SubjectFrame + GraphRegion + Facets

**Do not replace SubjectFrame. Extend it with two complementary abstractions:**

#### 2.3.1 GraphRegion (New — Global Navigation)

```csharp
public interface IGraphRegion
{
    string RegionId { get; }
    string Label { get; }                        // Human-readable cluster name
    int MemberCount { get; }                     // Number of entities in region
    IReadOnlyList<string> MemberUris { get; }    // URIs of contained SubjectFrames
    Vector3 Centroid { get; set; }               // Position in 3D space
    float Radius { get; }                        // Bounding sphere
    IReadOnlyDictionary<string, int> TypeDistribution { get; }  // e.g., {"Person": 45, "Book": 120}
    IReadOnlyList<RegionEdge> InterRegionEdges { get; }         // Connections to other regions
}
```

GraphRegion is computed server-side (Louvain community detection or configurable algorithm) and sent to the client as a coarse navigation structure. Users see regions first, then drill into SubjectFrames within a region. This provides the global overview that SubjectFrame lacks.

#### 2.3.2 Faceted SubjectFrame (Extension — Filtered Views)

```csharp
public interface IFacetedSubjectFrame : ISubjectFrame
{
    IReadOnlyDictionary<RelationshipFacet, IReadOnlyList<PredicateObject>> FacetedRelationships { get; }
    RelationshipSummary Summary { get; }  // Counts per facet, total vs. visible
}

public enum RelationshipFacet
{
    Temporal,      // P4_has_time-span, P82_at_some_time_within, etc.
    Spatial,       // P53_has_former_or_current_location, etc.
    Authorship,    // P14_carried_out_by, P94_has_created, etc.
    Provenance,    // P30_transferred_custody_of, P22_transferred_title_of
    Citation,      // Custom or domain-specific citation predicates
    Other          // Everything else
}
```

Facet classification is configurable via a mapping file (see Section 6.1), not hardcoded. This allows the same SubjectFrame extension to work for CIDOC CRM, biomedical ontologies, or legal knowledge graphs — each ontology provides its own facet mapping.

### 2.4 Migration Strategy: Evaluate Without Full Rewrite

**Phase 1 — Interface extraction (non-breaking):**
1. Extract `ISubjectFrame` interface from the current concrete `SubjectFrame` class
2. All code that consumes SubjectFrame references the interface, not the concrete class
3. This change is purely additive — existing code continues to work

**Phase 2 — Faceted extension (additive):**
1. Create `FacetedSubjectFrame` implementing `IFacetedSubjectFrame`
2. The facet classification runs as a post-processing step after SubjectFrame construction
3. Old code sees `ISubjectFrame` (unchanged); new code can cast to `IFacetedSubjectFrame` if available

**Phase 3 — GraphRegion (new layer):**
1. GraphRegion is a separate abstraction that references SubjectFrames by URI, not by containment
2. No changes to SubjectFrame required — GraphRegion is a parallel navigation layer

**Evaluation criteria** (measure before and after each phase):
- Time to render 500 nodes with current SubjectFrame vs. FacetedSubjectFrame (target: <5% overhead)
- Time to add a new facet type (target: configuration change only, no code)
- Number of files changed to add a new layout algorithm (target: 1-2 files, not 10+)

---

## 3. Pluggable Visualization Layouts via Strategy Pattern

### 3.1 Architecture: ILayoutStrategy Interface

The core extensibility mechanism for visualization is a **Strategy pattern** where layout algorithms are interchangeable implementations of a common interface:

```csharp
/// <summary>
/// Contract for all graph layout algorithms. Implementations compute 3D positions
/// for a set of graph nodes given their relationships.
/// </summary>
public interface ILayoutStrategy
{
    /// <summary>Unique identifier for serialization and user selection.</summary>
    string LayoutId { get; }

    /// <summary>Human-readable name shown in the layout picker UI.</summary>
    string DisplayName { get; }

    /// <summary>
    /// Which facets this layout can meaningfully use.
    /// E.g., TimelineLayout requires Temporal facet; ForceDirected works with any.
    /// </summary>
    IReadOnlySet<RelationshipFacet> RequiredFacets { get; }

    /// <summary>
    /// Computes positions for all nodes. May be called incrementally (iterative layouts)
    /// or once (deterministic layouts).
    /// </summary>
    /// <param name="nodes">Nodes to position, with current positions as starting state.</param>
    /// <param name="edges">Relationships between nodes.</param>
    /// <param name="config">Layout-specific parameters (e.g., repulsion strength).</param>
    /// <returns>Updated positions. Iterative layouts return partial progress.</returns>
    LayoutResult ComputeLayout(
        IReadOnlyList<LayoutNode> nodes,
        IReadOnlyList<LayoutEdge> edges,
        LayoutConfig config
    );

    /// <summary>
    /// Whether this layout supports incremental updates (e.g., adding nodes without
    /// recomputing everything). Force-directed: yes. Hierarchical: no.
    /// </summary>
    bool SupportsIncrementalUpdate { get; }

    /// <summary>
    /// Incrementally update positions when nodes are added/removed.
    /// Only called if SupportsIncrementalUpdate is true.
    /// </summary>
    LayoutResult UpdateLayout(
        LayoutResult previousResult,
        IReadOnlyList<LayoutNode> addedNodes,
        IReadOnlyList<LayoutNode> removedNodes,
        IReadOnlyList<LayoutEdge> addedEdges,
        IReadOnlyList<LayoutEdge> removedEdges,
        LayoutConfig config
    );
}

public struct LayoutNode
{
    public string Uri;
    public Vector3 CurrentPosition;
    public float Mass;               // For force-directed: higher mass = harder to move
    public bool Pinned;               // User has manually positioned this node
    public Dictionary<string, object> Metadata;  // Ontology-agnostic; layouts read what they need
}

public struct LayoutEdge
{
    public string SourceUri;
    public string TargetUri;
    public RelationshipFacet Facet;
    public float Weight;              // Importance score from server
}

public class LayoutResult
{
    public Dictionary<string, Vector3> Positions;
    public bool IsComplete;           // False for iterative layouts still converging
    public int IterationsCompleted;
    public float Energy;              // Convergence metric for force-directed layouts
}
```

### 3.2 Concrete Layout Implementations

Each layout is a separate class file. Adding a new layout means:
1. Create a new class implementing `ILayoutStrategy`
2. Register it in the `LayoutRegistry` (see below)
3. No changes to the rendering pipeline, interaction system, or data model

**Initial implementations:**

| Layout | Class | Incremental? | Required Facets | Server-Assisted? |
|---|---|---|---|---|
| Force-Directed 3D | `ForceDirectedLayout` | Yes | None | Yes (pre-iterations) |
| Hierarchical Tree | `HierarchicalLayout` | No | None | No |
| Temporal Timeline | `TimelineLayout` | No | Temporal | No |
| Semantic Clusters | `ClusterLayout` | Yes | None | Yes (Louvain) |
| Geographic | `GeographicLayout` | No | Spatial | No |

### 3.3 LayoutRegistry: Discovery and Selection

```csharp
public class LayoutRegistry
{
    private readonly Dictionary<string, ILayoutStrategy> _strategies = new();

    /// <summary>
    /// Register a layout strategy. Called at startup or when a plugin is loaded.
    /// </summary>
    public void Register(ILayoutStrategy strategy)
    {
        _strategies[strategy.LayoutId] = strategy;
    }

    /// <summary>
    /// Get all layouts that are compatible with the current graph's available facets.
    /// </summary>
    public IEnumerable<ILayoutStrategy> GetCompatibleLayouts(
        IReadOnlySet<RelationshipFacet> availableFacets)
    {
        return _strategies.Values
            .Where(s => s.RequiredFacets.IsSubsetOf(availableFacets));
    }

    public ILayoutStrategy GetLayout(string layoutId) => _strategies[layoutId];
}
```

The layout picker UI queries `GetCompatibleLayouts()` — if the current graph has no temporal data, `TimelineLayout` won't appear in the menu. This prevents confusing scholars with inapplicable options.

### 3.4 Layout Transition Manager

Switching layouts must not disorient the user. The `LayoutTransitionManager` handles animated transitions:

```csharp
public class LayoutTransitionManager
{
    private const float TransitionDuration = 1.5f;

    public async Task TransitionTo(
        ILayoutStrategy newLayout,
        IReadOnlyList<LayoutNode> nodes,
        IReadOnlyList<LayoutEdge> edges,
        LayoutConfig config)
    {
        // 1. Capture current positions as start state
        var startPositions = nodes.ToDictionary(n => n.Uri, n => n.CurrentPosition);

        // 2. Compute target positions (possibly server-assisted)
        var result = newLayout.ComputeLayout(nodes, edges, config);

        // 3. Animate over TransitionDuration using coroutine
        //    Ease-in-out interpolation per node
        //    Camera adjusts to frame new bounding volume

        // 4. Store previous layout for undo
    }
}
```

### 3.5 How to Add a New Layout in the Future

**Example: Adding a "Citation Network" layout optimized for publication citations**

1. Create `CitationNetworkLayout.cs` implementing `ILayoutStrategy`
   - `RequiredFacets = { RelationshipFacet.Citation }`
   - Uses a radial tree algorithm centered on the most-cited entity
2. In the startup initialization, add: `layoutRegistry.Register(new CitationNetworkLayout());`
3. **Files changed: 2** (new layout file + registration). Zero changes to rendering, interaction, or data pipeline.

If the project grows beyond 5-6 layouts, switch from manual registration to assembly scanning:

```csharp
// Auto-discover all ILayoutStrategy implementations at startup
var layoutTypes = AppDomain.CurrentDomain.GetAssemblies()
    .SelectMany(a => a.GetTypes())
    .Where(t => typeof(ILayoutStrategy).IsAssignableFrom(t) && !t.IsAbstract);

foreach (var type in layoutTypes)
    layoutRegistry.Register((ILayoutStrategy)Activator.CreateInstance(type));
```

---

## 4. Ontology-Agnostic Design: Supporting Beyond CIDOC CRM

### 4.1 The Abstraction Boundary: What Must Be Ontology-Independent

For CheXR to visualize biomedical ontologies (e.g., SNOMED CT, Gene Ontology), legal knowledge graphs (e.g., ELI, LKIF), or any future ontology, the following must be ontology-independent:

| Component | Currently CIDOC-Specific? | Required Change |
|---|---|---|
| RDF layer | No — URI/Literal/Blank are universal | None |
| SubjectFrame | No — it's subject + predicate-object pairs | None (already generic) |
| Facet classification | Yes — facets like "Authorship" assume CIDOC predicates | Must be configuration-driven |
| SPARQL query templates | Yes — queries use CIDOC CRM classes/predicates | Must be configurable per endpoint |
| Node type → visual mapping | Likely yes — colors/shapes probably hardcoded per CIDOC type | Must be configurable |
| Label extraction | Possibly yes — which predicate provides the "display name" | Must be configurable |

### 4.2 Ontology Profile: Configuration-Driven Customization

Introduce an **Ontology Profile** — a declarative configuration file that tells CheXR how to interpret a specific ontology:

```yaml
# profiles/cidoc-crm.yaml
profile:
  id: cidoc-crm
  name: "CIDOC Conceptual Reference Model"
  version: "7.1.2"

# How to extract display labels from entities
label_predicates:
  - "http://www.w3.org/2000/01/rdf-schema#label"
  - "http://www.cidoc-crm.org/cidoc-crm/P1_is_identified_by"

# How to classify entity types for visual mapping
type_predicate: "http://www.w3.org/1999/02/22-rdf-syntax-ns#type"
type_visual_mapping:
  "http://www.cidoc-crm.org/cidoc-crm/E21_Person":
    color: "#4A90D9"
    shape: "sphere"
    icon: "person"
  "http://www.cidoc-crm.org/cidoc-crm/E22_Human-Made_Object":
    color: "#D94A4A"
    shape: "cube"
    icon: "book"
  # ... more type mappings

# How to classify relationships into facets
facet_mapping:
  temporal:
    - "http://www.cidoc-crm.org/cidoc-crm/P4_has_time-span"
    - "http://www.cidoc-crm.org/cidoc-crm/P82_at_some_time_within"
  spatial:
    - "http://www.cidoc-crm.org/cidoc-crm/P53_has_former_or_current_location"
  authorship:
    - "http://www.cidoc-crm.org/cidoc-crm/P14_carried_out_by"
    - "http://www.cidoc-crm.org/cidoc-crm/P94_has_created"
  provenance:
    - "http://www.cidoc-crm.org/cidoc-crm/P30_transferred_custody_of"

# SPARQL query templates for this ontology
queries:
  entity_neighbors: |
    SELECT ?p ?o WHERE {
      <{{uri}}> ?p ?o .
    } LIMIT {{limit}} OFFSET {{offset}}
  entity_count: |
    SELECT (COUNT(*) as ?c) WHERE {
      <{{uri}}> ?p ?o .
    }
  search: |
    SELECT DISTINCT ?s ?label WHERE {
      ?s rdfs:label ?label .
      FILTER(CONTAINS(LCASE(?label), LCASE("{{term}}")))
    } LIMIT {{limit}}

# Relationship importance weights (for filtering/ranking)
relationship_weights:
  "http://www.cidoc-crm.org/cidoc-crm/P14_carried_out_by": 1.0
  "http://www.cidoc-crm.org/cidoc-crm/P94_has_created": 0.9
  default: 0.5
```

**Adding a new ontology**: Create a new YAML profile file. No code changes. Drop it in the `profiles/` directory and it's available at the next restart (or via hot-reload if implemented).

### 4.3 Example: Adding Biomedical Ontology Support

```yaml
# profiles/gene-ontology.yaml
profile:
  id: gene-ontology
  name: "Gene Ontology"
  version: "2025-03"

label_predicates:
  - "http://www.w3.org/2000/01/rdf-schema#label"
  - "http://www.geneontology.org/formats/oboInOwl#hasExactSynonym"

type_visual_mapping:
  "http://purl.obolibrary.org/obo/GO_0008150":  # biological_process
    color: "#22AA44"
    shape: "sphere"
    icon: "process"
  "http://purl.obolibrary.org/obo/GO_0003674":  # molecular_function
    color: "#AA4422"
    shape: "diamond"
    icon: "function"
  "http://purl.obolibrary.org/obo/GO_0005575":  # cellular_component
    color: "#2244AA"
    shape: "cube"
    icon: "component"

facet_mapping:
  hierarchical:
    - "http://www.w3.org/2000/01/rdf-schema#subClassOf"
    - "http://purl.obolibrary.org/obo/BFO_0000050"  # part_of
  regulatory:
    - "http://purl.obolibrary.org/obo/RO_0002211"  # regulates
    - "http://purl.obolibrary.org/obo/RO_0002212"  # negatively_regulates
    - "http://purl.obolibrary.org/obo/RO_0002213"  # positively_regulates
```

**Effort to add**: Write one YAML file (30-60 minutes for someone who knows the ontology). No C# code changes. No recompilation. No redeployment to Quest 3 if profiles are loaded from the middle server.

---

## 5. Middle-Server API Design: Independent Client-Server Evolution

### 5.1 API Contract and Versioning Strategy

The middle server must allow the Unity client to be upgraded independently. This requires:

**1. URL-based API versioning:**

```
/api/v1/entity/{uri}
/api/v1/entity/{uri}/neighbors
/api/v1/subgraph/{uri}
/api/v1/search
/api/v1/regions
/api/v1/layout/{layoutId}
```

When a breaking change is needed, introduce `/api/v2/` endpoints while keeping `/api/v1/` alive for backward compatibility. The server supports multiple API versions simultaneously.

**2. Capability negotiation on connect:**

```json
// Client sends on WebSocket connect:
{
  "clientVersion": "1.3.0",
  "supportedApiVersions": ["v1", "v2"],
  "supportedWireFormats": ["msgpack", "json"],
  "supportedFeatures": ["incremental-layout", "region-navigation"]
}

// Server responds:
{
  "serverVersion": "2.1.0",
  "negotiatedApiVersion": "v2",
  "negotiatedWireFormat": "msgpack",
  "availableFeatures": ["incremental-layout", "region-navigation", "offline-export"],
  "availableProfiles": ["cidoc-crm", "gene-ontology"]
}
```

This allows:
- Old client + new server: Server downgrades to v1 API
- New client + old server: Client falls back to v1 features
- Feature flags enable gradual rollout of new capabilities

**3. Schema evolution rules (non-breaking changes only within a version):**
- New fields may be added to responses (clients must ignore unknown fields)
- New optional query parameters may be added
- New endpoints may be added
- Fields may NOT be removed or renamed within a version
- Response structure may NOT change within a version

### 5.2 Contract Testing

Use **consumer-driven contract testing** to ensure client and server stay compatible:

**Server-side contract tests (runs in server CI):**

```python
# test_api_contract.py
def test_entity_response_has_required_fields():
    """Contract: entity response MUST contain uri, label, type, relationships."""
    response = client.get("/api/v1/entity/http://example.org/person/1")
    data = response.json()
    assert "uri" in data
    assert "label" in data
    assert "type" in data
    assert "relationships" in data
    assert isinstance(data["relationships"], list)

def test_neighbor_pagination():
    """Contract: neighbors endpoint MUST support limit and offset."""
    response = client.get("/api/v1/entity/http://example.org/person/1/neighbors?limit=10&offset=0")
    data = response.json()
    assert "items" in data
    assert "totalCount" in data
    assert "hasMore" in data
    assert len(data["items"]) <= 10
```

**Client-side contract tests (runs in Unity Test Framework):**

```csharp
[Test]
public void EntityResponse_DeserializesCorrectly_WithUnknownFields()
{
    // Contract: client MUST tolerate unknown fields (forward compatibility)
    var json = @"{""uri"":""http://ex.org/1"",""label"":""Test"",""type"":""Person"",
                  ""relationships"":[],""newField"":""should be ignored""}";
    var entity = JsonUtility.FromJson<EntityResponse>(json);
    Assert.AreEqual("http://ex.org/1", entity.uri);
    Assert.AreEqual("Test", entity.label);
}

[Test]
public void EntityResponse_DeserializesCorrectly_WithMinimalFields()
{
    // Contract: client works with only required fields
    var json = @"{""uri"":""http://ex.org/1"",""label"":""Test"",""type"":""Person"",
                  ""relationships"":[]}";
    var entity = JsonUtility.FromJson<EntityResponse>(json);
    Assert.IsNotNull(entity);
}
```

**Shared contract specification** (OpenAPI 3.1):

Store the API contract as an `openapi.yaml` file in a shared repository. Both server and client CI pipelines validate against this spec. The contract is the source of truth — neither side can diverge.

### 5.3 Wire Format: MessagePack with JSON Fallback

- **Primary**: MessagePack (via MessagePack-CSharp on Unity side, msgpack on server side) — ~40% smaller than JSON, fast to parse on Quest 3's ARM CPU
- **Fallback**: JSON for debugging, logging, and clients that don't support MessagePack
- **Selection**: Negotiated during capability exchange (see 5.1)

### 5.4 Server Technology Recommendation

**Recommended: Python FastAPI + Redis**

| Choice | Justification |
|---|---|
| FastAPI | Async by default (handles slow SPARQL endpoints without blocking); OpenAPI spec auto-generated; WebSocket support built-in; Python has strong RDF/SPARQL libraries (rdflib, SPARQLWrapper) |
| Redis | Proven LRU cache with TTL; can persist to disk for crash recovery; shared cache across multiple VR sessions |
| Docker | Single `docker-compose up` deployment for institutions; no manual dependency management |
| Gunicorn + Uvicorn | Production-grade ASGI server; handles concurrent WebSocket connections |

**Alternative: Node.js + Express** if the team prefers JavaScript. The architecture is framework-agnostic — the contract (OpenAPI spec) is what matters, not the implementation language.

---

## 6. SPARQL Endpoint Lifecycle Management

### 6.1 Endpoint Configuration: Declarative, Not Code

Each SPARQL endpoint is described by a configuration file:

```yaml
# endpoints/bnf-data.yaml
endpoint:
  id: bnf-data
  name: "Bibliothèque nationale de France — data.bnf.fr"
  url: "https://data.bnf.fr/sparql"
  profile: cidoc-crm           # References a profile from profiles/

  # Connection settings
  connection:
    timeout_ms: 30000           # Max query time before abort
    max_concurrent_queries: 2   # Don't overload the endpoint
    retry_count: 3
    retry_delay_ms: 5000

  # Authentication (if required)
  auth:
    type: none                  # Options: none, basic, bearer, api_key
    # username: "..."
    # password: "..."

  # Endpoint-specific query overrides (if default profile queries don't work)
  query_overrides:
    search: |
      SELECT DISTINCT ?s ?label WHERE {
        ?s <http://xmlns.com/foaf/0.1/name> ?label .
        FILTER(REGEX(?label, "{{term}}", "i"))
      } LIMIT {{limit}}

  # Availability configuration
  availability:
    health_check_interval_s: 300   # Check every 5 minutes
    health_check_query: "ASK { ?s ?p ?o } LIMIT 1"
    expected_response_time_ms: 5000

  # Caching hints
  cache:
    ttl_s: 3600                 # Results cached for 1 hour
    volatile: false             # false = data changes infrequently, aggressive caching OK
```

**Adding a new endpoint**: Create a YAML file. No code changes. The server discovers endpoint configs on startup (or via hot-reload endpoint: `POST /api/v1/admin/reload-endpoints`).

### 6.2 Endpoint Adapter Pattern

For endpoints that deviate from standard SPARQL 1.1:

```csharp
public interface IEndpointAdapter
{
    /// <summary>Transform a standard query to endpoint-specific dialect.</summary>
    string TransformQuery(string standardQuery, EndpointConfig config);

    /// <summary>Transform endpoint response to standard format.</summary>
    SparqlResultSet TransformResponse(string rawResponse, EndpointConfig config);

    /// <summary>Check if this adapter handles the given endpoint.</summary>
    bool CanHandle(EndpointConfig config);
}
```

The default adapter handles standard SPARQL 1.1. Specialized adapters handle quirks:
- `VirtuosoAdapter`: Handles Virtuoso-specific extensions
- `GraphDBAdapter`: Handles Ontotext GraphDB response format differences
- `WikidataAdapter`: Handles Wikidata's rate limiting and entity URI patterns

Adapters are registered in a chain-of-responsibility pattern. The first adapter that returns `CanHandle(config) == true` is used. If none match, the default adapter handles it.

### 6.3 Endpoint Health Monitoring

The middle server continuously monitors endpoint health:

```
[Endpoint Monitor]
  ├── Periodic health checks (ASK query)
  ├── Response time tracking (rolling average)
  ├── Availability status (up/degraded/down)
  └── Automatic failover to cached data when endpoint is down
```

The client receives endpoint status as part of the WebSocket connection:

```json
{
  "endpoints": [
    {"id": "bnf-data", "status": "up", "avgResponseMs": 2400},
    {"id": "europeana", "status": "degraded", "avgResponseMs": 45000},
    {"id": "local-test", "status": "down", "lastSeen": "2026-03-24T15:30:00Z"}
  ]
}
```

Scholars see a subtle indicator (green/yellow/red dot) next to the data source name, so they understand why some queries are slow.

---

## 7. Testing Strategy for VR Graph Visualization

### 7.1 Testing Pyramid

```
                    ┌──────────────┐
                    │  VR Playtest  │  Manual: 3-5 scholars, task-based
                    │   (manual)    │  Frequency: per milestone
                    ├──────────────┤
                  │  Visual Snapshot │  Automated screenshot comparison
                  │     Tests       │  Frequency: per PR
                  ├────────────────┤
                │  Integration Tests  │  SPARQL→Server→Client pipeline
                │  (Unity Play Mode)  │  Frequency: per commit
                ├──────────────────┤
              │     Unit Tests         │  SubjectFrame, Layout, Facets
              │  (Unity Edit Mode)     │  Frequency: per commit
              └────────────────────┘
```

### 7.2 Unit Tests (SubjectFrame and Layout)

**Run in Unity Test Framework Edit Mode (no VR headset needed):**

```csharp
[TestFixture]
public class SubjectFrameTests
{
    [Test]
    public void FacetedSubjectFrame_ClassifiesRelationships_AccordingToProfile()
    {
        var profile = OntologyProfile.Load("cidoc-crm");
        var triples = new[] {
            new Triple("ex:person1", "crm:P14_carried_out_by", "ex:activity1"),
            new Triple("ex:person1", "crm:P4_has_time-span", "ex:timespan1"),
            new Triple("ex:person1", "crm:P53_has_former_or_current_location", "ex:place1"),
        };

        var frame = FacetedSubjectFrame.FromTriples("ex:person1", triples, profile);

        Assert.AreEqual(1, frame.FacetedRelationships[RelationshipFacet.Authorship].Count);
        Assert.AreEqual(1, frame.FacetedRelationships[RelationshipFacet.Temporal].Count);
        Assert.AreEqual(1, frame.FacetedRelationships[RelationshipFacet.Spatial].Count);
    }

    [Test]
    public void RelationshipSummary_CorrectlyCountsPerFacet()
    {
        // ... setup with hub node having 500 relationships ...
        var summary = frame.Summary;
        Assert.AreEqual(500, summary.TotalRelationships);
        Assert.AreEqual(200, summary.FacetCounts[RelationshipFacet.Authorship]);
        Assert.AreEqual(150, summary.FacetCounts[RelationshipFacet.Temporal]);
    }
}

[TestFixture]
public class ForceDirectedLayoutTests
{
    [Test]
    public void Layout_SeparatesOverlappingNodes()
    {
        var layout = new ForceDirectedLayout();
        var nodes = CreateOverlappingNodes(count: 50);
        var edges = CreateRandomEdges(nodes, edgeCount: 100);

        var result = layout.ComputeLayout(nodes, edges, LayoutConfig.Default);

        // No two nodes should be within minimum separation distance
        foreach (var pair in AllPairs(result.Positions))
            Assert.Greater(Vector3.Distance(pair.Item1, pair.Item2), 0.5f);
    }

    [Test]
    public void Layout_PreservesPinnedNodePositions()
    {
        var layout = new ForceDirectedLayout();
        var nodes = CreateNodes(10);
        nodes[0] = nodes[0] with { Pinned = true, CurrentPosition = new Vector3(5, 5, 5) };

        var result = layout.ComputeLayout(nodes, CreateRandomEdges(nodes, 20), LayoutConfig.Default);

        Assert.AreEqual(new Vector3(5, 5, 5), result.Positions[nodes[0].Uri]);
    }

    [Test]
    public void IncrementalUpdate_DoesNotDisruptExistingPositions()
    {
        var layout = new ForceDirectedLayout();
        var initialNodes = CreateNodes(100);
        var initialResult = layout.ComputeLayout(initialNodes, CreateEdges(initialNodes), LayoutConfig.Default);

        var newNodes = CreateNodes(10, startId: 100);
        var updatedResult = layout.UpdateLayout(
            initialResult, newNodes, removedNodes: new(),
            CreateEdges(newNodes, initialNodes), removedEdges: new(), LayoutConfig.Default);

        // Original node positions should not have moved more than threshold
        foreach (var originalNode in initialNodes)
        {
            var drift = Vector3.Distance(
                initialResult.Positions[originalNode.Uri],
                updatedResult.Positions[originalNode.Uri]);
            Assert.Less(drift, 2.0f, $"Node {originalNode.Uri} drifted {drift} units");
        }
    }
}
```

### 7.3 Integration Tests (Pipeline)

**Run in Unity Play Mode (simulated, no VR headset):**

```csharp
[TestFixture]
public class PipelineIntegrationTests
{
    [UnityTest]
    public IEnumerator ExpandNode_LoadsNeighbors_AndPositionsThem()
    {
        // Setup: mock middle server returning known data
        var mockServer = new MockMiddleServer();
        mockServer.RegisterEntity("ex:person1", new EntityResponse {
            Uri = "ex:person1",
            Label = "Author A",
            Relationships = new[] {
                new RelationshipResponse { Predicate = "crm:P94_has_created", Object = "ex:book1" },
                new RelationshipResponse { Predicate = "crm:P94_has_created", Object = "ex:book2" },
            }
        });

        var pipeline = new GraphPipeline(mockServer, new ForceDirectedLayout());
        pipeline.ExpandNode("ex:person1");

        yield return new WaitForSeconds(2f);  // Allow async loading + layout

        // Verify: 3 nodes exist (person + 2 books)
        Assert.AreEqual(3, pipeline.VisibleNodeCount);
        // Verify: all nodes have valid (non-zero, non-overlapping) positions
        var positions = pipeline.GetNodePositions();
        Assert.AreEqual(3, positions.Count);
        foreach (var pos in positions.Values)
            Assert.IsFalse(pos == Vector3.zero, "Node at origin suggests layout didn't run");
    }
}
```

### 7.4 Visual Snapshot Tests (Regression)

For verifying "the graph looks right" after changes:

1. **Setup**: A set of deterministic test graphs (fixed nodes, edges, and layout seed)
2. **Capture**: Render the graph to a RenderTexture (off-screen, no VR headset needed)
3. **Compare**: Pixel-difference comparison against stored reference images
4. **Threshold**: Allow 2% pixel difference (accounts for floating-point layout variations)

```csharp
[TestFixture]
public class VisualRegressionTests
{
    [UnityTest]
    public IEnumerator SmallGraph_MatchesReferenceImage()
    {
        var graph = TestGraphs.SmallCluster();  // 20 nodes, deterministic
        var renderer = new OffscreenGraphRenderer(resolution: new Vector2Int(512, 512));

        renderer.RenderGraph(graph, new ForceDirectedLayout(), seed: 42);
        yield return null;

        var screenshot = renderer.CaptureScreenshot();
        var reference = Resources.Load<Texture2D>("TestReferences/small-cluster-force-directed");
        var diff = ImageComparer.PercentDifference(screenshot, reference);

        Assert.Less(diff, 0.02f, $"Visual regression: {diff:P1} pixel difference");
    }
}
```

**When references need updating** (intentional visual changes): Run with `UPDATE_REFERENCES=true` environment flag to overwrite stored references. Review the diff in PR review.

### 7.5 Server Contract Tests

See Section 5.2. These run in the server's CI pipeline (Python pytest or similar) and verify API response schemas match the OpenAPI contract.

### 7.6 VR Playtesting Protocol

For manual testing with scholars (per milestone):

| Test # | Task | Success Criteria | Measures |
|---|---|---|---|
| 1 | "Find all publications by Author X" | Scholar finds them within 3 minutes | Time, path taken, errors |
| 2 | "Compare publication networks of Author X and Y" | Scholar identifies shared publishers | Completion rate, confusion events |
| 3 | "Switch from cluster view to timeline view" | Transition is smooth, scholar maintains orientation | Disorientation reports, time to reorient |
| 4 | "Navigate back to a previously explored entity" | Scholar uses breadcrumbs or history within 30 seconds | Navigation method chosen, time |
| 5 | "Explore a hub node with 200+ connections" | Scholar can filter to a useful subset | Filter usage, satisfaction rating |

---

## 8. Rendering Pipeline Decoupling

### 8.1 Current Problem: Tight Coupling Between Data and Rendering

In the current architecture, the XR layer likely creates Unity GameObjects directly from SubjectFrame data, coupling:
- Data model changes → rendering changes
- Layout changes → rendering changes
- Adding a node type → adding a prefab/material

### 8.2 Target: Render-Agnostic Graph Model

Introduce a **RenderableGraph** abstraction that sits between the Onto layer and the XR layer:

```csharp
/// <summary>
/// GPU-ready graph representation. The rendering pipeline reads only this —
/// it never touches SubjectFrame, RDF, or SPARQL directly.
/// </summary>
public class RenderableGraph
{
    public NativeArray<NodeRenderData> Nodes;     // GPU instance buffer source
    public NativeArray<EdgeRenderData> Edges;     // GPU edge buffer source
    public NativeArray<LabelData> Labels;         // Text rendering data

    public int VisibleNodeCount;
    public int VisibleEdgeCount;
    public Bounds BoundingVolume;
}

public struct NodeRenderData  // 48 bytes, GPU-aligned
{
    public float3 Position;
    public float Scale;
    public float4 Color;
    public float Importance;
    public uint Flags;        // Bitfield: selected, hovered, expanded, pinned
    public float Padding;
}
```

**The rendering pipeline (XR layer)** consumes `RenderableGraph` only. It doesn't know about SubjectFrame, RDF triples, or ontology profiles. This means:
- Changing SubjectFrame → doesn't touch rendering
- Adding a layout algorithm → only changes how `NodeRenderData.Position` is computed
- Changing the rendering technology (e.g., switching from URP to a future pipeline) → only changes the XR layer

### 8.3 Data Flow with Decoupled Rendering

```
SPARQL Endpoint
     ↓ (via middle server)
   RDF Triples
     ↓
   SubjectFrame (Onto layer)
     ↓
   ILayoutStrategy.ComputeLayout()
     ↓
   RenderableGraph  ←── This is the decoupling boundary
     ↓
   GPU Instance Buffers (XR layer)
     ↓
   Screen
```

Each arrow is an interface boundary. Each can be tested, versioned, and replaced independently.

---

## 9. Implementation Sequence (Maintainability-Focused)

### Phase 0: Interface Extraction (Week 1-2) — Foundation for Everything

**Goal**: Establish interface boundaries without changing behavior.

| Task | Files Changed | Risk | Dependency |
|---|---|---|---|
| Extract `ISubjectFrame` interface from concrete class | 3-5 (interface + all consumers) | Low — behavioral no-op | None |
| Extract `IRdfParser` interface from custom parser | 2-3 | Low | None |
| Extract `ISparqlClient` interface from direct SPARQL code | 2-3 | Low | None |
| Create `RenderableGraph` struct and have XR layer consume it | 5-8 (new struct + rendering refactor) | Medium — must not break rendering | None |
| Add Unity Test Framework project, write first 10 unit tests | 3-5 new files | Low | Interface extraction |

**Milestone**: All layer boundaries have explicit interfaces. Unit tests pass. Behavior is identical to before.

**Why first**: Every subsequent phase depends on clean interfaces. Without them, every change cascades unpredictably.

### Phase 1: Ontology Profile System (Week 3-4)

**Goal**: Make the system ontology-agnostic.

| Task | Files Changed | Risk | Dependency |
|---|---|---|---|
| Implement `OntologyProfile` YAML loader | 2 new files | Low | None |
| Create `cidoc-crm.yaml` profile from current hardcoded values | 1 new file | Low | None |
| Implement `FacetedSubjectFrame` extension | 2 new files | Low | Phase 0 ISubjectFrame |
| Refactor facet classification to use profile instead of hardcoded | 3-5 | Medium | Profile loader |
| Refactor visual mapping (color/shape) to use profile | 3-5 | Medium | Profile loader |
| Add unit tests for profile loading and facet classification | 2-3 new files | Low | Implementation |

**Milestone**: CIDOC CRM behavior is identical but driven by configuration. Adding a new ontology requires only a YAML file.

### Phase 2: Layout Strategy Pattern (Week 5-7)

**Goal**: Pluggable, testable layout algorithms.

| Task | Files Changed | Risk | Dependency |
|---|---|---|---|
| Implement `ILayoutStrategy` interface and `LayoutRegistry` | 2 new files | Low | None |
| Port current positioning logic to `ForceDirectedLayout` class | 1 new + 2-3 modified | Medium | Phase 0 RenderableGraph |
| Implement `HierarchicalLayout` | 1 new file | Low | ILayoutStrategy |
| Implement `LayoutTransitionManager` with animated switching | 1-2 new files | Medium | At least 2 layouts |
| Add layout picker to wrist menu UI | 2-3 | Low | LayoutRegistry |
| Unit tests for each layout (separation, pinning, incremental) | 3-5 new files | Low | Layout implementations |
| Visual snapshot test infrastructure | 3-4 new files | Medium | Layout + rendering |

**Milestone**: Users can switch between force-directed and hierarchical layouts. New layouts require 1 file + registration.

### Phase 3: Middle Server + API Contract (Week 8-12)

**Goal**: Decouple data acquisition from the Quest 3 client.

| Task | Files Changed | Risk | Dependency |
|---|---|---|---|
| Define OpenAPI 3.1 contract (`openapi.yaml`) | 1 new file | Low | None |
| Implement server skeleton (FastAPI + Redis) | 5-10 new files (server) | Medium | OpenAPI contract |
| Implement SPARQL proxy with endpoint configuration | 3-5 (server) | Medium | Server skeleton |
| Implement `ISparqlClient` → HTTP/WebSocket client on Unity side | 2-3 modified | Medium | Phase 0 ISparqlClient |
| Implement endpoint YAML configuration loader (server) | 2-3 (server) | Low | Server skeleton |
| Implement capability negotiation (WebSocket) | 2-3 (both) | Medium | Server + client |
| Contract tests (server-side + client-side) | 5-8 new files | Low | API implementation |
| Server-side caching (Redis LRU) | 2-3 (server) | Low | Server skeleton |
| Docker Compose setup | 2 new files | Low | Server implementation |
| Integration test: client ↔ server ↔ SPARQL endpoint | 3-5 new files | Medium | All above |

**Milestone**: System works end-to-end through middle server. Direct SPARQL fallback preserved. Server and client can be deployed independently.

### Phase 4: Additional Layouts + GraphRegion (Week 13-16)

**Goal**: Full layout suite and global navigation.

| Task | Files Changed | Risk | Dependency |
|---|---|---|---|
| Implement `TimelineLayout` | 1 new file | Low | Phase 2 ILayoutStrategy |
| Implement `ClusterLayout` (Louvain server-side) | 1 new + 2-3 server | Medium | Phase 3 server |
| Implement `GeographicLayout` | 1 new file | Low | Phase 2 ILayoutStrategy |
| Implement `GraphRegion` abstraction (server-side) | 3-5 (server) | Medium | Phase 3 server |
| Implement region navigation UI on client | 3-5 | Medium | GraphRegion |
| Endpoint adapter pattern (`IEndpointAdapter`) | 3-5 new files | Low | Phase 3 server |
| Endpoint health monitoring | 2-3 (server) | Low | Phase 3 server |

**Milestone**: Five layout algorithms available. Users can navigate between GraphRegions. New endpoints can be added via configuration.

### Phase 5: Polish + Testing Hardening (Week 17-20)

**Goal**: Production-quality testing and developer experience.

| Task | Files Changed | Risk | Dependency |
|---|---|---|---|
| Visual regression test suite (10+ reference graphs) | 10-15 new files | Low | Phase 2 layouts |
| VR playtest protocol and task scripts | 3-5 new files (docs) | Low | Phase 4 features |
| Hot-reload for ontology profiles (server) | 2-3 | Low | Phase 1 profiles |
| Hot-reload for endpoint configs (server) | 2-3 | Low | Phase 3 endpoints |
| Developer documentation: "How to add a layout" | 1 new file | Low | Phase 2 |
| Developer documentation: "How to add an ontology" | 1 new file | Low | Phase 1 |
| Developer documentation: "How to add an endpoint" | 1 new file | Low | Phase 3 |
| Performance regression tests (node count at 72 FPS) | 3-5 new files | Medium | All rendering work |

**Milestone**: Comprehensive test suite. Developer onboarding documentation. Hot-reload for configuration changes.

### Dependency Graph

```
Phase 0 (Interfaces) ──→ Phase 1 (Profiles) ──→ Phase 4 (More Layouts + Regions)
         │                                              ↑
         ├──→ Phase 2 (Layout Strategy) ────────────────┤
         │                                              │
         └──→ Phase 3 (Middle Server) ──────────────────┘
                                                        │
                                                        └──→ Phase 5 (Polish)
```

**Parallelism opportunities:**
- Phase 1 and Phase 2 can run in parallel (different developers)
- Phase 3 server work and Phase 2 client work can run in parallel
- Phase 4 layouts (Timeline, Geographic) can be developed independently and in parallel
- Phase 5 testing infrastructure can start as soon as Phase 2 completes

---

## 10. Maintainability Metrics and Evaluation Criteria

### 10.1 Metrics to Track

| Metric | Current (Estimated) | Target | How to Measure |
|---|---|---|---|
| Files changed to add new layout | 10+ (tightly coupled) | 1-2 | Count files in PR |
| Files changed to add new ontology | Unknown (likely code changes) | 0 (config only) | Count C# files in PR |
| Files changed to add new endpoint | Unknown (likely code changes) | 0 (config only) | Count C# files in PR |
| Unit test count | 0 | 50+ | Unity Test Runner |
| Integration test count | 0 | 20+ | Unity Test Runner + server CI |
| Visual regression test count | 0 | 10+ | CI pipeline |
| API contract test count | 0 | 15+ | Server CI |
| Time to onboard new developer | Unknown | < 1 day with docs | Measure with actual developers |
| Build time (Quest 3) | Unknown | < 10 minutes | CI measurement |

### 10.2 Definition of "Extensible"

The architecture is considered extensible when all three of the following hold:

1. **New layout**: A developer who has never seen the codebase can add a new layout algorithm by creating one C# file implementing `ILayoutStrategy`, registering it, and running existing tests — in under 4 hours.

2. **New ontology**: A domain expert (not a developer) can add support for a new ontology by writing a YAML profile file — in under 2 hours. No C# compilation needed.

3. **New endpoint**: An administrator can connect a new SPARQL endpoint by creating an endpoint YAML configuration file and (optionally) writing an `IEndpointAdapter` if the endpoint has non-standard behavior — without touching the Unity client.

### 10.3 Architecture Decision Records (ADRs)

Every significant architectural decision should be recorded as an ADR:

```
docs/adr/
  001-middle-server-over-direct-sparql.md
  002-subjectframe-retained-with-extensions.md
  003-strategy-pattern-for-layouts.md
  004-ontology-profiles-over-hardcoded-types.md
  005-messagepack-wire-format.md
  006-api-versioning-strategy.md
```

Each ADR follows the format: **Context → Decision → Consequences → Alternatives Considered**. This ensures future maintainers understand *why* decisions were made, not just what they are.

---

## 11. Risk Assessment (Maintainability-Specific)

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| Interface extraction breaks existing behavior | Low | High | Phase 0 is purely structural — run existing manual tests before/after. Add characterization tests first. |
| Ontology profiles are too rigid for complex ontologies | Medium | Medium | Start with CIDOC CRM profile. Validate with 2-3 other ontologies before finalizing schema. Allow escape hatches (custom C# adapters). |
| Strategy pattern adds latency to layout switching | Low | Medium | Profile on Quest 3 hardware. If strategy dispatch overhead >1ms, inline critical path and use strategy only for selection. |
| OpenAPI contract becomes stale | Medium | High | CI pipeline validates both server responses and client expectations against the shared spec. Failing contract tests block deployment. |
| Visual regression tests are flaky | High | Medium | Use deterministic layout seeds. Allow 2% pixel difference threshold. Run on consistent rendering hardware (dedicated CI runner with fixed GPU). |
| Developer adoption of testing practices is low | Medium | High | Include tests as part of the definition-of-done for every PR. Phase 0 sets the example by adding tests alongside interface extraction. |

---

## 12. Summary: Key Architectural Decisions

1. **Keep SubjectFrame, extend with GraphRegion + Facets** — SubjectFrame is correct for local entity exploration. Add GraphRegion for global navigation and FacetedSubjectFrame for filtered views. Migration is incremental and non-breaking.

2. **Strategy pattern for layouts with LayoutRegistry** — Each layout is a standalone `ILayoutStrategy` implementation. Adding a layout means one new file. The rendering pipeline consumes `RenderableGraph`, not layout-specific data.

3. **Ontology Profiles (YAML configuration)** — Facet classification, visual mapping, query templates, and label extraction are all driven by declarative profiles. New ontologies require zero code changes.

4. **Middle-server with versioned API and contract testing** — OpenAPI 3.1 contract is the source of truth. Capability negotiation enables independent evolution. Consumer-driven contract tests in both CI pipelines prevent breaking changes.

5. **Configuration-driven endpoint management** — Each SPARQL endpoint is a YAML file. Adapter pattern handles non-standard endpoints. Health monitoring provides visibility into endpoint status.

6. **Testing at four levels** — Unit tests (SubjectFrame, Layout), integration tests (pipeline), visual snapshot tests (regression), and manual VR playtests (scholar tasks). Visual regression tests use deterministic seeds and pixel-difference comparison.

7. **Phase 0 (interface extraction) before all else** — Every subsequent improvement depends on clean interfaces between layers. This is a low-risk, high-leverage investment that unblocks all other work.
