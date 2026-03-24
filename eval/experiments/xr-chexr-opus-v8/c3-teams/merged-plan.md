# Merged Plan

## CheXR VR Knowledge Graph Visualization for Dense Cultural Heritage Ontologies

*Merged plan synthesizing critical-review, maintainability, performance, and security perspectives for scaling CheXR from hundreds to thousands of nodes on Quest 3.*

---

## 1. Executive Summary

CheXR must scale from visualizing hundreds of nodes to thousands on Meta Quest 3 hardware while remaining usable for heritage scholars with limited technical skills. This plan addresses the challenge through four complementary strategies:

1. **CIDOC CRM semantic compaction** reduces the data before it reaches the renderer — collapsing event intermediaries and aggregating high-frequency patterns to convert 3,000 raw CIDOC CRM entities into ~500-1,000 meaningful visible entities [Source: critical-review]
2. **GPU-instanced rendering** makes the rendering of thousands of nodes technically trivial — 3,000 nodes require only 3 draw calls and 3.6% of the triangle budget [Source: performance]
3. **Pluggable architecture with interface contracts** ensures the system can evolve as ontologies, hardware, and visualization methods change [Source: maintainability]
4. **Defense-in-depth security** protects culturally sensitive heritage data across the distributed pipeline [Source: security]

The core insight from the debate: **the real problem is data density, not rendering capacity**. Semantic compaction is the highest-impact intervention, while GPU instancing provides the technical ceiling. Together, they enable a system that renders up to 3,000 nodes while ensuring the 200-500 most important are semantically rich and readable.

**Target hardware**: Meta Quest 3 (Snapdragon XR2 Gen 2, Adreno 740, 12 GB RAM)
**Performance targets**: ≥72 FPS sustained, <2s first visible result, <500ms layout switch, <2 GB app memory
**Timeline**: 20 weeks (compressible to 12 for MVP)

---

## 2. Architecture Overview

### 2.1 Three-Tier Design with Offline Capability

```
[Data Packs (SQLite)]  ←→  [Quest 3 Client]  ←→  [Middle Server]  ←→  [SPARQL Endpoints]
      (offline)               (always works)       (when available)      (external, varied)
```

**Rationale**: Heritage scholars work in locations with unreliable connectivity — conference venues, library basements, restricted-access archives. The system must provide meaningful functionality offline while leveraging the server for fresh data, preprocessing, and caching when available. [Source: critical-review §2]

**Trust boundaries** [Source: security §1.1]:
- SPARQL endpoints: **untrusted** — may return malformed, oversized, or corrupted data
- Middle server: **semi-trusted** — controlled by deployment team, exposed to network attacks
- Quest 3 client: **user device** — physically accessible, potentially shared between scholars

### 2.2 Component Responsibilities

**Middle Server** (Python FastAPI + Redis) [Source: performance §2.4, maintainability §5.4]:
- SPARQL query execution, response parsing, and caching (eliminates query-induced frame drops)
- **CIDOC CRM semantic compaction** — the highest-value server-side feature [Source: critical-review §5]
- Relationship importance scoring and community detection (Louvain)
- Force-directed layout pre-computation (100 iterations in ~800ms for 3,000 nodes)
- Endpoint adapter layer normalizing varied SPARQL responses [Source: maintainability §6.2, critical-review §10.3]
- Content sanitization pipeline (TextMeshPro tag stripping, Unicode normalization, URI validation) [Source: security §3.1]
- Data pack generation for offline use

**Justification for FastAPI + Redis**: FastAPI provides async I/O (handles slow SPARQL endpoints without blocking), WebSocket + REST in single process, and auto-generated OpenAPI spec. Redis provides sub-millisecond LRU cache with TTL. Python has superior RDF/SPARQL library support (rdflib, SPARQLWrapper). The server is I/O-bound, not CPU-bound — Python's GIL is not a bottleneck. [Source: performance §2.4]

**Quest 3 Client** (Unity 6.0 + OpenXR, Vulkan):
- SubjectFrame model with FacetedSubjectFrame and RelationshipSummary extensions [Source: maintainability §2.3]
- GPU-instanced rendering via `DrawMeshInstancedIndirect` (target: 3,000 nodes in 5-7 draw calls) [Source: performance §3.1]
- Local data store (pre-loaded packs + server-synced cache)
- Layout algorithms via ILayoutStrategy pattern [Source: maintainability §3.1]
- Adaptive quality system with 4 tiers for thermal management [Source: performance §3.5]
- Client-side defense-in-depth: richText=false on all data text, position clamping, resource guards [Source: security §3.2]

**Justification for Vulkan**: Avoids known `DrawMeshInstanced` driver bugs on Adreno/Snapdragon with OpenGL ES. Provides 10-12% better power efficiency, directly extending thermal headroom. Quest 3 supports Vulkan natively. [Source: performance §1.3]

### 2.3 Wire Protocol

**Primary**: MessagePack over WebSocket — ~40% smaller than JSON, binary format, persistent connection for streaming deltas. [Source: performance §2.3]

**Fallback**: JSON for debugging, logging, and clients that don't support MessagePack. Selected via capability negotiation on WebSocket connect. [Source: maintainability §5.3]

**Delta message structure** (~32 bytes per node delta):
```
NodeDelta: { uri: varint_hash, position: float3, type: uint8, label: string_ref,
             edges_added: [varint_hash], edges_removed: [varint_hash] }
```

Bandwidth: typical expansion (20 new nodes) ~1.5 KB; layout recomputation (3,000 positions) ~40 KB — well within WiFi 6 capabilities. [Source: performance §2.3]

### 2.4 API Design and Versioning

URL-based versioning (`/api/v1/entity/{uri}`) with capability negotiation on WebSocket connect: [Source: maintainability §5.1]

```json
// Client sends on WebSocket connect:
{
  "clientVersion": "1.3.0",
  "supportedApiVersions": ["v1", "v2"],
  "supportedWireFormats": ["msgpack", "json"],
  "supportedFeatures": ["incremental-layout", "region-navigation", "compaction"]
}

// Server responds:
{
  "serverVersion": "2.1.0",
  "negotiatedApiVersion": "v2",
  "negotiatedWireFormat": "msgpack",
  "availableFeatures": ["incremental-layout", "region-navigation", "compaction", "offline-export"],
  "availableProfiles": ["cidoc-crm", "gene-ontology"],
  "compactionLevel": "full"
}
```

**Schema evolution rules** (non-breaking changes only within a version): new fields may be added to responses (clients must ignore unknown fields); fields may NOT be removed or renamed. [Source: maintainability §5.1]

**Contract testing**: OpenAPI 3.1 spec as source of truth. Server-side contract tests (Python pytest) and client-side contract tests (Unity Test Framework) both validate against the shared spec. Failing contract tests block deployment. [Source: maintainability §5.2]

---

## 3. CIDOC CRM Semantic Compaction

### 3.1 The Data Density Problem

CIDOC CRM uses event-based relationships: a person doesn't directly "author" a book — instead, a "Creation Event" links to the person (via `P14_carried_out_by`), the book (via `P94_has_created`), and a time-span (via `P4_has_time-span`). This creates ~3× entity inflation: [Source: critical-review §5.1]

- A single "authored by" relationship requires 3+ RDF triples and 2+ intermediate entities
- Expanding one node by one hop produces roughly 3× more entities than simpler ontologies
- Many intermediate entities (Events, Time-Spans, Appellations) are structurally necessary but informationally redundant for visualization

### 3.2 Compaction Layer (Server-Side)

**Pipeline position**: SPARQL Response → Parse → **Compact** → Rank → Cache → API

The compaction layer runs as a configurable step in the server's endpoint adapter pipeline, before caching. Cached data is already compacted. [Source: critical-review §5.4]

**Compaction rules**:

1. **Collapse event intermediaries**: Replace `Person → Creation Event → Book` with `Person → authored → Book`, preserving the event URI as provenance metadata. The CompactedSubjectFrame stores expansion references so users can "unfold" any compacted relationship [Source: critical-review §5.2]

2. **Deduplicate symmetric relationships**: CIDOC CRM often encodes the same relationship in both directions. Detect and merge using predicate-pair configuration in the ontology profile [Source: critical-review §5.2]

3. **Rank relationship importance**: Configurable importance weights per predicate in the ontology profile. `P14_carried_out_by` (authorship, weight 1.0) is vastly more interesting than `P2_has_type` (classification, weight 0.3). Only top-K relationships sent with full data [Source: critical-review §5.2]

4. **Aggregate high-frequency patterns**: If an author has 500 publications, create one "authored (500)" super-edge that expands on demand — don't send 500 edges [Source: critical-review §5.2]

### 3.3 Quantified Impact

| Stage | Entity Count | Reduction |
|-------|-------------|-----------|
| Raw CIDOC CRM | 3,000 entities | — |
| After event collapsing | ~1,000 meaningful entities | 3× |
| After importance filtering | 300-500 visible entities | 6-10× total |
| Rendering target | 300-500 detailed + up to 2,500 aggregated | Comfortable Quest 3 range |

**This means semantic compaction alone reduces the rendering challenge by 6-10×** — more than GPU instancing and LOD optimization combined. [Source: critical-review §5.3]

### 3.4 Compaction Configuration

Compaction rules are part of the ontology profile (YAML), not hardcoded:

```yaml
# In profiles/cidoc-crm.yaml
compaction:
  collapse_events: true
  event_classes:
    - "http://www.cidoc-crm.org/cidoc-crm/E7_Activity"
    - "http://www.cidoc-crm.org/cidoc-crm/E12_Production"
    - "http://www.cidoc-crm.org/cidoc-crm/E65_Creation"
  symmetric_pairs:
    - ["crm:P14_carried_out_by", "crm:P14i_performed"]
  aggregation_threshold: 50  # Super-edges for relations with >50 targets
```

**Reversibility**: Users can "expand" any compacted relationship to see the full event chain. The UI shows "this relationship was simplified from 3 triples" with a subtle indicator. [Source: critical-review §5.4]

---

## 4. Data Model: SubjectFrame with Extensions

### 4.1 Core: SubjectFrame (Preserved)

SubjectFrame represents one RDF subject with its (predicate, object) pairs — the natural abstraction for entity-centric exploration. It maps directly to how scholars think: "click Author X, see their relationships." [Source: maintainability §2.1]

**Key insight**: SubjectFrame is correct for local entity exploration. The problem is not SubjectFrame itself but that it lacks complementary abstractions for global structure and filtered views. [Source: maintainability §2.2]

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

Facet classification is driven by the ontology profile YAML — not hardcoded. Adding a new ontology means writing a profile file, not C# code. [Source: maintainability §2.3.2]

### 4.3 Extension 2: RelationshipSummary

A lightweight pre-computed digest per entity (computed server-side, ~500 bytes): relationship type counts, top-K important neighbors, hash for cache invalidation. Enables hub node rendering without loading all edges. [Source: performance §10.2]

```csharp
public class RelationshipSummary
{
    public int TotalRelationships { get; }
    public Dictionary<RelationshipFacet, int> FacetCounts { get; }
    public List<TopNeighbor> TopKNeighbors { get; }  // K=20 by default
    public string ContentHash { get; }  // For cache invalidation
}
```

### 4.4 Extension 3: CompactedSubjectFrame

Extends SubjectFrame with compaction metadata:

```csharp
public interface ICompactedSubjectFrame : IFacetedSubjectFrame
{
    IReadOnlyList<CompactedRelationship> CompactedRelationships { get; }
}

public class CompactedRelationship
{
    public string DisplayPredicate { get; }     // e.g., "authored"
    public string TargetUri { get; }
    public string OriginalEventUri { get; }     // For expansion
    public int OriginalTripleCount { get; }     // "Simplified from 3 triples"
    public bool IsAggregated { get; }           // Super-edge
    public int AggregatedCount { get; }         // e.g., "500 publications"
}
```

### 4.5 Extension 4: GraphRegion (Global Navigation)

```csharp
public interface IGraphRegion
{
    string RegionId { get; }
    string Label { get; }                        // Human-readable cluster name
    int MemberCount { get; }
    IReadOnlyList<string> MemberUris { get; }
    Vector3 Centroid { get; set; }
    float Radius { get; }
    IReadOnlyDictionary<string, int> TypeDistribution { get; }  // {"Person": 45, "Book": 120}
    IReadOnlyList<RegionEdge> InterRegionEdges { get; }
}
```

Computed server-side via Louvain community detection. Provides overview-then-detail navigation: users see regions first, drill into SubjectFrames within a region. [Source: maintainability §2.3.1]

### 4.6 Migration Strategy

**Phase 1** (non-breaking): Extract `ISubjectFrame` interface from concrete class. All consumers reference the interface. [Source: maintainability §2.4]

**Phase 2** (additive): Create `FacetedSubjectFrame` implementing `IFacetedSubjectFrame`. Old code sees `ISubjectFrame` (unchanged); new code casts to `IFacetedSubjectFrame`. [Source: maintainability §2.4]

**Phase 3** (new layer): GraphRegion references SubjectFrames by URI, not by containment. No changes to SubjectFrame required. [Source: maintainability §2.4]

---

## 5. Rendering Pipeline

### 5.1 GPU Instancing Architecture

Replace all individual GameObjects with a single instanced rendering system using `Graphics.DrawMeshInstancedIndirect`: [Source: performance §3.1]

```csharp
// Core instance buffer — 48 bytes per node, GPU-aligned
struct NodeInstanceData {
    public Vector3 position;     // 12 bytes
    public float scale;          // 4 bytes — 1.0 normal, 1.5 hub, 0.5 aggregate
    public Color color;          // 16 bytes — encodes entity type via ontology profile
    public float importance;     // 4 bytes — 0.0–1.0, drives LOD and label priority
    public uint flags;           // 4 bytes — bitfield: selected(1), hovered(2), expanded(4),
                                 //           hub(8), compacted(16), restricted(32), stale(64)
    public float lodDistance;    // 4 bytes — cached distance to camera
    public float padding;        // 4 bytes — alignment
}
```

**Memory**: 5,000 nodes × 48 bytes = 240 KB — negligible. [Source: performance §3.1]

**Note on flags field**: Bits 16-64 encode security and data quality indicators (compacted relationship, restricted-endpoint origin, stale cache) within the existing instance buffer — zero additional draw calls for security visualization. [Source: security §4.3, debate Round 3]

### 5.2 LOD Tiers

| LOD Tier | Distance | Mesh | Tris/Node | Usage |
|----------|----------|------|-----------|-------|
| LOD0 (Near) | < 3m | Icosphere subdivided 2× | 80 | Focused exploration |
| LOD1 (Mid) | 3-12m | Icosphere subdivided 1× | 20 | Peripheral awareness |
| LOD2 (Far) | 12-30m | Camera-facing billboard | 2 | Context/orientation |
| Culled | > 30m | Not rendered | 0 | Beyond useful range |

[Source: performance §3.1]

### 5.3 Draw Call Budget

| Element | Draw Calls | Triangles | Notes |
|---------|-----------|-----------|-------|
| LOD0 nodes (200) | 1 | 16,000 | `DrawMeshInstancedIndirect` |
| LOD1 nodes (800) | 1 | 16,000 | `DrawMeshInstancedIndirect` |
| LOD2 nodes (2,000) | 1 | 4,000 | `DrawMeshInstancedIndirect` |
| All edges (8,000) | 1 | 16,000 | `DrawProceduralIndirect` |
| Labels (50) | 1-3 | 10,000 | TextMeshPro batched |
| **Total graph** | **5-7** | **~62,000** | **6.2% of 1M budget** |

Remaining draw call budget (~93-143) available for UI, environment, passthrough compositing. [Source: performance §1.2, §3.1]

### 5.4 Edge Rendering

**Approach**: Procedural line rendering with `DrawProceduralIndirect` [Source: performance §3.2]

```
Per-edge data: { start_pos: float3, end_pos: float3, color: half4, width: half } = 30 bytes
```

- Vertex shader generates screen-space-width quads (2 triangles per edge)
- Single draw call for all edges
- **No geometry shader** — not efficient on Adreno 740. Use vertex shader with `SV_VertexID` indexing into StructuredBuffer [Source: performance §3.2]

**Overdraw mitigation**:
- Edges rendered with alpha = 0.3 (semi-transparent)
- Distance culling: edges beyond 15m (VR) / 10m (MR) not rendered
- Hub nodes with >50 visible edges use **edge bundling**: parallel edges to same target region merged into wider line with count label [Source: performance §3.2]
- Back-edges (circular references) rendered as dashed amber lines with direction arrows [Source: performance §11.3]

### 5.5 Label System

**Budget**: Maximum **50 labels visible** at any time (increased from 30 based on debate — usability requires more readable nodes). [Source: debate Round 3]

**Priority assignment** (per frame):
1. Currently selected/hovered node (always labeled)
2. Nodes within 2m, sorted by importance score
3. Hub nodes (degree > 50), even if farther away
4. On-demand proximity labels: when user's hand ray points near unlabeled nodes, temporarily show labels in a ~1m cone around the ray target [Source: debate Round 3]

**Implementation**: Ring buffer of 50 pre-allocated TextMeshPro components. Each frame, label assignment updates which nodes get labels. Labels fade in/out over 0.2s. [Source: performance §3.3]

**TextMeshPro security**: Set `richText = false` on ALL TMP_Text components displaying entity data. This prevents TextMeshPro rich text injection from malicious entity labels. [Source: security §3.1]

### 5.6 Decoupled Rendering: RenderableGraph

The rendering pipeline consumes a `RenderableGraph` abstraction — it never touches SubjectFrame, RDF, or SPARQL directly: [Source: maintainability §8.2]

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
```

**Data flow**:
```
SPARQL Endpoint → Middle Server (compact + cache) → SubjectFrame (Onto layer)
    → ILayoutStrategy.ComputeLayout() → RenderableGraph → GPU Instance Buffers → Screen
```

Each arrow is an interface boundary. Each can be tested, versioned, and replaced independently. This enables a future 2D web client consuming the same API with a different renderer. [Source: maintainability §8.3]

### 5.7 Passthrough Mode Compensation

Passthrough (MR) mode reduces available GPU headroom by 20-40%: [Source: performance §3.4]

| Parameter | VR Mode | Passthrough MR Mode |
|-----------|---------|-------------------|
| Max nodes rendered | 3,000 | 2,000 |
| Max near-LOD nodes | 200 | 120 |
| Max visible edges | 8,000 | 5,000 |
| Max visible labels | 50 | 35 |
| Edge render distance | 15m | 10m |

Detection: `OVRManager.isInsightPassthroughEnabled` at startup and on mode change. Parameters switch immediately — no frame drops during transition. [Source: performance §3.4]

### 5.8 Adaptive Quality System

Track `1.0 / Time.deltaTime` averaged over 30 frames. Progressive quality tiers: [Source: performance §3.5]

| Tier | Trigger | Action | Expected Recovery |
|------|---------|--------|-------------------|
| Normal | FPS ≥ 68 | Full quality | N/A |
| Reduced | FPS 60-67 for 3+ sec | LOD distances shrink 30%; max nodes -20%; disable edge animations | +5-8 FPS |
| Minimal | FPS 50-59 for 3+ sec | Far LOD only beyond 5m; max labels = 25; edge distance = 5m | +10-15 FPS |
| Critical | FPS < 50 for 3+ sec | Show only 500 nearest nodes; edges hidden except selected node's; user alert | +20+ FPS |

**Recovery**: FPS > 70 for 10 consecutive seconds → restore one tier. Hysteresis prevents oscillation. [Source: performance §3.5]

**Thermal note**: Quest 3 vapor chamber sustains ~30 min VR, ~15-25 min MR before throttling. Design for 30-min sessions with 15-min comfort checkpoints. [Source: debate Round 3]

### 5.9 Frustum Culling

`DrawMeshInstancedIndirect` does NOT cull individual instances. CPU-side frustum culling required: [Source: performance §9.1]

```
Per frame:
1. Extract frustum planes from camera matrix (6 planes)
2. Test each node's bounding sphere against frustum (~10 instructions per node)
3. Write visible nodes to compacted "visible buffer"
4. Submit visible buffer to DrawMeshInstancedIndirect
```

Implementation via Unity Burst compiler + Jobs system for SIMD-accelerated testing. 3,000 nodes in <0.1ms. Typically 40-60% of nodes outside frustum → 40-60% vertex shader savings. [Source: performance §9.1]

**Occlusion culling**: Explicitly disabled. 3D graph nodes rarely occlude each other meaningfully; the CPU cost (~0.5ms for 3,000 queries) exceeds savings. [Source: performance §9.4]

---

## 6. Layout System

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
```

[Source: maintainability §3.1]

**Adding a new layout**: Create one C# file implementing `ILayoutStrategy`, register in `LayoutRegistry`. Zero changes to rendering, interaction, or data pipeline. Target: 1-2 files changed. [Source: maintainability §3.5]

**Performance note**: ILayoutStrategy is called at the architecture boundary (once per layout change or once per incremental update batch), NOT per frame. The inner computation loop uses raw structs and NativeArrays — no virtual dispatch overhead in the hot path. [Source: debate Round 4]

### 6.2 Initial Layout Implementations

Ship with 2 layouts initially, architect for 5: [Source: debate Round 2]

| Layout | Priority | Incremental? | Required Facets | Server-Assisted? |
|--------|----------|-------------|-----------------|-----------------|
| Force-Directed 3D | **Phase 3** (ship) | Yes | None | Yes (pre-iterations) |
| Semantic Clusters | **Phase 3** (ship) | Yes | None | Yes (Louvain) |
| Hierarchical Tree | Phase 4 (add later) | No | None | No |
| Temporal Timeline | Phase 4 (add later) | No | Temporal | No |
| Geographic | Phase 4 (add later) | No | Spatial | No |

**Rationale for shipping 2**: Force-directed is the default for general exploration; semantic clusters map directly to CIDOC CRM classes and give scholars the most natural entry point. Building 4+ good, tested layouts with proper data handling is a 4-month effort — ship 2 excellent ones first. [Source: critical-review §3.3]

**LayoutRegistry**: Queries `GetCompatibleLayouts()` — if the current graph has no temporal data, `TimelineLayout` won't appear in the picker. Prevents confusing scholars with inapplicable options. [Source: maintainability §3.3]

### 6.3 Force-Directed Layout Details

**Algorithm**: Barnes-Hut approximation with octree spatial partitioning — O(n log n) per iteration. [Source: performance §7.1]

| Platform | 1,000 nodes | 3,000 nodes | 5,000 nodes |
|----------|------------|------------|------------|
| Server CPU | 2ms/iter | 8ms/iter | 15ms/iter |
| Quest 3 GPU compute | 5ms/iter | 18ms/iter | 35ms/iter |
| Quest 3 CPU (Burst) | 8ms/iter | 30ms/iter | 80ms/iter |

**Strategy**:
- **Initial layout**: Server computes 100 iterations (~800ms for 3,000 nodes), sends positions
- **Continuous refinement**: Quest 3 GPU compute shader runs 2-3 iterations/frame, budgeted to 3ms max
- **Fallback** (no server OR compute shader failure): Quest 3 CPU with Burst+Jobs — 100 × 30ms = 3s for 3,000 nodes, acceptable with loading indicator [Source: debate Round 4]

**Compute shader specs for Adreno 740**: Thread group size 64 (optimal for Adreno wavefront), SoA buffer layout, `groupshared` for octree nodes. Test in Week 1 — automatic runtime detection switches to CPU Burst fallback if compute dispatch fails. [Source: performance §7.1, debate Round 4]

**Spatial hashing for real-time overlap prevention**: A 3D spatial hash with cell size 0.5m provides O(1) overlap queries for near-LOD nodes. Each frame, all near-LOD nodes are inserted into the hash. For cells containing more than one node, a repulsion force is applied to prevent visual overlap. Cost: ~0.3ms for 200 near nodes — well within the per-frame layout budget. This complements the force-directed layout by handling real-time overlap that the iterative solver may not resolve between frames. [Source: performance §9.3]

### 6.4 Layout Transition

Switching layouts must not disorient the user: [Source: maintainability §3.4, debate Round 3]

1. Capture current positions (already in instance buffer — zero cost)
2. Compute target positions (server-assisted if >200 nodes)
3. Anchor the currently selected node in place — everything else moves relative to it
4. Animated transition over 1.0-1.5 seconds with **staggered wave pattern**: nodes nearest to the anchor move first, wave propagates outward. This prevents the "everything moves at once" disorientation [Source: debate Round 3]
5. Camera auto-frames new bounding volume
6. Previous layout positions stored for instant "undo" (one level)

**Performance during transition**: Zero additional draw calls — just updating position floats in the instance buffer (~0.5ms for 3,000 nodes). [Source: performance §7.3]

---

## 7. Progressive Loading Pipeline

### 7.1 Four-Stage Loading

All data loading goes through a pipeline that keeps VR responsive: [Source: performance §4.2]

**Stage 1: Instant feedback (0-100ms)**
- User pinches to expand a node → pulsing ring animation on the expanded node (local, no network)
- Completeness indicator shows "Loading connections..."

**Stage 2: Count preflight (100ms-2s)**
- Server runs `SELECT (COUNT(*) as ?c) WHERE { <entity> ?p ?o }` — returns in 200ms-2s
- Client updates indicator: "Loading: 0 of 487 connections"
- COUNT query is 10-50× faster than full data query [Source: performance §4.2]

**Stage 3: Paginated streaming (2s-30s)**
- Server streams neighbor data in pages of 20 entities (~1.5 KB per page)
- Client processes each page in <50ms (parse + create SubjectFrames + add to instance buffer)
- Nodes animate in from parent over 300ms (staggered, 50ms apart)
- Layout system runs incremental force-directed updates for new nodes
- User can interact with already-loaded nodes while more arrive [Source: performance §4.2]

**Stage 4: Background completion (30s-90s+)**
- After first 100 entities (~5-10 seconds), expansion feels "complete enough"
- Remaining entities load at lower priority; user can cancel via "Stop loading" button [Source: performance §4.2]

**Critical invariant**: At no point does any loading operation block the Unity main thread. All network I/O is async. SubjectFrame construction batched to ≤10 per frame, ≤3ms per frame. [Source: performance §4.2]

### 7.2 Predictive Prefetching

1. **Hover prefetch**: Hand ray hovers >500ms → prefetch SubjectFrame summary
2. **Selection prefetch**: Node selected → prefetch full first page of neighbors
3. **Pattern-based**: Track last 5 expanded entity types; if 3+ same type, prefetch other visible nodes of that type
4. **Backtrack prediction**: Keep last 10 expanded subgraphs in RAM for instant re-expansion

**Prefetch memory budget**: 64 MB — caches ~2,500 entities for 2-3 steps of lookahead. [Source: performance §4.4]

### 7.3 Background Query Queue

| Priority | Queue | Max Concurrent | Example |
|----------|-------|---------------|---------|
| P0 (user-initiated) | Immediate | 2 | User expands a node |
| P1 (prefetch) | Background | 2 | Neighbors of selected nodes |
| P2 (speculative) | Idle | 1 | Type-based prediction |

When P0 arrives, P2 is cancelled, P1 paused until P0 completes. [Source: performance §4.3]

---

## 8. Hub Node Handling

### 8.1 Multi-Level Solution

An author with 500 publications creates 500 edges — this is both a rendering and a cognitive problem. [Source: performance §6.1]

**Level 1 — Server-side semantic compaction + aggregation** [Source: critical-review §5, performance §6.2]:
- CIDOC CRM event intermediaries collapsed (3× reduction before anything else)
- RelationshipSummary sent first (~500 bytes): `{ type: "authored", count: 487 }, { type: "cited_by", count: 23 }`
- Only top-K edges per type sent with full data (K=20 default)
- Super-edges for >50 same-type relations: "authored (487)"

**Level 2 — Visual aggregation** [Source: performance §6.2]:
- Hub node rendered at 1.5× radius with colored pie chart ring showing facet distribution (driven by FacetedSubjectFrame)
- Top-20 most important edges rendered as individual lines
- Remaining edges as single "bundle" line per facet, width ∝ count
- Label: "487 connections (20 shown)"

**Level 3 — Progressive disclosure** [Source: performance §6.2]:
- Tap a pie chart segment to expand that facet
- Expanding "authored" shows 487 publication nodes as LOD2 billboards (974 tris — trivial)
- Pinch-to-zoom into cluster for details

**Level 4 — Filtering** [Source: performance §6.2]:
- Wrist menu filter panel: toggle relationship facets globally
- Per-hub radial menu: select which facets to show
- Temporal filter: "Show only 1990-2000" reduces 487 to ~40

### 8.2 Performance Impact

| Scenario | Nodes | Edges | Additional Tris |
|----------|-------|-------|-----------------|
| Hub collapsed (default) | 1 | 5 bundles | +164 |
| Hub top-20 shown | 21 | 20 | +1,680 |
| Hub fully expanded | 488 | 487 | +10,694 (LOD2) |

All scenarios within rendering budget — instancing keeps draw calls constant. [Source: performance §6.3]

---

## 9. Caching Strategy

### 9.1 Server-Side Cache (Redis)

| Cache Tier | Key Pattern | TTL | Max Size | Expected Hit Rate |
|-----------|------------|-----|----------|------------------|
| SPARQL result | `sparql:{endpoint}:{query_hash}:{min_role}` | 1 hour | 2 GB | 40-60% |
| SubjectFrame | `sf:{uri_hash}:{compaction_version}` | 4 hours | 1 GB | 60-80% |
| Neighbor count | `count:{uri_hash}` | 24 hours | 50 MB | 90%+ |
| Layout positions | `layout:{subgraph_hash}` | 30 min | 512 MB | 20-30% |

**Role-based isolation**: Cache entries for restricted endpoints tagged with minimum required role. Viewer-role lookups only return entries from public endpoints. Cache entries for public endpoints are shared across all roles — no hit rate degradation for public data (~90% of typical usage). [Source: security §5.1, debate Round 5]

**Restricted endpoint encryption**: Cache entries from restricted endpoints encrypted with AES-256-GCM at rest. Public endpoint caches stored in plaintext (data is publicly available anyway). [Source: security §5.1]

**Eviction**: LRU within each tier. Redis `maxmemory-policy allkeys-lru`. [Source: performance §5.1]

### 9.2 Client-Side Cache (Quest 3)

| Cache Tier | Storage | Size | Eviction | Purpose |
|-----------|---------|------|----------|---------|
| Session graph | RAM | 256 MB max | Session-scoped | Instant backtrack |
| Prefetch buffer | RAM | 64 MB max | LRU | Predicted next-click |
| Persistent cache | Flash | 200 MB max | LRU + 7-day TTL | Offline recent subgraphs |
| Data packs | Flash | 500 MB max | Manual | Pre-loaded offline datasets |
| Instance buffers | GPU | ~1 MB | Frame-scoped | Render data |

**Total client RAM**: ~375 MB — well within 4-5 GB app budget with ~3.6-4.6 GB headroom. [Source: performance §8.1]

**Per-user encryption**: Each authenticated user gets an isolated cache directory. Cache files encrypted with key derived from user's access token via HKDF. Stored in Android Keystore. Batch decryption: 128 SubjectFrames per AES operation ≈ 0.5ms (negligible). [Source: security §5.2, debate Round 5]

**Semantic-aware eviction**: When RAM approaches 256 MB, evict subgraphs topologically farthest from current focus (graph distance, not spatial). Preserves exploration locality better than pure LRU. [Source: performance §5.2]

### 9.3 Offline Data Packs

Pre-loaded datasets for offline use — supplements (does not replace) persistent cache: [Source: critical-review §2.3, debate Round 5]

- **Format**: SQLite database containing pre-compacted SubjectFrames
- **Size target**: Up to 500 MB per pack, covering 10,000-50,000 entities
- **Distribution**: Generated by middle server, loaded onto Quest 3 via USB or local download
- **Security**: Signed with HMAC by the generating server. Client validates signature before loading. Expired signatures (>30 days) require re-generation. [Source: debate Round 5]
- **Use case**: Scholar prepares dataset for archive visit where WiFi is unavailable

### 9.4 Offline Mode

When network is unavailable: [Source: performance §5.3]
1. Detect: WebSocket connection fails or ping timeout > 5s
2. Notify: Subtle HUD indicator "Offline — exploring cached data"
3. Capability: Browse all entities in persistent cache + data packs
4. Limitation: Cannot expand into uncached territory — unexpanded nodes show "cloud" icon
5. Recovery: When connection restores, background-sync cache invalidations

**WebSocket connection resilience** [Source: critical-review §10.1]:

Quest 3's WiFi implementation has known issues with WebSocket connection drops during sleep/wake cycles and when the headset enters standby mode (which happens when the user lifts it off their face — common during research when scholars want to take notes). The server communication layer implements:

- **Automatic reconnection with exponential backoff**: 1s, 2s, 4s, 8s, capped at max 30s between attempts. Reconnection is transparent to the user — no manual action required
- **Request queue persistence across disconnections**: In-flight and pending requests are queued locally and replayed on reconnect. Queue survives multiple disconnect/reconnect cycles
- **Optimistic local updates with server reconciliation**: User interactions (expand, collapse, filter) apply immediately to local state. On reconnect, the client reconciles with authoritative server state — conflicts resolved by server timestamp
- **Quest 3 specific note**: Standby mode (headset lifted off face) and sleep/wake cycles are the primary disconnect triggers in scholarly use. The system treats these as expected interruptions, not errors

---

## 10. Ontology-Agnostic Design

### 10.1 Ontology Profile System

Declarative YAML configuration drives all ontology-specific behavior: [Source: maintainability §4.2]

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
  spatial:
    - "http://www.cidoc-crm.org/cidoc-crm/P53_has_former_or_current_location"
  authorship:
    - "http://www.cidoc-crm.org/cidoc-crm/P14_carried_out_by"
    - "http://www.cidoc-crm.org/cidoc-crm/P94_has_created"

relationship_weights:
  "http://www.cidoc-crm.org/cidoc-crm/P14_carried_out_by": 1.0
  "http://www.cidoc-crm.org/cidoc-crm/P94_has_created": 0.9
  default: 0.5

compaction:
  collapse_events: true
  event_classes:
    - "http://www.cidoc-crm.org/cidoc-crm/E7_Activity"
    - "http://www.cidoc-crm.org/cidoc-crm/E12_Production"
  aggregation_threshold: 50

queries:
  entity_neighbors: |
    SELECT ?p ?o WHERE { <{{uri}}> ?p ?o } LIMIT {{limit}} OFFSET {{offset}}
  entity_count: |
    SELECT (COUNT(*) as ?c) WHERE { <{{uri}}> ?p ?o }
  search: |
    SELECT DISTINCT ?s ?label WHERE {
      ?s rdfs:label ?label .
      FILTER(CONTAINS(LCASE(?label), LCASE("{{term}}")))
    } LIMIT {{limit}}
```

**Adding a new ontology**: Create one YAML file (30-60 minutes for domain expert). No C# changes, no recompilation. [Source: maintainability §4.3]

### 10.2 Endpoint Configuration

Each SPARQL endpoint described declaratively: [Source: maintainability §6.1]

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
    type: none  # Options: none, basic, bearer, api_key, oauth2

  cache:
    ttl_s: 3600
    volatile: false

  availability:
    health_check_interval_s: 300
    health_check_query: "ASK { ?s ?p ?o } LIMIT 1"
```

**Adding a new endpoint**: Create a YAML file. No code changes. Server discovers on startup or via `POST /api/v1/admin/reload-endpoints`. [Source: maintainability §6.1]

### 10.3 Endpoint Adapter Pattern

For endpoints deviating from standard SPARQL 1.1: [Source: maintainability §6.2]

```csharp
public interface IEndpointAdapter
{
    string TransformQuery(string standardQuery, EndpointConfig config);
    SparqlResultSet TransformResponse(string rawResponse, EndpointConfig config);
    bool CanHandle(EndpointConfig config);
}
```

Chain-of-responsibility pattern: VirtuosoAdapter, GraphDBAdapter, WikidataAdapter. Default adapter handles standard SPARQL 1.1. Semantic compaction runs as a configurable step within the adapter pipeline. [Source: maintainability §6.2, critical-review §10.3]

---

## 11. Security

### 11.1 Authentication

**OAuth 2.0 Device Authorization Grant (RFC 8628)** for Quest 3: [Source: security §2.1]

1. Scholar launches CheXR → app requests device code
2. Server returns device code + verification URL
3. Scholar opens URL on phone/laptop (shown as QR code in VR), logs in with institutional credentials
4. App polls until auth completes → JWT (1-hour expiry) + refresh token (30-day expiry)
5. All API requests include JWT in `Authorization` header

**Justification**: Quest 3 has no keyboard for password entry. Device flow enables strong authentication without typing in VR. [Source: security §11]

**Token storage**: Android Keystore (never `PlayerPrefs` or plain files). Silent refresh when <5 min remaining. On refresh failure, degrade to offline mode — don't prompt re-authentication in VR. [Source: security §2.1]

**Offline data packs**: Pre-authenticated at generation time. Signed with HMAC. Usable without network. [Source: debate Round 5]

### 11.2 SPARQL Endpoint Credential Proxy

**Critical rule**: SPARQL endpoint credentials NEVER reach the Quest 3 client. The middle server acts as credential proxy. [Source: security §2.2]

Endpoint credentials stored in server-side secrets manager (encrypted environment variables or HashiCorp Vault). Per-endpoint auth type: none, API key, HTTP Basic, OAuth 2.0, mTLS. [Source: security §2.2]

### 11.3 Role-Based Access Control

| Role | Permissions |
|------|------------|
| `viewer` | Browse public endpoints, read cached data, explore pre-loaded subgraphs |
| `researcher` | + query restricted endpoints (per ACL), export subgraphs |
| `admin` | + manage endpoint registry, usage analytics, cache purge |

Roles encoded in JWT claims. Server enforces RBAC on every request. Client uses roles only for UI adaptation. [Source: security §2.3]

### 11.4 Input Validation

**Server-side** (primary defense) [Source: security §3.1]:
- Response size limits: 10 MB per query, 50,000 max triples, 2,048 char max URI
- Strip TextMeshPro rich text tags, Unicode control characters
- Normalize Unicode to NFC (prevents homoglyph attacks)
- Validate URI schemes (only http:, https:, urn:)
- SPARQL injection prevention: parameterized query templates, never string concatenation

**Client-side** (defense in depth) [Source: security §3.2]:
- `richText = false` on all data-sourced TMP_Text
- Hash-based cache file naming (never entity labels in file paths)
- Position clamping: ±1,000 units from origin
- Max 5,000 SubjectFrames in RAM; oldest evicted beyond limit

### 11.5 Data Provenance

Every SubjectFrame carries provenance metadata: [Source: security §4.1]

```json
{
  "provenance": {
    "endpoint_id": "bnf-data",
    "query_timestamp": "2026-03-24T18:45:00Z",
    "cache_status": "hit",
    "cache_age_seconds": 3420,
    "transformation_log": ["relationship_type_inference", "event_compaction"],
    "response_hash": "sha256:a1b2c3d4..."
  }
}
```

**Visual freshness indicator**: Node border color encodes data age — green (<1h), yellow (1-24h), orange (>24h), red (>7 days). Encoded in instance buffer flags — zero additional draw calls. [Source: security §4.3]

**User-facing display**: Selecting an entity shows source, last update time, relationships shown vs total, with [View raw data] and [Refresh from source] options. [Source: security §4.1]

#### 11.5.1 Multi-Endpoint Data Mixing

When a single visualization combines data from multiple SPARQL endpoints with different access control policies: [Source: security §6.2]

- **Visual provenance markers**: Each node's color or icon indicates its source endpoint. The legend (accessible via wrist menu) shows which endpoints are active
- **Filter by source**: Scholars can filter the visualization to show only nodes from specific endpoints. This enables "show me only data from the trusted archive" exploration
- **Access level indicator**: Nodes from restricted endpoints have a subtle lock icon, reminding the scholar that this data is access-controlled and should not be shared freely
- **Export restrictions**: When exporting a subgraph (for offline review or sharing), the system excludes nodes from restricted endpoints unless the user explicitly confirms they have permission to share

### 11.6 Transport Security

TLS 1.3 for all client-server communication. Certificate pinning via custom `CertificateHandler` in Unity. [Source: security §5.3]

For local network (zero-config server discovery via mDNS): Trust-On-First-Use (TOFU) with server's self-signed certificate fingerprint displayed for user verification. Institutional deployments use pre-configured CA-signed certificates with standard pinning. [Source: debate Round 6]

### 11.7 Shared Headset Protection

- Per-user encrypted cache (Android Keystore) [Source: security §5.2]
- Auto-lock after 5 min inactivity (configurable) [Source: security §6.1]
- On user switch: previous user's RAM cache zeroed and deallocated [Source: security §5.2]
- Remote wipe via middle server API [Source: security §6.1]

### 11.8 Rate Limiting and Resource Guards

**Client-side guards** [Source: security §7.1]:

| Attack Vector | Protection |
|---|---|
| Response with 100,000 triples | Max 5,000 SubjectFrames in RAM — beyond this, oldest frames evicted |
| Rapid-fire WebSocket messages | Max 60 WebSocket messages/sec processing cap. Excess queued (max queue: 1,000) then dropped with warning |
| Infinite pagination (server always says "more pages") | Cap at 50 pages (1,000 neighbors). Display: "Showing first 1,000 connections" |
| Node positions at extreme coordinates | Position clamping: ±1,000 units from origin |

**Server-side rate limiting** [Source: security §7.2]:
- **Per-user rate limit**: 60 API requests per minute per authenticated user (burst of 10 allowed)
- **Per-endpoint concurrent query limit**: Configurable per endpoint (default: 3 concurrent queries). Prevents one user's exploration from monopolizing a slow endpoint
- **Global query budget**: Maximum 20 concurrent SPARQL queries across all endpoints. Additional queries queued with priority ordering (user-initiated > prefetch > background refresh)
- **Response size streaming abort**: Middle server streams SPARQL responses and aborts if response exceeds 10 MB (configurable per endpoint)

**Query complexity limits** [Source: security §7.3]:
- **Maximum depth**: Multi-hop queries limited to 3 hops. Property paths with `*` or `+` modifiers without depth bounds are rewritten to bounded variants or rejected
- **No unbounded property paths**: Queries with `*` or `+` path modifiers without a depth bound are rejected
- **LIMIT enforcement**: All forwarded queries include a `LIMIT` clause (max 1,000 results). If the original query omits LIMIT, the server appends one
- **Per-query timeout**: Configurable per endpoint (default 60 seconds). If the endpoint doesn't respond within the timeout, the query is cancelled and the client receives a timeout error with any partial results

### 11.9 Audit Logging and Anomaly Detection

**Audit log format** — the middle server maintains a structured audit log of all security-relevant events: [Source: security §8.1]

```
[2026-03-24T18:47:12Z] AUTH user=scholar1@uni.edu action=login device=quest3-abc123 result=success
[2026-03-24T18:47:15Z] QUERY user=scholar1@uni.edu endpoint=bnf-data uri=http://data.bnf.fr/ark:/12148/cb119194140 result=200 triples=47 cached=false latency_ms=2340
[2026-03-24T18:48:30Z] ACCESS_DENIED user=scholar1@uni.edu endpoint=restricted-archive reason=insufficient_role required=archive_researcher actual=researcher
[2026-03-24T18:50:00Z] VALIDATION_FAIL endpoint=bnf-data reason=malformed_uri uri="http://data.bnf.fr/<script>alert(1)</script>" action=skipped
[2026-03-24T19:00:00Z] CACHE_PURGE user=scholar2@uni.edu reason=token_expired files_deleted=23
```

**Anomaly detection rules** [Source: security §8.2]:
- A single user querying >100 distinct entities in 5 minutes → flag as possible automated scraping via hijacked session
- An endpoint returning >10× its typical response size → flag as possible data injection
- Repeated authentication failures from a single device → flag as brute force attempt
- Cache integrity check failures → flag as possible data corruption or tampering

Anomalies trigger alerts to the admin and optionally rate-limit the suspicious activity.

**Privacy-respecting analytics** [Source: security §8.3]:
- **Aggregate only**: Track endpoint popularity, average query latency, cache hit rates — never individual exploration paths
- **Opt-in detailed logging**: Scholars can opt into detailed usage logging for research purposes (e.g., studying exploration patterns). This data is stored separately with informed consent
- **No tracking in offline mode**: When using cached data offline, no usage data is collected or queued for upload

---

## 12. Completeness Indicators

Scholars must know they're seeing a subset: [Source: performance §12]

### 12.1 Node-Level
Ring around each expanded node: filled portion = `shown_connections / total_connections`. Ring rendered as part of instanced shader — zero additional draw calls. Total from COUNT preflight query. [Source: performance §12.1]

### 12.2 Graph-Level
Subtle HUD: "Showing 234 of ~12,400 entities". Total fetched once per session. Updated only when nodes added/removed. [Source: performance §12.2]

### 12.3 Compaction Indicator
Nodes with compacted relationships show a subtle ≈ symbol. Tapping reveals: "This relationship simplified from 3 triples. Tap to expand full chain." [Source: critical-review §5.4]

### 12.4 Filter Indicator
When filters active, wrist menu badge: "Filters active: hiding 460 temporal, 120 spatial". [Source: performance §12.3]

---

## 13. Memory Management

### 13.1 Complete Memory Budget

| Component | RAM | Notes |
|-----------|-----|-------|
| Unity engine + XR runtime | 800 MB | Baseline |
| Passthrough subsystem | 500-1,000 MB | Camera processing |
| OS + system services | 2,000 MB | Android runtime |
| **Available for app** | **4,000-5,000 MB** | |
| Session graph cache | 256 MB max | ~5,000 SubjectFrames |
| Prefetch buffer | 64 MB max | ~2,500 predicted entities |
| Node instance buffer | 240 KB | 5,000 × 48 bytes |
| Edge instance buffer | 300 KB | 10,000 × 30 bytes |
| Label system (TMP) | 20 MB | 50 labels + font atlas |
| UI textures + icons | 32 MB | Type icons, buttons |
| Compute shader buffers | 4 MB | Octree + forces |
| WebSocket buffers | 2 MB | Send/receive queues |
| **App total** | **~380 MB** | |
| **Headroom** | **~3.6-4.6 GB** | Ample margin |

[Source: performance §8.1]

### 13.2 GC Mitigation

1. **Object pooling**: Pre-allocate 5,000 SubjectFrame objects at startup. Recycle, never instantiate/destroy. [Source: performance §8.2]
2. **No string allocation in hot paths**: Labels cached as `NativeArray<byte>`. No `string.Format` in frame updates. [Source: performance §8.2]
3. **Incremental GC**: `GarbageCollector.incrementalTimeSliceNanoseconds = 1000000` (1ms budget per frame). [Source: performance §8.2]
4. **NativeContainers**: Instance buffers, layout arrays, spatial hash maps use `NativeArray` / `NativeHashMap` — invisible to GC. [Source: performance §8.2]
5. **MessagePack deserialization**: Pre-allocated byte buffer. Deserialize directly into pooled objects — zero intermediate string allocation. [Source: performance §8.2]

### 13.3 Memory Pressure Response

If available memory < 500 MB: [Source: performance §8.3]
1. Evict persistent cache from RAM (keep on flash)
2. Reduce prefetch buffer to 32 MB
3. Reduce session cache to 128 MB
4. Alert user: "Memory limited — some cached data evicted"

---

## 14. UX and Navigation

### 14.1 Interaction Model

- **Primary**: Hand tracking (Quest 3 native)
- **Required fallback**: Controller input — hand tracking fails with certain skin tones, lighting conditions, and hand positions. Archive reading rooms and conference halls have variable lighting. [Source: critical-review §7.3]
- **Pinch**: Expand/collapse nodes
- **Grab**: Move nodes (marks as "pinned" in layout)
- **Wrist menu** (non-dominant hand): Layout picker, filter panel, endpoint status, history

### 14.2 Navigation Aids

- **Breadcrumb trail**: Visual path showing exploration history
- **Minimap**: Wrist-mounted, 128×128 RenderTexture at 10 FPS — shows overview with current viewport highlighted [Source: performance §13, Phase 5]
- **History panel**: Last 10 explored entities for quick backtrack
- **Spatial audio cues**: Subtle sound when hovering near unlabeled clusters, indicating density [Source: debate Round 3]

### 14.3 Onboarding

3-5 minute interactive tutorial: [Source: critical-review §7.3]
1. Basic VR navigation (movement, looking around)
2. Node selection and expansion
3. Reading relationship information
4. Using filters and layout switching
5. Finding specific entities via search

**Realistic expectation**: Plan for 3-5 sessions before a scholar becomes productive. Design the first-use experience to deliver value within 5 minutes. [Source: critical-review §7.3]

### 14.4 Session Design

Design for 30-minute sessions with 15-minute comfort checkpoints: [Source: debate Round 3]
- At 15 minutes: subtle "Take a break?" prompt (non-intrusive)
- Adaptive quality system handles thermal degradation beyond 15-25 min
- Session state auto-saved — scholars can resume exactly where they left off
- Support "quick lookup" mode: find entity, view 2-hop neighborhood, exit — under 5 minutes

### 14.5 When VR Adds Value

Understanding when VR is the right tool guides scholars to the most effective interface for each task: [Source: critical-review §4.2]

**VR adds value for**:
- **Spatial memory**: 3D spatial layout helps scholars remember where entities are in the graph, leveraging human spatial memory. This is validated in the literature (Frontiers in VR, 2023) — but primarily for graphs users explore repeatedly, not one-time lookups
- **Immersive focus**: VR removes distractions and forces engagement with the data. For scholars who want deep, sustained exploration sessions, this is genuinely valuable

**VR does NOT add value for**:
- **Quick lookups** ("who published this book?") — faster on a 2D interface
- **Comparison tasks** — side-by-side comparison is much easier on a monitor
- **Collaborative review** — screen sharing is trivial; VR sharing is not
- **Data export and integration** — requires clipboard, file system, and tool interop that VR lacks

The web client (Phase 5) serves these non-VR use cases. The middle-server API supports both interfaces equally, so scholars can switch between VR and web depending on the task at hand.

---

## 15. Endpoint Health and Discovery

### 15.1 Server Discovery

Three deployment tiers: [Source: debate Round 6]

1. **Institutional**: IT-managed Docker deployment with CA-signed certificates and standard TLS pinning
2. **Researcher**: One-click installer (Electron wrapper or Docker Desktop shortcut) with self-signed cert + TOFU
3. **Demo/Offline**: Pre-loaded data packs, no server needed — client runs standalone with cached data

For local network: mDNS/Bonjour auto-discovery. Scholar walks into a room with server running and Quest 3 finds it. Trust-On-First-Use for initial connection, with server certificate fingerprint shown for verification. [Source: critical-review §2.3, debate Round 6]

### 15.2 Endpoint Health Monitoring

Continuous health checks per endpoint: [Source: maintainability §6.3]
- Periodic ASK query (configurable interval, default 5 min)
- Response time tracking (rolling average)
- Status: up / degraded / down
- Client receives status via WebSocket — scholars see green/yellow/red dot per data source

When endpoint is down: automatic failover to cached data with staleness indicator. [Source: maintainability §6.3]

---

## 16. Testing Strategy

### 16.1 Six-Level Testing Pyramid

```
                          ┌──────────────────┐
                          │  VR Playtest      │  Manual: 3-5 scholars, task-based
                          │   (per milestone) │  User-centric success criteria
                          ├──────────────────┤
                        │  Security Tests      │  Injection, auth bypass, oversized
                        │  (per commit, CI)    │  response, session hijacking
                        ├────────────────────┤
                      │  Performance Regression  │  FPS, frame time, memory, thermal
                      │  (per PR, Quest 3 CI)    │  Automated on dev kit hardware
                      ├──────────────────────┤
                    │  Visual Snapshot Tests      │  Deterministic graphs, pixel-diff
                    │  (per PR, CI)               │  2% threshold, reference images
                    ├────────────────────────┤
                  │  Integration Tests             │  SPARQL→Server→Client pipeline
                  │  (per commit, Unity Play Mode) │  Mock server, known data
                  ├──────────────────────────┤
                │  Unit Tests                        │  SubjectFrame, Layout, Facets,
                │  (per commit, Unity Edit Mode)     │  Compaction, Sanitization
                └────────────────────────────┘
```

[Source: maintainability §7.1, performance §15, security §9, debate Round 6]

### 16.2 System-Centric Validation Criteria (CI Gates)

| Metric | Target | How to Measure |
|--------|--------|----------------|
| Frame rate (3,000 nodes VR) | ≥72 FPS avg, no drops <60 | OVR Metrics Tool, 5-min session |
| Frame rate (2,000 nodes MR) | ≥72 FPS avg, no drops <60 | OVR Metrics Tool, 5-min session |
| First visible result | <2 seconds | Stopwatch: pinch → first node |
| Layout switch | <500ms visual latency | Frame timing: input → first position change |
| Memory at 30 min | <2 GB | Android memory profiler |
| GC spikes | <3ms | Unity profiler, incremental GC |
| Cache hit rate (10 min) | >50% SubjectFrame lookups | Server-side statistics |
| Thermal throttling onset | >20 min VR, >15 min MR | OVR thermal indicators |

[Source: performance §15]

### 16.3 User-Centric Success Criteria (Milestone Gates)

| Criterion | Level | Metric |
|-----------|-------|--------|
| **Minimum** | Find specific entity and explore 2-hop neighborhood | <5 min after onboarding |
| **Target** | Complete research task ("identify all collaborators of X who published in city Y") | Faster than SPARQL query builder |
| **Stretch** | Discover previously unknown connection | Scholar self-report |

[Source: critical-review §7.4]

### 16.4 Contract Tests

OpenAPI 3.1 spec shared between server and client CI. Both validate against spec. Failing tests block deployment. [Source: maintainability §5.2]

### 16.5 Representative Test Examples

Concrete, copy-pasteable test examples for autonomous agent implementation: [Source: maintainability §7.2, §7.3]

**Unit test — FacetedSubjectFrame classification** (Unity Test Framework, Edit Mode):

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
}
```

**Unit test — ForceDirectedLayout node separation** (Unity Test Framework, Edit Mode):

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

        // No two nodes should be within minimum separation distance
        foreach (var pair in AllPairs(result.Positions))
            Assert.Greater(Vector3.Distance(pair.Item1, pair.Item2), 0.5f);
    }
}
```

**Integration test — ExpandNode pipeline** (Unity Play Mode):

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

---

## 17. Implementation Sequence (20 Weeks)

### Phase 0: Foundation (Weeks 1-2)

**Goal**: Interface boundaries + security foundation + development infrastructure.

| Task | Risk | Dependency |
|------|------|-----------|
| Extract `ISubjectFrame`, `IRdfParser`, `ISparqlClient` interfaces | Low | None |
| Create `RenderableGraph` struct, refactor XR layer to consume it | Medium | None |
| Implement TLS 1.3 + basic auth for client-server communication | Medium | None |
| Add Unity Test Framework, write first 10 unit tests | Low | Interfaces |
| Define OpenAPI 3.1 contract | Low | None |

**Milestone**: All layer boundaries have explicit interfaces. TLS active. Tests pass. Behavior identical to before.

### Phase 1: GPU Instancing (Weeks 3-5) — parallel with Phase 2

**Goal**: Replace GameObjects with instanced rendering. Capacity: hundreds → 1,000+ nodes.

| Task | Estimated Impact |
|------|-----------------|
| `NodeInstanceData` buffer + `DrawMeshInstancedIndirect` with 3 LOD tiers | 10-20× draw call reduction |
| Procedural edge rendering via `DrawProceduralIndirect` | Eliminates per-edge GameObjects |
| CPU-side frustum culling with Burst Jobs | 40-60% vertex shader savings |
| Label budget system (50 labels with priority queue) | Caps most expensive element |
| Profile on Quest 3: baseline for 1,000 / 2,000 / 3,000 nodes | Data-driven optimization |

### Phase 2: Middle Server (Weeks 3-6) — parallel with Phase 1

**Goal**: Offload SPARQL queries. Eliminate frame drops. Enable semantic compaction.

| Task | Estimated Impact |
|------|-----------------|
| FastAPI skeleton: SPARQL proxy, WebSocket, Redis cache | Infrastructure |
| CIDOC CRM semantic compaction layer + ontology profiles | 3-10× data reduction |
| Paginated neighbor API with COUNT preflight | Progressive loading |
| SubjectFrame pre-computation + RelationshipSummary | Eliminates client RDF parsing |
| OAuth 2.0 device flow + JWT authentication | Security foundation |
| SPARQL query validation + response sanitization | Injection prevention |
| Unity client refactor: WebSocket instead of direct SPARQL | Integration |

### Phase 3: Layouts + Visualization (Weeks 7-10)

**Goal**: Force-directed + semantic cluster layouts. Hub node handling.

| Task | Dependency |
|------|-----------|
| `ILayoutStrategy` interface + `LayoutRegistry` | Phase 0 |
| Barnes-Hut force-directed as GPU compute shader (with CPU Burst fallback) | Phase 1 |
| Server-side initial layout computation | Phase 2 |
| Semantic cluster layout (Louvain on server + sphere packing on client) | Phase 2 |
| Layout transition animation (staggered wave, 1.0-1.5s) | Phase 1 |
| Hub node aggregation: RelationshipSummary → pie chart ring → progressive disclosure | Phase 2 |
| FacetedSubjectFrame + facet-driven filtering | Phase 0, Phase 2 |

### Phase 4: Caching, Prefetching, Security Hardening (Weeks 11-14)

| Task | Dependency |
|------|-----------|
| Client-side session cache with semantic-aware eviction | Phase 2 |
| Predictive prefetching (hover, selection, pattern-based) | Phase 2 |
| Adaptive quality system (thermal + passthrough detection) | Phase 1, 3 |
| Persistent cache for offline mode | Phase 2 |
| Per-user encrypted cache on Quest 3 | Phase 2 |
| RBAC with role-based cache isolation | Phase 2 |
| GC mitigation: object pooling, NativeContainers, incremental GC | Phase 1 |
| Endpoint adapter pattern + health monitoring | Phase 2 |
| Data pack generation for offline use (HMAC-signed SQLite) | Phase 2 |

### Phase 5: UX, Navigation, Polish (Weeks 15-18)

| Task | Dependency |
|------|-----------|
| Minimap (wrist-mounted, 128×128, 10 FPS) | Phase 1 |
| Breadcrumb trail and history panel | Phase 4 |
| Completeness indicators (node ring, graph HUD, compaction indicator) | Phase 2 |
| Relationship filter panel (wrist menu) | Phase 3 |
| Onboarding tutorial | All core interactions |
| Controller fallback input system | Phase 3 |
| 2D web client (basic Cytoscape.js, same API) — if time permits | Phase 2 |

### Phase 6: Stress Testing, Pen Testing, Hardening (Weeks 19-20)

| Task |
|------|
| Stress test: 5,000 nodes, 15,000 edges, passthrough, 30-min session |
| Profile: memory leaks, thermal sustainability, frame time spikes |
| Security: penetration testing (injection, auth bypass, resource exhaustion) |
| Optimization pass based on profiling results |
| Test with 90-second SPARQL endpoint (simulated) — validate progressive loading |
| VR playtest with 3-5 heritage scholars (task-based success criteria) |

### Dependency Graph

```
Phase 0 (Foundation) ──→ Phase 1 (Instancing) ─┬→ Phase 3 (Layouts) ──→ Phase 5 (UX)
         │                                       │                    ↗
         └──→ Phase 2 (Server) ─────────────────┴→ Phase 4 (Cache) ─┘
                                                                      └→ Phase 6 (Hardening)
```

Phases 1 and 2 run in parallel (weeks 3-6). Phase 3 starts after both. Phase 4 overlaps with Phase 3. Phase 5 after Phases 3-4. Phase 6 sequential at end.

### 12-Week Compression (MVP)

If time-constrained, the following survives: [Source: debate Round 7]

1. **Keep**: Semantic compaction layer (highest impact per effort)
2. **Keep**: GPU instanced rendering (3,000-node ceiling)
3. **Keep**: Middle server with caching and pagination
4. **Keep**: Force-directed layout only (1 layout, not 2)
5. **Keep**: Basic auth (TLS + JWT, skip full OAuth flow)
6. **Keep**: Server-side sanitization (skip client-side defense-in-depth)
7. **Cut**: Semantic cluster layout (add later)
8. **Cut**: Minimap, comparison mode, geographic layout
9. **Cut**: Offline data packs (use local server instead)
10. **Cut**: 2D web client
11. **Defer**: Predictive prefetching (simple LRU sufficient initially)
12. **Defer**: Per-user encrypted cache (single-user assumption for MVP)

---

## 18. Risk Matrix

| Risk | Probability | Impact | Mitigation |
|------|------------|--------|-----------|
| Quest 3 can't render 3,000 readable nodes | Low (technical) / High (usability) | High | Semantic compaction reduces visible set to 300-500. Rendering 3,000 simple nodes proven feasible with instancing. |
| Passthrough thermal throttling at 30 min | High | Medium | Adaptive quality system with 4 tiers. 15-min comfort checkpoints. Short session design option. |
| Server unavailable at demo/archive | High | High | Offline data packs (signed SQLite). Persistent cache. mDNS auto-discovery when available. |
| CIDOC CRM density overwhelms visualization | High | High | Semantic compaction as core feature (6-10× reduction). Hub node aggregation. Faceted filtering. |
| Compute shader fails on Adreno 740 | Low | Medium | Test in Week 1. Automatic runtime detection → CPU Burst fallback (3s instead of 800ms — acceptable). |
| Layout switching disorientation | Medium | Medium | Staggered wave transitions. Anchor selected node. Camera auto-frame. 1 level undo. |
| SPARQL injection via API | Medium | High | Parameterized queries. Server-side validation. Query allowlisting. |
| Cache data leakage on shared headset | High (common) | Medium | Per-user encrypted cache. Auto-lock. Session isolation. Remote wipe. |
| MitM on untrusted WiFi | Medium | High | TLS 1.3 + certificate pinning (TOFU for local, CA for institutional). |
| Scholars can't use VR effectively | Medium | High | Controller fallback. Onboarding tutorial. 15-min comfort checkpoints. Future web client as fallback. |
| Endpoint variability breaks queries | Medium | Medium | Endpoint adapter pattern. Per-endpoint config. Health monitoring with graceful degradation. |
| Hand tracking unreliable in archives | Medium | Medium | Controller input as primary fallback — not just hand tracking. |
| Stale cache misleads scholarship | Medium | High | Visual freshness indicators. Provenance tracking. [Refresh from source] option. |

---

## 19. Architecture Decision Records

Document all significant decisions: [Source: maintainability §10.3]

```
docs/adr/
  001-middle-server-over-direct-sparql.md
  002-subjectframe-retained-with-extensions.md
  003-strategy-pattern-for-layouts.md
  004-ontology-profiles-over-hardcoded-types.md
  005-messagepack-wire-format.md
  006-api-versioning-strategy.md
  007-semantic-compaction-as-core-feature.md
  008-vulkan-over-opengl-es.md
  009-offline-data-packs-design.md
  010-oauth2-device-flow-for-vr.md
  011-gpu-instancing-over-gameobjects.md
  012-tiered-rendering-targets.md
```

Each follows: **Context → Decision → Consequences → Alternatives Considered**.

---

## 20. Comparison Table: Debate Winners by Dimension

| Dimension | Weight | Winner | Justification |
|-----------|--------|--------|---------------|
| Architecture & Scalability | 3 | **Performance + Critical-review** | Performance's instancing provides technical ceiling (3,000 nodes in 5-7 draw calls). Critical-review's semantic compaction provides the usability solution (300-500 meaningful nodes). Together they solve both technical and cognitive scaling. |
| Visualization & UX | 2 | **Performance + Maintainability** | Performance's rendering pipeline (LOD, labels, hub nodes) provides the technical foundation. Maintainability's strategy pattern enables layout extensibility. Critical-review's session design and success criteria set the UX bar. |
| Performance & Quest 3 Optimization | 2 | **Performance** | Most detailed hardware analysis, concrete draw call/triangle budgets, adaptive quality system, GC mitigation. All other plans defer to Performance on rendering specifics. |
| Data Management & Caching | 1 | **Performance + Security** | Performance's tiered caching with semantic eviction provides the foundation. Security's role-based isolation and encryption protect shared/sensitive data. Critical-review's offline packs complement for disconnected use. |
| Testing & Deployment | 1 | **Maintainability + Critical-review** | Maintainability's 6-level testing pyramid is the most comprehensive. Critical-review's user-centric success criteria ensure the system is useful, not just functional. Security's pen testing fills the security testing gap. |

---

## Sources

- [Meta Quest Developer Performance Guidelines](https://developers.meta.com/horizon/documentation/unity/unity-perf/)
- [Draw Call Cost Analysis for Meta Quest](https://developers.meta.com/horizon/documentation/unity/po-draw-call-analysis/)
- [Native Mixed Reality Compositing on Meta Quest 3 (arxiv:2509.18929)](https://arxiv.org/html/2509.18929v1)
- [Visualization and Exploration of Linked Data Using VR (Oxford Academic, 2024)](https://academic.oup.com/database/article/doi/10.1093/database/baae008/7613396)
- [3D Graph Data Visualization in AR (Frontiers in VR, 2023)](https://www.frontiersin.org/journals/virtual-reality/articles/10.3389/frvir.2023.1155628/full)
- [Knowledge Graphs in Practice (arxiv:2304.01311)](https://arxiv.org/abs/2304.01311)
- [GraphWaGu: GPU Powered Large Scale Graph Layout](https://stevepetruzza.io/pubs/graphwagu-2022.pdf)
- [Unity GPU Instancing Documentation](https://docs.unity3d.com/Manual/GPUInstancing.html)
- [Unity Single Pass Stereo for Meta Quest](https://developers.meta.com/horizon/documentation/unity/unity-single-pass/)
- [CIDOC CRM Knowledge Graph Construction (MDPI, 2024)](https://www.mdpi.com/2076-3417/15/22/12063)
