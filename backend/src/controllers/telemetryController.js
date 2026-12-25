const { ROLES } = require('../authentication/permissions/roles');
const AuditService = require('../authentication/services/auditService');
const {
  getConfig,
  resolveTimeWindow,
  ingestHardwareTelemetry,
  getLiveTelemetryNodes,
  queryHistoricalTelemetry,
  queryHardwareInventory,
  queryTrainingSessions,
  queryAggregatedStats,
  queryResourceSummaries,
  importHistoricalTelemetry,
} = require('../services/telemetryService');

const ID_RE = /^[A-Za-z0-9_.-]{1,120}$/;

const postHardwareTelemetry = async (req, res) => {
  try {
    const result = await ingestHardwareTelemetry(req.user, req.body);
    if (!result.ok) {
      return res.status(result.status || 400).json({
        success: false,
        error: { code: result.code || 'TELEMETRY_ERROR', message: result.error },
      });
    }

    try {
      const { getIo } = require('../socket');
      const io = getIo();
      io.to('admin').emit('hardware_telemetry_update', result.liveNode);
      io.to(`hospital_${req.user.hospital_id}`).emit('hardware_telemetry_update', result.liveNode);
    } catch (_) {
      // Socket.io may not be initialized in isolated HTTP tests
    }

    return res.status(201).json({
      success: true,
      data: {
        sample_id: result.sample_id,
        node: result.liveNode,
      },
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: err.message },
    });
  }
};

const getLiveTelemetry = async (req, res) => {
  try {
    const isAdmin = req.user.role === ROLES.ADMIN;
    const isHospital = req.user.role === ROLES.HOSPITAL_OPERATOR;

    if (!isAdmin && !isHospital) {
      return res.status(403).json({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Not authorized to access hardware telemetry.' },
      });
    }

    const { staleSeconds, offlineSeconds } = getConfig();
    const jobIdFilter = typeof req.query.job_id === 'string' && req.query.job_id.trim() ? req.query.job_id.trim() : null;
    if (jobIdFilter && !ID_RE.test(jobIdFilter)) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Invalid job_id filter.' },
      });
    }

    if (isHospital) {
      const hospitalId = req.user.hospital_id;
      if (!hospitalId) {
        return res.status(403).json({
          success: false,
          error: { code: 'HOSPITAL_ACCESS_DENIED', message: 'No hospital_id associated with account.' },
        });
      }
      if (req.query.hospital_id && req.query.hospital_id !== hospitalId) {
        return res.status(403).json({
          success: false,
          error: { code: 'FORBIDDEN', message: 'Hospitals may only view their own telemetry.' },
        });
      }
    }

    const nodes = await getLiveTelemetryNodes({
      isAdmin,
      hospitalId: req.user.hospital_id,
      jobIdFilter,
    });

    return res.status(200).json({
      success: true,
      data: {
        stale_threshold_seconds: staleSeconds,
        offline_threshold_seconds: offlineSeconds,
        nodes,
      },
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: err.message },
    });
  }
};

const parseScopeFilters = (req) => {
  const isAdmin = req.user.role === ROLES.ADMIN;
  const isHospital = req.user.role === ROLES.HOSPITAL_OPERATOR;

  if (!isAdmin && !isHospital) {
    return { status: 403, code: 'FORBIDDEN', error: 'Not authorized to access hardware telemetry.' };
  }

  const filters = {};

  if (isHospital) {
    const ownId = req.user.hospital_id;
    if (!ownId) {
      return { status: 403, code: 'HOSPITAL_ACCESS_DENIED', error: 'No hospital_id associated with account.' };
    }
    const reqHosp = req.query.hospital_id || req.query.hospital_identifier;
    if (reqHosp && reqHosp !== ownId) {
      return { status: 403, code: 'FORBIDDEN', error: 'Hospitals may only view their own historical telemetry.' };
    }
    if (req.query.hospital_ids) {
      const requested = String(req.query.hospital_ids).split(',').map((s) => s.trim()).filter(Boolean);
      if (requested.some((id) => id !== ownId)) {
        return { status: 403, code: 'FORBIDDEN', error: 'Hospitals may only view their own historical telemetry.' };
      }
    }
    filters.hospital_identifier = ownId;
  } else {
    const reqHosp = req.query.hospital_id || req.query.hospital_identifier;
    if (reqHosp) {
      if (!ID_RE.test(reqHosp)) {
        return { status: 400, code: 'VALIDATION_ERROR', error: 'Invalid hospital_id.' };
      }
      filters.hospital_identifier = reqHosp;
    } else if (req.query.hospital_ids) {
      const ids = String(req.query.hospital_ids).split(',').map((s) => s.trim()).filter(Boolean);
      if (ids.some((id) => !ID_RE.test(id))) {
        return { status: 400, code: 'VALIDATION_ERROR', error: 'Invalid hospital_ids.' };
      }
      if (ids.length > 0) filters.hospital_ids = ids;
    }
  }

  for (const field of ['federation_job_id', 'round_id', 'participant_id', 'update_id', 'training_run_id', 'session_id']) {
    if (req.query[field]) {
      if (!ID_RE.test(req.query[field])) {
        return { status: 400, code: 'VALIDATION_ERROR', error: `Invalid ${field}.` };
      }
      filters[field] = req.query[field];
    }
  }

  const windowRes = resolveTimeWindow(req.query);
  if (windowRes.error) {
    return { status: 400, code: 'VALIDATION_ERROR', error: windowRes.error };
  }
  if (windowRes.fromDate) filters.from_ts = windowRes.fromDate.toISOString();
  if (windowRes.toDate) filters.to_ts = windowRes.toDate.toISOString();

  filters.downsample = req.query.downsample !== 'false';
  filters.page = Math.max(1, parseInt(req.query.page, 10) || 1);
  filters.limit = Math.min(1000, Math.max(1, parseInt(req.query.limit, 10) || 200));
  filters.max_points = Math.min(500, Math.max(20, parseInt(req.query.max_points, 10) || 180));

  return { ok: true, filters };
};

const getHistoricalTelemetry = async (req, res) => {
  try {
    const parsed = parseScopeFilters(req);
    if (!parsed.ok) {
      return res.status(parsed.status).json({
        success: false,
        error: { code: parsed.code, message: parsed.error },
      });
    }
    const data = await queryHistoricalTelemetry(parsed.filters);
    return res.status(200).json({ success: true, data });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: err.message },
    });
  }
};

const getHardwareInventory = async (req, res) => {
  try {
    const isAdmin = req.user.role === ROLES.ADMIN;
    const isHospital = req.user.role === ROLES.HOSPITAL_OPERATOR;
    if (!isAdmin && !isHospital) {
      return res.status(403).json({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Not authorized to access hardware inventory.' },
      });
    }
    const reqHosp = req.query.hospital_id || req.query.hospital_identifier || null;
    if (isHospital) {
      if (reqHosp && reqHosp !== req.user.hospital_id) {
        return res.status(403).json({
          success: false,
          error: { code: 'FORBIDDEN', message: 'Hospitals may only view their own hardware inventory.' },
        });
      }
      const inventory = await queryHardwareInventory(req.user.hospital_id);
      return res.status(200).json({ success: true, data: { inventory } });
    }
    if (reqHosp && !ID_RE.test(reqHosp)) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid hospital_id.' } });
    }
    const inventory = await queryHardwareInventory(reqHosp);
    return res.status(200).json({ success: true, data: { inventory } });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: err.message },
    });
  }
};

const getTrainingSessions = async (req, res) => {
  try {
    const parsed = parseScopeFilters(req);
    if (!parsed.ok) {
      return res.status(parsed.status).json({
        success: false,
        error: { code: parsed.code, message: parsed.error },
      });
    }
    const data = await queryTrainingSessions(parsed.filters);
    return res.status(200).json({ success: true, data });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: err.message },
    });
  }
};

const getAggregatedTelemetryStats = async (req, res) => {
  try {
    const parsed = parseScopeFilters(req);
    if (!parsed.ok) {
      return res.status(parsed.status).json({
        success: false,
        error: { code: parsed.code, message: parsed.error },
      });
    }
    const stats = await queryAggregatedStats(parsed.filters);
    return res.status(200).json({ success: true, data: { stats } });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: err.message },
    });
  }
};

const getTelemetrySummaries = async (req, res) => {
  try {
    const parsed = parseScopeFilters(req);
    if (!parsed.ok) {
      return res.status(parsed.status).json({
        success: false,
        error: { code: parsed.code, message: parsed.error },
      });
    }
    const summaries = await queryResourceSummaries(parsed.filters);
    return res.status(200).json({ success: true, data: { summaries } });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: err.message },
    });
  }
};

const triggerHistoricalImport = async (req, res) => {
  try {
    if (req.user.role !== ROLES.ADMIN) {
      return res.status(403).json({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Only administrators can trigger historical telemetry import.' },
      });
    }
    const result = await importHistoricalTelemetry();
    await AuditService.logEvent({
      user_id: req.user.user_id,
      actor_role: req.user.role,
      action: 'TELEMETRY_HISTORY_IMPORTED',
      action_category: 'TELEMETRY',
      resource_type: 'TelemetryHistory',
      ip_address: req.ip,
      user_agent: req.get('User-Agent'),
      success: true,
      metadata: {
        files_scanned: result.files_scanned,
        imported_samples: result.imported_samples,
        imported_summaries: result.imported_summaries,
      },
    });
    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    await AuditService.logEvent({
      user_id: req.user?.user_id,
      actor_role: req.user?.role,
      action: 'TELEMETRY_HISTORY_IMPORTED',
      action_category: 'TELEMETRY',
      resource_type: 'TelemetryHistory',
      ip_address: req.ip,
      user_agent: req.get('User-Agent'),
      success: false,
      error_message: err.message,
    });
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: err.message },
    });
  }
};

module.exports = {
  postHardwareTelemetry,
  getLiveTelemetry,
  getHistoricalTelemetry,
  getHardwareInventory,
  getTrainingSessions,
  getAggregatedTelemetryStats,
  getTelemetrySummaries,
  triggerHistoricalImport,
};
