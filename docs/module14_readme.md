# Module 14 — Database, Audit, and Model Storage

> **Status**: Implemented (MongoDB federation Admin action audit logging + persistent SQLite historical federation round and resource metrics in `federation_metadata.db`, integrated with Admin Audit History and Admin Monitoring dashboards).

---

## 1. Module Purpose and Scope

Module 14 completes the remaining persistence and governance capabilities across MedFL's dual-database architecture without altering existing federation rules, aggregation logic, DP accounting, TLS configuration, or live Module 13 telemetry:

1. **Feature 1 — Federation Admin Action Audit Logging (MongoDB)**:
   - Records every actual Admin federation operation in the existing MongoDB `auditlogs` collection via `AuditService` (`backend/src/authentication/services/auditService.js`).
   - Captures both `SUCCESS` and `FAILURE` outcomes strictly after the operation resolves or fails, deriving actor identity exclusively from authenticated `req.user` (never trusting frontend-supplied actor IDs) and stripping credentials/tokens/sensitive fields.
   - Integrates category, job ID, hospital ID, outcome, date-range filters, and paginated inspection into the existing Admin Audit Logs view (`frontend/src/views/AuditLogsView.jsx`).
2. **Feature 2 — Persistent Historical Federation Round and Resource Metrics (SQLite)**:
   - Extends the existing SQLite database `federation_metadata.db` strictly additively via versioned migration tracking (`schema_migrations`) and the `federation_round_metrics` summary/history table (`federation/history_storage.py`).
   - Preserves all 8 existing federation tables (`federation_jobs`, `federation_participants`, `federation_rounds`, `federation_updates`, `federation_dp_ledger`, `evaluation_records`, `global_model_versions`, `promotion_decisions`) and all Module 13 `telemetry_*` tables indefinitely with zero destructive migrations and zero TTL/retention deletion.
   - Links round performance metrics, update acceptance/rejection/quarantine counts, evaluation metrics, promotion decisions, DP privacy ledger bounds, and round-associated Module 13 hardware resource metrics into queryable Admin APIs and `FederationRoundHistoryPanel.jsx`.

---

## 2. Database Responsibilities (Boundary Preserved)

| Storage Engine | Location | Owned Data |
|---|---|---|
| **MongoDB** | `MONGODB_URI` (`auditlogs`, `users`, `hospitals`, `trainingrequests`, `notifications`, `storedmodels`) | Authentication, user/hospital accounts, training requests, notifications, and **all security/Admin federation audit logs** |
| **SQLite** | `federation_metadata.db` (path overridable via `FEDERATION_DB_PATH`) | Federation jobs, participants, rounds, updates, DP ledger, evaluations, global models, promotions, Module 13 hardware telemetry, **Module 14 `schema_migrations` and `federation_round_metrics`** |
| **Filesystem** | `federation_artifacts/`, local `trained/` | Global model `.pt`/`.safetensors` checkpoints, update artifacts, evaluation prediction/metric files, local resource summary JSONs |

---

## 3. Feature 1 — Federation Admin Action Audit Logging

### Instrumented Endpoints & Action Names

Implemented in [`backend/src/controllers/federationController.js`](../backend/src/controllers/federationController.js) and [`backend/src/controllers/telemetryController.js`](../backend/src/controllers/telemetryController.js):

| Operation | Route | Action Name(s) |
|---|---|---|
| Create federation job | `POST /api/v1/federation/jobs` | `FEDERATION_JOB_CREATED` |
| Delete / archive job | `DELETE /api/v1/federation/jobs/:job_id` | `FEDERATION_JOB_ARCHIVED` or `FEDERATION_JOB_DELETED` |
| Start federation round | `POST /api/v1/federation/rounds` | `FEDERATION_ROUND_STARTED` |
| Cancel / delete round | `DELETE /api/v1/federation/rounds/:round_id` | `FEDERATION_ROUND_CANCELLED` or `FEDERATION_ROUND_DELETED` |
| Approve / reject hospital join | `POST /api/v1/federation/jobs/:job_id/participants/:hospital_id/decision` | `FEDERATION_PARTICIPATION_APPROVED` / `FEDERATION_PARTICIPATION_REJECTED` |
| Aggregate manual round | `POST /api/v1/federation/rounds/aggregate` | `FEDERATION_ROUND_AGGREGATED` |
| Evaluate global model | `POST /api/v1/federation/models/evaluate` | `FEDERATION_MODEL_EVALUATED` |
| Promote / reject global model | `POST /api/v1/federation/models/promote` | `FEDERATION_MODEL_PROMOTED` / `FEDERATION_MODEL_PROMOTION_REJECTED` |
| Start Flower server | `POST /api/v1/federation/jobs/:job_id/flower/start` | `FEDERATION_JOB_STARTED` |
| Stop Flower server | `POST /api/v1/federation/jobs/:job_id/flower/stop` | `FEDERATION_JOB_STOPPED` |
| Trigger Flower round aggregation | `POST /api/v1/federation/jobs/:job_id/flower/aggregate-now` | `FEDERATION_ROUND_AGGREGATED` |
| Import historical telemetry files | `POST /api/v1/telemetry/import-history` | `TELEMETRY_HISTORY_IMPORTED` |

### Audit Schema & Privacy Controls

- Extended [`backend/src/authentication/models/AuditLog.js`](../backend/src/authentication/models/AuditLog.js) with optional additive fields: `actor_role`, `action_category` (`AUTH`, `USER_MANAGEMENT`, `TRAINING_REQUEST`, `FEDERATION`, `TELEMETRY`, `SYSTEM`), `federation_job_id`, `round_id`, `round_number`, and `error_message` plus indexes for filtered Admin lookup.
- [`backend/src/authentication/services/auditService.js`](../backend/src/authentication/services/auditService.js) recursively sanitizes metadata (`password`, `token`, `secret`, `private_key`, `tls_cert`, `tls_key`, `authorization`, `raw_images`, `model_weights`, Bearer tokens) and returns explicit persistence status (`{ logged: true, audit_id }` / `{ logged: false, error }`).
- `GET /api/v1/admin/audit-logs` (`adminController.js`) remains strictly Admin-only (`403` for `hospital_operator` and `researcher`) and supports `action`, `action_category`, `federation_job_id`, `hospital_id`, `user_id`, `success`, `from`, `to`, `page`, and `limit`.

---

## 4. Feature 2 — Historical Federation Round & Resource Metrics

### Additive SQLite Schema (`federation/history_storage.py`)

Applied idempotently by `init_history_tables(db_path)` (called automatically on `FederationStorage` initialization and backend startup):

1. `schema_migrations`: Records `m14_federation_round_metrics_v1` (version `14`) with UTC application timestamp.
2. `federation_round_metrics`: One consolidated row per `round_id` containing:
   - **Identity & Status**: `round_id`, `federation_job_id`, `round_number`, `round_status`.
   - **Participation & Update Counts**: `expected_participant_count`, `participating_hospital_count`, `successful_update_count`, `failed_update_count`, `rejected_update_count`, `quarantined_update_count`.
   - **Durations & Timestamps**: `round_started_at`, `round_completed_at`, `round_duration_seconds`, `local_training_duration_seconds`, `aggregation_started_at`, `aggregation_completed_at`, `aggregation_duration_seconds` (`NULL` when unrecorded — never fabricated).
   - **Model, Evaluation & Promotion**: `global_model_id`, `global_model_version`, `aggregation_method`, `aggregation_metadata`, `evaluation_id`, `evaluation_accuracy`, `evaluation_precision`, `evaluation_recall`, `evaluation_f1`, `evaluation_loss`, `evaluation_sample_count`, `promotion_decision_id`, `promotion_decision`.
   - **Differential Privacy Summary**: `dp_entry_count`, `dp_max_round_epsilon`, `dp_max_cumulative_epsilon`.
   - **Round-Linked Resource Telemetry**: `telemetry_sample_count`, `avg_cpu_percent`, `max_cpu_percent`, `avg_ram_percent`, `max_ram_mb`, `avg_gpu_utilization_percent`, `max_gpu_utilization_percent`, `max_vram_used_mb` (aggregated strictly from `telemetry_samples WHERE round_id = ?`; idle heartbeats with `round_id IS NULL` are never misattributed to rounds, and CPU-only nodes keep GPU/VRAM fields as `NULL`).
3. **Indexes**: `idx_round_metrics_job_round`, `idx_round_metrics_status`, `idx_round_metrics_started`.

### Backend API & Frontend Integration

- `GET /api/v1/federation/history/rounds`: Admin-only paginated query (`federation_job_id`, `round_id`, `round_number`, `hospital_id`, `status`, `from`, `to`, `page`, `limit`).
- `GET /api/v1/federation/history/rounds/:round_id`: Admin-only full round inspection returning `metrics`, `round`, `updates`, `evaluations`, `promotions`, `dp_entries`, per-hospital `hospital_resources`, and `resource_summaries`.
- **Frontend UI**:
  - [`frontend/src/components/federation/FederationRoundHistoryPanel.jsx`](../frontend/src/components/federation/FederationRoundHistoryPanel.jsx) integrated inside [`frontend/src/views/AdminMonitoringView.jsx`](../frontend/src/views/AdminMonitoringView.jsx).
  - [`frontend/src/views/AuditLogsView.jsx`](../frontend/src/views/AuditLogsView.jsx) updated with Category, Federation Job ID, and Hospital ID filters alongside actor and job/hospital metadata columns.

---

## 5. Verification

- **Python tests**: `federation/tests/test_history_storage.py`, `federation/tests/test_telemetry_storage.py`, `federation/tests/test_dp_federation.py`, `federation/tests/test_m12_security.py`, `federation/tests/test_federation.py`, `federation/tests/test_participating_hospitals.py`, and full `federation/tests`.
- **Backend API tests**: `backend/tests/api/module14_audit_and_history.test.js` (real `MongoMemoryServer` + isolated SQLite DB) and full `backend/tests/api` Jest suite.
- **Real database verification**: Verified non-destructive sync on existing `federation_metadata.db` (`15` rounds synced into `federation_round_metrics`, `PRAGMA integrity_check = ok`, zero row-count changes across all 8 federation tables and 4 telemetry tables) and inspected existing `634` MongoDB `auditlogs` documents without mutation.
- **Frontend build**: `vite build` passes cleanly.
