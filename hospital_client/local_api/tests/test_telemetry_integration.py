import json
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from hospital_client.local_api import server


@pytest.fixture
def mock_backend_and_ml(tmp_path, monkeypatch):
    received = []
    lock = threading.Lock()

    class BackendHandler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            with lock:
                received.append({
                    "path": self.path,
                    "auth": self.headers.get("Authorization"),
                    "body": body,
                })
            self.send_response(201)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"success": true}')

    backend_srv = ThreadingHTTPServer(("127.0.0.1", 0), BackendHandler)
    threading.Thread(target=backend_srv.serve_forever, daemon=True).start()
    backend_url = f"http://127.0.0.1:{backend_srv.server_address[1]}/api/v1"

    work = tmp_path / "work"
    monkeypatch.setattr(server, "WORK_DIR", str(work))
    monkeypatch.setattr(server, "BACKEND_URL", backend_url)
    monkeypatch.setattr(server, "ORIGINS", {"http://localhost:5173"})
    monkeypatch.setenv("TELEMETRY_INTERVAL_SECONDS", "0.2")
    monkeypatch.setenv("TELEMETRY_IDLE_INTERVAL_SECONDS", "0.2")

    tokens = {
        "tok_hosp_a": {"user_id": "USR_A", "role": "hospital_operator", "hospital_id": "HOSP_A"},
        "tok_hosp_b": {"user_id": "USR_B", "role": "hospital_operator", "hospital_id": "HOSP_B"},
    }
    monkeypatch.setattr(server, "verify_token", lambda tok: tokens[tok])

    ml_srv = server.make_server(0)
    threading.Thread(target=ml_srv.serve_forever, daemon=True).start()
    ml_url = f"http://127.0.0.1:{ml_srv.server_address[1]}/api/ml"

    yield ml_url, received, lock

    server._stop_all_telemetry()
    ml_srv.shutdown()
    ml_srv.server_close()
    backend_srv.shutdown()
    backend_srv.server_close()


def test_local_api_streams_real_telemetry_during_train_job_and_stops_on_completion(mock_backend_and_ml, tmp_path):
    ml_url, received, lock = mock_backend_and_ml
    ws = server.Workspace("HOSP_A")
    # Authenticate once so server caches HOSP_A token
    server.authenticate({"Authorization": "Bearer tok_hosp_a"})

    cmd = [sys.executable, "-c", "import time; time.sleep(1.0); print('done')"]
    meta = {"model_id": "RUN_TEST_1", "job_id": "JOB_T1", "round_id": "JOB_T1_R1"}
    job = server.start_job("train", cmd, lambda j: {"ok": True}, meta=meta, owner="HOSP_A")

    # Query /api/ml/telemetry/status while job is running (allow brief thread startup)
    st = {"active": False}
    deadline = time.time() + 2.0
    while not st.get("active") and time.time() < deadline:
        req = urllib.request.Request(
            f"{ml_url}/telemetry/status",
            headers={"Authorization": "Bearer tok_hosp_a", "Origin": "http://localhost:5173"},
        )
        with urllib.request.urlopen(req, timeout=5) as r:
            st = json.load(r)
        if not st.get("active"):
            time.sleep(0.05)
    assert st["active"] is True

    deadline = time.time() + 5.0
    while job.status == "running" and time.time() < deadline:
        time.sleep(0.05)

    assert job.status == "succeeded"
    time.sleep(0.15)  # allow final COMPLETED push

    with lock:
        assert len(received) >= 2
        assert received[0]["path"] == "/api/v1/telemetry/hardware"
        assert received[0]["auth"] == "Bearer tok_hosp_a"
        assert received[0]["body"]["federation_job_id"] == "JOB_T1"
        assert received[0]["body"]["round_id"] == "JOB_T1_R1"
        assert 0.0 <= received[0]["body"]["metrics"]["cpu_percent"] <= 100.0
        assert received[0]["body"]["metrics"]["ram_used_mb"] > 0
        assert any(r["body"]["training_status"] == "COMPLETED" for r in received)

    # Persistent heartbeat keeps running in IDLE state after training completes
    req_after = urllib.request.Request(
        f"{ml_url}/telemetry/status",
        headers={"Authorization": "Bearer tok_hosp_a", "Origin": "http://localhost:5173"},
    )
    with urllib.request.urlopen(req_after, timeout=5) as r:
        st_after = json.load(r)
    assert st_after["active"] is True
    assert st_after["heartbeat"] is not None

    with server._telemetry_lock:
        assert job.id not in server._telemetry_publishers


def test_local_api_starts_idle_heartbeat_on_auth_for_two_hospitals(mock_backend_and_ml):
    ml_url, received, lock = mock_backend_and_ml
    for tok in ("tok_hosp_a", "tok_hosp_b"):
        req = urllib.request.Request(
            f"{ml_url}/telemetry/status",
            headers={"Authorization": f"Bearer {tok}", "Origin": "http://localhost:5173"},
        )
        with urllib.request.urlopen(req, timeout=5) as r:
            body = json.load(r)
            assert body["active"] is True

    deadline = time.time() + 2.5
    while time.time() < deadline:
        with lock:
            auths = {r["auth"] for r in received}
            if {"Bearer tok_hosp_a", "Bearer tok_hosp_b"}.issubset(auths):
                break
        time.sleep(0.05)

    with lock:
        auths = {r["auth"] for r in received}
        assert "Bearer tok_hosp_a" in auths
        assert "Bearer tok_hosp_b" in auths
        assert all(r["body"]["training_status"] == "IDLE" for r in received)


def test_api_adapter_verify_participant(tmp_path):
    import os
    import subprocess
    from federation.models import FederationJob, FederationRound
    from federation.storage import FederationStorage

    db_path = str(tmp_path / "federation_metadata.db")
    art_dir = str(tmp_path / "federation_artifacts")
    storage = FederationStorage(db_path, art_dir)
    job = FederationJob(
        federation_job_id="JOB_V1",
        task="Malaria",
        task_type="image_classification",
        architecture="mobilenet_v3_small",
        num_classes=2,
        class_mapping={"Parasitized": 0, "Uninfected": 1},
        minimum_participants=1,
        expected_participants=["HOSP_A"],
        deadline="2099-01-01T00:00:00+00:00",
        training_requirements={},
        aggregation_configuration={"strategy": "fedavg"},
    )
    storage.save_job(job)
    rnd = FederationRound(
        round_id="JOB_V1_R1",
        federation_job_id="JOB_V1",
        round_number=1,
        base_model_id="SEED",
        base_model_version=1,
        base_model_checksum="abc",
        deadline="2099-01-01T00:00:00+00:00",
        minimum_participants=1,
        expected_participants=["HOSP_A"],
    )
    storage.save_round(rnd)

    repo_root = server.REPO_ROOT
    adapter = os.path.join(repo_root, "federation", "api_adapter.py")
    env = {**os.environ, "PYTHONPATH": repo_root}

    def run_adapter(payload):
        proc = subprocess.run(
            [sys.executable, adapter],
            cwd=str(tmp_path),
            env=env,
            input=json.dumps(payload),
            capture_output=True,
            text=True,
            check=True,
        )
        return json.loads(proc.stdout)

    ok = run_adapter({"action": "verify_participant", "job_id": "JOB_V1", "participant_id": "HOSP_A", "round_id": "JOB_V1_R1"})
    assert ok["success"] is True and ok["authorized"] is True

    denied = run_adapter({"action": "verify_participant", "job_id": "JOB_V1", "participant_id": "HOSP_EVIL", "round_id": "JOB_V1_R1"})
    assert denied["success"] is True and denied["authorized"] is False

    bad_round = run_adapter({"action": "verify_participant", "job_id": "JOB_V1", "participant_id": "HOSP_A", "round_id": "OTHER_R1"})
    assert bad_round["success"] is True and bad_round["authorized"] is False
