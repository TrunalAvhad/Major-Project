import json
import sqlite3
import subprocess
import sys

from federation.history_storage import FederationHistoryStorage, init_history_tables, sync_round_metrics
from federation.models import (
    EvaluationRecord,
    FederationJob,
    FederationRound,
    FederationUpdate,
    GlobalModelStatus,
    GlobalModelVersion,
    PromotionDecision,
    PromotionDecisionValue,
    RoundStatus,
    UpdateStatus,
)
from federation.storage import FederationStorage
from federation.telemetry_storage import TelemetryStorage


def test_history_storage_migration_sync_and_aggregation(tmp_path, monkeypatch):
    db_path = str(tmp_path / "federation_metadata.db")
    art_dir = str(tmp_path / "artifacts")
    monkeypatch.setenv("FEDERATION_DB_PATH", db_path)

    fed = FederationStorage(db_path, art_dir)

    # Idempotent migration check + existing tables preserved
    init_history_tables(db_path)
    init_history_tables(db_path)

    fed.save_job(
        FederationJob(
            federation_job_id="JOB_M14_1",
            task="Malaria",
            task_type="image_classification",
            architecture="mobilenet_v3_small",
            num_classes=2,
            class_mapping={"Parasitized": 0, "Uninfected": 1},
            expected_participants=["HOSP_A", "HOSP_B", "HOSP_C"],
            minimum_participants=2,
            deadline="2099-01-01T00:00:00+00:00",
            training_requirements={"epochs": 2},
            aggregation_configuration={"strategy": "fedavg"},
        )
    )

    rnd1 = FederationRound(
        round_id="JOB_M14_1_R1",
        federation_job_id="JOB_M14_1",
        round_number=1,
        expected_participants=["HOSP_A", "HOSP_B", "HOSP_C"],
        minimum_participants=2,
        deadline="2099-01-01T00:00:00+00:00",
        status=RoundStatus.COMPLETED,
        received_participants=["HOSP_A", "HOSP_B", "HOSP_C"],
        accepted_participants=["HOSP_A", "HOSP_B"],
        rejected_participants=["HOSP_C"],
        created_at="2026-12-20T10:00:00+00:00",
        opened_at="2026-12-20T10:00:05+00:00",
        closed_at="2026-12-20T10:05:05+00:00",
        aggregation_started_at="2026-12-20T10:05:05+00:00",
        aggregation_completed_at="2026-12-20T10:05:25+00:00",
    )
    fed.save_round(rnd1)

    for idx, (hosp, status) in enumerate(
        [
            ("HOSP_A", UpdateStatus.USED_IN_AGGREGATION),
            ("HOSP_B", UpdateStatus.ACCEPTED),
            ("HOSP_C", UpdateStatus.REJECTED),
        ],
        start=1,
    ):
        fed.save_update(
            FederationUpdate(
                update_id=f"UPD_{idx}",
                federation_job_id="JOB_M14_1",
                round_id="JOB_M14_1_R1",
                participant_id=hosp,
                model_id=f"LOCAL_{hosp}",
                architecture="mobilenet_v3_small",
                artifact_location=str(tmp_path / f"upd_{idx}.pt"),
                artifact_checksum="abc",
                parameter_count=100,
                parameter_metadata={},
                num_train_samples=100,
                training_configuration={},
                status=status,
                rejection_reason="norm outlier" if status == UpdateStatus.REJECTED else "",
            )
        )

    fed.record_dp_round(
        federation_job_id="JOB_M14_1",
        round_id="JOB_M14_1_R1",
        participant_id="HOSP_A",
        noise_multiplier=1.1,
        sample_rate=0.05,
        steps=20,
        delta=1e-5,
        round_epsilon=0.85,
        cumulative_epsilon=0.85,
    )

    metrics_file = tmp_path / "eval_metrics.json"
    metrics_file.write_text(json.dumps({"loss": 0.3125, "accuracy": 0.91}), encoding="utf-8")

    fed.save_global_model(
        GlobalModelVersion(
            global_model_id="GM_M14_V1",
            task="Malaria",
            task_type="image_classification",
            architecture="mobilenet_v3_small",
            version=1,
            artifact_location=str(tmp_path / "gm_v1.pt"),
            artifact_checksum="def",
            artifact_size=1024,
            parameter_count=100,
            parameter_metadata={},
            federation_job_id="JOB_M14_1",
            round_id="JOB_M14_1_R1",
            source_update_ids=["UPD_1", "UPD_2"],
            aggregation_method="fedavg",
            aggregation_metadata={"num_contributors": 2},
            class_mapping={"Parasitized": 0, "Uninfected": 1},
            status=GlobalModelStatus.MAIN,
        )
    )
    fed.save_evaluation_record(
        EvaluationRecord(
            evaluation_id="EVAL_M14_1",
            global_model_id="GM_M14_V1",
            model_version=1,
            task="Malaria",
            architecture="mobilenet_v3_small",
            evaluation_dataset_id="Malaria",
            evaluation_dataset_version="v1",
            sample_count=100,
            accuracy=0.91,
            precision=0.90,
            recall=0.92,
            f1=0.91,
            per_class_metrics={},
            confusion_matrix=[[45, 5], [4, 46]],
            predictions_location=str(tmp_path / "preds.json"),
            metrics_location=str(metrics_file),
            inference_configuration={},
            status="COMPLETED",
            completed_at="2026-12-20T10:06:00+00:00",
        )
    )
    fed.save_promotion_decision(
        PromotionDecision(
            promotion_decision_id="PROMO_M14_1",
            candidate_global_model_id="GM_M14_V1",
            previous_main_global_model_id=None,
            decision=PromotionDecisionValue.PROMOTED,
            promotion_policy_version="v1",
            evaluation_record_id="EVAL_M14_1",
            reason="Improved accuracy",
            metric_summary={"accuracy": 0.91},
        )
    )

    tel = TelemetryStorage(db_path)
    # Round-linked GPU sample (HOSP_A)
    tel.ingest_sample(
        {
            "hospital_identifier": "HOSP_A",
            "federation_job_id": "JOB_M14_1",
            "round_id": "JOB_M14_1_R1",
            "timestamp": "2026-12-20T10:01:00+00:00",
            "training_status": "TRAINING",
            "metrics": {
                "cpu_percent": 60.0,
                "ram_percent": 50.0,
                "ram_used_mb": 4096.0,
                "gpu_available": True,
                "gpu_name": "GTX 1650",
                "gpu_percent": 80.0,
                "gpu_memory_total_mb": 4096.0,
                "vram_used_mb": 2048.0,
            },
        }
    )
    # Unassociated hospital idle heartbeat (round_id=None) MUST NOT attach to R1
    tel.ingest_sample(
        {
            "hospital_identifier": "HOSP_A",
            "federation_job_id": "JOB_M14_1",
            "round_id": None,
            "timestamp": "2026-12-20T09:50:00+00:00",
            "training_status": "IDLE",
            "metrics": {"cpu_percent": 99.0, "ram_percent": 95.0, "ram_used_mb": 7500.0, "gpu_available": False},
        }
    )

    # Round 2: CPU-only, no evaluation loss file
    rnd2 = FederationRound(
        round_id="JOB_M14_1_R2",
        federation_job_id="JOB_M14_1",
        round_number=2,
        expected_participants=["HOSP_B"],
        minimum_participants=1,
        deadline="2099-01-01T00:00:00+00:00",
        status=RoundStatus.OPEN,
        received_participants=["HOSP_B"],
        accepted_participants=[],
        rejected_participants=[],
        created_at="2026-12-20T11:00:00+00:00",
        opened_at="2026-12-20T11:00:05+00:00",
    )
    fed.save_round(rnd2)
    tel.ingest_sample(
        {
            "hospital_identifier": "HOSP_B",
            "federation_job_id": "JOB_M14_1",
            "round_id": "JOB_M14_1_R2",
            "timestamp": "2026-12-20T11:01:00+00:00",
            "training_status": "TRAINING",
            "metrics": {"cpu_percent": 40.0, "ram_percent": 30.0, "ram_used_mb": 2048.0, "gpu_available": False},
        }
    )

    # Repeated sync must be idempotent
    sync_round_metrics(db_path)
    res = sync_round_metrics(db_path)
    assert res["synced"] == 2

    hist = FederationHistoryStorage(db_path)
    all_rounds = hist.list_round_history({"federation_job_id": "JOB_M14_1"})
    assert all_rounds["total_count"] == 2

    d1 = hist.get_round_detail("JOB_M14_1_R1")
    assert d1 is not None
    m1 = d1["metrics"]
    assert m1["participating_hospital_count"] == 3
    assert m1["successful_update_count"] == 2
    assert m1["rejected_update_count"] == 1
    assert m1["failed_update_count"] == 1
    assert m1["round_duration_seconds"] == 320.0
    assert m1["aggregation_duration_seconds"] == 20.0
    assert m1["global_model_id"] == "GM_M14_V1"
    assert m1["evaluation_accuracy"] == 0.91
    assert m1["evaluation_f1"] == 0.91
    assert m1["evaluation_loss"] == 0.3125
    assert m1["promotion_decision"] == "PROMOTED"
    assert m1["dp_max_round_epsilon"] == 0.85
    # Only the round-linked sample was counted (cpu=60, NOT the idle cpu=99 sample)
    assert m1["telemetry_sample_count"] == 1
    assert m1["avg_cpu_percent"] == 60.0
    assert m1["max_vram_used_mb"] == 2048.0
    assert len(d1["hospital_resources"]) == 1
    assert d1["hospital_resources"][0]["hospital_identifier"] == "HOSP_A"

    # CPU-only round 2 must keep GPU/loss/completed durations as None (never fabricated 0)
    d2 = hist.get_round_detail("JOB_M14_1_R2")
    m2 = d2["metrics"]
    assert m2["round_completed_at"] is None
    assert m2["round_duration_seconds"] is None
    assert m2["evaluation_loss"] is None
    assert m2["avg_gpu_utilization_percent"] is None
    assert m2["max_vram_used_mb"] is None
    assert m2["telemetry_sample_count"] == 1

    # Filter by hospital_id and status
    hosp_b_rounds = hist.list_round_history({"hospital_id": "HOSP_B"})
    assert hosp_b_rounds["total_count"] == 2
    hosp_c_rounds = hist.list_round_history({"hospital_id": "HOSP_C"})
    assert hosp_c_rounds["total_count"] == 1
    assert hosp_c_rounds["rounds"][0]["round_id"] == "JOB_M14_1_R1"

    # Python API adapter actions via CLI stdin/stdout (mirrors Node controller)
    def call_adapter(payload):
        proc = subprocess.run(
            [sys.executable, "-m", "federation.api_adapter"],
            input=json.dumps(payload),
            text=True,
            capture_output=True,
            check=True,
        )
        return json.loads(proc.stdout)

    resp_list = call_adapter({"action": "round_history", "filters": {"status": "COMPLETED"}})
    assert resp_list["success"] is True
    assert resp_list["total_count"] == 1
    resp_detail = call_adapter({"action": "round_detail", "round_id": "JOB_M14_1_R1"})
    assert resp_detail["success"] is True
    assert resp_detail["metrics"]["global_model_id"] == "GM_M14_V1"

    # Verify schema_migrations and preservation of all 8 core federation tables
    with sqlite3.connect(db_path) as conn:
        mig = conn.execute(
            "SELECT migration_id, version FROM schema_migrations WHERE migration_id = 'm14_federation_round_metrics_v1'"
        ).fetchone()
        assert mig == ("m14_federation_round_metrics_v1", 14)
        for tbl in (
            "federation_jobs",
            "federation_rounds",
            "federation_updates",
            "global_model_versions",
            "evaluation_records",
            "promotion_decisions",
            "federation_dp_ledger",
        ):
            assert conn.execute(f"SELECT COUNT(*) FROM {tbl}").fetchone()[0] >= 1
