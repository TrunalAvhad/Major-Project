import React, { useMemo, useState } from 'react';
import { RefreshCw, BarChart3, Filter, Clock } from 'lucide-react';

const SERIES_COLORS = ['#38bdf8', '#10b981', '#f59e0b', '#a855f7', '#ef4444', '#06b6d4', '#ec4899'];

const fmtTime = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
};

/**
 * Splits a sorted array of points into continuous segments whenever values are null
 * or when there is a large gap (> 4x median step and > 30s) so missing data appears as
 * visible gaps rather than fabricated zeros or misleading straight lines.
 */
const buildSegments = (pts, getValue, xScale, yScale) => {
  const validTimes = pts.map((p) => new Date(p.timestamp).getTime());
  const diffs = [];
  for (let i = 1; i < validTimes.length; i++) {
    const d = validTimes[i] - validTimes[i - 1];
    if (d > 0) diffs.push(d);
  }
  diffs.sort((a, b) => a - b);
  const medianStep = diffs.length ? diffs[Math.floor(diffs.length / 2)] : 5000;
  const gapThreshold = Math.max(30000, medianStep * 5);

  const segments = [];
  let current = [];
  let prevTime = null;

  for (const p of pts) {
    const val = getValue(p);
    const t = new Date(p.timestamp).getTime();
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
      prevTime = null;
      continue;
    }
    if (prevTime !== null && t - prevTime > gapThreshold) {
      if (current.length > 0) segments.push(current);
      current = [];
    }
    current.push({ x: xScale(t), y: yScale(val), raw: p, val, t });
    prevTime = t;
  }
  if (current.length > 0) segments.push(current);
  return segments;
};

/**
 * Pure SVG time-series chart supporting multiple series, missing-value gaps, and hover tooltips.
 */
export const TelemetryTimeSeriesChart = ({
  title,
  subtitle,
  series, // [{ id, label, color, points: [...], getValue: (pt) => number|null }]
  unit = '%',
  yMaxFixed = null,
  height = 175,
  emptyText = 'No measured samples in the selected time range.',
}) => {
  const [hoverInfo, setHoverInfo] = useState(null);
  const width = 560;
  const pad = { l: 44, r: 14, t: 12, b: 26 };

  const allPoints = useMemo(() => {
    const out = [];
    for (const s of series) {
      for (const p of s.points || []) {
        const val = s.getValue(p);
        if (typeof val === 'number' && Number.isFinite(val)) {
          out.push({ t: new Date(p.timestamp).getTime(), val });
        }
      }
    }
    return out;
  }, [series]);

  if (allPoints.length === 0) {
    return (
      <div className="card" style={{ padding: '12px 14px' }}>
        <div style={{ fontWeight: 600, fontSize: '12px', marginBottom: '2px' }}>{title}</div>
        {subtitle && <div style={{ fontSize: '10px', color: 'var(--text-muted)', marginBottom: '8px' }}>{subtitle}</div>}
        <div style={{ fontSize: '11px', color: 'var(--text-muted)', padding: '26px 12px', textAlign: 'center', background: 'var(--bg-nested)', borderRadius: '6px' }}>
          {emptyText}
        </div>
      </div>
    );
  }

  const minT = Math.min(...allPoints.map((p) => p.t));
  const maxT = Math.max(...allPoints.map((p) => p.t));
  const tSpan = Math.max(1000, maxT - minT);
  const rawMaxY = Math.max(...allPoints.map((p) => p.val), 0.01);
  const topY = yMaxFixed != null ? yMaxFixed : rawMaxY * 1.15;

  const xScale = (t) => pad.l + ((t - minT) / tSpan) * (width - pad.l - pad.r);
  const yScale = (v) => pad.t + (1 - Math.min(topY, Math.max(0, v)) / topY) * (height - pad.t - pad.b);

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * topY);
  const xTicks = [0, 0.33, 0.66, 1].map((f) => minT + f * tSpan);

  return (
    <div className="card" style={{ padding: '12px 14px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px', marginBottom: '6px' }}>
        <div>
          <div style={{ fontWeight: 600, fontSize: '12px', color: 'var(--text-primary)' }}>{title}</div>
          {subtitle && <div style={{ fontSize: '10px', color: 'var(--text-muted)' }}>{subtitle}</div>}
        </div>
        {hoverInfo && (
          <div className="font-mono" style={{ fontSize: '10px', color: 'var(--accent-teal)', textAlign: 'right' }}>
            {hoverInfo.label}: {hoverInfo.val.toFixed(2)}{unit} · {fmtTime(hoverInfo.timestamp)}
          </div>
        )}
      </div>

      <svg viewBox={`0 0 ${width} ${height}`} style={{ width: '100%', height: 'auto', minHeight: `${height}px`, display: 'block' }}>
        {yTicks.map((tick) => (
          <g key={tick}>
            <line x1={pad.l} x2={width - pad.r} y1={yScale(tick)} y2={yScale(tick)} stroke="rgba(255,255,255,0.06)" />
            <text x={pad.l - 6} y={yScale(tick) + 3} textAnchor="end" fontSize="9" fill="#64748b">
              {unit === '%' ? `${tick.toFixed(0)}%` : tick.toFixed(1)}
            </text>
          </g>
        ))}

        {xTicks.map((t, idx) => (
          <text key={idx} x={xScale(t)} y={height - 6} textAnchor="middle" fontSize="9" fill="#64748b">
            {fmtTime(t)}
          </text>
        ))}

        {series.map((s) => {
          const segments = buildSegments(s.points || [], s.getValue, xScale, yScale);
          return (
            <g key={s.id}>
              {segments.map((seg, idx) => (
                <g key={idx}>
                  {seg.length > 1 && (
                    <polyline
                      fill="none"
                      stroke={s.color}
                      strokeWidth="2"
                      points={seg.map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ')}
                    />
                  )}
                  {seg.map((pt, j) => (
                    <circle
                      key={j}
                      cx={pt.x}
                      cy={pt.y}
                      r={seg.length === 1 ? 3.5 : 2.5}
                      fill={s.color}
                      style={{ cursor: 'pointer' }}
                      onMouseEnter={() => setHoverInfo({ label: s.label, val: pt.val, timestamp: pt.raw.timestamp })}
                      onMouseLeave={() => setHoverInfo(null)}
                    />
                  ))}
                </g>
              ))}
            </g>
          );
        })}
      </svg>

      <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', justifyContent: 'center', fontSize: '10px', color: 'var(--text-secondary)', marginTop: '4px' }}>
        {series.map((s) => (
          <span key={s.id} style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
            <span style={{ width: '10px', height: '3px', backgroundColor: s.color, display: 'inline-block', borderRadius: '2px' }} />
            {s.label}
          </span>
        ))}
      </div>
    </div>
  );
};

const TIME_RANGES = [
  { id: '15m', label: '15m' },
  { id: '1h', label: '1h' },
  { id: '6h', label: '6h' },
  { id: '24h', label: '24h' },
  { id: '7d', label: '7d' },
  { id: 'all', label: 'All time' },
  { id: 'custom', label: 'Custom' },
];

/**
 * Full historical hardware monitoring panel with filters and 5 views:
 * CPU, RAM (utilization + used/available GB), GPU compute, VRAM (used/free GB), and Multi-Hospital comparison.
 */
export const TelemetryHistoryPanel = ({
  historyResource,
  sessionsResource = null,
  filters,
  onChangeFilters,
  onRefresh,
  availableHospitals = [], // [{ hospital_id, hospital_name }]
  availableJobs = [],      // [{ federation_job_id, rounds }]
  lockedHospitalId = null, // set for Hospital Operator so other hospitals cannot be selected
}) => {
  const [compareMetric, setCompareMetric] = useState('cpu_percent');
  const data = historyResource?.data && typeof historyResource.data === 'object' ? historyResource.data : {};
  const samples = Array.isArray(data.samples) ? data.samples : [];
  const aggregatedStats = Array.isArray(data.aggregated_stats) ? data.aggregated_stats : [];
  const resourceSummaries = Array.isArray(data.resource_summaries) ? data.resource_summaries : [];
  const sessions = Array.isArray(sessionsResource?.data?.sessions) ? sessionsResource.data.sessions : [];
  const loading = historyResource?.status === 'loading';
  const error = historyResource?.error;

  const liveCount = useMemo(() => samples.filter((s) => (s.source_type || 'live_stream') === 'live_stream').length, [samples]);
  const importedCount = useMemo(() => samples.filter((s) => (s.source_type || 'live_stream') !== 'live_stream').length, [samples]);

  const groupedByHospital = useMemo(() => {
    const map = new Map();
    for (const s of samples) {
      if (!map.has(s.hospital_id)) map.set(s.hospital_id, []);
      map.get(s.hospital_id).push(s);
    }
    return Array.from(map.entries()).map(([hid, pts], idx) => ({
      hospitalId: hid,
      label: data.hardware_profiles?.[hid]?.hospital_name || hid,
      color: SERIES_COLORS[idx % SERIES_COLORS.length],
      points: pts,
    }));
  }, [samples, data.hardware_profiles]);

  const selectedHospitalSeries = groupedByHospital;

  const selectedJob = availableJobs.find((j) => j.federation_job_id === filters.federation_job_id);
  const availableRounds = selectedJob?.rounds || [];

  const mbToGb = (v) => (typeof v === 'number' ? v / 1024 : null);

  return (
    <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
      {/* Header & Range Switcher */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
        <div>
          <div className="card-title">
            <BarChart3 size={15} color="var(--accent-teal)" /> Historical Hardware Telemetry
          </div>
          <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '2px' }}>
            Persisted samples ({data.total_count ?? samples.length} records
            {liveCount > 0 ? ` · ${liveCount} live` : ''}
            {importedCount > 0 ? ` · ${importedCount} imported snapshot/series` : ''}
            {resourceSummaries.length > 0 ? ` · ${resourceSummaries.length} summary-only run(s)` : ''}
            {data.downsampled ? ', peak-preserving downsampled' : ''} · stored indefinitely)
          </div>
        </div>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
          {TIME_RANGES.map((tr) => (
            <button
              key={tr.id}
              className={`btn ${filters.range === tr.id ? 'btn-primary' : 'btn-secondary'}`}
              style={{ padding: '4px 9px', fontSize: '11px' }}
              onClick={() => {
                onChangeFilters({ range: tr.id });
                if (tr.id !== 'custom') onRefresh({ range: tr.id });
              }}
            >
              {tr.label}
            </button>
          ))}
          <button className="btn btn-secondary" style={{ padding: '4px 10px', fontSize: '11px' }} onClick={() => onRefresh()} disabled={loading}>
            <RefreshCw size={12} className={loading ? 'spin' : ''} /> Refresh
          </button>
        </div>
      </div>

      {/* Filters Bar */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', padding: '10px', background: 'var(--bg-nested)', borderRadius: '6px', border: '1px solid var(--border-subtle)', alignItems: 'center' }}>
        <span style={{ fontSize: '11px', color: 'var(--text-secondary)', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
          <Filter size={12} /> Filters:
        </span>

        {!lockedHospitalId && (
          <select
            value={filters.hospital_ids?.[0] || ''}
            onChange={(e) => {
              const val = e.target.value;
              const next = val ? [val] : [];
              onChangeFilters({ hospital_ids: next });
              onRefresh({ hospital_ids: next });
            }}
            style={{ padding: '5px 8px', background: 'var(--bg-card)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)', borderRadius: '4px', fontSize: '11px' }}
          >
            <option value="">All hospitals (compare)</option>
            {availableHospitals.map((h) => (
              <option key={h.hospital_id} value={h.hospital_id}>
                {h.hospital_name ? `${h.hospital_name} (${h.hospital_id})` : h.hospital_id}
              </option>
            ))}
          </select>
        )}

        {availableJobs.length > 0 && (
          <select
            value={filters.federation_job_id || ''}
            onChange={(e) => {
              const jobId = e.target.value;
              onChangeFilters({ federation_job_id: jobId, round_id: '' });
              onRefresh({ federation_job_id: jobId, round_id: '' });
            }}
            style={{ padding: '5px 8px', background: 'var(--bg-card)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)', borderRadius: '4px', fontSize: '11px' }}
          >
            <option value="">All federation jobs</option>
            {availableJobs.map((j) => (
              <option key={j.federation_job_id} value={j.federation_job_id}>
                {j.federation_job_id} ({j.task})
              </option>
            ))}
          </select>
        )}

        {availableRounds.length > 0 && (
          <select
            value={filters.round_id || ''}
            onChange={(e) => {
              const roundId = e.target.value;
              onChangeFilters({ round_id: roundId });
              onRefresh({ round_id: roundId });
            }}
            style={{ padding: '5px 8px', background: 'var(--bg-card)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)', borderRadius: '4px', fontSize: '11px' }}
          >
            <option value="">All rounds</option>
            {availableRounds.map((r) => (
              <option key={r.round_id} value={r.round_id}>
                Round {r.round_number} ({r.round_id})
              </option>
            ))}
          </select>
        )}

        <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
          <input
            type="text"
            value={filters.training_run_id || ''}
            onChange={(e) => onChangeFilters({ training_run_id: e.target.value })}
            onKeyDown={(e) => e.key === 'Enter' && onRefresh()}
            placeholder="Training run ID (optional filter)..."
            style={{ padding: '5px 8px', background: 'var(--bg-card)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)', borderRadius: '4px', fontSize: '11px', width: '190px' }}
          />
          <button
            className="btn btn-secondary"
            style={{ padding: '4px 8px', fontSize: '11px' }}
            onClick={() => onRefresh()}
          >
            Apply
          </button>
          {filters.training_run_id && (
            <button
              className="btn btn-ghost"
              style={{ padding: '4px 6px', fontSize: '11px' }}
              onClick={() => {
                onChangeFilters({ training_run_id: '' });
                onRefresh({ training_run_id: '' });
              }}
            >
              Clear
            </button>
          )}
        </div>

        {filters.range === 'custom' && (
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
            <Clock size={12} color="var(--text-muted)" />
            <input
              type="datetime-local"
              value={filters.from || ''}
              onChange={(e) => onChangeFilters({ from: e.target.value })}
              style={{ padding: '4px 6px', background: 'var(--bg-card)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)', borderRadius: '4px', fontSize: '11px' }}
            />
            <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>to</span>
            <input
              type="datetime-local"
              value={filters.to || ''}
              onChange={(e) => onChangeFilters({ to: e.target.value })}
              style={{ padding: '4px 6px', background: 'var(--bg-card)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)', borderRadius: '4px', fontSize: '11px' }}
            />
            <button className="btn btn-primary" style={{ padding: '4px 10px', fontSize: '11px' }} onClick={() => onRefresh()}>
              Apply
            </button>
          </div>
        )}
      </div>

      {error && (
        <div style={{ padding: '8px 12px', borderRadius: '6px', background: 'var(--status-danger-bg)', color: 'var(--status-danger)', fontSize: '12px' }}>
          {error}
        </div>
      )}

      {/* Charts Grid */}
      <div className="responsive-grid-2">
        {/* 1. CPU History */}
        <TelemetryTimeSeriesChart
          title="1. CPU Utilization History (%)"
          subtitle="Measured CPU utilization across the selected time window"
          unit="%"
          yMaxFixed={100}
          series={selectedHospitalSeries.map((h) => ({
            id: `cpu:${h.hospitalId}`,
            label: h.label,
            color: h.color,
            points: h.points,
            getValue: (p) => p.cpu_percent,
          }))}
        />

        {/* 2. RAM History (Used & Available GB) */}
        <TelemetryTimeSeriesChart
          title="2. RAM Usage History (GB)"
          subtitle={
            selectedHospitalSeries.length === 1
              ? 'Used vs. Available host RAM in GB'
              : 'Host RAM utilization (%) per hospital'
          }
          unit={selectedHospitalSeries.length === 1 ? ' GB' : '%'}
          yMaxFixed={selectedHospitalSeries.length === 1 ? null : 100}
          series={
            selectedHospitalSeries.length === 1
              ? [
                  {
                    id: 'ram_used',
                    label: 'Used RAM (GB)',
                    color: '#818cf8',
                    points: selectedHospitalSeries[0].points,
                    getValue: (p) => mbToGb(p.ram_used_mb),
                  },
                  {
                    id: 'ram_avail',
                    label: 'Available RAM (GB)',
                    color: '#10b981',
                    points: selectedHospitalSeries[0].points,
                    getValue: (p) => mbToGb(p.ram_available_mb),
                  },
                ]
              : selectedHospitalSeries.map((h) => ({
                  id: `ram:${h.hospitalId}`,
                  label: `${h.label} RAM %`,
                  color: h.color,
                  points: h.points,
                  getValue: (p) => p.ram_percent,
                }))
          }
        />

        {/* 3. GPU Compute History */}
        <TelemetryTimeSeriesChart
          title="3. GPU Compute Utilization History (%)"
          subtitle="CUDA GPU compute load (missing/CPU-only nodes appear as gaps or unavailable)"
          unit="%"
          yMaxFixed={100}
          emptyText="GPU compute utilization unavailable for the selected samples (CPU-only or nvidia-smi unavailable)."
          series={selectedHospitalSeries.map((h) => ({
            id: `gpu:${h.hospitalId}`,
            label: h.label,
            color: h.color,
            points: h.points,
            getValue: (p) => (p.gpu_available ? p.gpu_percent : null),
          }))}
        />

        {/* 4. VRAM History (Used & Free GB) */}
        <TelemetryTimeSeriesChart
          title="4. VRAM Usage History (GB)"
          subtitle={
            selectedHospitalSeries.length === 1
              ? 'Actual device VRAM used vs. free in GB (torch.cuda.mem_get_info)'
              : 'Device VRAM used (GB) across hospitals'
          }
          unit=" GB"
          emptyText="VRAM telemetry unavailable for the selected samples (CPU-only nodes)."
          series={
            selectedHospitalSeries.length === 1
              ? [
                  {
                    id: 'vram_used',
                    label: 'VRAM Used (GB)',
                    color: '#06b6d4',
                    points: selectedHospitalSeries[0].points,
                    getValue: (p) => (p.gpu_available ? mbToGb(p.vram_used_mb) : null),
                  },
                  {
                    id: 'vram_free',
                    label: 'VRAM Free (GB)',
                    color: '#64748b',
                    points: selectedHospitalSeries[0].points,
                    getValue: (p) => (p.gpu_available ? mbToGb(p.vram_free_mb) : null),
                  },
                ]
              : selectedHospitalSeries.map((h) => ({
                  id: `vram:${h.hospitalId}`,
                  label: `${h.label} VRAM Used`,
                  color: h.color,
                  points: h.points,
                  getValue: (p) => (p.gpu_available ? mbToGb(p.vram_used_mb) : null),
                }))
          }
        />
      </div>

      {/* 5. Multi-Hospital Comparison (when not locked to single hospital) */}
      {!lockedHospitalId && (
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px', flexWrap: 'wrap', gap: '8px' }}>
            <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-primary)' }}>
              5. Multi-Hospital Comparison
            </span>
            <select
              value={compareMetric}
              onChange={(e) => setCompareMetric(e.target.value)}
              style={{ padding: '4px 8px', background: 'var(--bg-nested)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)', borderRadius: '4px', fontSize: '11px' }}
            >
              <option value="cpu_percent">Compare CPU (%)</option>
              <option value="ram_percent">Compare RAM (%)</option>
              <option value="gpu_percent">Compare GPU Compute (%)</option>
              <option value="vram_percent">Compare VRAM (%)</option>
            </select>
          </div>
          <TelemetryTimeSeriesChart
            title={`Multi-Hospital Comparison (${compareMetric.replace('_percent', '').toUpperCase()} %)`}
            subtitle="Side-by-side comparison across participating hospitals in the filtered job/round/time window"
            unit="%"
            yMaxFixed={100}
            series={groupedByHospital.map((h) => ({
              id: `cmp:${h.hospitalId}`,
              label: h.label,
              color: h.color,
              points: h.points,
              getValue: (p) => (compareMetric.startsWith('gpu') || compareMetric.startsWith('vram') ? (p.gpu_available ? p[compareMetric] : null) : p[compareMetric]),
            }))}
          />
        </div>
      )}

      {/* 6. Aggregated Hardware Summary (SQLite AVG/MAX) */}
      {aggregatedStats.length > 0 && (
        <div className="card" style={{ padding: '12px 14px', background: 'var(--bg-nested)' }}>
          <div style={{ fontSize: '12px', fontWeight: 600, marginBottom: '8px' }}>
            Aggregated Hardware Statistics (Persisted SQLite Summary)
          </div>
          <div className="table-container">
            <table className="fl-table">
              <thead>
                <tr>
                  <th>Hospital</th>
                  <th>Samples</th>
                  <th>Avg / Max CPU</th>
                  <th>Avg / Max RAM</th>
                  <th>Avg / Max GPU</th>
                  <th>Max VRAM</th>
                  <th>Avg Disk</th>
                </tr>
              </thead>
              <tbody>
                {aggregatedStats.map((st) => (
                  <tr key={st.hospital_identifier}>
                    <td>{data.hardware_profiles?.[st.hospital_identifier]?.hospital_name || st.hospital_identifier}</td>
                    <td className="font-mono">{st.sample_count}</td>
                    <td className="font-mono">{st.avg_cpu_percent ?? '-'}% / {st.max_cpu_percent ?? '-'}%</td>
                    <td className="font-mono">{st.avg_ram_percent ?? '-'}% / {st.max_ram_percent ?? '-'}%</td>
                    <td className="font-mono">
                      {st.avg_gpu_utilization_percent != null
                        ? `${st.avg_gpu_utilization_percent}% / ${st.max_gpu_utilization_percent}%`
                        : 'N/A'}
                    </td>
                    <td className="font-mono">
                      {st.max_gpu_memory_used_mb != null ? `${(st.max_gpu_memory_used_mb / 1024).toFixed(2)} GB` : 'N/A'}
                    </td>
                    <td className="font-mono">{st.avg_disk_percent != null ? `${st.avg_disk_percent}%` : '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 7. Training-Session Resource History */}
      {sessions.length > 0 && (
        <div className="card" style={{ padding: '12px 14px', background: 'var(--bg-nested)' }}>
          <div style={{ fontSize: '12px', fontWeight: 600, marginBottom: '8px' }}>
            Training Session Telemetry History
          </div>
          <div className="table-container">
            <table className="fl-table">
              <thead>
                <tr>
                  <th>Session / Run</th>
                  <th>Hospital</th>
                  <th>Job / Round</th>
                  <th>Status</th>
                  <th>Started</th>
                  <th>Completed</th>
                </tr>
              </thead>
              <tbody>
                {sessions.slice(0, 20).map((ses) => (
                  <tr key={ses.session_id}>
                    <td className="font-mono" style={{ fontSize: '11px' }}>{ses.session_id}</td>
                    <td>{data.hardware_profiles?.[ses.hospital_identifier]?.hospital_name || ses.hospital_identifier}</td>
                    <td className="font-mono" style={{ fontSize: '11px' }}>
                      {ses.federation_job_id || 'local'}{ses.round_id ? ` / ${ses.round_id}` : ''}
                    </td>
                    <td><span className="badge badge-neutral">{ses.training_status || 'UNKNOWN'}</span></td>
                    <td style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                      {ses.training_started_at ? new Date(ses.training_started_at).toLocaleString() : '-'}
                    </td>
                    <td style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                      {ses.training_completed_at ? new Date(ses.training_completed_at).toLocaleString() : 'Running'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {/* 8. Summary-Only Training Resource Statistics (No Artificial Time-Series Generated) */}
      {resourceSummaries.length > 0 && (
        <div className="card" style={{ padding: '12px 14px', background: 'var(--bg-nested)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px', marginBottom: '8px' }}>
            <div>
              <div style={{ fontSize: '12px', fontWeight: 600 }}>
                Training Resource Summaries (Summary-Only Statistics from Local Runs)
              </div>
              <div style={{ fontSize: '10px', color: 'var(--text-muted)' }}>
                Imported from <span className="font-mono">*_resource_statistics.json</span>. Summary peaks/averages are displayed separately and never fabricated into time-series points.
              </div>
            </div>
            <span className="badge badge-neutral" style={{ fontSize: '10px' }}>training_resource_summary</span>
          </div>
          <div className="table-container">
            <table className="fl-table">
              <thead>
                <tr>
                  <th>Training Run ID</th>
                  <th>Hospital</th>
                  <th>Job / Round</th>
                  <th>Samples</th>
                  <th>Avg / Peak CPU</th>
                  <th>Peak RAM</th>
                  <th>Peak GPU / VRAM</th>
                  <th>Duration</th>
                  <th>Provenance</th>
                </tr>
              </thead>
              <tbody>
                {resourceSummaries.map((sm) => (
                  <tr key={sm.summary_id}>
                    <td className="font-mono" style={{ fontSize: '11px' }}>{sm.training_run_id || sm.model_id}</td>
                    <td>{data.hardware_profiles?.[sm.hospital_identifier]?.hospital_name || sm.hospital_identifier}</td>
                    <td className="font-mono" style={{ fontSize: '11px' }}>
                      {sm.federation_job_id || 'local'}{sm.round_id ? ` / ${sm.round_id}` : ''}
                    </td>
                    <td className="font-mono">{sm.sample_count ?? '-'}</td>
                    <td className="font-mono">
                      {sm.average_cpu_percent != null ? `${Number(sm.average_cpu_percent).toFixed(1)}%` : '-'} / {sm.peak_cpu_percent != null ? `${Number(sm.peak_cpu_percent).toFixed(1)}%` : '-'}
                    </td>
                    <td className="font-mono">{sm.peak_ram_mb != null ? `${(sm.peak_ram_mb / 1024).toFixed(2)} GB` : '-'}</td>
                    <td className="font-mono">
                      {sm.gpu_utilization_available && sm.peak_gpu_utilization_percent != null ? `${Number(sm.peak_gpu_utilization_percent).toFixed(1)}%` : 'N/A'} / {sm.peak_vram_mb != null ? `${(sm.peak_vram_mb / 1024).toFixed(2)} GB` : 'N/A'}
                    </td>
                    <td className="font-mono">{sm.duration_seconds != null ? `${Math.round(sm.duration_seconds)}s` : '-'}</td>
                    <td><span className="badge badge-neutral" style={{ fontSize: '9px' }}>{sm.has_timestamped_samples ? 'time-series' : 'summary-only'}</span></td>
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

export default TelemetryHistoryPanel;
