const User = require('../models/User');
const TrainingRequest = require('../../models/TrainingRequest');
const StoredModel = require('../../models/StoredModel');
const Hospital = require('../models/Hospital');
const { getLiveTelemetryNodes } = require('../../services/telemetryService');
const AuditLog = require('../models/AuditLog');
const AuditService = require('../services/auditService');
const { ROLES } = require('../permissions/roles');

const updateUserStatus = async (req, res, targetStatus) => {
  const { user_id } = req.params;

  try {
    const user = await User.findOne({ user_id });

    if (!user) {
      return res.status(404).json({
        success: false,
        error: { code: 'USER_NOT_FOUND', message: 'User not found' }
      });
    }

    user.status = targetStatus;
    await user.save();

    let actionName = 'USER_APPROVED';
    if (targetStatus === 'rejected') actionName = 'USER_REJECTED';
    if (targetStatus === 'suspended') actionName = 'USER_SUSPENDED';

    await AuditService.logEvent({
      user_id: req.user.user_id,
      action: actionName,
      resource_type: 'User',
      resource_id: user.user_id,
      ip_address: req.ip,
      user_agent: req.get('User-Agent'),
      success: true,
      metadata: { target_status: targetStatus }
    });

    res.status(200).json({
      success: true,
      data: {
        message: `User status updated to ${targetStatus}`,
        user: {
          user_id: user.user_id,
          account_id: user.account_id || null,
          name: user.name,
          email: user.email,
          role: user.role,
          status: user.status
        }
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: error.message }
    });
  }
};

const approveUser = (req, res) => updateUserStatus(req, res, 'active');
const rejectUser = (req, res) => updateUserStatus(req, res, 'rejected');
const suspendUser = (req, res) => updateUserStatus(req, res, 'suspended');

/**
 * Returns list of researchers with status === 'pending'
 */
const getPendingResearchers = async (req, res) => {
  try {
    const pendingResearchers = await User.find({
      role: ROLES.RESEARCHER,
      status: 'pending'
    }).select('user_id account_id name email status created_at');

    res.status(200).json({
      success: true,
      data: {
        researchers: pendingResearchers
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: error.message }
    });
  }
};

/**
 * Returns all registered researchers
 */
const getAllResearchers = async (req, res) => {
  try {
    const researchers = await User.find({
      role: ROLES.RESEARCHER
    }).select('user_id account_id name email status created_at last_login_at');

    res.status(200).json({
      success: true,
      data: {
        researchers
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: error.message }
    });
  }
};

/**
 * Returns every account (no password data), optionally filtered by ?role= and ?status=,
 * with the hospital name for hospital operators.
 */
const getAllUsers = async (req, res) => {
  try {
    const filter = {};
    if (Object.values(ROLES).includes(req.query.role)) filter.role = req.query.role;
    if (typeof req.query.status === 'string' && req.query.status) filter.status = req.query.status;

    const users = await User.find(filter)
      .select('user_id account_id name email role hospital_id status created_at last_login_at')
      .sort({ created_at: -1 })
      .lean();
    const hospitals = await Hospital.find({ hospital_id: { $in: users.map((u) => u.hospital_id).filter(Boolean) } })
      .select('hospital_id name').lean();
    const names = new Map(hospitals.map((h) => [h.hospital_id, h.name]));

    res.status(200).json({
      success: true,
      data: {
        users: users.map(({ _id, ...u }) => ({ ...u, hospital_name: names.get(u.hospital_id) || null }))
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: error.message }
    });
  }
};

/**
 * Audit trail, newest first.
 * Filters: ?action=, ?action_category=, ?user_id=, ?hospital_id=, ?federation_job_id=, ?success=true|false, ?from=, ?to=, ?page=, ?limit=
 * Entries are written by AuditService, which strips passwords/tokens from metadata.
 */
const getAuditLogs = async (req, res) => {
  try {
    const filter = {};
    for (const key of ['action', 'action_category', 'user_id', 'hospital_id', 'federation_job_id']) {
      if (typeof req.query[key] === 'string' && req.query[key].trim()) {
        filter[key] = req.query[key].trim();
      }
    }
    if (typeof req.query.success === 'string') {
      if (req.query.success === 'true') filter.success = true;
      else if (req.query.success === 'false') filter.success = false;
    }
    if (typeof req.query.from === 'string' || typeof req.query.to === 'string') {
      const tsFilter = {};
      if (typeof req.query.from === 'string' && req.query.from) {
        const dFrom = new Date(req.query.from);
        if (Number.isNaN(dFrom.getTime())) {
          return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid `from` date.' } });
        }
        tsFilter.$gte = dFrom;
      }
      if (typeof req.query.to === 'string' && req.query.to) {
        const dTo = new Date(req.query.to);
        if (Number.isNaN(dTo.getTime())) {
          return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid `to` date.' } });
        }
        tsFilter.$lte = dTo;
      }
      if (Object.keys(tsFilter).length > 0) filter.timestamp = tsFilter;
    }

    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 1000);
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const skip = (page - 1) * limit;

    const [logs, total_count] = await Promise.all([
      AuditLog.find(filter)
        .select('-_id -__v')
        .sort({ timestamp: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      AuditLog.countDocuments(filter),
    ]);

    res.status(200).json({ success: true, data: { logs, total_count, page, limit } });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: error.message }
    });
  }
};

/**
 * Returns distinct diseases from stored requests and models
 * Dynamic list so any disease added appears automatically
 */
const getDiseases = async (req, res) => {
  try {
    const requestDiseases = await TrainingRequest.distinct('disease');
    const modelDiseases = await StoredModel.distinct('disease');
    const combined = Array.from(new Set([...requestDiseases, ...modelDiseases])).filter(Boolean);

    res.status(200).json({
      success: true,
      data: {
        diseases: combined
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: error.message }
    });
  }
};

/**
 * Model report filtered by disease or request_id
 * Respects Cardinal Rule: Do not invent data. If no data exists, output "Not available"
 */
const getModelReport = async (req, res) => {
  const { disease } = req.query;

  try {
    const query = {};
    if (disease) {
      query.disease = new RegExp(`^${disease}$`, 'i');
    }

    const requests = await TrainingRequest.find(query).sort({ created_at: -1 });
    const storedModels = await StoredModel.find(query).sort({ created_at: -1 });

    const reports = requests.map(reqDoc => {
      return {
        request_id: reqDoc.request_id,
        disease: reqDoc.disease,
        task: reqDoc.task,
        status: reqDoc.status,
        model_architecture: reqDoc.model_architecture,
        model_version: reqDoc.model_version || 'v1',
        researcher: {
          id: reqDoc.researcher_id,
          name: reqDoc.researcher_name
        },
        participating_hospitals: reqDoc.participating_hospitals.map(h => ({
          hospital_id: h.hospital_id,
          hospital_name: h.hospital_name || h.hospital_id,
          status: h.status,
          joined_at: h.joined_at,
          withdrawn_at: h.withdrawn_at,
          withdrawal_reason: h.withdrawal_reason,
          training_metrics: h.training_metrics && h.training_metrics.loss !== null
            ? h.training_metrics
            : {
                current_epoch: 'Not available',
                total_epochs: 'Not available',
                loss: 'Not available',
                accuracy: 'Not available',
                status: h.status === 'WITHDRAWN' ? 'Stopped' : 'No training data available'
              }
        })),
        training_session: {
          session_id: `SES_${reqDoc.request_id.slice(-6)}`,
          status: reqDoc.status,
          created_at: reqDoc.created_at,
          resource_usage: 'Not available (waiting for runtime telemetry)'
        },
        global_model_status: reqDoc.status === 'COMPLETED' ? 'Aggregated & Certified' : 'Not available'
      };
    });

    res.status(200).json({
      success: true,
      data: {
        disease: disease || 'All Diseases',
        reports,
        stored_models: storedModels
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: error.message }
    });
  }
};

/**
 * Returns stored models with explicit versions (v1, v2, v3)
 */
const getStoredModels = async (req, res) => {
  const { disease } = req.query;

  try {
    const filter = {};
    if (disease) {
      filter.disease = new RegExp(`^${disease}$`, 'i');
    }

    const models = await StoredModel.find(filter).sort({ created_at: -1 });

    res.status(200).json({
      success: true,
      data: {
        models
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: error.message }
    });
  }
};

/**
 * Telemetry endpoint: Real-time and near-real-time training node status
 * Distinguishes LIVE, STALE, COMPLETED, FAILED, NOT AVAILABLE
 */
const getTelemetry = async (req, res) => {
  try {
    const activeRequests = await TrainingRequest.find({
      status: { $in: ['OPEN', 'ACTIVE'] }
    });

    const liveNodes = await getLiveTelemetryNodes({ isAdmin: true });

    const nodesTelemetry = liveNodes.map((live) => {
      if (!live.last_telemetry_at) {
        return {
          hospital_id: live.hospital_id,
          hospital_name: live.hospital_name,
          telemetry_state: 'NOT AVAILABLE',
          current_epoch: null,
          total_epochs: null,
          loss: null,
          accuracy: null,
          gpu_status: 'Not connected',
          vram_usage: 'Not available',
          cpu_usage: 'Not available',
          ram_usage: 'Not available',
          last_heartbeat: null,
        };
      }
      const m = live.metrics || {};
      const hm = live.hardware_metadata || {};
      return {
        hospital_id: live.hospital_id,
        hospital_name: live.hospital_name,
        telemetry_state: live.telemetry_state,
        training_status: live.training_status,
        federation_job_id: live.federation_job_id,
        round_id: live.round_id,
        training_run_id: live.training_run_id,
        current_epoch: live.training_epoch ?? null,
        total_epochs: null,
        loss: null,
        accuracy: null,
        gpu_status: hm.gpu_available ? (hm.gpu_name || 'CUDA GPU') : 'Unavailable (CPU only)',
        vram_usage: hm.gpu_available && m.vram_used_mb != null
          ? `${(m.vram_used_mb / 1024).toFixed(2)} GB`
          : 'Not available',
        cpu_usage: m.cpu_percent != null ? `${m.cpu_percent}%` : 'Not available',
        ram_usage: m.ram_percent != null ? `${m.ram_percent}%` : 'Not available',
        metrics: live.metrics,
        hardware_metadata: live.hardware_metadata,
        last_heartbeat: live.last_telemetry_at,
      };
    });

    const hasLive = nodesTelemetry.some((n) => n.telemetry_state === 'LIVE');

    res.status(200).json({
      success: true,
      data: {
        status: hasLive || activeRequests.length > 0 ? 'ACTIVE_MONITORING' : 'IDLE',
        active_requests_count: activeRequests.length,
        hospital_nodes: nodesTelemetry,
        message: hasLive
          ? 'Receiving live hardware telemetry from hospital nodes'
          : 'Waiting for training telemetry from connected hospital nodes'
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: error.message }
    });
  }
};

module.exports = {
  approveUser,
  rejectUser,
  suspendUser,
  getPendingResearchers,
  getAllResearchers,
  getAllUsers,
  getAuditLogs,
  getDiseases,
  getModelReport,
  getStoredModels,
  getTelemetry
};
