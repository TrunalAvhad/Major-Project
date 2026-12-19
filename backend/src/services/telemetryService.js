const fs = require('fs');
const { spawn } = require('child_process');
const path = require('path');
const Hospital = require('../authentication/models/Hospital');
const TrainingRequest = require('../models/TrainingRequest');

const ID_RE = /^[A-Za-z0-9_.-]{1,120}$/;
const TRAINING_STATES = new Set(['IDLE', 'PREPROCESSING', 'WAITING', 'TRAINING', 'COMPLETED', 'FAILED', 'CANCELLED']);
const ALLOWED_TOP_KEYS = new Set([
  'hospital_id',
  'hospital_identifier',
  'participant_id',
  'timestamp',
  'training_status',
  'training_run_id',
  'session_id',
  'model_id',
  'federation_job_id',
  'round_id',
  'update_id',
  'request_id',
  'training_epoch',
  'total_epochs',
  'training_step',
  'total_steps',
  'error_info',
  'metadata',
  'metrics',
  'hardware_metadata',
  'idempotency_key',
]);
const FORBIDDEN_PRIVACY_KEYS = new Set([
  'raw_images',
  'patient_data',
  'patient_id',
  'patient',
  'mrn',
  'phi',
  'dicom_files',
  'dataset_path',
  'model_weights',
  'weights',
  'checkpoint',
  'file_path',
]);

const getConfig = () => ({
  staleSeconds: Math.max(1, Number(process.env.TELEMETRY_STALE_SECONDS || 15)),
  offlineSeconds: Math.max(5, Number(process.env.TELEMETRY_OFFLINE_SECONDS || 60)),
  rateLimitWindowMs: Math.max(500, Number(process.env.TELEMETRY_RATE_LIMIT_WINDOW_MS || 10000)),
  rateLimitMax: Math.max(1, Number(process.env.TELEMETRY_RATE_LIMIT_MAX || 30)),
});

const REPO_ROOT = path.resolve(__dirname, '../../../');
const TELEMETRY_ADAPTER_PATH = path.resolve(REPO_ROOT, 'federation/telemetry_adapter.py');
const FED_ADAPTER_PATH = path.resolve(REPO_ROOT, 'federation/api_adapter.py');

const resolvePythonBin = () => {
  if (process.env.PYTHON_BIN) return process.env.PYTHON_BIN;
  if (process.env.MEDFL_PYTHON) return process.env.MEDFL_PYTHON;
  const venvPy = path.join(
    REPO_ROOT,
    '.venv',
    process.platform === 'win32' ? 'Scripts' : 'bin',
    process.platform === 'win32' ? 'python.exe' : 'python'
  );
  return fs.existsSync(venvPy) ? venvPy : 'python';
};

const callTelemetryAdapter = (payload) => new Promise((resolve, reject) => {
  const pythonBin = resolvePythonBin();
  const child = spawn(pythonBin, [TELEMETRY_ADAPTER_PATH], {
    cwd: REPO_ROOT,
    env: { ...process.env, PYTHONPATH: REPO_ROOT, PYTHONUNBUFFERED: '1' },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  child.on('error', (err) => reject(err));
  child.on('close', (code) => {
    if (code !== 0) {
      return reject(new Error(`Telemetry adapter (${pythonBin}) exited ${code}: ${stderr || stdout}`));
    }
    try {
      const parsed = JSON.parse(stdout);
      if (!parsed.success) return reject(new Error(parsed.error || 'Telemetry adapter failed'));
      resolve(parsed);
    } catch (err) {
      reject(new Error(`Invalid telemetry adapter JSON: ${stdout}`));
    }
  });
  const reqBody = { ...payload };
  if (process.env.FEDERATION_DB_PATH && !reqBody.db_path) {
    reqBody.db_path = process.env.FEDERATION_DB_PATH;
  }
  child.stdin.write(JSON.stringify(reqBody));
  child.stdin.end();
});

// Sliding-window per-hospital rate limiter
const rateBuckets = new Map();

const checkRateLimit = (hospitalId) => {
  const { rateLimitWindowMs, rateLimitMax } = getConfig();
  const now = Date.now();
  const cutoff = now - rateLimitWindowMs;
  const timestamps = (rateBuckets.get(hospitalId) || []).filter((t) => t > cutoff);
  if (timestamps.length >= rateLimitMax) {
    rateBuckets.set(hospitalId, timestamps);
    return false;
  }
  timestamps.push(now);
  rateBuckets.set(hospitalId, timestamps);
  return true;
};

const _resetRateLimits = () => {
  rateBuckets.clear();
};

const participantCache = new Map();
const PARTICIPANT_CACHE_TTL_MS = 15000;

let customVerifyParticipant = null;
const _setVerifyParticipantForTest = (fn) => {
  customVerifyParticipant = fn;
  participantCache.clear();
};

const callVerifyParticipantAdapter = (jobId, hospitalId, roundId) => new Promise((resolve, reject) => {
  const pythonBin = resolvePythonBin();
  const child = spawn(pythonBin, [FED_ADAPTER_PATH], {
    cwd: REPO_ROOT,
    env: { ...process.env, PYTHONPATH: REPO_ROOT, PYTHONUNBUFFERED: '1' },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  child.on('error', (err) => reject(err));
  child.on('close', (code) => {
    if (code !== 0) {
      return reject(new Error(`Adapter exited ${code}: ${stderr}`));
    }
    try {
      resolve(JSON.parse(stdout));
    } catch (e) {
      reject(new Error(`Invalid adapter JSON: ${stdout}`));
    }
  });
  child.stdin.write(JSON.stringify({
    action: 'verify_participant',
    job_id: jobId,
    participant_id: hospitalId,
    round_id: roundId || null,
  }));
  child.stdin.end();
});

const verifyFederationParticipant = async (jobId, hospitalId, roundId) => {
  if (customVerifyParticipant) {
    return customVerifyParticipant(jobId, hospitalId, roundId);
  }
  const cacheKey = `${jobId}:${hospitalId}:${roundId || ''}`;
  const cached = participantCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.result;
  }
  const res = await callVerifyParticipantAdapter(jobId, hospitalId, roundId);
  const result = {
    authorized: Boolean(res && res.success && res.authorized),
    reason: res?.reason || res?.error || 'Not authorized for federation job',
  };
  participantCache.set(cacheKey, { result, expiresAt: Date.now() + PARTICIPANT_CACHE_TTL_MS });
  return result;
};

const containsForbiddenPrivacyKey = (obj, depth = 0) => {
  if (!obj || typeof obj !== 'object' || depth > 5) return null;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const hit = containsForbiddenPrivacyKey(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  for (const [k, v] of Object.entries(obj)) {
    const lower = String(k).toLowerCase();
    if (FORBIDDEN_PRIVACY_KEYS.has(lower)) return k;
    const hit = containsForbiddenPrivacyKey(v, depth + 1);
    if (hit) return hit;
  }
  return null;
};

const parseBoundedNumber = (val, min, max, fieldName) => {
  if (val === null || val === undefined) return { ok: true, value: null };
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    return { ok: false, error: `${fieldName} must be a finite number or null` };
  }
  if (val < min || val > max) {
    return { ok: false, error: `${fieldName} must be between ${min} and ${max}` };
  }
  return { ok: true, value: Math.round(val * 100) / 100 };
};

const parseBoundedInt = (val, min, max, fieldName) => {
  if (val === null || val === undefined) return { ok: true, value: null };
  if (!Number.isInteger(val) || val < min || val > max) {
    return { ok: false, error: `${fieldName} must be an integer between ${min} and ${max}` };
  }
  return { ok: true, value: val };
};

const validateTelemetryPayload = (body, authenticatedHospitalId) => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, code: 'VALIDATION_ERROR', error: 'Request body must be a JSON object.' };
  }

  const forbidden = containsForbiddenPrivacyKey(body);
  if (forbidden) {
    return {
      status: 400,
      code: 'PRIVACY_VIOLATION',
      error: `Forbidden field '${forbidden}' rejected by telemetry privacy boundary.`,
    };
  }

  for (const key of Object.keys(body)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      return { status: 400, code: 'VALIDATION_ERROR', error: `Unexpected telemetry field: ${key}` };
    }
  }

  const suppliedHosp = body.hospital_identifier ?? body.hospital_id;
  if (suppliedHosp !== undefined && suppliedHosp !== null && suppliedHosp !== authenticatedHospitalId) {
    return {
      status: 403,
      code: 'HOSPITAL_IDENTITY_MISMATCH',
      error: 'Cannot submit telemetry for another hospital identity.',
    };
  }

  const trainingStatus = body.training_status || 'TRAINING';
  if (!TRAINING_STATES.has(trainingStatus)) {
    return {
      status: 400,
      code: 'VALIDATION_ERROR',
      error: `training_status must be one of: ${Array.from(TRAINING_STATES).join(', ')}`,
    };
  }

  for (const idField of ['training_run_id', 'session_id', 'model_id', 'federation_job_id', 'round_id', 'update_id', 'participant_id', 'request_id']) {
    const val = body[idField];
    if (val !== undefined && val !== null) {
      if (typeof val !== 'string' || !ID_RE.test(val)) {
        return { status: 400, code: 'VALIDATION_ERROR', error: `Invalid ${idField} format.` };
      }
    }
  }
  if (body.round_id && !body.federation_job_id) {
    return { status: 400, code: 'VALIDATION_ERROR', error: 'round_id requires federation_job_id.' };
  }

  let ts = new Date();
  if (body.timestamp !== undefined && body.timestamp !== null) {
    const parsed = new Date(body.timestamp);
    if (Number.isNaN(parsed.getTime())) {
      return { status: 400, code: 'VALIDATION_ERROR', error: 'Invalid timestamp format.' };
    }
    if (parsed.getTime() > Date.now() + 5 * 60 * 1000) {
      return { status: 400, code: 'VALIDATION_ERROR', error: 'Telemetry timestamp cannot be far in the future.' };
    }
    ts = parsed;
  }

  if (!body.metrics || typeof body.metrics !== 'object' || Array.isArray(body.metrics)) {
    return { status: 400, code: 'VALIDATION_ERROR', error: 'metrics object is required.' };
  }

  const m = body.metrics;
  const cpuPct = parseBoundedNumber(m.cpu_percent, 0, 100, 'metrics.cpu_percent');
  const cpuCores = parseBoundedInt(m.cpu_cores, 1, 8192, 'metrics.cpu_cores');
  const cpuFreq = parseBoundedNumber(m.cpu_frequency_mhz, 0, 100000, 'metrics.cpu_frequency_mhz');
  const ramTotal = parseBoundedNumber(m.ram_total_mb, 0, 16777216, 'metrics.ram_total_mb');
  const ramPct = parseBoundedNumber(m.ram_percent, 0, 100, 'metrics.ram_percent');
  const ramUsed = parseBoundedNumber(m.ram_used_mb, 0, 16777216, 'metrics.ram_used_mb');
  const ramAvail = parseBoundedNumber(m.ram_available_mb, 0, 16777216, 'metrics.ram_available_mb');
  const diskTotal = parseBoundedNumber(m.disk_total_gb, 0, 1048576, 'metrics.disk_total_gb');
  const diskUsed = parseBoundedNumber(m.disk_used_gb, 0, 1048576, 'metrics.disk_used_gb');
  const diskPct = parseBoundedNumber(m.disk_percent, 0, 100, 'metrics.disk_percent');
  const netSent = parseBoundedNumber(m.network_sent_mb, 0, 1073741824, 'metrics.network_sent_mb');
  const netRecv = parseBoundedNumber(m.network_received_mb, 0, 1073741824, 'metrics.network_received_mb');
  const procMem = parseBoundedNumber(m.process_memory_mb, 0, 16777216, 'metrics.process_memory_mb');

  const gpuAvailable = Boolean(m.gpu_available);
  const gpuPct = gpuAvailable ? parseBoundedNumber(m.gpu_percent, 0, 100, 'metrics.gpu_percent') : { ok: true, value: null };
  const gpuMemTotal = gpuAvailable ? parseBoundedNumber(m.gpu_memory_total_mb, 0, 16777216, 'metrics.gpu_memory_total_mb') : { ok: true, value: null };
  const vramUsed = gpuAvailable ? parseBoundedNumber(m.vram_used_mb, 0, 16777216, 'metrics.vram_used_mb') : { ok: true, value: null };
  const vramFree = gpuAvailable ? parseBoundedNumber(m.vram_free_mb, 0, 16777216, 'metrics.vram_free_mb') : { ok: true, value: null };
  const vramPct = gpuAvailable ? parseBoundedNumber(m.vram_percent, 0, 100, 'metrics.vram_percent') : { ok: true, value: null };

  const epochCheck = parseBoundedInt(body.training_epoch, 0, 1000000, 'training_epoch');
  const totalEpochsCheck = parseBoundedInt(body.total_epochs, 0, 1000000, 'total_epochs');
  const stepCheck = parseBoundedInt(body.training_step, 0, 100000000, 'training_step');
  const totalStepsCheck = parseBoundedInt(body.total_steps, 0, 100000000, 'total_steps');

  for (const check of [
    cpuPct, cpuCores, cpuFreq, ramTotal, ramPct, ramUsed, ramAvail,
    diskTotal, diskUsed, diskPct, netSent, netRecv, procMem,
    gpuPct, gpuMemTotal, vramUsed, vramFree, vramPct,
    epochCheck, totalEpochsCheck, stepCheck, totalStepsCheck,
  ]) {
    if (!check.ok) {
      return { status: 400, code: 'VALIDATION_ERROR', error: check.error };
    }
  }

  if (!gpuAvailable) {
    for (const k of ['gpu_percent', 'vram_used_mb', 'vram_free_mb', 'vram_percent']) {
      if (m[k] !== undefined && m[k] !== null) {
        return {
          status: 400,
          code: 'VALIDATION_ERROR',
          error: `${k} must be null when gpu_available is false.`,
        };
      }
    }
  }

  let metadata = null;
  if (body.hardware_metadata !== undefined && body.hardware_metadata !== null) {
    if (typeof body.hardware_metadata !== 'object' || Array.isArray(body.hardware_metadata)) {
      return { status: 400, code: 'VALIDATION_ERROR', error: 'hardware_metadata must be an object.' };
    }
    const hm = body.hardware_metadata;
    const hmRamTotal = parseBoundedNumber(hm.ram_total_mb, 0, 16777216, 'hardware_metadata.ram_total_mb');
    const hmVramTotal = hm.gpu_available
      ? parseBoundedNumber(hm.vram_total_mb, 0, 16777216, 'hardware_metadata.vram_total_mb')
      : { ok: true, value: null };
    const physCores = parseBoundedInt(hm.cpu_physical_cores, 1, 4096, 'hardware_metadata.cpu_physical_cores');
    const logCores = parseBoundedInt(hm.cpu_logical_cores, 1, 8192, 'hardware_metadata.cpu_logical_cores');
    for (const check of [hmRamTotal, hmVramTotal, physCores, logCores]) {
      if (!check.ok) {
        return { status: 400, code: 'VALIDATION_ERROR', error: check.error };
      }
    }
    if (hmRamTotal.value !== null && ramUsed.value !== null && ramUsed.value > hmRamTotal.value * 1.05) {
      return { status: 400, code: 'VALIDATION_ERROR', error: 'metrics.ram_used_mb exceeds hardware_metadata.ram_total_mb.' };
    }
    if (hmVramTotal.value !== null && vramUsed.value !== null && vramUsed.value > hmVramTotal.value * 1.05) {
      return { status: 400, code: 'VALIDATION_ERROR', error: 'metrics.vram_used_mb exceeds hardware_metadata.vram_total_mb.' };
    }
    metadata = {
      cpu_model: typeof hm.cpu_model === 'string' ? hm.cpu_model.slice(0, 160) : null,
      cpu_physical_cores: physCores.value,
      cpu_logical_cores: logCores.value,
      ram_total_mb: hmRamTotal.value,
      gpu_available: Boolean(hm.gpu_available),
      gpu_name: hm.gpu_available && typeof hm.gpu_name === 'string' ? hm.gpu_name.slice(0, 160) : null,
      vram_total_mb: hmVramTotal.value,
      os_info: typeof hm.os_info === 'string' ? hm.os_info.slice(0, 160) : null,
      python_version: typeof hm.python_version === 'string' ? hm.python_version.slice(0, 40) : null,
      pytorch_version: typeof hm.pytorch_version === 'string' ? hm.pytorch_version.slice(0, 60) : null,
      cuda_available: Boolean(hm.cuda_available ?? hm.gpu_available),
      cuda_version: hm.gpu_available && typeof hm.cuda_version === 'string' ? hm.cuda_version.slice(0, 40) : null,
    };
  }

  return {
    ok: true,
    value: {
      hospital_identifier: authenticatedHospitalId,
      participant_id: body.participant_id || null,
      timestamp: ts.toISOString(),
      training_status: trainingStatus,
      training_run_id: body.training_run_id || body.session_id || null,
      session_id: body.session_id || body.training_run_id || null,
      model_id: body.model_id || body.training_run_id || null,
      federation_job_id: body.federation_job_id || null,
      round_id: body.round_id || null,
      update_id: body.update_id || null,
      request_id: body.request_id || null,
      training_epoch: epochCheck.value,
      total_epochs: totalEpochsCheck.value,
      training_step: stepCheck.value,
      total_steps: totalStepsCheck.value,
      error_info: typeof body.error_info === 'string' ? body.error_info.slice(0, 500) : null,
      metadata: body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata) ? body.metadata : null,
      idempotency_key: typeof body.idempotency_key === 'string' ? body.idempotency_key.slice(0, 160) : null,
      metrics: {
        cpu_percent: cpuPct.value,
        cpu_cores: cpuCores.value,
        cpu_frequency_mhz: cpuFreq.value,
        ram_total_mb: ramTotal.value,
        ram_percent: ramPct.value,
        ram_used_mb: ramUsed.value,
        ram_available_mb: ramAvail.value,
        gpu_available: gpuAvailable,
        gpu_name: gpuAvailable && typeof m.gpu_name === 'string' ? m.gpu_name.slice(0, 160) : null,
        gpu_percent: gpuPct.value,
        gpu_memory_total_mb: gpuMemTotal.value,
        vram_used_mb: vramUsed.value,
        vram_free_mb: vramFree.value,
        vram_percent: vramPct.value,
        disk_total_gb: diskTotal.value,
        disk_used_gb: diskUsed.value,
        disk_percent: diskPct.value,
        network_sent_mb: netSent.value,
        network_received_mb: netRecv.value,
        process_memory_mb: procMem.value,
      },
      hardware_metadata: metadata,
    },
  };
};

const computeNodeConnectionState = (sample, nowMs = Date.now()) => {
  const { staleSeconds, offlineSeconds } = getConfig();
  if (!sample || !sample.timestamp) {
    return {
      connection_state: 'NOT_AVAILABLE',
      telemetry_state: 'NOT AVAILABLE',
      age_seconds: null,
    };
  }
  const ageSeconds = Math.max(0, Math.round((nowMs - new Date(sample.timestamp).getTime()) / 1000));
  const status = sample.training_status || 'IDLE';

  if (status === 'COMPLETED' || status === 'FAILED' || status === 'CANCELLED') {
    return { connection_state: status, telemetry_state: status, age_seconds: ageSeconds };
  }
  if (ageSeconds <= staleSeconds) {
    return { connection_state: 'LIVE', telemetry_state: 'LIVE', age_seconds: ageSeconds };
  }
  if (ageSeconds <= offlineSeconds) {
    return { connection_state: 'STALE', telemetry_state: 'STALE', age_seconds: ageSeconds };
  }
  return { connection_state: 'OFFLINE', telemetry_state: 'OFFLINE', age_seconds: ageSeconds };
};

const formatLiveNode = (hospitalDoc, sample, inventory, nowMs = Date.now()) => {
  const hospitalId = hospitalDoc?.hospital_id || sample?.hospital_identifier || inventory?.hospital_identifier;
  const hospitalName = hospitalDoc?.name || hospitalId;
  const state = computeNodeConnectionState(sample, nowMs);
  const meta = inventory || {};
  const gpuAvailable = Boolean(sample?.gpu_available ?? meta.gpu_available);

  return {
    hospital_id: hospitalId,
    hospital_name: hospitalName,
    participant_id: sample?.participant_id || meta.participant_id || null,
    telemetry_state: state.telemetry_state,
    connection_state: state.connection_state,
    age_seconds: state.age_seconds,
    training_status: sample?.training_status || 'IDLE',
    training_run_id: sample?.session_id || null,
    federation_job_id: sample?.federation_job_id || null,
    round_id: sample?.round_id || null,
    update_id: sample?.update_id || null,
    request_id: sample?.request_id || null,
    training_epoch: sample?.training_epoch ?? null,
    training_step: sample?.training_step ?? null,
    last_telemetry_at: sample?.timestamp || null,
    hardware_metadata: {
      cpu_model: meta.cpu_model ?? null,
      cpu_physical_cores: meta.cpu_physical_cores ?? null,
      cpu_logical_cores: meta.cpu_logical_cores ?? sample?.cpu_cores ?? null,
      ram_total_mb: meta.ram_total_mb ?? sample?.ram_total_mb ?? null,
      gpu_available: gpuAvailable,
      gpu_name: gpuAvailable ? (meta.gpu_model ?? sample?.gpu_name ?? null) : null,
      vram_total_mb: gpuAvailable ? (meta.gpu_memory_total_mb ?? sample?.gpu_memory_total_mb ?? null) : null,
      os_info: meta.os_info ?? null,
      python_version: meta.python_version ?? null,
      pytorch_version: meta.pytorch_version ?? null,
      cuda_available: Boolean(meta.cuda_available ?? gpuAvailable),
      cuda_version: gpuAvailable ? (meta.cuda_version ?? null) : null,
    },
    metrics: sample ? {
      cpu_percent: sample.cpu_percent ?? null,
      cpu_cores: sample.cpu_cores ?? null,
      cpu_frequency_mhz: sample.cpu_frequency_mhz ?? null,
      ram_percent: sample.ram_percent ?? null,
      ram_used_mb: sample.ram_used_mb ?? null,
      ram_available_mb: sample.ram_available_mb ?? null,
      gpu_available: gpuAvailable,
      gpu_percent: gpuAvailable ? (sample.gpu_utilization_percent ?? null) : null,
      vram_used_mb: gpuAvailable ? (sample.gpu_memory_used_mb ?? null) : null,
      vram_free_mb: gpuAvailable ? (sample.vram_free_mb ?? null) : null,
      vram_percent: gpuAvailable ? (sample.gpu_memory_percent ?? null) : null,
      disk_total_gb: sample.disk_total_gb ?? null,
      disk_used_gb: sample.disk_used_gb ?? null,
      disk_percent: sample.disk_percent ?? null,
      network_sent_mb: sample.network_sent_mb ?? null,
      network_received_mb: sample.network_received_mb ?? null,
      process_memory_mb: sample.process_memory_mb ?? null,
    } : null,
  };
};

const resolveTimeWindow = (query) => {
  const now = Date.now();
  const rangeMap = {
    '15m': 15 * 60 * 1000,
    '1h': 60 * 60 * 1000,
    '6h': 6 * 60 * 60 * 1000,
    '24h': 24 * 60 * 60 * 1000,
    '7d': 7 * 24 * 60 * 60 * 1000,
  };
  let fromDate = null;
  let toDate = null;

  if (query.range && query.range !== 'all' && rangeMap[query.range]) {
    fromDate = new Date(now - rangeMap[query.range]);
    toDate = new Date(now);
  }
  if (query.from) {
    const f = new Date(query.from);
    if (Number.isNaN(f.getTime())) return { error: 'Invalid `from` date parameter.' };
    fromDate = f;
  }
  if (query.to) {
    const t = new Date(query.to);
    if (Number.isNaN(t.getTime())) return { error: 'Invalid `to` date parameter.' };
    toDate = t;
  }
  if (fromDate && toDate && fromDate > toDate) {
    return { error: '`from` timestamp must be earlier than `to` timestamp.' };
  }
  return { fromDate, toDate };
};

const ingestHardwareTelemetry = async (reqUser, body) => {
  const hospitalId = reqUser.hospital_id;
  if (!hospitalId) {
    return { status: 403, code: 'HOSPITAL_ACCESS_DENIED', error: 'Hospital operator must belong to a hospital.' };
  }

  if (!checkRateLimit(hospitalId)) {
    return { status: 429, code: 'RATE_LIMITED', error: 'Telemetry rate limit exceeded; try again shortly.' };
  }

  const validation = validateTelemetryPayload(body, hospitalId);
  if (!validation.ok) {
    return validation;
  }
  const clean = validation.value;

  if (clean.federation_job_id) {
    try {
      const auth = await verifyFederationParticipant(clean.federation_job_id, hospitalId, clean.round_id);
      if (!auth.authorized) {
        return { status: 403, code: 'FEDERATION_FORBIDDEN', error: auth.reason };
      }
    } catch (err) {
      return { status: 502, code: 'FEDERATION_VERIFY_FAILED', error: `Unable to verify federation job authorization: ${err.message}` };
    }
  }

  if (clean.request_id) {
    const tr = await TrainingRequest.findOne({ request_id: clean.request_id }).lean();
    if (!tr) {
      return { status: 404, code: 'NOT_FOUND', error: 'Linked training request not found.' };
    }
    const activeEntry = (tr.participating_hospitals || []).find(
      (p) => p.hospital_id === hospitalId && p.status !== 'WITHDRAWN'
    );
    if (!activeEntry) {
      return { status: 403, code: 'REQUEST_FORBIDDEN', error: 'Hospital is not an active participant in this training request.' };
    }
  }

  const persisted = await callTelemetryAdapter({ action: 'ingest', payload: clean });
  const hospitalDoc = await Hospital.findOne({ hospital_id: hospitalId }).select('hospital_id name').lean();
  const liveNode = formatLiveNode(hospitalDoc, persisted.sample, persisted.inventory);

  return {
    ok: true,
    liveNode,
    sample_id: persisted.telemetry_id,
  };
};

const getLiveTelemetryNodes = async ({ isAdmin, hospitalId, jobIdFilter }) => {
  const res = await callTelemetryAdapter({
    action: 'live',
    job_id: jobIdFilter || null,
    hospital_id: isAdmin ? null : hospitalId,
  });
  const latestMap = new Map((res.latest_samples || []).map((s) => [s.hospital_identifier, s]));
  const invMap = res.inventories || {};

  if (!isAdmin) {
    const hospital = await Hospital.findOne({ hospital_id: hospitalId }).select('hospital_id name').lean();
    const formatted = formatLiveNode(
      hospital || { hospital_id: hospitalId, name: hospitalId },
      latestMap.get(hospitalId) || null,
      invMap[hospitalId] || null
    );
    return [formatted];
  }

  const hospitals = await Hospital.find({ status: 'active' }).select('hospital_id name').lean();
  const hospitalById = new Map(hospitals.map((h) => [h.hospital_id, h]));

  const allIds = jobIdFilter
    ? Array.from(latestMap.keys())
    : Array.from(new Set([...hospitalById.keys(), ...latestMap.keys()])).sort();

  return allIds.map((hid) =>
    formatLiveNode(
      hospitalById.get(hid) || { hospital_id: hid, name: hid },
      latestMap.get(hid) || null,
      invMap[hid] || null
    )
  );
};

const queryHistoricalTelemetry = async (filters) => {
  const [res, statsRes, summariesRes] = await Promise.all([
    callTelemetryAdapter({ action: 'history', filters }),
    callTelemetryAdapter({ action: 'stats', filters }),
    callTelemetryAdapter({ action: 'summaries', filters }),
  ]);
  const inventories = res.inventories || {};

  const hospitalIds = Array.from(
    new Set([
      ...(res.samples || []).map((s) => s.hospital_identifier),
      ...(summariesRes.summaries || []).map((s) => s.hospital_identifier),
      ...Object.keys(inventories),
    ])
  );
  const hospitals = hospitalIds.length
    ? await Hospital.find({ hospital_id: { $in: hospitalIds } }).select('hospital_id name').lean()
    : [];
  const hospitalNames = Object.fromEntries(hospitals.map((h) => [h.hospital_id, h.name]));

  const hardwareProfiles = Object.fromEntries(
    Object.entries(inventories).map(([hid, inv]) => [
      hid,
      {
        ...inv,
        hospital_name: hospitalNames[hid] || hid,
      },
    ])
  );
  for (const hid of hospitalIds) {
    if (!hardwareProfiles[hid]) {
      hardwareProfiles[hid] = { hospital_name: hospitalNames[hid] || hid };
    }
  }

  return {
    samples: res.samples || [],
    downsampled: Boolean(res.downsampled),
    total_count: res.total_count || 0,
    page: res.page || 1,
    limit: res.limit || 200,
    hardware_profiles: hardwareProfiles,
    aggregated_stats: statsRes.stats || [],
    resource_summaries: summariesRes.summaries || [],
  };
};

const queryHardwareInventory = async (hospitalId = null) => {
  const res = await callTelemetryAdapter({ action: 'inventory', hospital_id: hospitalId });
  const rows = res.inventory || [];
  const ids = rows.map((r) => r.hospital_identifier);
  const hospitals = ids.length ? await Hospital.find({ hospital_id: { $in: ids } }).select('hospital_id name').lean() : [];
  const names = Object.fromEntries(hospitals.map((h) => [h.hospital_id, h.name]));
  return rows.map((r) => ({ ...r, hospital_name: names[r.hospital_identifier] || r.hospital_identifier }));
};

const queryTrainingSessions = async (filters) => {
  const res = await callTelemetryAdapter({ action: 'sessions', filters });
  return {
    total_count: res.total_count || 0,
    sessions: res.sessions || [],
    page: res.page || 1,
    limit: res.limit || 100,
  };
};

const queryAggregatedStats = async (filters) => {
  const res = await callTelemetryAdapter({ action: 'stats', filters });
  return res.stats || [];
};

const queryResourceSummaries = async (filters) => {
  const res = await callTelemetryAdapter({ action: 'summaries', filters });
  return res.summaries || [];
};

const importHistoricalTelemetry = async (workDir = null) => {
  return callTelemetryAdapter({ action: 'import_history', work_dir: workDir || null });
};

module.exports = {
  getConfig,
  resolvePythonBin,
  checkRateLimit,
  _resetRateLimits,
  _setVerifyParticipantForTest,
  validateTelemetryPayload,
  computeNodeConnectionState,
  formatLiveNode,
  resolveTimeWindow,
  ingestHardwareTelemetry,
  getLiveTelemetryNodes,
  queryHistoricalTelemetry,
  queryHardwareInventory,
  queryTrainingSessions,
  queryAggregatedStats,
  queryResourceSummaries,
  importHistoricalTelemetry,
  callTelemetryAdapter,
};
