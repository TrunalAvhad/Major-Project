"""
Module 14: Persistent Historical Federation Round and Resource Metrics in `federation_metadata.db`.

Strictly additive and non-destructive:
- Tracks additive schema migrations in `schema_migrations`.
- Persists historical per-round federation, evaluation, promotion, DP, and associated
  Module 13 hardware resource metrics in `federation_round_metrics`.
- Reads from existing Module 9/10/12 federation tables and Module 13 telemetry tables
  without altering or deleting any existing records or schemas.
- Never fabricates missing durations, evaluation metrics, or unavailable GPU values.
"""
import json
import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_DB_PATH = os.path.join(REPO_ROOT, "federation_metadata.db")


def resolve_db_path(db_path: Optional[str] = None) -> str:
    return os.path.abspath(db_path or os.environ.get("FEDERATION_DB_PATH") or DEFAULT_DB_PATH)


def now_utc_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _parse_iso(ts: Optional[str]) -> Optional[datetime]:
    if not ts or not isinstance(ts, str):
        return None
    try:
        dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except Exception:
        return None


def _duration_seconds(start_ts: Optional[str], end_ts: Optional[str]) -> Optional[float]:
    t0 = _parse_iso(start_ts)
    t1 = _parse_iso(end_ts)
    if t0 is None or t1 is None:
        return None
    diff = (t1 - t0).total_seconds()
    return round(diff, 3) if diff >= 0 else None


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


def init_history_tables(db_path: Optional[str] = None) -> str:
    resolved = resolve_db_path(db_path)
    with _connect(resolved) as conn:
        cur = conn.cursor()

        cur.execute("""
            CREATE TABLE IF NOT EXISTS schema_migrations (
                migration_id TEXT PRIMARY KEY,
                version INTEGER NOT NULL,
                description TEXT NOT NULL,
                applied_at TEXT NOT NULL
            )
        """)

        cur.execute("""
            CREATE TABLE IF NOT EXISTS federation_round_metrics (
                round_id TEXT PRIMARY KEY,
                federation_job_id TEXT NOT NULL,
                round_number INTEGER NOT NULL,
                round_status TEXT NOT NULL,
                expected_participant_count INTEGER,
                participating_hospital_count INTEGER,
                successful_update_count INTEGER,
                failed_update_count INTEGER,
                rejected_update_count INTEGER,
                quarantined_update_count INTEGER,
                round_started_at TEXT,
                round_completed_at TEXT,
                round_duration_seconds REAL,
                local_training_duration_seconds REAL,
                aggregation_started_at TEXT,
                aggregation_completed_at TEXT,
                aggregation_duration_seconds REAL,
                global_model_id TEXT,
                global_model_version INTEGER,
                aggregation_method TEXT,
                aggregation_metadata TEXT,
                evaluation_id TEXT,
                evaluation_accuracy REAL,
                evaluation_precision REAL,
                evaluation_recall REAL,
                evaluation_f1 REAL,
                evaluation_loss REAL,
                evaluation_sample_count INTEGER,
                promotion_decision_id TEXT,
                promotion_decision TEXT,
                dp_entry_count INTEGER DEFAULT 0,
                dp_max_round_epsilon REAL,
                dp_max_cumulative_epsilon REAL,
                telemetry_sample_count INTEGER DEFAULT 0,
                avg_cpu_percent REAL,
                max_cpu_percent REAL,
                avg_ram_percent REAL,
                max_ram_mb REAL,
                avg_gpu_utilization_percent REAL,
                max_gpu_utilization_percent REAL,
                max_vram_used_mb REAL,
                recorded_at TEXT,
                updated_at TEXT
            )
        """)

        cur.execute(
            "CREATE INDEX IF NOT EXISTS idx_round_metrics_job_round ON federation_round_metrics (federation_job_id, round_number)"
        )
        cur.execute(
            "CREATE INDEX IF NOT EXISTS idx_round_metrics_status ON federation_round_metrics (round_status, round_started_at)"
        )
        cur.execute(
            "CREATE INDEX IF NOT EXISTS idx_round_metrics_started ON federation_round_metrics (round_started_at)"
        )

        cur.execute(
            """
            INSERT OR IGNORE INTO schema_migrations (migration_id, version, description, applied_at)
            VALUES (?, ?, ?, ?)
            """,
            (
                "m14_federation_round_metrics_v1",
                14,
                "Add schema_migrations and federation_round_metrics in existing federation_metadata.db",
                now_utc_iso(),
            ),
        )
        conn.commit()
    return resolved


def _safe_json_loads(raw: Any, default: Any):
    if raw is None:
        return default
    if not isinstance(raw, str):
        return raw
    try:
        return json.loads(raw)
    except Exception:
        return default


def _table_exists(conn: sqlite3.Connection, name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?",
        (name,),
    ).fetchone()
    return row is not None


def _compute_and_upsert_round(conn: sqlite3.Connection, rnd: sqlite3.Row) -> Optional[Dict[str, Any]]:
    round_id = rnd["round_id"]
    job_id = rnd["federation_job_id"]

    expected = _safe_json_loads(rnd["expected_participants"], [])
    received = _safe_json_loads(rnd["received_participants"], [])
    accepted = _safe_json_loads(rnd["accepted_participants"], [])
    rejected = _safe_json_loads(rnd["rejected_participants"], [])
    quarantined = _safe_json_loads(rnd["quarantined_participants"], [])

    updates = conn.execute(
        "SELECT * FROM federation_updates WHERE round_id = ?",
        (round_id,),
    ).fetchall()

    succ_updates = [u for u in updates if u["status"] in ("ACCEPTED", "USED_IN_AGGREGATION")]
    rej_updates = [u for u in updates if u["status"] == "REJECTED"]
    quar_updates = [u for u in updates if u["status"] == "QUARANTINED"]
    fail_updates = [u for u in updates if u["status"] in ("REJECTED", "QUARANTINED", "FAILED", "EXPIRED")]

    part_set = set(received) | set(accepted) | {u["participant_id"] for u in updates if u["participant_id"]}
    successful_count = len(succ_updates) if updates else len(accepted)
    rejected_count = len(rej_updates) if updates else len(rejected)
    quarantined_count = len(quar_updates) if updates else len(quarantined)
    failed_count = len(fail_updates) if updates else (len(rejected) + len(quarantined))

    round_started_at = rnd["opened_at"] or rnd["created_at"]
    round_completed_at = rnd["aggregation_completed_at"] or rnd["closed_at"]
    round_duration_s = _duration_seconds(round_started_at, round_completed_at)
    agg_duration_s = _duration_seconds(rnd["aggregation_started_at"], rnd["aggregation_completed_at"])

    # Global model created in this round
    gm = conn.execute(
        "SELECT * FROM global_model_versions WHERE round_id = ? ORDER BY version DESC LIMIT 1",
        (round_id,),
    ).fetchone()

    gm_id = gm["global_model_id"] if gm else None
    gm_ver = gm["version"] if gm else None
    agg_method = gm["aggregation_method"] if gm else None
    agg_meta = _safe_json_loads(gm["aggregation_metadata"], {}) if gm else None

    # Latest completed evaluation record linked to this global model
    ev = None
    if gm_id:
        ev = conn.execute(
            "SELECT * FROM evaluation_records WHERE global_model_id = ? ORDER BY completed_at DESC LIMIT 1",
            (gm_id,),
        ).fetchone()

    eval_loss = None
    if ev and ev["metrics_location"]:
        metrics_path = ev["metrics_location"]
        if not os.path.isabs(metrics_path):
            metrics_path = os.path.join(REPO_ROOT, metrics_path)
        if os.path.isfile(metrics_path):
            try:
                with open(metrics_path, "r", encoding="utf-8") as mf:
                    mjson = json.load(mf)
                if isinstance(mjson, dict) and isinstance(mjson.get("loss"), (int, float)):
                    eval_loss = float(mjson["loss"])
            except Exception:
                pass

    # Latest promotion decision linked to this global model
    promo = None
    if gm_id:
        promo = conn.execute(
            "SELECT * FROM promotion_decisions WHERE candidate_global_model_id = ? ORDER BY created_at DESC LIMIT 1",
            (gm_id,),
        ).fetchone()

    # Differential Privacy ledger entries linked to this round
    dp_row = conn.execute(
        """
        SELECT
            COUNT(*) AS dp_count,
            MAX(round_epsilon) AS max_round_eps,
            MAX(cumulative_epsilon) AS max_cum_eps
        FROM federation_dp_ledger
        WHERE round_id = ?
        """,
        (round_id,),
    ).fetchone()

    # Resource telemetry metrics strictly associated with this round_id
    tel_stats = {
        "sample_count": 0,
        "avg_cpu": None,
        "max_cpu": None,
        "avg_ram": None,
        "max_ram_mb": None,
        "avg_gpu": None,
        "max_gpu": None,
        "max_vram_mb": None,
    }
    if _table_exists(conn, "telemetry_samples"):
        trow = conn.execute(
            """
            SELECT
                COUNT(*) AS cnt,
                ROUND(AVG(cpu_percent), 2) AS avg_cpu,
                ROUND(MAX(cpu_percent), 2) AS max_cpu,
                ROUND(AVG(ram_percent), 2) AS avg_ram,
                ROUND(MAX(ram_used_mb), 2) AS max_ram_mb,
                ROUND(AVG(gpu_utilization_percent), 2) AS avg_gpu,
                ROUND(MAX(gpu_utilization_percent), 2) AS max_gpu,
                ROUND(MAX(gpu_memory_used_mb), 2) AS max_vram_mb
            FROM telemetry_samples
            WHERE round_id = ?
            """,
            (round_id,),
        ).fetchone()
        if trow and trow["cnt"]:
            tel_stats = {
                "sample_count": int(trow["cnt"]),
                "avg_cpu": trow["avg_cpu"],
                "max_cpu": trow["max_cpu"],
                "avg_ram": trow["avg_ram"],
                "max_ram_mb": trow["max_ram_mb"],
                "avg_gpu": trow["avg_gpu"],
                "max_gpu": trow["max_gpu"],
                "max_vram_mb": trow["max_vram_mb"],
            }

    # Genuine local training duration when recorded by training sessions or resource summaries
    local_dur_s: Optional[float] = None
    if _table_exists(conn, "telemetry_resource_summaries"):
        drow = conn.execute(
            "SELECT ROUND(AVG(duration_seconds), 2) AS avg_dur FROM telemetry_resource_summaries WHERE round_id = ? AND duration_seconds IS NOT NULL",
            (round_id,),
        ).fetchone()
        if drow and drow["avg_dur"] is not None:
            local_dur_s = float(drow["avg_dur"])

    if local_dur_s is None and _table_exists(conn, "telemetry_training_sessions"):
        srows = conn.execute(
            "SELECT training_started_at, training_completed_at FROM telemetry_training_sessions WHERE round_id = ?",
            (round_id,),
        ).fetchall()
        durs = [
            d for d in (_duration_seconds(r["training_started_at"], r["training_completed_at"]) for r in srows) if d is not None
        ]
        if durs:
            local_dur_s = round(sum(durs) / len(durs), 2)

    now_ts = now_utc_iso()
    existing_rec = conn.execute(
        "SELECT recorded_at FROM federation_round_metrics WHERE round_id = ?",
        (round_id,),
    ).fetchone()
    recorded_at = existing_rec["recorded_at"] if existing_rec else now_ts

    conn.execute(
        """
        INSERT INTO federation_round_metrics (
            round_id, federation_job_id, round_number, round_status,
            expected_participant_count, participating_hospital_count,
            successful_update_count, failed_update_count, rejected_update_count, quarantined_update_count,
            round_started_at, round_completed_at, round_duration_seconds, local_training_duration_seconds,
            aggregation_started_at, aggregation_completed_at, aggregation_duration_seconds,
            global_model_id, global_model_version, aggregation_method, aggregation_metadata,
            evaluation_id, evaluation_accuracy, evaluation_precision, evaluation_recall, evaluation_f1, evaluation_loss, evaluation_sample_count,
            promotion_decision_id, promotion_decision,
            dp_entry_count, dp_max_round_epsilon, dp_max_cumulative_epsilon,
            telemetry_sample_count, avg_cpu_percent, max_cpu_percent, avg_ram_percent, max_ram_mb,
            avg_gpu_utilization_percent, max_gpu_utilization_percent, max_vram_used_mb,
            recorded_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(round_id) DO UPDATE SET
            federation_job_id = excluded.federation_job_id,
            round_number = excluded.round_number,
            round_status = excluded.round_status,
            expected_participant_count = excluded.expected_participant_count,
            participating_hospital_count = excluded.participating_hospital_count,
            successful_update_count = excluded.successful_update_count,
            failed_update_count = excluded.failed_update_count,
            rejected_update_count = excluded.rejected_update_count,
            quarantined_update_count = excluded.quarantined_update_count,
            round_started_at = excluded.round_started_at,
            round_completed_at = excluded.round_completed_at,
            round_duration_seconds = excluded.round_duration_seconds,
            local_training_duration_seconds = COALESCE(excluded.local_training_duration_seconds, federation_round_metrics.local_training_duration_seconds),
            aggregation_started_at = excluded.aggregation_started_at,
            aggregation_completed_at = excluded.aggregation_completed_at,
            aggregation_duration_seconds = excluded.aggregation_duration_seconds,
            global_model_id = excluded.global_model_id,
            global_model_version = excluded.global_model_version,
            aggregation_method = excluded.aggregation_method,
            aggregation_metadata = excluded.aggregation_metadata,
            evaluation_id = excluded.evaluation_id,
            evaluation_accuracy = excluded.evaluation_accuracy,
            evaluation_precision = excluded.evaluation_precision,
            evaluation_recall = excluded.evaluation_recall,
            evaluation_f1 = excluded.evaluation_f1,
            evaluation_loss = excluded.evaluation_loss,
            evaluation_sample_count = excluded.evaluation_sample_count,
            promotion_decision_id = excluded.promotion_decision_id,
            promotion_decision = excluded.promotion_decision,
            dp_entry_count = excluded.dp_entry_count,
            dp_max_round_epsilon = excluded.dp_max_round_epsilon,
            dp_max_cumulative_epsilon = excluded.dp_max_cumulative_epsilon,
            telemetry_sample_count = excluded.telemetry_sample_count,
            avg_cpu_percent = excluded.avg_cpu_percent,
            max_cpu_percent = excluded.max_cpu_percent,
            avg_ram_percent = excluded.avg_ram_percent,
            max_ram_mb = excluded.max_ram_mb,
            avg_gpu_utilization_percent = excluded.avg_gpu_utilization_percent,
            max_gpu_utilization_percent = excluded.max_gpu_utilization_percent,
            max_vram_used_mb = excluded.max_vram_used_mb,
            updated_at = excluded.updated_at
        """,
        (
            round_id,
            job_id,
            rnd["round_number"],
            rnd["status"],
            len(expected),
            len(part_set),
            successful_count,
            failed_count,
            rejected_count,
            quarantined_count,
            round_started_at,
            round_completed_at,
            round_duration_s,
            local_dur_s,
            rnd["aggregation_started_at"],
            rnd["aggregation_completed_at"],
            agg_duration_s,
            gm_id,
            gm_ver,
            agg_method,
            json.dumps(agg_meta) if agg_meta is not None else None,
            ev["evaluation_id"] if ev else None,
            ev["accuracy"] if ev else None,
            ev["precision"] if ev else None,
            ev["recall"] if ev else None,
            ev["f1"] if ev else None,
            eval_loss,
            ev["sample_count"] if ev else None,
            promo["promotion_decision_id"] if promo else None,
            promo["decision"] if promo else None,
            int(dp_row["dp_count"] or 0) if dp_row else 0,
            dp_row["max_round_eps"] if dp_row else None,
            dp_row["max_cum_eps"] if dp_row else None,
            tel_stats["sample_count"],
            tel_stats["avg_cpu"],
            tel_stats["max_cpu"],
            tel_stats["avg_ram"],
            tel_stats["max_ram_mb"],
            tel_stats["avg_gpu"],
            tel_stats["max_gpu"],
            tel_stats["max_vram_mb"],
            recorded_at,
            now_ts,
        ),
    )
    row = conn.execute("SELECT * FROM federation_round_metrics WHERE round_id = ?", (round_id,)).fetchone()
    return _format_round_metric(dict(row)) if row else None


def _format_round_metric(row: Dict[str, Any]) -> Dict[str, Any]:
    if row.get("aggregation_metadata") and isinstance(row["aggregation_metadata"], str):
        row["aggregation_metadata"] = _safe_json_loads(row["aggregation_metadata"], {})
    return row


def sync_round_metrics(db_path: Optional[str] = None, round_id: Optional[str] = None, global_model_id: Optional[str] = None) -> Dict[str, Any]:
    resolved = init_history_tables(db_path)
    synced = 0
    with _connect(resolved) as conn:
        if not _table_exists(conn, "federation_rounds"):
            return {"synced": 0}
        target_round_id = round_id
        if not target_round_id and global_model_id and _table_exists(conn, "global_model_versions"):
            g = conn.execute(
                "SELECT round_id FROM global_model_versions WHERE global_model_id = ? LIMIT 1",
                (global_model_id,),
            ).fetchone()
            target_round_id = g["round_id"] if g else None

        if target_round_id:
            rounds = conn.execute("SELECT * FROM federation_rounds WHERE round_id = ?", (target_round_id,)).fetchall()
        else:
            rounds = conn.execute("SELECT * FROM federation_rounds ORDER BY created_at ASC").fetchall()

        for r in rounds:
            _compute_and_upsert_round(conn, r)
            synced += 1
        conn.commit()
    return {"synced": synced}


class FederationHistoryStorage:
    def __init__(self, db_path: Optional[str] = None):
        self.db_path = init_history_tables(db_path)

    def sync(self, round_id: Optional[str] = None) -> Dict[str, Any]:
        return sync_round_metrics(self.db_path, round_id=round_id)

    def list_round_history(self, filters: Dict[str, Any]) -> Dict[str, Any]:
        sync_round_metrics(self.db_path, round_id=filters.get("round_id"))

        where = []
        params: List[Any] = []
        if filters.get("federation_job_id"):
            where.append("m.federation_job_id = ?")
            params.append(filters["federation_job_id"])
        if filters.get("round_id"):
            where.append("m.round_id = ?")
            params.append(filters["round_id"])
        if filters.get("round_number") is not None:
            where.append("m.round_number = ?")
            params.append(int(filters["round_number"]))
        if filters.get("status"):
            where.append("m.round_status = ?")
            params.append(filters["status"])
        if filters.get("from_ts"):
            where.append("COALESCE(m.round_started_at, m.recorded_at) >= ?")
            params.append(filters["from_ts"])
        if filters.get("to_ts"):
            where.append("COALESCE(m.round_started_at, m.recorded_at) <= ?")
            params.append(filters["to_ts"])
        if filters.get("hospital_id"):
            hid = filters["hospital_id"]
            where.append(
                """
                (EXISTS (SELECT 1 FROM federation_updates u WHERE u.round_id = m.round_id AND u.participant_id = ?)
                 OR EXISTS (SELECT 1 FROM telemetry_samples t WHERE t.round_id = m.round_id AND t.hospital_identifier = ?)
                 OR EXISTS (SELECT 1 FROM federation_rounds fr WHERE fr.round_id = m.round_id AND fr.received_participants LIKE ?))
                """
            )
            params.extend([hid, hid, f'%"{hid}"%'])

        where_sql = ("WHERE " + " AND ".join(where)) if where else ""
        page = max(1, int(filters.get("page") or 1))
        limit = min(500, max(1, int(filters.get("limit") or 100)))
        offset = (page - 1) * limit

        with _connect(self.db_path) as conn:
            total_count = conn.execute(
                f"SELECT COUNT(*) AS cnt FROM federation_round_metrics m {where_sql}",
                params,
            ).fetchone()["cnt"]
            rows = conn.execute(
                f"""
                SELECT
                    m.*,
                    j.task AS job_task,
                    j.architecture AS job_architecture,
                    j.status AS job_status
                FROM federation_round_metrics m
                LEFT JOIN federation_jobs j ON j.federation_job_id = m.federation_job_id
                {where_sql}
                ORDER BY COALESCE(m.round_started_at, m.recorded_at) DESC, m.round_number DESC
                LIMIT ? OFFSET ?
                """,
                [*params, limit, offset],
            ).fetchall()

        rounds = [_format_round_metric(dict(r)) for r in rows]
        return {"total_count": total_count, "rounds": rounds, "page": page, "limit": limit}

    def get_round_detail(self, round_id: str) -> Optional[Dict[str, Any]]:
        sync_round_metrics(self.db_path, round_id=round_id)
        with _connect(self.db_path) as conn:
            m = conn.execute(
                """
                SELECT
                    m.*,
                    j.task AS job_task,
                    j.architecture AS job_architecture,
                    j.status AS job_status
                FROM federation_round_metrics m
                LEFT JOIN federation_jobs j ON j.federation_job_id = m.federation_job_id
                WHERE m.round_id = ?
                """,
                (round_id,),
            ).fetchone()
            if not m:
                return None

            metric = _format_round_metric(dict(m))
            rnd = conn.execute("SELECT * FROM federation_rounds WHERE round_id = ?", (round_id,)).fetchone()
            rnd_dict = dict(rnd) if rnd else None
            if rnd_dict:
                for jf in ("expected_participants", "received_participants", "accepted_participants", "rejected_participants", "quarantined_participants"):
                    rnd_dict[jf] = _safe_json_loads(rnd_dict.get(jf), [])

            updates = [
                {
                    "update_id": u["update_id"],
                    "participant_id": u["participant_id"],
                    "model_id": u["model_id"],
                    "architecture": u["architecture"],
                    "num_train_samples": u["num_train_samples"],
                    "status": u["status"],
                    "rejection_reason": u["rejection_reason"],
                    "security_status": u["security_status"],
                    "security_reason": u["security_reason"],
                    "received_at": u["received_at"],
                    "validated_at": u["validated_at"],
                    "used_in_aggregation_at": u["used_in_aggregation_at"],
                }
                for u in conn.execute(
                    "SELECT * FROM federation_updates WHERE round_id = ? ORDER BY received_at ASC",
                    (round_id,),
                ).fetchall()
            ]

            evaluations = []
            promotions = []
            if metric.get("global_model_id"):
                gm_id = metric["global_model_id"]
                evaluations = [
                    {
                        **dict(e),
                        "per_class_metrics": _safe_json_loads(e["per_class_metrics"], {}),
                        "confusion_matrix": _safe_json_loads(e["confusion_matrix"], []),
                        "inference_configuration": _safe_json_loads(e["inference_configuration"], {}),
                    }
                    for e in conn.execute(
                        "SELECT * FROM evaluation_records WHERE global_model_id = ? ORDER BY completed_at DESC",
                        (gm_id,),
                    ).fetchall()
                ]
                promotions = [
                    {
                        **dict(p),
                        "metric_summary": _safe_json_loads(p["metric_summary"], {}),
                    }
                    for p in conn.execute(
                        "SELECT * FROM promotion_decisions WHERE candidate_global_model_id = ? ORDER BY created_at DESC",
                        (gm_id,),
                    ).fetchall()
                ]

            dp_entries = [
                dict(d)
                for d in conn.execute(
                    "SELECT * FROM federation_dp_ledger WHERE round_id = ? ORDER BY created_at ASC",
                    (round_id,),
                ).fetchall()
            ]

            hospital_resources = []
            if _table_exists(conn, "telemetry_samples"):
                rows = conn.execute(
                    """
                    SELECT
                        hospital_identifier,
                        COUNT(*) AS sample_count,
                        SUM(CASE WHEN COALESCE(source_type, 'live_stream') = 'live_stream' THEN 1 ELSE 0 END) AS live_sample_count,
                        SUM(CASE WHEN COALESCE(source_type, 'live_stream') != 'live_stream' THEN 1 ELSE 0 END) AS imported_sample_count,
                        MIN(timestamp) AS first_sample_at,
                        MAX(timestamp) AS last_sample_at,
                        ROUND(AVG(cpu_percent), 2) AS avg_cpu_percent,
                        ROUND(MAX(cpu_percent), 2) AS max_cpu_percent,
                        ROUND(AVG(ram_percent), 2) AS avg_ram_percent,
                        ROUND(MAX(ram_used_mb), 2) AS max_ram_used_mb,
                        ROUND(AVG(gpu_utilization_percent), 2) AS avg_gpu_utilization_percent,
                        ROUND(MAX(gpu_utilization_percent), 2) AS max_gpu_utilization_percent,
                        ROUND(MAX(gpu_memory_used_mb), 2) AS max_vram_used_mb,
                        ROUND(MAX(gpu_memory_total_mb), 2) AS total_vram_mb
                    FROM telemetry_samples
                    WHERE round_id = ?
                    GROUP BY hospital_identifier
                    ORDER BY hospital_identifier ASC
                    """,
                    (round_id,),
                ).fetchall()
                hospital_resources = [dict(r) for r in rows]

            resource_summaries = []
            if _table_exists(conn, "telemetry_resource_summaries"):
                srows = conn.execute(
                    "SELECT * FROM telemetry_resource_summaries WHERE round_id = ? ORDER BY hospital_identifier ASC",
                    (round_id,),
                ).fetchall()
                resource_summaries = [
                    {
                        **dict(r),
                        "gpu_utilization_available": bool(r["gpu_utilization_available"]),
                        "has_timestamped_samples": bool(r["has_timestamped_samples"]),
                    }
                    for r in srows
                ]

        return {
            "metrics": metric,
            "round": rnd_dict,
            "updates": updates,
            "evaluations": evaluations,
            "promotions": promotions,
            "dp_entries": dp_entries,
            "hospital_resources": hospital_resources,
            "resource_summaries": resource_summaries,
        }
