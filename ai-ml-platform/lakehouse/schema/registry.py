"""
ai-ml-platform/lakehouse/schema/registry.py — Schema Registry for lakehouse.
2026-12-03 W31

Provides: schema registration, versioned schema storage, compatibility checking,
and bronze consumer schema validation.

Schemas are stored as JSON in the lakehouse schema_registry Delta table
(backed by OpenDAL/S3) and cached in memory for fast validation.
"""

from __future__ import annotations

import json
import logging
import os
from dataclasses import dataclass, asdict
from datetime import datetime, timezone
from typing import Dict, List, Optional, Any

import pandas as pd

try:
    from deltalake import DeltaTable, write_deltalake
    DELTA_AVAILABLE = True
except ImportError:
    DELTA_AVAILABLE = False

try:
    import opendal
    OPENDAL_AVAILABLE = True
except ImportError:
    OPENDAL_AVAILABLE = False

logger = logging.getLogger("lakehouse.schema_registry")


# ── OpenDAL helper (mirrors tigerbeetle_connector.py) ───────────────────────

def _get_operator():
    if not OPENDAL_AVAILABLE:
        raise RuntimeError("opendal Python package not installed")
    scheme = os.getenv("OPENDAL_SCHEME", "s3")
    if scheme == "memory":
        return opendal.Operator("memory")
    if scheme == "fs":
        root = os.getenv("OPENDAL_FS_ROOT", "/tmp/opendal-fs")
        return opendal.Operator("fs", root=root)
    return opendal.Operator(
        "s3",
        bucket=os.getenv("OPENDAL_S3_BUCKET", "insureportal-lakehouse"),
        region=os.getenv("OPENDAL_S3_REGION", "us-east-1"),
        endpoint=os.getenv("OPENDAL_S3_ENDPOINT", "http://minio:9000"),
        access_key_id=os.getenv("OPENDAL_S3_ACCESS_KEY_ID", "minioadmin"),
        secret_access_key=os.getenv("OPENDAL_S3_SECRET_ACCESS_KEY", "minioadmin"),
        enable_virtual_host_style="false",
    )


# ── Schema model ─────────────────────────────────────────────────────────────

@dataclass
class EventSchema:
    event_type: str
    version: str
    schema_json: str
    compatibility: str  # BACKWARD, FORWARD, FULL, NONE
    created_at: str
    created_by: str


class SchemaRegistry:
    """In-memory + Delta-backed schema registry for lakehouse events.
    2026-12-03 W31: validates bronze events against registered schemas.
    """

    def __init__(self, registry_path: Optional[str] = None):
        self._cache: Dict[str, EventSchema] = {}
        self.registry_path = registry_path or os.getenv(
            "LAKEHOUSE_SCHEMA_REGISTRY_PATH", "s3://gold/schema_registry"
        )
        self._load_cache()

    def _load_cache(self) -> None:
        """Load schemas from Delta table or OpenDAL JSON into memory."""
        if not DELTA_AVAILABLE:
            logger.warning("deltalake not available — schema registry running in-memory only")
            return
        try:
            dt = DeltaTable(self.registry_path, storage_options=self._delta_opts())
            df = dt.to_pandas()
            for _, row in df.iterrows():
                key = f"{row['event_type']}:{row['version']}"
                self._cache[key] = EventSchema(
                    event_type=row["event_type"],
                    version=row["version"],
                    schema_json=row["schema_json"],
                    compatibility=row.get("compatibility", "BACKWARD"),
                    created_at=row["created_at"],
                    created_by=row.get("created_by", "system"),
                )
            logger.info("Loaded %d schemas from registry", len(self._cache))
        except Exception as e:
            logger.warning("Could not load schema registry from Delta: %s", e)

    def _delta_opts(self) -> Dict[str, str]:
        return {
            "AWS_ACCESS_KEY_ID": os.getenv("OPENDAL_S3_ACCESS_KEY_ID", "minioadmin"),
            "AWS_SECRET_ACCESS_KEY": os.getenv("OPENDAL_S3_SECRET_ACCESS_KEY", "minioadmin"),
            "AWS_ENDPOINT_URL": os.getenv("OPENDAL_S3_ENDPOINT", "http://minio:9000"),
            "AWS_REGION": os.getenv("OPENDAL_S3_REGION", "us-east-1"),
            "AWS_ALLOW_HTTP": "true",
            "AWS_S3_ALLOW_UNSAFE_RENAME": "true",
        }

    def register(self, event_type: str, version: str, schema: dict, compatibility: str = "BACKWARD", created_by: str = "system") -> EventSchema:
        """Register a new schema version."""
        key = f"{event_type}:{version}"
        if key in self._cache:
            raise ValueError(f"Schema already registered: {key}")

        es = EventSchema(
            event_type=event_type,
            version=version,
            schema_json=json.dumps(schema),
            compatibility=compatibility,
            created_at=datetime.now(timezone.utc).isoformat(),
            created_by=created_by,
        )
        self._cache[key] = es
        self._persist()
        logger.info("Registered schema %s", key)
        return es

    def get(self, event_type: str, version: str) -> Optional[EventSchema]:
        return self._cache.get(f"{event_type}:{version}")

    def get_latest(self, event_type: str) -> Optional[EventSchema]:
        """Return the highest-version schema for an event type."""
        versions = []
        for key, es in self._cache.items():
            if es.event_type == event_type:
                versions.append((es.version, es))
        if not versions:
            return None
        versions.sort(key=lambda x: x[0])
        return versions[-1][1]

    def validate_event(self, event_type: str, event_payload: dict) -> bool:
        """Validate a bronze event payload against the latest registered schema.
        Returns True if valid, raises ValueError if invalid.
        2026-12-03 W31: coarse-grained check (required keys only).
        """
        schema = self.get_latest(event_type)
        if schema is None:
            logger.warning("No schema registered for %s — allowing through", event_type)
            return True
        try:
            s = json.loads(schema.schema_json)
        except json.JSONDecodeError as e:
            raise ValueError(f"Corrupt schema JSON for {event_type}: {e}")

        required = s.get("required", [])
        missing = [k for k in required if k not in event_payload]
        if missing:
            raise ValueError(f"Event {event_type} missing required fields: {missing}")
        return True

    def list_schemas(self) -> List[EventSchema]:
        return list(self._cache.values())

    def _persist(self) -> None:
        """Persist current cache to Delta table."""
        if not DELTA_AVAILABLE:
            return
        if not self._cache:
            return
        records = [asdict(es) for es in self._cache.values()]
        df = pd.DataFrame(records)
        try:
            write_deltalake(self.registry_path, df, mode="overwrite", storage_options=self._delta_opts())
        except Exception as e:
            logger.warning("Failed to persist schema registry: %s", e)


# Singleton registry instance
_registry: Optional[SchemaRegistry] = None


def get_schema_registry() -> SchemaRegistry:
    global _registry
    if _registry is None:
        _registry = SchemaRegistry()
    return _registry
