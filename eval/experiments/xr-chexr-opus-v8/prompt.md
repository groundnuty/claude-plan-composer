## TASK: Scale CheXR Knowledge Graph Visualization for Dense Ontologies in VR

**System**: CheXR is a Unity 6.0/OpenXR application for exploring semantic knowledge graphs (RDF/SPARQL) in immersive VR on Meta Quest 3. It currently visualizes CIDOC CRM cultural heritage data — library databases containing persons, books, relations, authors, publishers, and their interconnections.

**Current Architecture**: A 4-layer pipeline (SPARQL → RDF → Onto → XR) with SubjectFrame as the central abstraction. The Unity client queries SPARQL endpoints directly. Prefetching is implemented. dotNetRDF was replaced with a custom solution for performance. ~2,700 lines of custom C#.

**The Problem**: The data space is very dense — nodes "explode" within a few steps of expansion. The system degrades at **hundreds of nodes** but needs to handle **thousands**. SPARQL query response times range from 2 to 90 seconds. The current architecture has no intermediary between the SPARQL endpoint and the Quest 3 client — every query and its processing runs on the headset's limited hardware.

**Target Users**: Heritage scholars — librarians, historians, archivists. High domain knowledge (they understand CIDOC CRM relationships), low technical skill (they shouldn't need to understand SPARQL, RDF, or ontology classes).

### Constraints

1. **Scale to thousands of nodes** — The system must handle graphs 10× larger than current capacity while maintaining 72+ FPS on Quest 3. Nodes will have many typed relationships (spatio-temporal, authorship, provenance, citation) that all need to be visualizable.

2. **Explorative interaction** — Users must be able to explore, query, compare, and filter data intuitively. The system must support different types of relationship visualization (spatio-temporal, hierarchical, citation networks). Users should be able to choose visualization methods.

3. **Quest 3 standalone** — All rendering and interaction must run on Meta Quest 3 (Snapdragon XR2 Gen 2, 12GB RAM, mobile GPU). Passthrough (mixed reality) mode must be supported despite higher resource cost. No PC tethering.

4. **SPARQL endpoint compatibility** — Must work with existing CIDOC CRM endpoints. Query response times vary 2-90 seconds. The plan must handle slow endpoints gracefully without blocking the VR experience.

5. **Preserve pipeline layers** — The RDF and Onto (SubjectFrame) layers should be preserved. Additional layers may be added (the team suggests a middle-server with API). The plan should evaluate whether SubjectFrame is still the right abstraction at scale.

### Deliverable

A comprehensive improvement plan covering:
- **Architecture redesign**: How to bridge the 10× scale gap. Middle-server architecture? Client-side optimization? Both? What goes where?
- **Visualization strategy**: Multiple layout algorithms for dense 3D graphs. How users switch between them. How to handle overlapping nodes, hub nodes with 500+ edges, circular references
- **Performance optimization**: Level-of-detail, culling, instancing, progressive loading, caching strategy for the 2-90s query range
- **User experience**: Onboarding for non-technical scholars. Navigation in dense 3D space. Breadcrumbs, minimap, history. Completeness indicators (showing users what fraction of relationships is visible)
- **Data management**: Caching, pagination, prefetching, offline-first for expensive queries. How to filter and prioritize relationships before they reach the rendering pipeline
- **Implementation sequence**: What to build first, dependencies, what can be parallelized
