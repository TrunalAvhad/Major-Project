"""
Module 13 SQLite Telemetry Persistence in the existing `federation_metadata.db`.

Strictly additive:
- Creates only `telemetry_samples`, `telemetry_hardware_inventory`, `telemetry_training_sessions`,
  and telemetry-specific indexes using `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`.
- Never modifies, drops, recreates, or deletes any existing Module 9/10/12 federation tables or rows.
- Stores all telemetry indefinitely (zero retention policy, zero TTL, zero automatic deletion).
"""
import json
import os
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_DB_PATH = os.path.join(REPO_ROOT, "federation_metadata.db")


def resolve_db_path(db_path: Optional[str] = None) -> str:
    return os.path.abspath(db_path or os.environ.get("FEDERATION_DB_PATH") or DEFAULT_DB_PATH)


def now_utc_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@contextmanager
def _connect(db_path: str):
    conn = sqlite3.connect(db_path, timeout=15.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 5000;")
    try:
        conn.execute("PRAGMA journal_mode = WAL;")
        conn.execute("PRAGMA synchronous = NORMAL;")
    except sqlite3.OperationalError:
        pass
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_telemetry_tables(db_path: Optional[str] = None) -> str:
    resolved = resolve_db_path(db_path)
    with _connect(resolved) as conn:
        cur = conn.cursor()

        # A. Time-series hardware telemetry samples
        cur.execute("""
            CREATE TABLE IF NOT EXISTS telemetry_samples (
                telemetry_id TEXT PRIMARY KEY,
                hospital_identifier TEXT NOT NULL,
                participant_id TEXT,
                federation_job_id TEXT,
                round_id TEXT,
                update_id TEXT,
                session_id TEXT,
                timestamp TEXT NOT NULL,
                cpu_percent REAL,
                cpu_cores INTEGER,
                cpu_frequency_mhz REAL,
                ram_total_mb REAL,
                ram_used_mb REAL,
                ram_available_mb REAL,
                ram_percent REAL,
                gpu_name TEXT,
                gpu_utilization_percent REAL,
                gpu_memory_total_mb REAL,
                gpu_memory_used_mb REAL,
                gpu_memory_percent REAL,
                disk_total_gb REAL,
                disk_used_gb REAL,
                disk_percent REAL,
                network_sent_mb REAL,
                network_received_mb REAL,
                process_memory_mb REAL,
                training_status TEXT,
                training_epoch INTEGER,
                training_step INTEGER,
                metadata TEXT
            )
        """)

        # B. Per-hospital hardware identification and configuration
        cur.execute("""
            CREATE TABLE IF NOT EXISTS telemetry_hardware_inventory (
                hospital_identifier TEXT PRIMARY KEY,
                participant_id TEXT,
                cpu_model TEXT,
                cpu_physical_cores INTEGER,
                cpu_logical_cores INTEGER,
                ram_total_mb REAL,
                gpu_available INTEGER DEFAULT 0,
                gpu_model TEXT,
                gpu_memory_total_mb REAL,
                gpu_memory_available_mb REAL,
                os_info TEXT,
                python_version TEXT,
                pytorch_version TEXT,
                cuda_available INTEGER DEFAULT 0,
                cuda_version TEXT,
                last_detected_at TEXT,
                updated_at TEXT
            )
        """)

        # C. Training session lifecycle tracking
        cur.execute("""
            CREATE TABLE IF NOT EXISTS telemetry_training_sessions (
                session_id TEXT PRIMARY KEY,
                hospital_identifier TEXT NOT NULL,
                participant_id TEXT,
                federation_job_id TEXT,
                round_id TEXT,
                update_id TEXT,
                model_id TEXT,
                training_started_at TEXT,
                training_completed_at TEXT,
                training_status TEXT,
                total_epochs INTEGER,
                total_steps INTEGER,
                error_info TEXT,
                updated_at TEXT
            )
        """)

        # D. Summary-only historical training resource statistics (never fabricated into time-series)
        cur.execute("""
            CREATE TABLE IF NOT EXISTS telemetry_resource_summaries (
                summary_id TEXT PRIMARY KEY,
                hospital_identifier TEXT NOT NULL,
                participant_id TEXT,
                training_run_id TEXT,
                model_id TEXT,
                federation_job_id TEXT,
                round_id TEXT,
                architecture TEXT,
                started_at TEXT,
                completed_at TEXT,
                duration_seconds REAL,
                sample_count INTEGER,
                peak_cpu_percent REAL,
                average_cpu_percent REAL,
                peak_ram_mb REAL,
                peak_vram_mb REAL,
                peak_gpu_utilization_percent REAL,
                gpu_utilization_available INTEGER,
                cuda_oom_event_count INTEGER,
                measured_samples_per_second REAL,
                has_timestamped_samples INTEGER DEFAULT 0,
                summary_label TEXT DEFAULT 'training_resource_summary',
                source_file TEXT,
                imported_at TEXT
            )
        """)

        # Additive columns on telemetry_samples for provenance & idempotent deduplication
        existing_sample_cols = {
            r[1] for r in cur.execute("PRAGMA table_info(telemetry_samples)").fetchall()
        }
        if "source_type" not in existing_sample_cols:
            cur.execute("ALTER TABLE telemetry_samples ADD COLUMN source_type TEXT DEFAULT 'live_stream'")
        if "import_key" not in existing_sample_cols:
            cur.execute("ALTER TABLE telemetry_samples ADD COLUMN import_key TEXT")

        # E. Telemetry-specific indexes
        cur.execute("CREATE INDEX IF NOT EXISTS idx_telemetry_samples_timestamp ON telemetry_samples (timestamp)")
        cur.execute("CREATE INDEX IF NOT EXISTS idx_telemetry_samples_hospital_ts ON telemetry_samples (hospital_identifier, timestamp)")
        cur.execute("CREATE INDEX IF NOT EXISTS idx_telemetry_samples_job_ts ON telemetry_samples (federation_job_id, timestamp)")
        cur.execute("CREATE INDEX IF NOT EXISTS idx_telemetry_samples_round_ts ON telemetry_samples (round_id, timestamp)")
        cur.execute("CREATE INDEX IF NOT EXISTS idx_telemetry_samples_participant_ts ON telemetry_samples (participant_id, timestamp)")
        cur.execute("CREATE INDEX IF NOT EXISTS idx_telemetry_samples_session_ts ON telemetry_samples (session_id, timestamp)")
        cur.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_telemetry_samples_import_key ON telemetry_samples (import_key) WHERE import_key IS NOT NULL")
        cur.execute("CREATE INDEX IF NOT EXISTS idx_telemetry_sessions_hosp_start ON telemetry_training_sessions (hospital_identifier, training_started_at)")
        cur.execute("CREATE INDEX IF NOT EXISTS idx_telemetry_sessions_job_start ON telemetry_training_sessions (federation_job_id, training_started_at)")
        cur.execute("CREATE INDEX IF NOT EXISTS idx_telemetry_summaries_hosp ON telemetry_resource_summaries (hospital_identifier, started_at)")
        cur.execute("CREATE INDEX IF NOT EXISTS idx_telemetry_summaries_run ON telemetry_resource_summaries (training_run_id)")

        conn.commit()
    return resolved


class TelemetryStorage:
    def __init__(self, db_path: Optional[str] = None):
        self.db_path = init_telemetry_tables(db_path)

    def _lookup_participant_id(self, conn: sqlite3.Connection, job_id: Optional[str], hospital_id: str) -> Optional[str]:
        if not job_id:
            return None
        try:
            row = conn.execute(
                "SELECT participant_id FROM federation_participants WHERE federation_job_id = ? AND hospital_identifier = ? LIMIT 1",
                (job_id, hospital_id),
            ).fetchone()
            return row["participant_id"] if row else None
        except sqlite3.OperationalError:
            return None

    def _lookup_update_id(self, conn: sqlite3.Connection, round_id: Optional[str], hospital_id: str) -> Optional[str]:
        if not round_id:
            return None
        try:
            row = conn.execute(
                "SELECT update_id FROM federation_updates WHERE round_id = ? AND participant_id = ? ORDER BY received_at DESC LIMIT 1",
                (round_id, hospital_id),
            ).fetchone()
            return row["update_id"] if row else None
        except sqlite3.OperationalError:
            return None

    def ingest_sample(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        hospital_id = str(payload["hospital_identifier"])
        job_id = payload.get("federation_job_id")
        round_id = payload.get("round_id")
        session_id = payload.get("session_id") or payload.get("training_run_id")
        ts = payload.get("timestamp") or now_utc_iso()
        training_status = payload.get("training_status") or "TRAINING"
        source_type = payload.get("source_type") or "live_stream"
        import_key = payload.get("import_key") or payload.get("idempotency_key")
        metrics = payload.get("metrics") or {}
        inv = payload.get("hardware_metadata") or payload.get("hardware_inventory")

        with _connect(self.db_path) as conn:
            if import_key:
                existing = conn.execute(
                    "SELECT * FROM telemetry_samples WHERE import_key = ? LIMIT 1",
                    (import_key,),
                ).fetchone()
                if existing:
                    inv_existing = conn.execute(
                        "SELECT * FROM telemetry_hardware_inventory WHERE hospital_identifier = ?",
                        (hospital_id,),
                    ).fetchone()
                    return {
                        "telemetry_id": existing["telemetry_id"],
                        "deduplicated": True,
                        "sample": _row_to_sample_dict(dict(existing)),
                        "inventory": _row_to_inventory_dict(dict(inv_existing)) if inv_existing else None,
                    }

            participant_id = payload.get("participant_id") or self._lookup_participant_id(conn, job_id, hospital_id)
            update_id = payload.get("update_id") or self._lookup_update_id(conn, round_id, hospital_id)

            # Upsert hardware inventory when provided (skip overwriting newer live inventory on historical imports)
            if inv and isinstance(inv, dict) and source_type == "live_stream":
                existing_inv = conn.execute(
                    "SELECT * FROM telemetry_hardware_inventory WHERE hospital_identifier = ?",
                    (hospital_id,),
                ).fetchone()
                gpu_avail = 1 if inv.get("gpu_available") else 0
                cuda_avail = 1 if inv.get("cuda_available", inv.get("gpu_available")) else 0
                conn.execute(
                    """
                    INSERT INTO telemetry_hardware_inventory (
                        hospital_identifier, participant_id, cpu_model, cpu_physical_cores,
                        cpu_logical_cores, ram_total_mb, gpu_available, gpu_model,
                        gpu_memory_total_mb, gpu_memory_available_mb, os_info,
                        python_version, pytorch_version, cuda_available, cuda_version,
                        last_detected_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(hospital_identifier) DO UPDATE SET
                        participant_id = COALESCE(excluded.participant_id, telemetry_hardware_inventory.participant_id),
                        cpu_model = COALESCE(excluded.cpu_model, telemetry_hardware_inventory.cpu_model),
                        cpu_physical_cores = COALESCE(excluded.cpu_physical_cores, telemetry_hardware_inventory.cpu_physical_cores),
                        cpu_logical_cores = COALESCE(excluded.cpu_logical_cores, telemetry_hardware_inventory.cpu_logical_cores),
                        ram_total_mb = COALESCE(excluded.ram_total_mb, telemetry_hardware_inventory.ram_total_mb),
                        gpu_available = excluded.gpu_available,
                        gpu_model = excluded.gpu_model,
                        gpu_memory_total_mb = excluded.gpu_memory_total_mb,
                        gpu_memory_available_mb = excluded.gpu_memory_available_mb,
                        os_info = COALESCE(excluded.os_info, telemetry_hardware_inventory.os_info),
                        python_version = COALESCE(excluded.python_version, telemetry_hardware_inventory.python_version),
                        pytorch_version = COALESCE(excluded.pytorch_version, telemetry_hardware_inventory.pytorch_version),
                        cuda_available = excluded.cuda_available,
                        cuda_version = excluded.cuda_version,
                        last_detected_at = excluded.last_detected_at,
                        updated_at = excluded.updated_at
                    """,
                    (
                        hospital_id,
                        participant_id or (existing_inv["participant_id"] if existing_inv else None),
                        inv.get("cpu_model"),
                        inv.get("cpu_physical_cores"),
                        inv.get("cpu_logical_cores"),
                        inv.get("ram_total_mb"),
                        gpu_avail,
                        inv.get("gpu_name") or inv.get("gpu_model") if gpu_avail else None,
                        inv.get("vram_total_mb") if inv.get("vram_total_mb") is not None else inv.get("gpu_memory_total_mb"),
                        metrics.get("vram_free_mb") if gpu_avail else None,
                        inv.get("os_info"),
                        inv.get("python_version"),
                        inv.get("pytorch_version"),
                        cuda_avail,
                        inv.get("cuda_version") if cuda_avail else None,
                        ts,
                        now_utc_iso(),
                    ),
                )

            inv_row = conn.execute(
                "SELECT * FROM telemetry_hardware_inventory WHERE hospital_identifier = ?",
                (hospital_id,),
            ).fetchone()

            gpu_avail_sample = bool(metrics.get("gpu_available"))
            gpu_name = (
                metrics.get("gpu_name")
                or (inv.get("gpu_name") if isinstance(inv, dict) else None)
                or (inv_row["gpu_model"] if inv_row else None)
            ) if gpu_avail_sample else None
            gpu_mem_total = (
                metrics.get("gpu_memory_total_mb")
                or (inv.get("vram_total_mb") if isinstance(inv, dict) else None)
                or (inv_row["gpu_memory_total_mb"] if inv_row else None)
            ) if gpu_avail_sample else None

            ram_total = (
                metrics.get("ram_total_mb")
                or (inv.get("ram_total_mb") if isinstance(inv, dict) else None)
                or (inv_row["ram_total_mb"] if inv_row else None)
            )
            cpu_cores = (
                metrics.get("cpu_cores")
                or (inv.get("cpu_logical_cores") if isinstance(inv, dict) else None)
                or (inv_row["cpu_logical_cores"] if inv_row else None)
            )

            extra_meta = dict(payload.get("metadata") or {})
            extra_meta["gpu_available"] = gpu_avail_sample
            if gpu_avail_sample and metrics.get("vram_free_mb") is not None:
                extra_meta["gpu_memory_free_mb"] = metrics.get("vram_free_mb")
            if payload.get("request_id"):
                extra_meta["request_id"] = payload.get("request_id")

            telemetry_id = f"TEL-{uuid.uuid4().hex[:12].upper()}"
            conn.execute(
                """
                INSERT INTO telemetry_samples (
                    telemetry_id, hospital_identifier, participant_id, federation_job_id,
                    round_id, update_id, session_id, timestamp,
                    cpu_percent, cpu_cores, cpu_frequency_mhz,
                    ram_total_mb, ram_used_mb, ram_available_mb, ram_percent,
                    gpu_name, gpu_utilization_percent, gpu_memory_total_mb, gpu_memory_used_mb, gpu_memory_percent,
                    disk_total_gb, disk_used_gb, disk_percent,
                    network_sent_mb, network_received_mb, process_memory_mb,
                    training_status, training_epoch, training_step, metadata,
                    source_type, import_key
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    telemetry_id,
                    hospital_id,
                    participant_id,
                    job_id,
                    round_id,
                    update_id,
                    session_id,
                    ts,
                    metrics.get("cpu_percent"),
                    cpu_cores,
                    metrics.get("cpu_frequency_mhz"),
                    ram_total,
                    metrics.get("ram_used_mb"),
                    metrics.get("ram_available_mb"),
                    metrics.get("ram_percent"),
                    gpu_name,
                    metrics.get("gpu_percent") if gpu_avail_sample else None,
                    gpu_mem_total,
                    metrics.get("vram_used_mb") if gpu_avail_sample else None,
                    metrics.get("vram_percent") if gpu_avail_sample else None,
                    metrics.get("disk_total_gb"),
                    metrics.get("disk_used_gb"),
                    metrics.get("disk_percent"),
                    metrics.get("network_sent_mb"),
                    metrics.get("network_received_mb"),
                    metrics.get("process_memory_mb"),
                    training_status,
                    payload.get("training_epoch"),
                    payload.get("training_step"),
                    json.dumps(extra_meta),
                    source_type,
                    import_key,
                ),
            )

            # Upsert training session lifecycle record when session_id exists
            if session_id:
                terminal = training_status in ("COMPLETED", "FAILED", "CANCELLED")
                completed_at = ts if terminal else None
                conn.execute(
                    """
                    INSERT INTO telemetry_training_sessions (
                        session_id, hospital_identifier, participant_id, federation_job_id,
                        round_id, update_id, model_id, training_started_at, training_completed_at,
                        training_status, total_epochs, total_steps, error_info, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(session_id) DO UPDATE SET
                        participant_id = COALESCE(excluded.participant_id, telemetry_training_sessions.participant_id),
                        federation_job_id = COALESCE(excluded.federation_job_id, telemetry_training_sessions.federation_job_id),
                        round_id = COALESCE(excluded.round_id, telemetry_training_sessions.round_id),
                        update_id = COALESCE(excluded.update_id, telemetry_training_sessions.update_id),
                        training_completed_at = COALESCE(excluded.training_completed_at, telemetry_training_sessions.training_completed_at),
                        training_status = excluded.training_status,
                        total_epochs = COALESCE(excluded.total_epochs, telemetry_training_sessions.total_epochs),
                        total_steps = COALESCE(excluded.total_steps, telemetry_training_sessions.total_steps),
                        error_info = COALESCE(excluded.error_info, telemetry_training_sessions.error_info),
                        updated_at = excluded.updated_at
                    """,
                    (
                        session_id,
                        hospital_id,
                        participant_id,
                        job_id,
                        round_id,
                        update_id,
                        payload.get("model_id") or session_id,
                        ts,
                        completed_at,
                        training_status,
                        payload.get("total_epochs") or payload.get("training_epoch"),
                        payload.get("total_steps") or payload.get("training_step"),
                        payload.get("error_info"),
                        now_utc_iso(),
                    ),
                )

            sample_row = conn.execute(
                "SELECT * FROM telemetry_samples WHERE telemetry_id = ?",
                (telemetry_id,),
            ).fetchone()
            inv_out = dict(inv_row) if inv_row else None
            conn.commit()

        return {
            "telemetry_id": telemetry_id,
            "sample": _row_to_sample_dict(dict(sample_row)),
            "inventory": _row_to_inventory_dict(inv_out) if inv_out else None,
        }

    def get_latest_by_hospital(self, job_id: Optional[str] = None, hospital_id: Optional[str] = None) -> Dict[str, Any]:
        with _connect(self.db_path) as conn:
            where = []
            params: List[Any] = []
            if hospital_id:
                where.append("hospital_identifier = ?")
                params.append(hospital_id)
            if job_id:
                where.append("federation_job_id = ?")
                params.append(job_id)
            where_sql = ("WHERE " + " AND ".join(where)) if where else ""

            rows = conn.execute(
                f"""
                SELECT * FROM (
                    SELECT s.*,
                           ROW_NUMBER() OVER (PARTITION BY s.hospital_identifier ORDER BY s.timestamp DESC, s.rowid DESC) AS rn
                    FROM telemetry_samples s
                    {where_sql}
                ) ranked
                WHERE rn = 1
                ORDER BY hospital_identifier ASC
                """,
                params,
            ).fetchall()

            inv_rows = conn.execute("SELECT * FROM telemetry_hardware_inventory").fetchall()
            inventories = {r["hospital_identifier"]: _row_to_inventory_dict(dict(r)) for r in inv_rows}

        latest = [_row_to_sample_dict(dict(r)) for r in rows]
        return {"latest_samples": latest, "inventories": inventories}

    def query_history(self, filters: Dict[str, Any]) -> Dict[str, Any]:
        where = []
        params: List[Any] = []

        if filters.get("hospital_identifier"):
            where.append("hospital_identifier = ?")
            params.append(filters["hospital_identifier"])
        elif filters.get("hospital_ids"):
            ids = filters["hospital_ids"]
            placeholders = ",".join("?" for _ in ids)
            where.append(f"hospital_identifier IN ({placeholders})")
            params.extend(ids)

        for col in ("federation_job_id", "round_id", "participant_id", "update_id"):
            if filters.get(col):
                where.append(f"{col} = ?")
                params.append(filters[col])

        session_id = filters.get("session_id") or filters.get("training_run_id")
        if session_id:
            where.append(
                "(session_id = ? OR session_id IN (SELECT session_id FROM telemetry_training_sessions WHERE session_id = ? OR model_id = ?))"
            )
            params.extend([session_id, session_id, session_id])

        if filters.get("from_ts"):
            where.append("timestamp >= ?")
            params.append(filters["from_ts"])
        if filters.get("to_ts"):
            where.append("timestamp <= ?")
            params.append(filters["to_ts"])

        where_sql = ("WHERE " + " AND ".join(where)) if where else ""
        downsample = filters.get("downsample", True)
        page = max(1, int(filters.get("page") or 1))
        limit = min(1000, max(1, int(filters.get("limit") or 200)))
        max_points = min(500, max(20, int(filters.get("max_points") or 180)))

        with _connect(self.db_path) as conn:
            total_count = conn.execute(
                f"SELECT COUNT(*) AS cnt FROM telemetry_samples {where_sql}",
                params,
            ).fetchone()["cnt"]

            if downsample:
                raw_cap = 10000
                rows = conn.execute(
                    f"SELECT * FROM telemetry_samples {where_sql} ORDER BY timestamp DESC LIMIT ?",
                    [*params, raw_cap],
                ).fetchall()
                raw = [_row_to_sample_dict(dict(r)) for r in reversed(rows)]
                ds_samples, any_downsampled = _downsample_samples(raw, max_points)
                samples = ds_samples
                downsampled = any_downsampled or (total_count > raw_cap)
            else:
                offset = (page - 1) * limit
                rows = conn.execute(
                    f"SELECT * FROM telemetry_samples {where_sql} ORDER BY timestamp ASC LIMIT ? OFFSET ?",
                    [*params, limit, offset],
                ).fetchall()
                samples = [_row_to_sample_dict(dict(r)) for r in rows]
                downsampled = False

            inv_rows = conn.execute("SELECT * FROM telemetry_hardware_inventory").fetchall()
            inventories = {r["hospital_identifier"]: _row_to_inventory_dict(dict(r)) for r in inv_rows}

        return {
            "total_count": total_count,
            "samples": samples,
            "downsampled": downsampled,
            "page": page,
            "limit": limit,
            "inventories": inventories,
        }

    def get_hardware_inventory(self, hospital_id: Optional[str] = None) -> List[Dict[str, Any]]:
        with _connect(self.db_path) as conn:
            if hospital_id:
                rows = conn.execute(
                    "SELECT * FROM telemetry_hardware_inventory WHERE hospital_identifier = ?",
                    (hospital_id,),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM telemetry_hardware_inventory ORDER BY hospital_identifier ASC"
                ).fetchall()
        return [_row_to_inventory_dict(dict(r)) for r in rows]

    def get_training_sessions(self, filters: Dict[str, Any]) -> Dict[str, Any]:
        where = []
        params: List[Any] = []
        if filters.get("hospital_identifier"):
            where.append("hospital_identifier = ?")
            params.append(filters["hospital_identifier"])
        elif filters.get("hospital_ids"):
            ids = filters["hospital_ids"]
            placeholders = ",".join("?" for _ in ids)
            where.append(f"hospital_identifier IN ({placeholders})")
            params.extend(ids)
        for col in ("federation_job_id", "round_id", "participant_id"):
            if filters.get(col):
                where.append(f"{col} = ?")
                params.append(filters[col])
        run_id = filters.get("session_id") or filters.get("training_run_id")
        if run_id:
            where.append("(session_id = ? OR model_id = ?)")
            params.extend([run_id, run_id])
        if filters.get("from_ts"):
            where.append("training_started_at >= ?")
            params.append(filters["from_ts"])
        if filters.get("to_ts"):
            where.append("training_started_at <= ?")
            params.append(filters["to_ts"])
        where_sql = ("WHERE " + " AND ".join(where)) if where else ""
        page = max(1, int(filters.get("page") or 1))
        limit = min(500, max(1, int(filters.get("limit") or 100)))
        offset = (page - 1) * limit

        with _connect(self.db_path) as conn:
            total = conn.execute(
                f"SELECT COUNT(*) AS cnt FROM telemetry_training_sessions {where_sql}",
                params,
            ).fetchone()["cnt"]
            rows = conn.execute(
                f"SELECT * FROM telemetry_training_sessions {where_sql} ORDER BY training_started_at DESC LIMIT ? OFFSET ?",
                [*params, limit, offset],
            ).fetchall()
        return {"total_count": total, "sessions": [dict(r) for r in rows], "page": page, "limit": limit}

    def get_resource_summaries(self, filters: Dict[str, Any]) -> List[Dict[str, Any]]:
        where = []
        params: List[Any] = []
        if filters.get("hospital_identifier"):
            where.append("hospital_identifier = ?")
            params.append(filters["hospital_identifier"])
        elif filters.get("hospital_ids"):
            ids = filters["hospital_ids"]
            placeholders = ",".join("?" for _ in ids)
            where.append(f"hospital_identifier IN ({placeholders})")
            params.extend(ids)
        for col in ("federation_job_id", "round_id", "participant_id"):
            if filters.get(col):
                where.append(f"{col} = ?")
                params.append(filters[col])
        run_id = filters.get("training_run_id") or filters.get("session_id")
        if run_id:
            where.append("(training_run_id = ? OR model_id = ?)")
            params.extend([run_id, run_id])
        if filters.get("from_ts"):
            where.append("COALESCE(started_at, imported_at) >= ?")
            params.append(filters["from_ts"])
        if filters.get("to_ts"):
            where.append("COALESCE(started_at, imported_at) <= ?")
            params.append(filters["to_ts"])
        where_sql = ("WHERE " + " AND ".join(where)) if where else ""
        with _connect(self.db_path) as conn:
            rows = conn.execute(
                f"SELECT * FROM telemetry_resource_summaries {where_sql} ORDER BY COALESCE(started_at, imported_at) DESC LIMIT 200",
                params,
            ).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d["gpu_utilization_available"] = bool(d.get("gpu_utilization_available"))
            d["has_timestamped_samples"] = bool(d.get("has_timestamped_samples"))
            out.append(d)
        return out

    def import_historical_work_dir(self, work_dir: Optional[str] = None) -> Dict[str, Any]:
        """Idempotently inspects existing *_resource_statistics.json / _run.json / _training_result.json
        files under ML_WORK_DIR (read-only) and imports:
        1. Any genuine timestamped sample lists (source_type='imported_timeseries'), if present.
        2. The genuine pre-training `hardware` snapshot (source_type='imported_hardware_snapshot').
        3. Run metadata into `telemetry_training_sessions`.
        4. Summary-only `monitor_summary` metrics into `telemetry_resource_summaries` without
           fabricating synthetic time-series points.
        """
        root_dir = os.path.abspath(
            work_dir or os.environ.get("ML_WORK_DIR") or os.path.join(os.path.expanduser("~"), "medfl_ml_work")
        )
        if not os.path.isdir(root_dir):
            return {"work_dir": root_dir, "files_scanned": 0, "imported_samples": 0, "imported_summaries": 0, "per_hospital": {}}

        files_scanned = 0
        imported_samples = 0
        imported_summaries = 0
        per_hospital: Dict[str, int] = {}

        def _read_json_safe(p: str) -> Optional[Dict[str, Any]]:
            if not os.path.isfile(p):
                return None
            try:
                with open(p, "r", encoding="utf-8") as f:
                    obj = json.load(f)
                return obj if isinstance(obj, dict) else None
            except Exception:
                return None

        def _infer_hospital(stat_path: str, model_id: str, conn: sqlite3.Connection) -> str:
            cur_dir = os.path.dirname(os.path.abspath(stat_path))
            while cur_dir and os.path.normcase(cur_dir).startswith(os.path.normcase(root_dir)):
                marker = os.path.join(cur_dir, ".hospital_id")
                if os.path.isfile(marker):
                    try:
                        with open(marker, "r", encoding="utf-8") as mf:
                            val = mf.read().strip()
                        if val:
                            return val
                    except Exception:
                        pass
                if cur_dir == root_dir:
                    break
                cur_dir = os.path.dirname(cur_dir)
            try:
                row = conn.execute(
                    "SELECT participant_id FROM federation_updates WHERE model_id = ? LIMIT 1",
                    (model_id,),
                ).fetchone()
                if row and row["participant_id"]:
                    return row["participant_id"]
            except sqlite3.OperationalError:
                pass
            return "HOSP_LOCAL"

        def _normalize_iso(raw_ts: Optional[str]) -> str:
            if not raw_ts:
                return now_utc_iso()
            try:
                dt = datetime.fromisoformat(str(raw_ts).replace("Z", "+00:00"))
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                return dt.astimezone(timezone.utc).isoformat()
            except Exception:
                return str(raw_ts)

        stat_files: List[str] = []
        for dirpath, _dirnames, filenames in os.walk(root_dir):
            for fname in sorted(filenames):
                if fname.endswith("_resource_statistics.json"):
                    stat_files.append(os.path.join(dirpath, fname))

        for stat_path in stat_files:
            files_scanned += 1
            stats_doc = _read_json_safe(stat_path)
            if not stats_doc:
                continue
            base_dir = os.path.dirname(stat_path)
            fname = os.path.basename(stat_path)
            model_id = fname[: -len("_resource_statistics.json")]
            run_doc = _read_json_safe(os.path.join(base_dir, f"{model_id}_run.json")) or {}
            res_doc = _read_json_safe(os.path.join(base_dir, f"{model_id}_training_result.json")) or {}
            tcfg = stats_doc.get("training_configuration") or {}
            model_id = str(tcfg.get("model_id") or run_doc.get("model_id") or res_doc.get("model_id") or model_id)

            with _connect(self.db_path) as conn:
                hospital_id = _infer_hospital(stat_path, model_id, conn)
                fed_job_id = run_doc.get("job_id")
                round_id = run_doc.get("round_id")
                update_id = None
                if not fed_job_id:
                    try:
                        urow = conn.execute(
                            "SELECT federation_job_id, round_id, update_id FROM federation_updates WHERE model_id = ? LIMIT 1",
                            (model_id,),
                        ).fetchone()
                        if urow:
                            fed_job_id = urow["federation_job_id"]
                            round_id = round_id or urow["round_id"]
                            update_id = urow["update_id"]
                    except sqlite3.OperationalError:
                        pass
                participant_id = self._lookup_participant_id(conn, fed_job_id, hospital_id)
                if not update_id:
                    update_id = self._lookup_update_id(conn, round_id, hospital_id)

                hw = stats_doc.get("hardware") or {}
                ms = stats_doc.get("monitor_summary") or {}
                started_at = _normalize_iso(run_doc.get("started_at") or hw.get("timestamp"))
                duration_s = stats_doc.get("actual_training_duration_seconds") or ms.get("duration_seconds") or res_doc.get("training_duration_seconds")
                completed_at = None
                if res_doc.get("generated_at"):
                    completed_at = _normalize_iso(res_doc.get("generated_at"))
                elif started_at and isinstance(duration_s, (int, float)):
                    try:
                        st_dt = datetime.fromisoformat(started_at.replace("Z", "+00:00"))
                        from datetime import timedelta
                        completed_at = (st_dt + timedelta(seconds=float(duration_s))).astimezone(timezone.utc).isoformat()
                    except Exception:
                        completed_at = None

                # Upsert session record (never overwrite existing live completion if already stored)
                conn.execute(
                    """
                    INSERT INTO telemetry_training_sessions (
                        session_id, hospital_identifier, participant_id, federation_job_id,
                        round_id, update_id, model_id, training_started_at, training_completed_at,
                        training_status, total_epochs, total_steps, error_info, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(session_id) DO UPDATE SET
                        participant_id = COALESCE(telemetry_training_sessions.participant_id, excluded.participant_id),
                        federation_job_id = COALESCE(telemetry_training_sessions.federation_job_id, excluded.federation_job_id),
                        round_id = COALESCE(telemetry_training_sessions.round_id, excluded.round_id),
                        update_id = COALESCE(telemetry_training_sessions.update_id, excluded.update_id),
                        training_completed_at = COALESCE(telemetry_training_sessions.training_completed_at, excluded.training_completed_at),
                        total_epochs = COALESCE(telemetry_training_sessions.total_epochs, excluded.total_epochs),
                        updated_at = excluded.updated_at
                    """,
                    (
                        model_id,
                        hospital_id,
                        participant_id,
                        fed_job_id,
                        round_id,
                        update_id,
                        model_id,
                        started_at,
                        completed_at,
                        "COMPLETED" if completed_at else "UNKNOWN",
                        res_doc.get("epochs_run") or tcfg.get("epochs"),
                        None,
                        None,
                        now_utc_iso(),
                    ),
                )

                # Check if genuine timestamped sample list is present inside the JSON
                ts_series = stats_doc.get("samples") or stats_doc.get("telemetry_samples") or []
                has_ts_series = isinstance(ts_series, list) and len(ts_series) > 0 and any(
                    isinstance(pt, dict) and pt.get("timestamp") for pt in ts_series
                )

                # Record summary-only monitor_summary clearly as 'training_resource_summary'
                summary_id = f"SUM:{hospital_id}:{model_id}"
                cur_sum = conn.execute(
                    """
                    INSERT OR IGNORE INTO telemetry_resource_summaries (
                        summary_id, hospital_identifier, participant_id, training_run_id,
                        model_id, federation_job_id, round_id, architecture,
                        started_at, completed_at, duration_seconds, sample_count,
                        peak_cpu_percent, average_cpu_percent, peak_ram_mb, peak_vram_mb,
                        peak_gpu_utilization_percent, gpu_utilization_available,
                        cuda_oom_event_count, measured_samples_per_second,
                        has_timestamped_samples, summary_label, source_file, imported_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        summary_id,
                        hospital_id,
                        participant_id,
                        model_id,
                        model_id,
                        fed_job_id,
                        round_id,
                        res_doc.get("architecture") or (tcfg.get("model_config") or {}).get("architecture"),
                        started_at,
                        completed_at,
                        duration_s,
                        ms.get("sample_count"),
                        ms.get("peak_cpu_percent"),
                        ms.get("average_cpu_percent"),
                        ms.get("peak_ram_mb"),
                        ms.get("peak_vram_mb"),
                        ms.get("peak_gpu_utilization_percent"),
                        1 if ms.get("gpu_utilization_available") else 0,
                        stats_doc.get("cuda_oom_event_count"),
                        stats_doc.get("measured_samples_per_second"),
                        1 if has_ts_series else 0,
                        "training_resource_summary",
                        os.path.basename(stat_path),
                        now_utc_iso(),
                    ),
                )
                if cur_sum.rowcount > 0:
                    imported_summaries += 1
                conn.commit()

            # Import genuine timestamped entries (either series if present, else initial hardware snapshot)
            if has_ts_series:
                for idx, pt in enumerate(ts_series):
                    if not isinstance(pt, dict) or not pt.get("timestamp"):
                        continue
                    pt_ts = _normalize_iso(pt.get("timestamp"))
                    ikey = f"ts:{hospital_id}:{model_id}:{idx}:{pt_ts}"
                    res = self.ingest_sample({
                        "hospital_identifier": hospital_id,
                        "participant_id": participant_id,
                        "federation_job_id": fed_job_id,
                        "round_id": round_id,
                        "update_id": update_id,
                        "session_id": model_id,
                        "model_id": model_id,
                        "timestamp": pt_ts,
                        "training_status": pt.get("training_status") or "TRAINING",
                        "source_type": "imported_timeseries",
                        "import_key": ikey,
                        "metrics": pt.get("metrics") or pt,
                    })
                    if not res.get("deduplicated"):
                        imported_samples += 1
                        per_hospital[hospital_id] = per_hospital.get(hospital_id, 0) + 1
            elif hw and hw.get("timestamp"):
                hw_ts = _normalize_iso(hw.get("timestamp"))
                cpu = hw.get("cpu") or {}
                ram = hw.get("ram") or {}
                gpu = hw.get("gpu") or {}
                stor = hw.get("storage") or {}
                ram_total = ram.get("total_mb")
                ram_avail = ram.get("available_mb")
                ram_used = round(max(0.0, ram_total - ram_avail), 2) if isinstance(ram_total, (int, float)) and isinstance(ram_avail, (int, float)) else None
                cuda_avail = bool(gpu.get("cuda_available"))
                vram_total = gpu.get("total_vram_mb") if cuda_avail else None
                vram_free = gpu.get("free_vram_mb") if cuda_avail else None
                vram_used = round(max(0.0, vram_total - vram_free), 2) if cuda_avail and isinstance(vram_total, (int, float)) and isinstance(vram_free, (int, float)) else None
                vram_pct = round((vram_used / vram_total) * 100.0, 2) if cuda_avail and isinstance(vram_used, (int, float)) and isinstance(vram_total, (int, float)) and vram_total > 0 else None
                disk_total_gb = round(stor["total_mb"] / 1024.0, 2) if isinstance(stor.get("total_mb"), (int, float)) else None
                disk_used_gb = round(max(0.0, stor["total_mb"] - stor["free_mb"]) / 1024.0, 2) if isinstance(stor.get("total_mb"), (int, float)) and isinstance(stor.get("free_mb"), (int, float)) else None
                ikey = f"hw:{hospital_id}:{model_id}:{hw_ts}"
                res = self.ingest_sample({
                    "hospital_identifier": hospital_id,
                    "participant_id": participant_id,
                    "federation_job_id": fed_job_id,
                    "round_id": round_id,
                    "update_id": update_id,
                    "session_id": model_id,
                    "model_id": model_id,
                    "timestamp": hw_ts,
                    "training_status": "COMPLETED",
                    "source_type": "imported_hardware_snapshot",
                    "import_key": ikey,
                    "metadata": {"provenance": "resource_statistics_initial_hardware_snapshot", "source_file": os.path.basename(stat_path)},
                    "metrics": {
                        "cpu_percent": cpu.get("utilization_percent"),
                        "cpu_cores": cpu.get("logical_cores"),
                        "ram_total_mb": ram_total,
                        "ram_used_mb": ram_used,
                        "ram_available_mb": ram_avail,
                        "ram_percent": ram.get("utilization_percent"),
                        "gpu_available": cuda_avail,
                        "gpu_name": gpu.get("gpu_name") if cuda_avail else None,
                        "gpu_percent": None,  # initial hardware profile does not sample GPU compute utilization
                        "gpu_memory_total_mb": vram_total,
                        "vram_used_mb": vram_used,
                        "vram_free_mb": vram_free,
                        "vram_percent": vram_pct,
                        "disk_total_gb": disk_total_gb,
                        "disk_used_gb": disk_used_gb,
                        "disk_percent": stor.get("utilization_percent"),
                    },
                })
                if not res.get("deduplicated"):
                    imported_samples += 1
                    per_hospital[hospital_id] = per_hospital.get(hospital_id, 0) + 1

        return {
            "work_dir": root_dir,
            "files_scanned": files_scanned,
            "imported_samples": imported_samples,
            "imported_summaries": imported_summaries,
            "per_hospital": per_hospital,
        }

    def get_aggregated_stats(self, filters: Dict[str, Any]) -> List[Dict[str, Any]]:
        where = []
        params: List[Any] = []
        if filters.get("hospital_identifier"):
            where.append("hospital_identifier = ?")
            params.append(filters["hospital_identifier"])
        elif filters.get("hospital_ids"):
            ids = filters["hospital_ids"]
            placeholders = ",".join("?" for _ in ids)
            where.append(f"hospital_identifier IN ({placeholders})")
            params.extend(ids)
        for col in ("federation_job_id", "round_id", "participant_id", "update_id"):
            if filters.get(col):
                where.append(f"{col} = ?")
                params.append(filters[col])
        run_id = filters.get("session_id") or filters.get("training_run_id")
        if run_id:
            where.append(
                "(session_id = ? OR session_id IN (SELECT session_id FROM telemetry_training_sessions WHERE session_id = ? OR model_id = ?))"
            )
            params.extend([run_id, run_id, run_id])
        if filters.get("from_ts"):
            where.append("timestamp >= ?")
            params.append(filters["from_ts"])
        if filters.get("to_ts"):
            where.append("timestamp <= ?")
            params.append(filters["to_ts"])
        where_sql = ("WHERE " + " AND ".join(where)) if where else ""

        with _connect(self.db_path) as conn:
            rows = conn.execute(
                f"""
                SELECT
                    hospital_identifier,
                    COUNT(*) AS sample_count,
                    MIN(timestamp) AS first_sample_at,
                    MAX(timestamp) AS last_sample_at,
                    ROUND(AVG(cpu_percent), 2) AS avg_cpu_percent,
                    ROUND(MAX(cpu_percent), 2) AS max_cpu_percent,
                    ROUND(AVG(ram_percent), 2) AS avg_ram_percent,
                    ROUND(MAX(ram_percent), 2) AS max_ram_percent,
                    ROUND(MAX(ram_used_mb), 2) AS max_ram_used_mb,
                    ROUND(AVG(gpu_utilization_percent), 2) AS avg_gpu_utilization_percent,
                    ROUND(MAX(gpu_utilization_percent), 2) AS max_gpu_utilization_percent,
                    ROUND(AVG(gpu_memory_used_mb), 2) AS avg_gpu_memory_used_mb,
                    ROUND(MAX(gpu_memory_used_mb), 2) AS max_gpu_memory_used_mb,
                    ROUND(MAX(gpu_memory_percent), 2) AS max_gpu_memory_percent,
                    ROUND(AVG(disk_percent), 2) AS avg_disk_percent,
                    ROUND(MAX(process_memory_mb), 2) AS max_process_memory_mb
                FROM telemetry_samples
                {where_sql}
                GROUP BY hospital_identifier
                ORDER BY hospital_identifier ASC
                """,
                params,
            ).fetchall()
        return [dict(r) for r in rows]


def _row_to_sample_dict(row: Dict[str, Any]) -> Dict[str, Any]:
    row.pop("rn", None)
    meta = {}
    if row.get("metadata"):
        try:
            meta = json.loads(row["metadata"])
        except Exception:
            meta = {}
    row["metadata"] = meta
    gpu_available = bool(meta.get("gpu_available")) or bool(row.get("gpu_name"))
    row["gpu_available"] = gpu_available
    # Keep normalized aliases expected by existing UI charts + exact SQLite column names
    row["hospital_id"] = row["hospital_identifier"]
    row["training_run_id"] = row.get("session_id")
    row["gpu_percent"] = row.get("gpu_utilization_percent")
    row["vram_used_mb"] = row.get("gpu_memory_used_mb")
    row["vram_free_mb"] = meta.get("gpu_memory_free_mb")
    if row["vram_free_mb"] is None and row.get("gpu_memory_total_mb") is not None and row.get("gpu_memory_used_mb") is not None:
        row["vram_free_mb"] = round(max(0.0, row["gpu_memory_total_mb"] - row["gpu_memory_used_mb"]), 2)
    row["vram_percent"] = row.get("gpu_memory_percent")
    row["request_id"] = meta.get("request_id")
    row["source_type"] = row.get("source_type") or "live_stream"
    return row


def _row_to_inventory_dict(row: Dict[str, Any]) -> Dict[str, Any]:
    return {
        **row,
        "hospital_id": row["hospital_identifier"],
        "gpu_available": bool(row.get("gpu_available")),
        "cuda_available": bool(row.get("cuda_available")),
        "gpu_name": row.get("gpu_model"),
        "vram_total_mb": row.get("gpu_memory_total_mb"),
    }


def _downsample_samples(samples: List[Dict[str, Any]], max_points_per_hospital: int):
    if not samples:
        return [], False
    by_hosp: Dict[str, List[Dict[str, Any]]] = {}
    for s in samples:
        by_hosp.setdefault(s["hospital_identifier"], []).append(s)

    any_ds = False
    out: List[Dict[str, Any]] = []
    for pts in by_hosp.values():
        pts.sort(key=lambda x: x["timestamp"])
        if len(pts) <= max_points_per_hospital:
            out.extend(pts)
            continue
        any_ds = True
        t0 = datetime.fromisoformat(pts[0]["timestamp"].replace("Z", "+00:00")).timestamp()
        t1 = datetime.fromisoformat(pts[-1]["timestamp"].replace("Z", "+00:00")).timestamp()
        span = max(1.0, t1 - t0)
        buckets_n = max(2, max_points_per_hospital // 2)
        b_size = span / buckets_n
        buckets: List[List[Dict[str, Any]]] = [[] for _ in range(buckets_n)]
        for p in pts:
            tp = datetime.fromisoformat(p["timestamp"].replace("Z", "+00:00")).timestamp()
            idx = min(buckets_n - 1, max(0, int((tp - t0) / b_size)))
            buckets[idx].append(p)

        def score(item):
            return (item.get("cpu_percent") or 0.0) + (item.get("gpu_utilization_percent") or 0.0) + (item.get("ram_percent") or 0.0)

        for b in buckets:
            if not b:
                continue
            if len(b) <= 2:
                out.extend(b)
                continue
            min_s = min(b, key=score)
            max_s = max(b, key=score)
            if min_s is max_s:
                out.append(max_s)
            elif min_s["timestamp"] <= max_s["timestamp"]:
                out.extend([min_s, max_s])
            else:
                out.extend([max_s, min_s])

    out.sort(key=lambda x: x["timestamp"])
    return out, any_ds
