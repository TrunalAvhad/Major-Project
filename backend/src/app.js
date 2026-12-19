const express = require('express');
const cors = require('cors');
require('dotenv').config();
const connectDB = require('./database/connection/db');

const authRoutes = require('./authentication/routes/authRoutes');
const adminRoutes = require('./authentication/routes/adminRoutes');
const trainingRequestRoutes = require('./routes/trainingRequestRoutes');
const federationRoutes = require('./routes/federationRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const telemetryRoutes = require('./routes/telemetryRoutes');

const app = express();

// Middleware
app.use(express.json());
app.use(cors());

// Routes
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/admin', adminRoutes);
app.use('/api/v1/training-requests', trainingRequestRoutes);
app.use('/api/v1/federation', federationRoutes);
app.use('/api/v1/notifications', notificationRoutes);
app.use('/api/v1/telemetry', telemetryRoutes);

// Error Handling Middleware (catch all)
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({
    success: false,
    error: {
      code: 'SERVER_ERROR',
      message: 'An unexpected error occurred'
    }
  });
});

module.exports = app;
