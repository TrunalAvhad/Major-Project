import React, { useEffect, useMemo, useState } from 'react';
import { Activity, Network, RefreshCw, Radio } from 'lucide-react';
import { useFederationStore, currentRound } from '../stores/federationStore';
import { useTelemetryStore } from '../stores/telemetryStore';
import { LiveHardwareTelemetryPanel } from '../components/telemetry/LiveHardwareTelemetryPanel';
import { TelemetryHistoryPanel } from '../components/charts/TelemetryCharts';
import { FederationRoundHistoryPanel } from '../components/federation/FederationRoundHistoryPanel';
import { statusBadge } from '../components/common/Notice';

/**
 * Admin: Live Per-Hospital Hardware Telemetry & Historical Monitoring (Module 13).
 * Responsive across desktop and mobile viewports.
 */
export const AdminMonitoringView = () => {
  const { jobs, loadJobs, hospitalNames, roundHistory, loadRoundHistory } = useFederationStore();
  const {
    live,
    history,
    sessions,
    inventory,
    filters,
    setFilters,
    loadLive,
    loadHistory,
    loadSessions,
    loadInventory,
    startRealtime,
  } = useTelemetryStore();

  const [selectedJobId, setSelectedJobId] = useState(filters.federation_job_id || '');

  useEffect(() => {
    loadJobs();
    loadLive(selectedJobId || null);
    loadHistory();
    loadSessions();
    loadInventory();
    loadRoundHistory({
      federation_job_id: filters.federation_job_id || undefined,
      hospital_id: filters.hospital_ids?.length === 1 ? filters.hospital_ids[0] : undefined,
    });
    startRealtime();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const jobList = jobs.data || [];
  const activeRound = currentRound(jobList);
  const liveData = live.data || {};
  const nodes = liveData.nodes || [];

  const filteredNodes = useMemo(() => {
    if (!selectedJobId) return nodes;
    const job = jobList.find((j) => j.federation_job_id === selectedJobId);
    const participantIds = new Set([
      ...(job?.participants || []).filter((p) => p.authorization_status === 'APPROVED').map((p) => p.hospital_identifier),
      ...(job?.expected_participants || []),
    ]);
    return nodes.filter((n) => n.federation_job_id === selectedJobId || participantIds.has(n.hospital_id));
  }, [nodes, selectedJobId, jobList]);

  const availableHospitals = useMemo(() => {
    const map = new Map();
    for (const n of nodes) {
      map.set(n.hospital_id, hospitalNames[n.hospital_id] || n.hospital_name || n.hospital_id);
    }
    for (const [hid, prof] of Object.entries(history.data?.hardware_profiles || {})) {
      if (!map.has(hid)) map.set(hid, hospitalNames[hid] || prof?.hospital_name || hid);
    }
    return Array.from(map.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([hospital_id, hospital_name]) => ({ hospital_id, hospital_name }));
  }, [nodes, hospitalNames, history.data]);

  const handleJobSelect = (jobId) => {
    setSelectedJobId(jobId);
    setFilters({ federation_job_id: jobId, round_id: '' });
    loadLive(null);
    loadHistory({ federation_job_id: jobId, round_id: '' });
    loadSessions({ federation_job_id: jobId, round_id: '' });
    loadRoundHistory({ federation_job_id: jobId || undefined, round_id: undefined });
  };

  const handleRefreshAll = () => {
    loadJobs();
    loadLive(null);
    loadHistory();
    loadSessions();
    loadInventory();
    loadRoundHistory({ federation_job_id: selectedJobId || undefined });
  };

  const liveCount = filteredNodes.filter((n) => n.connection_state === 'LIVE').length;
  const staleCount = filteredNodes.filter((n) => n.connection_state === 'STALE').length;

  return (
    <div style={{ padding: '16px 20px', height: '100%', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* Page Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '10px' }}>
        <div>
          <h1 style={{ fontSize: '18px', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <Activity size={18} color="var(--accent-teal)" /> Hardware &amp; Federation Monitoring
            {liveCount > 0 && (
              <span className="badge badge-healthy">
                <Radio size={10} /> {liveCount} Live
              </span>
            )}
          </h1>
          <p style={{ fontSize: '11px', color: 'var(--text-secondary)', marginTop: '4px' }}>
            Real-time per-hospital CPU, RAM, GPU and VRAM telemetry alongside persisted historical charts.
          </p>
        </div>

        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
          <select
            value={selectedJobId}
            onChange={(e) => handleJobSelect(e.target.value)}
            style={{
              padding: '6px 10px',
              background: 'var(--bg-card)',
              color: 'var(--text-primary)',
              border: '1px solid var(--border-subtle)',
              borderRadius: '6px',
              fontSize: '12px',
            }}
          >
            <option value="">All Federation Jobs</option>
            {jobList.map((j) => (
              <option key={j.federation_job_id} value={j.federation_job_id}>
                {j.federation_job_id} · {j.task}
              </option>
            ))}
          </select>
          <button
            className="btn btn-secondary"
            onClick={handleRefreshAll}
            disabled={live.status === 'loading' || history.status === 'loading'}
          >
            <RefreshCw size={13} className={live.status === 'loading' ? 'spin' : ''} /> Refresh
          </button>
        </div>
      </div>

      {/* KPI Summary Strip */}
      <div className="responsive-grid-4">
        <div className="card">
          <div style={{ fontSize: '11px', color: 'var(--text-secondary)', fontWeight: 600 }}>MONITORED HOSPITALS</div>
          <div className="font-mono" style={{ fontSize: '22px', fontWeight: 700 }}>{filteredNodes.length}</div>
          <div style={{ fontSize: '10px', color: 'var(--text-muted)' }}>Dynamic consortium fleet</div>
        </div>
        <div className="card">
          <div style={{ fontSize: '11px', color: 'var(--text-secondary)', fontWeight: 600 }}>LIVE STREAMING</div>
          <div className="font-mono" style={{ fontSize: '22px', fontWeight: 700, color: 'var(--status-healthy)' }}>{liveCount}</div>
          <div style={{ fontSize: '10px', color: 'var(--text-muted)' }}>{staleCount} stale</div>
        </div>
        <div className="card">
          <div style={{ fontSize: '11px', color: 'var(--text-secondary)', fontWeight: 600 }}>FEDERATION JOBS</div>
          <div className="font-mono" style={{ fontSize: '22px', fontWeight: 700 }}>{jobList.length}</div>
          <div style={{ fontSize: '10px', color: 'var(--text-muted)' }}>
            {activeRound ? `Round ${activeRound.round_number} (${activeRound.status})` : 'No active round'}
          </div>
        </div>
        <div className="card">
          <div style={{ fontSize: '11px', color: 'var(--text-secondary)', fontWeight: 600 }}>PERSISTED SAMPLES</div>
          <div className="font-mono" style={{ fontSize: '22px', fontWeight: 700, color: 'var(--accent-teal)' }}>
            {history.data?.total_count ?? 0}
          </div>
          <div style={{ fontSize: '10px', color: 'var(--text-muted)' }}>
            Retained indefinitely (no expiry)
          </div>
        </div>
      </div>

      {/* Active Federation Job Cards for Mobile/Quick Drilldown */}
      {jobList.length > 0 && (
        <div className="card" style={{ padding: '12px 14px' }}>
          <div className="card-header" style={{ marginBottom: '8px' }}>
            <span className="card-title"><Network size={14} color="var(--accent-teal)" /> Federation Jobs (Select to Filter)</span>
          </div>
          <div style={{ display: 'flex', gap: '8px', overflowX: 'auto', paddingBottom: '4px' }}>
            {jobList.map((job) => {
              const latestRound = [...(job.rounds || [])].sort((a, b) => b.round_number - a.round_number)[0];
              const isSelected = selectedJobId === job.federation_job_id;
              return (
                <button
                  key={job.federation_job_id}
                  onClick={() => handleJobSelect(isSelected ? '' : job.federation_job_id)}
                  style={{
                    minWidth: '210px',
                    textAlign: 'left',
                    padding: '8px 10px',
                    borderRadius: '6px',
                    border: `1px solid ${isSelected ? 'var(--accent-teal)' : 'var(--border-subtle)'}`,
                    background: isSelected ? 'rgba(6,182,212,0.1)' : 'var(--bg-nested)',
                    color: 'var(--text-primary)',
                    cursor: 'pointer',
                    flexShrink: 0,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
                    <span className="font-mono" style={{ fontSize: '11px', fontWeight: 700 }}>{job.federation_job_id}</span>
                    <span className={statusBadge(job.status)} style={{ fontSize: '9px' }}>{job.status}</span>
                  </div>
                  <div style={{ fontSize: '11px', color: 'var(--text-secondary)', marginTop: '3px' }}>
                    {job.task} · {job.architecture}
                  </div>
                  <div style={{ fontSize: '10px', color: 'var(--text-muted)', marginTop: '2px' }}>
                    {latestRound ? `Round ${latestRound.round_number} · ${latestRound.status}` : 'No rounds yet'}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {live.error && (
        <div style={{ padding: '10px 12px', borderRadius: '6px', background: 'var(--status-danger-bg)', color: 'var(--status-danger)', fontSize: '12px' }}>
          {live.error}
        </div>
      )}

      {/* Live Per-Hospital Hardware Telemetry */}
      <LiveHardwareTelemetryPanel
        nodes={filteredNodes}
        staleThresholdSeconds={liveData.stale_threshold_seconds || 15}
        onSelectHospitalHistory={(hid) => {
          setFilters({ hospital_ids: [hid] });
          loadHistory({ hospital_ids: [hid] });
        }}
      />

      {/* Historical Monitoring Charts */}
      <TelemetryHistoryPanel
        historyResource={history}
        sessionsResource={sessions}
        filters={filters}
        onChangeFilters={setFilters}
        onRefresh={(patch) => {
          loadHistory(patch);
          loadSessions(patch);
          const merged = { ...filters, ...(patch || {}) };
          loadRoundHistory({
            federation_job_id: merged.federation_job_id || undefined,
            round_id: merged.round_id || undefined,
            hospital_id: merged.hospital_ids?.length === 1 ? merged.hospital_ids[0] : undefined,
          });
        }}
        availableHospitals={availableHospitals}
        availableJobs={jobList}
      />

      {/* Historical Federation Round & Resource Metrics (Module 14) */}
      <FederationRoundHistoryPanel
        historyResource={roundHistory}
        filters={filters}
        onRefresh={() =>
          loadRoundHistory({
            federation_job_id: filters.federation_job_id || undefined,
            round_id: filters.round_id || undefined,
            hospital_id: filters.hospital_ids?.length === 1 ? filters.hospital_ids[0] : undefined,
          })
        }
      />

      {/* Hardware Inventory */}
      {(inventory.data?.inventory || []).length > 0 && (
        <div className="card">
          <div className="card-header">
            <span className="card-title">Hospital Hardware Inventory (SQLite)</span>
          </div>
          <div className="table-container">
            <table className="fl-table">
              <thead>
                <tr>
                  <th>Hospital</th>
                  <th>CPU Model / Cores</th>
                  <th>RAM</th>
                  <th>GPU / VRAM</th>
                  <th>OS / Runtime</th>
                  <th>Last Detected</th>
                </tr>
              </thead>
              <tbody>
                {inventory.data.inventory.map((inv) => (
                  <tr key={inv.hospital_identifier}>
                    <td>{inv.hospital_name || inv.hospital_identifier}<div className="font-mono" style={{ fontSize: '10px', color: 'var(--text-muted)' }}>{inv.hospital_identifier}</div></td>
                    <td>{inv.cpu_model || '-'} <span className="font-mono" style={{ fontSize: '10px', color: 'var(--text-muted)' }}>({inv.cpu_physical_cores || '?'}C/{inv.cpu_logical_cores || '?'}T)</span></td>
                    <td className="font-mono">{inv.ram_total_mb != null ? `${(inv.ram_total_mb / 1024).toFixed(1)} GB` : '-'}</td>
                    <td>{inv.gpu_available ? `${inv.gpu_model || 'CUDA'} (${inv.gpu_memory_total_mb != null ? `${(inv.gpu_memory_total_mb / 1024).toFixed(1)} GB` : '-'})` : 'CPU only'}</td>
                    <td style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                      {inv.os_info || '-'} · Py {inv.python_version || '-'} · Torch {inv.pytorch_version || '-'}
                    </td>
                    <td style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                      {inv.last_detected_at ? new Date(inv.last_detected_at).toLocaleString() : '-'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};

export default AdminMonitoringView;
