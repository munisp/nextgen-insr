"""Fraud-ring graph integration (Neo4j-backed).

2026-11-30 (W2-D): this package was renamed from `neo4j/` to `fraud_graph/`
because a top-level package named `neo4j` SHADOWED the real `neo4j` python
driver on sys.path — every `from neo4j import GraphDatabase` inside the
repo resolved to this package instead of the driver, so the driver was
never actually importable from any repo code path.
"""
