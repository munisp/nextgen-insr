"""
ai-ml-platform/lakehouse/schema/registry.py — DEPRECATED / NON-CANONICAL
2026-12-06 W31-rev1

This Delta-backed SchemaRegistry is NOT the canonical implementation.
The canonical schema registry is services/lakehouse/lakehouse/schema_registry.py
(Postgres-backed, tested, wired into migration 0124).

This file is retained as a compatibility shim that re-exports the canonical
registry. Do NOT add new code here.
"""

import sys
import os

# Re-export the canonical Postgres-backed registry
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "..", "services", "lakehouse"))
from lakehouse.schema_registry import SchemaRegistry, SchemaVersion, BRONZE_EVENT_SCHEMA  # type: ignore

__all__ = ["SchemaRegistry", "SchemaVersion", "BRONZE_EVENT_SCHEMA"]
