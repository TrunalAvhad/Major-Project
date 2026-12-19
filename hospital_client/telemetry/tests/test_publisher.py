import json
import threading
import time
import urllib.error

import pytest

from hospital_client.resource_training import monitor as monitor_module
from hospital_client.resource_training.policy import default_policy
from hospital_client.telemetry.publisher import TelemetryPublisher, build_telemetry_payload


@pytest.fixture(autouse=True)
def _reset_probe_cache():
    monitor_module._probe_unavailable = False
    yield
    monitor_module._probe_unavailable = False


def test_build_telemetry_payload_handles_cpu_only_without_fabricating_zeros():
    snapshot = {
        "timestamp": "2026-12-15T05:30:00+00:00",
        "cpu": {"processor": "x86_64", "physical_cores": 4, "logical_cores": 8, "utilization_percent": 42.5},
        "ram": {"total_mb": 16384.0, "used_mb": 8192.0, "available_mb": 8192.0, "utilization_percent": 50.0},
        "gpu": {
            "cuda_available": False,
            "gpu_name": None,
            "gpu_utilization_percent": None,
            "vram_total_mb": None,
            "vram_used_mb": None,
            "vram_free_mb": None,
            "vram_utilization_percent": None,
        },
    }
    payload = build_telemetry_payload(
        snapshot,
        training_status="TRAINING",
        training_run_id="run_1",
        federation_job_id="JOB_1",
        round_id="JOB_1_R1",
        include_metadata=True,
    )
    assert payload["training_status"] == "TRAINING"
    assert payload["metrics"]["cpu_percent"] == 42.5
    assert payload["metrics"]["gpu_available"] is False
    assert payload["metrics"]["gpu_percent"] is None
    assert payload["metrics"]["vram_used_mb"] is None
    assert payload["metrics"]["vram_free_mb"] is None
    assert payload["hardware_metadata"]["gpu_available"] is False
    assert payload["hardware_metadata"]["gpu_name"] is None


def test_build_telemetry_payload_sanitizes_invalid_numbers():
    snapshot = {
        "timestamp": "2026-12-15T05:30:00+00:00",
        "cpu": {"utilization_percent": 150.0},  # invalid > 100
        "ram": {"used_mb": -10.0, "available_mb": float("nan"), "utilization_percent": 55.0},
        "gpu": {"cuda_available": True, "gpu_name": "RTX Test", "gpu_utilization_percent": 75.0, "vram_used_mb": 1024.0, "vram_free_mb": 3072.0, "vram_utilization_percent": 25.0},
    }
    payload = build_telemetry_payload(snapshot, include_metadata=False)
    assert "hardware_metadata" not in payload
    assert payload["metrics"]["cpu_percent"] is None
    assert payload["metrics"]["ram_used_mb"] is None
    assert payload["metrics"]["ram_available_mb"] is None
    assert payload["metrics"]["gpu_percent"] == 75.0


def test_publisher_lifecycle_no_duplicate_threads_and_handles_failures():
    received = []
    attempts = {"count": 0}
    lock = threading.Lock()

    def flaky_post(url, body_bytes, token):
        with lock:
            attempts["count"] += 1
            if attempts["count"] == 1:
                raise ConnectionError("transient failure")
            received.append((url, json.loads(body_bytes.decode("utf-8")), token))

    policy = default_policy()
    policy.monitor_interval_seconds = 0.05
    pub = TelemetryPublisher(
        backend_url="https://localhost:5000/api/v1",
        token_supplier=lambda: "tok_hospital_a",
        training_run_id="run_abc",
        federation_job_id="JOB_X",
        round_id="JOB_X_R1",
        interval_seconds=0.2,
        policy=policy,
        post_fn=flaky_post,
    )

    pub.start()
    first_thread = pub._thread
    # Duplicate start must not create a second thread
    pub.start()
    assert pub._thread is first_thread
    assert pub.is_running()

    deadline = time.time() + 2.0
    while len(received) < 2 and time.time() < deadline:
        time.sleep(0.05)

    pub.stop(final_status="COMPLETED")
    assert not pub.is_running()
    assert len(received) >= 2
    assert received[-1][1]["training_status"] == "COMPLETED"
    assert received[0][0] == "https://localhost:5000/api/v1/telemetry/hardware"
    assert received[0][2] == "tok_hospital_a"


def test_publisher_skips_4xx_without_crashing():
    calls = {"n": 0}

    def reject_403(url, body_bytes, token):
        calls["n"] += 1
        raise urllib.error.HTTPError(url, 403, "Forbidden", {}, None)

    policy = default_policy()
    policy.monitor_interval_seconds = 0.05
    pub = TelemetryPublisher(
        backend_url="http://localhost:5000/api/v1",
        token_supplier=lambda: "tok_bad",
        interval_seconds=0.2,
        policy=policy,
        post_fn=reject_403,
    )
    pub.start()
    time.sleep(0.25)
    pub.stop(final_status="FAILED")
    assert not pub.is_running()
    assert calls["n"] >= 1
    assert pub.stats()["error_count"] >= 1


def test_publisher_supports_idle_heartbeat_and_training_context_transitions():
    received = []
    lock = threading.Lock()

    def capture(url, body_bytes, token):
        with lock:
            received.append(json.loads(body_bytes.decode("utf-8")))

    policy = default_policy()
    policy.monitor_interval_seconds = 0.05
    pub = TelemetryPublisher(
        backend_url="https://localhost:5000/api/v1",
        token_supplier=lambda: "tok_hosp",
        training_status="IDLE",
        interval_seconds=0.2,
        idle_interval_seconds=0.2,
        policy=policy,
        post_fn=capture,
    )
    pub.start()
    deadline = time.time() + 1.5
    while len(received) < 1 and time.time() < deadline:
        time.sleep(0.05)
    assert received[0]["training_status"] == "IDLE"

    pub.set_context(training_status="TRAINING", training_run_id="RUN_42", federation_job_id="JOB_42", round_id="JOB_42_R1")
    deadline = time.time() + 1.5
    while not any(r.get("training_status") == "TRAINING" and r.get("training_run_id") == "RUN_42" for r in received) and time.time() < deadline:
        time.sleep(0.05)
    assert any(r.get("training_status") == "TRAINING" and r.get("federation_job_id") == "JOB_42" for r in received)

    pub.clear_training_context(final_status="COMPLETED")
    assert pub.is_running()
    assert any(r.get("training_status") == "COMPLETED" and r.get("training_run_id") == "RUN_42" for r in received)
    pub.stop(final_status=None)
    assert not pub.is_running()
