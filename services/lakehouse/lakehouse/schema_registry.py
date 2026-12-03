"""Schema registry for lakehouse medallion pipeline.
2026-12-06 W31: Avro/JSON schema storage, compatibility checking,
and bronze consumer schema validation.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass, asdict
from typing import Any, Dict, List, Optional

logger = logging.getLogger("lakehouse.schema_registry")


@dataclass(frozen=True)
class SchemaVersion:
    subject: str
    version: int
    schema_type: str  # "avro" | "json"
    schema: Dict[str, Any]
    compatibility: str  # "BACKWARD" | "FORWARD" | "FULL" | "NONE"
    created_at: str


class SchemaRegistry:
    """In-memory schema registry with Postgres persistence.
    2026-12-06 W31: Stores schemas for bronze/silver/gold tables,
    enforces compatibility on registration.
    """

    def __init__(self, postgres_dsn: str):
        self.postgres_dsn = postgres_dsn
        self._cache: Dict[str, SchemaVersion] = {}
        self._init_table()

    def _init_table(self) -> None:
        import psycopg2
        conn = psycopg2.connect(self.postgres_dsn)
        try:
            with conn.cursor() as cur:
                cur.execute("""
                    CREATE TABLE IF NOT EXISTS lakehouse_schema_registry (
                        id          SERIAL PRIMARY KEY,
                        subject     VARCHAR(256) NOT NULL,
                        version     INTEGER NOT NULL,
                        schema_type VARCHAR(16) NOT NULL,
                        schema_json JSONB NOT NULL,
                        compatibility VARCHAR(16) NOT NULL DEFAULT 'BACKWARD',
                        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                        UNIQUE (subject, version)
                    )
                """)
                conn.commit()
        finally:
            conn.close()

    def register(
        self,
        subject: str,
        schema: Dict[str, Any],
        schema_type: str = "json",
        compatibility: str = "BACKWARD",
    ) -> SchemaVersion:
        """Register a new schema version. Enforces compatibility."""
        existing = self.get_latest(subject)
        if existing:
            if not self._check_compatibility(existing.schema, schema, compatibility):
                raise ValueError(
                    f"Schema incompatible with existing version {existing.version} "
                    f"under {compatibility} compatibility"
                )

        version = (existing.version + 1) if existing else 1
        sv = SchemaVersion(
            subject=subject,
            version=version,
            schema_type=schema_type,
            schema=schema,
            compatibility=compatibility,
            created_at=__import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat(),
        )

        import psycopg2
        conn = psycopg2.connect(self.postgres_dsn)
        try:
            with conn.cursor() as cur:
                cur.execute("""
                    INSERT INTO lakehouse_schema_registry (subject, version, schema_type, schema_json, compatibility)
                    VALUES (%s, %s, %s, %s, %s)
                    ON CONFLICT (subject, version) DO UPDATE SET
                        schema_json = EXCLUDED.schema_json,
                        compatibility = EXCLUDED.compatibility
                """, (sv.subject, sv.version, sv.schema_type, json.dumps(sv.schema), sv.compatibility))
                conn.commit()
        finally:
            conn.close()

        self._cache[subject] = sv
        logger.info("Registered schema %s version %d", subject, version)
        return sv

    def get_latest(self, subject: str) -> Optional[SchemaVersion]:
        if subject in self._cache:
            return self._cache[subject]

        import psycopg2
        conn = psycopg2.connect(self.postgres_dsn)
        try:
            with conn.cursor() as cur:
                cur.execute("""
                    SELECT subject, version, schema_type, schema_json, compatibility, created_at
                    FROM lakehouse_schema_registry
                    WHERE subject = %s
                    ORDER BY version DESC
                    LIMIT 1
                """, (subject,))
                row = cur.fetchone()
                if row:
                    sv = SchemaVersion(
                        subject=row[0],
                        version=row[1],
                        schema_type=row[2],
                        schema=row[3],
                        compatibility=row[4],
                        created_at=row[5].isoformat() if row[5] else "",
                    )
                    self._cache[subject] = sv
                    return sv
                return None
        finally:
            conn.close()

    def validate_record(self, subject: str, record: Dict[str, Any]) -> List[str]:
        """Validate a record against the latest schema. Returns list of errors."""
        latest = self.get_latest(subject)
        if not latest:
            return [f"No schema registered for subject: {subject}"]

        errors = []
        schema = latest.schema
        required = schema.get("required", [])
        properties = schema.get("properties", {})

        for field in required:
            if field not in record:
                errors.append(f"Missing required field: {field}")

        for key, value in record.items():
            if key in properties:
                prop = properties[key]
                expected_type = prop.get("type")
                if expected_type and not self._type_matches(value, expected_type):
                    errors.append(
                        f"Field {key}: expected {expected_type}, got {type(value).__name__}"
                    )

        return errors

    def _check_compatibility(
        self,
        old_schema: Dict[str, Any],
        new_schema: Dict[str, Any],
        mode: str,
    ) -> bool:
        """Simple compatibility check for JSON schemas."""
        if mode == "NONE":
            return True

        old_required = set(old_schema.get("required", []))
        new_required = set(new_schema.get("required", []))
        old_props = set(old_schema.get("properties", {}).keys())
        new_props = set(new_schema.get("properties", {}).keys())

        if mode in ("BACKWARD", "FULL"):
            # New schema must be readable by old readers: no removed required fields
            if old_required - new_required:
                return False
        if mode in ("FORWARD", "FULL"):
            # Old schema must be readable by new readers: no new required fields
            if new_required - old_required:
                return False

        return True

    def _type_matches(self, value: Any, expected: str) -> bool:
        type_map = {
            "string": str,
            "integer": int,
            "number": (int, float),
            "boolean": bool,
            "array": list,
            "object": dict,
        }
        expected_types = type_map.get(expected, ())
        if not isinstance(expected_types, tuple):
            expected_types = (expected_types,)
        return isinstance(value, expected_types)


# Bronze event schema (default registered on first use)
BRONZE_EVENT_SCHEMA = {
    "type": "object",
    "required": ["event_id", "event_type", "timestamp", "payload"],
    "properties": {
        "event_id": {"type": "string"},
        "event_type": {"type": "string"},
        "timestamp": {"type": "string"},
        "payload": {"type": "object"},
        "tenant_id": {"type": "string"},
        "source": {"type": "string"},
    },
}
