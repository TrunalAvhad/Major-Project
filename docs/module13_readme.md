# Module 13 — Monitoring and Telemetry

> **Status**: Implemented (live per-hospital hardware telemetry, persisted historical monitoring charts, and mobile-responsive web monitoring across Admin, Researcher, and Hospital Operator roles; see [Known Limitations](#16-known-limitations) regarding standalone Module 17 native mobile app).

---

## 1. Module Purpose and Scope

Module 13 provides real-time operational observability and historical telemetry across the MedFL federated learning platform without violating patient privacy or hospital data locality. It connects hospital-side Module 8 hardware sampling to the central Node.js backend, SQLite `federation_metadata.db` persistence, Socket.io real-time updates, Admin federation dashboards, Hospital self-monitoring views, and mobile-responsive monitoring screens.

**Core boundary:**
- Module 13 **never** transmits or stores medical images, patient records, patient identifiers, dataset file paths, model weights, or checkpoints.
- Only operational hardware metrics (CPU, RAM, GPU, VRAM) and training-status metadata (hospital ID, federation job ID, round ID, training run ID, timestamps) cross the network.

---

## 2. Existing Functionality (Preserved)

Before this completion work, Module 13 included and continues to preserve:
- **Hospital Workstation**: live per-epoch training curves, process logs (`HospitalTrainingMonitorView.jsx`), and local hardware detection (`DashboardView.jsx` / `HospitalTopNav.jsx` via Module 8).
- **Researcher**: live per-hospital epoch, loss, and accuracy updates for linked `TrainingRequest` records via Socket.io (`MonitoringView.jsx`, `request_${request_id}` rooms).
- **Admin**: live Flower server monitoring panel (`FlowerRunPanel.jsx`), current federation round state, participating hospitals, training steps, and Module 12 update validation verdicts (`FederatedTrainingView.jsx`).

---

## 3. New Functionality Implemented

1. **Live Per-Hospital Hardware Telemetry**:
   - Real-time CPU, RAM, GPU compute, and device VRAM utilization sampled by Module 8's `ResourceMonitor` and streamed over authenticated HTTPS (`POST /api/v1/telemetry/hardware`) by `TelemetryPublisher` during local and federated training.
   - Real-time Socket.io delivery (`hardware_telemetry_update`) to Admins and the originating Hospital, with configurable stale/offline detection and explicit unavailable handling for CPU-only nodes.
   - Integrated directly into Admin `FederatedTrainingView.jsx` and the dedicated `AdminMonitoringView.jsx`.
2. **Persistent Historical Monitoring Charts**:
   - Normalized SQLite persistence inside the existing `federation_metadata.db` (`telemetry_samples`, `telemetry_hardware_inventory`, `telemetry_training_sessions`) stored indefinitely with no automatic expiration.
   - Historical APIs (`GET /api/v1/telemetry/history`, `/inventory`, `/sessions`, `/stats`) supporting filters (hospital, multi-hospital, federation job, round, participant, training run/session, time range including `All time` and `Custom` dates), pagination, and peak-preserving downsampling.
   - Interactive SVG charts for CPU %, RAM GB/%, GPU compute %, VRAM used/free GB, and multi-hospital comparison (`TelemetryCharts.jsx`), rendering missing intervals and unavailable GPUs as gaps rather than `0`.
3. **Mobile-Responsive Monitoring Status**:
   - Because standalone Module 17 (`mobile app`) is not implemented in this repository, mobile monitoring is delivered inside the existing `frontend/` React application via responsive CSS breakpoints, a slide-over mobile navigation drawer, and responsive metric cards/charts for Admin, Researcher, and Hospital Operator roles, backed by role-isolated backend endpoints.

---

## 4. Telemetry Architecture

```text
Hospital Local ML Service (127.0.0.1:8765)
   │
   ├─ starts Job(kind="train")
   ▼
Module 8 ResourceMonitor (hospital_client/resource_training/monitor.py)
   │  samples psutil CPU/RAM + torch.cuda.mem_get_info VRAM + nvidia-smi GPU %
   ▼
Module 13 TelemetryPublisher (hospital_client/telemetry/publisher.py)
   │  non-blocking daemon thread, latest-value delivery, bounded retries
   │  HTTPS POST /api/v1/telemetry/hardware (Module 11 TLS + ML_BACKEND_CA)
   ▼
Node.js / Express Backend (backend/src/controllers/telemetryController.js)
   │  JWT auth, hospital isolation, schema/range/privacy validation, rate limit,
   │  M9 participant verification (federation/api_adapter.py verify_participant)
   ├──► SQLite federation_metadata.db (via federation/telemetry_adapter.py):
   │      telemetry_samples, telemetry_hardware_inventory, telemetry_training_sessions
   └──► Socket.io ('admin' & 'hospital_<id>' rooms: hardware_telemetry_update)
           │
           ▼
   Admin Monitoring / Federation Views & Hospital Monitor (Desktop & Mobile Web)
```

---

## 5. Hardware Metrics and Measurement Sources

All measurements come from Module 8 (`hospital_client/resource_training/hardware.py` and `monitor.py`):

| Metric | Source | Unavailable Behavior |
|---|---|---|
| CPU utilization (%) | `psutil.cpu_percent(interval=None)` (primed on init) | `null` |
| CPU model / cores | `platform.processor()`, `psutil.cpu_count(logical=False/True)` | `null` |
| RAM total / used / available / % | `psutil.virtual_memory()` | `null` |
| GPU availability & model | `torch.cuda.is_available()`, `torch.cuda.get_device_name(0)` | `gpu_available: false`, `gpu_name: null` |
| GPU compute utilization (%) | `nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits` | `null` (never `0`) |
| VRAM used / free / total / % | `torch.cuda.mem_get_info(0)` (`used = total - free`, **not** `memory_reserved`) | `null` (never `0`) |

---

## 6. Sampling and Transmission Intervals

- **Module 8 `ResourceMonitor` sampling interval**: `ResourcePolicy.monitor_interval_seconds` (default `1.0` s; aligned down if `TELEMETRY_INTERVAL_SECONDS` is smaller).
- **Module 13 `TelemetryPublisher` transmission interval**: configurable via `TELEMETRY_INTERVAL_SECONDS` (default `3.0` s while training, minimum `0.2` s) and `TELEMETRY_IDLE_INTERVAL_SECONDS` (default `10.0` s while `IDLE`).
- **Lifecycle**:
  - A persistent per-hospital `TelemetryPublisher` starts as soon as a hospital operator authenticates to `hospital_client.local_api`, streaming `IDLE` hardware heartbeats independently of training.
  - When local or federated/Flower training (`kind="train"`) or preprocessing runs, the active publisher transitions cleanly via `set_context(...)` to `TRAINING` / `PREPROCESSING` with `training_run_id`, `federation_job_id`, `round_id`, `training_epoch`, `total_epochs`, and `process_pid_supplier`, then calls `clear_training_context(final_status=...)` on completion/failure/cancellation to emit one terminal sample and resume `IDLE` heartbeats.
  - Prevents duplicate threads, retries transient network errors up to `2` times, logs explicit HTTP error details without exposing tokens, and resolves `ML_BACKEND_URL` / `certs/ca.pem` (`ML_BACKEND_CA` / `FLOWER_CA`) strictly under Module 11 TLS.

---

## 7. API Routes and Socket.io Events

### Backend REST API (`/api/v1/telemetry`)

| Method & Path | Roles | Purpose |
|---|---|---|
| `POST /api/v1/telemetry/hardware` | `hospital_operator` | Ingest a hospital's hardware telemetry snapshot (16 KB limit, rate-limited). |
| `GET /api/v1/telemetry/live` | `admin`, `hospital_operator` | Live fleet status (Admin) or own-hospital status (Hospital Operator), with `?job_id=`. |
| `GET /api/v1/telemetry/history` | `admin`, `hospital_operator` | Historical telemetry with filters, pagination, and peak-preserving downsampling. |
| `GET /api/v1/telemetry/inventory` | `admin`, `hospital_operator` | Per-hospital hardware & runtime inventory from `telemetry_hardware_inventory`. |
| `GET /api/v1/telemetry/sessions` | `admin`, `hospital_operator` | Training session telemetry lifecycle from `telemetry_training_sessions`. |
| `GET /api/v1/telemetry/stats` | `admin`, `hospital_operator` | Aggregated CPU/RAM/GPU/VRAM/disk/process stats grouped by hospital. |
| `GET /api/v1/telemetry/summaries` | `admin`, `hospital_operator` | Historical summary-only training resource statistics (`telemetry_resource_summaries`). |
| `POST /api/v1/telemetry/import-history` | `admin` | Idempotently scan `ML_WORK_DIR` for `*_resource_statistics.json` files into SQLite. |
| `GET /api/v1/admin/telemetry` | `admin` | Existing admin overview endpoint enhanced with live SQLite node telemetry (preserves `'NOT AVAILABLE'` when no telemetry exists). |

### Local ML Service Route

- `GET /api/ml/telemetry/status` (`hospital_operator` only): reports active local telemetry publishers and delivery counts.

### Socket.io Events

- `hardware_telemetry_update`: emitted to room `'admin'` and room `'hospital_<hospital_id>'` upon each accepted `POST /api/v1/telemetry/hardware`.

---

## 8. Authentication and Authorization

- **Ingestion (`POST /api/v1/telemetry/hardware`)**:
  - Requires valid JWT (`requireAuth`) and `role === 'hospital_operator'` (`requireRole`).
  - Authoritative `hospital_id` comes exclusively from `req.user.hospital_id`. Any payload specifying a mismatched `hospital_id` is rejected with `403 HOSPITAL_IDENTITY_MISMATCH`.
  - If `federation_job_id` (and optional `round_id`) is supplied, `telemetryService.js` verifies via `federation/api_adapter.py` (`verify_participant`, cached for 15s) that the hospital is authorized for that job/round.
  - If `request_id` is supplied, verifies the hospital is an active participant in that `TrainingRequest`.
- **Retrieval (`GET /api/v1/telemetry/live` & `/history`)**:
  - **Admin**: sees all active hospitals and can filter across hospitals/jobs/rounds/runs.
  - **Hospital Operator**: strictly isolated to `req.user.hospital_id`; requesting another hospital returns `403 FORBIDDEN`.
  - **Researcher**: rejected (`403 FORBIDDEN`) on hardware telemetry endpoints; continues using `GET /api/v1/training-requests/my` and Socket.io `request_<id>` rooms for training epoch/loss/accuracy progress.

---

## 9. Historical Telemetry Database Schema

Normalized across four additive tables in `federation_metadata.db` (`federation/telemetry_storage.py`), leaving all existing Module 9/10/12 federation tables untouched:

1. **`telemetry_samples`**:
   - `telemetry_id` (PK), `hospital_identifier`, `participant_id`, `federation_job_id`, `round_id`, `update_id`, `session_id`, `timestamp`, `source_type`, `import_key`
   - Metrics: `cpu_percent`, `cpu_cores`, `cpu_frequency_mhz`, `ram_total_mb`, `ram_used_mb`, `ram_available_mb`, `ram_percent`, `gpu_name`, `gpu_utilization_percent`, `gpu_memory_total_mb`, `gpu_memory_used_mb`, `gpu_memory_percent`, `disk_total_gb`, `disk_used_gb`, `disk_percent`, `network_sent_mb`, `network_received_mb`, `process_memory_mb`, `training_status`, `training_epoch`, `training_step`, `metadata`
   - Indexes: `(timestamp)`, `(hospital_identifier, timestamp)`, `(federation_job_id, timestamp)`, `(round_id, timestamp)`, `(participant_id, timestamp)`, `(session_id, timestamp)`, unique `(import_key)`.
2. **`telemetry_hardware_inventory`**:
   - `hospital_identifier` (PK), `participant_id`, `cpu_model`, `cpu_physical_cores`, `cpu_logical_cores`, `ram_total_mb`, `gpu_available`, `gpu_model`, `gpu_memory_total_mb`, `gpu_memory_available_mb`, `os_info`, `python_version`, `pytorch_version`, `cuda_available`, `cuda_version`, `last_detected_at`, `updated_at`
3. **`telemetry_training_sessions`**:
   - `session_id` (PK), `hospital_identifier`, `participant_id`, `federation_job_id`, `round_id`, `update_id`, `model_id`, `training_started_at`, `training_completed_at`, `training_status`, `total_epochs`, `total_steps`, `error_info`, `updated_at`
4. **`telemetry_resource_summaries`**:
   - `summary_id` (PK), `hospital_identifier`, `participant_id`, `training_run_id`, `model_id`, `federation_job_id`, `round_id`, `architecture`, `started_at`, `completed_at`, `duration_seconds`, `sample_count`, `peak_cpu_percent`, `average_cpu_percent`, `peak_ram_mb`, `peak_vram_mb`, `peak_gpu_utilization_percent`, `gpu_utilization_available`, `cuda_oom_event_count`, `measured_samples_per_second`, `has_timestamped_samples`, `summary_label`, `source_file`, `imported_at`

---

## 10. Historical Charts and Filtering

`TelemetryHistoryPanel` (`frontend/src/components/charts/TelemetryCharts.jsx`) provides:
- **Charts**: (1) CPU Utilization %, (2) RAM Used & Available GB (or % multi-hospital), (3) GPU Compute Utilization %, (4) VRAM Used & Free GB, (5) Multi-Hospital Comparison selector (`CPU %`, `RAM %`, `GPU %`, `VRAM %`).
- **Filters**: Hospital (Admin), Federation Job, Federation Round, Training Run ID, and Time Range (`15m`, `1h`, `6h`, `24h`, `7d`, `All time`, `Custom`).
- **Missing data**: `null` metrics (e.g., CPU-only GPU/VRAM) and gaps between samples break line segments rather than fabricating `0` values.

---

## 11. Indefinite Storage and Downsampling

- **Indefinite Persistence (No Retention Policy)**: Hardware telemetry is persisted indefinitely in `federation_metadata.db` (`telemetry_samples`, `telemetry_hardware_inventory`, `telemetry_training_sessions`) with zero TTL or scheduled deletion. MongoDB is never used for telemetry storage.
- **Bounded Queries & Downsampling**: `GET /api/v1/telemetry/history` supports pagination (`page`, `limit` up to `1000` when `downsample=false`) and peak-preserving time-bucket downsampling (`max_points`, default `180`, max `500`) over up to `10,000` recent samples per query. Each non-empty bucket retains its minimum and maximum peak samples while empty buckets remain absent (preserving gaps).

---

## 12. Mobile Monitoring Integration

- `frontend/src/index.css`, `App.jsx`, `TopNav.jsx`, `HospitalTopNav.jsx`, `AdminMonitoringView.jsx`, `MonitoringView.jsx`, `HospitalTrainingMonitorView.jsx`, `LiveHardwareTelemetryPanel.jsx`, and `TelemetryCharts.jsx` adapt to mobile viewports (`<= 768px`) with a slide-over navigation drawer, single-column metric card stacks, scrollable job selectors, and responsive SVG charts.
- **Role support**:
  - **Admin**: active federation jobs, current round, participating hospitals, live/stale/offline badges, per-hospital CPU/RAM/GPU/VRAM, job drill-down, and historical charts with time filters.
  - **Researcher**: live training request progress (`MonitoringView.jsx`) with no Admin controls.
  - **Hospital Operator**: own hospital training status, live hardware card, and own historical charts (`HospitalTrainingMonitorView.jsx`).

---

## 13. Security and Privacy Boundaries

1. Authenticated ingestion (`requireAuth` + `requireRole(ROLES.HOSPITAL_OPERATOR)`).
2. Strict hospital identity derived from JWT/database user (`req.user.hospital_id`), rejecting spoofing (`403`).
3. Privacy-key rejection (`raw_images`, `patient_data`, `patient_id`, `patient`, `mrn`, `phi`, `dicom_files`, `dataset_path`, `model_weights`, `weights`, `checkpoint`, `file_path`) and strict top-level key whitelist.
4. Numeric range bounds (`0..100` for percentages, finite non-negative MB within `ram_total_mb` / `vram_total_mb`).
5. `16kb` request body limit on `/telemetry/hardware` and per-hospital sliding-window rate limiting (`TELEMETRY_RATE_LIMIT_MAX`, default `30` requests per `10s`, returning `429`).
6. Module 11 TLS: `TelemetryPublisher` and `local_api` use `backend_urlopen` / `ssl.create_default_context(cafile=ML_BACKEND_CA)` with hostname verification and `CERT_REQUIRED`; Socket.io runs over `wss://` when `TLS_ENABLED=true`.
7. Tokens are never logged by `TelemetryPublisher` or backend telemetry errors.

---

## 14. Error Handling and Stale/Offline Behavior

- Configurable thresholds: `TELEMETRY_STALE_SECONDS` (default `15` s) and `TELEMETRY_OFFLINE_SECONDS` (default `60` s).
- Active `TRAINING` / `IDLE` nodes transition automatically (both on backend queries and client-side every `3` s in `telemetryStore.js`):
  - `<= 15s`: `LIVE`
  - `16s – 60s`: `STALE` (visibly dimmed with stale warning)
  - `> 60s`: `OFFLINE`
  - Terminal states (`COMPLETED`, `FAILED`, `CANCELLED`) and `NOT AVAILABLE` (no telemetry ever sent) remain explicitly labeled.
- Network errors during publishing never crash or block Module 7 training.

---

## 15. Tests and Verification Results

Verified in this repository:
- **Backend (`cd backend && npm test`)**: **6 test suites passed, 194 tests passed** (`tests/api/telemetry.test.js`, `federation.test.js`, `module_1_2_3_full.test.js`, `auth.test.js`, `training_progress.test.js`, `tls.test.js`), covering auth, spoofing rejection, privacy guard, rate limiting, Socket.io broadcast to Admin, stale/offline transitions, historical filtering/pagination/downsampling, >30-day indefinite telemetry retrieval, absence of TTL indexes, and regressions.
- **Module 13 Python unit & integration tests (`.venv\Scripts\python.exe -m pytest hospital_client/local_api/tests/test_telemetry_integration.py hospital_client/telemetry/tests/test_publisher.py hospital_client/resource_training/tests/test_monitor.py -v`)**: **12 passed, 0 failed**, including real CUDA VRAM (`mem_get_info`), real `nvidia-smi` GPU utilization, CPU-only unavailable handling, `local_api` train-job telemetry streaming + cleanup, and `federation/api_adapter.py` `verify_participant`.
- **Module 8 & Module 16 regression (`.venv\Scripts\python.exe -m pytest hospital_client/resource_training/tests/test_monitor.py ... test_runner_adaptation.py hospital_client/inference/tests -q`)**: **246 passed, 1 skipped**.
- **Module 9 & Module 12 core regression**: **67 passed** (`test_m12_security.py`, `test_participation.py`, `test_round_plan.py`; 1 pre-existing failure in `test_flower_server_robust_aggregation_and_bn_averaging` due to `flwr` not being installed in `.venv`).
- **Frontend build (`cd frontend && npx vite build`)**: **succeeded** (`dist/` built cleanly).

---

## 16. Known Limitations

1. **No standalone native mobile app (Module 17)**: `docs/README.md` lists Module 17 (`Mobile app`) as *Not implemented*. Mobile monitoring is therefore delivered through responsive web views inside `frontend/` rather than a separate React Native / Flutter application.
2. **Environment dependencies in `.venv`**: `flwr` and `cryptography` were not installed in the project `.venv` during verification, so Flower-live and TLS-cert Python tests could not execute in that environment.
3. **Single-machine verification**: Multi-hospital live streaming was verified with two independently authenticated hospital tokens and real local hardware measurements on one host rather than across physically separate machines.

---

## 17. Future Work

- Connect a future standalone Module 17 mobile app directly to `/api/v1/telemetry/live`, `/api/v1/telemetry/history`, and Socket.io `hardware_telemetry_update`.
- Add CSV/JSON export of historical telemetry series for Admin incident investigations.
- Add multi-GPU per-device breakdown if hospital workstations deploy multi-GPU training nodes.

---

## 18. Relevant File Paths

- `hospital_client/resource_training/monitor.py`
- `hospital_client/telemetry/__init__.py`
- `hospital_client/telemetry/publisher.py`
- `hospital_client/telemetry/tests/test_publisher.py`
- `hospital_client/local_api/server.py`
- `hospital_client/local_api/tests/test_telemetry_integration.py`
- `federation/telemetry_storage.py`
- `federation/telemetry_adapter.py`
- `federation/tests/test_telemetry_storage.py`
- `federation/storage.py`
- `federation/api_adapter.py`
- `backend/src/services/telemetryService.js`
- `backend/src/controllers/telemetryController.js`
- `backend/src/routes/telemetryRoutes.js`
- `backend/src/authentication/controllers/adminController.js`
- `backend/src/app.js`
- `backend/tests/api/telemetry.test.js`
- `frontend/src/services/telemetryService.js`
- `frontend/src/stores/telemetryStore.js`
- `frontend/src/components/telemetry/LiveHardwareTelemetryPanel.jsx`
- `frontend/src/components/charts/TelemetryCharts.jsx`
- `frontend/src/views/AdminMonitoringView.jsx`
- `frontend/src/views/FederatedTrainingView.jsx`
- `frontend/src/views/HospitalTrainingMonitorView.jsx`
- `frontend/src/views/MonitoringView.jsx`
- `frontend/src/components/common/AdminSidebar.jsx`
- `frontend/src/components/common/TopNav.jsx`
- `frontend/src/components/common/HospitalTopNav.jsx`
- `frontend/src/App.jsx`
- `frontend/src/index.css`
