# Plan

## Critical Review: CheXR Knowledge Graph Visualization Scaling for Quest 3

*Adversarial analysis of the proposed 10× scaling plan for dense CIDOC CRM ontology visualization in VR*

---

## 0. Executive Summary of Concerns

The baseline plan proposes scaling from hundreds to thousands of nodes on Quest 3 via a middle-server, GPU instancing, four layout algorithms, and a 20-week implementation. **This review identifies seven critical risks that could make the plan fail**, ranging from physically impossible rendering claims to fundamental UX mismatches. The core argument: **the real problem is data density, not rendering capacity**, and the plan invests disproportionately in rendering optimization while underinvesting in the semantic filtering that would actually make the system usable.

---

## 1. Can Quest 3 Actually Render Thousands of Nodes at 72 FPS?

### 1.1 What the Benchmarks Actually Show

The baseline plan claims 3,000 nodes at 72 FPS in full VR and 2,000 in passthrough mode. Let's verify against real hardware data:

- **Draw call budget**: Meta's developer documentation does not publish a fixed draw call limit — it varies with pipeline state changes. However, community experience and Meta's own analysis tool suggest **100-200 draw calls** as a practical ceiling for complex scenes at 72 FPS. The baseline plan's GPU instancing approach (3 draw calls for nodes + 1 for edges) is sound and stays well within this.
- **Triangle budget**: Meta's guidance suggests **1-2 million triangles per frame** as a practical limit. At 3,000 nodes × 80 triangles (near LOD) = 240K triangles for nodes. Edges at 2 triangles × 8,000 = 16K. **This fits comfortably** — the triangle budget is not the bottleneck.
- **Passthrough overhead**: Recent research (arxiv:2509.18929) quantifies Quest 3 MR overhead at **20-40% GPU budget reduction**, with thermal throttling occurring after 5-10 minutes of sustained MR compositing at 720p30. The baseline plan's claim of 2,000 nodes in passthrough mode may be achievable in short bursts but **will degrade under sustained use** (the exact usage pattern of heritage scholars exploring for 30+ minutes).

### 1.2 The Real Bottleneck: Not Triangles, But Everything Else

The baseline plan correctly identifies GPU instancing as the path to rendering thousands of nodes. **But rendering geometry is the easy part.** The actual bottlenecks at scale are:

1. **Text rendering**: The plan limits to 30 TextMeshPro labels — but heritage scholars need to READ node labels to understand what they're looking at. A graph of 2,000 nodes where you can only read 30 labels is functionally a graph of 30 nodes with 1,970 decorative dots. **The label budget, not the triangle budget, determines usable scale.**

2. **Edge rendering at density**: 8,000 edges rendered as geometry-shader-generated quads is technically possible, but **visual readability collapses** long before you hit the GPU limit. At 500+ edges from a hub node, individual edges become indistinguishable regardless of rendering technique. The literature consistently describes this as the "hairball problem" — it's a cognition limit, not a GPU limit.

3. **Compute shaders on Adreno 740**: The plan proposes GPU compute shaders for force-directed layout. Unity's compute shader support on mobile remains fragile — known rendering bugs exist on Adreno 740 specifically (documented in Unity Issue Tracker). The plan should have a **CPU fallback path** for layout computation, not assume compute shaders will work reliably.

4. **Thermal throttling**: The Snapdragon XR2 Gen 2 operates in a 4-6W thermal envelope. Sustained force-directed layout computation + instanced rendering + passthrough compositing will hit thermal limits within 15-20 minutes. The baseline plan mentions thermal management but underestimates how aggressive the throttling is — real-world reports show **30-50% performance cliffs** once throttling engages.

### 1.3 Verdict: Rendering Thousands is Possible, But Useless Without Semantic Filtering

**The 3,000-node rendering claim is technically achievable for simple geometries with instancing.** But a 3,000-node graph where you can only read 30 labels and edges form an unreadable hairball is not "handling" 3,000 nodes — it's rendering 3,000 colored dots. The plan should reframe the goal: **the system needs to render 200-500 semantically important nodes at full detail, while maintaining awareness of 3,000+ nodes in the broader graph.** This is a filtering problem, not a rendering problem.

**Recommendation**: Cap the "detailed rendering" target at 500 nodes (realistic for interactive VR with readable labels and distinguishable edges). Invest the saved rendering budget into richer per-node information display. The remaining nodes exist as aggregated clusters, not individual geometries.

---

## 2. The Middle-Server Dependency: A Solution That Creates New Problems

### 2.1 Network Dependency in Practice

The middle-server is the correct architectural choice — running SPARQL queries on the Quest 3 is fundamentally wrong. But the plan underestimates the operational implications:

- **Conference demos**: Heritage scholars present at conferences, libraries, and archives. Many of these venues have captive portals, firewalls blocking WebSocket connections, or no reliable WiFi. The plan mentions "direct SPARQL fallback" but this is the exact thing that doesn't work at scale — it's not a graceful degradation, it's a complete reversion to the broken architecture.
- **Library basements**: Cultural heritage collections are often in basements, restricted-access rooms, and archives with poor connectivity. A system that requires WiFi to a middle-server is a system that doesn't work where scholars actually need it.
- **Deployment complexity**: "Docker container on a researcher's laptop" sounds simple, but heritage scholars (by the plan's own admission) have low technical skill. Who installs Docker? Who ensures the container is running? Who configures the network? **The server is a deployment tax on every demo and every new institutional adoption.**

### 2.2 The Offline Mode Is Too Weak

The plan proposes 200 MB persistent cache and "last N subgraphs." This is inadequate for real offline use:

- A scholar preparing for an archive visit should be able to **pre-load an entire dataset** (or a large relevant subset) for offline exploration. 200 MB stores ~2,500 SubjectFrames per the memory budget — but a scholar exploring a publishing network might need 10,000+ entities.
- The "session export/import" feature is mentioned in one line but would be the single most valuable offline feature. It deserves a full design, not an afterthought.

### 2.3 Recommendation: Design for Offline-First, Server-Enhanced

Invert the architecture assumption: **the system must work fully offline with pre-loaded data.** The middle-server is an enhancement that provides fresh data, caching, and preprocessing — not a requirement for basic operation.

Concrete changes:
- **Pre-session data packs**: Scholars (or IT support) can prepare a dataset bundle (SQLite or flat file) that contains a pre-crawled subgraph. Load this onto the Quest 3 via USB or local download. Target: 500 MB packs covering 10,000-50,000 entities.
- **Server-optional architecture**: The client queries local data store first, server second. Server provides incremental updates, not the primary data path.
- **Zero-configuration server**: If a server is available, discover it via mDNS/Bonjour on the local network. No URL configuration needed. Scholar walks into a room with the server running and the Quest 3 finds it automatically.

---

## 3. Layout Switching: Feasibility at Scale

### 3.1 The Multi-Second Freeze Problem

The baseline plan claims layout switching for 1,000 nodes takes ~200ms server-side or ~800ms client-side. **These numbers are optimistic and misleading:**

- **Force-directed layout** at 1,000 nodes with Barnes-Hut: 100 iterations × O(n log n) per iteration. On a server CPU, this might take 200ms. But 100 iterations of Barnes-Hut on 1,000 nodes does NOT produce a stable, readable layout — the literature shows convergence typically requires 500-1,000 iterations for graphs with high clustering coefficients (exactly the CIDOC CRM case). Realistic server computation: **1-3 seconds**.
- **Client-side on XR2 Gen 2**: Force-directed layout on a mobile CPU is 5-10× slower than server. For 1,000 nodes: **2-8 seconds**. GPU compute shaders could help, but Adreno 740 compute shader reliability is questionable (see §1.2.3).
- **The animation is not free**: Interpolating 1,000 node positions over 1.5 seconds means updating 1,000 transform positions per frame for ~108 frames (at 72 FPS). With the instanced rendering approach, this means updating the compute buffer every frame — which is efficient, but the visual result of 1,000 nodes simultaneously moving is **disorienting**, especially in VR where spatial stability is critical for comfort.

### 3.2 Different Layouts Need Different Data

The plan treats layout switching as a position-recalculation problem. It's actually a **data-restructuring problem**:

- **Force-directed** needs: adjacency list, node positions, edge weights. All relationships are equal.
- **Hierarchical** needs: a root node, parent-child relationships, hierarchy direction. This requires choosing which CIDOC CRM predicates define the hierarchy — different for "person → works" vs. "institution → members."
- **Timeline** needs: temporal metadata (`P4_has_time-span`). The plan acknowledges entities without temporal data go to an "undated" region — but in practice, **a large fraction of CIDOC CRM entities lack temporal metadata**, making the timeline view sparse and misleading.
- **Semantic clusters** need: pre-computed community detection (Louvain). This is a server-side computation that takes significant time for 1,000+ nodes and must be cached.

**Each layout mode effectively requires different data to be fetched and preprocessed.** Switching from force-directed to timeline isn't just moving nodes — it's discovering which nodes even have temporal data, fetching it if not already loaded, handling the mismatch, and presenting a fundamentally different view. Realistic switching time for a "cold" layout (data not pre-fetched): **5-30 seconds** including server round-trip.

### 3.3 Recommendation: Start with Two Layouts, Not Four

Building four layout algorithms is a 4-week effort (Phase 3 in the baseline plan). Building four **good, usable, tested** layout algorithms with proper data handling, edge cases, and interaction patterns is more like 4 months.

**Implement two layouts first:**
1. **Force-directed** (general exploration) — this is the default and most flexible
2. **Semantic clusters** (type-based grouping) — this maps directly to CIDOC CRM classes and gives scholars the most natural entry point

Add hierarchical and timeline as Phase 5+ if the first two prove valuable. Each layout should be behind a strategy interface so new ones can be added without architectural changes.

---

## 4. Is VR the Right Medium?

### 4.1 The Hard Question the Plan Doesn't Ask

The target users are heritage scholars with low technical skill. The system requires:
- Putting on a VR headset
- Hand tracking (which fails in some lighting conditions)
- 3D spatial navigation (a learned skill)
- Understanding nodes and edges in 3D space
- Extended use sessions (30+ minutes) with potential motion sickness

A 2D web interface (using Cytoscape.js, D3.js, or Gephi) would:
- Work on any laptop or tablet scholars already own
- Require zero hardware setup
- Support keyboard/mouse interaction scholars already know
- Handle thousands of nodes with well-tested 2D visualization libraries
- Allow easy screenshot, copy-paste, and integration with writing workflows
- Cost 90% less to develop and maintain

### 4.2 When VR Adds Value (and When It Doesn't)

VR adds value in precisely two scenarios for knowledge graph exploration:

1. **Spatial memory**: 3D spatial layout helps users remember where entities are in the graph, leveraging human spatial memory. This is validated in the literature (Frontiers in VR, 2023) — but only for graphs users explore repeatedly, not for one-time exploration.
2. **Immersive focus**: VR removes distractions and forces engagement with the data. For scholars who want deep exploration sessions, this is genuinely valuable.

VR does NOT add value for:
- Quick lookups ("who published this book?")
- Comparison tasks (much easier side-by-side on a monitor)
- Collaborative review (screen sharing is trivial; VR sharing is not)
- Data export and integration with other tools

### 4.3 Recommendation: Don't Kill VR, But Build the Web Interface First

**The middle-server API enables both interfaces.** If the API is well-designed (REST + WebSocket as proposed), building a 2D web client takes 2-4 weeks with existing libraries (Cytoscape.js for graph rendering, React for UI). This:
- Provides immediate value to scholars while the VR interface is refined
- Validates the data model and API design before committing to expensive VR features
- Serves as a fallback for scenarios where VR is impractical
- Makes the project useful even if the VR component is never fully polished

**Phase 0 (before the current Phase 1)**: Build a basic 2D web client against the middle-server API. Use this to validate the data model, API design, and scholar interaction patterns. Feed those learnings into the VR interface design.

---

## 5. The Data Density Problem: Filtering > Rendering

### 5.1 CIDOC CRM's Structural Density

CIDOC CRM is not just "dense" — it's structurally redundant. The model uses event-based relationships: a person doesn't directly "author" a book — instead, a "Creation Event" links to the person (via `P14_carried_out_by`), the book (via `P94_has_created`), and a time-span (via `P4_has_time-span`). This means:

- A single "authored by" relationship in human terms requires **3+ RDF triples and 2+ intermediate entities** in CIDOC CRM
- Expanding one node by one hop in CIDOC CRM produces roughly **3× more entities** than the same expansion in a simpler ontology
- Many of these intermediate entities (Events, Time-Spans, Appellations) are **structurally necessary but informationally redundant** for visualization

### 5.2 The Plan Underinvests in Data Preprocessing

The baseline plan mentions "relationship ranking" and "importance scoring" but treats them as server-side optimizations, not as the core solution. **This is backwards.** The single highest-impact improvement is not GPU instancing or LOD — it's a **CIDOC CRM-aware semantic compaction layer** that:

1. **Collapses event intermediaries**: Replace `Person → Creation Event → Book` with `Person → authored → Book`, preserving the event URI for provenance but removing it from the visual graph
2. **Deduplicates symmetric relationships**: CIDOC CRM often encodes the same relationship in both directions. Detect and merge these.
3. **Ranks relationship importance**: Not all predicates are equal. `P14_carried_out_by` (authorship) is vastly more interesting to scholars than `P2_has_type` (classification). Build a configurable importance ranking per predicate.
4. **Aggregates high-frequency patterns**: If an author has 500 publications, don't create 500 edges — create one "authored (500)" super-edge that expands on demand.

### 5.3 Quantifying the Impact

If CIDOC CRM structural overhead creates a 3× entity inflation, then the real "thousands of nodes" target becomes:
- **Raw CIDOC CRM**: 3,000 entities in the graph
- **After semantic compaction**: 1,000 meaningful entities
- **After importance filtering** (show top relationships): 300-500 visible entities
- **Rendering target**: 300-500 nodes — well within Quest 3's comfortable rendering range WITHOUT aggressive GPU optimization

**This means semantic compaction alone could reduce the rendering challenge by 6-10×** — more than the entire GPU instancing and LOD optimization combined.

### 5.4 Recommendation: Invest Phase 1 in Semantic Compaction

Move the CIDOC CRM-aware compaction layer from "nice to have" to the core of the architecture. This belongs in the middle-server:

```
SPARQL Endpoint → [Server: Query → Compact → Rank → Cache → API] → [Quest 3: Render]
```

The compaction rules should be:
- Configurable per ontology (CIDOC CRM rules built-in, extensible for other ontologies)
- Reversible (user can "expand" a compacted relationship to see the full event chain)
- Transparent (UI shows "this relationship was simplified from 3 triples")

---

## 6. SubjectFrame: Keep It, Don't Redesign It

### 6.1 The Redesign Temptation

The design rationale document notes SubjectFrame "seemed optimal but might not be." The baseline plan proposes extending it with RelationshipSummary and GraphRegion. **This is the right instinct but risks scope creep.**

### 6.2 Why SubjectFrame is Good Enough

SubjectFrame's entity-centric model (one subject → its predicate-object pairs) is the natural fit for:
- CIDOC CRM's subject-centric structure
- The primary user task (click an entity, see its relationships)
- The progressive loading model (load one SubjectFrame at a time)
- The caching model (cache by entity URI)

The claimed weaknesses (hub nodes, circular references, cross-type relationships) are **all solvable without changing SubjectFrame**:
- Hub nodes: Paginate the predicate-object list within a SubjectFrame (already proposed)
- Circular references: Track visited URIs at the session level (already proposed)
- Cross-type relationships: Add metadata to edges, not a new data model

### 6.3 Recommendation: Extend, Don't Replace

The two extensions worth building:
1. **RelationshipSummary** on SubjectFrame: Precomputed counts by predicate type. Cheap to implement, high value for UI.
2. **CompactedRelationship**: A field indicating this SubjectFrame relationship was semantically compacted from multiple triples, with a reference to the full expansion.

Skip GraphRegion until after Phase 3. The clustering-based navigation it enables is valuable but requires the semantic cluster layout to be working first.

---

## 7. What Makes This Attempt Different from Failed Proof-of-Concepts?

### 7.1 The Prior Art Problem

The design rationale honestly states that prior XR semantic visualization produced "proof of concepts on very limited materials, usually non-reproducible." The baseline plan doesn't address what's different this time.

### 7.2 What Could Make It Different

Three specific advances:
1. **Quest 3 hardware**: The XR2 Gen 2 is genuinely 2-3× more capable than Quest 2 (Adreno 740 vs 650). This doesn't solve the problem, but it moves the feasibility threshold.
2. **GPU instancing maturity**: Unity's instanced rendering path for mobile VR is significantly more reliable in Unity 6.0 than in prior versions. This enables the "thousands of dots" rendering that previous attempts couldn't achieve.
3. **Middle-server architecture**: Previous proof-of-concepts ran everything on the headset. Offloading data processing to a server is the key architectural difference — it decouples data scale from rendering scale.

### 7.3 What Will Probably Still Fail

1. **Extended use sessions**: VR headsets are uncomfortable for 30+ minute scholarly research sessions. No amount of software optimization changes this hardware constraint. The plan should explicitly support short (15-minute) focused exploration sessions, not assume scholars will live in VR.
2. **Hand tracking reliability**: Hand tracking fails with certain skin tones, lighting conditions, and hand positions. For heritage scholars working in variable lighting (archive reading rooms, conference halls), this is a real problem. **The plan must support controller input as a primary fallback**, not just hand tracking.
3. **Onboarding friction**: Even with a 3-5 minute tutorial, the gap between "never used VR" and "productively exploring a knowledge graph in VR" is significant. Plan for 3-5 failed/frustrating first sessions before a scholar becomes comfortable.

### 7.4 Recommendation: Define Success Criteria Before Building

The plan needs measurable success criteria:
- **Minimum**: A heritage scholar can find a specific entity and explore its 2-hop neighborhood within 5 minutes of putting on the headset (after onboarding)
- **Target**: A scholar can complete a research task (e.g., "identify all collaborators of author X who also published in city Y") faster in VR than with a SPARQL query builder
- **Stretch**: A scholar discovers a previously unknown connection that they would not have found via 2D tools

Without these criteria, the project is another proof-of-concept, regardless of how many nodes it renders.

---

## 8. Revised Architecture Recommendation

Based on the above analysis, here is the recommended architecture that addresses the critical risks:

### 8.1 Three-Tier with Offline-First Design

```
[Data Packs (SQLite)]  ←→  [Quest 3 Client]  ←→  [Middle Server]  ←→  [SPARQL Endpoints]
        (offline)              (always works)        (when available)      (slow, unreliable)
```

### 8.2 Component Responsibilities

**Middle Server** (when available):
- SPARQL query execution and caching
- **CIDOC CRM semantic compaction** (the highest-value server-side feature)
- Relationship importance scoring
- Community detection for clustering layout
- Data pack generation for offline use

**Quest 3 Client** (always works):
- SubjectFrame model with RelationshipSummary extension
- Local SQLite data store (pre-loaded packs + server-synced cache)
- GPU-instanced rendering (target: 500 detailed nodes, 2,000 aggregated)
- Two layout algorithms (force-directed + semantic clusters)
- Progressive loading from local store or server

**Web Client** (parallel development):
- 2D graph visualization via Cytoscape.js
- Same API as VR client
- Serves as testing tool, fallback, and accessibility option

### 8.3 Revised Implementation Sequence

| Phase | Weeks | Focus | Risk Addressed |
|-------|-------|-------|----------------|
| 0 | 1-3 | Middle server API + CIDOC CRM compaction layer | Data density (§5) |
| 0b | 2-4 | Basic 2D web client for validation | VR-only risk (§4) |
| 1 | 3-6 | Quest 3 client ↔ server communication + local cache | Network dependency (§2) |
| 2 | 7-10 | GPU instanced rendering + LOD (target: 500 detailed) | Rendering (§1) |
| 3 | 11-14 | Force-directed + semantic cluster layouts | Layout switching (§3) |
| 4 | 15-18 | UX: onboarding, navigation aids, completeness indicators | Usability (§7) |
| 5 | 19-22 | Offline data packs, additional layouts, stress testing | Offline use (§2) |

**Key changes from baseline:**
- Phase 0 added: semantic compaction and web client (highest-impact, lowest-risk work)
- Layout count reduced from 4 to 2 in initial delivery
- Rendering target reduced from 3,000 to 500 detailed + 2,000 aggregated
- Offline-first design throughout, not as a Phase 5 afterthought
- Web client developed in parallel for validation and fallback

---

## 9. Risk Matrix (Revised)

| Risk | Probability | Impact | Baseline Plan Mitigation | This Review's Mitigation |
|------|------------|--------|--------------------------|--------------------------|
| Quest 3 can't render 3,000 readable nodes | **High** | High | "Aggressive LOD fallback" | Redefine target: 500 detailed + aggregation |
| Passthrough mode thermal throttling at 30min | **High** | Medium | "Adaptive quality" | Short session design (15min); passthrough optional |
| Server unavailable at demo/archive | **High** | High | "Direct SPARQL fallback" | Offline-first with data packs |
| Layout switching freezes for 1,000 nodes | **Medium** | Medium | "Server-side computation" | Two layouts, not four; pre-compute both |
| Scholars can't use VR effectively | **Medium** | High | "Tutorial + contextual tips" | Web client as primary; VR as power mode |
| CIDOC CRM density overwhelms any visualization | **High** | High | "Relationship filtering" | **Semantic compaction as core feature** |
| Compute shaders fail on Adreno 740 | **Medium** | Medium | None | CPU fallback for all GPU compute paths |
| Hand tracking unreliable in archive lighting | **Medium** | Medium | None | Controller input as primary fallback |

---

## 10. Specific Technical Challenges the Baseline Plan Glosses Over

### 10.1 WebSocket Connection Stability on Quest 3

Quest 3's WiFi implementation has known issues with WebSocket connection drops during sleep/wake cycles and when the headset enters standby mode (which happens when the user lifts it off their face — common during research when scholars want to take notes). The server communication layer needs:
- Automatic reconnection with exponential backoff
- Request queue that persists across disconnections
- Optimistic local updates that reconcile with server state on reconnect

### 10.2 Unity 6.0 OpenXR on Quest 3

The baseline plan assumes Unity 6.0 + OpenXR. In practice:
- Unity 6.0's OpenXR support for Quest 3 passthrough requires the Meta XR SDK, which has its own versioning and compatibility matrix
- Compute buffer updates every frame (for instanced rendering) need to be profiled carefully — buffer upload bandwidth on mobile Vulkan is limited
- Single-pass stereo instancing (required for acceptable VR performance) has specific shader requirements that constrain what the instanced node shader can do

### 10.3 SPARQL Endpoint Variability

The plan assumes SPARQL endpoints return consistent, well-formed results. In practice:
- Different CIDOC CRM endpoints use different class hierarchies and property sets
- Some endpoints limit query complexity (no subqueries, limited OPTIONAL clauses)
- Character encoding varies (UTF-8, ISO-8859-1, mixed)
- The same entity may have different URIs across endpoints (no consistent identity)

The middle-server needs an **endpoint adapter layer** that normalizes responses, not just a SPARQL proxy.

---

## 11. What to Cut If Time Is Short

If the 22-week plan needs to shrink to 12 weeks:

1. **Keep**: Semantic compaction layer (highest impact per effort)
2. **Keep**: Middle-server with caching and pagination
3. **Keep**: GPU instanced rendering (500-node target)
4. **Keep**: Force-directed layout only
5. **Cut**: Hierarchical, timeline, geographic layouts (add later)
6. **Cut**: Minimap (nice-to-have, not essential)
7. **Cut**: Comparison mode (advanced feature)
8. **Cut**: Predictive prefetching (simple LRU cache is sufficient initially)
9. **Defer**: Web client (build after VR client proves the API)
10. **Defer**: Offline data packs (serve from local server initially)

---

## 12. Conclusion

The baseline plan is competent engineering but makes a fundamental strategic error: it treats CheXR's scaling problem as primarily a rendering challenge ("how do we draw 3,000 nodes?") when it is primarily a data challenge ("how do we show scholars the 200 most important entities in a graph of 50,000?").

**The three highest-impact interventions are:**

1. **CIDOC CRM semantic compaction** — reduces the visible graph 3-10× before rendering touches it
2. **Offline-first architecture with data packs** — eliminates the #1 deployment barrier (network dependency)
3. **Realistic rendering targets** (500 detailed, not 3,000) — with the freed GPU budget invested in richer per-node information display

The VR component adds genuine value for immersive exploration, but the system's utility should not depend on VR — a parallel 2D web interface ensures the project is useful even if the VR experience proves impractical for daily scholarly work.

---

## Sources

- [Meta Quest Developer Performance Guidelines](https://developers.meta.com/horizon/documentation/unity/unity-perf/)
- [Draw Call Cost Analysis for Meta Quest](https://developers.meta.com/horizon/documentation/unity/po-draw-call-analysis/)
- [XR2 Gen 2 GPU Performance (UploadVR)](https://www.uploadvr.com/snapdragon-xr2-gen-2/)
- [Native Mixed Reality Compositing on Meta Quest 3 (arxiv:2509.18929)](https://arxiv.org/html/2509.18929v1)
- [Visualization and Exploration of Linked Data Using VR (Oxford Academic, 2024)](https://academic.oup.com/database/article/doi/10.1093/database/baae008/7613396)
- [3D Graph Data Visualization in AR (Frontiers in VR, 2023)](https://www.frontiersin.org/journals/virtual-reality/articles/10.3389/frvir.2023.1155628/full)
- [Knowledge Graphs in Practice: Users, Challenges, Visualization (arxiv:2304.01311)](https://arxiv.org/abs/2304.01311)
- [GraphWaGu: GPU Powered Large Scale Graph Layout](https://stevepetruzza.io/pubs/graphwagu-2022.pdf)
- [Unity GPU Instancing Documentation](https://docs.unity3d.com/Manual/GPUInstancing.html)
- [Unity Single Pass Stereo Rendering for Meta Quest](https://developers.meta.com/horizon/documentation/unity/unity-single-pass/)
- [CIDOC CRM Knowledge Graph Construction (MDPI, 2024)](https://www.mdpi.com/2076-3417/15/22/12063)
- [Meta Quest 3 Community Performance Discussions](https://communityforums.atmeta.com/t5/Oculus-Quest-2-and-Quest/1000k-triangles-per-frame-Quest-or-Quest-2-What-is-the/td-p/845257)
