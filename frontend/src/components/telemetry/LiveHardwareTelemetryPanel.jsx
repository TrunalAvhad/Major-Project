import React from 'react';
import { Cpu, HardDrive, Activity, Radio, AlertTriangle, CheckCircle2, WifiOff, Clock, BarChart3 } from 'lucide-react';

const STATE_META = {
  LIVE: { label: 'LIVE', cls: 'badge-healthy', icon: Radio, color: '#10b981' },
  IDLE: { label: 'IDLE · LIVE', cls: 'badge-teal', icon: Radio, color: '#06b6d4' },
  STALE: { label: 'STALE', cls: 'badge-warning', icon: AlertTriangle, color: '#f59e0b' },
  OFFLINE: { label: 'OFFLINE', cls: 'badge-danger', icon: WifiOff, color: '#ef4444' },
  COMPLETED: { label: 'COMPLETED', cls: 'badge-cyan', icon: CheckCircle2, color: '#06b6d4' },
  FAILED: { label: 'FAILED', cls: 'badge-danger', icon: AlertTriangle, color: '#ef4444' },
  CANCELLED: { label: 'CANCELLED', cls: 'badge-neutral', icon: Clock, color: '#94a3b8' },
  NOT_AVAILABLE: { label: 'OFFLINE', cls: 'badge-neutral', icon: WifiOff, color: '#64748b' },
};

const fmtGb = (mb) => (mb == null ? 'N/A' : `${(mb / 1024).toFixed(2)} GB`);
const fmtPct = (v) => (v == null ? 'N/A' : `${Number(v).toFixed(1)}%`);

const fmtAge = (ageSec) => {
  if (ageSec == null) return 'Never';
  if (ageSec < 5) return 'Just now';
  if (ageSec < 60) return `${ageSec}s ago`;
  const mins = Math.floor(ageSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ago`;
};

const ProgressMeter = ({ value, color, unavailableText }) => {
  if (value == null) {
    return (
      <div style={{ fontSize: '11px', color: 'var(--text-muted)', fontStyle: 'italic' }}>
        {unavailableText || 'Unavailable'}
      </div>
    );
  }
  const pct = Math.max(0, Math.min(100, Number(value)));
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
      <div style={{ flex: 1, height: '6px', borderRadius: '3px', background: 'rgba(148,163,184,0.16)', overflow: 'hidden', minWidth: '54px' }}>
        <div style={{ height: '100%', width: `${pct}%`, background: pct > 90 ? '#ef4444' : color, transition: 'width 0.3s ease' }} />
      </div>
      <span className="font-mono" style={{ fontSize: '11px', fontWeight: 600, minWidth: '44px', textAlign: 'right' }}>
        {pct.toFixed(1)}%
      </span>
    </div>
  );
};

/**
 * Live per-hospital hardware telemetry view (Module 13).
 * Renders an arbitrary number of participating hospitals dynamically.
 * Never fabricates 0% for unavailable GPUs or stale nodes.
 */
export const LiveHardwareTelemetryPanel = ({
  nodes = [],
  staleThresholdSeconds = 15,
  onSelectHospitalHistory,
  compact = false,
  title = 'Live Per-Hospital Hardware Telemetry',
}) => {
  if (!nodes || nodes.length === 0) {
    return (
      <div className="card" style={{ padding: '14px' }}>
        <div className="card-header" style={{ marginBottom: '6px' }}>
          <span className="card-title"><Activity size={15} color="var(--accent-teal)" /> {title}</span>
        </div>
        <div style={{ fontSize: '12px', color: 'var(--text-muted)', padding: '12px 0' }}>
          No hospitals are registered or reporting telemetry for this scope yet.
        </div>
      </div>
    );
  }

  return (
    <div className="card" style={{ padding: compact ? '12px' : '14px 16px' }}>
      <div className="card-header" style={{ flexWrap: 'wrap', gap: '8px' }}>
        <div>
          <span className="card-title">
            <Activity size={15} color="var(--accent-teal)" /> {title}
          </span>
          <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '2px' }}>
            Real-time CPU, RAM, GPU &amp; VRAM utilization · Stale after {staleThresholdSeconds}s without heartbeat
          </div>
        </div>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', fontSize: '10px' }}>
          <span className="badge badge-healthy">{nodes.filter((n) => n.connection_state === 'LIVE' && n.training_status !== 'IDLE').length} Live Training</span>
          <span className="badge badge-teal">{nodes.filter((n) => n.connection_state === 'LIVE' && n.training_status === 'IDLE').length} Idle</span>
          <span className="badge badge-warning">{nodes.filter((n) => n.connection_state === 'STALE').length} Stale</span>
          <span className="badge badge-danger">{nodes.filter((n) => n.connection_state === 'OFFLINE' || n.connection_state === 'NOT_AVAILABLE').length} Offline</span>
        </div>
      </div>

      <div className="telemetry-cards-grid">
        {nodes.map((node) => {
          const stateKey = node.connection_state || 'NOT_AVAILABLE';
          const badgeKey = stateKey === 'LIVE' && node.training_status === 'IDLE' ? 'IDLE' : stateKey;
          const meta = STATE_META[badgeKey] || STATE_META.NOT_AVAILABLE;
          const StateIcon = meta.icon;
          const m = node.metrics || {};
          const hm = node.hardware_metadata || {};
          const isStale = stateKey === 'STALE' || stateKey === 'OFFLINE';
          const noTelemetry = stateKey === 'NOT_AVAILABLE' || !node.metrics;
          const gpuAvail = Boolean(hm.gpu_available ?? m.gpu_available);

          return (
            <div
              key={node.hospital_id}
              style={{
                background: 'var(--bg-nested)',
                border: `1px solid ${stateKey === 'LIVE' ? 'rgba(16,185,129,0.35)' : stateKey === 'STALE' ? 'rgba(245,158,11,0.4)' : 'var(--border-subtle)'}`,
                borderRadius: '8px',
                padding: '12px',
                opacity: isStale ? 0.78 : 1,
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
              }}
            >
              {/* Header */}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 700, fontSize: '13px', color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {node.hospital_name || node.hospital_id}
                  </div>
                  <div className="font-mono" style={{ fontSize: '10px', color: 'var(--text-muted)' }}>
                    {node.hospital_id}
                    {node.federation_job_id ? ` · ${node.federation_job_id}` : ''}
                    {node.round_id ? ` · ${node.round_id}` : ''}
                  </div>
                </div>
                <span className={`badge ${meta.cls}`} style={{ flexShrink: 0 }}>
                  <StateIcon size={10} /> {meta.label}
                </span>
              </div>

              {isStale && (
                <div style={{ fontSize: '10px', color: '#f59e0b', background: 'rgba(245,158,11,0.08)', padding: '4px 8px', borderRadius: '4px' }}>
                  Last reading is {fmtAge(node.age_seconds)} — telemetry stream paused or disconnected.
                </div>
              )}

              {noTelemetry ? (
                <div style={{ fontSize: '11px', color: 'var(--text-muted)', padding: '8px 0' }}>
                  No live telemetry received yet. Heartbeat starts automatically when this hospital&apos;s local ML service connects.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '7px' }}>
                  {/* CPU */}
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '10px', color: 'var(--text-secondary)', marginBottom: '2px' }}>
                      <span style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                        <Cpu size={11} color="#38bdf8" /> CPU
                        {hm.cpu_logical_cores ? ` (${hm.cpu_physical_cores || '?'}C/${hm.cpu_logical_cores}T)` : ''}
                      </span>
                      <span className="font-mono">{fmtPct(m.cpu_percent)}</span>
                    </div>
                    <ProgressMeter value={m.cpu_percent} color="#38bdf8" unavailableText="CPU metric unavailable" />
                  </div>

                  {/* RAM */}
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '10px', color: 'var(--text-secondary)', marginBottom: '2px' }}>
                      <span style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                        <HardDrive size={11} color="#818cf8" /> RAM
                      </span>
                      <span className="font-mono">
                        {m.ram_used_mb != null ? `${fmtGb(m.ram_used_mb)} / ${fmtGb(hm.ram_total_mb)}` : 'Unavailable'}
                      </span>
                    </div>
                    <ProgressMeter value={m.ram_percent} color="#818cf8" unavailableText="RAM metric unavailable" />
                  </div>

                  {/* GPU */}
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '10px', color: 'var(--text-secondary)', marginBottom: '2px' }}>
                      <span>GPU {gpuAvail && hm.gpu_name ? `(${hm.gpu_name.replace('NVIDIA GeForce ', '')})` : ''}</span>
                      <span className="font-mono">{gpuAvail ? fmtPct(m.gpu_percent) : 'Unavailable'}</span>
                    </div>
                    {gpuAvail ? (
                      <ProgressMeter
                        value={m.gpu_percent}
                        color="#10b981"
                        unavailableText="GPU compute probe (nvidia-smi) unavailable"
                      />
                    ) : (
                      <span className="badge badge-neutral" style={{ fontSize: '10px' }}>
                        Hardware unavailable (CPU-only node)
                      </span>
                    )}
                  </div>

                  {/* VRAM */}
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '10px', color: 'var(--text-secondary)', marginBottom: '2px' }}>
                      <span>VRAM</span>
                      <span className="font-mono">
                        {gpuAvail && m.vram_used_mb != null
                          ? `${fmtGb(m.vram_used_mb)} / ${fmtGb(hm.vram_total_mb)}`
                          : 'N/A'}
                      </span>
                    </div>
                    {gpuAvail ? (
                      <ProgressMeter value={m.vram_percent} color="#06b6d4" unavailableText="VRAM metric unavailable" />
                    ) : (
                      <div style={{ fontSize: '10px', color: 'var(--text-muted)' }}>VRAM: N/A (no CUDA device)</div>
                    )}
                  </div>

                  {/* Disk & Process Memory */}
                  {(m.disk_percent != null || m.process_memory_mb != null) && (
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '10px', color: 'var(--text-muted)', paddingTop: '4px', borderTop: '1px dashed rgba(148,163,184,0.15)' }}>
                      <span>
                        Disk:{' '}
                        <strong className="font-mono" style={{ color: 'var(--text-secondary)' }}>
                          {m.disk_percent != null ? `${Number(m.disk_percent).toFixed(1)}%` : 'N/A'}
                          {m.disk_used_gb != null && m.disk_total_gb != null ? ` (${Number(m.disk_used_gb).toFixed(0)}/${Number(m.disk_total_gb).toFixed(0)} GB)` : ''}
                        </strong>
                      </span>
                      <span>
                        Proc RAM:{' '}
                        <strong className="font-mono" style={{ color: 'var(--text-secondary)' }}>
                          {m.process_memory_mb != null ? `${Number(m.process_memory_mb).toFixed(0)} MB` : 'N/A'}
                        </strong>
                      </span>
                    </div>
                  )}
                </div>
              )}

              {/* Footer */}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: '6px', borderTop: '1px solid var(--border-subtle)', fontSize: '10px', color: 'var(--text-muted)' }}>
                <span>
                  Status: <strong style={{ color: 'var(--text-primary)' }}>{node.training_status || 'IDLE'}</strong>
                  {' · '}Updated {fmtAge(node.age_seconds)}
                </span>
                {onSelectHospitalHistory && (
                  <button
                    className="btn btn-ghost"
                    style={{ padding: '2px 6px', fontSize: '10px', color: 'var(--accent-teal)' }}
                    onClick={() => onSelectHospitalHistory(node.hospital_id)}
                  >
                    <BarChart3 size={11} /> History
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

export default LiveHardwareTelemetryPanel;
