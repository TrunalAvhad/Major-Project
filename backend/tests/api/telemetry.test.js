const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const app = require('../../src/app');
const socketModule = require('../../src/socket');
const User = require('../../src/authentication/models/User');
const Hospital = require('../../src/authentication/models/Hospital');
const TrainingRequest = require('../../src/models/TrainingRequest');
const { generateToken } = require('../../src/authentication/services/authService');
const { ROLES } = require('../../src/authentication/permissions/roles');
const telemetryService = require('../../src/services/telemetryService');

let mongoServer;
let httpServer;
let tempDir;
let tempDbPath;
let adminToken;
let researcherToken;
let hospAToken;
let hospBToken;
let hospAUser;
let hospBUser;

const initTempSqliteDb = (dbPath) => {
  const pyScript = `
import sqlite3, sys
from federation.storage import FederationStorage
from federation.models import FederationJob, FederationParticipant, FederationRound
from federation.telemetry_storage import init_telemetry_tables

db = sys.argv[1]
art = sys.argv[2]
st = FederationStorage(db, art)
st.save_job(FederationJob(
    federation_job_id='JOB_AUTH_1',
    task='Malaria',
    task_type='image_classification',
    architecture='mobilenet_v3_small',
    num_classes=2,
    class_mapping={'Parasitized': 0, 'Uninfected': 1},
    expected_participants=['HOSP_A', 'HOSP_B'],
    minimum_participants=2,
    deadline='2099-01-01T00:00:00+00:00',
    training_requirements={},
    aggregation_configuration={'strategy': 'fedavg'},
))
st.save_participant(FederationParticipant(
    participant_id='PART_A_1',
    federation_job_id='JOB_AUTH_1',
    hospital_identifier='HOSP_A',
    authorization_status='APPROVED',
    expected_status='EXPECTED',
))
st.save_round(FederationRound(
    round_id='JOB_AUTH_1_R1',
    federation_job_id='JOB_AUTH_1',
    round_number=1,
    expected_participants=['HOSP_A', 'HOSP_B'],
    minimum_participants=2,
    deadline='2099-01-01T00:00:00+00:00',
))
st.save_round(FederationRound(
    round_id='JOB_AUTH_1_R2',
    federation_job_id='JOB_AUTH_1',
    round_number=2,
    expected_participants=['HOSP_A', 'HOSP_B'],
    minimum_participants=2,
    deadline='2099-01-01T00:00:00+00:00',
))
init_telemetry_tables(db)
`;
  const repoRoot = path.resolve(__dirname, '../../../');
  const r = spawnSync('python', ['-c', pyScript, dbPath, path.join(tempDir, 'artifacts')], {
    cwd: repoRoot,
    env: { ...process.env, PYTHONPATH: '.' },
    encoding: 'utf8',
  });
  if (r.status !== 0) {
    throw new Error(`Failed to init temp SQLite DB: ${r.stderr || r.stdout}`);
  }
};

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'medfl-tel-'));
  tempDbPath = path.join(tempDir, 'federation_metadata.db');
  process.env.FEDERATION_DB_PATH = tempDbPath;

  mongoServer = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongoServer.getUri();
  process.env.JWT_SECRET = 'telemetry-test-secret';
  process.env.JWT_EXPIRES_IN = '1h';
  process.env.NODE_ENV = 'test';
  process.env.TELEMETRY_STALE_SECONDS = '10';
  process.env.TELEMETRY_OFFLINE_SECONDS = '30';
  process.env.TELEMETRY_RATE_LIMIT_MAX = '25';
  process.env.TELEMETRY_RATE_LIMIT_WINDOW_MS = '10000';

  await mongoose.connect(process.env.MONGODB_URI);
  httpServer = http.createServer(app);
  socketModule.initSocket(httpServer);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
}, 180000);

afterAll(async () => {
  telemetryService._setVerifyParticipantForTest(null);
  delete process.env.FEDERATION_DB_PATH;
  if (httpServer) {
    await new Promise((resolve) => httpServer.close(resolve));
  }
  await mongoose.disconnect();
  if (mongoServer) {
    await mongoServer.stop();
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(async () => {
  telemetryService._resetRateLimits();
  telemetryService._setVerifyParticipantForTest(async (jobId, hospitalId) => {
    if (jobId === 'JOB_AUTH_1' && ['HOSP_A', 'HOSP_B'].includes(hospitalId)) {
      return { authorized: true };
    }
    return { authorized: false, reason: `Hospital ${hospitalId} not authorized for ${jobId}` };
  });

  if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
  initTempSqliteDb(tempDbPath);

  await Promise.all([
    User.deleteMany({}),
    Hospital.deleteMany({}),
    TrainingRequest.deleteMany({}),
  ]);

  await Hospital.create([
    { hospital_id: 'HOSP_A', name: 'Hospital Alpha (GPU)', status: 'active' },
    { hospital_id: 'HOSP_B', name: 'Hospital Beta (CPU)', status: 'active' },
  ]);

  const adminUser = await User.create({
    user_id: 'USR_ADM_1',
    name: 'Admin User',
    email: 'admin@test.org',
    password_hash: 'hash',
    role: ROLES.ADMIN,
    status: 'active',
  });
  const resUser = await User.create({
    user_id: 'USR_RES_1',
    name: 'Researcher User',
    email: 'res@test.org',
    password_hash: 'hash',
    role: ROLES.RESEARCHER,
    status: 'active',
  });
  hospAUser = await User.create({
    user_id: 'USR_HA_1',
    name: 'Op A',
    email: 'ha@test.org',
    password_hash: 'hash',
    role: ROLES.HOSPITAL_OPERATOR,
    hospital_id: 'HOSP_A',
    status: 'active',
  });
  hospBUser = await User.create({
    user_id: 'USR_HB_1',
    name: 'Op B',
    email: 'hb@test.org',
    password_hash: 'hash',
    role: ROLES.HOSPITAL_OPERATOR,
    hospital_id: 'HOSP_B',
    status: 'active',
  });

  adminToken = generateToken(adminUser);
  researcherToken = generateToken(resUser);
  hospAToken = generateToken(hospAUser);
  hospBToken = generateToken(hospBUser);
});

const gpuPayload = (overrides = {}) => ({
  timestamp: new Date().toISOString(),
  training_status: 'TRAINING',
  training_run_id: 'FED_JOB_AUTH_1_001',
  federation_job_id: 'JOB_AUTH_1',
  round_id: 'JOB_AUTH_1_R1',
  training_epoch: 2,
  total_epochs: 5,
  metrics: {
    cpu_percent: 64.2,
    cpu_cores: 16,
    cpu_frequency_mhz: 3200,
    ram_total_mb: 16384,
    ram_percent: 71.5,
    ram_used_mb: 11714,
    ram_available_mb: 4670,
    gpu_available: true,
    gpu_name: 'NVIDIA GeForce RTX 3050',
    gpu_percent: 82.0,
    gpu_memory_total_mb: 4096,
    vram_used_mb: 3100,
    vram_free_mb: 996,
    vram_percent: 75.68,
    disk_total_gb: 500,
    disk_used_gb: 210,
    disk_percent: 42.0,
    network_sent_mb: 12.5,
    network_received_mb: 48.2,
    process_memory_mb: 1024.5,
  },
  hardware_metadata: {
    cpu_model: 'AMD Ryzen 7',
    cpu_physical_cores: 8,
    cpu_logical_cores: 16,
    ram_total_mb: 16384,
    gpu_available: true,
    gpu_name: 'NVIDIA GeForce RTX 3050',
    vram_total_mb: 4096,
    os_info: 'Windows-11',
    python_version: '3.13.9',
    pytorch_version: '2.6.0',
    cuda_available: true,
    cuda_version: '12.6',
  },
  ...overrides,
});

const cpuPayload = (overrides = {}) => ({
  timestamp: new Date().toISOString(),
  training_status: 'TRAINING',
  training_run_id: 'FED_JOB_AUTH_1_002',
  federation_job_id: 'JOB_AUTH_1',
  round_id: 'JOB_AUTH_1_R1',
  metrics: {
    cpu_percent: 88.4,
    cpu_cores: 8,
    ram_total_mb: 8192,
    ram_percent: 62.0,
    ram_used_mb: 5079,
    ram_available_mb: 3113,
    gpu_available: false,
    gpu_percent: null,
    vram_used_mb: null,
    vram_free_mb: null,
    vram_percent: null,
    disk_total_gb: 256,
    disk_used_gb: 100,
    disk_percent: 39.1,
  },
  hardware_metadata: {
    cpu_model: 'Intel Xeon',
    cpu_physical_cores: 4,
    cpu_logical_cores: 8,
    ram_total_mb: 8192,
    gpu_available: false,
    gpu_name: null,
    vram_total_mb: null,
    os_info: 'Linux-6.8',
    python_version: '3.11.0',
    pytorch_version: '2.5.1',
    cuda_available: false,
    cuda_version: null,
  },
  ...overrides,
});

describe('Module 13 SQLite Hardware Telemetry & Historical Monitoring', () => {
  it('rejects unauthenticated and non-hospital submissions', async () => {
    const noAuth = await request(app).post('/api/v1/telemetry/hardware').send(gpuPayload());
    expect(noAuth.status).toBe(401);

    const asAdmin = await request(app)
      .post('/api/v1/telemetry/hardware')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(gpuPayload());
    expect(asAdmin.status).toBe(403);
  });

  it('rejects hospital identity spoofing and enforces privacy/schema rules', async () => {
    const spoof = await request(app)
      .post('/api/v1/telemetry/hardware')
      .set('Authorization', `Bearer ${hospAToken}`)
      .send(gpuPayload({ hospital_id: 'HOSP_B' }));
    expect(spoof.status).toBe(403);
    expect(spoof.body.error.code).toBe('HOSPITAL_IDENTITY_MISMATCH');

    const phiLeak = await request(app)
      .post('/api/v1/telemetry/hardware')
      .set('Authorization', `Bearer ${hospAToken}`)
      .send(gpuPayload({ raw_images: ['base64...'] }));
    expect(phiLeak.status).toBe(400);
    expect(phiLeak.body.error.code).toBe('PRIVACY_VIOLATION');

    const badRange = await request(app)
      .post('/api/v1/telemetry/hardware')
      .set('Authorization', `Bearer ${hospAToken}`)
      .send(gpuPayload({ metrics: { cpu_percent: 150, ram_percent: 50, gpu_available: false } }));
    expect(badRange.status).toBe(400);

    const fabricatedGpu = await request(app)
      .post('/api/v1/telemetry/hardware')
      .set('Authorization', `Bearer ${hospBToken}`)
      .send({
        training_status: 'TRAINING',
        metrics: { cpu_percent: 20, ram_percent: 30, gpu_available: false, gpu_percent: 0 },
      });
    expect(fabricatedGpu.status).toBe(400);

    const unauthJob = await request(app)
      .post('/api/v1/telemetry/hardware')
      .set('Authorization', `Bearer ${hospAToken}`)
      .send(gpuPayload({ federation_job_id: 'JOB_UNKNOWN' }));
    expect(unauthJob.status).toBe(403);
  });

  it('persists telemetry ONLY to SQLite federation_metadata.db (never MongoDB), broadcasts via Socket.io, and enforces isolation', async () => {
    const io = socketModule.getIo();
    const emitted = [];
    const origTo = io.to.bind(io);
    const toSpy = jest.spyOn(io, 'to').mockImplementation((room) => {
      const chain = origTo(room);
      const origEmit = chain.emit.bind(chain);
      chain.emit = (event, payload) => {
        emitted.push({ room, event, payload });
        return origEmit(event, payload);
      };
      return chain;
    });

    const resA = await request(app)
      .post('/api/v1/telemetry/hardware')
      .set('Authorization', `Bearer ${hospAToken}`)
      .send(gpuPayload());
    expect(resA.status).toBe(201);
    expect(resA.body.data.node.hospital_id).toBe('HOSP_A');
    expect(resA.body.data.node.participant_id).toBe('PART_A_1');
    expect(resA.body.data.node.telemetry_state).toBe('LIVE');
    expect(resA.body.data.node.metrics.disk_percent).toBe(42.0);
    expect(resA.body.data.node.metrics.process_memory_mb).toBe(1024.5);

    const resB = await request(app)
      .post('/api/v1/telemetry/hardware')
      .set('Authorization', `Bearer ${hospBToken}`)
      .send(cpuPayload());
    expect(resB.status).toBe(201);
    expect(resB.body.data.node.metrics.gpu_available).toBe(false);
    expect(resB.body.data.node.metrics.gpu_percent).toBeNull();

    // Complete HOSP_A session and verify session lifecycle recorded in SQLite
    const resAComplete = await request(app)
      .post('/api/v1/telemetry/hardware')
      .set('Authorization', `Bearer ${hospAToken}`)
      .send(gpuPayload({ training_status: 'COMPLETED', training_epoch: 5 }));
    expect(resAComplete.status).toBe(201);

    toSpy.mockRestore();
    const adminEmits = emitted.filter((e) => e.room === 'admin' && e.event === 'hardware_telemetry_update');
    expect(adminEmits.map((e) => e.payload.hospital_id)).toEqual(expect.arrayContaining(['HOSP_A', 'HOSP_B']));

    // Verify zero MongoDB telemetry collections exist
    const mongoCols = (await mongoose.connection.db.listCollections().toArray()).map((c) => c.name);
    expect(mongoCols).not.toContain('telemetrysamples');
    expect(mongoCols).not.toContain('hospitalhardwarenodes');

    // Admin sees both hospitals, hardware inventory, training sessions, and aggregated stats
    const adminLive = await request(app).get('/api/v1/telemetry/live').set('Authorization', `Bearer ${adminToken}`);
    expect(adminLive.status).toBe(200);
    expect(adminLive.body.data.nodes).toHaveLength(2);

    const invRes = await request(app).get('/api/v1/telemetry/inventory').set('Authorization', `Bearer ${adminToken}`);
    expect(invRes.status).toBe(200);
    expect(invRes.body.data.inventory).toHaveLength(2);
    expect(invRes.body.data.inventory.find((i) => i.hospital_identifier === 'HOSP_A').pytorch_version).toBe('2.6.0');

    const sesRes = await request(app).get('/api/v1/telemetry/sessions?federation_job_id=JOB_AUTH_1').set('Authorization', `Bearer ${adminToken}`);
    expect(sesRes.status).toBe(200);
    const sesA = sesRes.body.data.sessions.find((s) => s.session_id === 'FED_JOB_AUTH_1_001');
    expect(sesA.training_status).toBe('COMPLETED');
    expect(sesA.training_completed_at).toBeTruthy();

    const statsRes = await request(app).get('/api/v1/telemetry/stats?federation_job_id=JOB_AUTH_1').set('Authorization', `Bearer ${adminToken}`);
    expect(statsRes.status).toBe(200);
    expect(statsRes.body.data.stats).toHaveLength(2);

    // Hospital A isolation
    const hospALive = await request(app).get('/api/v1/telemetry/live').set('Authorization', `Bearer ${hospAToken}`);
    expect(hospALive.status).toBe(200);
    expect(hospALive.body.data.nodes).toHaveLength(1);
    expect(hospALive.body.data.nodes[0].hospital_id).toBe('HOSP_A');

    expect((await request(app).get('/api/v1/telemetry/live?hospital_id=HOSP_B').set('Authorization', `Bearer ${hospAToken}`)).status).toBe(403);
    expect((await request(app).get('/api/v1/telemetry/history?hospital_id=HOSP_B').set('Authorization', `Bearer ${hospAToken}`)).status).toBe(403);
    expect((await request(app).get('/api/v1/telemetry/inventory?hospital_id=HOSP_B').set('Authorization', `Bearer ${hospAToken}`)).status).toBe(403);

    // Researcher blocked
    expect((await request(app).get('/api/v1/telemetry/live').set('Authorization', `Bearer ${researcherToken}`)).status).toBe(403);
  });

  it('transitions stopped hospitals to STALE while keeping active hospitals LIVE', async () => {
    const staleTs = new Date(Date.now() - 20 * 1000).toISOString();
    await telemetryService.callTelemetryAdapter({
      action: 'ingest',
      payload: {
        hospital_identifier: 'HOSP_A',
        timestamp: staleTs,
        training_status: 'TRAINING',
        metrics: { cpu_percent: 50, ram_percent: 50, gpu_available: false },
      },
    });
    await telemetryService.callTelemetryAdapter({
      action: 'ingest',
      payload: {
        hospital_identifier: 'HOSP_B',
        timestamp: new Date().toISOString(),
        training_status: 'TRAINING',
        metrics: { cpu_percent: 40, ram_percent: 45, gpu_available: false },
      },
    });

    const live = await request(app).get('/api/v1/telemetry/live').set('Authorization', `Bearer ${adminToken}`);
    const nodeA = live.body.data.nodes.find((n) => n.hospital_id === 'HOSP_A');
    const nodeB = live.body.data.nodes.find((n) => n.hospital_id === 'HOSP_B');
    expect(nodeA.connection_state).toBe('STALE');
    expect(nodeB.connection_state).toBe('LIVE');
  });

  it('supports historical filtering, pagination, peak-preserving downsampling, and indefinite >30-day persistence in SQLite', async () => {
    const now = Date.now();
    for (let i = 0; i < 40; i++) {
      await telemetryService.callTelemetryAdapter({
        action: 'ingest',
        payload: {
          hospital_identifier: 'HOSP_A',
          federation_job_id: 'JOB_AUTH_1',
          round_id: i < 20 ? 'JOB_AUTH_1_R1' : 'JOB_AUTH_1_R2',
          session_id: 'RUN_1',
          training_status: 'TRAINING',
          timestamp: new Date(now - (40 - i) * 10000).toISOString(),
          metrics: {
            cpu_percent: i === 15 ? 99.5 : 30 + (i % 10),
            ram_percent: 55,
            ram_used_mb: 8000,
            ram_available_mb: 8000,
            gpu_available: true,
            gpu_percent: i === 15 ? 98.0 : 40,
            vram_used_mb: 2048,
            vram_free_mb: 2048,
            vram_percent: 50,
          },
        },
      });
    }

    // Also store records 45 days and 365 days in the past
    await telemetryService.callTelemetryAdapter({
      action: 'ingest',
      payload: {
        hospital_identifier: 'HOSP_A',
        federation_job_id: 'JOB_AUTH_1',
        timestamp: new Date(now - 45 * 86400 * 1000).toISOString(),
        training_status: 'COMPLETED',
        metrics: { cpu_percent: 12.3, ram_percent: 25.0, gpu_available: false },
      },
    });
    await telemetryService.callTelemetryAdapter({
      action: 'ingest',
      payload: {
        hospital_identifier: 'HOSP_A',
        federation_job_id: 'JOB_AUTH_1',
        timestamp: new Date(now - 365 * 86400 * 1000).toISOString(),
        training_status: 'COMPLETED',
        metrics: { cpu_percent: 18.7, ram_percent: 30.0, gpu_available: false },
      },
    });

    const paged = await request(app)
      .get('/api/v1/telemetry/history?round_id=JOB_AUTH_1_R1&downsample=false&page=1&limit=10')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(paged.status).toBe(200);
    expect(paged.body.data.total_count).toBe(20);
    expect(paged.body.data.samples).toHaveLength(10);

    const ds = await request(app)
      .get('/api/v1/telemetry/history?hospital_id=HOSP_A&max_points=20')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(ds.status).toBe(200);
    expect(ds.body.data.downsampled).toBe(true);
    expect(ds.body.data.samples.length).toBeLessThanOrEqual(20);
    expect(Math.max(...ds.body.data.samples.map((s) => s.cpu_percent))).toBe(99.5);

    const allTime = await request(app)
      .get('/api/v1/telemetry/history?hospital_id=HOSP_A&range=all&downsample=false&limit=100')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(allTime.status).toBe(200);
    expect(allTime.body.data.total_count).toBe(42);
    expect(allTime.body.data.samples.some((s) => s.cpu_percent === 18.7)).toBe(true);
    expect(allTime.body.data.samples.some((s) => s.cpu_percent === 12.3)).toBe(true);

    const cleanup = await request(app)
      .delete('/api/v1/telemetry/retention/cleanup')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(cleanup.status).toBe(404);
  });

  it('enforces per-hospital rate limiting', async () => {
    process.env.TELEMETRY_RATE_LIMIT_MAX = '3';
    for (let i = 0; i < 3; i++) {
      const ok = await request(app)
        .post('/api/v1/telemetry/hardware')
        .set('Authorization', `Bearer ${hospAToken}`)
        .send(gpuPayload());
      expect(ok.status).toBe(201);
    }
    const limited = await request(app)
      .post('/api/v1/telemetry/hardware')
      .set('Authorization', `Bearer ${hospAToken}`)
      .send(gpuPayload());
    expect(limited.status).toBe(429);
    process.env.TELEMETRY_RATE_LIMIT_MAX = '25';
  });

  it('imports summary-only resource statistics cleanly and filters by training_run_id', async () => {
    const workTmp = fs.mkdtempSync(path.join(tempDir, 'mlwork-'));
    const hDir = path.join(workTmp, 'HOSP_A', 'trained', 'mobilenet_v3_small');
    fs.mkdirSync(hDir, { recursive: true });
    fs.writeFileSync(path.join(workTmp, 'HOSP_A', '.hospital_id'), 'HOSP_A');
    const runId = 'FED_JOB_MAL_MNV3S_CLS2_V4_20261216_085834';
    fs.writeFileSync(
      path.join(hDir, `${runId}_run.json`),
      JSON.stringify({ model_id: runId, job_id: 'JOB_AUTH_1', round_id: 'JOB_AUTH_1_R1', started_at: '2026-12-16T08:58:34' })
    );
    fs.writeFileSync(
      path.join(hDir, `${runId}_resource_statistics.json`),
      JSON.stringify({
        hardware: {
          timestamp: '2026-12-16T03:28:42+00:00',
          cpu: { processor: 'Intel', physical_cores: 6, logical_cores: 12, utilization_percent: 8.9 },
          ram: { total_mb: 7830, available_mb: 767, utilization_percent: 90.2 },
          gpu: { cuda_available: true, gpu_name: 'GTX 1650', total_vram_mb: 4096, free_vram_mb: 3296 },
          storage: { total_mb: 486963, free_mb: 162256, utilization_percent: 66.7 },
        },
        training_configuration: { model_id: runId, epochs: 3 },
        monitor_summary: {
          sample_count: 371,
          peak_cpu_percent: 89.9,
          average_cpu_percent: 40.05,
          peak_ram_mb: 7618.34,
          peak_vram_mb: 4059.24,
          peak_gpu_utilization_percent: 87.0,
          gpu_utilization_available: true,
          duration_seconds: 398.6,
        },
        actual_training_duration_seconds: 378.1,
        measured_samples_per_second: 83.4,
        cuda_oom_event_count: 0,
      })
    );

    const imp1 = await telemetryService.importHistoricalTelemetry(workTmp);
    expect(imp1.imported_samples).toBe(1);
    expect(imp1.imported_summaries).toBe(1);

    const imp2 = await telemetryService.importHistoricalTelemetry(workTmp);
    expect(imp2.imported_samples).toBe(0);
    expect(imp2.imported_summaries).toBe(0);

    const histFiltered = await request(app)
      .get(`/api/v1/telemetry/history?range=all&training_run_id=${runId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(histFiltered.status).toBe(200);
    expect(histFiltered.body.data.total_count).toBe(1);
    expect(histFiltered.body.data.samples[0].source_type).toBe('imported_hardware_snapshot');
    expect(histFiltered.body.data.resource_summaries).toHaveLength(1);
    expect(histFiltered.body.data.resource_summaries[0].sample_count).toBe(371);

    const sumRes = await request(app)
      .get(`/api/v1/telemetry/summaries?training_run_id=${runId}`)
      .set('Authorization', `Bearer ${hospAToken}`);
    expect(sumRes.status).toBe(200);
    expect(sumRes.body.data.summaries).toHaveLength(1);
  });
});
