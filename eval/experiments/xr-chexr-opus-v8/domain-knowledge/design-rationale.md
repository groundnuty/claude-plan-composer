# CheXR: Design Rationale for Scaling Semantic Data Visualization in VR

*This document captures the reasoning behind architectural decisions and known challenges in scaling an XR knowledge graph explorer for cultural heritage data. It explains WHY the current design works the way it does, WHERE it breaks down, and WHAT the team would do differently.*

---

## 1. The Core Problem: Dense Ontology Explosion

The system visualizes CIDOC CRM (cultural heritage) ontology data — a library database of persons of interest, books, relations, authors, publishers, and their interconnections. Unlike sparse scientific graphs (e.g., protein interaction networks), cultural heritage ontologies are **extremely dense**: every entity has many typed relationships (authored, published_by, related_to, temporal_overlap, spatial_proximity), and expanding a single node by a few steps produces an "explosion" of connected nodes that overwhelms the visualization.

The fundamental tension: the data IS densely connected (that's the point — scholars want to see relationships), but the VR hardware and human cognition both have limits. A Quest 3 headset can render perhaps hundreds of nodes before frame rate drops. The ontology database contains thousands to millions of entities. The plan must bridge a 10-100× gap between what the hardware can show and what the data contains.

**Concrete numbers**: The system has been tested with thousands of nodes but **degrades at hundreds of nodes** — a 10× gap between tested scale and usable scale. SPARQL query response times range from 2 to 90 seconds depending on the endpoint, creating a 45× variation that any architecture must absorb.

## 2. The Four-Layer Pipeline: Legacy Decisions and Future Direction

The current architecture uses a four-layer pipeline: SPARQL → RDF → Onto → XR.

- **SPARQL layer**: Client communicates with SPARQL endpoints, handles query transport and response serialization
- **RDF layer**: Basic abstractions (URI, Literal, Blank nodes, namespaces) — the raw data model
- **Onto layer**: SubjectFrame abstraction — transforms raw RDF triples into an object model centered on individual entities. Each SubjectFrame represents one RDF subject with its (predicate, object) pairs, directly feeding graph visualization
- **XR layer**: Unity-based rendering with OpenXR for Quest 3, including hand tracking and passthrough (mixed reality) support

**Why this decomposition**: The pipeline is legacy from the initial prototype. The RDF and Onto layers should be preserved (they model the data correctly), but the architecture needs additional layers — particularly between the data source and the Unity client.

**The SubjectFrame choice was arbitrary**: It "seemed optimal" but the team acknowledges it might not be. SubjectFrame works well for entity-centric exploration (click a person → see their books, publishers, dates) but may struggle with:
- Highly connected hub nodes (an author with 500 publications creates 500 edges from one node)
- Circular references (author A cites author B who cites author A)
- Cross-type relationships (spatio-temporal connections that don't fit the subject-predicate-object model neatly)

**Key redesign insight**: If starting over, the team would introduce a **middle-server with API** between the SPARQL endpoints and the Unity client. Currently, the Unity app queries SPARQL directly, which means:
- Every query runs on the Quest 3's limited hardware
- No server-side caching — the same expensive query runs every time
- No pre-processing or filtering before data reaches the client
- No shared cache between multiple VR users
- The 2-90 second query latency hits the user directly

A middle-server would handle caching, pagination, pre-computation of common subgraphs, and relationship prioritization — offloading the most expensive operations from the Quest 3.

## 3. The dotNetRDF Rejection

The prototype initially planned to use dotNetRDF (a mature .NET RDF library) for handling semantic data within Unity. This was abandoned for two reasons:

1. **Documentation quality**: Limited and difficult to use — the team spent significant effort understanding the library's semantics for basic operations
2. **Data explosion**: dotNetRDF's abstraction model couldn't handle the optimization needed when the data volume exploded. The library's general-purpose design meant it couldn't be tuned for the specific access patterns of real-time VR visualization

The replacement is a custom, dedicated solution that transforms RDF triples into an object model optimized for interactive graph exploration. This trades library maintainability (dotNetRDF is maintained by a community) for performance and control.

## 4. Visualization: An Open Problem

**There is no good 3D graph visualization tool for VR.** This is not a solved problem. The team's assessment:

- 2D graph visualization is well-studied (D3.js, Cytoscape, Gephi) but doesn't translate to 3D VR
- Existing XR semantic data visualization is limited to "proof of concepts on very limited materials, usually non-reproducible"
- No established best practice for which layout algorithm works for dense ontologies in VR

The ideal solution: **users should choose the visualization method**. Different exploration tasks benefit from different layouts:
- Force-directed: good for discovering clusters, bad for dense graphs (overlapping)
- Hierarchical: good for taxonomies (person → works → publishers), bad for cross-cutting relationships
- Semantic clustering: group nodes by type or relationship, collapse until the user expands
- Timeline: arrange entities along a temporal axis for historical exploration
- Geographic: arrange entities in 3D space based on spatial metadata

The plan should propose multiple visualization strategies rather than picking one, and address how to switch between them without losing context.

## 5. Target Users: Scholars, Not Engineers

The target users are **heritage scholars — librarians, historians, archivists**. They have:
- **High domain knowledge**: They understand CIDOC CRM structure, know what relationships mean, can interpret complex provenance chains
- **Low technical skill**: They don't understand SPARQL syntax, don't know what an ontology "class" is in the technical sense, and shouldn't need to
- **Exploration-first mindset**: They want to browse, discover connections, follow trails of relationships — not execute pre-planned queries

This means:
- The interface must prioritize **discoverability** over power-user efficiency
- Query construction must be **implicit** (click to expand, filter by relationship type) not explicit (write SPARQL)
- Error states (slow query, missing data, circular reference) must be handled **gracefully** — a loading spinner, not a stack trace
- The system must work for users who have never used VR before — onboarding matters

## 6. Performance Constraints: Quest 3 Standalone

The Meta Quest 3 is a standalone VR headset with significant hardware limitations compared to PC VR:
- **CPU/GPU**: Mobile Snapdragon XR2 Gen 2 — powerful for mobile, weak compared to PC GPUs
- **RAM**: 12 GB shared between system and application
- **Display**: Must maintain 72-120 FPS for comfortable VR (frame drops cause nausea)
- **Thermal**: Sustained computation causes thermal throttling
- **Passthrough**: Mixed reality (passthrough) mode is more resource-intensive than full VR but is required for the use case (users need to see their physical environment while exploring data)

The plan must account for:
- **Rendering budget**: Hundreds of 3D nodes with edges at 72+ FPS on mobile GPU
- **Memory budget**: Graph data + textures + Unity overhead must fit in shared 12 GB
- **Thermal budget**: Sustained use (scholars explore for 30+ minutes) means the app will hit thermal throttling
- **Network**: Quest 3 connects via WiFi — SPARQL queries traverse the network, adding latency to the 2-90 second endpoint response time

## 7. Open Questions and Honest Limitations

**How do you make a dense graph "understandable"?** This is fundamentally a human-computer interaction research question, not just an engineering problem. Showing 1000 nodes with 5000 edges in 3D space is technically possible; making it useful for a historian searching for publication patterns is a different challenge entirely. The plan should address information hierarchy, progressive disclosure, and semantic zooming.

**How do you cache effectively when the query space is unbounded?** A cultural heritage database has millions of entities. Pre-caching is impractical. The plan needs a caching strategy that works for exploratory use patterns (follow relationship chains, backtrack, branch).

**How do you handle endpoints with 90-second response times in real-time VR?** The user is standing in VR, hand-tracking active, frame rate must be maintained. A 90-second query blocks the experience. Progressive loading (show partial results while query completes) or predictive prefetching (guess what the user will click next) are needed but non-trivial.

**What happens when the user gets lost?** In a dense 3D graph, users can lose orientation — they don't know where they are relative to where they started, what they've already explored, or how to get back. The plan should address navigation aids (breadcrumbs, minimap, history trail, bookmarks).

**Is SubjectFrame the right abstraction at scale?** It works for small graphs but may not scale. Alternatives to evaluate: property graphs (Neo4j model), hypergraph representations, or a hybrid where SubjectFrame handles local context and a different structure handles global navigation.

**How do you validate that the visualization is correct?** If the system shows 50 relationships for an author but the database has 500, the user doesn't know they're seeing 10%. The plan should address completeness indicators — showing the user what fraction of an entity's relationships are currently visible.
