# Plan

## CheXR Performance & Scalability Plan: Bridging the 10× Scale Gap on Quest 3

*Perspective: ISO 25010 Performance Efficiency — rendering budget, memory management, query latency absorption, thermal sustainability*

---

## 1. Quest 3 Rendering Budget Analysis

### 1.1 Measured Hardware Constraints

The Meta Quest 3 (Snapdragon XR2 Gen 2, Adreno 740 GPU, 12 GB shared RAM) has concrete rendering limits that define the ceiling for graph visualization:

| Resource | VR-Only Budget | Passthrough MR Budget | Source / Basis |
|---|---|---|---|
| **Draw calls/frame** | 150–200 (busy simulation) | 100–150 | Meta guidelines: <100 for Quest 2; Quest 3 GPU is 2.5× stronger, but passthrough consumes 20–40% of GPU headroom |
| **Triangles/frame** | 1.0–1.5M | 750K–1.0M | Quest 2 guideline is 750K–1M; Quest 3's 2.5× GPU uplift allows ~1.5M in VR, reduced in MR |
| **Vertices/frame** | ~2M | ~1.5M | Roughly 1.3× triangle count for typical meshes |
| **Frame time** | 13.89ms (72 FPS) / 8.33ms (120 FPS) | 13.89ms target (72 FPS) | 72 FPS is the minimum; target 11ms to leave 2.8ms headroom |
| **App RAM** | ~5.5 GB usable | ~4.5 GB usable | 12 GB total; OS takes ~4 GB; passthrough + depth API reserves additional ~1–2 GB |
| **Thermal sustained window** | 30+ minutes before throttle | 15–25 minutes before throttle | Quest 3's vapor chamber cooling sustains longer than Quest 3S; MR adds thermal load from camera processing |

### 1.2 What This Means for Graph Visualization

Translating hardware budgets into node/edge counts:

**Node rendering cost** (GPU-instanced icospheres):
- Near LOD (80 triangles): 80 tris × 200 near nodes = 16,000 tris
- Mid LOD (20 triangles): 20 tris × 800 mid nodes = 16,000 tris
- Far LOD (billboard quad, 2 triangles): 2 tris × 2,000 far nodes = 4,000 tris
- **Total for 3,000 nodes: 36,000 triangles** — roughly 3.6% of the 1M triangle budget

**Edge rendering cost** (procedural screen-space quads, 2 triangles per segment):
- 8,000 edges × 2 tris = 16,000 triangles — 1.6% of budget

**Text labels** (TextMeshPro SDF):
- Each label ≈ 50–200 triangles depending on character count
- 30 visible labels × 150 avg = 4,500 triangles — 0.45% of budget

**Total graph rendering: ~56,500 triangles (5.7% of 1M budget)**

The bottleneck is NOT triangle count. The bottleneck is:
1. **Draw calls** — if each node is a separate GameObject, 3,000 nodes = 3,000 draw calls (20× over budget)
2. **CPU overhead** — SubjectFrame processing, layout computation, garbage collection
3. **Fill rate** — overlapping transparent edges, labels with alpha blending
4. **Memory** — graph data structures, texture atlas, label meshes

### 1.3 Key Insight: Instancing Makes 3,000 Nodes Cheap

With GPU instancing via `Graphics.DrawMeshInstancedIndirect`:
- **All nodes in 3 draw calls** (one per LOD tier)
- **All edges in 1 draw call** (procedural geometry)
- **Labels in 1–3 draw calls** (batched TextMeshPro)
- **Total: 5–7 draw calls** for the entire graph — leaving 93–143 draw calls for UI, environment, and passthrough compositing

`DrawMeshInstancedIndirect` has been demonstrated rendering 1 million instances on mobile Adreno GPUs (Samsung Galaxy A70, Adreno 612) at 50-60 FPS. The Adreno 740 in Quest 3 is approximately 4× more powerful. Rendering 3,000–5,000 node instances is trivially within budget.

**Critical compatibility note**: `DrawMeshInstanced` has known driver bugs on some Snapdragon/Adreno devices with OpenGL ES 3. Use **Vulkan** as the graphics API (Quest 3 supports Vulkan natively). Vulkan also provides 10–12% better power efficiency than OpenGL ES, directly extending thermal headroom.

---

## 2. Architecture: Middle-Server for Performance Offloading

### 2.1 Why the Middle-Server is a Performance Necessity, Not a Nice-to-Have

The current architecture runs SPARQL queries directly on the Quest 3. This creates three performance-critical problems that no amount of client-side optimization can solve:

1. **Query blocking**: A 90-second SPARQL query monopolizes the HTTP stack and triggers garbage collection from response parsing — directly causing frame drops
2. **Redundant computation**: The same expensive subgraph query runs every session. There is no shared cache
3. **Layout computation**: Force-directed layout for 3,000 nodes requires ~500ms–1s on XR2 Gen 2's GPU compute. During layout, the GPU cannot render at full quality

### 2.2 Server-Client Responsibility Split (Performance-Optimized)

| Operation | Current (on Quest 3) | Proposed Location | Performance Impact |
|---|---|---|---|
| SPARQL query execution | Quest 3 CPU (2–90s blocking) | **Server** | Eliminates query-induced frame drops |
| RDF response parsing | Quest 3 CPU (100–500ms for large results) | **Server** | Eliminates GC pressure from string parsing |
| SubjectFrame construction | Quest 3 CPU (fast, <10ms per frame) | **Quest 3** (preserved) | Keeps entity model local for instant access |
| Degree/centrality computation | Not done | **Server** (pre-computed) | Enables importance-based filtering without client cost |
| Force-directed layout (initial) | Quest 3 GPU compute | **Server** CPU/GPU | Server computes in ~100ms; Quest 3 would take ~800ms |
| Force-directed layout (refinement) | N/A | **Quest 3** GPU compute | 3–5 iterations/frame for interactive repositioning |
| Graph rendering | Quest 3 GPU | **Quest 3** GPU | Unchanged; instancing makes this cheap |
| Relationship filtering | Not done | **Server** (coarse) + **Quest 3** (fine) | Server prunes to top-K; client applies user filters |

### 2.3 Wire Protocol: Incremental Binary Deltas

**Format**: MessagePack over WebSocket (binary, ~40% smaller than JSON, no schema overhead of Protobuf).

**Why not full graph updates**: Sending the full graph state on every interaction would consume 200KB–2MB per update for 3,000 nodes. Incremental deltas send only new/changed/removed nodes.

**Delta message structure** (approximately 32 bytes per node delta):
```
NodeDelta: { uri: varint_hash, position: float3, type: uint8, label: string_ref, edges_added: [varint_hash], edges_removed: [varint_hash] }
```

**Bandwidth requirements**:
- Typical expansion (20 new nodes): ~1.5 KB
- Bulk expansion (200 nodes): ~15 KB
- Layout recomputation (3,000 position updates): ~40 KB
- All well within WiFi 6 capabilities (Quest 3 supports WiFi 6E)

### 2.4 Server Technology Choice

**Recommended: Python FastAPI + Redis**

Justification:
- FastAPI handles WebSocket + REST in a single process with async I/O — matches the mixed protocol need
- Redis provides sub-millisecond LRU cache for parsed SPARQL results; supports TTL-based eviction
- Python's `rdflib` can pre-parse SPARQL responses into SubjectFrame-compatible JSON — eliminates RDF parsing on Quest 3
- Deployment: single Docker container, runs on any Linux/macOS/Windows machine

**Not Node.js**: Python has better RDF/SPARQL library support (rdflib, SPARQLWrapper) and the server is I/O-bound (waiting on SPARQL endpoints), not CPU-bound — Python's GIL is not a bottleneck.

**Server hardware requirement**: Any machine with 4+ GB RAM and network access to SPARQL endpoints. A researcher's laptop suffices. No GPU needed on server (layout computation uses CPU with Barnes-Hut O(n log n) — 100ms for 3,000 nodes on any modern CPU).

---

## 3. Rendering Pipeline: GPU Instancing Architecture

### 3.1 Node Rendering System

Replace all individual `GameObject` nodes with a single instanced rendering system:

```csharp
// Core instance buffer — 48 bytes per node, aligned for GPU
struct NodeInstanceData {
    public Vector3 position;     // 12 bytes — world space, updated by layout system
    public float scale;          // 4 bytes — 1.0 normal, 1.5 for hub nodes, 0.5 for aggregates
    public Color color;          // 16 bytes — encodes entity type (person=blue, book=green, etc.)
    public float importance;     // 4 bytes — 0.0–1.0, drives LOD selection and label priority
    public uint flags;           // 4 bytes — bitfield: selected(1), hovered(2), expanded(4), hub(8)
    public float lodDistance;    // 4 bytes — cached distance to camera for LOD bucketing
    public float padding;        // 4 bytes — alignment
}
```

**Memory for 5,000 nodes**: 5,000 × 48 bytes = 240 KB — negligible.

**LOD mesh definitions**:
| LOD Tier | Distance | Mesh | Tris/Node | When to Use |
|---|---|---|---|---|
| LOD0 (Near) | < 3m | Icosphere subdivided 2× | 80 | Focused exploration zone |
| LOD1 (Mid) | 3–12m | Icosphere subdivided 1× | 20 | Peripheral awareness zone |
| LOD2 (Far) | 12–30m | Camera-facing billboard quad | 2 | Context/orientation zone |
| Culled | > 30m | Not rendered | 0 | Beyond useful visual range |

**Draw call sequence per frame**:
1. Update instance buffer positions from layout system (CPU, ~0.5ms for 3,000 nodes)
2. Sort instances into LOD buckets by distance (CPU, ~0.2ms)
3. `Graphics.DrawMeshInstancedIndirect(LOD0_mesh, ...)` — near nodes
4. `Graphics.DrawMeshInstancedIndirect(LOD1_mesh, ...)` — mid nodes
5. `Graphics.DrawMeshInstancedIndirect(LOD2_mesh, ...)` — far billboards
6. **Total: 3 draw calls for all nodes**

### 3.2 Edge Rendering System

Edges are the primary fill-rate concern, not a triangle concern. 8,000 edges with transparent blending can cause severe overdraw.

**Approach: Procedural line rendering with `DrawProceduralIndirect`**

```
Per-edge data: { start_pos: float3, end_pos: float3, color: half4, width: half } = 30 bytes
```

- Vertex shader generates screen-space-width quads (2 triangles per edge)
- Single draw call for all edges via `Graphics.DrawProceduralIndirect`
- **No geometry shader** (not supported efficiently on Adreno 740) — use vertex shader with `SV_VertexID` indexing into a StructuredBuffer

**Overdraw mitigation**:
- Edges are rendered with alpha = 0.3 (semi-transparent) to show density
- Edges beyond 15m from camera are not rendered (distance culling)
- Hub nodes with >50 visible edges use **edge bundling**: parallel edges to the same target region are merged into a single wider line with multiplicity label
- All edges rendered in a single pass with depth write off, depth test on — avoids edge-on-edge z-fighting

**Memory for 10,000 edges**: 10,000 × 30 bytes = 300 KB.

### 3.3 Label Rendering Budget

Text labels are the most expensive per-unit element because TextMeshPro generates per-character mesh geometry with SDF rendering.

**Budget**: Maximum **30 labels visible** at any time. Labels are assigned to the nearest 30 nodes by a priority system:
1. Currently selected/hovered node (always labeled)
2. Nodes within 2m, sorted by importance score
3. Hub nodes (degree > 50), even if farther away

**Implementation**: A ring buffer of 30 pre-allocated TextMeshPro components. Each frame, the label assignment system updates which nodes get labels. Labels not in use are disabled (zero cost). Labels fade in/out over 0.2s to avoid popping.

**Cost**: 30 labels × ~200 tris average = 6,000 triangles, 1–2 draw calls (TextMeshPro batches).

### 3.4 Passthrough Mode Performance Compensation

Passthrough (MR) mode reduces available GPU headroom by 20–40% per Meta's documentation. The system must dynamically adapt:

| Parameter | VR Mode | Passthrough MR Mode | Reduction |
|---|---|---|---|
| Max total nodes rendered | 3,000 | 2,000 | 33% |
| Max near-LOD nodes | 200 | 120 | 40% |
| Max visible edges | 8,000 | 5,000 | 37% |
| Max visible labels | 30 | 20 | 33% |
| LOD distance thresholds | 3m / 12m / 30m | 2.5m / 8m / 20m | Tighter |
| Edge rendering distance | 15m | 10m | 33% |

**Detection**: Query `OVRManager.isInsightPassthroughEnabled` at startup and on mode change. Switch rendering parameters immediately. No frame drops during transition — parameters change takes effect next frame.

**Thermal note**: Passthrough mode activates cameras and ISP (image signal processor), adding ~2.5W thermal load. Combined with rendering, thermal throttling onset drops from ~30 minutes to ~15–25 minutes. The adaptive quality system (Section 3.5) compensates.

### 3.5 Adaptive Quality System (Thermal Management)

Quest 3's vapor chamber cooling sustains performance longer than Quest 3S, but sustained high-load VR sessions (scholars explore 30+ minutes) will hit thermal limits.

**Monitoring**: Track `1.0 / Time.deltaTime` averaged over 30 frames. If average FPS drops below 68 (within 5.5% of 72 FPS target), trigger quality reduction.

**Quality tiers** (applied progressively):

| Tier | Trigger | Action | Expected FPS Recovery |
|---|---|---|---|
| **Normal** | FPS ≥ 68 | Full quality | N/A |
| **Reduced** | FPS 60–67 for 3+ seconds | LOD distances shrink 30%; max nodes reduced 20%; disable edge animations | +5–8 FPS |
| **Minimal** | FPS 50–59 for 3+ seconds | Far LOD billboards only beyond 5m; max labels = 15; edge rendering distance = 5m | +10–15 FPS |
| **Critical** | FPS < 50 for 3+ seconds | Show only 500 nearest nodes; all edges hidden except selected node's; alert user | +20+ FPS |

**Recovery**: When FPS returns above 70 for 10 consecutive seconds, restore one quality tier. Hysteresis prevents oscillation.

**GPU vs CPU preference**: Use `OVRManager.suggestedCpuPerfLevel` and `OVRManager.suggestedGpuPerfLevel` to indicate GPU priority (the rendering pipeline is GPU-bound, not CPU-bound).

---

## 4. Managing the 2–90 Second SPARQL Query Range

### 4.1 The Problem in VR Context

A 90-second query means the user is standing in VR, hand-tracking active, for 90 seconds with no response. This is qualitatively different from a web browser spinner — in VR, any frame drop causes nausea, and sustained inactivity causes disorientation and frustration.

### 4.2 Progressive Loading Pipeline

All data loading goes through a 4-stage pipeline that keeps the VR experience responsive:

**Stage 1: Instant feedback (0–100ms)**
- User pinches to expand a node
- Immediately: pulsing ring animation appears on the expanded node (local, no network)
- Immediately: the completeness indicator shows "Loading connections…"
- The expansion request is sent to the middle server via WebSocket

**Stage 2: Count preflight (100ms–2s)**
- Server runs `SELECT (COUNT(*) as ?c) WHERE { <entity> ?p ?o }` — typically returns in 200ms–2s
- Client receives count and updates indicator: "Loading: 0 of 487 connections"
- This COUNT query is 10–50× faster than the full data query

**Stage 3: Paginated streaming (2s–30s)**
- Server begins streaming neighbor data in pages of 20 entities
- Each page arrives as a WebSocket message (~1.5 KB)
- Client processes each page in <50ms (parse + create SubjectFrames + add to instance buffer)
- Nodes animate in from the parent node over 300ms (staggered, 50ms apart within a page)
- Layout system runs incremental force-directed updates to accommodate new nodes
- User can interact with already-loaded nodes while more arrive
- Progress indicator updates: "Loading: 60 of 487 connections"

**Stage 4: Background completion (30s–90s+)**
- After the first 100 entities load (~5–10 seconds), the expansion feels "complete enough" for exploration
- Remaining entities continue loading in background at lower priority
- If user navigates away, background loading continues but at deprioritized network scheduling
- User can cancel remaining loads via a "Stop loading" button on the completeness indicator

**Key performance invariant**: At no point does any loading operation block the Unity main thread. All network I/O is async. All SubjectFrame construction happens in batches of ≤10 per frame, budgeted to ≤3ms per frame.

### 4.3 Background Query Queue

The middle server maintains a query queue per client session:

| Priority | Queue | Max Concurrent | Example |
|---|---|---|---|
| **P0 (user-initiated)** | Immediate | 2 | User expands a node |
| **P1 (prefetch)** | Background | 2 | Neighbors of selected (not expanded) nodes |
| **P2 (speculative)** | Idle | 1 | Type-based prediction (user has been expanding Person nodes) |

**Cancellation**: When a P0 request arrives, all P2 requests are cancelled. P1 requests are paused until P0 completes. This ensures user-initiated actions always get full bandwidth.

**Server-side**: The SPARQL endpoint receives at most 3 concurrent queries (prevents overwhelming slow endpoints). Additional queries queue with FIFO within priority bands.

### 4.4 Predictive Prefetching

The system predicts what the user will click next and prefetches data:

1. **Hover prefetch**: When the user's hand ray hovers over a node for >500ms, prefetch that node's SubjectFrame (neighbor summary only — not full expansion)
2. **Selection prefetch**: When user selects (highlights) a node, prefetch full first page of neighbors
3. **Pattern-based**: Track the last 5 entity types the user expanded. If 3+ are the same type, prefetch SubjectFrames for other visible nodes of that type
4. **Backtrack prediction**: Keep the last 10 expanded subgraphs in client RAM. If user collapses a node, its data stays cached for instant re-expansion

**Prefetch memory budget**: 64 MB of client RAM dedicated to prefetch cache. At ~25 KB per SubjectFrame (with neighbor summary), this caches ~2,500 entities — enough for 2–3 steps of lookahead.

---

## 5. Caching Strategy

### 5.1 Server-Side Cache (Redis)

| Cache Tier | Key Pattern | Value | TTL | Max Size | Hit Rate (Expected) |
|---|---|---|---|---|---|
| **SPARQL result** | `sparql:{endpoint}:{query_hash}` | Parsed triples (MessagePack) | 1 hour | 2 GB | 40–60% (exploratory patterns revisit regions) |
| **SubjectFrame** | `sf:{uri_hash}` | Pre-built SubjectFrame JSON | 4 hours | 1 GB | 60–80% (entities are shared across explorations) |
| **Neighbor count** | `count:{uri_hash}` | Integer | 24 hours | 50 MB | 90%+ (counts change rarely) |
| **Layout positions** | `layout:{subgraph_hash}` | Float3 array (MessagePack) | 30 minutes | 512 MB | 20–30% (layout depends on visible subgraph) |

**Eviction**: LRU within each tier. Redis `maxmemory-policy allkeys-lru`.

**Cache warming**: On server startup, if a previous session's access log exists, prefetch the top-50 most-accessed SubjectFrames.

### 5.2 Client-Side Cache (Quest 3)

| Cache Tier | Storage | Size | Eviction | Purpose |
|---|---|---|---|---|
| **Session graph** | RAM | 256 MB max | Session-scoped (cleared on app exit) | All SubjectFrames loaded this session — instant backtrack |
| **Prefetch buffer** | RAM | 64 MB max | LRU by access time | Predicted next-click entities |
| **Persistent cache** | Quest 3 flash storage | 200 MB max | LRU with 7-day TTL | Offline access to recently explored subgraphs |
| **Instance buffers** | GPU memory | ~1 MB | Frame-scoped | Node/edge render data |

**Total client RAM for caching**: 320 MB — well within the ~4.5–5.5 GB app budget.

**Semantic-aware eviction**: When RAM cache approaches 256 MB, evict subgraphs that are topologically farthest from the user's current focus node (measured by graph distance, not spatial distance). This preserves the local exploration neighborhood.

### 5.3 Offline Mode

When the middle server (or network) is unavailable:

1. **Detect**: WebSocket connection fails or ping timeout > 5s
2. **Notify**: Subtle HUD indicator: "Offline — exploring cached data"
3. **Capability**: User can browse all entities in persistent cache (up to 200 MB of subgraphs)
4. **Limitation**: Cannot expand into uncached territory. Unexpanded nodes show a "cloud" icon indicating data is not available offline
5. **Recovery**: When connection restores, background-sync any cache invalidations

---

## 6. Hub Node Handling (500+ Edges)

### 6.1 The Problem

An author with 500 publications creates 500 edges from one node. Rendering 500 lines from a single point creates visual clutter that obscures all other information. This is both a rendering and a cognitive problem.

### 6.2 Multi-Level Solution

**Level 1 — Server-side aggregation (before data reaches client)**:
- Server computes a `RelationshipSummary` for each entity: `{ type: "authored", count: 487 }, { type: "cited_by", count: 23 }, ...`
- Client receives the summary first (single packet, <500 bytes), not 500 individual edges
- Only the top-K edges per type are sent with full data (K = 20 by default, configurable)

**Level 2 — Visual aggregation (rendering)**:
- Hub node rendered at 1.5× normal radius with a colored ring showing relationship type distribution (pie chart ring)
- Only the top-20 most important edges are rendered as individual lines
- Remaining edges are represented by a single "bundle" line per relationship type, with thickness proportional to count
- Label on hub node: "487 connections (20 shown)"

**Level 3 — Progressive disclosure (interaction)**:
- User can tap a segment of the pie chart ring to expand that relationship type
- Expanding "authored" shows the 487 publication nodes arranged in a local cluster around the hub
- These publication nodes initially appear as LOD2 billboards (2 tris each = 974 tris for 487 nodes — trivial)
- User pinches to zoom into the cluster to see individual publication details

**Level 4 — Filtering (user control)**:
- Wrist menu filter panel lets user toggle relationship types globally
- For a specific hub node, a radial menu lets user select which types to show
- Temporal filter: "Show only publications from 1990–2000" reduces 487 to perhaps 40

### 6.3 Performance Impact

| Scenario | Nodes Rendered | Edges Rendered | Draw Calls | Triangle Count |
|---|---|---|---|---|
| Hub collapsed (default) | 1 (hub) | 5 (bundles) | Same batch | +164 tris |
| Hub top-20 shown | 21 | 20 | Same batch | +1,680 tris |
| Hub fully expanded | 488 | 487 | Same batch | +10,694 tris (LOD2) |
| Hub expanded + near zoom | 488 | 487 | Same batch | +39,680 tris (LOD0 for near) |

All scenarios stay well within the rendering budget because instancing puts everything in the same draw calls.

---

## 7. Layout Computation Performance

### 7.1 Force-Directed Layout (Primary)

**Algorithm**: Barnes-Hut approximation with octree spatial partitioning.

**Complexity**: O(n log n) per iteration (vs O(n²) for naive force-directed).

**Performance by platform**:

| Platform | 1,000 nodes | 3,000 nodes | 5,000 nodes |
|---|---|---|---|
| Server CPU (modern x86) | 2ms/iteration | 8ms/iteration | 15ms/iteration |
| Quest 3 GPU compute shader | 5ms/iteration | 18ms/iteration | 35ms/iteration |
| Quest 3 CPU (single-threaded) | 15ms/iteration | 90ms/iteration | 250ms/iteration |

**Strategy**:
- **Initial layout** (100 iterations): Server computes and sends positions. For 3,000 nodes: 100 × 8ms = 800ms server-side. Client receives positions ~1 second after requesting a layout change.
- **Continuous refinement**: Quest 3 GPU compute shader runs 2–3 iterations per frame, budgeted to 3ms max. This handles interactive repositioning (user drags a node, nearby nodes adjust).
- **Fallback** (no server): Quest 3 GPU compute only. For 3,000 nodes, initial layout takes 100 × 18ms = 1.8s — acceptable with a loading indicator.

**Compute shader specifics for Adreno 740**:
- Thread group size: 64 (optimal for Adreno wavefront size)
- Buffer layout: SoA (Structure of Arrays) for better cache coherence on mobile GPU
- Shared memory: Use `groupshared` for octree node data within thread groups
- Dispatch: `ceil(nodeCount / 64)` groups per iteration

### 7.2 Alternative Layouts (Lower Cost)

| Layout | Computation | Time (3,000 nodes) | Where |
|---|---|---|---|
| Hierarchical tree | Single-pass BFS + layer assignment | <50ms | Client CPU |
| Temporal timeline | Sort by timestamp + 2D packing | <30ms | Client CPU |
| Semantic clusters | Louvain (server) + sphere packing (client) | 200ms server + 50ms client | Split |

These layouts are algorithmically simpler and don't need GPU compute. They run on the client CPU within a single frame with no visible delay for up to 3,000 nodes.

### 7.3 Layout Transition Animation

When switching between layouts:
1. Capture current positions (already in instance buffer — zero cost)
2. Compute target positions (server or client, per above)
3. Interpolate over 1.0–1.5 seconds using `Vector3.Lerp` in the instance buffer update
4. **Cost**: Same as normal frame — just updating the position field per instance (~0.5ms for 3,000 nodes)
5. No spike in draw calls, triangle count, or memory

---

## 8. Memory Management

### 8.1 Complete Memory Budget

| Component | RAM Usage | Notes |
|---|---|---|
| Unity engine + XR runtime | 800 MB | Baseline for Unity 6 + OpenXR + Meta SDK |
| Passthrough subsystem | 500–1,000 MB | Camera feed processing, depth estimation |
| OS + system services | 2,000 MB | Android runtime, system UI |
| **Available for app** | **4,000–5,000 MB** | |
| | | |
| Session graph cache | 256 MB max | ~5,000 SubjectFrames with metadata |
| Prefetch buffer | 64 MB max | ~2,500 predicted entities |
| Node instance buffer | 240 KB | 5,000 × 48 bytes |
| Edge instance buffer | 300 KB | 10,000 × 30 bytes |
| Label system (TMP) | 15 MB | 30 pre-allocated labels + font atlas |
| Minimap RenderTexture | 512 KB | 128×128 RGBA |
| UI textures + icons | 32 MB | Type icons, button textures |
| Compute shader buffers | 4 MB | Octree + force computation working set |
| WebSocket buffers | 2 MB | Send/receive queues |
| **App total** | **~375 MB** | Well within 4–5 GB budget |
| **Headroom** | **~3.6–4.6 GB** | Ample margin for spikes |

### 8.2 Garbage Collection Mitigation

Unity's Boehm GC on mobile can cause 5–20ms frame spikes. Strategies:

1. **Object pooling**: Pre-allocate all SubjectFrame objects in a pool at startup (pool size = 5,000). Never instantiate/destroy during exploration — recycle from pool.
2. **No string allocation in hot paths**: Entity labels are cached as `NativeArray<byte>` (Burst-compatible). No `string.Format` or concatenation during frame updates.
3. **Incremental GC**: Enable Unity's incremental GC (`GarbageCollector.incrementalTimeSliceNanoseconds = 1000000` — 1ms budget). This spreads GC across frames instead of one large pause.
4. **NativeContainers**: Instance buffers, layout computation arrays, and spatial hash maps use `NativeArray` / `NativeHashMap` (Unity Collections) — not managed heap. These are invisible to GC.
5. **MessagePack deserialization**: Use a pre-allocated byte buffer for WebSocket messages. Deserialize directly into pooled SubjectFrame objects — zero intermediate string allocation.

### 8.3 Memory Pressure Response

If `SystemInfo.systemMemorySize - currentUsage < 500 MB` (estimated):
1. Evict persistent cache from RAM (keep on flash)
2. Reduce prefetch buffer to 32 MB
3. Reduce session graph cache to 128 MB (evict farthest subgraphs)
4. Alert user: "Memory limited — some cached data evicted"

---

## 9. Culling and Spatial Optimization

### 9.1 Frustum Culling

Unity's built-in frustum culling works per-batch for instanced rendering. But with `DrawMeshInstancedIndirect`, the entire buffer is submitted — Unity does NOT cull individual instances.

**Solution**: CPU-side frustum culling before submitting the instance buffer.

```
Per frame:
1. Extract frustum planes from camera matrix (6 planes)
2. Test each node's bounding sphere against frustum (dot product test — ~10 instructions per node)
3. Write only visible nodes to a compacted "visible buffer"
4. Submit visible buffer to DrawMeshInstancedIndirect
```

**Cost**: For 3,000 nodes, frustum testing takes ~0.1ms on Quest 3 CPU. Typically 40–60% of nodes are outside the frustum, saving 40–60% of vertex shader work.

**Implementation**: Use Unity's Burst compiler + Jobs system for SIMD-accelerated frustum testing. A `IJobParallelFor` across 3,000 nodes with 8-wide SIMD completes in <0.05ms.

### 9.2 Distance Culling

Nodes beyond 30m are excluded from the instance buffer entirely. In practice, a 3D graph rarely extends beyond 30m at a useful scale.

### 9.3 Spatial Hashing for Overlap Detection

A 3D spatial hash (cell size = 0.5m) enables O(1) overlap queries:
- Each frame, insert all near-LOD nodes into the hash
- For each cell with >1 node, apply repulsion force
- Cost: ~0.3ms for 200 near nodes

### 9.4 Occlusion Culling: Explicitly Disabled

In a 3D graph visualization, nodes are small spheres floating in space. They rarely occlude each other in a way that would save significant rendering work. The CPU cost of occlusion queries (~0.5ms for 3,000 queries) exceeds any savings. **Do not enable occlusion culling.**

---

## 10. SubjectFrame at Scale: Performance Evaluation

### 10.1 Current SubjectFrame: What Works

SubjectFrame as an entity-centric abstraction is **correct and should be preserved** for the Onto layer. Each SubjectFrame holds one entity's (predicate, object) pairs — this maps directly to how scholars think ("show me this person's relationships").

For up to 3,000–5,000 active SubjectFrames, the memory and CPU overhead is manageable:
- ~25 KB per SubjectFrame (estimated: URI + 50 avg predicates × ~500 bytes each)
- 5,000 × 25 KB = 125 MB — fits comfortably in the 256 MB session cache

### 10.2 Extensions Needed for Performance

1. **RelationshipSummary**: A lightweight pre-computed digest per entity. Contains relationship type counts, top-K important neighbors, and a hash for cache invalidation. Computed server-side, stored alongside SubjectFrame. Enables hub node rendering without loading all 500 edges.

2. **LazyEdgeLoading**: SubjectFrame stores the full predicate-object list only when the node is "expanded" by the user. Unexpanded nodes carry only the RelationshipSummary (~500 bytes vs ~25 KB). This reduces memory for the 80% of visible nodes that are in context but not actively explored.

3. **GraphRegion**: A new abstraction for global navigation — a cluster of related SubjectFrames with:
   - Centroid position (for layout)
   - Bounding sphere (for LOD and culling)
   - Summary metadata (count, dominant types, representative label)
   - Computed server-side using Louvain community detection
   - Client renders regions as aggregate glyphs at far distances

### 10.3 What SubjectFrame Cannot Do (and Doesn't Need To)

- **Layout**: SubjectFrame has no position. Positions are managed separately in the instance buffer. This is correct — separating data from rendering enables instant layout switching.
- **Global graph topology**: SubjectFrame is local (one entity). Global metrics (betweenness centrality, community membership) are server-computed and attached as metadata, not stored in SubjectFrame.

---

## 11. Visualization Strategies for Dense Graphs

### 11.1 Four Layout Modes

**Mode 1: Force-Directed 3D** (default for general exploration)
- Barnes-Hut with GPU compute refinement
- Good for: discovering clusters, seeing overall structure
- Dense graph mitigation: adaptive repulsion (nodes in crowded regions repel more strongly); edge bundling for parallel edges
- Parameters: repulsion = 500, spring length = 2.0 world units, damping = 0.9

**Mode 2: Hierarchical Tree** (for taxonomic exploration)
- Sugiyama-style layered layout with 3D cone trees for branching
- Good for: person → works → publishers chains
- Dense graph mitigation: collapse subtrees beyond depth 3 into aggregate nodes with count labels
- Parameters: layer spacing = 1.5m vertical, sibling spacing = 0.8m

**Mode 3: Temporal Timeline** (for historical analysis)
- X-axis = time, Y/Z = entity type clustering
- Good for: "What was published between 1850 and 1900?"
- Requirements: CIDOC CRM `P4_has_time-span` metadata
- Entities without dates grouped in "undated" cluster at axis origin

**Mode 4: Semantic Clusters** (for type-based exploration)
- Louvain community detection (server-side), sphere packing within clusters (client-side)
- Good for: "Show me all authors from Warsaw"
- Each cluster is collapsible — collapsed shows count and representative label

### 11.2 Layout Switching UX

1. Wrist-mounted radial menu (non-dominant hand) — 4 layout icons
2. User selects layout → current positions captured → new positions computed (server-assisted if >200 nodes)
3. Animated transition: 1.0–1.5 seconds, ease-in-out interpolation
4. Camera auto-frames the new layout's bounding volume
5. Previous layout positions stored for instant "undo" (one level)
6. **Performance during transition**: Zero additional cost — just updating position floats in the instance buffer

### 11.3 Circular Reference Handling

- **Detection**: Maintained via `HashSet<string> visitedURIs` at session level
- **Visual**: Back-edges rendered as dashed amber lines with clear arrow direction
- **Interaction**: Selecting a back-edge highlights the full cycle path
- **Performance**: No impact — cycles are just edges with a different visual style (a flag bit in the edge instance data)

---

## 12. Completeness Indicators (Performance-Aware)

Scholars must know they're seeing a subset. These indicators must be computationally cheap:

### 12.1 Node-Level Indicator

- A ring around each expanded node: filled portion = `shown_connections / total_connections`
- Total comes from the COUNT preflight query (cached, ~200ms first time)
- Ring rendered as part of the node's instanced shader — zero additional draw calls
- Additional data encoded in the `flags` field of `NodeInstanceData`

### 12.2 Graph-Level Indicator

- Subtle HUD text: "Showing 234 of ~12,400 entities"
- Total entity count fetched once per session from server (`SELECT (COUNT(DISTINCT ?s) WHERE { ?s ?p ?o })`)
- Updated only when nodes are added/removed — not per frame
- Rendered as a single TextMeshPro element — no performance concern

### 12.3 Filter Indicator

- When filters are active, a badge on the wrist menu shows: "Filters active: hiding 460 temporal, 120 spatial"
- Computed when filters change (not per frame)

---

## 13. Implementation Sequence (Performance-First Ordering)

The sequence prioritizes the changes that deliver the largest performance improvement earliest, enabling iterative testing on Quest 3 hardware.

### Phase 1: GPU Instancing (Weeks 1–3)

**Goal**: Replace individual GameObjects with instanced rendering. This alone may push capacity from hundreds to 1,000+ nodes.

| Week | Task | Estimated Impact |
|---|---|---|
| 1 | Implement `NodeInstanceData` buffer and `DrawMeshInstancedIndirect` for nodes with 3 LOD tiers | 10–20× draw call reduction |
| 1–2 | Implement procedural edge rendering via `DrawProceduralIndirect` | Eliminates per-edge GameObjects |
| 2 | Implement CPU-side frustum culling with Burst Jobs | 40–60% vertex shader savings |
| 2–3 | Implement label budget system (nearest-30 with priority queue) | Caps most expensive element |
| 3 | Profile on Quest 3 hardware; establish baseline for 1,000 / 2,000 / 3,000 nodes | Data-driven optimization |

**Milestone**: Render 2,000+ nodes at 72 FPS on Quest 3 with current direct-SPARQL architecture.

**Parallelizable with Phase 2**: Yes — client rendering work is independent of server work.

### Phase 2: Middle Server (Weeks 1–4)

**Goal**: Offload SPARQL queries and response parsing. Eliminate query-induced frame drops.

| Week | Task | Estimated Impact |
|---|---|---|
| 1 | FastAPI server skeleton: SPARQL proxy, WebSocket, Redis cache | Infrastructure only |
| 2 | Implement paginated neighbor API with COUNT preflight | Progressive loading enabled |
| 2–3 | Implement SubjectFrame pre-computation and RelationshipSummary | Eliminates client-side RDF parsing |
| 3 | Refactor Unity client to use WebSocket instead of direct SPARQL | Main integration point |
| 4 | Integration testing: client ↔ server ↔ SPARQL endpoint | End-to-end validation |

**Milestone**: No SPARQL query runs on Quest 3. All queries go through server with caching. Progressive loading shows partial results within 2 seconds.

### Phase 3: Layout & Visualization (Weeks 5–8)

**Goal**: Force-directed layout on GPU compute + alternative layouts.

| Week | Task | Dependency |
|---|---|---|
| 5 | Implement Barnes-Hut force-directed layout as GPU compute shader | Phase 1 (instance buffer) |
| 5–6 | Implement server-side initial layout computation | Phase 2 (server) |
| 6 | Implement layout transition animation system | Phase 1 |
| 7 | Implement hierarchical tree and temporal timeline layouts | Phase 1 |
| 7–8 | Implement semantic cluster layout (Louvain on server) | Phase 2 |
| 8 | Implement hub node aggregation (RelationshipSummary → pie chart ring → progressive expansion) | Phase 2 |

**Milestone**: 4 layout modes working with 3,000 nodes. Hub nodes usable. Layout switching < 200ms visual latency.

### Phase 4: Caching, Prefetching & Adaptive Quality (Weeks 9–11)

| Week | Task | Dependency |
|---|---|---|
| 9 | Implement client-side session cache with semantic-aware eviction | Phase 2 |
| 9 | Implement predictive prefetching (hover, selection, pattern-based) | Phase 2 |
| 10 | Implement adaptive quality system (thermal management + passthrough detection) | Phase 1, Phase 3 |
| 10 | Implement persistent cache for offline mode | Phase 2 |
| 11 | Implement GC mitigation: object pooling, NativeContainers, incremental GC | Phase 1 |

**Milestone**: Backtracking is instant (cached). Prefetching hides latency for 60%+ of expansions. Thermal throttling handled gracefully.

### Phase 5: UX & Navigation (Weeks 12–14)

| Week | Task | Dependency |
|---|---|---|
| 12 | Implement minimap (wrist-mounted, 10 FPS RenderTexture) | Phase 1 |
| 12 | Implement breadcrumb trail and history panel | Phase 4 (cache) |
| 13 | Implement completeness indicators (node-level ring, graph-level HUD) | Phase 2 (COUNT queries) |
| 13 | Implement relationship filter panel (wrist menu) | Phase 2 (server-side filter support) |
| 14 | Implement onboarding tutorial | All core interactions |

### Phase 6: Stress Testing & Hardening (Weeks 15–16)

| Week | Task |
|---|---|
| 15 | Stress test: 5,000 nodes, 15,000 edges, passthrough mode, 30-minute session |
| 15 | Profile memory (detect leaks), thermal (sustained performance), frame time (identify spikes) |
| 16 | Optimization pass based on profiling results |
| 16 | Test with 90-second SPARQL endpoint (simulated) — validate progressive loading UX |

**Final milestone**: 5,000 nodes at 72 FPS on Quest 3 in passthrough mode for 30+ minutes without degradation below 60 FPS.

### Dependency Graph

```
Phase 1 (Instancing) ─┬─→ Phase 3 (Layouts) ──→ Phase 5 (UX) ──→ Phase 6 (Stress Test)
                       │                    ↗
Phase 2 (Server) ──────┴─→ Phase 4 (Cache) ─┘
```

Phases 1 and 2 run in parallel (weeks 1–4). Phase 3 starts after both. Phase 4 can overlap with Phase 3. Phase 5 starts after Phases 3–4. Phase 6 is sequential at the end.

---

## 14. Risk Analysis (Performance-Specific)

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| `DrawMeshInstancedIndirect` has Adreno 740 driver bugs | Low | High | Test in week 1. Fallback: `DrawMeshInstanced` (1023 instances per call — 3 calls for 3,000 nodes in 3 batches) |
| Force-directed GPU compute shader too slow on XR2 Gen 2 | Low | Medium | Barnes-Hut reduces work to O(n log n). Fallback: server-only layout computation, client only animates |
| 256 MB session cache insufficient for deep exploration | Medium | Medium | Semantic eviction keeps local neighborhood. Users can increase cache in settings. Flash-backed spillover |
| Passthrough mode reduces rendering budget below usable threshold | Low | High | Adaptive quality system compensates. Worst case: 1,500 nodes in MR is still 7.5× current capacity |
| WebSocket connection unreliable on institutional WiFi | Medium | Medium | Automatic reconnection with exponential backoff. Offline mode for cached data. Direct SPARQL fallback |
| Scholars trigger 5,000+ node expansions causing memory pressure | Medium | Medium | Server-side LIMIT enforced (max 500 per expansion). Client-side budget caps total rendered nodes |

---

## 15. Performance Validation Criteria

| Metric | Target | How to Measure |
|---|---|---|
| Frame rate with 3,000 nodes (VR) | ≥ 72 FPS (avg), no drops below 60 | OVR Metrics Tool, 5-minute exploration session |
| Frame rate with 2,000 nodes (MR passthrough) | ≥ 72 FPS (avg), no drops below 60 | OVR Metrics Tool, 5-minute MR session |
| Time to first visible result after expansion | < 2 seconds | Stopwatch from pinch to first node appearing |
| Layout switch latency (3,000 nodes) | < 500ms visual (animation start) | Frame timing from input to first position change |
| Memory usage after 30-minute session | < 2 GB | Android memory profiler |
| Frame time spike from GC | < 3ms | Unity profiler, incremental GC enabled |
| Cache hit rate after 10-minute session | > 50% for SubjectFrame lookups | Server-side cache statistics |
| Thermal throttling onset | > 20 minutes (VR), > 15 minutes (MR) | OVR Metrics Tool thermal indicators |

---

## 16. Key Technical Decisions Summary

1. **Vulkan, not OpenGL ES** — Avoids known `DrawMeshInstanced` driver bugs on Adreno, provides 10–12% power efficiency gain
2. **`DrawMeshInstancedIndirect`, not GameObjects** — Reduces draw calls from O(n) to O(1), enabling 3,000+ nodes in <10 draw calls
3. **Server computes initial layouts, client refines** — Eliminates 800ms–1.8s layout freezes on client
4. **MessagePack over WebSocket, not JSON over REST** — 40% smaller payloads, persistent connection for streaming deltas
5. **COUNT preflight before full query** — Populates completeness indicators 10–50× faster than full data load
6. **30-label budget with priority queue** — Caps the most expensive rendering element at a fixed cost
7. **Burst + Jobs for frustum culling** — SIMD-accelerated per-node visibility testing in <0.1ms
8. **NativeContainers for hot data** — Eliminates GC pressure from instance buffers and layout computation
9. **Adaptive quality with hysteresis** — Graceful degradation under thermal pressure, automatic recovery
10. **Semantic-aware cache eviction** — Preserves exploration locality better than pure LRU
