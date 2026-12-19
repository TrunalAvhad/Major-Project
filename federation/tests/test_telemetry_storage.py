import sqlite3

from federation.models import FederationJob, FederationParticipant, FederationRound
from federation.storage import FederationStorage
from federation.telemetry_storage import TelemetryStorage


def test_sqlite_telemetry_storage_preserves_existing_federation_tables_and_persists_indefinitely(tmp_path):
    db_path = str(tmp_path / "federation_metadata.db")
    art_dir = str(tmp_path / "artifacts")

    fed = FederationStorage(db_path, art_dir)
    fed.save_job(FederationJob(
        federation_job_id="JOB_T1",
        task="Malaria",
        task_type="image_classification",
        architecture="resnet18",
        num_classes=2,
        class_mapping={"Normal": 0, "Malaria": 1},
        expected_participants=["HOSP_1"],
        minimum_participants=1,
        deadline="2099-01-01T00:00:00+00:00",
        training_requirements={},
        aggregation_configuration={"strategy": "fedavg"},
    ))
    fed.save_participant(FederationParticipant(
        participant_id="PART_H1",
        federation_job_id="JOB_T1",
        hospital_identifier="HOSP_1",
        authorization_status="APPROVED",
        expected_status="EXPECTED",
    ))
    fed.save_round(FederationRound(
        round_id="JOB_T1_R1",
        federation_job_id="JOB_T1",
        round_number=1,
        expected_participants=["HOSP_1"],
        minimum_participants=1,
        deadline="2099-01-01T00:00:00+00:00",
    ))

    tel = TelemetryStorage(db_path)

    # Round 1 samples (GPU)
    r1 = tel.ingest_sample({
        "hospital_identifier": "HOSP_1",
        "federation_job_id": "JOB_T1",
        "round_id": "JOB_T1_R1",
        "session_id": "RUN_R1",
        "timestamp": "2025-01-01T10:00:00+00:00",
        "training_status": "TRAINING",
        "training_epoch": 1,
        "metrics": {
            "cpu_percent": 55.0,
            "cpu_cores": 8,
            "cpu_frequency_mhz": 3100.0,
            "ram_total_mb": 16384.0,
            "ram_used_mb": 8192.0,
            "ram_available_mb": 8192.0,
            "ram_percent": 50.0,
            "gpu_available": True,
            "gpu_name": "RTX 3050",
            "gpu_percent": 78.0,
            "gpu_memory_total_mb": 4096.0,
            "vram_used_mb": 2048.0,
            "vram_free_mb": 2048.0,
            "vram_percent": 50.0,
            "disk_total_gb": 500.0,
            "disk_used_gb": 200.0,
            "disk_percent": 40.0,
            "process_memory_mb": 512.0,
        },
        "hardware_metadata": {
            "cpu_model": "Ryzen 7",
            "cpu_physical_cores": 8,
            "cpu_logical_cores": 16,
            "ram_total_mb": 16384.0,
            "gpu_available": True,
            "gpu_name": "RTX 3050",
            "vram_total_mb": 4096.0,
            "os_info": "Windows-11",
            "python_version": "3.13.9",
            "pytorch_version": "2.6.0",
            "cuda_available": True,
            "cuda_version": "12.6",
        },
    })
    assert r1["sample"]["participant_id"] == "PART_H1"

    # Round 2 sample (CPU-only node)
    tel.ingest_sample({
        "hospital_identifier": "HOSP_2",
        "federation_job_id": "JOB_T1",
        "round_id": "JOB_T1_R2",
        "session_id": "RUN_R2",
        "timestamp": "2026-12-15T10:00:00+00:00",
        "training_status": "COMPLETED",
        "metrics": {"cpu_percent": 33.0, "ram_percent": 40.0, "gpu_available": False},
    })

    # Re-open TelemetryStorage (simulates application restart)
    tel2 = TelemetryStorage(db_path)
    hist = tel2.query_history({"federation_job_id": "JOB_T1", "downsample": False})
    assert hist["total_count"] == 2
    assert hist["samples"][0]["timestamp"] == "2025-01-01T10:00:00+00:00"
    assert hist["samples"][1]["gpu_utilization_percent"] is None

    # Verify existing federation tables remain untouched
    with sqlite3.connect(db_path) as conn:
        assert conn.execute("SELECT COUNT(*) FROM federation_jobs").fetchone()[0] == 1
        assert conn.execute("SELECT COUNT(*) FROM federation_participants").fetchone()[0] == 1
        assert conn.execute("SELECT COUNT(*) FROM federation_rounds").fetchone()[0] == 1


def test_historical_resource_statistics_import_idempotent_without_fabricating_series(tmp_path):
    import json

    db_path = str(tmp_path / "federation_metadata.db")
    work = tmp_path / "medfl_ml_work"
    hosp_dir = work / "HOSP_999999"
    arch_dir = hosp_dir / "trained" / "mobilenet_v3_small"
    arch_dir.mkdir(parents=True)
    (hosp_dir / ".hospital_id").write_text("HOSP_999999", encoding="utf-8")

    run_id = "FED_JOB_MAL_MNV3S_CLS2_V4_20261216_085834"
    (arch_dir / f"{run_id}_run.json").write_text(
        json.dumps({
            "model_id": run_id,
            "job_id": "JOB_MAL_MNV3S_CLS2_V4",
            "round_id": "JOB_MAL_MNV3S_CLS2_V4_R1",
            "started_at": "2026-12-16T08:58:34.459798",
        }),
        encoding="utf-8",
    )
    (arch_dir / f"{run_id}_training_result.json").write_text(
        json.dumps({
            "model_id": run_id,
            "architecture": "mobilenet_v3_small",
            "epochs_run": 3,
            "training_duration_seconds": 378.11,
            "generated_at": "2026-12-16T03:40:00+00:00",
        }),
        encoding="utf-8",
    )
    (arch_dir / f"{run_id}_resource_statistics.json").write_text(
        json.dumps({
            "hardware": {
                "timestamp": "2026-12-16T03:28:42.633853+00:00",
                "cpu": {"processor": "Intel", "physical_cores": 6, "logical_cores": 12, "utilization_percent": 8.9},
                "ram": {"total_mb": 7830.0, "available_mb": 767.0, "utilization_percent": 90.2},
                "gpu": {"cuda_available": True, "gpu_name": "GTX 1650", "total_vram_mb": 4096.0, "free_vram_mb": 3296.0},
                "storage": {"total_mb": 491520.0, "free_mb": 163840.0, "utilization_percent": 66.7},
            },
            "training_configuration": {"model_id": run_id, "epochs": 3},
            "monitor_summary": {
                "sample_count": 371,
                "peak_cpu_percent": 89.9,
                "average_cpu_percent": 40.05,
                "peak_ram_mb": 7618.34,
                "peak_vram_mb": 4059.24,
                "peak_gpu_utilization_percent": 87.0,
                "gpu_utilization_available": True,
                "duration_seconds": 398.64,
            },
            "actual_training_duration_seconds": 378.11,
            "measured_samples_per_second": 83.47,
            "cuda_oom_event_count": 0,
        }),
        encoding="utf-8",
    )

    tel = TelemetryStorage(db_path)
    first = tel.import_historical_work_dir(str(work))
    assert first["files_scanned"] == 1
    assert first["imported_samples"] == 1  # only the real initial hardware snapshot, NOT 371 fabricated points
    assert first["imported_summaries"] == 1
    assert first["per_hospital"]["HOSP_999999"] == 1

    # Re-running import must be strictly idempotent (zero duplicates)
    second = tel.import_historical_work_dir(str(work))
    assert second["imported_samples"] == 0
    assert second["imported_summaries"] == 0

    filtered = tel.query_history({"hospital_identifier": "HOSP_999999", "training_run_id": run_id, "downsample": False})
    assert filtered["total_count"] == 1
    assert filtered["samples"][0]["source_type"] == "imported_hardware_snapshot"
    assert filtered["samples"][0]["gpu_utilization_percent"] is None

    summaries = tel.get_resource_summaries({"training_run_id": run_id})
    assert len(summaries) == 1
    assert summaries[0]["summary_label"] == "training_resource_summary"
    assert summaries[0]["sample_count"] == 371
    assert summaries[0]["has_timestamped_samples"] is False
