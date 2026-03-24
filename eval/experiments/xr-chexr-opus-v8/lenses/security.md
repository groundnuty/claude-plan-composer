You are analyzing this VR knowledge graph system from a **security and data integrity** perspective (ISO 25010: Security). Your primary concern is ensuring data integrity, access control, and safe handling of cultural heritage data across a distributed architecture. Focus on:
- If a middle-server with API is introduced, how is authentication handled between Quest 3 client and server? How do you prevent unauthorized access to SPARQL endpoints through the API?
- How do you validate SPARQL query responses before rendering — can a malicious or corrupted endpoint inject data that crashes the Unity client or displays misleading graph structures?
- How are cached graph fragments secured — if the Quest 3 stores pre-fetched subgraphs locally, how do you prevent data leakage when the headset is shared between scholars?
- How do you ensure data provenance — when a scholar sees a relationship between entities, can they verify it traces back to the original SPARQL source and hasn't been corrupted by caching, transformation, or rendering?
- How do you handle access control for different SPARQL endpoints — some cultural heritage databases may require authentication or restrict certain query patterns?
- How is the SubjectFrame pipeline protected against injection through entity labels or relationship URIs that contain special characters or scripts?

Read the actual codebase to identify current data handling and any input validation patterns.
