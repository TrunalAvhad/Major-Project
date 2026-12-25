const crypto = require('crypto');
const AuditLog = require('../models/AuditLog');

const SENSITIVE_KEYS = new Set([
  'password',
  'password_hash',
  'token',
  'access_token',
  'refresh_token',
  'jwt',
  'secret',
  'private_key',
  'tls_cert',
  'tls_key',
  'certificate',
  'authorization',
  'raw_images',
  'model_weights',
]);

const sanitizeMetadata = (input, depth = 0) => {
  if (!input || typeof input !== 'object' || depth > 4) return {};
  if (Array.isArray(input)) {
    return input.slice(0, 50).map((item) => (typeof item === 'object' && item !== null ? sanitizeMetadata(item, depth + 1) : item));
  }
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (SENSITIVE_KEYS.has(String(k).toLowerCase())) continue;
    if (v && typeof v === 'object') {
      out[k] = sanitizeMetadata(v, depth + 1);
    } else if (typeof v === 'string') {
      out[k] = v.replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]').slice(0, 1000);
    } else {
      out[k] = v;
    }
  }
  return out;
};

const inferCategory = (action = '') => {
  const a = String(action).toUpperCase();
  if (a.startsWith('FEDERATION_')) return 'FEDERATION';
  if (a.startsWith('TELEMETRY_')) return 'TELEMETRY';
  if (a.startsWith('TRAINING_REQUEST') || a.startsWith('HOSPITAL_PARTICIPATION') || a.startsWith('HOSPITAL_WITHDREW') || a.startsWith('HOSPITAL_PROGRESS')) {
    return 'TRAINING_REQUEST';
  }
  if (a.startsWith('USER_')) return 'USER_MANAGEMENT';
  if (a.includes('LOGIN') || a.includes('LOGOUT') || a.includes('REGISTER') || a.includes('PASSWORD')) {
    return 'AUTH';
  }
  return 'SYSTEM';
};

class AuditService {
  /**
   * Logs an audit event ensuring it is append-only.
   * Strips sensitive credentials/tokens/PHI keys and returns explicit status.
   */
  static async logEvent(params) {
    try {
      const cleanMetadata = sanitizeMetadata(params.metadata || {});
      const cleanError = params.error_message
        ? String(params.error_message).replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]').slice(0, 500)
        : undefined;

      const auditLog = new AuditLog({
        audit_id: `AUD_${crypto.randomBytes(12).toString('hex')}`,
        user_id: params.user_id,
        actor_role: params.actor_role,
        action: params.action,
        action_category: params.action_category || inferCategory(params.action),
        resource_type: params.resource_type,
        resource_id: params.resource_id,
        federation_job_id: params.federation_job_id,
        round_id: params.round_id,
        round_number: params.round_number,
        hospital_id: params.hospital_id,
        ip_address: params.ip_address,
        user_agent: params.user_agent,
        success: Boolean(params.success),
        error_message: cleanError,
        metadata: cleanMetadata,
      });

      await auditLog.save();
      return { logged: true, audit_id: auditLog.audit_id };
    } catch (error) {
      console.error('Audit Log Error:', error);
      return { logged: false, error: error.message };
    }
  }
}

module.exports = AuditService;
