const mongoose = require('mongoose');

const auditLogSchema = new mongoose.Schema({
  audit_id: {
    type: String,
    required: true,
    unique: true,
    index: true,
  },
  user_id: {
    type: String,
    index: true,
  },
  actor_role: {
    type: String,
    index: true,
  },
  action: {
    type: String,
    required: true,
    index: true,
  },
  action_category: {
    type: String,
    index: true,
  },
  resource_type: {
    type: String,
  },
  resource_id: {
    type: String,
  },
  federation_job_id: {
    type: String,
    index: true,
  },
  round_id: {
    type: String,
    index: true,
  },
  round_number: {
    type: Number,
  },
  hospital_id: {
    type: String,
    index: true,
  },
  ip_address: {
    type: String,
  },
  user_agent: {
    type: String,
  },
  timestamp: {
    type: Date,
    default: Date.now,
    index: true,
  },
  success: {
    type: Boolean,
    required: true,
  },
  error_message: {
    type: String,
  },
  metadata: {
    type: Object,
    default: {},
  }
}, {
  timestamps: false // Immutable, append-only
});

const AuditLog = mongoose.model('AuditLog', auditLogSchema);
module.exports = AuditLog;
