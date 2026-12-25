const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const app = require('../../src/app');
const User = require('../../src/authentication/models/User');
const Hospital = require('../../src/authentication/models/Hospital');
const AuditLog = require('../../src/authentication/models/AuditLog');
const TrainingRequest = require('../../src/models/TrainingRequest');
const { generateToken } = require('../../src/authentication/services/authService');
const { ROLES } = require('../../src/authentication/permissions/roles');

let mongoServer;
let tempDir;
let tempDbPath;
let adminToken;
let hospAToken;
let hospBToken;
let researcherToken;

const repoRoot = path.resolve(__dirname, '../../../');
const pythonExe = fs.existsSync(path.join(repoRoot, '.venv', 'Scripts', 'python.exe'))
  ? path.join(repoRoot, '.venv', 'Scripts', 'python.exe')
  : 'python';

const seedTempSqliteDb = (dbPath) => {
  const pyScript = `
import json, os, sys
from federation.storage import FederationStorage
from federation.telemetry_storage import TelemetryStorage
from federation.history_storage import init_history_tables, sync_round_metrics
from federation.models import (
    FederationJob, FederationParticipant, FederationRound, RoundStatus,
    FederationUpdate, UpdateStatus, GlobalModelVersion, GlobalModelStatus,
    EvaluationRecord, PromotionDecision, PromotionDecisionValue
)

db = sys.argv[1]
base = os.path.dirname(db)
art = os.path.join(base, 'artifacts')
st = FederationStorage(db, art)
st.save_job(FederationJob(
    federation_job_id='JOB_HIST_1',
    task='Malaria',
    task_type='image_classification',
    architecture='mobilenet_v3_small',
    num_classes=2,
    class_mapping={'Parasitized': 0, 'Uninfected': 1},
    expected_participants=['HOSP_A', 'HOSP_B'],
    minimum_participants=2,
    deadline='2099-01-01T00:00:00+00:00',
    training_requirements={'epochs': 2},
    aggregation_configuration={'strategy': 'fedavg'},
))
st.save_participant(FederationParticipant(
    participant_id='PART_A',
    federation_job_id='JOB_HIST_1',
    hospital_identifier='HOSP_A',
    authorization_status='APPROVED',
    expected_status='EXPECTED',
))
st.save_round(FederationRound(
    round_id='JOB_HIST_1_R1',
    federation_job_id='JOB_HIST_1',
    round_number=1,
    expected_participants=['HOSP_A', 'HOSP_B'],
    minimum_participants=2,
    deadline='2099-01-01T00:00:00+00:00',
    status=RoundStatus.COMPLETED,
    received_participants=['HOSP_A', 'HOSP_B'],
    accepted_participants=['HOSP_A', 'HOSP_B'],
    created_at='2026-12-20T10:00:00+00:00',
    opened_at='2026-12-20T10:00:05+00:00',
    closed_at='2026-12-20T10:02:05+00:00',
    aggregation_started_at='2026-12-20T10:02:05+00:00',
    aggregation_completed_at='2026-12-20T10:02:15+00:00',
))
st.save_update(FederationUpdate(
    update_id='UPD_HIST_1',
    federation_job_id='JOB_HIST_1',
    round_id='JOB_HIST_1_R1',
    participant_id='HOSP_A',
    model_id='LOCAL_A',
    architecture='mobilenet_v3_small',
    artifact_location=os.path.join(base, 'u1.pt'),
    artifact_checksum='chk1',
    parameter_count=100,
    parameter_metadata={},
    num_train_samples=120,
    training_configuration={},
    status=UpdateStatus.USED_IN_AGGREGATION,
))
st.record_dp_round(
    federation_job_id='JOB_HIST_1',
    round_id='JOB_HIST_1_R1',
    participant_id='HOSP_A',
    noise_multiplier=1.1,
    sample_rate=0.05,
    steps=10,
    delta=1e-5,
    round_epsilon=0.72,
    cumulative_epsilon=0.72,
)
eval_json = os.path.join(base, 'eval.json')
with open(eval_json, 'w', encoding='utf-8') as f:
    json.dump({'loss': 0.25}, f)
st.save_global_model(GlobalModelVersion(
    global_model_id='GM_HIST_1',
    task='Malaria',
    task_type='image_classification',
    architecture='mobilenet_v3_small',
    version=1,
    artifact_location=os.path.join(base, 'gm1.pt'),
    artifact_checksum='gmchk1',
    artifact_size=1024,
    parameter_count=100,
    parameter_metadata={},
    federation_job_id='JOB_HIST_1',
    round_id='JOB_HIST_1_R1',
    source_update_ids=['UPD_HIST_1'],
    aggregation_method='fedavg',
    aggregation_metadata={'num_contributors': 1},
    class_mapping={'Parasitized': 0, 'Uninfected': 1},
    status=GlobalModelStatus.MAIN,
))
st.save_evaluation_record(EvaluationRecord(
    evaluation_id='EVAL_HIST_1',
    global_model_id='GM_HIST_1',
    model_version=1,
    task='Malaria',
    architecture='mobilenet_v3_small',
    evaluation_dataset_id='Malaria',
    evaluation_dataset_version='v1',
    sample_count=100,
    accuracy=0.92,
    precision=0.91,
    recall=0.93,
    f1=0.92,
    per_class_metrics={},
    confusion_matrix=[[46, 4], [3, 47]],
    predictions_location=os.path.join(base, 'preds.json'),
    metrics_location=eval_json,
    inference_configuration={},
    status='COMPLETED',
    completed_at='2026-12-20T10:03:00+00:00',
))
st.save_promotion_decision(PromotionDecision(
    promotion_decision_id='PROMO_HIST_1',
    candidate_global_model_id='GM_HIST_1',
    previous_main_global_model_id=None,
    decision=PromotionDecisionValue.PROMOTED,
    promotion_policy_version='v1',
    evaluation_record_id='EVAL_HIST_1',
    reason='Passed validation',
    metric_summary={'accuracy': 0.92},
))
tel = TelemetryStorage(db)
tel.ingest_sample({
    'hospital_identifier': 'HOSP_A',
    'federation_job_id': 'JOB_HIST_1',
    'round_id': 'JOB_HIST_1_R1',
    'timestamp': '2026-12-20T10:01:00+00:00',
    'training_status': 'TRAINING',
    'metrics': {'cpu_percent': 65.0, 'ram_percent': 55.0, 'ram_used_mb': 4096.0, 'gpu_available': False},
})
init_history_tables(db)
sync_round_metrics(db)
`;
  const r = spawnSync(pythonExe, ['-c', pyScript, dbPath], {
    cwd: repoRoot,
    env: { ...process.env, PYTHONPATH: '.' },
    encoding: 'utf8',
  });
  if (r.status !== 0) {
    throw new Error(`SQLite seed failed: ${r.stderr || r.stdout}`);
  }
};

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'medfl-m14-'));
  tempDbPath = path.join(tempDir, 'federation_metadata.db');
  process.env.FEDERATION_DB_PATH = tempDbPath;

  mongoServer = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongoServer.getUri();
  process.env.JWT_SECRET = 'm14-test-secret';
  process.env.JWT_EXPIRES_IN = '1h';
  process.env.NODE_ENV = 'test';

  await mongoose.connect(process.env.MONGODB_URI);
}, 180000);

afterAll(async () => {
  delete process.env.FEDERATION_DB_PATH;
  await mongoose.disconnect();
  if (mongoServer) {
    await mongoServer.stop();
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(async () => {
  if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
  seedTempSqliteDb(tempDbPath);

  await Promise.all([
    User.deleteMany({}),
    Hospital.deleteMany({}),
    AuditLog.deleteMany({}),
    TrainingRequest.deleteMany({}),
  ]);

  await Hospital.create([
    { hospital_id: 'HOSP_A', name: 'Hospital Alpha', status: 'active' },
    { hospital_id: 'HOSP_B', name: 'Hospital Beta', status: 'active' },
  ]);

  const adminUser = await User.create({
    user_id: 'USR_ADM_M14',
    name: 'Admin M14',
    email: 'admin.m14@test.org',
    password_hash: 'hash',
    role: ROLES.ADMIN,
    status: 'active',
  });
  const hospUser = await User.create({
    user_id: 'USR_HOSP_M14',
    name: 'Hospital A User',
    email: 'hospa.m14@test.org',
    password_hash: 'hash',
    role: ROLES.HOSPITAL_OPERATOR,
    hospital_id: 'HOSP_A',
    status: 'active',
  });
  const hospBUser = await User.create({
    user_id: 'USR_HOSPB_M14',
    name: 'Hospital B User',
    email: 'hospb.m14@test.org',
    password_hash: 'hash',
    role: ROLES.HOSPITAL_OPERATOR,
    hospital_id: 'HOSP_B',
    status: 'active',
  });
  const resUser = await User.create({
    user_id: 'USR_RES_M14',
    name: 'Researcher M14',
    email: 'res.m14@test.org',
    password_hash: 'hash',
    role: ROLES.RESEARCHER,
    status: 'active',
  });

  adminToken = generateToken(adminUser);
  hospAToken = generateToken(hospUser);
  hospBToken = generateToken(hospBUser);
  researcherToken = generateToken(resUser);
});

describe('Module 14 — Federation Admin Action Audit Logging', () => {
  test('Records SUCCESS & FAILURE Admin federation actions with verified JWT actor and filterable audit logs', async () => {
    // 1. Create federation job (attempts body user_id spoofing which must be ignored)
    const createJobRes = await request(app)
      .post('/api/v1/federation/jobs')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        user_id: 'USR_SPOOFED_ATTACKER',
        job_id: 'JOB_AUDIT_FLOW_1',
        task: 'Malaria',
        task_type: 'image_classification',
        architecture: 'mobilenet_v3_small',
        num_classes: 2,
        class_mapping: { Parasitized: 0, Uninfected: 1 },
        expected_participants: ['HOSP_A', 'HOSP_B'],
        minimum_participants: 2,
        deadline: '2099-01-01T00:00:00+00:00',
        training_requirements: { epochs: 2 },
        aggregation_configuration: { strategy: 'fedavg' },
      });
    expect(createJobRes.status).toBe(200);
    const createdJobId = createJobRes.body.job.federation_job_id;

    // 2. Create round & then delete it
    const createRoundRes = await request(app)
      .post('/api/v1/federation/rounds')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        job_id: createdJobId,
        round_id: 'JOB_AUDIT_FLOW_1_R1',
        round_number: 1,
        deadline: '2099-01-01T00:00:00+00:00',
      });
    expect(createRoundRes.status).toBe(200);
    const createdRoundId = createRoundRes.body.round.round_id;

    const delRoundRes = await request(app)
      .delete(`/api/v1/federation/rounds/${createdRoundId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delRoundRes.status).toBe(200);

    // 3. Participation approval + rejection via real participation-request workflow
    const reqA = await request(app)
      .post(`/api/v1/federation/jobs/${createdJobId}/participation-request`)
      .set('Authorization', `Bearer ${hospAToken}`)
      .send({ eligibility: { eligible: true, samples: 120 } });
    expect(reqA.status).toBe(200);

    const reqB = await request(app)
      .post(`/api/v1/federation/jobs/${createdJobId}/participation-request`)
      .set('Authorization', `Bearer ${hospBToken}`)
      .send({ eligibility: { eligible: true, samples: 80 } });
    expect(reqB.status).toBe(200);

    const appRes = await request(app)
      .post(`/api/v1/federation/jobs/${createdJobId}/participants/HOSP_A/decision`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ decision: 'APPROVED', reason: 'Verified' });
    expect(appRes.status).toBe(200);

    const rejRes = await request(app)
      .post(`/api/v1/federation/jobs/${createdJobId}/participants/HOSP_B/decision`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ decision: 'REJECTED', reason: 'Capacity exceeded' });
    expect(rejRes.status).toBe(200);

    // 4. Failed federation action (stop non-running Flower job) -> must log FAILURE
    const stopFailRes = await request(app)
      .post(`/api/v1/federation/jobs/${createdJobId}/flower/stop`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(stopFailRes.status).toBeGreaterThanOrEqual(400);

    // 5. Delete created job
    const delJobRes = await request(app)
      .delete(`/api/v1/federation/jobs/${createdJobId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delJobRes.status).toBe(200);

    // 6. Trigger telemetry historical import -> TELEMETRY_HISTORY_IMPORTED
    const impRes = await request(app)
      .post('/api/v1/telemetry/import-history')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(impRes.status).toBe(200);

    // Verify AuditLog documents directly in MongoDB
    const logs = await AuditLog.find({ federation_job_id: createdJobId }).lean();
    const actions = logs.map((l) => l.action);
    expect(actions).toContain('FEDERATION_JOB_CREATED');
    expect(actions).toContain('FEDERATION_ROUND_STARTED');
    expect(actions).toContain('FEDERATION_PARTICIPATION_APPROVED');
    expect(actions).toContain('FEDERATION_PARTICIPATION_REJECTED');
    expect(actions).toContain('FEDERATION_JOB_STOPPED');
    expect(actions.some((a) => a === 'FEDERATION_JOB_DELETED' || a === 'FEDERATION_JOB_ARCHIVED')).toBe(true);

    for (const entry of logs) {
      expect(entry.user_id).toBe('USR_ADM_M14');
      expect(entry.user_id).not.toBe('USR_SPOOFED_ATTACKER');
      expect(entry.actor_role).toBe(ROLES.ADMIN);
      expect(entry.action_category).toBe('FEDERATION');
    }
    const stopEntry = logs.find((l) => l.action === 'FEDERATION_JOB_STOPPED');
    expect(stopEntry.success).toBe(false);
    expect(stopEntry.error_message).toBeTruthy();
    expect(JSON.stringify(logs)).not.toContain(adminToken);

    // 7. Admin audit logs API filtering
    const filterRes = await request(app)
      .get(`/api/v1/admin/audit-logs?action_category=FEDERATION&federation_job_id=${createdJobId}&hospital_id=HOSP_A&success=true&page=1&limit=20`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(filterRes.status).toBe(200);
    expect(filterRes.body.data.logs.some((l) => l.action === 'FEDERATION_PARTICIPATION_APPROVED')).toBe(true);
    expect(filterRes.body.data.logs.every((l) => l.hospital_id === 'HOSP_A' && l.success === true)).toBe(true);
    expect(filterRes.body.data.total_count).toBeGreaterThanOrEqual(1);

    const telemetryLogRes = await request(app)
      .get('/api/v1/admin/audit-logs?action_category=TELEMETRY')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(telemetryLogRes.status).toBe(200);
    expect(telemetryLogRes.body.data.logs.some((l) => l.action === 'TELEMETRY_HISTORY_IMPORTED')).toBe(true);
  });

  test('Enforces RBAC: Hospital and Researcher cannot access Admin audit logs or Admin federation endpoints', async () => {
    for (const tok of [hospAToken, researcherToken]) {
      const aRes = await request(app).get('/api/v1/admin/audit-logs').set('Authorization', `Bearer ${tok}`);
      expect(aRes.status).toBe(403);

      const jRes = await request(app)
        .post('/api/v1/federation/jobs')
        .set('Authorization', `Bearer ${tok}`)
        .send({ task: 'Malaria' });
      expect(jRes.status).toBe(403);
    }
  });
});

describe('Module 14 — Historical Federation Round & Resource Metrics APIs', () => {
  test('Admin retrieves persisted round metrics & round detail linked to evaluation, promotion, DP, and telemetry', async () => {
    const listRes = await request(app)
      .get('/api/v1/federation/history/rounds?federation_job_id=JOB_HIST_1&hospital_id=HOSP_A')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.total_count).toBe(1);

    const row = listRes.body.rounds[0];
    expect(row.round_id).toBe('JOB_HIST_1_R1');
    expect(row.round_duration_seconds).toBe(130);
    expect(row.aggregation_duration_seconds).toBe(10);
    expect(row.global_model_id).toBe('GM_HIST_1');
    expect(row.evaluation_accuracy).toBe(0.92);
    expect(row.evaluation_loss).toBe(0.25);
    expect(row.promotion_decision).toBe('PROMOTED');
    expect(row.dp_max_round_epsilon).toBe(0.72);
    expect(row.telemetry_sample_count).toBe(1);
    expect(row.avg_cpu_percent).toBe(65);
    expect(row.avg_gpu_utilization_percent).toBeNull();
    expect(row.max_vram_used_mb).toBeNull();

    const detailRes = await request(app)
      .get('/api/v1/federation/history/rounds/JOB_HIST_1_R1')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.updates).toHaveLength(1);
    expect(detailRes.body.evaluations).toHaveLength(1);
    expect(detailRes.body.promotions).toHaveLength(1);
    expect(detailRes.body.dp_entries).toHaveLength(1);
    expect(detailRes.body.hospital_resources).toHaveLength(1);
    expect(detailRes.body.hospital_resources[0].hospital_identifier).toBe('HOSP_A');
    expect(detailRes.body.hospital_resources[0].avg_cpu_percent).toBe(65);
    expect(detailRes.body.hospital_resources[0].avg_gpu_utilization_percent).toBeNull();
  });

  test('Validates round history query params, 404 unknown round, and RBAC', async () => {
    const badRes = await request(app)
      .get('/api/v1/federation/history/rounds?round_number=abc')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(badRes.status).toBe(400);

    const notFoundRes = await request(app)
      .get('/api/v1/federation/history/rounds/NONEXISTENT_ROUND')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(notFoundRes.status).toBe(404);

    for (const tok of [hospAToken, researcherToken]) {
      const hRes = await request(app).get('/api/v1/federation/history/rounds').set('Authorization', `Bearer ${tok}`);
      expect(hRes.status).toBe(403);
    }
  });
});
