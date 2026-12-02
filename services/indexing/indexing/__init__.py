# 2026-12-02 W17-A
# Incremental document indexing pipeline over claim documents + policy wordings.
# Text extraction → chunk → embedding (sentence-transformers, CPU) → pgvector target.
# Also emits regex-extracted entities to kg_entity_staging for W17-B graph loader.
