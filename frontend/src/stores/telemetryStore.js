import { create } from 'zustand';
import telemetryService from '../services/telemetryService';
import socketService from '../services/socketService';
import { emptyResource, loadResource } from './resource';

const recomputeConnectionState = (node, staleSeconds = 15, offlineSeconds = 60) => {
  if (!node || !node.last_telemetry_at) {
    return { ...node, connection_state: 'NOT_AVAILABLE', telemetry_state: 'NOT AVAILABLE', age_seconds: null };
  }
  const ageSeconds = Math.max(0, Math.round((Date.now() - new Date(node.last_telemetry_at).getTime()) / 1000));
  const status = node.training_status || 'IDLE';
  if (status === 'COMPLETED' || status === 'FAILED' || status === 'CANCELLED') {
    return { ...node, connection_state: status, telemetry_state: status, age_seconds: ageSeconds };
  }
  if (ageSeconds <= staleSeconds) {
    return { ...node, connection_state: 'LIVE', telemetry_state: 'LIVE', age_seconds: ageSeconds };
  }
  if (ageSeconds <= offlineSeconds) {
    return { ...node, connection_state: 'STALE', telemetry_state: 'STALE', age_seconds: ageSeconds };
  }
  return { ...node, connection_state: 'OFFLINE', telemetry_state: 'OFFLINE', age_seconds: ageSeconds };
};

const initial = {
  live: emptyResource({ nodes: [], stale_threshold_seconds: 15, offline_threshold_seconds: 60 }),
  history: emptyResource({
    samples: [],
    downsampled: false,
    total_count: 0,
    hardware_profiles: {},
    aggregated_stats: [],
    resource_summaries: [],
  }),
  sessions: emptyResource({
    sessions: [],
    total_count: 0,
  }),
  inventory: emptyResource({
    inventory: [],
  }),
  filters: {
    hospital_ids: [],
    federation_job_id: '',
    round_id: '',
    training_run_id: '',
    range: 'all',
    from: '',
    to: '',
  },
};

let attachedSocket = null;
let socketTelemetryHandler = null;
let socketReconnectHandler = null;
let staleTimer = null;

export const useTelemetryStore = create((set, get) => ({
  ...initial,
  session: 0,

  reset: () => {
    clearInterval(staleTimer);
    staleTimer = null;
    if (attachedSocket) {
      if (socketTelemetryHandler) attachedSocket.off('hardware_telemetry_update', socketTelemetryHandler);
      if (socketReconnectHandler) attachedSocket.off('connect', socketReconnectHandler);
    }
    attachedSocket = null;
    socketTelemetryHandler = null;
    socketReconnectHandler = null;
    set((s) => ({ ...initial, session: s.session + 1 }));
  },

  setFilters: (patch) => set((s) => ({ filters: { ...s.filters, ...patch } })),

  loadLive: (jobId = null) =>
    loadResource(set, get, 'live', () => telemetryService.getLiveTelemetry(jobId)),

  loadHistory: (overrideParams = null) => {
    const f = { ...get().filters, ...(overrideParams || {}) };
    const params = {
      federation_job_id: f.federation_job_id || undefined,
      round_id: f.round_id || undefined,
      training_run_id: f.training_run_id || undefined,
      max_points: 180,
    };
    if (f.hospital_ids && f.hospital_ids.length === 1) {
      params.hospital_id = f.hospital_ids[0];
    } else if (f.hospital_ids && f.hospital_ids.length > 1) {
      params.hospital_ids = f.hospital_ids.join(',');
    }
    if (f.range === 'custom') {
      if (f.from) params.from = new Date(f.from).toISOString();
      if (f.to) params.to = new Date(f.to).toISOString();
    } else if (f.range) {
      params.range = f.range;
    }
    return loadResource(set, get, 'history', () => telemetryService.getHistoricalTelemetry(params));
  },

  loadSessions: (overrideParams = null) => {
    const f = { ...get().filters, ...(overrideParams || {}) };
    const params = {
      federation_job_id: f.federation_job_id || undefined,
      round_id: f.round_id || undefined,
      training_run_id: f.training_run_id || undefined,
      hospital_id: f.hospital_ids?.length === 1 ? f.hospital_ids[0] : undefined,
      hospital_ids: f.hospital_ids?.length > 1 ? f.hospital_ids.join(',') : undefined,
      limit: 50,
    };
    return loadResource(set, get, 'sessions', () => telemetryService.getTrainingSessions(params));
  },

  loadInventory: (hospitalId = null) =>
    loadResource(set, get, 'inventory', () => telemetryService.getHardwareInventory(hospitalId)),

  startRealtime: () => {
    const sock = socketService.getSocket() || socketService.connect();
    if (sock && attachedSocket !== sock) {
      if (attachedSocket) {
        if (socketTelemetryHandler) attachedSocket.off('hardware_telemetry_update', socketTelemetryHandler);
        if (socketReconnectHandler) attachedSocket.off('connect', socketReconnectHandler);
      }
      attachedSocket = sock;
      socketTelemetryHandler = (updatedNode) => {
        if (!updatedNode || !updatedNode.hospital_id) return;
        set((s) => {
          const prev = s.live.data || { nodes: [], stale_threshold_seconds: 15, offline_threshold_seconds: 60 };
          const list = Array.isArray(prev.nodes) ? [...prev.nodes] : [];
          const idx = list.findIndex((n) => n.hospital_id === updatedNode.hospital_id);
          if (idx >= 0) list[idx] = updatedNode;
          else list.push(updatedNode);
          list.sort((a, b) => a.hospital_id.localeCompare(b.hospital_id));
          return {
            live: {
              ...s.live,
              status: 'ready',
              data: { ...prev, nodes: list },
            },
          };
        });
      };
      socketReconnectHandler = () => {
        get().loadLive();
      };
      sock.on('hardware_telemetry_update', socketTelemetryHandler);
      sock.on('connect', socketReconnectHandler);
    }

    if (!staleTimer) {
      staleTimer = setInterval(() => {
        set((s) => {
          const prev = s.live.data;
          if (!prev || !Array.isArray(prev.nodes) || prev.nodes.length === 0) return s;
          const staleS = prev.stale_threshold_seconds || 15;
          const offS = prev.offline_threshold_seconds || 60;
          const nextNodes = prev.nodes.map((n) => recomputeConnectionState(n, staleS, offS));
          return { live: { ...s.live, data: { ...prev, nodes: nextNodes } } };
        });
      }, 3000);
    }
  },
}));
