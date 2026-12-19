import authService from './authService';
import ml from './mlClient';

const API_BASE_URL = (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_API_URL)
  ? import.meta.env.VITE_API_URL
  : 'http://localhost:5000/api/v1';

const getHeaders = () => {
  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
  };
  const token = authService.getToken();
  if (token) headers['Authorization'] = `Bearer ${token}`;
  return headers;
};

export const telemetryService = {
  async getLiveTelemetry(jobId = null) {
    const qs = jobId ? `?job_id=${encodeURIComponent(jobId)}` : '';
    const res = await fetch(`${API_BASE_URL}/telemetry/live${qs}`, { headers: getHeaders() });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data?.error?.message || 'Failed to fetch live hardware telemetry');
    }
    const payload = data.data && typeof data.data === 'object' ? data.data : {};
    return {
      stale_threshold_seconds: payload.stale_threshold_seconds ?? 15,
      offline_threshold_seconds: payload.offline_threshold_seconds ?? 60,
      nodes: Array.isArray(payload.nodes) ? payload.nodes : [],
    };
  },

  async getHistoricalTelemetry(params = {}) {
    const sp = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') {
        sp.set(k, Array.isArray(v) ? v.join(',') : String(v));
      }
    });
    const qs = sp.toString();
    const res = await fetch(`${API_BASE_URL}/telemetry/history${qs ? `?${qs}` : ''}`, { headers: getHeaders() });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data?.error?.message || 'Failed to fetch historical telemetry');
    }
    const payload = data.data && typeof data.data === 'object' ? data.data : {};
    return {
      ...payload,
      samples: Array.isArray(payload.samples) ? payload.samples : [],
      aggregated_stats: Array.isArray(payload.aggregated_stats) ? payload.aggregated_stats : [],
      resource_summaries: Array.isArray(payload.resource_summaries) ? payload.resource_summaries : [],
      hardware_profiles: payload.hardware_profiles && typeof payload.hardware_profiles === 'object' ? payload.hardware_profiles : {},
      total_count: typeof payload.total_count === 'number' ? payload.total_count : 0,
      downsampled: Boolean(payload.downsampled),
    };
  },

  async getHardwareInventory(hospitalId = null) {
    const qs = hospitalId ? `?hospital_id=${encodeURIComponent(hospitalId)}` : '';
    const res = await fetch(`${API_BASE_URL}/telemetry/inventory${qs}`, { headers: getHeaders() });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data?.error?.message || 'Failed to fetch hardware inventory');
    }
    const payload = data.data && typeof data.data === 'object' ? data.data : {};
    return { inventory: Array.isArray(payload.inventory) ? payload.inventory : [] };
  },

  async getTrainingSessions(params = {}) {
    const sp = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') {
        sp.set(k, Array.isArray(v) ? v.join(',') : String(v));
      }
    });
    const qs = sp.toString();
    const res = await fetch(`${API_BASE_URL}/telemetry/sessions${qs ? `?${qs}` : ''}`, { headers: getHeaders() });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data?.error?.message || 'Failed to fetch training session history');
    }
    const payload = data.data && typeof data.data === 'object' ? data.data : {};
    return {
      ...payload,
      sessions: Array.isArray(payload.sessions) ? payload.sessions : [],
      total_count: typeof payload.total_count === 'number' ? payload.total_count : 0,
    };
  },

  async getAggregatedStats(params = {}) {
    const sp = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') {
        sp.set(k, Array.isArray(v) ? v.join(',') : String(v));
      }
    });
    const qs = sp.toString();
    const res = await fetch(`${API_BASE_URL}/telemetry/stats${qs ? `?${qs}` : ''}`, { headers: getHeaders() });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data?.error?.message || 'Failed to fetch aggregated stats');
    }
    const payload = data.data && typeof data.data === 'object' ? data.data : {};
    return { stats: Array.isArray(payload.stats) ? payload.stats : [] };
  },

  async getResourceSummaries(params = {}) {
    const sp = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') {
        sp.set(k, Array.isArray(v) ? v.join(',') : String(v));
      }
    });
    const qs = sp.toString();
    const res = await fetch(`${API_BASE_URL}/telemetry/summaries${qs ? `?${qs}` : ''}`, { headers: getHeaders() });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data?.error?.message || 'Failed to fetch resource summaries');
    }
    const payload = data.data && typeof data.data === 'object' ? data.data : {};
    return { summaries: Array.isArray(payload.summaries) ? payload.summaries : [] };
  },

  async importHistoricalTelemetry() {
    const res = await fetch(`${API_BASE_URL}/telemetry/import-history`, {
      method: 'POST',
      headers: getHeaders(),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data?.error?.message || 'Failed to import historical telemetry');
    }
    return data.data;
  },

  async getLocalTelemetryStatus() {
    const user = authService.getCurrentUser();
    if (!user || user.role !== 'hospital_operator' || !user.hospital_id) {
      return { active: false, publishers: [], heartbeat: null };
    }
    return ml.get('/telemetry/status').catch(() => ({ active: false, publishers: [], heartbeat: null }));
  },
};

export default telemetryService;
