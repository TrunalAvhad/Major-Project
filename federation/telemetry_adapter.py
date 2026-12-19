"""
Fast stdlib-only stdin/stdout adapter for SQLite telemetry persistence in `federation_metadata.db`.
Imports only Python stdlib (zero PyTorch overhead) so Node.js can persist and query
telemetry cleanly across platforms without native C++ npm dependencies.
"""
import json
import sys

from federation.telemetry_storage import TelemetryStorage


def _handle(storage: TelemetryStorage, req: dict) -> dict:
    action = req.get("action")
    if action == "ingest":
        res = storage.ingest_sample(req["payload"])
        return {"success": True, **res}
    if action == "live":
        res = storage.get_latest_by_hospital(job_id=req.get("job_id"), hospital_id=req.get("hospital_id"))
        return {"success": True, **res}
    if action == "history":
        res = storage.query_history(req.get("filters") or {})
        return {"success": True, **res}
    if action == "inventory":
        inv = storage.get_hardware_inventory(hospital_id=req.get("hospital_id"))
        return {"success": True, "inventory": inv}
    if action == "sessions":
        res = storage.get_training_sessions(req.get("filters") or {})
        return {"success": True, **res}
    if action == "stats":
        stats = storage.get_aggregated_stats(req.get("filters") or {})
        return {"success": True, "stats": stats}
    if action == "summaries":
        summaries = storage.get_resource_summaries(req.get("filters") or {})
        return {"success": True, "summaries": summaries}
    if action == "import_history":
        res = storage.import_historical_work_dir(req.get("work_dir"))
        return {"success": True, **res}
    return {"success": False, "error": f"Unknown telemetry action: {action}"}


def main() -> None:
    try:
        raw = sys.stdin.read()
        if not raw.strip():
            print(json.dumps({"success": False, "error": "No input provided"}))
            return
        req = json.loads(raw)
        storage = TelemetryStorage(req.get("db_path"))
        out = _handle(storage, req)
        print(json.dumps(out))
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)


if __name__ == "__main__":
    main()
