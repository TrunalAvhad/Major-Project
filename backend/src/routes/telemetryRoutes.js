const express = require('express');
const {
  postHardwareTelemetry,
  getLiveTelemetry,
  getHistoricalTelemetry,
  getHardwareInventory,
  getTrainingSessions,
  getAggregatedTelemetryStats,
  getTelemetrySummaries,
  triggerHistoricalImport,
} = require('../controllers/telemetryController');
const { requireAuth } = require('../authentication/middleware/authMiddleware');
const { requireRole } = require('../authentication/middleware/roleMiddleware');
const { ROLES } = require('../authentication/permissions/roles');

const router = express.Router();

router.use(requireAuth);

// Strict request-size limit (16 KB) on telemetry ingestion
router.post(
  '/hardware',
  express.json({ limit: '16kb' }),
  requireRole(ROLES.HOSPITAL_OPERATOR),
  postHardwareTelemetry
);

// Live fleet (Admin) or own-hospital (Hospital Operator) telemetry
router.get(
  '/live',
  requireRole(ROLES.ADMIN, ROLES.HOSPITAL_OPERATOR),
  getLiveTelemetry
);

// Historical telemetry with filters, pagination, and peak-preserving downsampling
router.get(
  '/history',
  requireRole(ROLES.ADMIN, ROLES.HOSPITAL_OPERATOR),
  getHistoricalTelemetry
);

// Hardware inventory per hospital
router.get(
  '/inventory',
  requireRole(ROLES.ADMIN, ROLES.HOSPITAL_OPERATOR),
  getHardwareInventory
);

// Training session telemetry history
router.get(
  '/sessions',
  requireRole(ROLES.ADMIN, ROLES.HOSPITAL_OPERATOR),
  getTrainingSessions
);

// Aggregated CPU/RAM/GPU/VRAM statistics
router.get(
  '/stats',
  requireRole(ROLES.ADMIN, ROLES.HOSPITAL_OPERATOR),
  getAggregatedTelemetryStats
);

// Historical summary-only training resource statistics
router.get(
  '/summaries',
  requireRole(ROLES.ADMIN, ROLES.HOSPITAL_OPERATOR),
  getTelemetrySummaries
);

// Idempotent import of local *_resource_statistics.json into SQLite
router.post(
  '/import-history',
  requireRole(ROLES.ADMIN),
  triggerHistoricalImport
);

module.exports = router;
