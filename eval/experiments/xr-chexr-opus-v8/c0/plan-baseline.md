# Plan

## CheXR Scalability Improvement Plan: Dense Knowledge Graph Visualization in VR

---

## 1. Architecture Redesign

### 1.1 Current State Analysis

The existing 4-layer pipeline (SPARQL → RDF → Onto → XR) runs entirely on the Quest 3 headset. Every SPARQL query, RDF parsing, SubjectFrame construction, and layout computation executes on the Snapdragon XR2 Gen 2. With SPARQL response times of 2-90 seconds and graph density causing node explosion within a few expansion steps, the Quest 3 becomes both the bottleneck and the victim.

**Root cause**: The architecture conflates data acquisition, data processing, and visualization on a single constrained device.

### 1.2 Target Architecture: Three-Tier with Middle Server

Introduce a **middle server** between SPARQL endpoints and the Quest 3 client, creating a 6-layer pipeline:

```
SPARQL Endpoint → [Middle Server: Query → Cache → Process → API] → [Quest 3: RDF → Onto → XR]
```

**Middle Server responsibilities** (runs on commodity hardware — a laptop, lab server, or cloud VM):

| Responsibility | Rationale |
|---|---|
| SPARQL query execution | Offloads 2-90s blocking queries from headset |
| Result caching (LRU + semantic) | Eliminates redundant queries; shared across VR sessions |
| Graph preprocessing | Compute degree centrality, cluster detection, relationship ranking server-side |
| Pagination & streaming | Send incremental graph deltas, not full result sets |
| Layout pre-computation (optional) | Run expensive force-directed iterations server-side, send positions |

**Quest 3 client responsibilities** (preserved and optimized):

| Responsibility | Rationale |
|---|---|
| RDF layer (preserved) | URI, Literal, Blank node abstractions — lightweight, correct |
| Onto layer (preserved with extensions) | SubjectFrame remains the local entity abstraction |
| XR layer (optimized) | Rendering, interaction, hand tracking, passthrough |
| Local cache (subset) | Recently visited subgraphs for instant backtracking |
| Layout refinement | Fine-tune server-computed positions with local force simulation |

### 1.3 Middle Server Technology

**Recommended stack**: Node.js or Python FastAPI server with:
- **Transport**: WebSocket for streaming graph deltas; REST for metadata queries
- **Cache**: Redis or in-memory LRU (configurable 1-16 GB depending on deployment)
- **Wire format**: MessagePack or CBOR (compact binary, ~40% smaller than JSON, fast to parse on Quest 3)
- **Deployment**: Docker container for portability; can run on researcher's laptop or institutional server

**Why not GraphQL?** SPARQL is already a query language. The middle server translates between SPARQL complexity and a simple REST/WebSocket API that the Quest 3 client consumes. The API surface is small:

```
GET  /api/entity/{uri}              → SubjectFrame + neighbor summary
GET  /api/entity/{uri}/neighbors    → Paginated neighbors (type-filtered)
GET  /api/subgraph/{uri}?depth=2    → Precomputed local subgraph
POST /api/search                    → Full-text + type-filtered entity search
WS   /api/stream                    → Real-time graph deltas during expansion
```

### 1.4 SubjectFrame at Scale: Evaluation and Extension

**Verdict: Keep SubjectFrame as the local abstraction, add a global navigation layer.**

SubjectFrame works well for entity-centric exploration (the primary use case for heritage scholars). It breaks down for:

1. **Hub nodes (500+ edges)**: Extend SubjectFrame with `RelationshipSummary` — a pre-computed digest that groups edges by type and provides counts. The full edge list is loaded on demand.
2. **Circular references**: Add a `visited` set at the session level (not per-SubjectFrame). The Onto layer tracks which URIs have been expanded, preventing infinite loops.
3. **Cross-type relationships**: Add a `RelationshipType` enum to edges (SPATIO_TEMPORAL, AUTHORSHIP, PROVENANCE, CITATION, OTHER) computed server-side from CIDOC CRM predicate analysis.

**New abstraction — GraphRegion**: For global navigation, introduce `GraphRegion` — a server-computed cluster of related SubjectFrames with a centroid, bounding volume, and summary metadata. Users navigate between regions, then drill into SubjectFrames within a region.

### 1.5 Offline and Degraded Mode

The middle server adds a network dependency. Mitigate with:

- **Offline cache**: The Quest 3 stores the last N explored subgraphs (configurable, default 50 MB) in persistent storage. Users can continue exploring cached data without network.
- **Direct SPARQL fallback**: If the middle server is unreachable, the client falls back to direct SPARQL queries (current behavior) with a warning about degraded performance.
- **Session export/import**: Users can export a session's subgraph as a local file for offline review.

---

## 2. Visualization Strategy

### 2.1 Layout Algorithms

Implement **four layout modes**, each optimized for specific exploration tasks:

#### 2.1.1 Force-Directed 3D (Default)

- **Use case**: General exploration, discovering clusters and outliers
- **Algorithm**: Barnes-Hut approximation (O(n log n)) with GPU compute shader acceleration via Unity Compute Shaders
- **Parameters**: Repulsion strength = 500, spring length = 2.0 units, damping = 0.9, max iterations per frame = 5
- **Scalability**: Pre-compute coarse layout server-side (100 iterations), refine client-side (continuous 5 iterations/frame). GPU compute shaders on the XR2 Gen 2 can handle force calculations for ~3,000 nodes at interactive rates
- **Dense graph mitigation**: Adaptive repulsion — nodes in dense regions get stronger repulsion to prevent overlap. Edge bundling groups parallel edges into curved bundles

#### 2.1.2 Hierarchical Tree

- **Use case**: Taxonomy exploration (person → works → publishers → dates)
- **Algorithm**: Layered (Sugiyama-style) with 3D cone tree for branching
- **Parameters**: Layer spacing = 1.5 units vertical, sibling spacing = 0.8 units, maximum displayed depth = 5 levels
- **Dense graph mitigation**: Collapse subtrees beyond depth 3 into aggregate nodes showing count. User expands on demand.

#### 2.1.3 Temporal Timeline

- **Use case**: Historical exploration — arrange entities along time axis
- **Algorithm**: 1D temporal axis (X) with 2D clustering (Y/Z) by entity type
- **Parameters**: Time scale auto-adjusted to fit visible range; cluster spacing = 1.0 units
- **Requirements**: Entities must have temporal metadata (CIDOC CRM `P4_has_time-span`). Entities without temporal data clustered in a "undated" region.

#### 2.1.4 Semantic Clusters

- **Use case**: Exploring by entity type or topic — all authors, all publications from a city
- **Algorithm**: Server-side Louvain community detection, client-side sphere packing within clusters
- **Parameters**: Cluster sphere radius proportional to member count; inter-cluster distance = 3× max radius
- **Dense graph mitigation**: Each cluster is a collapsible aggregate by default. User selects a cluster to expand it in place.

### 2.2 Layout Switching

**Transition protocol** (avoids disorientation):

1. User selects new layout from a wrist-mounted radial menu (dominant hand)
2. Current node positions are captured as animation start state
3. New layout positions are computed (server-side if >200 nodes, client-side if fewer)
4. Nodes animate to new positions over 1.5 seconds using ease-in-out interpolation
5. Camera position adjusts to frame the new layout's bounding volume
6. Previous layout is stored for instant "undo" (one level of layout history)

**Performance**: Layout computation for 1,000 nodes takes ~200ms server-side (acceptable), ~800ms client-side on Quest 3 (acceptable with loading indicator). Layout animation runs at constant cost regardless of node count (just interpolating positions).

### 2.3 Handling Visual Density

#### Hub Nodes (500+ edges)

- **Visual**: Hub node rendered as a larger sphere (1.5× normal radius) with a glowing ring indicating connection count
- **Edge display**: Show only top-K edges by default (K=20, ranked by relationship importance score from server). Display a "… and 480 more connections" label.
- **Interaction**: User can expand edge groups by type (e.g., "Show all 'authored' relationships")
- **Ring menu**: Orbiting the hub node reveals a pie chart of relationship types with counts

#### Overlapping Nodes

- **Detection**: Per-frame overlap check using spatial hashing (O(n) amortized)
- **Resolution**: Overlapping nodes receive additional repulsion force. If overlap persists >2 seconds, apply jitter displacement.
- **LOD fusion**: At distance >10 units, overlapping nodes merge into a single aggregate glyph

#### Circular References

- **Detection**: Tracked in visited set (architecture layer)
- **Visual**: Back-edges rendered as dashed lines in a distinct color (amber). Arrow direction clearly indicated.
- **Interaction**: Following a circular reference highlights the cycle path

---

## 3. Performance Optimization

### 3.1 Rendering Budget for Quest 3

Based on Meta's developer guidelines and XR2 Gen 2 capabilities:

| Budget Item | Target | Notes |
|---|---|---|
| Draw calls per frame | < 150 (passthrough), < 200 (full VR) | Passthrough reserves ~50 draw calls for camera feed compositing |
| Triangle count | < 500K per frame | Shared between nodes, edges, UI |
| Vertex count | < 750K per frame | With single-pass stereo instancing |
| Frame time | < 13.8ms (72 FPS) | 11.1ms target to leave headroom |
| Memory (app) | < 4 GB | Of 12 GB total; OS + passthrough take ~4 GB; leave 4 GB margin |

### 3.2 GPU Instancing Strategy

All graph nodes use **a single instanced mesh** with per-instance data:

```csharp
// Per-instance data in compute buffer (48 bytes per node)
struct NodeInstance {
    float3 position;      // 12 bytes
    float  scale;         // 4 bytes
    float4 color;         // 16 bytes (encodes type via color)
    float  importance;    // 4 bytes (drives LOD)
    uint   flags;         // 4 bytes (selected, hovered, expanded)
    float  padding;       // 4 bytes (alignment) + 4 bytes reserved
}
```

- **Node mesh**: Icosphere with 3 LOD levels: 80 tris (near), 20 tris (mid), 8 tris (far)
- **Edge rendering**: Use `Graphics.DrawProceduralIndirect` with a line-rendering shader. Edges are geometry-shader-generated quads (2 tris each) for consistent width in screen space.
- **Draw calls for 2,000 nodes**: 3 draw calls (one per LOD bucket) + 1 draw call for all edges + UI = ~10 draw calls for the graph itself. Well within budget.

### 3.3 Level-of-Detail (LOD) System

Three LOD tiers based on distance from user's head position:

| Tier | Distance | Node Mesh | Label | Edges | Interaction |
|---|---|---|---|---|---|
| **Near** | < 3m | Full icosphere (80 tris) | Full text label (TextMeshPro) | Individual colored lines | Full: select, expand, inspect |
| **Mid** | 3-10m | Reduced icosphere (20 tris) | Type icon only | Bundled edge groups | Select only (fly-to on select) |
| **Far** | > 10m | Billboard quad (2 tris) | None | Hidden | None (aggregate glyph if clustered) |

LOD transitions use alpha-blended cross-fade over 0.3 seconds to avoid popping.

**Text rendering budget**: TextMeshPro labels are the most expensive element. Limit to **30 visible labels** at any time (nearest 30 nodes). Labels use SDF rendering for resolution independence.

### 3.4 Frustum and Occlusion Culling

- **Frustum culling**: Built-in Unity frustum culling applies to instanced batches. Nodes outside the view frustum are excluded from the instance buffer each frame.
- **Distance culling**: Nodes beyond 30 meters are excluded entirely (not drawn, not in instance buffer).
- **Occlusion**: Disabled — in a 3D graph, nodes rarely occlude each other in a way that benefits from occlusion culling. The overhead of occlusion queries exceeds the savings.

### 3.5 Progressive Loading

For queries taking >2 seconds:

1. **Immediate** (0-500ms): Show loading animation on the expanded node (pulsing ring)
2. **Partial results** (500ms-5s): As the server returns paginated results, add nodes incrementally (batch of 10 every 200ms, animated in from the parent node)
3. **Background completion** (5s+): Query continues in background. A progress indicator shows "Loading: 47/230 connections". User can interact with already-loaded nodes.
4. **Cancellation**: User can cancel a long query by pressing the back button. Partial results remain visible.

### 3.6 Thermal Management

Quest 3 throttles after sustained heavy computation (~15-20 minutes):

- **Monitor thermal state**: Use `SystemInfo.batteryLevel` and frame timing trends as proxy for thermal state
- **Adaptive quality**: When frame time exceeds 12ms consistently (5+ frames), reduce: (a) LOD distances by 30%, (b) max visible nodes by 20%, (c) disable edge animations
- **Compute budgeting**: Force-directed layout iterations limited to 3ms per frame. If exceeded, skip layout updates for 2 frames.

---

## 4. User Experience

### 4.1 Onboarding for Non-Technical Scholars

**First-launch tutorial** (3-5 minutes, skippable):

1. **Hand tracking calibration**: "Hold your hands in front of you" — confirm tracking works
2. **Basic interaction**: Highlight a sample node → "Pinch to select" → node info panel appears
3. **Expansion**: "Pinch and pull to expand connections" → 5 neighbor nodes animate in
4. **Navigation**: "Move your head to look around. Pinch with both hands and pull apart to zoom"
5. **Filtering**: "Tap the filter icon to show only specific relationship types"

**Contextual tooltips**: First 3 sessions show tooltip overlays on UI elements ("This shows how many hidden connections exist").

### 4.2 Interaction Model

| Action | Gesture | Effect |
|---|---|---|
| Select node | Pinch (index+thumb) while pointing | Shows info panel, highlights connections |
| Expand node | Select + pull outward | Loads and displays connected nodes |
| Collapse node | Select + push inward | Hides expanded children (returns to before expansion) |
| Navigate/fly | Both hands pinch + pull | Moves viewpoint in pull direction |
| Zoom | Both hands pinch + spread/contract | Scales view |
| Filter | Wrist menu (non-dominant hand) | Opens filter panel |
| Layout switch | Wrist menu → layout section | Switches visualization mode |
| Search | Wrist menu → search | Opens virtual keyboard for entity search |
| Undo | Flick non-dominant wrist | Reverts last expansion/collapse |

### 4.3 Navigation Aids

#### Minimap

- **Position**: Floating above the non-dominant hand's wrist (visible when wrist is turned palm-up)
- **Content**: Top-down orthographic view of the entire graph at 128×128 pixel resolution
- **Interaction**: Pinch a location on the minimap to teleport viewpoint there
- **Performance**: Rendered to a RenderTexture at 10 FPS (separate from main render loop), costs ~1 draw call

#### Breadcrumb Trail

- **Visual**: Small glowing spheres along the user's exploration path (one breadcrumb per expanded node)
- **Interaction**: Select a breadcrumb to return to that exploration state (including which nodes were expanded)
- **Limit**: Last 20 breadcrumbs; older ones fade and are replaced
- **Storage**: Each breadcrumb stores: camera position, expanded node set, active filters

#### History Panel

- **Trigger**: Accessible from wrist menu
- **Content**: Scrollable list of explored entities with timestamps
- **Action**: Select an entry to restore that exploration state
- **Persistence**: Saved to local storage between sessions

### 4.4 Completeness Indicators

Users must know what fraction of data they're seeing:

- **Node-level**: Each expanded node shows a ring indicator: filled portion = fraction of connections currently visible. "12 of 487 connections shown" as text on hover.
- **Graph-level**: A subtle HUD element in peripheral vision: "Showing 234 of ~12,400 entities in this dataset"
- **Filter indicator**: When filters are active, a colored badge shows which filters are hiding data: "Hiding: temporal (340), spatial (120)"
- **Depth indicator**: Visual gradient on edges — brighter edges are at the current exploration depth, dimmer edges are from earlier expansions

### 4.5 Comparison Mode

For scholars comparing two entities (e.g., two authors' publication networks):

- **Split view**: Two side-by-side subgraphs anchored to fixed positions
- **Shared nodes highlighted**: Entities appearing in both subgraphs are highlighted with a connecting arc
- **Merge view**: Optional overlay of both subgraphs with shared nodes merged

---

## 5. Data Management

### 5.1 Caching Strategy

#### Server-Side Cache (Middle Server)

| Cache Layer | Eviction | Size | Content |
|---|---|---|---|
| Query result cache | LRU, 1-hour TTL | 2 GB | Raw SPARQL response → parsed triples |
| SubjectFrame cache | LRU, 4-hour TTL | 1 GB | Pre-built SubjectFrames with RelationshipSummary |
| Layout cache | LRU, 30-min TTL | 512 MB | Pre-computed positions for common subgraphs |
| Search index | Rebuilt daily | 256 MB | Full-text index of entity labels and descriptions |

#### Client-Side Cache (Quest 3)

| Cache Layer | Eviction | Size | Content |
|---|---|---|---|
| Session cache (RAM) | Session-scoped | 256 MB max | All SubjectFrames loaded this session |
| Persistent cache (storage) | LRU, 7-day TTL | 200 MB max | Recently explored subgraphs for offline access |
| Texture cache | LRU | 64 MB | Entity thumbnails, type icons |

### 5.2 Pagination Strategy

All neighbor queries are paginated:

- **Page size**: 20 entities per page (tuned for Quest 3 — each page takes ~50ms to process and render)
- **Sort order**: Server ranks neighbors by configurable criteria: (a) relationship type priority, (b) entity importance (degree centrality), (c) recency of entity creation
- **Prefetch**: When user views page N, server prefetches page N+1
- **UI**: "Load more" button at the boundary of visible neighbors, or auto-load on scroll

### 5.3 Prefetching Strategy

**Predictive prefetching** based on exploration patterns:

1. **Immediate neighbors**: When user selects (not expands) a node, prefetch its SubjectFrame from server
2. **Type-based prediction**: If user has been expanding "Person" nodes, prefetch SubjectFrames for visible Person nodes
3. **Breadth-first lookahead**: For the currently expanded node, prefetch 1-hop neighbors of the top-5 most connected children
4. **Session warm-up**: On session start, if user has a persistent cache, prefetch updates for cached entities

**Prefetch budget**: Maximum 3 concurrent prefetch requests. Prefetch requests are lower priority than user-initiated requests. Cancel prefetch if user initiates a new action.

### 5.4 Relationship Filtering and Prioritization

Before relationships reach the rendering pipeline, they pass through a **filter stack**:

1. **Type filter** (user-controlled): Show/hide by CIDOC CRM relationship type. Default: all shown. Users toggle via the wrist menu filter panel.
2. **Importance filter** (automatic): Server computes an importance score per relationship based on:
   - Edge betweenness centrality (expensive — precomputed and cached)
   - Relationship type rarity (rare types are more informative)
   - User's exploration history (relationships connecting to previously visited nodes rank higher)
3. **Density filter** (automatic): When a node has >50 visible edges, automatically collapse the least important edges into aggregate "… and N more" indicators
4. **Depth filter** (user-controlled): Limit visible expansion depth (1-5 hops, default 3)

### 5.5 Query Optimization

Reduce the impact of slow SPARQL endpoints:

- **Query decomposition**: Break expensive multi-hop queries into sequential single-hop queries. First hop returns in 2s; subsequent hops load progressively.
- **COUNT queries first**: Before loading full neighbor data, run `SELECT (COUNT(*) as ?c) WHERE { <entity> ?p ?o }` to populate the completeness indicator. COUNT queries are typically 10-50× faster.
- **LIMIT/OFFSET**: All SPARQL queries include `LIMIT 50 OFFSET n` to prevent unbounded result sets
- **Server-side query queue**: Maximum 3 concurrent SPARQL queries to any single endpoint. Additional requests queued with priority ordering.

---

## 6. Implementation Sequence

### Phase 1: Foundation (Weeks 1-4)

**Goal**: Middle server + basic client-server communication. No visualization changes yet.

| Week | Task | Dependency | Parallelizable |
|---|---|---|---|
| 1-2 | Build middle server skeleton: REST API, SPARQL proxy, basic LRU cache | None | Yes — server team |
| 1-2 | Refactor Unity client to use HTTP/WebSocket instead of direct SPARQL | None | Yes — client team |
| 3 | Implement server-side pagination and COUNT pre-queries | Server skeleton | No |
| 3 | Implement client-side progressive loading (partial result rendering) | Client refactor | No |
| 4 | Integration testing: client ↔ server ↔ SPARQL endpoint | Both above | No |
| 4 | Implement SubjectFrame extensions (RelationshipSummary, visited set) | Client refactor | Yes |

**Milestone**: System works end-to-end through middle server. Performance is the same or slightly better than direct SPARQL (caching helps).

### Phase 2: Rendering Scale (Weeks 5-8)

**Goal**: GPU instancing, LOD, and culling to handle 2,000+ nodes at 72 FPS.

| Week | Task | Dependency | Parallelizable |
|---|---|---|---|
| 5 | Implement GPU instanced node rendering (replace individual GameObjects) | Phase 1 client | No |
| 5-6 | Implement 3-tier LOD system with cross-fade | Instanced rendering | No |
| 6 | Implement instanced edge rendering (procedural geometry shader) | Instanced rendering | Yes |
| 7 | Implement frustum culling + distance culling for instance buffer | LOD system | No |
| 7 | Implement text label budget (nearest-30 system) | LOD system | Yes |
| 8 | Performance profiling on Quest 3: find and fix bottlenecks | All above | No |
| 8 | Implement thermal management (adaptive quality) | Performance profiling | No |

**Milestone**: System renders 2,000 nodes at 72+ FPS on Quest 3 in both VR and passthrough mode.

### Phase 3: Visualization Modes (Weeks 9-12)

**Goal**: Four layout algorithms with smooth switching.

| Week | Task | Dependency | Parallelizable |
|---|---|---|---|
| 9 | Implement force-directed 3D layout (Barnes-Hut, GPU compute) | Phase 2 instancing | No |
| 9-10 | Implement hierarchical tree layout | Phase 2 instancing | Yes |
| 10-11 | Implement layout switching with animated transitions | At least 2 layouts | No |
| 11 | Implement temporal timeline layout | Phase 2 instancing | Yes |
| 11-12 | Implement semantic cluster layout (Louvain server-side) | Server + instancing | Yes |
| 12 | Implement hub node handling (top-K edges, ring menu) | Any layout | Yes |

**Milestone**: Users can switch between 4 layout modes. Hub nodes with 500+ edges are usable.

### Phase 4: UX Polish (Weeks 13-16)

**Goal**: Navigation aids, onboarding, completeness indicators.

| Week | Task | Dependency | Parallelizable |
|---|---|---|---|
| 13 | Implement minimap (wrist-mounted, RenderTexture) | Phase 2 | No |
| 13 | Implement breadcrumb trail | Phase 1 (visited set) | Yes |
| 14 | Implement completeness indicators (node-level, graph-level) | Server COUNT queries | No |
| 14 | Implement relationship filter panel (wrist menu) | Phase 1 (filter stack) | Yes |
| 15 | Implement onboarding tutorial | All core interactions | No |
| 15 | Implement history panel with session persistence | Breadcrumbs | Yes |
| 16 | Implement comparison mode (split view) | Layout + navigation | No |
| 16 | User testing with heritage scholars (3-5 participants) | All above | No |

**Milestone**: System is usable by non-technical scholars. Navigation aids prevent disorientation.

### Phase 5: Optimization and Hardening (Weeks 17-20)

**Goal**: Offline mode, advanced caching, stress testing.

| Week | Task | Dependency | Parallelizable |
|---|---|---|---|
| 17 | Implement persistent client cache + offline mode | Phase 1 cache | No |
| 17 | Implement predictive prefetching | Server + client cache | Yes |
| 18 | Implement server-side layout pre-computation | Server + layouts | No |
| 18 | Implement edge bundling for dense regions | Layouts | Yes |
| 19 | Stress testing: 5,000 nodes, 90-second endpoints, passthrough mode | All above | No |
| 19-20 | Performance optimization pass based on stress test results | Stress testing | No |
| 20 | Documentation and deployment guide | All | Yes |

**Milestone**: System handles 5,000 nodes on Quest 3 at 72 FPS. Offline mode works. Deployment documented.

### Dependency Graph Summary

```
Phase 1 (Server + Client Refactor)
  ├─→ Phase 2 (Rendering Scale) ─→ Phase 3 (Layouts) ─→ Phase 4 (UX) ─→ Phase 5 (Polish)
  └─→ Phase 4 (some UX tasks can start with Phase 2)
```

Phases 1 and 2 are critical path. Phases 3 and 4 have significant internal parallelism. Phase 5 is mostly sequential (depends on stress testing results).

### Risk Mitigation

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| Quest 3 cannot render 2,000 nodes at 72 FPS even with instancing | Low | High | Phase 2 includes profiling week. Fallback: aggressive LOD (show max 500 detailed nodes, rest as dots) |
| SPARQL endpoints too slow for interactive use even with caching | Medium | High | Server-side result caching + session warm-up. Worst case: pre-index common subgraphs nightly |
| Layout switching causes >2s freeze for large graphs | Medium | Medium | Compute layouts server-side; send precomputed positions. Client only animates transitions |
| Scholars find VR disorienting for extended use (>30 min) | Medium | Medium | Passthrough mode (see real world). Seated mode option. Session duration recommendations |
| Middle server adds deployment complexity for institutions | Low | Medium | Docker image with one-command setup. Fallback to direct SPARQL (current behavior) always available |
| Force-directed layout on XR2 Gen 2 GPU compute too slow | Low | Medium | Barnes-Hut reduces to O(n log n). For >2,000 nodes, compute server-side and stream positions |

---

## 7. Technical Specifications Summary

### Node Budget by Mode

| Mode | Max Detailed Nodes | Max Total Nodes | Max Edges | FPS Target |
|---|---|---|---|---|
| Full VR | 200 (Near LOD) | 3,000 | 8,000 | 72 |
| Passthrough MR | 150 (Near LOD) | 2,000 | 5,000 | 72 |
| Thermal throttled | 100 (Near LOD) | 1,500 | 3,000 | 72 |

### Memory Budget

| Component | Budget | Notes |
|---|---|---|
| Graph data (RAM) | 256 MB | ~2,500 SubjectFrames with full metadata |
| Instance buffers | 8 MB | 3,000 nodes × 48 bytes + 8,000 edges × 32 bytes |
| Textures + UI | 128 MB | Labels, icons, minimap RenderTexture |
| Unity runtime | 512 MB | Engine, physics, XR subsystem |
| Persistent cache | 200 MB | On-device storage, not RAM |
| **Total RAM** | **~900 MB** | Well within 4 GB app budget |

### Network Requirements

| Scenario | Bandwidth | Latency Tolerance |
|---|---|---|
| Normal exploration | < 1 Mbps | < 200ms to server |
| Bulk expansion (100+ nodes) | < 5 Mbps burst | < 500ms for first page |
| Offline mode | 0 | N/A (cached data only) |

---

## 8. Key Design Decisions and Justifications

1. **Middle server over direct SPARQL**: The 2-90s query latency is fundamentally incompatible with interactive VR. No amount of client-side optimization can hide a 90-second network request. The server absorbs this latency through caching and pagination.

2. **GPU instancing over individual GameObjects**: Unity GameObjects carry ~1 KB overhead each. At 3,000 nodes, that's 3 MB of overhead plus 3,000 draw calls. Instancing reduces this to 3 draw calls and 144 KB of instance data — a 20× improvement in both draw calls and memory.

3. **Four layout modes rather than one**: Heritage scholars have diverse exploration tasks. Forcing a single layout (e.g., force-directed) makes some tasks easy (cluster discovery) and others nearly impossible (temporal analysis). Letting users choose respects their domain expertise.

4. **Server-side layout computation**: Force-directed layout for 3,000 nodes requires ~100 iterations of O(n log n) computation. On the XR2 Gen 2 GPU, this takes ~800ms. On a server CPU/GPU, it takes ~100ms. Offloading eliminates the freeze when switching layouts.

5. **Aggressive pagination (20 per page)**: Small pages ensure each batch processes in <50ms on Quest 3, maintaining frame rate during progressive loading. Users see results within 200ms of expansion, even if the full result set takes 30 seconds.

6. **Completeness indicators everywhere**: The single biggest UX risk is scholars making incorrect conclusions because they don't realize they're seeing 10% of the data. Every filtered, paginated, or collapsed view must communicate what's hidden.
