# Merged Plan

## CheXR VR Knowledge Graph Visualization: Comprehensive Architecture for Dense Cultural Heritage Ontologies on Quest 3

---

## 0. Executive Summary

This plan addresses scaling CheXR from hundreds to thousands of nodes on Meta Quest 3 for dense CIDOC CRM ontology visualization. The core insight driving the architecture: **the real problem is data density, not rendering capacity**. A 3,000-node graph where only 30 labels are readable is functionally 30 nodes with 2,970 decorative dots. The plan therefore invests primarily in semantic filtering and compaction (reducing visible complexity 3–10×), supported by GPU-instanced rendering, a middle-server architecture, and interface-driven extensibility.

**Three highest-impact interventions:**
1. **CIDOC CRM semantic compaction** — reduces the visible graph 3–10× before rendering touches it [Source: critical-review]
2. **GPU-instanced rendering with adaptive quality** — enables 3,000 rendered nodes at 72 FPS within Quest 3's thermal envelope
3. **Interface-driven extensible architecture** — ontology profiles, pluggable layouts, and versioned APIs enable the system to evolve without rewrites [Source: maintainability]

**Realistic rendering targets**: 500 detailed nodes (readable labels, distinguishable edges) + 2,000 aggregated context nodes. The freed GPU budget is invested in richer per-node information display rather than maximizing raw node count. [Source: critical-review]

---

## 1. Architecture: Three-Tier with Offline-First Design

### 1.1 System Overview

```
[Data Packs (SQLite)]  ←→  [Quest 3 Client]  ←→  [Middle Server]  ←→  [SPARQL Endpoints]
      (offline)              (always works)        (when available)      (slow, unreliable)
```

**Rationale**: The middle-server is both a performance necessity and an extensibility enabler. Running SPARQL queries on the Quest 3 causes 2–90 second blocking that directly causes frame drops and GC pressure. However, the system must work offline because heritage scholars work in basements, archives, and conference venues with poor connectivity. Therefore: **offline-first, server-enhanced**. [Source: critical-review, performance]

### 1.2 Component Responsibilities

**Middle Server** (when available):
- SPARQL query execution, caching, and pagination
- **CIDOC CRM semantic compaction** (§5) — the highest-value server-side feature
- Relationship importance scoring and pre-computed degree/centrality metrics
- Community detection for clustering layout (Louvain algorithm)
- Force-directed layout initial computation (100 iterations in ~800ms vs ~1.8s on Quest 3)
- Data pack generation for offline use
- Content sanitization and input validation (§9)

**Quest 3 Client** (always works):
- SubjectFrame model with RelationshipSummary and FacetedSubjectFrame extensions (§4)
- Local SQLite data store (pre-loaded packs + server-synced cache)
- GPU-instanced rendering (§3) — target: 500 detailed + 2,000 aggregated nodes
- Layout algorithms via ILayoutStrategy (§6) — force-directed + semantic clusters initially
- Progressive loading with visual feedback
- Per-user encrypted cache for shared headset scenarios (§9)

**Web Client** (development can start from Phase 1): [Source: critical-review]
- 2D graph visualization via Cytoscape.js, same API as VR client
- Serves as testing tool, fallback, and accessibility option
- Validates the data model and API design before committing to expensive VR features
- **Rationale**: A 2D web client takes 2–4 weeks with existing libraries and provides immediate value to scholars while VR is refined. The middle-server API (REST + WebSocket) enables both interfaces.
- **Trade-off note**: The critical-review plan strongly recommends building the web client FIRST (before VR work) to validate the data model and serve as an immediate deliverable. This merged plan prioritizes VR since it is the project's core differentiator, but web client development CAN and SHOULD start as early as Phase 1 once the OpenAPI contract is defined in Phase 0. The web client is listed in Phase 5 for VR-blocking work only — an independent team can build it in parallel from Phase 1 onward. [Source: critical-review]

### 1.3 Trust Boundaries and Security Model [Source: security]

Each tier boundary is a trust boundary:
- **SPARQL endpoints → Server**: Untrusted. All responses validated, sanitized, and size-limited before forwarding.
- **Server → Quest 3**: Semi-trusted. TLS 1.3 with certificate pinning. JWT-based authentication via OAuth 2.0 Device Authorization Grant (RFC 8628) — purpose-built for input-constrained devices like VR headsets.
- **Critical rule**: SPARQL endpoint credentials NEVER reach the Quest 3 client. The middle server acts as a credential proxy.

### 1.4 Offline-First Design [Source: critical-review]

**Pre-session data packs**: Scholars (or IT support) prepare a dataset bundle (SQLite) containing a pre-crawled subgraph. Load onto Quest 3 via USB or local download. Target: 500 MB packs covering 10,000–50,000 entities.

**Server-optional architecture**: The client queries local data store first, server second. Server provides incremental updates, not the primary data path.

**Zero-configuration server discovery**: If a server is available on the local network, discover it via mDNS/Bonjour. No URL configuration needed — scholar walks into a room with the server running and the Quest 3 finds it automatically.

**Rationale**: Conference demos, library basements, and archives frequently have captive portals, firewalls blocking WebSocket connections, or no reliable WiFi. A system requiring network connectivity is a system that doesn't work where scholars actually need it.

---

## 2. Interface-Driven Extensibility Architecture [Source: maintainability]

### 2.1 Layer Boundaries with Explicit Contracts

The current ~2,700-line monolithic C# codebase has no interface boundaries between layers. Every subsequent improvement depends on clean interfaces. This is the foundational investment.

**Data flow with decoupled rendering:**
```
SPARQL Endpoint
     ↓ (via middle server or local data pack)
   RDF Triples
     ↓
   SubjectFrame (Onto layer) — via ISubjectFrame interface
     ↓
   ILayoutStrategy.ComputeLayout()
     ↓
   RenderableGraph  ←── Decoupling boundary
     ↓
   GPU Instance Buffers (XR layer)
     ↓
   Screen
```

Each arrow is an interface boundary that can be tested, versioned, and replaced independently.

### 2.2 RenderableGraph Abstraction

The rendering pipeline reads only `RenderableGraph` — it never touches SubjectFrame, RDF, or SPARQL directly:

```csharp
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
    public float Importance;       // 0.0–1.0, drives LOD selection and label priority
    public uint Flags;             // Bitfield: selected(1), hovered(2), expanded(4), pinned(8), hub(16)
    public float Padding;
}
```

**Rationale**: Separating the data model from rendering means changing SubjectFrame doesn't touch rendering, adding a layout algorithm only changes how positions are computed, and changing the rendering technology only changes the XR layer.

### 2.3 Ontology-Agnostic Design via Ontology Profiles [Source: maintainability]

Facet classification, visual mapping, query templates, and label extraction are driven by declarative YAML profiles. New ontologies require zero code changes.

```yaml
# profiles/cidoc-crm.yaml
profile:
  id: cidoc-crm
  name: "CIDOC Conceptual Reference Model"
  version: "7.1.2"

label_predicates:
  - "http://www.w3.org/2000/01/rdf-schema#label"
  - "http://www.cidoc-crm.org/cidoc-crm/P1_is_identified_by"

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

relationship_weights:
  "http://www.cidoc-crm.org/cidoc-crm/P14_carried_out_by": 1.0
  "http://www.cidoc-crm.org/cidoc-crm/P94_has_created": 0.9
  default: 0.5

queries:
  entity_neighbors: |
    SELECT ?p ?o WHERE { <{{uri}}> ?p ?o . } LIMIT {{limit}} OFFSET {{offset}}
  search: |
    SELECT DISTINCT ?s ?label WHERE {
      ?s rdfs:label ?label .
      FILTER(CONTAINS(LCASE(?label), LCASE("{{term}}")))
    } LIMIT {{limit}}
```

**Adding a new ontology**: Write one YAML file (30–60 minutes for a domain expert). No C# code changes. No recompilation. No redeployment to Quest 3 if profiles are loaded from the middle server.

**Rationale**: CIDOC CRM is the initial target, but the system should visualize biomedical ontologies (SNOMED CT, Gene Ontology), legal knowledge graphs (ELI), or any future ontology. Configuration-driven design makes this possible without engineering effort per ontology.

### 2.4 SPARQL Endpoint Lifecycle Management [Source: maintainability]

Each SPARQL endpoint is described by a declarative configuration file:

```yaml
# endpoints/bnf-data.yaml
endpoint:
  id: bnf-data
  name: "Bibliothèque nationale de France"
  url: "https://data.bnf.fr/sparql"
  profile: cidoc-crm

  connection:
    timeout_ms: 30000
    max_concurrent_queries: 2
    retry_count: 3

  auth:
    type: none    # Options: none, basic, bearer, api_key

  # Per-endpoint access control [Source: security]
  access_control:
    required_roles: []                           # Empty = public
    allowed_query_patterns: ["SELECT", "CONSTRUCT"]
    denied_query_patterns: ["DELETE", "INSERT", "DROP"]

  availability:
    health_check_interval_s: 300
    health_check_query: "ASK { ?s ?p ?o } LIMIT 1"

  cache:
    ttl_s: 3600
    volatile: false
```

For restricted endpoints, the access control section enforces role-based access:

```yaml
# endpoints/restricted-archive.yaml
endpoint:
  id: restricted-archive
  url: "https://internal.archive.example.org/sparql"
  auth:
    type: basic
    credentials_ref: "vault:restricted-archive/creds"
  access_control:
    required_roles: ["archive_researcher"]
    allowed_query_patterns: ["SELECT", "CONSTRUCT"]
    denied_query_patterns: ["DELETE", "INSERT", "DROP"]
```

**Endpoint Adapter Pattern** for non-standard SPARQL implementations:

```csharp
public interface IEndpointAdapter
{
    string TransformQuery(string standardQuery, EndpointConfig config);
    SparqlResultSet TransformResponse(string rawResponse, EndpointConfig config);
    bool CanHandle(EndpointConfig config);
}
```

Default adapter handles standard SPARQL 1.1. Specialized adapters handle Virtuoso extensions, GraphDB response format differences, Wikidata rate limiting, etc. Registered via chain-of-responsibility pattern.

**Endpoint health monitoring**: The server continuously monitors endpoint health with periodic ASK queries, tracks rolling average response times, and reports status (up/degraded/down) to the client. Scholars see a subtle green/yellow/red dot next to each data source name.

---

## 3. GPU-Instanced Rendering Pipeline [Source: performance]

### 3.1 Quest 3 Hardware Budget

| Resource | VR-Only Budget | Passthrough MR Budget | Source |
|---|---|---|---|
| Draw calls/frame | 150–200 | 100–150 | Meta guidelines; Quest 3 GPU 2.5× Quest 2 |
| Triangles/frame | 1.0–1.5M | 750K–1.0M | Quest 2 baseline × 2.5× uplift |
| Frame time | 13.89ms (72 FPS) | 13.89ms (target 11ms for headroom) | 72 FPS minimum |
| App RAM | ~5.5 GB usable | ~4.5 GB usable | 12 GB total minus OS/passthrough |
| Thermal sustained window | 30+ min | 15–25 min | Vapor chamber cooling; MR adds ~2.5W |

**Key insight**: The bottleneck is NOT triangle count (3,000 instanced nodes = ~56,500 triangles, 5.7% of budget). The bottleneck is draw calls (3,000 individual GameObjects = 3,000 draw calls, 20× over budget), CPU overhead, fill rate from overlapping transparent edges, and **label readability** — a cognitive constraint, not a GPU constraint. [Source: critical-review, performance]

### 3.2 Node Rendering via DrawMeshInstancedIndirect

Replace all individual `GameObject` nodes with a single instanced rendering system:

```csharp
struct NodeInstanceData {       // 48 bytes per node, GPU-aligned
    public Vector3 position;
    public float scale;          // 1.0 normal, 1.5 hub, 0.5 aggregate
    public Color color;          // Entity type encoding
    public float importance;     // 0.0–1.0, drives LOD and label priority
    public uint flags;           // Bitfield: selected, hovered, expanded, pinned, hub
    public float lodDistance;    // Cached camera distance for LOD bucketing
    public float padding;
}
```

**Memory for 5,000 nodes**: 5,000 × 48 bytes = 240 KB — negligible.

**LOD mesh tiers:**

| LOD Tier | Distance | Mesh | Tris/Node | Use |
|---|---|---|---|---|
| LOD0 (Near) | < 3m | Icosphere 2× subdivided | 80 | Focused exploration |
| LOD1 (Mid) | 3–12m | Icosphere 1× subdivided | 20 | Peripheral awareness |
| LOD2 (Far) | 12–30m | Camera-facing billboard | 2 | Context/orientation |
| Culled | > 30m | Not rendered | 0 | Beyond useful range |

**Draw call sequence per frame:**
1. Update instance buffer positions from layout system (~0.5ms for 3,000 nodes)
2. Sort instances into LOD buckets by distance (~0.2ms)
3. `Graphics.DrawMeshInstancedIndirect(LOD0_mesh, ...)` — near nodes
4. `Graphics.DrawMeshInstancedIndirect(LOD1_mesh, ...)` — mid nodes
5. `Graphics.DrawMeshInstancedIndirect(LOD2_mesh, ...)` — far billboards
6. **Total: 3 draw calls for all nodes**

**Critical compatibility**: Use **Vulkan** as graphics API (Quest 3 native support). `DrawMeshInstanced` has known driver bugs on Adreno with OpenGL ES 3. Vulkan also provides 10–12% better power efficiency, directly extending thermal headroom. [Source: performance]

**Fallback**: If `DrawMeshInstancedIndirect` has Adreno 740 driver issues, fall back to `DrawMeshInstanced` (1,023 instances per call — 3 calls for 3,000 nodes in 3 batches). [Source: performance]

### 3.3 Edge Rendering

Edges are the primary fill-rate concern. 8,000 edges with transparent blending cause severe overdraw.

**Approach**: Procedural line rendering via `DrawProceduralIndirect`. Vertex shader generates screen-space-width quads (2 triangles per edge) using `SV_VertexID` indexing into a StructuredBuffer. **No geometry shader** — not efficient on Adreno 740.

**Overdraw mitigation:**
- Edges rendered with alpha = 0.3 (semi-transparent) to show density
- Distance culling: edges beyond 15m (VR) / 10m (MR) not rendered
- Hub nodes with >50 visible edges use **edge bundling**: parallel edges to the same target region merged into a single wider line with multiplicity label
- Single pass, depth write off, depth test on — avoids z-fighting

**Memory for 10,000 edges**: 10,000 × 30 bytes = 300 KB.

### 3.4 Label Budget System [Source: critical-review, performance]

**The label budget, not the triangle budget, determines usable scale.** A graph of 2,000 nodes where you can only read 30 labels is functionally a graph of 30 nodes with 1,970 decorative dots.

**Budget**: Maximum **30 labels visible** (VR mode) / **20 labels** (MR mode). Labels assigned by priority:
1. Currently selected/hovered node (always labeled)
2. Nodes within 2m, sorted by importance score
3. Hub nodes (degree > 50), even if farther away

**Implementation**: Ring buffer of 30 pre-allocated TextMeshPro components. Label assignment system updates which nodes get labels each frame. Labels not in use are disabled (zero cost). Labels fade in/out over 0.2s to avoid popping.

**Cost**: 30 labels × ~200 tris average = 6,000 triangles, 1–2 draw calls (TextMeshPro batches).

**Rationale**: This is a DELIBERATE design constraint reflecting the critical-review plan's insight that the real bottleneck is cognitive, not computational. The remaining nodes exist as visual context for spatial memory, not as readable information.

### 3.5 Frustum Culling [Source: performance]

Unity's built-in frustum culling does NOT cull individual instances in `DrawMeshInstancedIndirect`. CPU-side culling required:

1. Extract frustum planes from camera matrix (6 planes)
2. Test each node's bounding sphere against frustum (~10 instructions per node)
3. Write only visible nodes to compacted "visible buffer"
4. Submit visible buffer to DrawMeshInstancedIndirect

**Cost**: Using Burst compiler + Jobs system for SIMD-accelerated testing, <0.05ms for 3,000 nodes. Typically 40–60% of nodes are outside frustum.

**Occlusion culling**: Explicitly DISABLED. Nodes are small spheres in open space — they rarely occlude each other. CPU cost of occlusion queries exceeds savings. [Source: performance]

### 3.6 Passthrough Mode Performance Compensation [Source: performance]

Passthrough (MR) reduces available GPU headroom by 20–40%. Dynamic adaptation:

| Parameter | VR Mode | Passthrough MR Mode |
|---|---|---|
| Max rendered nodes | 3,000 | 2,000 |
| Max near-LOD nodes | 200 | 120 |
| Max visible edges | 8,000 | 5,000 |
| Max visible labels | 30 | 20 |
| LOD thresholds | 3m / 12m / 30m | 2.5m / 8m / 20m |
| Edge render distance | 15m | 10m |

**Detection**: Query `OVRManager.isInsightPassthroughEnabled` at startup and on mode change. Parameters take effect next frame — no drops during transition.

**Thermal note from research (arxiv:2509.18929)**: Quest 3 MR compositing adds ~2.5W thermal load, with throttling after 5–10 minutes of sustained MR at 720p30. The plan's claim of 2,000 nodes in passthrough is achievable for typical 15-minute sessions but **will degrade under sustained 30+ minute use**. The adaptive quality system (§3.7) compensates. [Source: critical-review]

### 3.7 Adaptive Quality System (Thermal Management) [Source: performance]

**Monitoring**: Track `1.0 / Time.deltaTime` averaged over 30 frames.

| Tier | Trigger | Action | Expected Recovery |
|---|---|---|---|
| Normal | FPS ≥ 68 | Full quality | N/A |
| Reduced | FPS 60–67 for 3+ sec | LOD distances shrink 30%; max nodes −20%; disable edge animations | +5–8 FPS |
| Minimal | FPS 50–59 for 3+ sec | Billboard-only beyond 5m; max labels = 15; edge distance = 5m | +10–15 FPS |
| Critical | FPS < 50 for 3+ sec | Show only 500 nearest nodes; edges hidden except selected node's; alert user | +20+ FPS |

**Recovery**: When FPS returns above 70 for 10 consecutive seconds, restore one quality tier. Hysteresis prevents oscillation.

**GPU priority**: Use `OVRManager.suggestedCpuPerfLevel` and `suggestedGpuPerfLevel` to indicate GPU priority (pipeline is GPU-bound).

---

## 4. SubjectFrame: Extend, Don't Replace [Source: maintainability, critical-review]

### 4.1 Why SubjectFrame is Correct

SubjectFrame represents one RDF subject with its (predicate, object) pairs. For a heritage scholar clicking on "Author X" and wanting to see their books, publishers, and dates, this is the natural abstraction — it mirrors how scholars think about entities.

**Key insight**: SubjectFrame is correct for local entity exploration. The problem is not SubjectFrame itself but that it has no complementary abstraction for global graph structure. [Source: maintainability]

### 4.2 Extension 1: FacetedSubjectFrame

```csharp
public interface IFacetedSubjectFrame : ISubjectFrame
{
    IReadOnlyDictionary<RelationshipFacet, IReadOnlyList<PredicateObject>> FacetedRelationships { get; }
    RelationshipSummary Summary { get; }  // Counts per facet, total vs. visible
}

public enum RelationshipFacet
{
    Temporal,      // P4_has_time-span, P82_at_some_time_within
    Spatial,       // P53_has_former_or_current_location
    Authorship,    // P14_carried_out_by, P94_has_created
    Provenance,    // P30_transferred_custody_of, P22_transferred_title_of
    Citation,      // Domain-specific citation predicates
    Other          // Everything else
}
```

Facet classification is driven by the ontology profile YAML (§2.3), not hardcoded. The same extension works for any ontology that provides its own facet mapping.

### 4.3 Extension 2: RelationshipSummary

Precomputed server-side digest per entity: relationship type counts, top-K important neighbors, cache invalidation hash. Enables hub node rendering (§7) without loading all 500 edges.

**LazyEdgeLoading**: Unexpanded nodes carry only RelationshipSummary (~500 bytes) instead of the full predicate-object list (~25 KB). This reduces memory for the 80% of visible nodes in context but not actively explored. [Source: performance]

### 4.4 Extension 3: GraphRegion (Global Navigation)

```csharp
public interface IGraphRegion
{
    string RegionId { get; }
    string Label { get; }
    int MemberCount { get; }
    IReadOnlyList<string> MemberUris { get; }
    Vector3 Centroid { get; set; }
    float Radius { get; }
    IReadOnlyDictionary<string, int> TypeDistribution { get; }
    IReadOnlyList<RegionEdge> InterRegionEdges { get; }
}
```

Computed server-side (Louvain community detection). Users see regions first, then drill into SubjectFrames within a region. This provides the global overview that SubjectFrame lacks.

**Implementation timing**: GraphRegion is deferred to Phase 4 — it requires semantic cluster layout to be working first. [Source: maintainability, critical-review]

### 4.5 Migration Strategy (Non-Breaking)

**Phase 1**: Extract `ISubjectFrame` interface from concrete class. All consumers reference the interface. Purely additive — existing code continues to work.

**Phase 2**: Create `FacetedSubjectFrame` implementing `IFacetedSubjectFrame`. Facet classification runs as post-processing. Old code sees `ISubjectFrame`; new code can cast to `IFacetedSubjectFrame`.

**Phase 3**: GraphRegion is a parallel navigation layer referencing SubjectFrames by URI, not by containment. No SubjectFrame changes required.

---

## 5. CIDOC CRM Semantic Compaction Layer [Source: critical-review]

### 5.1 The Data Density Problem

CIDOC CRM is not just "dense" — it's structurally redundant. The model uses event-based relationships: a person doesn't directly "author" a book — instead, a "Creation Event" links to the person (via `P14_carried_out_by`), the book (via `P94_has_created`), and a time-span (via `P4_has_time-span`). This means:

- A single "authored by" relationship in human terms requires **3+ RDF triples and 2+ intermediate entities**
- Expanding one node by one hop produces roughly **3× more entities** than a simpler ontology
- Many intermediate entities (Events, Time-Spans, Appellations) are structurally necessary but informationally redundant for visualization

### 5.2 Compaction Rules

The semantic compaction layer runs on the middle server:

```
SPARQL Endpoint → [Server: Query → Compact → Rank → Cache → API] → [Quest 3: Render]
```

1. **Collapse event intermediaries**: Replace `Person → Creation Event → Book` with `Person → authored → Book`, preserving the event URI for provenance
2. **Deduplicate symmetric relationships**: Detect and merge bidirectional encodings of the same relationship
3. **Rank relationship importance**: `P14_carried_out_by` (authorship) is vastly more interesting to scholars than `P2_has_type` (classification). Configurable importance ranking per predicate via ontology profile (§2.3)
4. **Aggregate high-frequency patterns**: If an author has 500 publications, create one "authored (500)" super-edge that expands on demand

### 5.3 Quantified Impact

| Stage | Entity Count |
|---|---|
| Raw CIDOC CRM | 3,000 entities |
| After semantic compaction | ~1,000 meaningful entities |
| After importance filtering | 300–500 visible entities |
| Rendering target | 300–500 detailed nodes |

**Semantic compaction alone reduces the rendering challenge by 6–10×** — more than GPU instancing and LOD optimization combined.

### 5.4 Design Properties

- **Configurable per ontology**: CIDOC CRM rules built-in, extensible for other ontologies via the ontology profile
- **Reversible**: User can "expand" a compacted relationship to see the full event chain
- **Transparent**: UI shows "this relationship was simplified from 3 triples"
- **CompactedRelationship field**: Each compacted edge includes a reference to the original triple chain for provenance

**Rationale**: This is the single highest-impact feature in the entire plan. It reframes the problem from "how do we render 3,000 nodes?" to "how do we show scholars the 200 most important entities in a graph of 50,000?" — a filtering problem, not a rendering problem.

---

## 6. Pluggable Layout System [Source: maintainability]

### 6.1 ILayoutStrategy Interface

```csharp
public interface ILayoutStrategy
{
    string LayoutId { get; }
    string DisplayName { get; }
    IReadOnlySet<RelationshipFacet> RequiredFacets { get; }

    LayoutResult ComputeLayout(
        IReadOnlyList<LayoutNode> nodes,
        IReadOnlyList<LayoutEdge> edges,
        LayoutConfig config);

    bool SupportsIncrementalUpdate { get; }

    LayoutResult UpdateLayout(
        LayoutResult previousResult,
        IReadOnlyList<LayoutNode> addedNodes,
        IReadOnlyList<LayoutNode> removedNodes,
        IReadOnlyList<LayoutEdge> addedEdges,
        IReadOnlyList<LayoutEdge> removedEdges,
        LayoutConfig config);
}

public struct LayoutNode
{
    public string Uri;
    public Vector3 CurrentPosition;
    public float Mass;
    public bool Pinned;              // User has manually positioned this node
    public Dictionary<string, object> Metadata;
}

public struct LayoutEdge
{
    public string SourceUri;
    public string TargetUri;
    public RelationshipFacet Facet;
    public float Weight;
}

public class LayoutResult
{
    public Dictionary<string, Vector3> Positions;
    public bool IsComplete;           // False for iterative layouts still converging
    public int IterationsCompleted;
    public float Energy;              // Convergence metric
}
```

### 6.2 LayoutRegistry with Facet-Based Compatibility

```csharp
public class LayoutRegistry
{
    private readonly Dictionary<string, ILayoutStrategy> _strategies = new();

    public void Register(ILayoutStrategy strategy) =>
        _strategies[strategy.LayoutId] = strategy;

    public IEnumerable<ILayoutStrategy> GetCompatibleLayouts(
        IReadOnlySet<RelationshipFacet> availableFacets) =>
        _strategies.Values.Where(s => s.RequiredFacets.IsSubsetOf(availableFacets));
}
```

The layout picker UI queries `GetCompatibleLayouts()` — if the current graph has no temporal data, `TimelineLayout` won't appear. This prevents confusing scholars with inapplicable options.

### 6.3 Initial Layouts: Two, Not Four [Source: critical-review, maintainability trade-off]

Building four good, usable, tested layout algorithms with proper data handling and interaction patterns is a multi-month effort. Start with two:

| Layout | Class | Incremental? | Required Facets | Server-Assisted? |
|---|---|---|---|---|
| **Force-Directed 3D** | `ForceDirectedLayout` | Yes | None | Yes (initial iterations) |
| **Semantic Clusters** | `ClusterLayout` | Yes | None | Yes (Louvain) |

**Rationale**: Force-directed is the default for general exploration. Semantic clusters map directly to CIDOC CRM classes and give scholars the most natural entry point. These two cover the primary use cases. Hierarchical and timeline layouts are deferred to Phase 5+ behind the ILayoutStrategy interface.

**Trade-off acknowledged**: The performance plan proposes 4 layouts from the start. The critical-review plan argues for 2. We choose 2 initially because each layout requires different data to be fetched and preprocessed (§6.5), making "cold" layout switches expensive. Two well-tested layouts deliver more value than four fragile ones.

**How to add a new layout in the future** (e.g., a "Citation Network" layout): [Source: maintainability]

1. Create `CitationNetworkLayout.cs` implementing `ILayoutStrategy` — set `RequiredFacets = { RelationshipFacet.Citation }`, implement a radial tree algorithm centered on the most-cited entity
2. In startup initialization, add: `layoutRegistry.Register(new CitationNetworkLayout());`
3. **Files changed: 2** (new layout file + registration line). Zero changes to rendering, interaction, or data pipeline.

If the project grows beyond 5–6 layouts, switch from manual registration to assembly scanning:
```csharp
var layoutTypes = AppDomain.CurrentDomain.GetAssemblies()
    .SelectMany(a => a.GetTypes())
    .Where(t => typeof(ILayoutStrategy).IsAssignableFrom(t) && !t.IsAbstract);
foreach (var type in layoutTypes)
    layoutRegistry.Register((ILayoutStrategy)Activator.CreateInstance(type));
```

### 6.4 Layout Computation Performance [Source: performance]

**Force-directed (Barnes-Hut, O(n log n) per iteration):**

| Platform | 1,000 nodes | 3,000 nodes |
|---|---|---|
| Server CPU (modern x86) | 2ms/iteration | 8ms/iteration |
| Quest 3 GPU compute shader | 5ms/iteration | 18ms/iteration |
| Quest 3 CPU (single-threaded) | 15ms/iteration | 90ms/iteration |

**Strategy**: Server computes initial layout (100+ iterations, ~800ms–3s for 3,000 nodes). Quest 3 GPU compute shader runs 2–3 refinement iterations per frame (budgeted to 3ms max) for interactive repositioning.

**Convergence note** [Source: critical-review]: 100 iterations of Barnes-Hut on 1,000 nodes does NOT necessarily produce a stable, readable layout. The literature shows convergence typically requires 300–500 iterations for graphs with high clustering coefficients — exactly the CIDOC CRM case. Realistic server computation for a quality layout: **1–3 seconds** for 3,000 nodes. This means layout pre-computation and caching is essential — the <500ms layout switch target (§16) is achievable only when switching between pre-computed cached layouts, not computing from scratch.

**CPU fallback**: Compute shader support on Adreno 740 has known reliability issues (documented in Unity Issue Tracker). The plan MUST include a CPU fallback path for layout computation — either server-only initial layout with no client refinement, or Burst-compiled CPU Barnes-Hut. [Source: critical-review]

**Compute shader specifics for Adreno 740**: Thread group size 64 (optimal for Adreno wavefront size), SoA buffer layout for cache coherence, `groupshared` for octree node data within thread groups. [Source: performance]

### 6.5 Layout Switching: Data Requirements [Source: critical-review]

Different layouts need different data — switching is a data-restructuring problem, not just position recalculation:

- **Force-directed**: Adjacency list, node positions, edge weights. All relationships equal.
- **Semantic clusters**: Pre-computed community detection (Louvain, server-side). Significant computation time for 1,000+ nodes — must be cached.

Each layout mode should pre-compute and cache its data when the graph changes, so switching between cached layouts is instant (just position interpolation).

### 6.6 Layout Transition Manager

```csharp
public class LayoutTransitionManager
{
    private const float TransitionDuration = 1.5f;  // ease-in-out

    public async Task TransitionTo(
        ILayoutStrategy newLayout,
        IReadOnlyList<LayoutNode> nodes,
        IReadOnlyList<LayoutEdge> edges,
        LayoutConfig config)
    {
        // 1. Capture current positions
        // 2. Compute target positions (server-assisted if >200 nodes)
        // 3. Animate over TransitionDuration (ease-in-out per node)
        // 4. Camera auto-frames new bounding volume
        // 5. Store previous layout positions for undo (one level)
    }
}
```

**Performance during transition**: Zero additional cost — just updating position floats in the instance buffer (~0.5ms for 3,000 nodes). No spike in draw calls, triangles, or memory.

**VR comfort note**: 1,000+ nodes simultaneously moving is disorienting in VR where spatial stability is critical. Consider staggering movement outward from the user's gaze center. [Source: critical-review]

---

## 7. Hub Node Handling (500+ Edges) [Source: performance]

### 7.1 Multi-Level Solution

**Level 1 — Server-side aggregation**: Server computes `RelationshipSummary`: `{ type: "authored", count: 487 }, { type: "cited_by", count: 23 }`. Client receives summary first (< 500 bytes), not 500 edges. Only top-K edges per type sent with full data (K = 20 default).

**Level 2 — Visual aggregation**: Hub node rendered at 1.5× normal radius with colored ring showing relationship type distribution (pie chart ring). Only top-20 edges as individual lines. Remaining edges as one "bundle" line per type, thickness proportional to count. Label: "487 connections (20 shown)."

**Level 3 — Progressive disclosure**: User taps a pie chart segment to expand that relationship type. Publication nodes appear as LOD2 billboards (2 tris each = 974 tris for 487 — trivial). User pinches to zoom for details.

**Level 4 — Filtering (user control)**: Wrist menu filter panel toggles relationship types globally. Per-hub radial menu selects types to show. Temporal filter: "Show only publications 1990–2000."

### 7.2 Performance Impact

| Scenario | Nodes | Edges | Additional Triangles |
|---|---|---|---|
| Hub collapsed (default) | 1 | 5 bundles | +164 |
| Hub top-20 shown | 21 | 20 | +1,680 |
| Hub fully expanded | 488 | 487 | +10,694 (LOD2) |

All scenarios within same instanced draw calls — no additional draw call cost.

---

## 8. Middle-Server API Design [Source: maintainability, performance]

### 8.1 API Contract and Versioning

**URL-based versioning:**
```
/api/v1/entity/{uri}
/api/v1/entity/{uri}/neighbors?limit=20&offset=0
/api/v1/subgraph/{uri}?depth=2
/api/v1/search?q=term&limit=20
/api/v1/regions
/api/v1/layout/{layoutId}
```

**Capability negotiation on WebSocket connect:**
```json
// Client sends:
{ "clientVersion": "1.3.0", "supportedApiVersions": ["v1"], "supportedWireFormats": ["msgpack", "json"] }

// Server responds:
{ "serverVersion": "2.1.0", "negotiatedApiVersion": "v1", "negotiatedWireFormat": "msgpack",
  "availableFeatures": ["incremental-layout", "region-navigation", "offline-export"],
  "availableProfiles": ["cidoc-crm"] }
```

**Schema evolution rules** (non-breaking within a version): New fields may be added (clients must ignore unknown fields). Fields may NOT be removed or renamed. Response structure may NOT change.

### 8.2 Wire Format: MessagePack with JSON Fallback [Source: performance]

- **Primary**: MessagePack — ~40% smaller than JSON, fast to parse on Quest 3's ARM CPU
- **Fallback**: JSON for debugging and clients that don't support MessagePack
- **Incremental binary deltas**: Typical expansion (20 new nodes) ≈ 1.5 KB; layout recomputation (3,000 positions) ≈ 40 KB. All within WiFi 6 capabilities.

### 8.3 Server Technology

**Recommended: Python FastAPI + Redis**

| Choice | Justification |
|---|---|
| FastAPI | Async I/O (handles slow SPARQL endpoints without blocking); OpenAPI spec auto-generated; WebSocket built-in; Python has strong RDF libraries (rdflib, SPARQLWrapper) |
| Redis | Sub-millisecond LRU cache with TTL; persists to disk for crash recovery; shared across sessions |
| Docker | Single `docker-compose up` deployment; no manual dependency management |

**Server hardware**: Any machine with 4+ GB RAM and network access. A researcher's laptop suffices. No GPU needed — Barnes-Hut layout computation uses CPU, ~100ms for 3,000 nodes on modern x86.

**Query concurrency limits** [Source: performance]: The server protects both itself and downstream SPARQL endpoints:
- **Per-endpoint query limit**: Configurable per endpoint (default: 3 concurrent queries, set in endpoint YAML `max_concurrent_queries`). Prevents one user's exploration from monopolizing a slow endpoint.
- **Global query budget**: Maximum 20 concurrent SPARQL queries across all endpoints. Additional queries are queued with priority ordering (user-initiated > prefetch > background refresh).
- **Response size enforcement**: The server streams SPARQL responses and aborts if response exceeds configured maximum (10 MB default).

### 8.4 Contract Testing [Source: maintainability]

**Shared contract specification** (OpenAPI 3.1): Stored as `openapi.yaml` in shared repository. Both server and client CI pipelines validate against it.

**Server-side contract tests** verify response schemas match the OpenAPI contract.

**Client-side contract tests** verify the Unity client tolerates unknown fields (forward compatibility) and works with minimal required fields.

---

## 9. Security and Data Integrity [Source: security]

### 9.1 Authentication

**OAuth 2.0 Device Authorization Grant (RFC 8628)**: Quest 3 has no keyboard for password entry. The device flow shows a QR code in VR; scholar authenticates on phone/laptop; app receives JWT access token (1-hour expiry) + refresh token (30 days).

**Token storage**: Android Keystore (never PlayerPrefs or plain files). Silent refresh when <5 minutes remaining. On failure, degrade to offline mode — never prompt re-authentication in VR.

**Three roles (RBAC)**:
| Role | Permissions |
|---|---|
| viewer | Browse public endpoints, read cached data |
| researcher | + query restricted endpoints, export subgraphs |
| admin | + manage endpoint registry, purge caches |

### 9.2 Input Validation and Sanitization

**Server-side (primary)**:
- Response size limits: 10 MB per query, 50,000 max triples, 10,000 char max literal, 2,048 char max URI
- Well-formed URI validation (RFC 3986)
- TextMeshPro rich text tag stripping (prevents `<color=red><size=200>FAKE</size></color>` injection)
- Unicode NFC normalization (prevents homoglyph attacks)
- SPARQL injection prevention: NEVER concatenate user-provided strings into queries — use parameterized templates with validated URIs

**Client-side (defense in depth)**:
- `TMP_Text.richText = false` on ALL data-sourced text components
- Position clamping: all node positions within ±1,000 units from origin
- Max 60 WebSocket messages per second processed; excess queued (max 1,000) then dropped

**API request validation**:
- URI must pass RFC 3986, ≤2,048 chars
- Subgraph depth must be 1–5 (prevents unbounded traversal)
- Search strings ≤500 chars, sanitized before SPARQL query building
- Only SELECT and CONSTRUCT queries permitted for non-admin roles

**Rate limiting** [Source: security]:
- Per-user: 60 API requests per minute per authenticated user. Burst allowance of 10 requests.
- Per-endpoint: Configurable concurrent query limit (see §8.3)
- Query complexity: Multi-hop queries limited to 3 hops. Unbounded property paths (`*`, `+`) without depth bounds are rejected. All forwarded queries include a `LIMIT` clause (max 1,000 results).

### 9.3 Data Provenance [Source: security]

Every SubjectFrame carries provenance metadata:
```json
{
  "provenance": {
    "endpoint_id": "bnf-data",
    "query_timestamp": "2026-03-24T18:45:00Z",
    "cache_status": "hit",
    "cache_age_seconds": 3420,
    "transformation_log": ["relationship_type_inference: crm:P14 → AUTHORSHIP"],
    "response_hash": "sha256:a1b2c3d4..."
  }
}
```

**User-facing**: Info panel shows "Source: Bibliothèque nationale de France. Last updated: 2 hours ago. Relationships: 12 of 47 shown." with [View raw data] and [Refresh from source] actions.

**Data freshness indicators**: Subtle node border color — green (<1h), yellow (1–24h), orange (>24h), red (>7d cached). Non-intrusive banner when exploring stale data.

### 9.4 Cache Security for Shared Headsets

- Per-user encrypted cache using key derived from access token via HKDF, stored in Android Keystore
- Session isolation: on user switch, previous user's RAM cache zeroed and deallocated
- Auto-lock after 5 minutes of inactivity (configurable)
- On token expiry without refresh (30 days): persistent cache files deleted

### 9.5 Response Integrity

SHA-256 hash computed for each SPARQL response. Stored alongside cached data and verified on retrieval. Cache corruption detected → entry evicted → fresh query issued → client notified.

---

## 10. Data Management and Caching [Source: performance, critical-review]

### 10.1 Progressive Loading Pipeline

All data loading goes through a 4-stage pipeline keeping VR responsive:

**Stage 1 — Instant feedback (0–100ms)**: Pulsing ring animation on expanded node. "Loading connections…" indicator. Expansion request sent to server via WebSocket.

**Stage 2 — Count preflight (100ms–2s)**: Server runs `COUNT` query (10–50× faster than full data query). Client updates: "Loading: 0 of 487 connections."

**Stage 3 — Paginated streaming (2s–30s)**: Server streams neighbor data in pages of 20 entities (~1.5 KB per page). Client processes each page in <50ms. Nodes animate in from parent node over 300ms (staggered). Layout system runs incremental updates. User can interact with already-loaded nodes. Progress: "Loading: 60 of 487 connections."

**Stage 4 — Background completion (30s–90s+)**: After first 100 entities (~5–10 seconds), expansion feels "complete enough." Remaining entities load at lower priority. User can cancel via "Stop loading" button.

**Key invariant**: No loading operation blocks the Unity main thread. All SubjectFrame construction in batches of ≤10 per frame, budgeted to ≤3ms.

**Background Query Priority Queue** [Source: performance]: The middle server maintains a query queue per client session:

| Priority | Queue | Max Concurrent | Example |
|---|---|---|---|
| **P0 (user-initiated)** | Immediate | 2 | User expands a node |
| **P1 (prefetch)** | Background | 2 | Neighbors of selected (not expanded) nodes |
| **P2 (speculative)** | Idle | 1 | Type-based prediction (user has been expanding Person nodes) |

**Cancellation rules**: When a P0 request arrives, all P2 requests are cancelled. P1 requests are paused until P0 completes. This ensures user-initiated actions always get full bandwidth. The SPARQL endpoint receives at most 3 concurrent queries per endpoint (configurable, see §8.3), preventing one user's exploration from overwhelming a slow endpoint.

### 10.2 Predictive Prefetching [Source: performance]

1. **Hover prefetch**: Hand ray hovers >500ms → prefetch SubjectFrame summary
2. **Selection prefetch**: Node selected → prefetch full first page of neighbors
3. **Pattern-based**: Track last 5 expanded entity types; if 3+ same type, prefetch others of that type
4. **Backtrack prediction**: Keep last 10 expanded subgraphs in RAM for instant re-expansion

**Prefetch memory budget**: 64 MB (~2,500 entities at ~25 KB each).

### 10.3 Server-Side Cache (Redis) [Source: performance]

| Tier | Key Pattern | TTL | Max Size | Expected Hit Rate |
|---|---|---|---|---|
| SPARQL result | `sparql:{endpoint}:{query_hash}` | 1 hour | 2 GB | 40–60% |
| SubjectFrame | `sf:{uri_hash}` | 4 hours | 1 GB | 60–80% |
| Neighbor count | `count:{uri_hash}` | 24 hours | 50 MB | 90%+ |
| Layout positions | `layout:{subgraph_hash}` | 30 minutes | 512 MB | 20–30% |

**Cache isolation by user role**: Entries tagged with minimum required role. Viewer lookups only return public endpoint entries — prevents cache-based privilege escalation. [Source: security]

### 10.4 Client-Side Cache (Quest 3) [Source: performance]

| Tier | Storage | Size | Purpose |
|---|---|---|---|
| Session graph | RAM | 256 MB max | All SubjectFrames this session — instant backtrack |
| Prefetch buffer | RAM | 64 MB max | Predicted next-click entities |
| Persistent cache | Flash storage | 200 MB max | Offline access to recently explored subgraphs |
| Instance buffers | GPU memory | ~1 MB | Node/edge render data |

**Total client RAM for caching**: ~375 MB — well within 4.5–5.5 GB app budget.

**Semantic-aware eviction**: When RAM approaches 256 MB, evict subgraphs topologically farthest from current focus (graph distance, not spatial distance).

### 10.5 Complete Memory Budget [Source: performance]

| Component | RAM Usage |
|---|---|
| Unity engine + XR runtime | 800 MB |
| Passthrough subsystem | 500–1,000 MB |
| OS + system services | 2,000 MB |
| **Available for app** | **4,000–5,000 MB** |
| Session + prefetch cache | 320 MB |
| Instance buffers | ~1 MB |
| Label system (TMP) | 15 MB |
| UI textures + icons | 32 MB |
| Compute shader buffers | 4 MB |
| WebSocket buffers | 2 MB |
| **App total** | **~375 MB** |
| **Headroom** | **~3.6–4.6 GB** |

### 10.6 Garbage Collection Mitigation [Source: performance]

1. **Object pooling**: Pre-allocate 5,000 SubjectFrame objects — recycle from pool, never instantiate/destroy during exploration
2. **No string allocation in hot paths**: Labels cached as `NativeArray<byte>`; no `string.Format` during frame updates
3. **Incremental GC**: `GarbageCollector.incrementalTimeSliceNanoseconds = 1000000` (1ms budget)
4. **NativeContainers**: Instance buffers, layout arrays, spatial hash maps use `NativeArray`/`NativeHashMap` — invisible to GC
5. **MessagePack deserialization**: Pre-allocated byte buffer; deserialize directly into pooled objects — zero intermediate string allocation

---

## 11. Completeness Indicators [Source: performance]

### 11.1 Node-Level

Ring around each expanded node: filled portion = `shown_connections / total_connections`. Total from COUNT preflight query (cached). Ring rendered as part of instanced shader — zero additional draw calls.

### 11.2 Graph-Level

Subtle HUD text: "Showing 234 of ~12,400 entities." Total count fetched once per session. Updated only on node add/remove.

### 11.3 Filter Indicator

Badge on wrist menu: "Filters active: hiding 460 temporal, 120 spatial." Computed when filters change, not per frame.

---

## 12. Testing Strategy [Source: maintainability]

### 12.1 Testing Pyramid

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

### 12.2 Unit Tests (No VR Headset Needed)

Run in Unity Test Framework Edit Mode:
- SubjectFrame: facet classification, relationship summary correctness
- Layout: node separation, pinned node preservation, incremental update stability
- Ontology profile: YAML loading, facet mapping, visual mapping

**Representative test examples** [Source: maintainability]:

```csharp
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
        // No two nodes within minimum separation distance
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
        // Original node positions should not drift more than threshold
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

**Target**: 50+ unit tests.

### 12.3 Integration Tests (Unity Play Mode)

Mock middle server returning known data → verify pipeline end-to-end: entity expansion loads neighbors, positions them, respects LOD rules.

**Target**: 20+ integration tests.

### 12.4 Visual Snapshot Tests (Regression)

Deterministic test graphs with fixed nodes, edges, and layout seed → render to RenderTexture → pixel-difference comparison against stored references. 2% threshold. Deterministic seeds prevent flakiness.

**Target**: 10+ reference graphs.

### 12.5 Contract Tests [Source: maintainability]

Server-side (Python pytest) + client-side (Unity Test Framework) validate against shared OpenAPI 3.1 spec. Failing contract tests block deployment.

**Target**: 15+ contract tests.

### 12.6 VR Playtesting Protocol

Per milestone, 3–5 scholars perform task-based testing:

| Task | Success Criteria |
|---|---|
| Find all publications by Author X | Found within 3 minutes |
| Compare publication networks of X and Y | Identifies shared publishers |
| Switch layout views | Transition smooth, scholar maintains orientation |
| Navigate back to previously explored entity | Uses breadcrumbs/history within 30 seconds |
| Explore hub node with 200+ connections | Can filter to useful subset |

### 12.7 Audit Logging [Source: security]

Server maintains audit log of security-relevant events: authentication, queries, access denials, validation failures, cache purges. Basic anomaly detection flags unusual patterns (>100 entities in 5 minutes, 10× typical response sizes).

### 12.8 Maintainability Metrics and Extensibility Definition [Source: maintainability]

**Metrics to track:**

| Metric | Current (Estimated) | Target | How to Measure |
|---|---|---|---|
| Files changed to add new layout | 10+ (tightly coupled) | 1–2 | Count files in PR |
| Files changed to add new ontology | Unknown (code changes) | 0 (config only) | Count C# files in PR |
| Files changed to add new endpoint | Unknown (code changes) | 0 (config only) | Count C# files in PR |
| Unit test count | 0 | 50+ | Unity Test Runner |
| Integration test count | 0 | 20+ | Unity Test Runner + server CI |
| Visual regression test count | 0 | 10+ | CI pipeline |
| Contract test count | 0 | 15+ | Server CI |
| Time to onboard new developer | Unknown | < 1 day with docs | Measure with actual developers |

**Definition of "extensible"** — the architecture is extensible when all three hold:

1. **New layout**: A developer who has never seen the codebase can add a new layout by creating one C# file implementing `ILayoutStrategy`, registering it, and running existing tests — in under 4 hours.
2. **New ontology**: A domain expert (not a developer) can add support for a new ontology by writing a YAML profile file — in under 2 hours. No C# compilation needed.
3. **New endpoint**: An administrator can connect a new SPARQL endpoint by creating an endpoint YAML configuration file — without touching the Unity client.

---

## 13. VR Interaction and Usability Design

### 13.1 Is VR the Right Medium? [Source: critical-review]

VR adds value for:
1. **Spatial memory**: 3D layout helps users remember entity locations — validated in literature (Frontiers in VR, 2023) for repeated exploration
2. **Immersive focus**: Removes distractions for deep exploration sessions

VR does NOT add value for: quick lookups, comparison tasks, collaborative review, data export. **The middle-server API enables both VR and web interfaces.** The web client serves as testing tool, fallback, and accessibility option.

### 13.2 Session Design [Source: critical-review]

Plan for **15-minute focused exploration sessions**, not 30+ minutes. VR headsets are uncomfortable for extended scholarly research. Support short, focused sessions with bookmarking and session export/import for continuity across sessions.

### 13.3 Input Method [Source: critical-review]

Hand tracking is the primary input but **fails in some lighting conditions** (archive reading rooms, conference halls). **Controller input must be supported as a primary fallback**, not a secondary consideration. Both input methods use the same interaction patterns (point-and-select, grab-to-move, wrist menu).

### 13.4 Onboarding [Source: critical-review]

Plan for 3–5 failed/frustrating first sessions before a scholar becomes comfortable. The onboarding tutorial (3–5 minutes) should cover:
1. Basic navigation (move, look, teleport)
2. Selecting and expanding nodes
3. Using the wrist menu for filters and layout switching
4. Understanding completeness indicators

Contextual tips appear during first 3 sessions for undiscovered interactions.

### 13.5 Success Criteria [Source: critical-review]

The plan needs measurable success criteria to avoid being "another proof-of-concept":

- **Minimum**: A heritage scholar can find a specific entity and explore its 2-hop neighborhood within 5 minutes of putting on the headset (after onboarding)
- **Target**: A scholar completes a research task (e.g., "identify all collaborators of author X who also published in city Y") faster in VR than with a SPARQL query builder
- **Stretch**: A scholar discovers a previously unknown connection they would not have found via 2D tools

### 13.6 What Makes This Attempt Different from Failed Proof-of-Concepts [Source: critical-review]

Three specific advances:
1. **Quest 3 hardware**: XR2 Gen 2 is genuinely 2–3× more capable than Quest 2
2. **GPU instancing maturity**: Unity 6.0's instanced rendering for mobile VR is significantly more reliable than prior versions
3. **Middle-server architecture**: Previous proof-of-concepts ran everything on the headset. Offloading data processing to a server decouples data scale from rendering scale

---

## 14. Implementation Sequence

### Phase 0: Foundation (Weeks 1–3) — Interface Extraction + Semantic Compaction

**Goal**: Establish interface boundaries and build the highest-impact server-side feature.

| Week | Task | Risk | Impact |
|---|---|---|---|
| 1 | Extract `ISubjectFrame`, `IRdfParser`, `ISparqlClient` interfaces | Low — behavioral no-op | Enables all subsequent work |
| 1 | Create `RenderableGraph` struct; XR layer consumes it | Medium — rendering refactor | Decouples data from rendering |
| 2 | Middle server skeleton (FastAPI + Redis + Docker) | Low | Infrastructure |
| 2 | CIDOC CRM semantic compaction layer on server | Medium | **6–10× visible graph reduction** |
| 3 | Define OpenAPI 3.1 contract (`openapi.yaml`) | Low | Shared source of truth |
| 3 | First 10 unit tests + Unity Test Framework setup | Low | Testing foundation |

**Milestone**: All layer boundaries have explicit interfaces. Semantic compaction demonstrably reduces CIDOC CRM graphs. Unit tests pass. Behavior identical to before.

### Phase 1: GPU Instancing + Server Communication (Weeks 4–7)

**Goal**: Replace GameObjects with instanced rendering; connect to middle server.

| Week | Task | Impact |
|---|---|---|
| 4 | `NodeInstanceData` buffer + `DrawMeshInstancedIndirect` with 3 LOD tiers | 10–20× draw call reduction |
| 4–5 | Procedural edge rendering via `DrawProceduralIndirect` | Eliminates per-edge GameObjects |
| 5 | CPU-side frustum culling with Burst Jobs | 40–60% vertex shader savings |
| 5 | Label budget system (nearest-30 with priority queue) | Caps most expensive element |
| 6 | Server: paginated neighbor API with COUNT preflight | Progressive loading |
| 6 | Server: SubjectFrame pre-computation + RelationshipSummary | Eliminates client-side RDF parsing |
| 7 | Unity client → WebSocket integration + MessagePack | End-to-end pipeline |
| 7 | Profile on Quest 3 hardware: 1,000 / 2,000 / 3,000 nodes | Data-driven optimization |

**Milestone**: 2,000+ nodes at 72 FPS. No SPARQL on Quest 3. Progressive loading within 2 seconds.

**Phases 0 and 1 are partially parallelizable**: Server work (compaction, API) is independent of client rendering work.

### Phase 2: Ontology Profiles + Layouts (Weeks 8–11)

| Week | Task | Dependency |
|---|---|---|
| 8 | Ontology Profile YAML loader + cidoc-crm.yaml | Phase 0 interfaces |
| 8 | FacetedSubjectFrame extension | Phase 0 ISubjectFrame |
| 9 | Force-directed layout (Barnes-Hut) as GPU compute shader + CPU fallback | Phase 1 instance buffer |
| 9 | Server-side initial layout computation | Phase 1 server |
| 10 | Semantic cluster layout (Louvain on server + sphere packing) | Phase 1 server |
| 10 | Layout transition animation system | Phase 1 rendering |
| 11 | Hub node aggregation (RelationshipSummary → pie chart → progressive expansion) | Phase 1 server |
| 11 | LayoutRegistry + wrist menu layout picker | Layouts |

**Milestone**: 2 layout modes working. Hub nodes usable. Ontology-agnostic via profiles.

### Phase 3: Caching, Prefetching, Security (Weeks 12–15)

| Week | Task |
|---|---|
| 12 | TLS 1.3 + certificate pinning; OAuth 2.0 device auth flow |
| 12 | Client-side session cache with semantic-aware eviction |
| 13 | Predictive prefetching (hover, selection, pattern-based) |
| 13 | Adaptive quality system (thermal management + passthrough detection) |
| 14 | Per-user encrypted cache; session isolation for shared headsets |
| 14 | Data provenance metadata on SubjectFrames; freshness indicators |
| 15 | Persistent cache for offline mode; data pack generation |
| 15 | GC mitigation: object pooling, NativeContainers, incremental GC |

**Milestone**: Backtracking instant. Prefetching hides 60%+ latency. Secure for shared headsets. Offline mode functional.

### Phase 4: UX, Navigation, Testing Hardening (Weeks 16–20)

| Week | Task |
|---|---|
| 16 | Minimap (wrist-mounted, 10 FPS RenderTexture) |
| 16 | Breadcrumb trail and history panel |
| 17 | Completeness indicators (node ring, graph HUD, filter badge) |
| 17 | Relationship filter panel (wrist menu) |
| 18 | Onboarding tutorial; contextual tips system |
| 18 | Controller input fallback (parity with hand tracking) |
| 19 | Visual regression test suite (10+ reference graphs) |
| 19 | Contract tests (server + client); audit logging |
| 20 | Stress test: 5,000 nodes, 15,000 edges, MR mode, 30-min session |
| 20 | Profiling pass: memory leaks, thermal, frame time spikes |

**Milestone**: Comprehensive test suite. Onboarding complete. Controller support. Stress-tested.

### Phase 5: Additional Layouts + GraphRegion + Polish (Weeks 21–22+)

| Task | Notes |
|---|---|
| Hierarchical tree layout | If validated by scholar feedback |
| Temporal timeline layout | Requires temporal metadata availability assessment |
| GraphRegion abstraction (server-side community detection) | Enables global navigation |
| Region navigation UI | Drill-down from region → SubjectFrames |
| Web client (Cytoscape.js) | Parallel development possible from Phase 1 onward |
| Session export/import | For continuity across sessions |
| Comparison mode | Side-by-side subgraphs |

### Dependency Graph

```
Phase 0 (Foundation) ──→ Phase 1 (Rendering + Server) ──→ Phase 2 (Profiles + Layouts)
                                                                      ↓
Phase 3 (Cache + Security) ←─────────────────────────────────────────┘
         ↓
Phase 4 (UX + Testing) ──→ Phase 5 (Additional Features)
```

---

## 15. Risk Matrix

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| Quest 3 can't render 3,000 readable nodes | **High** | High | Redefine target: 500 detailed + aggregation. Semantic compaction reduces need. |
| Passthrough thermal throttling at 30 min | **High** | Medium | Short session design (15 min); adaptive quality; passthrough optional |
| Server unavailable at demo/archive | **High** | High | Offline-first with data packs; mDNS discovery |
| CIDOC CRM density overwhelms visualization | **High** | High | **Semantic compaction as core feature** (6–10× reduction) |
| Layout switching freezes >1s | Medium | Medium | 2 layouts (not 4); pre-compute and cache both; server-assisted |
| Scholars can't use VR effectively | Medium | High | Web client as primary; VR as power mode; controller fallback; onboarding |
| Compute shaders fail on Adreno 740 | Medium | Medium | CPU fallback for all GPU compute paths |
| Hand tracking unreliable in archive lighting | Medium | Medium | Controller input as primary fallback |
| `DrawMeshInstancedIndirect` Adreno driver bugs | Low | High | Test week 4; fallback: `DrawMeshInstanced` (3 batches) |
| WebSocket unreliable on institutional WiFi | Medium | Medium | Auto-reconnect with exponential backoff; request queue persists across disconnections; offline mode |
| Shared headset data leakage | High | Medium | Per-user encrypted cache; session isolation; auto-lock |
| SPARQL injection via API | Medium | High | Query parameterization; allowlisting; never concatenate user strings |
| TextMeshPro rich text injection | High | Medium | richText=false on all data text; server-side tag stripping |
| Cache data becomes stale | Medium | High | Freshness indicators; provenance tracking; background refresh |
| OpenAPI contract becomes stale | Medium | High | CI validates both sides against shared spec; failing tests block deploy |

---

## 16. Performance Validation Criteria

| Metric | Target | How to Measure |
|---|---|---|
| Frame rate, 3,000 nodes (VR) | ≥ 72 FPS avg, no drops below 60 | OVR Metrics Tool, 5-min session |
| Frame rate, 2,000 nodes (MR) | ≥ 72 FPS avg, no drops below 60 | OVR Metrics Tool, 5-min session |
| Time to first visible result after expansion | < 2 seconds | Stopwatch from pinch to first node |
| Layout switch latency (cached) | < 500ms visual | Frame timing input → first position change |
| Layout computation (cold, 3,000 nodes) | 1–3 seconds server-side | Server timing log |
| Memory after 30-min session | < 2 GB | Android memory profiler |
| GC frame spike | < 3ms | Unity profiler, incremental GC |
| Cache hit rate after 10 min | > 50% for SubjectFrame lookups | Server cache statistics |
| Thermal throttling onset | > 20 min (VR), > 15 min (MR) | OVR Metrics Tool thermal |

---

## 17. What to Cut If Time Is Short

If the 22-week plan must shrink to 12 weeks:

1. **Keep**: Semantic compaction layer (highest impact per effort)
2. **Keep**: Middle-server with caching and pagination
3. **Keep**: GPU instanced rendering (500-node detailed target)
4. **Keep**: Force-directed layout only
5. **Cut**: Semantic cluster layout (add later)
6. **Cut**: Minimap (nice-to-have)
7. **Cut**: Comparison mode
8. **Cut**: Predictive prefetching (simple LRU cache sufficient initially)
9. **Cut**: Web client (build after VR proves the API)
10. **Cut**: Offline data packs (serve from local server initially)
11. **Keep**: Basic security (TLS, authentication, sanitization)
12. **Defer**: Per-user encrypted cache, audit logging, anomaly detection

---

## 18. Key Architectural Decisions Summary

1. **Offline-first, server-enhanced** — System works fully offline with pre-loaded data packs. Server enhances with fresh data, caching, and preprocessing. [Trade-off: adds complexity vs. eliminates #1 deployment barrier]

2. **Semantic compaction as core feature** — 6–10× visible graph reduction before rendering touches it. Highest-impact single intervention. [Trade-off: server dependency for compaction vs. massive UX improvement]

3. **500 detailed + 2,000 aggregated rendering target** — Realistic for readable labels and distinguishable edges. Freed GPU budget invested in richer per-node display. [Trade-off: lower raw node count vs. actually usable visualization]

4. **Interface-driven extensibility** — ISubjectFrame, ILayoutStrategy, OntologyProfile, IEndpointAdapter. New layouts = 1 file. New ontologies = 1 YAML. [Trade-off: upfront interface extraction effort vs. long-term maintainability]

5. **Two initial layouts, not four** — Force-directed + semantic clusters cover primary use cases. Others deferred behind strategy interface. [Trade-off: less variety initially vs. higher quality per layout]

6. **Vulkan, not OpenGL ES** — Avoids known Adreno driver bugs. 10–12% power efficiency gain. [No significant trade-off]

7. **DrawMeshInstancedIndirect** — Reduces draw calls from O(n) to O(1). Enables 3,000+ nodes in <10 draw calls. [Trade-off: requires CPU-side culling vs. massive draw call reduction]

8. **MessagePack over WebSocket** — 40% smaller payloads, persistent connection for streaming deltas. [Trade-off: debugging harder than JSON vs. performance gain]

9. **OAuth 2.0 Device Authorization** — Purpose-built for input-constrained devices. Strong auth without typing in VR. [Trade-off: requires companion device vs. security]

10. **SPARQL credentials never reach client** — Middle server acts as credential proxy. Eliminates catastrophic credential exposure from compromised headset. [No significant trade-off]

---

## 19. Unique Insights Preserved from Individual Plans

- **[Source: critical-review] WebSocket connection drops on Quest 3**: Known issues during sleep/wake cycles and standby mode (when scholar lifts headset to take notes). Requires automatic reconnection with exponential backoff, request queue persisting across disconnections, and optimistic local updates reconciled on reconnect.

- **[Source: critical-review] SPARQL endpoint variability**: Different endpoints use different class hierarchies, limit query complexity, have inconsistent character encoding, and use different URIs for the same entity. The endpoint adapter layer (§2.4) normalizes responses — it's not just a SPARQL proxy.

- **[Source: critical-review] Unity 6.0 OpenXR specifics**: Quest 3 passthrough requires Meta XR SDK with its own compatibility matrix. Compute buffer uploads on mobile Vulkan have limited bandwidth. Single-pass stereo instancing constrains instanced node shader capabilities.

- **[Source: maintainability] Architecture Decision Records (ADRs)**: Every significant decision should be recorded in `docs/adr/` format: Context → Decision → Consequences → Alternatives Considered. Ensures future maintainers understand *why* decisions were made.

- **[Source: maintainability] Assembly scanning for layout auto-discovery**: If the project grows beyond 5–6 layouts, switch from manual registration to auto-discovering all `ILayoutStrategy` implementations at startup via reflection.

- **[Source: security] Multi-endpoint data mixing**: When visualization combines data from endpoints with different access control, nodes from restricted endpoints show a lock icon. Export excludes restricted data unless explicitly confirmed.

- **[Source: security] Comparison mode security**: Warns if combining restricted and public data. Shared nodes inherit the most restrictive access level.

- **[Source: security] GDPR and data residency**: If the middle server is deployed in the EU and queries endpoints in other jurisdictions, cross-border data transfer regulations may apply. Deployment guide should include data residency guidance.

---

## Sources

- [Meta Quest Developer Performance Guidelines](https://developers.meta.com/horizon/documentation/unity/unity-perf/)
- [Draw Call Cost Analysis for Meta Quest](https://developers.meta.com/horizon/documentation/unity/po-draw-call-analysis/)
- [XR2 Gen 2 GPU Performance (UploadVR)](https://www.uploadvr.com/snapdragon-xr2-gen-2/)
- [Native Mixed Reality Compositing on Meta Quest 3 (arxiv:2509.18929)](https://arxiv.org/html/2509.18929v1)
- [Visualization and Exploration of Linked Data Using VR (Oxford Academic, 2024)](https://academic.oup.com/database/article/doi/10.1093/database/baae008/7613396)
- [3D Graph Data Visualization in AR (Frontiers in VR, 2023)](https://www.frontiersin.org/journals/virtual-reality/articles/10.3389/frvir.2023.1155628/full)
- [Knowledge Graphs in Practice (arxiv:2304.01311)](https://arxiv.org/abs/2304.01311)
- [GraphWaGu: GPU Powered Large Scale Graph Layout](https://stevepetruzza.io/pubs/graphwagu-2022.pdf)
- [Unity GPU Instancing Documentation](https://docs.unity3d.com/Manual/GPUInstancing.html)
- [Unity Single Pass Stereo Rendering for Meta Quest](https://developers.meta.com/horizon/documentation/unity/unity-single-pass/)
- [CIDOC CRM Knowledge Graph Construction (MDPI, 2024)](https://www.mdpi.com/2076-3417/15/22/12063)
